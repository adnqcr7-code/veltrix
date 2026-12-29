import { resolveWallpaper } from "./wallpaper"
import GLib from "gi://GLib"
import { execAsync } from "./process"
import { writeFile } from "./veltrix-kit/platform/file"

// ── Lock-screen depth effect (owner, 2026-12-28) ─────────────────────────
// The iOS lock screen: a huge clock BEHIND the wallpaper's foreground, so
// peaks / treeline / palms occlude the digits. Three pieces:
//
//   bin/veltrix-depth-mask   segmentation, run ONCE when a wallpaper is
//                            set (local Depth Anything V2 Small, optional
//                            37 MB download — never bundled, never at
//                            lock/login time), cached per content hash.
//   this file                the config both surfaces read, the clock
//                            styles/colours, and the ensure-cutout call.
//   ui/lib/depth-clock.ts    the Cairo/Pango clock (gradient digits).
//
// Config lives at ~/.config/veltrix/lock-depth.json (the session user's
// copy; the lockscreen reads it) with a world-readable mirror at
// /var/tmp/veltrix/lock-depth.json for the greeter, which runs as a system
// user outside the session — the region.json pattern (core/RegionSync.ts).
// The mirror's wallpaper/cutout point at the helper's mirrored copies in
// the same directory, because the greeter cannot read the user's home or
// cache. No secrets in either file: style choices and image paths.
//
// Safety contract: `verdict` is "depth" only when the helper measured the
// foreground covering ≤40% of the clock band (digits stay readable) with
// a real subject in frame. Anything else — no model, no cutout, stale
// wallpaper, abstract image — and both surfaces draw the clock normally,
// on top. Auth is never involved: avatar/password render above the
// cutout in every composition.

export type DepthClockStyle = "condensed" | "thin" | "rounded" | "bold" | "serif" | "mono"

export interface LockDepthConfig {
    enabled: boolean
    style: DepthClockStyle
    /** Preset id (DEPTH_COLOURS) or a custom "#rrggbb". */
    color: string
    /** Clock size multiplier, 0.6–1.5. */
    size: number
    /** Wallpaper the cutout was computed for ("" = none yet). */
    wallpaper: string
    /** Foreground cutout PNG ("" = none). Mirror copy on the greeter. */
    cutout: string
    verdict: "depth" | "flat" | ""
    /** Measured foreground coverage of the clock band, 0–1. */
    coverage: number
}

export const DEPTH_DEFAULTS: LockDepthConfig = {
    enabled: true,
    style: "condensed",
    color: "glass",
    size: 1,
    wallpaper: "",
    cutout: "",
    verdict: "",
    coverage: 0,
}

/** Font stacks are real Arch families with graceful fallback — Pango walks
 *  the list, so a missing family degrades to the next, never to tofu.
 *  Optional packages that sharpen each style (none required):
 *  condensed → ttf-oswald / ttf-barlow (AUR/extra), rounded →
 *  ttf-quicksand / ttf-comfortaa, serif → ttf-playfair-display,
 *  mono → ttf-jetbrains-mono. Inter + Noto + DejaVu ship with Veltrix. */
export const DEPTH_STYLES: Record<DepthClockStyle, {
    label: string
    family: string
    weight: number
    /** Vertical stretch of the glyphs (the reference's tall digits). */
    yScale: number
    condensed: boolean
}> = {
    condensed: { label: "Condensed", family: "Oswald, Barlow Condensed, Archivo Narrow, Noto Sans Display, Inter, Noto Sans, sans-serif", weight: 500, yScale: 1.32, condensed: true },
    thin: { label: "Thin", family: "Inter, Noto Sans, sans-serif", weight: 100, yScale: 1, condensed: false },
    rounded: { label: "Rounded", family: "Quicksand, Comfortaa, Nunito, Inter, Noto Sans, sans-serif", weight: 600, yScale: 1, condensed: false },
    bold: { label: "Bold", family: "Inter, Noto Sans, sans-serif", weight: 800, yScale: 1, condensed: false },
    serif: { label: "Serif", family: "Playfair Display, Libre Baskerville, DejaVu Serif, serif", weight: 600, yScale: 1.05, condensed: false },
    mono: { label: "Mono", family: "JetBrains Mono, DejaVu Sans Mono, monospace", weight: 600, yScale: 1, condensed: false },
}

export type Rgba = [number, number, number, number]

/** Clock colour/gradient presets: [top, bottom] — the reference digits
 *  are glass, bright at the top and dissolving toward the foreground. */
