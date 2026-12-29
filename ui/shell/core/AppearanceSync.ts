// What an appearance change does to the rest of the desktop — run once, by the shell (#571).
//
// ThemeManager is what any process needs to LOOK like the desktop. This module is what
// the desktop needs DONE when the look changes, and it used to live in ThemeManager's
// setters and constructor — so it ran in whichever process called a setter, and ran
// AGAIN when the shell heard the change and called the same setter. With Settings in its
// own process that meant the settings.ini was written twice per mode switch, two
// `hyprctl setcursor`s, two writers of settings.ini and of the greeter's mirror.
//
// So the shell watches the keys and does each thing once, whoever wrote them:
//
//   key (org.gnome.desktop.interface)     →  effect
//   gtk-theme, icon-theme, font-name,        ~/.config/gtk-{3,4}.0/settings.ini
//     color-scheme, cursor-theme/-size
//   cursor-theme, cursor-size                Hyprland's cursor + the Xcursor default
//   accent-color                             Hyprland's groupbar accent
//   font-name                                the family of the title Hyalo draws in its
//                                              title bar (`windows.title_bar.font`)
//   reduce-transparency, window-background   the window background Hyalo draws and the
//                                              blur under it (`windows.background`)
//   color-scheme, accent-color, gtk/icon/    the greeter's appearance mirror
//     cursor theme, org.veltrix.appearance
//
// and, at start only, the first-boot font seeds, the px→pt font migration and the
// text-scale clamp — writes to gsettings that must happen once, not once per process.
//
// ⚠️ SHELL ONLY — started from app.ts, beside AppearanceHooks (which fires the user hooks
// from the same changes). The effects read ThemeManager's snapshot on the NEXT main-loop
// turn: the shell's ThemeManager hears the same `changed` on its own Gio.Settings, and GTK
// promises no order between two objects' handlers, so reading at once could see the value
// before the one that just arrived.

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import Pango from "gi://Pango"
import { writeFile } from "../../lib/veltrix-kit/platform/file"
import Theme, { TEXT_SCALE_MAX } from "./ThemeManager"
import compositor, { settings } from "./CompositorState"
import { initCompositorGlass } from "./CompositorGlass"
import { startWindowButtonsSync } from "./WindowButtons"
import { nearestGnomeAccent } from "../../lib/veltrix-kit/platform/accent"
import { WINDOW_BACKGROUNDS, asWindowBackground } from "./VeltrixTheme"
import { GREETER_MIRROR_DIR } from "./Paths"

type Effect = "ini" | "cursor" | "groupbar" | "mirror" | "titleFont" | "windowBackground"

let started = false
const keep: InstanceType<typeof Gio.Settings>[] = []
const pending = new Set<Effect>()
let flushId = 0
let lastMode: "dark" | "light" | null = null
let lastRefusedCursor = ""

function schedule(...effects: Effect[]): void {
    for (const e of effects) pending.add(e)
    if (flushId) return
    flushId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        flushId = 0
        const run = [...pending]
        pending.clear()
        for (const e of run) {
            try { EFFECTS[e]() } catch (err) { console.error(`[AppearanceSync] ${e}:`, err) }
        }
        return GLib.SOURCE_REMOVE
    })
}

const EFFECTS: Record<Effect, () => void> = {
    ini: writeSettingsIni,
    cursor: applyCursor,
    groupbar: syncGroupbarAccent,
    mirror: writeGreeterMirror,
    titleFont: syncTitleFont,
    windowBackground: syncWindowBackground,
}

/**
 * Is the WhiteSur icon theme installed for this user? The system path is where
 * veltrix-setup installs it; the home path is where its own installer puts it
 * for an unprivileged run. Used by seedAndRepair: a stale icon-theme is only
 * repaired to WhiteSur when WhiteSur is actually there to paint with.
 */
function whiteSurInstalled(): boolean {
    if (GLib.file_test("/usr/share/icons/WhiteSur/index.theme", GLib.FileTest.EXISTS)) return true
    return GLib.file_test(
        `${GLib.get_home_dir()}/.local/share/icons/WhiteSur/index.theme`,
        GLib.FileTest.EXISTS,
    )
}

