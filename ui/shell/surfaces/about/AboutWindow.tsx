import app from "../../../lib/veltrix-kit/platform/host"
import Gtk from "gi://Gtk?version=4.0"
import Pango from "gi://Pango"
import Gio from "gi://Gio"
import { VeltrixButton, VeltrixClamp, VeltrixWindow, type VeltrixWindowResult, attachWindowControls, controlsSlotWidget, normalWindowControls, readControlsSide } from "../../../lib/veltrix-kit"
import status from "../../core/Status"
import shellActions from "../../core/ShellActions"
import { t } from "../../core/i18n"
import { readShellVersion, SHELL_ROOT } from "../../core/Paths"
import { safeDisconnect } from "../../core/signals"
import * as sys from "../../core/SystemInfo"
import GLib from "gi://GLib"

// ── Row builders ───────────────────────────────────────────────────────────────

/**
 * The key column is not a fixed width: every key label joins a horizontal
 * `Gtk.SizeGroup`, so the column IS the widest key, in whatever language the
 * shell happens to be running.
 *
 * It used to be a constant, and a constant is a locale bug with a delay on it.
 * Measured (`text-budget.js`'s rig, re-pointed at this window's scope, shipped
 * font): the widest key is 53px in Chinese, 102px in English — "Operating
 * system" — and 150px in French ("Temps de fonctionnement"). Against a fixed 80
 * the block was aligned in English and ragged in nine of the twelve locales,
 * because an over-wide key is not clipped here: it pushes its own value right and
 * that row alone falls out of line. Nobody saw it because English fit.
 *
 * `.about-spec-key`'s `min-width` stays as the FLOOR (a Chinese column of 53px
 * would crowd the values); the size group only ever grows past it.
 */
const KEY_GUTTER = 8

/**
 * The card's width, and it is a CEILING as well as a floor — but nothing here is
 * ever CUT to respect it. Owner's rule, 2026-08-25: *"no vamos a cortar la
 * información que el usuario quiere consultar"* — this window exists to be read,
 * so a value that does not fit takes a second line, it does not lose its tail.
 *
 * `width_request` alone is only the floor: GTK sizes an undecorated window to its
 * content's NATURAL width, and a `Gtk.Label` reports its whole string as natural.
 * So without a ceiling one long value decides how wide this window is — the raw
 * GPU row stretched the card to ~750px on this host.
 *
 * ⚠️ Neither `ellipsize` nor `max_width_chars` may be the ceiling. `max-width-chars`
 * caps what GTK4 ELLIPSIZES to, not just what the label requests, so it both cut the
 * value AND left the column half empty ("AMD Ryzen 5 5…" with 236px going spare).
 * The ceiling is the PARENT — `VeltrixClamp`, min = max — and the values WRAP into
 * whatever the row leaves them (`WORD_CHAR`, so a device name with no spaces breaks
 * too rather than overflowing).
 *
 * 460 is measured, not chosen: at `.about-spec-val` in the shipped font this host's
 * GPU string needs 302px and its CPU 222px, against a key column that runs 89px
 * (zh-CN) to 143px (ja "オペレーティングシステム"). 460 − 32 margins − 8 gutter
 * leaves 316px in English and 277px in Japanese, so every CPU and the common GPU
 * names sit on one line everywhere, and the multi-SKU AMD string takes two lines in
 * the three widest-key locales. Widening until THAT never happened would mean a
 * ~500px card and still no guarantee — some device names are longer than any width
 * one picks, which is exactly why wrapping is the mechanism and the width is only
 * the comfort.
 */
const CARD_WIDTH = 520

/**
 * A value: wraps, never ellipsises, and FILLS its column — `halign: START` would
 * allocate it Pango's line-balancing natural width instead of the card's, which is
 * the rule `scripts/ci/wrapping-prose-check.mjs` enforces repo-wide.
 */
const valueLabel = (text: string): Gtk.Label => new Gtk.Label({
    label: text,
    css_classes: ["about-spec-val"],
    halign: Gtk.Align.FILL, hexpand: true, xalign: 0,
    wrap: true, wrap_mode: Pango.WrapMode.WORD_CHAR,
})

/** A key: one line, and pinned to the TOP so it stays level with the first line of
 *  a value that wrapped. */
