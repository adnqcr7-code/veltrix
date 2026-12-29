import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import {
    sanitiseLayout, clampCentrePx, cloneLayout, LAYOUT_DEFAULTS,
    type LockLayout, type LockElementId,
} from "./lock-layout"
import { DEPTH_STYLES } from "./lock-depth"
import { setAccentRim, setFocusRimEnabled } from "./veltrix-kit/platform/glass-capsule"
import { playEntrance } from "./entrance"

// ── Applying a lock layout (ui/lib/lock-layout.ts) ───────────────────────
// One composition engine for three hosts: the lockscreen, the greeter and
// the Settings editor's live preview. The elements are the REAL widgets
// (the auth card split into avatar / identity / pill / extras, the real
// clock, the real power bar); this file only positions and restyles them.
//
// Placement is a Gtk.Fixed whose children sit at normalized centres,
// clamped on-screen with an overscan inset on every relayout — an element
// can be dragged to a corner in the editor and still cannot leave the
// surface, whatever resolution the surface turns out to be. Sizes are px
// at a 1280-wide reference, multiplied by the host's scale (1 on the auth
// surfaces, previewWidth/1280 in Settings).
//
// AUTH SAFETY, restated where it is enforced:
//   • the pill is never hidden and its width floors at 260 (sanitise);
//   • the password entry takes focus on map, and any printable keypress
//     that lands elsewhere on the surface refocuses it — keyboard-only
//     unlock works in every layout, even with the pill in a corner;
//   • Fixed children are added in FOCUS_ORDER (pill, extras, power, then
//     the non-focusable hero pieces), so Tab order never follows the
//     visual arrangement into a trap;
//   • Ctrl+Shift+R restores the default layout live on either auth
//     surface — the escape hatch if a layout ever reads as broken;
//   • extras (error line is with the pill; session selector, user
//     switcher, PAM prompts) anchor under the pill and are not movable,
//     so auth-adjacent controls cannot be lost either.

export interface LayoutElements {
    clock: Gtk.Widget
    avatar: Gtk.Widget
    identity: Gtk.Widget
    /** Pill + error slot, as one movable group. */
    pill: Gtk.Widget
    /** Greeter-only controls under the pill; null on the lockscreen. */
    extras: Gtk.Widget | null
    power: Gtk.Widget
    /** The real password entry (auth surfaces) — focus guarantees. */
    entry?: Gtk.Widget | null
    /** The entry inside the pill, for width; defaults to `entry`. */
    pillEntry?: Gtk.Widget | null
}

export interface ApplyOpts {
    /** px multiplier vs the 1280 reference; a function re-reads per layout. */
    scale: number | (() => number)
    /** True on lock/greeter: focus-ring colour, autofocus, reset shortcut.
     *  False in Settings, where the shell's own capsules must not change. */
    authSurface: boolean
    /** Clock element width as a fraction of the surface (depth hero). */
    clockWidthFrac?: number
    /** Put the clock in its own Fixed (handle.clockFixed) so the host can
     *  stack the depth cutout between clock and the rest. */
    separateClockLayer?: boolean
    onReset?: () => void
}

export interface LayoutHandle {
    fixed: Gtk.Fixed
    clockFixed: Gtk.Fixed
    setLayout(layout: LockLayout): void
    getLayout(): LockLayout
    /** Pixel centre of an element in Fixed coordinates (editor guides). */
    centrePx(id: LockElementId): { x: number; y: number } | null
    relayout(): void
}

let scopeSeq = 0

const shade = (hex: string, f: number): string => {
    const n = parseInt(hex.slice(1), 16)
    const ch = (v: number) => Math.max(0, Math.min(255, Math.round(f < 1 ? v * f : v + (255 - v) * (f - 1))))
    return "#" + [ch(n >> 16), ch((n >> 8) & 255), ch(n & 255)]
        .map(v => v.toString(16).padStart(2, "0")).join("")
}