/**
 * The compositor's title bar writes the window's title in the interface font's family (at the
 * chrome's fixed size): Hyalo's `windows.title_bar.font`, a no-op on Hyprland, which draws no
 * title bar. Parsed with Pango, like ThemeManager.syncFont — `font-name` is a Pango string.
 * A patch that changes nothing writes nothing, so stating it at every start is free.
 */
function syncTitleFont(): void {
    const family = Pango.FontDescription.from_string(keep[0].get_string("font-name")).get_family()
    if (family) settings.setWindowTitleFont(family)
}

/**
 * The window background Hyalo draws (toolkit/PHASE1.md D6): the choice, reduce transparency
 * (which beats an app that asks for its own), and the kit's table of what tinted and
 * translucent are — the numbers GTK windows paint with themselves, so both kinds look the
 * same. Hyalo's `windows.background`, a no-op on Hyprland; a patch that changes nothing
 * writes nothing.
 */
function syncWindowBackground(): void {
    const veltrix = keep[1]
    if (!veltrix) return   // schema not installed; warned once at start
    // The material reaches Hyalo's window background too: solid is opaque
    // like reduce transparency, frosted floors the level at tinted (0.92) —
    // the same numbers glassOpacities gives GTK windows, so both kinds of
    // window thicken together. An older schema has no material keys.
    const has = (k: string) => veltrix.settings_schema.has_key(k)
    const effective = has("material-effective") ? veltrix.get_string("material-effective") : "glass"
    const level = asWindowBackground(veltrix.get_string("window-background"))
    settings.setWindowBackgrounds({
        level: effective === "frosted" && level === "translucent" ? "tinted" : level,
        reduceTransparency: veltrix.get_boolean("reduce-transparency") || effective === "solid",
        levels: WINDOW_BACKGROUNDS,
    })
}

/**
 * GTK3 apps (and the GTK3 file chooser served by xdg-desktop-portal-gtk) don't read the
 * portal's color-scheme — they switch dark/light via this flag. Without it, every GTK3
 * surface renders light Adwaita even though gsettings says prefer-dark.
 */
function writeSettingsIni(): void {
    const snap = Theme.snapshot()
    if (!snap.themeFamily) return
    const iface = keep[0]
    const cursorSize = iface.get_int("cursor-size") || 24
    // 🔑 One theme name for both files, and it must be one GTK3 can resolve — its
    // built-in is `Adwaita` and GTK4's is `Default`, and only the first has a dark
    // variant GTK3 can find. That is settled at the VALUE (`GTK_BUILTIN_THEME` in
    // ui/lib/veltrix-kit/platform/gtk-theme.ts, with the measurements), not here: the Settings portal
    // serves `gtk-theme`, so a Wayland app reads gsettings directly and never sees
    // what we write into a per-toolkit file. Mapping the name here was the first
    // attempt and it changed nothing on screen.
    for (const d of ["gtk-3.0", "gtk-4.0"]) {
        let ini = `[Settings]\n`
            + `gtk-theme-name=${snap.themeFamily}\n`
            + `gtk-application-prefer-dark-theme=${snap.isDark ? 1 : 0}\n`
            + `gtk-icon-theme-name=${snap.iconTheme}\n`
            + `gtk-font-name=${Theme.interfaceFont}\n`
        if (snap.cursorTheme) {
            ini += `gtk-cursor-theme-name=${snap.cursorTheme}\n`
                + `gtk-cursor-theme-size=${cursorSize}\n`
        }
        // On a clean install these dirs don't exist yet (no GTK app created them), and
        // writeFile would throw — which once left settings.ini unwritten, so GTK apps
        // rendered light Adwaita with no Papirus icons (clean-install bug, VM 06-22).
        const dir = `${GLib.get_user_config_dir()}/${d}`
        if (!GLib.file_test(dir, GLib.FileTest.EXISTS)) GLib.mkdir_with_parents(dir, 0o755)
        writeFile(`${dir}/settings.ini`, ini)
    }
}

/**
 * The cursor has three consumers and three mechanisms: gsettings (GTK/GNOME Wayland apps —
 * already the home), `hyprctl setcursor` (the compositor's live cursor), and the Xcursor
 * default (XWayland/X apps like Steam, which ignore the other two). A name that is not
 * installed reaches none of them: Hyprland, handed a theme it cannot load, draws its own
 * fallback (the Hyprland logo), and the Xcursor default would point X apps at nothing.
 */