const keyLabel = (keyCol: Gtk.SizeGroup, label: string): Gtk.Label => {
    const key = new Gtk.Label({
        label, css_classes: ["about-spec-key"],
        halign: Gtk.Align.FILL, valign: Gtk.Align.START, xalign: 1,
    })
    keyCol.add_widget(key)
    return key
}

function specRow(keyCol: Gtk.SizeGroup, label: string, value: string): Gtk.Box {
    const box = new Gtk.Box({ spacing: KEY_GUTTER, css_classes: ["about-spec-row"] })
    box.append(keyLabel(keyCol, label))
    box.append(valueLabel(value))
    return box
}

function asyncSpecRow(keyCol: Gtk.SizeGroup, label: string, src: Promise<string>): Gtk.Box {
    const val = valueLabel("…")
    // `core/SystemInfo` never rejects and answers "" for unknown, so the only
    // fallback left is the one both surfaces share.
    src.then(v => { val.label = v || t("settings.about.unavailable") })
    const box = new Gtk.Box({ spacing: KEY_GUTTER, css_classes: ["about-spec-row"] })
    box.append(keyLabel(keyCol, label))
    box.append(val)
    return box
}

/** A sync value, with the same "" → placeholder contract as the async rows. */
const shown = (v: string): string => v || t("settings.about.unavailable")

/** Startup disk, real: filesystem size of / (macOS "Macintosh HD" row). */
function startupDisk(): string {
    try {
        const info = Gio.File.new_for_path("/").query_filesystem_info("filesystem::size,filesystem::free", null)
        const size = Number(info.get_attribute_uint64("filesystem::size"))
        const free = Number(info.get_attribute_uint64("filesystem::free"))
        const gb = (n: number) => n >= 1e12 ? `${(n / 1e12).toFixed(2)} TB` : `${Math.round(n / 1e9)} GB`
        return size ? `${gb(size)} (${gb(free)} available)` : ""
    } catch { return "" }
}

/** Serial, honest: DMI if the firmware exposes a real one, else say so.
 *  Never invent an Apple-style serial. */
function serialNumber(): string {
    try {
        const [ok, bytes] = GLib.file_get_contents("/sys/devices/virtual/dmi/id/product_serial")
        const v = ok ? new TextDecoder().decode(bytes).trim() : ""
        if (v && !/^(none|unknown|not specified|to be filled|default string|0+)$/i.test(v)) return v
    } catch { /* permission-denied on most distros — that is the answer */ }
    return "Not available on this hardware"
}

/** Hero logo moment: the full Veltrix lockup (own navy/blue, never
 *  recoloured) presented on a light plate — the plate is what makes the
 *  navy wordmark legible on a dark window, in both modes. */
function logoHero(): Gtk.Box {
    const plate = new Gtk.Box({
        halign: Gtk.Align.CENTER,
        css_classes: ["about-logo-plate"],
    })
    const pic = new Gtk.Picture({
        width_request: 252,
        height_request: 65,
        halign: Gtk.Align.CENTER,
        valign: Gtk.Align.CENTER,
        css_classes: ["about-logo"],
    })
    pic.set_file(Gio.File.new_for_path(`${SHELL_ROOT}/assets/veltrix/assets/veltrix-logo.svg`))
    plate.append(pic)
    return plate
}

// ── Singleton guard ─────────────────────────────────────────────────────────────
let _instance: Gtk.Window | null = null

// ── Main component ─────────────────────────────────────────────────────────────

/**
 * Creates and presents the About window. If already open, brings it to front.
 * The window is DESTROYED (not hidden) on close so it doesn't block `ags quit`.
 * Call this from a status.connect("notify::about-open") listener in app.ts.
 */
