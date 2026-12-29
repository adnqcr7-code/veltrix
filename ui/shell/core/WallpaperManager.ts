import { isSettingsProcess, settingsShellRequest } from "./SettingsProcess"
import GObject from "gi://GObject"
import GLib from "gi://GLib"
import Gio from "gi://Gio"
import Gdk from "gi://Gdk?version=4.0"
import GdkPixbuf from "gi://GdkPixbuf"
import { execAsync } from "../../lib/process"
import { writeFile } from "../../lib/veltrix-kit/platform/file"
import { readWallpaperConfig, resolveWallpaper, getBundledWallpapers, nextRotationPath, isAnimatedWallpaper } from "../../lib/wallpaper"
import { AnimatedCaps, DEFAULT_CAPS, normaliseCaps } from "../../lib/animated-wallpaper"
import AnimatedWallpaper from "./AnimatedWallpaper"
import {
    WALLPAPER_FIT_MODES, awwwResizeArg, cropGravity, needsFittedComposite,
    normalizeFitMode, normalizeFocal, wallpaperGeometry, WALLPAPER_FILL_COLOR,
    type WallpaperFitMode, type WallpaperFocal,
} from "../../lib/wallpaper-scaling"
import { t } from "./i18n"
import { fireHook } from "./Hooks"
import { readLockDepthConfig, ensureDepthCutout } from "../../lib/lock-depth"

const CONFIG_PATH = `${GLib.get_user_config_dir()}/veltrix/wallpaper`
const THUMB_CACHE_DIR = `${GLib.get_user_cache_dir()}/veltrix/wallpaper-thumbs`
const FITTED_CACHE_DIR = `${GLib.get_user_cache_dir()}/veltrix/wallpaper-fitted`
const MAX_THUMB_CACHE_ENTRIES = 120
const MAX_MEM_CACHE_ENTRIES = 24

/**
 * Generate a cache key and file path based on file path, mtime, size and target dimensions.
 * Using mtime and size guarantees invalidation if an image file is edited in-place.
 */
function getCacheKeyAndPath(srcPath: string, width: number, height: number): { key: string; cachePath: string } | null {
    if (!srcPath || !GLib.file_test(srcPath, GLib.FileTest.EXISTS)) return null
    try {
        const file = Gio.File.new_for_path(srcPath)
        const info = file.query_info("time::modified,time::modified-usec,standard::size", Gio.FileQueryInfoFlags.NONE, null)
        const mtimeSec = info.get_attribute_uint64("time::modified")
        const mtimeUsec = info.get_attribute_uint32("time::modified-usec")
        const size = info.get_size()
        const key = `${srcPath}:${mtimeSec}:${mtimeUsec}:${size}:${width}x${height}`
        const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, key, -1)
        return {
            key,
            cachePath: `${THUMB_CACHE_DIR}/${hash}.png`,
        }
    } catch {
        return null
    }
}

/**
 * Widest a `preview` copy is ever decoded to.
 *
 * The desktop wallpaper is whatever the user picked — a 4K photo is normal, and
 * decoding one at full size costs ~33 MB of pixels to draw something 300 px
 * wide. The biggest consumer is an overview card; 960 leaves headroom for a 2×
 * scale factor and for the card getting wider later, and costs ~2 MB decoded
 * (measured) instead of ~33. It is a BOUND, not a size: a smaller wallpaper is
 * never upscaled.
 */
const PREVIEW_MAX_W = 960

export type TransitionType =
    | "simple" | "fade" | "random" | "center" | "grow"
    | "outer" | "wipe" | "wave" | "left" | "right" | "top" | "bottom"

export const TRANSITION_LABELS: Record<TransitionType, string> = {
    random: t("wallpaper.transition.random"),
    simple: t("wallpaper.transition.simple"),
    fade:   t("wallpaper.transition.fade"),
    center: t("wallpaper.transition.center"),
    grow:   t("wallpaper.transition.grow"),
    outer:  t("wallpaper.transition.outer"),
    wipe:   t("wallpaper.transition.wipe"),
    wave:   t("wallpaper.transition.wave"),
    left:   t("wallpaper.transition.left"),
    right:  t("wallpaper.transition.right"),
    top:    t("wallpaper.transition.top"),
    bottom: t("wallpaper.transition.bottom"),
}

/** The valid values, derived from the labels rather than written out a second
 *  time. `config-entries.ts` serves it as the agent-facing enum; it used to be
 *  validated against by `GamingManager` too, deleted with Game Mode (Phase 0).
 *  Both used to reach for `Object.keys(...)` or a hand-copied array. */
export const TRANSITIONS = Object.keys(TRANSITION_LABELS) as readonly TransitionType[]

/** Rotation mode: how the desktop wallpaper changes on its own.
 *  "off" is the default — nothing changes unless the user turns it on.
 *  "hourly" steps through the bundled wallpapers in catalogue order, once
 *  an hour; "unlock" steps once on every lock-screen unlock; "shuffle"
 *  picks a random bundled wallpaper every hour instead of the next one. */
export type RotationType = "off" | "hourly" | "unlock" | "shuffle"

