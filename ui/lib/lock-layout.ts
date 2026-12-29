import GLib from "gi://GLib"
import { writeFile } from "./veltrix-kit/platform/file"
import type { DepthClockStyle } from "./lock-depth"

// ── Lock-screen layout editor (owner, 2026-12-28) ────────────────────────
// Free placement + styling for every element of the lock screen and the
// greeter: clock, avatar, name/welcome, password pill, power row. Edited
// in Settings → Appearance → Lock Screen → Customize (a live, draggable
// preview), applied by both auth surfaces through ui/lib/lock-layout-apply.ts.
//
// Config: ~/.config/veltrix/lock-layout.json (the session user's copy; the
// lockscreen and Settings read it) with a world-readable mirror at
// /var/tmp/veltrix/lock-layout.json for the greeter, which runs as a system
// user outside the session — the lock-depth.json / region.json pattern.
// The mirror is a per-username map, so the greeter applies the layout of
// the user it is about to log in. No secrets in either file: positions,
// sizes and colours only.
//
// Positions are element CENTRES in normalized surface coordinates
// (0..1 × 0..1), so one layout survives a resolution/monitor change.
// AUTH SAFETY is structural, not a promise: every position is clamped
// on-screen with an overscan inset at apply time (clampCentre below), the
// password pill can never be hidden or shrunk below a usable width, a
// corrupt config sanitises to the default layout, and Ctrl+Shift+R on
// either surface restores the default live (lock-layout-apply.ts).
//
// Clock style/colour/size compose with the depth effect
// (ui/lib/lock-depth.ts): the editor's clock controls write BOTH files,
// and the surfaces build the DepthClock from the depth config with this
// layout's clock size/style/colour folded in — position and size come
// from here, the segmentation/cutout verdict stays depth's.

export type LockElementId = "clock" | "avatar" | "identity" | "pill" | "power"

export interface ElementPos { x: number; y: number }

export interface LockLayout {
    version: 1
    clock: ElementPos & {
        /** Multiplier, 0.4 (small) – 2.2 (huge). Depth band clamps to 1.5. */
        size: number
        style: DepthClockStyle
        /** "#rrggbb" — also written to the depth config as its custom colour. */
        color: string
    }
    avatar: ElementPos & {
        /** Diameter in px at the 1280-wide reference. */
        size: number
        shape: "circle" | "squircle"
        ringColor: string
        /** Ring width px; 0 = no ring. */
        ringWidth: number
    }
    identity: ElementPos & {
        /** Multiplier on the name/welcome type sizes. */
        size: number
        color: string
        hidden: boolean
    }
    pill: ElementPos & {
        /** Width px at the 1280-wide reference. Never below 260. */
        width: number
        arrowColor: string
        tintColor: string
        /** Tint strength 0–0.85, painted behind the glass capsule. */
        tintOpacity: number
    }
    focusRing: { enabled: boolean; color: string }
    power: ElementPos & { color: string }
}

/** The composition both surfaces shipped with (macOS classic): clock in
 *  the upper third, identity stack centred, power row at the bottom. */
export const LAYOUT_DEFAULTS: LockLayout = {
    version: 1,
    clock: { x: 0.5, y: 0.17, size: 1, style: "thin", color: "#ffffff" },
    avatar: { x: 0.5, y: 0.5, size: 92, shape: "circle", ringColor: "#ffffff", ringWidth: 2 },
    identity: { x: 0.5, y: 0.6, size: 1, color: "#ffffff", hidden: false },
    pill: { x: 0.5, y: 0.68, width: 400, arrowColor: "#027cfe", tintColor: "#000000", tintOpacity: 0 },
    focusRing: { enabled: true, color: "#48d9e8" },
    power: { x: 0.5, y: 0.94, color: "#ffffff" },
}

export type LayoutPresetId = "macos" | "depth" | "minimal"

/** Presets are whole layouts (+ whether the depth effect is on, applied
 *  by the editor alongside). Reset = the macOS classic preset. */