function applyCursor(): void {
    const iface = keep[0]
    const cursor = iface.get_string("cursor-theme")
    const size = iface.get_int("cursor-size") || 24
    if (!Theme.cursorThemeInstalled(cursor)) {
        if (cursor !== lastRefusedCursor) {
            lastRefusedCursor = cursor
            console.warn(`[AppearanceSync] cursor theme "${cursor}" is not installed (names are case-sensitive; installed: ${Theme.getAvailableCursorThemes().join(", ")}) — keeping "${Theme.snapshot().cursorTheme}"`)
        }
        return
    }
    lastRefusedCursor = ""   // an installed theme clears the silence, so a later bad pick warns
    writeXcursorDefault(cursor)
    compositor.setCursor(cursor, size).then(() => Theme.emit("cursor-applied"))
}

/**
 * Pin the "default" Xcursor theme that XWayland and legacy X apps resolve against.
 * Without this, those apps stay on whatever Inherits= was last written (e.g. by nwg-look)
 * regardless of gsettings/hyprctl — which is why Steam ignored the picker.
 */
function writeXcursorDefault(cursor: string): void {
    const dir = `${GLib.get_home_dir()}/.local/share/icons/default`
    if (!GLib.file_test(dir, GLib.FileTest.EXISTS)) GLib.mkdir_with_parents(dir, 0o755)
    writeFile(`${dir}/index.theme`,
        `[Icon Theme]\nName=Default\nComment=Default Cursor Theme\nInherits=${cursor}\n`)
}

/*
 * ⛔ `restartPortalGtk` lived here until 2026-09-20 and must NOT come back.
 *
 * It ran `systemctl --user restart xdg-desktop-portal-gtk.service` on every mode
 * change, because the GTK3 file chooser that backend serves reads the dark flag once
 * at process start. The premise is true; the remedy was not.
 *
 * 🔴 **It destroys requests that are in flight.** Measured with a probe that opened a
 * `FileChooser.OpenFile` through the portal and then killed an ISOLATED backend: the
 * dialog vanishes from the screen and the client gets
 * `Backend call failed: Message recipient disconnected from message bus without
 * replying`. Whatever the person was typing into that picker is gone — and the same
 * applies to a `Secret` request, a screenshot or a consent prompt mid-flight.
 *
 * No desktop does this: GNOME's portal backend is GTK4 and reacts live, KDE's is Qt6.
 * Nobody restarts a systemd unit in response to a UI event. It is also NOT the cause of
 * the duplicated `SettingChanged` — that is two backends serving the same interface.
 *
 * The chooser's staleness is real and is left unsolved on purpose: it is one dialog,
 * against a restart that can eat somebody's work.
 */

/**
 * Push the accent into the compositor's chrome — on Hyprland the groupbar's active tab
 * (persistent selection, the one place accent enters compositor chrome; window borders stay
 * neutral glass on purpose). The rest of the groupbar styling is static in hyprland.lua's
 * `group` block, and a groupbar bakes its colors at group creation, so this colors FUTURE
 * groups (core/hyprland-settings.ts).
 */
function syncGroupbarAccent(): void {
    // The live accent hex — the groupbar's active tab is the one place
    // accent enters compositor chrome. A stored accent-color written while
    // the shell was down is repaired by seedAndRepair before this runs, so
    // the hex here is the repaired one, never a stale stored key.
    const hex = Theme.accentHex.slice(1)
    settings.setAccent(`${hex}99`)
}

/**
 * The greeter's MIRROR — the one surface outside any session, with no portal to ask
 * (ui/lib/veltrix-kit/platform/appearance.ts, rule 3). An export written from the two homes, never read back.
 * 0644, stated: the default of `writeFile` is 0600, and a mirror nobody else can read is
 * #488 — the login screen stuck on blue on every machine installed after 0.11.0.
 */
function writeGreeterMirror(): void {
    const json = JSON.stringify(Theme.snapshot(), null, 2)
    try {
        if (!GLib.file_test(GREETER_MIRROR_DIR, GLib.FileTest.EXISTS))
            GLib.mkdir_with_parents(GREETER_MIRROR_DIR, 0o755)
        writeFile(`${GREETER_MIRROR_DIR}/appearance.json`, json, 0o644)
    } catch (e) {
        console.warn("[AppearanceSync] could not write shared appearance:", e)
    }
}