export const ROTATION_LABELS: Record<RotationType, string> = {
    off: t("wallpaper.rotation.off"),
    hourly: t("wallpaper.rotation.hourly"),
    unlock: t("wallpaper.rotation.unlock"),
    shuffle: t("wallpaper.rotation.shuffle"),
}

export const ROTATIONS = Object.keys(ROTATION_LABELS) as readonly RotationType[]

/** Scaling mode: how an image of one aspect meets a monitor of another.
 *  Fill (cover + focal crop, aspect preserved) is the default; Stretch is
 *  the only mode that distorts, and only when chosen explicitly. Geometry
 *  lives in ui/lib/wallpaper-scaling.ts, shared with the Settings preview,
 *  the lockscreen and the moving surface so all frame identically. */
export type { WallpaperFitMode }
export const FIT_LABELS: Record<WallpaperFitMode, string> = {
    fill: t("wallpaper.fit.fill"),
    fit: t("wallpaper.fit.fit"),
    stretch: t("wallpaper.fit.stretch"),
    centre: t("wallpaper.fit.centre"),
    tile: t("wallpaper.fit.tile"),
}
export const FITS = WALLPAPER_FIT_MODES

class WallpaperManager extends GObject.Object {
    static {
        GObject.registerClass({
            GTypeName: "WallpaperManager",
            // "changed": the desktop wallpaper was set. "preview": the decoded
            // copy below arrived (or was replaced) — a different moment, because
            // the decode is asynchronous and lands long after the wallpaper did.
            Signals: { "changed": {}, "preview": {} },
        }, this)
    }

    private _settingsMonitor: Gio.FileMonitor | null = null
    private _current: string = ""
    private _transition: TransitionType = "random"
    private _rotation: RotationType = "off"
    private _rotationIndex = -1
    private _rotationTimer = 0
    private _fit: WallpaperFitMode = "fill"
    private _focal: WallpaperFocal = { x: 0.5, y: 0.5 }
    private _fitByPath: Record<string, { fit?: string; focal?: Partial<WallpaperFocal> }> = {}
    private _selection = 0
    private _animated = false
    private _staticFrame = ""
    private _caps: AnimatedCaps = { ...DEFAULT_CAPS }
    private _preview: any = null
    private _previewPath = ""
    private _previewLoading = false
    private _bgSettings: any = null
    private _syncingGsettings = false
    private _memThumbCache = new Map<string, Gdk.Texture>()
    private _pendingThumbLoads = new Map<string, Promise<Gdk.Texture | null>>()