export const LAYOUT_PRESETS: Record<LayoutPresetId, { label: string; depth: boolean; layout: LockLayout }> = {
    macos: { label: "macOS classic", depth: false, layout: LAYOUT_DEFAULTS },
    depth: {
        label: "Huge depth clock", depth: true,
        layout: {
            version: 1,
            clock: { x: 0.5, y: 0.24, size: 1.5, style: "condensed", color: "#ffffff" },
            avatar: { x: 0.5, y: 0.62, size: 92, shape: "circle", ringColor: "#ffffff", ringWidth: 2 },
            identity: { x: 0.5, y: 0.71, size: 1, color: "#ffffff", hidden: false },
            pill: { x: 0.5, y: 0.79, width: 400, arrowColor: "#027cfe", tintColor: "#000000", tintOpacity: 0 },
            focusRing: { enabled: true, color: "#48d9e8" },
            power: { x: 0.5, y: 0.94, color: "#ffffff" },
        },
    },
    minimal: {
        label: "Minimal", depth: false,
        layout: {
            version: 1,
            clock: { x: 0.5, y: 0.14, size: 0.55, style: "thin", color: "#ffffff" },
            avatar: { x: 0.5, y: 0.46, size: 56, shape: "circle", ringColor: "#ffffff", ringWidth: 0 },
            identity: { x: 0.5, y: 0.54, size: 0.9, color: "#ffffff", hidden: true },
            pill: { x: 0.5, y: 0.58, width: 340, arrowColor: "#027cfe", tintColor: "#000000", tintOpacity: 0.25 },
            focusRing: { enabled: true, color: "#48d9e8" },
            power: { x: 0.5, y: 0.94, color: "#ffffff" },
        },
    },
}

/** Keyboard traversal on both auth surfaces, whatever the layout: the
 *  password field first (it also takes focus on map), then its arrow,
 *  then greeter extras (session/user switcher), then power. The apply
 *  layer puts the Fixed children in this order; the probe pins it. */
export const FOCUS_ORDER = ["password", "arrow", "extras", "power"] as const

/** Overscan inset: no element's box comes closer than this to an edge. */
export const OVERSCAN_PX = 24

/** Layouts are plain JSON; GJS has no structuredClone. */
export const cloneLayout = (l: LockLayout): LockLayout => JSON.parse(JSON.stringify(l))

const clamp = (v: number, lo: number, hi: number) =>
    Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo

const isHex = (v: unknown): v is string =>
    typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v)

const STYLES = ["condensed", "thin", "rounded", "bold", "serif", "mono"]

const num = (v: any, lo: number, hi: number, dflt: number) =>
    Number.isFinite(v) ? clamp(v, lo, hi) : dflt

function pos(raw: any, dflt: ElementPos): ElementPos {
    return { x: num(raw?.x, 0.02, 0.98, dflt.x), y: num(raw?.y, 0.02, 0.98, dflt.y) }
}

/** Any input → a layout that is safe to apply. Corrupt JSON, wrong types,
 *  NaN, off-screen positions, a 10px pill: all land on bounded values,
 *  missing pieces on the defaults. This is the fail-safe: the surfaces
 *  call it on whatever was on disk and always come up usable. */
export function sanitiseLayout(raw: any): LockLayout {
    const d = LAYOUT_DEFAULTS
    if (!raw || typeof raw !== "object") return cloneLayout(d)
    const c = raw.clock ?? {}, a = raw.avatar ?? {}, i = raw.identity ?? {}
    const p = raw.pill ?? {}, f = raw.focusRing ?? {}, w = raw.power ?? {}
    return {
        version: 1,
        clock: {
            ...pos(c, d.clock),
            size: num(c.size, 0.4, 2.2, d.clock.size),
            style: STYLES.includes(c.style) ? c.style : d.clock.style,
            color: isHex(c.color) ? c.color.toLowerCase() : d.clock.color,
        },
        avatar: {
            ...pos(a, d.avatar),
            size: num(a.size, 48, 220, d.avatar.size),
            shape: a.shape === "squircle" ? "squircle" : "circle",
            ringColor: isHex(a.ringColor) ? a.ringColor.toLowerCase() : d.avatar.ringColor,
            ringWidth: Number.isFinite(a.ringWidth) ? clamp(a.ringWidth, 0, 8) : d.avatar.ringWidth,
        },
        identity: {
            ...pos(i, d.identity),
            size: num(i.size, 0.6, 1.8, d.identity.size),
            color: isHex(i.color) ? i.color.toLowerCase() : d.identity.color,
            hidden: i.hidden === true,
        },
        pill: {
            ...pos(p, d.pill),
            // The floor is an auth guarantee, not a taste bound: narrower
            // than 260 and the peek/caps icons crowd out the text.
            width: num(p.width, 260, 720, d.pill.width),
            arrowColor: isHex(p.arrowColor) ? p.arrowColor.toLowerCase() : d.pill.arrowColor,
            tintColor: isHex(p.tintColor) ? p.tintColor.toLowerCase() : d.pill.tintColor,
            tintOpacity: Number.isFinite(p.tintOpacity) ? clamp(p.tintOpacity, 0, 0.85) : 0,
        },
        focusRing: {
            enabled: f.enabled !== false,
            color: isHex(f.color) ? f.color.toLowerCase() : d.focusRing.color,
        },
        power: {
            ...pos(w, d.power),
            color: isHex(w.color) ? w.color.toLowerCase() : d.power.color,
        },
    }
}