export const DEPTH_COLOURS: Record<string, { label: string; top: Rgba; bottom: Rgba }> = {
    glass: { label: "Glass", top: [1, 1, 1, 0.96], bottom: [1, 1, 1, 0.36] },
    white: { label: "White", top: [1, 1, 1, 0.98], bottom: [1, 1, 1, 0.9] },
    cyan: { label: "Cyan", top: [0.62, 0.96, 1, 0.96], bottom: [0, 0.72, 0.85, 0.72] },
    violet: { label: "Violet", top: [0.83, 0.76, 1, 0.96], bottom: [0.49, 0.23, 0.93, 0.72] },
    amber: { label: "Amber", top: [0.99, 0.9, 0.54, 0.96], bottom: [0.96, 0.62, 0.04, 0.72] },
    rose: { label: "Rose", top: [1, 0.72, 0.77, 0.96], bottom: [0.88, 0.1, 0.28, 0.72] },
    mint: { label: "Mint", top: [0.75, 0.96, 0.85, 0.96], bottom: [0.06, 0.73, 0.51, 0.72] },
}

export function depthGradient(color: string): { top: Rgba; bottom: Rgba } {
    const preset = DEPTH_COLOURS[color]
    if (preset) return preset
    const m = /^#([0-9a-f]{6})$/i.exec(color)
    if (m) {
        const n = parseInt(m[1], 16)
        const rgb: [number, number, number] = [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
        // Custom colour: near-white tint of it at the top, the colour
        // itself dissolving at the bottom — same glass register.
        return {
            top: [rgb[0] + (1 - rgb[0]) * 0.72, rgb[1] + (1 - rgb[1]) * 0.72, rgb[2] + (1 - rgb[2]) * 0.72, 0.96],
            bottom: [rgb[0], rgb[1], rgb[2], 0.7],
        }
    }
    return DEPTH_COLOURS.glass
}

const MIRROR_DIR = "/var/tmp/veltrix"
export const DEPTH_MIRROR_WALLPAPER = `${MIRROR_DIR}/lock-depth-wallpaper.jpg`
export const DEPTH_MIRROR_CUTOUT = `${MIRROR_DIR}/lock-depth-foreground.png`

function userConfigPath(): string {
    return `${GLib.get_user_config_dir()}/veltrix/lock-depth.json`
}

function sanitise(raw: any): LockDepthConfig {
    const cfg = { ...DEPTH_DEFAULTS }
    if (!raw || typeof raw !== "object") return cfg
    if (typeof raw.enabled === "boolean") cfg.enabled = raw.enabled
    if (raw.style in DEPTH_STYLES) cfg.style = raw.style
    if (typeof raw.color === "string" && raw.color) cfg.color = raw.color
    if (Number.isFinite(raw.size)) cfg.size = Math.max(0.6, Math.min(1.5, raw.size))
    if (typeof raw.wallpaper === "string") cfg.wallpaper = raw.wallpaper
    if (typeof raw.cutout === "string") cfg.cutout = raw.cutout
    if (raw.verdict === "depth" || raw.verdict === "flat") cfg.verdict = raw.verdict
    if (Number.isFinite(raw.coverage)) cfg.coverage = raw.coverage
    return cfg
}

/** Read the config. "user" = the session user's copy (lockscreen,
 *  Settings, shell); "mirror" = the greeter-readable copy. A missing or
 *  corrupt file is the defaults, never a throw — these surfaces must
 *  always come up. */
export function readLockDepthConfig(source: "user" | "mirror"): LockDepthConfig {
    const path = source === "mirror" ? `${MIRROR_DIR}/lock-depth.json` : userConfigPath()
    try {
        const [ok, data] = GLib.file_get_contents(path)
        if (!ok) return { ...DEPTH_DEFAULTS }
        return sanitise(JSON.parse(new TextDecoder().decode(data as Uint8Array)))
    } catch {
        return { ...DEPTH_DEFAULTS }
    }
}

/** Persist (session processes only) + refresh the greeter mirror. The
 *  mirror swaps wallpaper/cutout for the helper's world-readable copies
 *  when the verdict is depth; otherwise it carries style only and the
 *  greeter keeps its generic login wallpaper. */
export function writeLockDepthConfig(cfg: LockDepthConfig): void {
    try {
        const dir = `${GLib.get_user_config_dir()}/veltrix`
        if (!GLib.file_test(dir, GLib.FileTest.EXISTS)) GLib.mkdir_with_parents(dir, 0o755)
        writeFile(userConfigPath(), JSON.stringify(cfg, null, 2))
    } catch (e) {
        console.warn("[lock-depth] could not write config:", e)
    }
    try {
        if (!GLib.file_test(MIRROR_DIR, GLib.FileTest.EXISTS)) GLib.mkdir_with_parents(MIRROR_DIR, 0o755)
        const mirror: LockDepthConfig = cfg.verdict === "depth" && cfg.cutout
            ? { ...cfg, wallpaper: DEPTH_MIRROR_WALLPAPER, cutout: DEPTH_MIRROR_CUTOUT }
            : { ...cfg, wallpaper: "", cutout: "", verdict: cfg.verdict }
        writeFile(`${MIRROR_DIR}/lock-depth.json`, JSON.stringify(mirror, null, 2), 0o644)
    } catch (e) {
        console.warn("[lock-depth] could not write greeter mirror:", e)
    }
}

/** The cutout to layer over the clock for `wallpaperPath`, or null when
 *  the clock must render normally on top (disabled, flat verdict, stale
 *  wallpaper, missing file). The one gate both surfaces share. */
export function depthCutoutFor(cfg: LockDepthConfig, wallpaperPath: string | null): string | null {
    if (!cfg.enabled || cfg.verdict !== "depth" || !cfg.cutout) return null
    if (wallpaperPath && cfg.wallpaper && cfg.wallpaper !== wallpaperPath) return null
    if (!GLib.file_test(cfg.cutout, GLib.FileTest.EXISTS)) return null
    return cfg.cutout
}

/** Where the helper lives: the dev checkout's bin/ when .dev points at
 *  one, else the installed name on PATH (PKGBUILD bin list). */
export function depthHelperPath(): string {
    try {
        const [ok, bytes] = GLib.file_get_contents(`${GLib.get_home_dir()}/.config/veltrix/.dev`)
        if (ok) {
            const repo = new TextDecoder().decode(bytes as Uint8Array).trim()
            const dev = `${repo}/bin/veltrix-depth-mask`
            if (GLib.file_test(dev, GLib.FileTest.EXISTS)) return dev
        }
    } catch { /* installed path below */ }
    return "veltrix-depth-mask"
}

export interface DepthSegmentResult {
    ok: boolean
    cached?: boolean
    verdict?: string
    coverage?: number
    subject?: number
    cutout?: string
    seconds?: number
    error?: string
}

let ensuringFor = ""

/** Segment `wallpaper` (cache hit = instant) and fold the result into
 *  the persisted config. Fire-and-forget from WallpaperManager on every
 *  wallpaper set; awaited by Settings so its preview/status can update.
 *  Never throws: no model / no runtime is a flat verdict in the config,
 *  and the surfaces simply draw the clock on top. */
export async function ensureDepthCutout(wallpaper: string, recordAs?: string): Promise<DepthSegmentResult> {
    wallpaper = resolveWallpaper("lockscreen") ?? wallpaper
    if (!wallpaper || ensuringFor === wallpaper) return { ok: false, error: "busy" }
    ensuringFor = wallpaper
    try {
        const out = await execAsync([depthHelperPath(), "edges", wallpaper], { timeoutMs: 180000 })
        const res = JSON.parse(out) as DepthSegmentResult
        const cfg = readLockDepthConfig("user")
        // The lock surface resolves a video to its still and respects lock-only overrides.
        if (ensuringFor !== wallpaper || resolveWallpaper("lockscreen") !== wallpaper)
            return { ok: false, error: "changed" }
        cfg.wallpaper = wallpaper
        cfg.cutout = res.ok && res.cutout ? res.cutout : ""
        cfg.verdict = res.verdict === "depth" ? "depth" : "flat"
        cfg.coverage = Number.isFinite(res.coverage) ? (res.coverage as number) : 0
        writeLockDepthConfig(cfg)
        return res
    } catch (e) {
        // Helper exits non-zero with its JSON on stdout, which execAsync
        // surfaces as the rejection message — recover the error kind.
        let error = "helper-failed"
        try { error = (JSON.parse(String((e as Error)?.message ?? e)) as any).error ?? error } catch { /* keep */ }
        const cfg = readLockDepthConfig("user")
        if (ensuringFor !== wallpaper) return { ok: false, error: "changed" }
        cfg.wallpaper = wallpaper
        cfg.cutout = ""
        cfg.verdict = "flat"
        cfg.coverage = 0
        writeLockDepthConfig(cfg)
        return { ok: false, error }
    } finally {
        if (ensuringFor === wallpaper) ensuringFor = ""
    }
}

export interface DepthModelStatus { model: boolean; runtime: boolean; modelBytes: number }

export async function depthModelStatus(): Promise<DepthModelStatus> {
    try {
        const out = await execAsync([depthHelperPath(), "status"], { timeoutMs: 30000 })
        const res = JSON.parse(out)
        return { model: !!res.model, runtime: !!res.runtime, modelBytes: res.modelBytes ?? 38576853 }
    } catch {
        return { model: false, runtime: false, modelBytes: 38576853 }
    }
}

/** The explicit, user-clicked model download (37 MB, sha256-pinned in
 *  the helper). Nothing calls this automatically. */
export async function downloadDepthModel(): Promise<boolean> {
    try {
        const out = await execAsync([depthHelperPath(), "download-model"], { timeoutMs: 600000 })
        return !!JSON.parse(out).ok
    } catch {
        return false
    }
}