    constructor() {
        super()
        this._loadSaved()
        this._restartRotationTimer()
        if (!isSettingsProcess) this._initGsettingsSync()
        else {
            const file = Gio.File.new_for_path(CONFIG_PATH)
            try {
                this._settingsMonitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null)
                this._settingsMonitor.connect("changed", () => {
                    this._loadSaved(); this.emit("changed")
                })
            } catch (e) { console.warn("[WallpaperManager]", String(e)) }
        }
        this.pruneThumbnailCache()
        // Animated wallpaper survives restart: awww restores only the static
        // underlay, so the shell re-prepares (cache hits make this cheap)
        // and restarts the moving surface. Settings never plays it.
        // Scaling the boot path cannot express exactly (tile grid, blurred
        // Fit backdrop, off-centre focal crop) is applied by hyprland.lua as
        // the nearest awww-native mode; re-assert the exact fitted composite
        // once the shell is up. Animated wallpapers are exempt: their still
        // underlay takes the native mode and the moving surface frames the
        // video itself (AnimatedWallpaper.tsx).
        if (!isSettingsProcess && !this._animated && this._current
            && GLib.file_test(this._current, GLib.FileTest.EXISTS)
            && (needsFittedComposite(this.fit, this.focal) || this._fitByPath[this._current])) {
            GLib.idle_add(GLib.PRIORITY_LOW, () => {
                void this._applyWallpaper(this._current, "none" as TransitionType)
                    .catch(e => console.warn("[WallpaperManager] fitted re-apply failed:", e))
                return GLib.SOURCE_REMOVE
            })
        }
        if (!isSettingsProcess && this._animated && this._current
            && GLib.file_test(this._current, GLib.FileTest.EXISTS)) {
            void this._startAnimated(this._current).catch(e =>
                console.error("[WallpaperManager] animated restore failed:", e))
        }
    }

    /** Prepare + start the moving surface for `path`; returns the still. */
    private async _startAnimated(path: string): Promise<string> {
        const prepared = await AnimatedWallpaper.prepare(path, this._caps)
        if (this._current !== path || !this._animated) return ""
        this._staticFrame = prepared.staticFrame ?? ""
        AnimatedWallpaper.start(prepared)
        return this._staticFrame
    }

    /** Moving-wallpaper caps (Settings → Appearance). Re-prepares live. */
    async setCaps(caps: Partial<AnimatedCaps>) {
        if (isSettingsProcess) {
            const next = normaliseCaps({ ...this._caps, ...caps })
            await settingsShellRequest(["settingsWallpaper", "caps", String(next.fps), String(next.maxHeight)])
            this._loadSaved(); this.emit("changed"); return
        }
        this._caps = normaliseCaps({ ...this._caps, ...caps })
        this._save()
        if (this._animated && this._current) await this._startAnimated(this._current)
        this.emit("changed")
    }

    get current() { return this._current }
    /** True when the current wallpaper moves (MP4/WebM/GIF). */
    get animated() { return this._animated }
    /** Extracted still of an animated wallpaper ("" for static ones). */
    get staticFrame() { return this._staticFrame }
    get caps(): AnimatedCaps { return { ...this._caps } }
    get transition() { return this._transition }
    get rotation() { return this._rotation }
    /** Scaling for the CURRENT wallpaper (its override, else the global). */
    get fit() { return this.scalingFor(this._current).fit }
    get focal() { return this.scalingFor(this._current).focal }

    scalingFor(path: string): { fit: WallpaperFitMode; focal: WallpaperFocal } {
        const own = path ? this._fitByPath[path] : undefined
        return {
            fit: normalizeFitMode(own?.fit ?? this._fit),
            focal: normalizeFocal(own?.focal ?? this._focal),
        }
    }

    private _getMemCache(key: string): Gdk.Texture | null {
        const tex = this._memThumbCache.get(key)
        if (tex) {
            // Refresh LRU order: re-insert at end
            this._memThumbCache.delete(key)
            this._memThumbCache.set(key, tex)
            return tex
        }
        return null
    }

    private _setMemCache(key: string, tex: Gdk.Texture) {
        if (this._memThumbCache.has(key)) {
            this._memThumbCache.delete(key)
        } else if (this._memThumbCache.size >= MAX_MEM_CACHE_ENTRIES) {
            // Evict oldest entry (first key in map iteration order)
            const oldestKey = this._memThumbCache.keys().next().value
            if (oldestKey !== undefined) {
                this._memThumbCache.delete(oldestKey)
            }
        }
        this._memThumbCache.set(key, tex)
    }

    private _initGsettingsSync() {
        try {
            this._bgSettings = new Gio.Settings({ schema_id: "org.gnome.desktop.background" })
            const onGsettingsChange = () => {
                if (this._syncingGsettings || !this._bgSettings) return
                const uriDark = this._bgSettings.get_string("picture-uri-dark")
                const uri = uriDark || this._bgSettings.get_string("picture-uri")
                if (!uri) return
                let path: string | null = null
                if (uri.startsWith("file://")) {
                    try {
                        const [p] = GLib.filename_from_uri(uri)
                        path = p
                    } catch (_) {
                        path = decodeURIComponent(uri.replace(/^file:\/\//, ""))
                    }
                } else if (uri.startsWith("/")) {
                    path = uri
                }
                if (path && path !== this._current && GLib.file_test(path, GLib.FileTest.EXISTS)) {
                    console.log(`[WallpaperManager] Detected external background change via gsettings: ${path}`)
                    this.setWallpaper(path)
                }
            }
            this._bgSettings.connect("changed::picture-uri", onGsettingsChange)
            this._bgSettings.connect("changed::picture-uri-dark", onGsettingsChange)
        } catch (e) {
            console.warn("[WallpaperManager] org.gnome.desktop.background schema not available:", e)
        }
    }

    private _syncToGsettings(path: string) {
        if (!this._bgSettings) return
        try {
            this._syncingGsettings = true
            const uri = GLib.filename_to_uri(path, null)
            if (uri) {
                if (this._bgSettings.get_string("picture-uri") !== uri) this._bgSettings.set_string("picture-uri", uri)
                if (this._bgSettings.get_string("picture-uri-dark") !== uri) this._bgSettings.set_string("picture-uri-dark", uri)
                // GNOME's vocabulary for the same framing (zoom=fill,
                // scaled=fit), so a GNOME app reading gsettings frames it
                // the way we do instead of taking its own default.
                const opt = { fill: "zoom", fit: "scaled", stretch: "stretched", centre: "centered", tile: "wallpaper" }[this.fit]
                if (this._bgSettings.get_string("picture-options") !== opt) this._bgSettings.set_string("picture-options", opt)
            }
        } catch (e) {
            console.warn("[WallpaperManager] Failed to sync wallpaper to gsettings:", e)
        } finally {
            this._syncingGsettings = false
        }
    }

    private _loadSaved() {
        // `path` is stored only as a hint for the Settings preview — awww restores
        // the last wallpaper on its own via `awww restore` on session start.
        const data = readWallpaperConfig()
        this._current = data.path ?? ""
        this._transition = (data.transition as TransitionType) ?? "random"
        this._rotation = (ROTATIONS as readonly string[]).includes(data.rotation ?? "")
            ? (data.rotation as RotationType) : "off"
        this._rotationIndex = Number.isFinite(data.rotationIndex) ? (data.rotationIndex as number) : -1
        this._fit = normalizeFitMode(data.fit)
        this._focal = normalizeFocal(data.focal)
        this._fitByPath = (data.fitByPath && typeof data.fitByPath === "object") ? data.fitByPath : {}
        this._animated = !!data.animated || isAnimatedWallpaper(this._current)
        this._staticFrame = data.staticFrame ?? ""
        this._caps = normaliseCaps({ fps: data.animatedFps, maxHeight: data.animatedMaxHeight })
    }

    private _save() {
        const dir = `${GLib.get_user_config_dir()}/veltrix`
        if (!GLib.file_test(dir, GLib.FileTest.EXISTS)) GLib.mkdir_with_parents(dir, 0o755)
        // Merge over the existing file: the schema reserves per-surface override
        // keys this manager doesn't own (see ui/lib/wallpaper.ts) — a plain
        // overwrite would wipe them every time the desktop wallpaper changes.
        // `rotation`/`rotationIndex` join the same merge, after `transition`,
        // so `path` stays serialized first (hyprland.lua pattern-matches it).
        const existing = readWallpaperConfig()
        // `path` stays first (hyprland.lua); animated/staticFrame/caps follow.
        writeFile(CONFIG_PATH, JSON.stringify({ ...existing, path: this._current, transition: this._transition, rotation: this._rotation, rotationIndex: this._rotationIndex, animated: this._animated, staticFrame: this._staticFrame, animatedFps: this._caps.fps, animatedMaxHeight: this._caps.maxHeight, fit: this._fit, focal: this._focal, fitByPath: this._fitByPath }))
    }

    // ── Rotation ────────────────────────────────────────────────────────────
    // The timer lives only in the shell process: the Settings process forwards
    // rotation changes to the shell and never rotates anything itself.

    private _restartRotationTimer() {
        if (this._rotationTimer) { GLib.source_remove(this._rotationTimer); this._rotationTimer = 0 }
        if (isSettingsProcess) return
        if (this._rotation !== "hourly" && this._rotation !== "shuffle") return
        this._rotationTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3600, () => {
            void this.rotateNext()
            return GLib.SOURCE_CONTINUE
        })
    }

    async setRotation(r: RotationType) {
        if (isSettingsProcess) {
            await settingsShellRequest(["settingsWallpaper", "rotation", r])
            this._loadSaved(); this.emit("changed"); return
        }
        this._rotation = r; this._save(); this._restartRotationTimer(); this.emit("changed")
    }

    /** Advance one rotation step: the next bundled wallpaper (or a random
     *  one, in shuffle mode), applied with the stored transition. The pool
     *  is the bundled catalogue only — a custom wallpaper the user picked
     *  from their files is never rotated away from silently; turning
     *  rotation on switches to the bundled pool. */
    async rotateNext(): Promise<void> {
        if (isSettingsProcess) return
        const pool = getBundledWallpapers().filter(p => !p.includes("wallpaper-greeter"))
        const next = nextRotationPath(pool, this._current, this._rotationIndex, this._rotation === "shuffle")
        if (!next) return
        this._rotationIndex = next.index
        this._save()
        await this.setWallpaper(next.path)
    }

    /** Called by the shell on every lock-screen unlock: advance one step
     *  when the rotation mode is "unlock". No-op for every other mode —
     *  and in the Settings process, which never sees an unlock. The lock
     *  screen itself needs nothing: it re-resolves the global wallpaper on
     *  every lock, so the next lock already shows the new one. */
    rotateOnUnlock() {
        if (isSettingsProcess || this._rotation !== "unlock") return
        void this.rotateNext()
    }

    async setWallpaper(path: string, transition?: TransitionType, strict = false) {
        if (isSettingsProcess) {
            await settingsShellRequest(["settingsWallpaper", "set", path, transition ?? this._transition])
            this._loadSaved(); this.emit("changed")
            return
        }
        if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
            if (strict) throw Error(`Wallpaper file not found: ${path}`)
            console.error(`[WallpaperManager] File not found: ${path}`)
            return
        }
        const selection = ++this._selection
        const previous = { path: this._current, transition: this._transition, frame: this._staticFrame, media: AnimatedWallpaper.prepared }
        const t = transition ?? this._transition
        const animated = isAnimatedWallpaper(path)
        // Preserve the current wallpaper during conversion, including on bad files.
        const media = animated ? await AnimatedWallpaper.prepare(path, this._caps) : null
        if (selection !== this._selection) return
        if (media && !media.staticFrame) {
            const message = "Unable to read a frame from this video. Choose another MP4, WebM, GIF or MOV."
            if (strict) throw Error(message)
            console.warn("[WallpaperManager]", message)
            return
        }
        this._current = path
        this._transition = t
        this._animated = animated
        this._staticFrame = media?.staticFrame ?? ""
        if (!animated) AnimatedWallpaper.stop()
        this._save()
        try {
            // Animated: extract the still + capped copy first, paint the
            // still through awww as underlay/fallback, then the moving
            // surface plays over it. gsettings (portal/other apps) gets the
            // still — never a video path. Static: the old path, unchanged.
            const paintPath = media?.staticFrame ?? path
            if (media) AnimatedWallpaper.start(media)
            this._syncToGsettings(paintPath)
            await this._applyWallpaper(paintPath, t, path)
            if (selection !== this._selection) return
            this.emit("changed")
            fireHook("wallpaper-changed", path)
            // The surfaces that paint the wallpaper are closed right now — reheat
            // here rather than making each of them re-check on open.
            this.warmPreview()
            // Lock-screen depth effect: segment the new wallpaper ONCE,
            // here at set time — never at lock/login. Cache-hit when the
            // image was seen before; a flat verdict (or no model yet)
            // leaves the clock on top. Animated wallpapers segment their
            // extracted still. Fire-and-forget: the wallpaper is already
            // painted, and depth must never delay or fail a set.
            if (readLockDepthConfig("user").enabled) {
                const depthSource = animated && this._staticFrame ? this._staticFrame : path
                void ensureDepthCutout(depthSource, path).catch(() => { /* flat */ })
            }
            console.log(`[WallpaperManager] Set: ${path} (${t})`)
        } catch (e) {
            if (selection !== this._selection) return
            if (strict) {
                this._current = previous.path; this._transition = previous.transition
                this._animated = isAnimatedWallpaper(previous.path)
                this._staticFrame = previous.frame
                if (this._animated && previous.media) AnimatedWallpaper.start(previous.media)
                else AnimatedWallpaper.stop()
                this._save()
                if (previous.path) this._syncToGsettings(previous.frame || previous.path)
                throw e
            }
            console.error("[WallpaperManager] awww error:", e)
        }
    }

    // VELTRIX fork (Phase 0): Game Mode's showForGame()/restoreAfterGame() lived
    // here and were deleted with it — GameSession was their only caller. (The old
    // shape: show a game's hero art on one output without saving it, no transition,
    // because an awww transition under a fullscreen game froze halfway until the
    // game closed (2026-05).)


    // ── Scaling ─────────────────────────────────────────────────────────────
    // Mode + focal persist globally AND as a per-wallpaper override for the
    // current image (scalingFor): framing one portrait photo as Fit must
    // not reframe the next landscape, and returning to the photo restores
    // its framing. Changing either re-applies live, no transition — the
    // image is the same, only its framing moves.

    async setFitMode(fit: WallpaperFitMode) {
        if (isSettingsProcess) {
            await settingsShellRequest(["settingsWallpaper", "fit", fit])
            this._loadSaved(); this.emit("changed"); return
        }
        this._fit = normalizeFitMode(fit)
        if (this._current) this._fitByPath[this._current] = { fit: this._fit, focal: this.focal }
        this._save()
        await this._reapplyCurrent()
        this.emit("changed")
    }

    async setFocal(focal: WallpaperFocal) {
        if (isSettingsProcess) {
            const f = normalizeFocal(focal)
            await settingsShellRequest(["settingsWallpaper", "focal", String(f.x), String(f.y)])
            this._loadSaved(); this.emit("changed"); return
        }
        this._focal = normalizeFocal(focal)
        if (this._current) this._fitByPath[this._current] = { fit: this.fit, focal: this._focal }
        this._save()
        await this._reapplyCurrent()
        this.emit("changed")
    }

    private async _reapplyCurrent() {
        if (!this._current || !GLib.file_test(this._current, GLib.FileTest.EXISTS)) return
        const paintPath = this._animated
            ? (this._staticFrame || resolveWallpaper("shell") || this._current)
            : this._current
        this._syncToGsettings(paintPath)
        try { await this._applyWallpaper(paintPath, "none" as TransitionType, this._current) }
        catch (e) { console.error("[WallpaperManager] scaling re-apply failed:", e) }
    }

    /** Outputs awww is painting, with sizes: [{name, w, h}]. Empty when the
     *  daemon is unreachable — callers fall back to one all-outputs call,
     *  which awww itself crops per output. */
    private async _queryOutputs(): Promise<{ name: string; w: number; h: number }[]> {
        try {
            const out = await execAsync(["awww", "query"])
            const outputs: { name: string; w: number; h: number }[] = []
            for (const line of out.split("\n")) {
                // ": DP-1: 2560x1440, scale: 1, currently displaying: …"
                const m = line.match(/:\s*([^:\s]+):\s*(\d+)x(\d+)/)
                if (m) outputs.push({ name: m[1], w: Number(m[2]), h: Number(m[3]) })
            }
            return outputs
        } catch { return [] }
    }

    /**
     * Paint `paintPath` on every output under the scaling chosen for
     * `sourcePath` (the same file, except an animated wallpaper paints its
     * extracted still). Explicit `--resize` always: relying on awww's
     * default is how the framing was nobody's decision. Modes awww cannot
     * express exactly (tile, blurred Fit, off-centre focal) render a
     * fitted composite PER OUTPUT — each monitor's own size and crop, so a
     * 16:9 TV and a portrait second screen are both undistorted — and awww
     * paints that 1:1. Any composite failure falls back to the nearest
     * native mode rather than leaving the old wallpaper up.
     */
    private async _applyWallpaper(paintPath: string, t: TransitionType, sourcePath = paintPath) {
        const { fit, focal } = this.scalingFor(sourcePath)
        const native = ["awww", "img", paintPath,
            "--resize", awwwResizeArg(fit),
            "--crop-gravity", cropGravity(focal),
            "--fill-color", WALLPAPER_FILL_COLOR,
            "--transition-type", t]
        if (this._animated || !needsFittedComposite(fit, focal)) {
            await execAsync(native)
            return
        }
        const outputs = await this._queryOutputs()
        if (outputs.length === 0) { await execAsync(native); return }
        for (const output of outputs) {
            const fitted = await this._renderFitted(paintPath, output.w, output.h, fit, focal)
            if (!fitted) { await execAsync(native); return }
            await execAsync(["awww", "img", fitted,
                "--outputs", output.name, "--resize", "no",
                "--fill-color", WALLPAPER_FILL_COLOR,
                "--transition-type", t])
        }
    }

    /** Render (or reuse the cached) exact-output-size composite for a mode
     *  awww cannot express. Cached by path+mtime+size+output+mode+focal,
     *  the thumbnail cache's convention. Null on any decode failure. */
    private async _renderFitted(
        path: string, outW: number, outH: number,
        fit: WallpaperFitMode, focal: WallpaperFocal,
    ): Promise<string | null> {
        try {
            const info = Gio.File.new_for_path(path).query_info(
                "time::modified,time::modified-usec,standard::size", Gio.FileQueryInfoFlags.NONE, null)
            const key = [path, info.get_attribute_uint64("time::modified"),
                info.get_attribute_uint32("time::modified-usec"), info.get_size(),
                `${outW}x${outH}`, fit, focal.x.toFixed(3), focal.y.toFixed(3)].join(":")
            const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, key, -1)
            const dest = `${FITTED_CACHE_DIR}/${hash}.png`
            if (GLib.file_test(dest, GLib.FileTest.EXISTS)) return dest

            const src = await new Promise<any>((resolve, reject) => {
                Gio.File.new_for_path(path).read_async(GLib.PRIORITY_DEFAULT, null, (file: any, res: any) => {
                    let stream: any
                    try { stream = file.read_finish(res) } catch (e) { reject(e); return }
                    GdkPixbuf.Pixbuf.new_from_stream_async(stream, null, (_s: any, r: any) => {
                        try { resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(r)) }
                        catch (e) { reject(e) }
                    })
                })
            })
            // A phone photo's EXIF orientation is part of its framing: bake
            // it in, or the composite (and only the composite) is sideways.
            const img = src.apply_embedded_orientation() ?? src
            const iw = img.get_width(), ih = img.get_height()
            const g = wallpaperGeometry(fit, iw, ih, outW, outH, focal)
            const out = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, outW, outH)
            out.fill(0x09090bff)

            if (g.backdrop === "blur") {
                // Blurred backdrop: cover-scale from a ≤48px downscale.
                const bs = Math.min(1, 48 / Math.max(iw, ih))
                const small = bs >= 1 ? img : img.scale_simple(
                    Math.max(1, Math.round(iw * bs)), Math.max(1, Math.round(ih * bs)),
                    GdkPixbuf.InterpType.BILINEAR)
                const bg = wallpaperGeometry("fill", iw, ih, outW, outH)
                small.composite(out, 0, 0, outW, outH, bg.offsetX, bg.offsetY,
                    bg.scaleX * iw / small.get_width(), bg.scaleY * ih / small.get_height(),
                    GdkPixbuf.InterpType.BILINEAR, 255)
                const dim = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 1, 1)
                dim.fill(0x000000ff)
                dim.composite(out, 0, 0, outW, outH, 0, 0, outW, outH,
                    GdkPixbuf.InterpType.NEAREST, 90)
            }
            if (fit === "tile") {
                for (let ty = 0; ty < g.tilesY; ty++)
                    for (let tx = 0; tx < g.tilesX; tx++)
                        img.composite(out,
                            tx * iw, ty * ih,
                            Math.min(iw, outW - tx * iw), Math.min(ih, outH - ty * ih),
                            tx * iw, ty * ih, 1, 1, GdkPixbuf.InterpType.NEAREST, 255)
            } else {
                // One composite for fill/fit/centre: dest rect clipped to
                // the output, offset = where the image origin lands, scale
                // from the shared geometry (equal x/y — no distortion).
                const dx = Math.max(0, Math.round(g.offsetX))
                const dy = Math.max(0, Math.round(g.offsetY))
                img.composite(out, dx, dy,
                    Math.min(outW - dx, Math.ceil(g.drawW + g.offsetX) - dx),
                    Math.min(outH - dy, Math.ceil(g.drawH + g.offsetY) - dy),
                    g.offsetX, g.offsetY, g.scaleX, g.scaleY,
                    GdkPixbuf.InterpType.BILINEAR, 255)
            }
            if (!GLib.file_test(FITTED_CACHE_DIR, GLib.FileTest.IS_DIR))
                GLib.mkdir_with_parents(FITTED_CACHE_DIR, 0o755)
            return out.savev(dest, "png", [], []) ? dest : null
        } catch (e) {
            console.warn(`[WallpaperManager] fitted composite failed for ${path}: ${e}`)
            return null
        }
    }

    async setTransition(t: TransitionType) {
        if (isSettingsProcess) {
            await settingsShellRequest(["settingsWallpaper", "transition", t])
            this._loadSaved(); this.emit("changed"); return
        }
        // Said like every other change: without it org.veltrix.Config1 applied an agent's
        // transition and never announced it (found in #852's review).
        this._transition = t; this._save(); this.emit("changed")
    }

    /** Preview a transition by clearing to black then re-applying current wallpaper. */
    async previewTransition(t: TransitionType, strict = false) {
        if (isSettingsProcess) {
            await settingsShellRequest(["settingsWallpaper", "preview", t])
            this._loadSaved(); this.emit("changed")
            return
        }
        this._transition = t
        this._save()
        if (!this._current || !GLib.file_test(this._current, GLib.FileTest.EXISTS)) return
        const paintPath = this._animated ? (this._staticFrame || resolveWallpaper("shell")) : this._current
        if (!paintPath) return
        try {
            await execAsync(["awww", "clear"])
            await this._applyWallpaper(paintPath, t, this._current)
            this.emit("changed")
        } catch (e) {
            if (strict) throw e
            console.error("[WallpaperManager] previewTransition error:", e)
        }
    }

    /** Parse current wallpaper from `awww query` output */
    async queryCurrentFromDaemon(): Promise<string> {
        try {
            const out = await execAsync(["awww", "query"])
            // output: ": DP-1: 2560x1440, ..., currently displaying: image: /path/to/img.jpg"
            const match = out.match(/currently displaying: image: (.+)/)
            return match?.[1]?.trim() ?? ""
        } catch (_) { return "" }
    }

    /**
     * A decoded, size-bounded copy of the wallpaper, for the surfaces that PAINT
     * the desktop instead of setting it (the workspace schematic's backdrop).
     * `null` until `warmPreview()` has finished a load — every consumer needs a
     * fallback for that window, and for a session with no usable image at all.
     */
    get preview() { return this._preview }

    /**
     * Decode the wallpaper into `preview`, off the main loop, and emit "preview".
     *
     * Re-resolves the path from disk on every call rather than trusting
     * `_current`: the wallpaper also changes behind this manager's back — anyone
     * can run `awww`, and `_current` is only a hint the
     * config carries (awww owns the live one). A call whose path and cached copy
     * already agree is free, so surfaces can just warm on open and self-heal.
     *
     * The old copy is kept until the new one lands: painting the previous
     * wallpaper for a few frames is better than blinking to flat black.
     */
    warmPreview() {
        const path = resolveWallpaper("shell")
        if (!path || this._previewLoading) return
        if (this._preview && this._previewPath === path) return
        this._previewLoading = true

        // Two async hops on purpose: gdk-pixbuf's stream loader decodes in a
        // worker thread, and a 4K JPEG decoded synchronously is a ~100 ms stall
        // of the shell's main loop — i.e. a visible hitch in whatever animation
        // happens to be running when a surface opens.
        Gio.File.new_for_path(path).read_async(GLib.PRIORITY_DEFAULT, null, (file: any, res: any) => {
            let stream: any
            try { stream = file.read_finish(res) } catch (e) {
                this._previewLoading = false
                console.warn(`[WallpaperManager] preview open failed: ${e}`)
                return
            }
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                stream, PREVIEW_MAX_W, -1, true, null,
                (_src: any, res2: any) => {
                    this._previewLoading = false
                    try {
                        this._preview = GdkPixbuf.Pixbuf.new_from_stream_finish(res2)
                        this._previewPath = path
                        this.emit("preview")
                    } catch (e) {
                        console.warn(`[WallpaperManager] preview decode failed: ${e}`)
                    }
                })
        })
    }

    /**
     * Return a size-bounded, decoded Gdk.Texture for any image on disk,
     * decoding asynchronously in a worker thread and caching to disk.
     *
     * ── Why decode sizes are bounded to 2× the box (640×360 / 160×90) ──
     * A full 4K wallpaper (3840×2160) is ~17–33 MB uncompressed in memory.
     * The Settings window hides rather than destroys on close, so any texture
     * decoded into memory stays resident for the entire lifetime of the shell.
     * Decoding to 2× the display box (640×360 for 320×180 preview; 160×90 for
     * 80×45 thumbnails) provides crisp rendering on HiDPI displays while
     * keeping memory bounded to ~0.9 MB / ~50 KB per texture instead of ~33 MB.
     * DO NOT raise these bounds to full resolution.
     *
     * 1. Check in-memory LRU cache (instant, capped at MAX_MEM_CACHE_ENTRIES).
     * 2. Check on-disk cache (~0.25 ms PNG read, bypasses full 4K decode).
     * 3. Cache miss: decode via gdk-pixbuf async stream loader in worker thread,
     *    write scaled PNG to disk cache, and cache in memory.
     */
    async getThumbnailTexture(srcPath: string, width: number, height: number): Promise<Gdk.Texture | null> {
        // A moving wallpaper's thumbnail is its extracted still. In the
        // Settings process the frame comes from the config the shell wrote;
        // in the shell, prepare() extracts it on demand (cache-hit cheap).
        if (isAnimatedWallpaper(srcPath)) {
            let frame = srcPath === this._current ? this._staticFrame : ""
            if (!frame || !GLib.file_test(frame, GLib.FileTest.EXISTS)) {
                if (isSettingsProcess) return null
                try { frame = (await AnimatedWallpaper.prepare(srcPath, this._caps)).staticFrame ?? "" }
                catch { return null }
            }
            if (!frame) return null
            srcPath = frame
        }
        const cacheInfo = getCacheKeyAndPath(srcPath, width, height)
        if (!cacheInfo) return null

        const { key, cachePath } = cacheInfo

        // 1. Memory cache hit (LRU order refreshed)
        const memHit = this._getMemCache(key)
        if (memHit) return memHit

        // 2. In-flight load deduplication
        const pending = this._pendingThumbLoads.get(key)
        if (pending) return pending

        const loadPromise = (async (): Promise<Gdk.Texture | null> => {
            // 3. Disk cache hit
            if (GLib.file_test(cachePath, GLib.FileTest.EXISTS)) {
                try {
                    const file = Gio.File.new_for_path(cachePath)
                    const texture = Gdk.Texture.new_from_file(file)
                    this._setMemCache(key, texture)

                    // Touch cache file mtime so disk pruning preserves recently used items (LRU)
                    try {
                        const nowSec = Math.floor(GLib.get_real_time() / 1000000)
                        file.set_attribute_uint64("time::modified", nowSec, Gio.FileQueryInfoFlags.NONE, null)
                    } catch (_) {}

                    return texture
                } catch (e) {
                    console.warn(`[WallpaperManager] reading cached thumb failed: ${e}`)
                }
            }

            // 4. Cache miss: decode asynchronously in worker thread
            return new Promise<Gdk.Texture | null>((resolve) => {
                const file = Gio.File.new_for_path(srcPath)
                file.read_async(GLib.PRIORITY_DEFAULT, null, (_f: any, res: any) => {
                    let stream: any
                    try {
                        stream = file.read_finish(res)
                    } catch (e) {
                        resolve(null)
                        return
                    }
                    GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                        stream, width, height, true, null,
                        (_src: any, res2: any) => {
                            try {
                                const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(res2)
                                if (!pixbuf) { resolve(null); return }
                                const texture = Gdk.Texture.new_for_pixbuf(pixbuf)
                                this._setMemCache(key, texture)

                                // Asynchronously persist scaled thumbnail to disk cache
                                try {
                                    if (!GLib.file_test(THUMB_CACHE_DIR, GLib.FileTest.EXISTS)) {
                                        GLib.mkdir_with_parents(THUMB_CACHE_DIR, 0o755)
                                    }
                                    const [ok, buffer] = pixbuf.save_to_bufferv("png", [], [])
                                    if (ok && buffer) {
                                        const cacheFile = Gio.File.new_for_path(cachePath)
                                        cacheFile.replace_contents_bytes_async(
                                            new GLib.Bytes(buffer),
                                            null,
                                            false,
                                            Gio.FileCreateFlags.REPLACE_DESTINATION,
                                            null,
                                            (_f: any, res3: any) => {
                                                try {
                                                    cacheFile.replace_contents_finish(res3)
                                                } catch (err) {
                                                    console.warn(`[WallpaperManager] saving thumb to disk cache failed: ${err}`)
                                                }
                                                resolve(texture)
                                            }
                                        )
                                        return
                                    }
                                } catch (err) {
                                    console.warn(`[WallpaperManager] saving thumb to disk cache failed: ${err}`)
                                }

                                resolve(texture)
                            } catch (e) {
                                console.warn(`[WallpaperManager] thumb decode failed for ${srcPath}: ${e}`)
                                resolve(null)
                            }
                        }
                    )
                })
            })
        })().finally(() => {
            this._pendingThumbLoads.delete(key)
        })

        this._pendingThumbLoads.set(key, loadPromise)
        return loadPromise
    }

    /**
     * Evict thumbnail cache entries if the total count exceeds MAX_THUMB_CACHE_ENTRIES,
     * removing the oldest entries by modification/last-accessed time.
     * Note: Pruning runs in an idle callback during startup to avoid adding work
     * to the initial load, so new entries exceeding the cap are pruned on subsequent sessions.
     */
    pruneThumbnailCache() {
        if (!GLib.file_test(THUMB_CACHE_DIR, GLib.FileTest.IS_DIR)) return
        GLib.idle_add(GLib.PRIORITY_LOW, () => {
            try {
                const dir = Gio.File.new_for_path(THUMB_CACHE_DIR)
                const enumerator = dir.enumerate_children("standard::name,time::modified", Gio.FileQueryInfoFlags.NONE, null)
                const files: Array<{ file: any; mtime: number }> = []
                let info
                while ((info = enumerator.next_file(null)) !== null) {
                    const child = enumerator.get_child(info)
                    files.push({
                        file: child,
                        mtime: info.get_attribute_uint64("time::modified"),
                    })
                }
                if (files.length > MAX_THUMB_CACHE_ENTRIES) {
                    // Sort oldest first
                    files.sort((a, b) => a.mtime - b.mtime)
                    const toDelete = files.slice(0, files.length - MAX_THUMB_CACHE_ENTRIES)
                    for (const item of toDelete) {
                        try { item.file.delete(null) } catch {}
                    }
                }
            } catch (e) {
                console.warn("[WallpaperManager] pruneThumbnailCache error:", e)
            }
            return GLib.SOURCE_REMOVE
        })
    }

    async refreshFromDaemon() {
        if (isSettingsProcess) { this._loadSaved(); return }

        if (!this._current) {
            const path = await this.queryCurrentFromDaemon()
            if (path) {
                this._current = path
                this._save()
                this.emit("changed")
                this.warmPreview()
            }
        }
    }
}

export const Wallpaper = new WallpaperManager()
export default Wallpaper