const rgba = (hex: string, a: number): string => {
    const n = parseInt(hex.slice(1), 16)
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a.toFixed(3)})`
}

/** Dynamic sheet for one layout instance, scoped to its Fixed so the
 *  Settings preview and a real surface can never restyle each other.
 *  Colours here are the USER's picks from the config, not theme tokens —
 *  that is the feature. Everything else (glass, shadows) stays with the
 *  greeter sheet / settings sheet rules for the same classes. */
function layoutCss(scope: string, l: LockLayout, scale: number): string {
    const s = (v: number) => Math.max(1, Math.round(v * scale))
    const style = DEPTH_STYLES[l.clock.style] ?? DEPTH_STYLES.thin
    const clockPx = s(88 * l.clock.size)
    const datePx = s(Math.max(11, 17 * Math.min(l.clock.size, 1.4)))
    const radius = l.avatar.shape === "squircle" ? "30%" : "9999px"
    const ring = l.avatar.ringWidth > 0
        ? `border: ${Math.max(1, Math.round(l.avatar.ringWidth * scale))}px solid ${l.avatar.ringColor};`
        : "border: none; box-shadow: 0 16px 38px rgba(0,0,0,0.34);"
    return `
.${scope} .greeter-clock { font-size: ${clockPx}px; color: ${l.clock.color};
    font-family: ${style.family}; font-weight: ${style.weight}; }
.${scope} .greeter-date { font-size: ${datePx}px; color: ${rgba(l.clock.color, 0.82)}; }
.${scope} .ll-avatar .greeter-avatar, .${scope} .ll-avatar.greeter-avatar {
    border-radius: ${radius}; ${ring} }
.${scope} .greeter-username { font-size: ${s(22 * l.identity.size)}px; color: ${l.identity.color}; }
.${scope} .greeter-welcome { font-size: ${s(15 * l.identity.size)}px; color: ${rgba(l.identity.color, 0.72)}; }
.${scope} .mac-password-pill { background-color: ${rgba(l.pill.tintColor, l.pill.tintOpacity)};
    border-radius: 9999px;
    ${l.focusRing.enabled
        ? `box-shadow: 0 0 0 2px ${rgba(l.focusRing.color, 0.85)}, 0 0 26px ${rgba(l.focusRing.color, 0.28)}, 0 14px 34px rgba(0,0,0,0.28);`
        : "box-shadow: 0 14px 34px rgba(0,0,0,0.28);"} }
.${scope} .mac-password-pill.mac-pill-error {
    box-shadow: 0 0 0 2px rgba(255,90,80,0.70), 0 0 28px rgba(255,69,58,0.28), 0 14px 34px rgba(0,0,0,0.28); }
.${scope} .greeter-login-btn.mac-arrow-btn {
    background-image: linear-gradient(to bottom, ${shade(l.pill.arrowColor, 1.18)}, ${shade(l.pill.arrowColor, 0.72)});
    box-shadow: 0 5px 16px ${rgba(l.pill.arrowColor, 0.45)}, inset 0 1px 0 rgba(255,255,255,0.28); }
.${scope} .greeter-login-btn.mac-arrow-btn:hover {
    background-image: linear-gradient(to bottom, ${shade(l.pill.arrowColor, 1.35)}, ${shade(l.pill.arrowColor, 0.85)}); }