/**
 * Seeds and repairs that WRITE gsettings, once per session, before the first effects run.
 * They were ThemeManager.applyAll's, which ran in every process that built it.
 */
function seedAndRepair(iface: InstanceType<typeof Gio.Settings>): void {
    // Files app, 2026-11-13 — repair the two stale user-db values a system
    // default can NEVER override, because /etc/dconf/profile/user reads
    // user-db first. A machine installed before the WhiteSur default (the old
    // default was Papirus) or before the cyan-only fix keeps painting purple
    // selections and non-WhiteSur (yellow) folders forever: the old system
    // default said accent-color 'cyan', which is not in GNOME's accent enum,
    // so GSettings refused ThemeManager's normalising write of it and a stored
    // "purple" survived every login, while veltrix-setup's check read only the
    // system database and passed. There is no user choice to preserve here —
    // the published accent-color is DERIVED from the accent hex (it is not a
    // choice of its own), and the icon theme has no picker — so a stored
    // value that is not the published one is repaired, logged like the font
    // repairs below. Only when a user value EXISTS (get_user_value === null
    // means the system default already applies), and for the icon theme only
    // when WhiteSur is actually installed (a name that is not installed is
    // left alone, like the cursor refusal). Runs before the first effects, so
    // settings.ini and the greeter mirror get the repaired values.
    if (iface.get_user_value("accent-color") !== null) {
        const liveAccent = iface.get_string("accent-color")
        const expected = nearestGnomeAccent(Theme.accentHex)
        if (liveAccent !== expected) {
            console.log(`[AppearanceSync] accent-color: "${liveAccent}" → "${expected}" (nearest GNOME name for ${Theme.accentHex}; GNOME has no cyan, and a stored purple/invalid value kept painting Nautilus purple)`)
            iface.set_string("accent-color", expected)
        }
    }
    if (iface.get_user_value("icon-theme") !== null) {
        const liveIcons = iface.get_string("icon-theme")
        if (liveIcons !== "WhiteSur" && whiteSurInstalled()) {
            console.log(`[AppearanceSync] icon-theme: "${liveIcons}" → "WhiteSur" (stale user value; WhiteSur's folders are blue, the old theme's were not)`)
            iface.set_string("icon-theme", "WhiteSur")
        }
    }

    // Seed Veltrix's default interface font on first boot: the schema default on
    // GTK ≥4.22 is "Adwaita Sans 11". ONLY when the user hasn't picked one
    // (get_user_value === null distinguishes the factory default from an explicit
    // choice), so a deliberate pick is never clobbered on later boots.
    // ⚠️ "Inter 11" — POINTS, and the same 11 every install has shipped since PR #6.
    // #123/#124 chased crisp text through a px size, which also killed the accessibility
    // text scale outright; the lever was `gtk-hint-font-metrics` — see Theme.fontToPoints.
    if (iface.get_user_value("font-name") === null)
        iface.set_string("font-name", "Inter 11")
    // Same for monospace: the schema default ("Adwaita Mono 11") names a font we don't
    // install, while ttf-jetbrains-mono ships with every Veltrix install.
    // ⚠️ The family is "JetBrains Mono", NOT "JetBrainsMono Nerd Font" — that was the
    // patched build, dropped for costing 232 MiB; naming it here would silently resolve to
    // whatever fontconfig substitutes.
    if (iface.get_user_value("monospace-font-name") === null)
        iface.set_string("monospace-font-name", "JetBrains Mono 11")

    // Undo #123/#124 on machines that already ran them: a font stored in absolute pixels
    // makes the accessibility text slider a no-op. Idempotent — a point-sized font comes
    // back untouched — and it also picks up a px font set by another tool (nwg-look,
    // GNOME Tweaks, a dotfile).
    for (const key of ["font-name", "monospace-font-name"]) {
        const live = iface.get_string(key)
        const pts = Theme.fontToPoints(live)
        if (pts !== live) {
            console.log(`[AppearanceSync] ${key}: "${live}" → "${pts}" (px → pt, so text scaling works)`)
            iface.set_string(key, pts)
        }
    }

    // Bring a factor stored by an older build (whose slider went to 2.0) back into the
    // range the layout survives. Only downwards, and logged: this REDUCES someone's text
    // size, so it must be findable in the log rather than just mysterious.
    const scale = iface.get_double("text-scaling-factor")
    if (scale > TEXT_SCALE_MAX) {
        console.log(`[AppearanceSync] text-scaling-factor ${scale} → ${TEXT_SCALE_MAX} (above the range the reflowing windows support)`)
        iface.set_double("text-scaling-factor", TEXT_SCALE_MAX)
    }
}