export default function AboutWindow(): Gtk.Window | null {
    if (_instance) {
        _instance.present()
        return _instance
    }

    // Every key label joins this, so the value column starts at the same x on
    // every row whatever the locale does to the words. See the note above it.
    const keyCol = new Gtk.SizeGroup({ mode: Gtk.SizeGroupMode.HORIZONTAL })

    // ── Header ────────────────────────────────────────────────────────────────
    const headerBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4, halign: Gtk.Align.CENTER, margin_bottom: 16 })
    // macOS "About This Mac" shape: product art, the machine's name big,
    // the OS version under it. Art is own-drawn; name/version are real.
    headerBox.append(logoHero())
    headerBox.append(new Gtk.Label({ label: shown(sys.deviceName()), css_classes: ["about-device-name"], halign: Gtk.Align.CENTER }))
    headerBox.append(new Gtk.Label({ label: `Veltrix ${readShellVersion()}`, css_classes: ["about-os-version"], halign: Gtk.Align.CENTER }))
    headerBox.append(new Gtk.Label({ label: shown(sys.osName()), css_classes: ["about-os-name"], halign: Gtk.Align.CENTER }))

    // ── What this computer is ─────────────────────────────────────────────────
    // This window is the SHORT one, deliberately: the machine, the system it
    // runs, and the desktop's own version — the four or five facts somebody
    // opens "About This Computer" to read. Kernel, uptime, Hyprland, GTK and GJS
    // used to be here too; they are diagnostics, they belong to the page that can
    // afford them, and Settings → About now holds a strict SUPERSET of this
    // window. That is the rule (owner's call, 2026-08-25, closing debt #94):
    // window = glanceable summary + a way through, page = the whole detail.
    // The card gives the summary and a "More info…" under it; the full list lives in
    // Settings.
    //
    // Device (hostname) first, like GNOME/Windows About: it disambiguates the
    // machine's name from "Veltrix" in the header, which is the desktop, not the box.
    const specsBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 0, margin_top: 14, margin_bottom: 4, css_classes: ["about-specs-card"] })
    specsBox.append(specRow(keyCol, "Chip", shown(sys.cpuModel())))
    specsBox.append(specRow(keyCol, "Memory", shown(sys.totalRam())))
    specsBox.append(asyncSpecRow(keyCol, t("settings.about.graphics"), sys.graphics()))
    specsBox.append(specRow(keyCol, "Startup disk", shown(startupDisk())))
    specsBox.append(specRow(keyCol, "Serial number", serialNumber()))


    // ── The way through to the detail ─────────────────────────────────────────
    // Without this the summary is a dead end and the rows it dropped are simply
    // gone as far as the person reading is concerned. `openSettingsPage` raises
    // Settings (creating it if needed) and navigates it; the About window stays
    // open behind it.
    const moreBtn = VeltrixButton({ label: t("settings.about.more-info"), halign: Gtk.Align.CENTER })
    moreBtn.margin_top = 16
    moreBtn.connect("clicked", () => { shellActions.openSettingsPage?.("about") })

    // On a compositor that draws the window controls (Hyalo, #708 point 5), the same corner
    // leaves them room — the top-left one when the user put them on the left.
    const leftSlot = controlsSlotWidget(Gtk.Align.START)
    const rightSlot = controlsSlotWidget(Gtk.Align.END)
    // 12 from the window's top and sides, as in every window built on the kit (its header,
    // `.veltrix-window-header`, #921): outside the card, whose content keeps its 24.
    // The normal close buttons are prepended to this row once the window exists (below):
    // full traffic lights, on the side the user's button-layout says, beside the slot
    // in for where the compositor draws none. The row sizes to the buttons now (12 px,
    // where the old close button set it), so the card below sits a little higher than the
    // 48 from the top the old row gave it.
    const controlsStart = new Gtk.Box({ orientation: Gtk.Orientation.HORIZONTAL, spacing: 8, valign: Gtk.Align.CENTER })
    controlsStart.append(leftSlot)
    const controlsRow = new Gtk.CenterBox({ margin_top: 12, margin_start: 12, margin_end: 12, margin_bottom: 12 })
    controlsRow.set_start_widget(controlsStart)
    const controlsEnd = new Gtk.Box({ halign: Gtk.Align.END })
    controlsEnd.append(rightSlot)
    controlsRow.set_end_widget(controlsEnd)

    // ── Card ──────────────────────────────────────────────────────────────────
    // The content starts where it did, 48 from the top: the row's 12, the capsule's 24 and 12.
    const card = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, margin_top: 0, margin_bottom: 24, margin_start: 24, margin_end: 24, width_request: CARD_WIDTH })
    card.append(headerBox)
    card.append(specsBox)
    card.append(moreBtn)
    const body = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
    body.append(controlsRow)
    body.append(card)

    // Window chrome = the SAME CSS glass as Settings (.veltrix-window-glass →
    // glass(floating)), NOT a Cairo SquircleContainer. A real window already gets
    // Hyprland's 1px border + rounding at its rect; the Cairo card was drawn 2px
    // inside that rect (drawSquircle techInset) and gloss paints its own 1px
    // specular rims regardless of borderColor — together they read as a double
    // border no borderColor tweak can turn off. The CSS route also makes the
    // About follow the user's window-opacity token instead of a hardcoded alpha.
    // ── Window ────────────────────────────────────────────────────────────────
    // The kit's window: the undecorated toplevel, the glass card, the per-window
    // app-id, Escape, and ONE close path that the card's button, the compositor's
    // request and the status flag all go through. About passes no `header` — its
    // close button lives INSIDE the card, on the corner diagonal — and no
    // `sidebar`, which is the only thing that would make it the two-pane layout.
    //
    // Float + center come from a static window rule in hyprland.lua, matched on the
    // "About VELTRIX" title below — read the note on that rule before changing this
    // string or wrapping it in `t()`: a static effect is matched against the title
    // the toplevel was BORN with, and it is the only thing that tells this window
    // apart from Settings at that instant. CI checks the two still agree.
    // The old `hyprctl keyword windowrulev2` calls here were rejected by the Lua
    // parser ("Use eval.") and have been removed.
    let sigId = 0
    let shell: VeltrixWindowResult
    shell = VeltrixWindow({
        app,
        title: "About VELTRIX",
        name: "veltrix-about",
        // Its own identity, since 2026-08-31. It used to declare `veltrix-settings`
        // — Settings' app-id — on the reasoning that About had no desktop entry of
        // its own and would lose its icon everywhere. What that actually bought was
        // a dock that could not tell the two apart: opening About took over the
        // pinned Settings icon, and with both open the dock GROUPED them under it,
        // two windows under one identity, neither of them named About. Related is
        // not identical (#94 settled that they are a summary and its detail), and
        // the dock is where the difference shows.
        //
        // The icon objection was real and is answered rather than accepted:
        // `config/applications/veltrix-about.desktop` is the registry entry
        // `resolveWindowApp` resolves this class through. `NoDisplay=true`, so it
        // names the window without becoming a launcher in the app grid.
        //
        // ⚠️ This does NOT move the window rule. See hyprland.lua → float-about.
        appId: "veltrix-about",
        cssClasses: ["about-floating-window"],
        glassClasses: ["about-window-card"],
        // min = max = CARD_WIDTH: the clamp is the ceiling the card's own
        // `width_request` cannot be (see the note on the constant).
        content: VeltrixClamp(body, CARD_WIDTH + 48, false, CARD_WIDTH + 48),
        // Resizable so the green light is real (2026-12-28: full traffic
        // lights on every system app — maximize fills the working area,
        // the card stays clamped and centred).
        resizable: true,
        closeOnEscape: true,
        // DESTROY, not hide: a hidden window keeps the application alive.
        closeMode: "destroy",
        onClose: () => {
            if (sigId) safeDisconnect(status, sigId)
            _instance = null
            // Runs BEFORE the destroy, so the listener below sees `_instance`
            // already null and does not ask to close a window that is closing.
            status.about_open = false
        },
    })
    const win = shell.window
    _instance = win
    // Full traffic lights (2026-12-28): close / minimize / maximize, all
    // working — minimize hides (AboutWindow() presents the instance
    // again), maximize fills the working area. One row at each end of
    // the controls row, only the user's side shows — the fallback where
    // the compositor draws none, hidden where it draws its own.
    const closeBtnStart = normalWindowControls(win, ["close", "minimize", "maximize"])
    controlsStart.prepend(closeBtnStart)
    closeBtnStart.visible = readControlsSide() === "left"
    const closeBtnEnd = normalWindowControls(win, ["close", "minimize", "maximize"])
    controlsEnd.prepend(closeBtnEnd)
    closeBtnEnd.visible = readControlsSide() === "right"
    attachWindowControls(win, [
        { widget: leftSlot, when: side => side === "left" },
        { widget: rightSlot, when: side => side === "right" },
    ], [
        { widget: closeBtnStart, when: () => readControlsSide() === "left" },
        { widget: closeBtnEnd, when: () => readControlsSide() === "right" },
    ], ["close", "minimize", "maximize"])

    // Closed from elsewhere (the Settings row, an IPC action) — same path.
    sigId = status.connect("notify::about-open", () => {
        if (!status.about_open && _instance === win) shell.close()
    })

    win.present()
    return win
}