.${scope} .mac-power-icon, .${scope} .mac-power-label { color: ${rgba(l.power.color, 0.78)}; }
.${scope} .mac-power-btn:hover .mac-power-icon,
.${scope} .mac-power-btn:hover .mac-power-label { color: ${l.power.color}; }
`
}

export function applyLockLayout(
    elements: LayoutElements, initial: LockLayout, opts: ApplyOpts,
): LayoutHandle {
    let layout = sanitiseLayout(initial)
    const scope = `ll-scope-${++scopeSeq}`
    const fixed = new Gtk.Fixed({ hexpand: true, vexpand: true, css_classes: [scope] })

    const provider = new Gtk.CssProvider()
    const display = Gdk.Display.get_default()
    if (display) Gtk.StyleContext.add_provider_for_display(
        display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION + 10)
    fixed.connect("destroy", () => {
        if (display) Gtk.StyleContext.remove_provider_for_display(display, provider)
    })

    elements.clock.add_css_class("ll-clock")
    elements.avatar.add_css_class("ll-avatar")
    elements.identity.add_css_class("ll-identity")
    elements.pill.add_css_class("ll-pill")
    elements.power.add_css_class("ll-power")
    for (const w of [elements.clock, elements.avatar, elements.identity]) {
        w.set_can_focus(false)
        // Hero pieces never swallow a click meant for the pill under them.
        if (opts.authSurface) w.set_can_target(false)
    }

    // FOCUS_ORDER: pill (entry → arrow), extras, power, then hero pieces.
    // Visual stacking follows the same order; the clock sits under the
    // depth cutout by host composition, not by order here.
    fixed.put(elements.pill, 0, 0)
    if (elements.extras) fixed.put(elements.extras, 0, 0)
    fixed.put(elements.power, 0, 0)
    const clockFixed = new Gtk.Fixed({ hexpand: true, vexpand: true, css_classes: [scope] })
    if (opts.separateClockLayer) clockFixed.put(elements.clock, 0, 0)
    else fixed.put(elements.clock, 0, 0)
    fixed.put(elements.avatar, 0, 0)
    fixed.put(elements.identity, 0, 0)

    const scaleOf = () => typeof opts.scale === "function" ? opts.scale() : opts.scale
    const centres = new Map<LockElementId, { x: number; y: number }>()

    const natural = (w: Gtk.Widget): { w: number; h: number } => {
        const [, natW] = w.measure(Gtk.Orientation.HORIZONTAL, -1)
        const [, natH] = w.measure(Gtk.Orientation.VERTICAL, natW)
        return { w: Math.max(1, natW), h: Math.max(1, natH) }
    }

    let lastKey = ""
    const relayout = () => {
        const W = fixed.get_width(), H = fixed.get_height()
        if (W < 50 || H < 50) return
        const scale = scaleOf()
        // Naturals in the key: the greeter's extras grow when a PAM prompt
        // appears, the clock's width changes with the minute, and the
        // avatar's child swaps on user switch — all must re-place even
        // though neither surface nor layout changed.
        const avatarChild = elements.avatar.get_first_child()
        const key = `${W}x${H}@${scale}:${JSON.stringify(layout)}:` +
            [elements.clock, elements.identity, elements.pill, elements.power,
             ...(elements.extras ? [elements.extras] : [])]
                .map(wd => { const n = natural(wd); return `${n.w}x${n.h}` }).join(",") +
            `:${avatarChild?.width_request ?? 0}`
        if (key === lastKey) return
        lastKey = key

        provider.load_from_string(layoutCss(scope, layout, scale))

        // Sizes first (they feed the clamp), then positions.
        const avatarPx = Math.max(24, Math.round(layout.avatar.size * scale))
        let w = elements.avatar.get_first_child()
        while (w) {
            w.width_request = avatarPx
            w.height_request = avatarPx
            if (w instanceof Gtk.Image) w.pixel_size = Math.round(avatarPx * 0.625)
            w = w.get_next_sibling()
        }
        const pillEntry = elements.pillEntry ?? elements.entry
        if (pillEntry) {
            pillEntry.width_request = Math.min(
                Math.round(layout.pill.width * scale), Math.max(200, W - 48))
        }
        elements.identity.visible = !layout.identity.hidden
        if (opts.clockWidthFrac) {
            elements.clock.width_request = Math.round(W * opts.clockWidthFrac)
        }

        const place = (id: LockElementId, widget: Gtk.Widget, pos: { x: number; y: number }) => {
            const nat = natural(widget)
            const c = clampCentrePx(pos.x * W, pos.y * H, nat.w, nat.h, W, H)
            centres.set(id, c)
            const host = id === "clock" && opts.separateClockLayer ? clockFixed : fixed
            host.move(widget, Math.round(c.x - nat.w / 2), Math.round(c.y - nat.h / 2))
            return { c, nat }
        }
        place("clock", elements.clock, layout.clock)
        place("avatar", elements.avatar, layout.avatar)
        place("identity", elements.identity, layout.identity)
        const pill = place("pill", elements.pill, layout.pill)
        place("power", elements.power, layout.power)
        if (elements.extras) {
            // Anchored under the pill, clamped like everything else.
            const nat = natural(elements.extras)
            const c = clampCentrePx(pill.c.x, pill.c.y + pill.nat.h / 2 + nat.h / 2 + 4,
                nat.w, nat.h, W, H)
            fixed.move(elements.extras, Math.round(c.x - nat.w / 2), Math.round(c.y - nat.h / 2))
        }

        if (opts.authSurface) {
            setFocusRimEnabled(layout.focusRing.enabled)
            setAccentRim(layout.focusRing.color)
        }
    }

    // Relayout when the surface is sized/resized. A tick callback that
    // no-ops on an unchanged key is cheaper than guessing which signal
    // this host emits, and it self-heals after hotplug/resize.
    fixed.add_tick_callback(() => { relayout(); return GLib.SOURCE_CONTINUE })
    fixed.connect("map", () => relayout())

    if (opts.authSurface && elements.entry) {
        const entry = elements.entry
        let focusedOnce = false
        entry.connect("map", () => {
            if (focusedOnce) return
            focusedOnce = true
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                entry.grab_focus()
                return GLib.SOURCE_REMOVE
            })
        })
        // Keyboard-only guarantee: typing anywhere on the surface lands
        // in the password field unless another entry owns the keyboard
        // (the greeter's visible PAM prompt). Never consumes the key.
        const keys = new Gtk.EventControllerKey()
        keys.connect("key-pressed", (_c: any, keyval: number, _code: number, state: number) => {
            const mods = state & (Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.ALT_MASK)
            if ((state & Gdk.ModifierType.CONTROL_MASK) &&
                (state & Gdk.ModifierType.SHIFT_MASK) &&
                (keyval === Gdk.KEY_r || keyval === Gdk.KEY_R)) {
                layout = sanitiseLayout(cloneLayout(LAYOUT_DEFAULTS))
                lastKey = ""
                relayout()
                opts.onReset?.()
                entry.grab_focus()
                return true
            }
            if (mods) return false
            const root = fixed.get_root() as Gtk.Window | null
            const focus = root?.get_focus()
            if (focus === entry || focus instanceof Gtk.Entry || focus instanceof Gtk.PasswordEntry)
                return false
            const ch = Gdk.keyval_to_unicode(keyval)
            if (ch >= 0x20 || keyval === Gdk.KEY_BackSpace) entry.grab_focus()
            return false
        })
        fixed.add_controller(keys)
    }

    return {
        fixed,
        clockFixed,
        setLayout(next: LockLayout) {
            layout = sanitiseLayout(next)
            lastKey = ""
            relayout()
        },
        getLayout: () => cloneLayout(layout),
        centrePx: (id) => centres.get(id) ?? null,
        relayout,
    }
}

/** Split the shared auth card's column into the layout's movable pieces.
 *  Visual reparent only — same widgets, same handlers, same submit path
 *  (the PasswordPill.ts rule). Call AFTER makePasswordPill + the welcome
 *  label insert. Returns null if the card's shape is not what this
 *  expects, so the caller can keep the classic column composition. */
export function splitAuthCard(cardWidget: Gtk.Box): {
    avatar: Gtk.Widget; identity: Gtk.Widget; pill: Gtk.Widget; extras: Gtk.Widget
} | null {
    try {
        const children: Gtk.Widget[] = []
        let w = cardWidget.get_first_child()
        while (w) { children.push(w); w = w.get_next_sibling() }
        // [avatar, username, welcome, pillOverlay, errorSlot, ...extras]
        if (children.length < 5) return null
        const [avatar, username, welcome, pillOverlay, errorSlot, ...rest] = children
        for (const c of children) cardWidget.remove(c)
        for (const c of [avatar, username, welcome, pillOverlay]) {
            c.margin_top = 0; c.margin_bottom = 0
        }
        const identity = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL, spacing: 3,
            halign: Gtk.Align.CENTER,
        })
        username.halign = Gtk.Align.CENTER
        welcome.halign = Gtk.Align.CENTER
        identity.append(username)
        identity.append(welcome)
        const pill = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL, spacing: 0,
            halign: Gtk.Align.CENTER,
        })
        pill.append(pillOverlay)
        errorSlot.margin_top = 6
        pill.append(errorSlot)
        const extras = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL, spacing: 0,
            halign: Gtk.Align.CENTER,
        })
        for (const c of rest) extras.append(c)
        return { avatar, identity, pill, extras }
    } catch {
        return null
    }
}

/** Entrance for the split pieces (the card column's own entrance no
 *  longer covers them once they live in the Fixed). */
export function playLayoutEntrance(elements: LayoutElements): void {
    for (const w of [elements.avatar, elements.identity, elements.pill, elements.power])
        playEntrance(w, { rise: 21 })
}