/** Idempotent: a second call does nothing. */
export function startAppearanceSync(): void {
    if (started) return
    started = true

    // Held for the life of the process: an unreferenced Gio.Settings is collected and its
    // handlers with it. keep[0] is the interface schema — the effects read it.
    const iface = new Gio.Settings({ schema_id: "org.gnome.desktop.interface" })
    // Looked up, never constructed blind: `new Gio.Settings({schema_id})` on a
    // schema that is not installed (stale compiled schema after an update that
    // added keys, or install.sh not re-run) throws "GSettings schema
    // org.veltrix.appearance not found" — and this runs at shell start, so the
    // throw took the whole sync (and its caller) down with it. defineSettings
    // already degrades to an in-memory store in that state; match it: warn
    // once, keep the GNOME-interface half, skip the Veltrix half.
    const appearanceSchema = Gio.SettingsSchemaSource.get_default()
        ?.lookup("org.veltrix.appearance", true)
    const veltrix = appearanceSchema
        ? new Gio.Settings({ settings_schema: appearanceSchema })
        : null
    if (!veltrix)
        console.warn("[AppearanceSync] org.veltrix.appearance schema not installed — window-background sync off; re-run install.sh (it installs + compiles the schemas)")
    keep.push(iface, ...(veltrix ? [veltrix] : []))

    const mode = () => iface.get_string("color-scheme") === "prefer-dark" ? "dark" : "light"
    lastMode = mode()
    // A cursor theme that is not installed AT START is skipped silently, as it always was
    // (a container or a fresh system may hold `default`); the warning is for a CHANGE to one.
    lastRefusedCursor = iface.get_string("cursor-theme")

    iface.connect("changed::gtk-theme", () => schedule("ini", "mirror"))
    iface.connect("changed::icon-theme", () => schedule("ini", "mirror"))
    iface.connect("changed::font-name", () => schedule("ini", "titleFont"))
    iface.connect("changed::cursor-theme", () => schedule("ini", "cursor", "mirror"))
    iface.connect("changed::cursor-size", () => schedule("ini", "cursor"))
    iface.connect("changed::accent-color", () => schedule("groupbar", "mirror"))
    iface.connect("changed::color-scheme", () => {
        const now = mode()
        if (now === lastMode) return
        lastMode = now
        schedule("ini", "mirror")
    })
    veltrix?.connect("changed", () => schedule("mirror"))
    veltrix?.connect("changed::reduce-transparency", () => schedule("windowBackground"))
    veltrix?.connect("changed::window-background", () => schedule("windowBackground"))
    veltrix?.connect("changed::material-effective", () => schedule("windowBackground"))

    // A `hyprctl reload` re-reads the config and silently discards what was pushed
    // live and is in no file: the groupbar accent (the static config paints it white)
    // and the cursor theme/size (`hyprctl setcursor` is runtime-only). Re-assert both
    // from the values gsettings already holds. No file is written here, so this
    // cannot loop back into another reload — and a reload the KEYBOARD change itself
    // provokes (core/hyprland-settings.ts: a layout/variant change reloads so the
    // live keymap recompiles) must not be the thing that quietly un-cyans the
    // groupbar. Same idiom as ReduceMotion's and AgentGlow's `config-reloaded`
    // handlers; both backends define the signal.
    compositor.connect("config-reloaded", () => schedule("cursor", "groupbar"))

    seedAndRepair(iface)

    // Everything the desktop needs from the current values, once.
    // `cursor` at start is what makes apps launched later (Steam…) inherit the cursor
    // instead of a stale default. No push INTO gsettings: the values are read from there
    // since #536 — pushing a copy over them at start is what reverted a theme set elsewhere.
    schedule("ini", "cursor", "groupbar", "mirror", "titleFont", "windowBackground")

    // The glass's compositor half: on a compositor of our own, the whole glass (#684).
    initCompositorGlass()
    // The compositor's window controls follow the apps' `button-layout` (WindowButtons.ts).
    startWindowButtonsSync()
}