export function presetLayout(id: LayoutPresetId): LockLayout {
    return sanitiseLayout(cloneLayout(LAYOUT_PRESETS[id].layout))
}

/** Clamp an element centre (px) so its whole box stays on the surface
 *  with the overscan inset. An element wider than the surface centres. */
export function clampCentrePx(
    cx: number, cy: number, elW: number, elH: number, surfW: number, surfH: number,
): { x: number; y: number } {
    const insetX = Math.min(OVERSCAN_PX, Math.max(0, (surfW - elW) / 2))
    const insetY = Math.min(OVERSCAN_PX, Math.max(0, (surfH - elH) / 2))
    const loX = elW / 2 + insetX, hiX = surfW - elW / 2 - insetX
    const loY = elH / 2 + insetY, hiY = surfH - elH / 2 - insetY
    return {
        x: loX > hiX ? surfW / 2 : clamp(cx, loX, hiX),
        y: loY > hiY ? surfH / 2 : clamp(cy, loY, hiY),
    }
}

/** Snap a dragged centre to the surface centre lines and to other
 *  elements' centre lines, within `threshold` px. Returns the snapped
 *  centre plus which guide lines to draw (null = no snap on that axis). */
export function snapCentrePx(
    cx: number, cy: number, surfW: number, surfH: number,
    others: Array<{ x: number; y: number }>, threshold = 8,
): { x: number; y: number; guideX: number | null; guideY: number | null } {
    const xs = [surfW / 2, ...others.map(o => o.x)]
    const ys = [surfH / 2, ...others.map(o => o.y)]
    let x = cx, y = cy, guideX: number | null = null, guideY: number | null = null
    for (const gx of xs) if (Math.abs(cx - gx) <= threshold) { x = gx; guideX = gx; break }
    for (const gy of ys) if (Math.abs(cy - gy) <= threshold) { y = gy; guideY = gy; break }
    return { x, y, guideX, guideY }
}

// ── Persistence ──────────────────────────────────────────────────────────

const MIRROR_PATH = "/var/tmp/veltrix/lock-layout.json"

function userConfigPath(): string {
    return `${GLib.get_user_config_dir()}/veltrix/lock-layout.json`
}

function readJson(path: string): any {
    try {
        const [ok, data] = GLib.file_get_contents(path)
        if (!ok) return null
        return JSON.parse(new TextDecoder().decode(data as Uint8Array))
    } catch {
        return null
    }
}

/** "user" = the session user's copy (lockscreen, Settings). "mirror" =
 *  the greeter-readable per-username map; pass the login target. A
 *  missing/corrupt file is the default layout, never a throw. */
export function readLockLayout(source: "user" | "mirror", username?: string): LockLayout {
    if (source === "user") return sanitiseLayout(readJson(userConfigPath()))
    const mirror = readJson(MIRROR_PATH)
    const entry = username && mirror && typeof mirror === "object" ? mirror[username] : null
    return sanitiseLayout(entry)
}

/** Persist (session processes only) + refresh this user's greeter mirror
 *  entry, preserving other users' entries. */
export function writeLockLayout(layout: LockLayout): void {
    const clean = sanitiseLayout(layout)
    try {
        const dir = `${GLib.get_user_config_dir()}/veltrix`
        if (!GLib.file_test(dir, GLib.FileTest.EXISTS)) GLib.mkdir_with_parents(dir, 0o755)
        writeFile(userConfigPath(), JSON.stringify(clean, null, 2))
    } catch (e) {
        console.warn("[lock-layout] could not write config:", e)
    }
    try {
        const dir = "/var/tmp/veltrix"
        if (!GLib.file_test(dir, GLib.FileTest.EXISTS)) GLib.mkdir_with_parents(dir, 0o755)
        const mirror = readJson(MIRROR_PATH)
        const map = mirror && typeof mirror === "object" && !Array.isArray(mirror) ? mirror : {}
        map[GLib.get_user_name()] = clean
        writeFile(MIRROR_PATH, JSON.stringify(map, null, 2), 0o644)
    } catch (e) {
        console.warn("[lock-layout] could not write greeter mirror:", e)
    }
}

/** Fold a clock change made in the depth panel into the layout, so the
 *  two panels never disagree about the clock they share. */
export function syncLayoutClock(partial: Partial<LockLayout["clock"]>): void {
    const layout = readLockLayout("user")
    Object.assign(layout.clock, partial)
    writeLockLayout(layout)
}
