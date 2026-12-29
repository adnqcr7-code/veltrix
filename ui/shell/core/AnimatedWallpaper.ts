// AnimatedWallpaper — engine for moving wallpapers (MP4/WebM/GIF).
//
// Owns: preparing a source (ffprobe → static-frame extraction → capped,
// audio-stripped cache copy when needed), the ONE shared Gtk.MediaFile
// stream every monitor's surface paints, and the pause inputs. The rules
// themselves are pure (ui/lib/animated-wallpaper.ts); this file is the wiring
// to live signals: compositor fullscreen focus, lock state (app.ts calls
// setLocked), power-profiles-daemon + low battery, a /proc/stat CPU sampler,
// surface visibility (monitor off/removed), and reduce-motion.
//
// Mute is triple-locked: the cache copy has NO audio track (-an), the stream
// is set_muted(true), and its volume is 0. Loop is the stream's own.
// Decode: Gtk.MediaFile is GTK4's GStreamer backend — VAAPI (gst-plugin-va)
// when installed, software otherwise; stats() says which file is playing so
// doctor/settings never claim hardware decode we cannot see.

import Gtk from "gi://Gtk?version=4.0"
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import { execAsync } from "../../lib/process"
import {
    AnimatedCaps, CLEAR_INPUTS, MediaProbe, PauseInputs, PlaybackDecision,
    cappedVideoName, cpuHighNext, cpuLoadBetween, decidePlayback,
    needsTranscode, normaliseCaps, parseProbe, parseProcStatCpu,
    pauseReasons, probeArgv, staticFrameArgv, staticFrameName, transcodeArgv,
} from "../../lib/animated-wallpaper"
// CompositorState / ReduceMotion / BatteryService are imported DYNAMICALLY in
// _wireSignals(): WallpaperManager (which imports this engine) also runs in
// the Settings process, where opening compositor sockets is wrong and the
// settings-closure check forbids shell-only modules. The engine only wires
// live signals in the shell, when start() is first called.

const CACHE_DIR = `${GLib.get_user_cache_dir()}/veltrix/animated-wallpaper`

export interface PreparedAnimated {
    source: string
    /** File the surface actually plays (capped cache copy or the source). */
    playPath: string
    /** Extracted still for greeter/lock/depth/thumbnails; null if ffmpeg failed. */
    staticFrame: string | null
    probe: MediaProbe | null
    transcoded: boolean
}

/** Cache identity: path + mtime + size, hashed — the thumbnail cache's
 *  convention (WallpaperManager.getCacheKeyAndPath). Hashing a whole video
 *  to name its cache would cost more than the decode it saves. */
function cacheHash(path: string): string {
    let stamp = ""
    try {
        const info = Gio.File.new_for_path(path).query_info(
            "time::modified,time::modified-usec,standard::size", Gio.FileQueryInfoFlags.NONE, null)
        stamp = `${info.get_attribute_uint64("time::modified")}:${info.get_attribute_uint32("time::modified-usec")}:${info.get_size()}`
    } catch { /* stamp stays empty; path alone still keys the cache */ }
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, `${path}:${stamp}`, -1)
}

function ensureCacheDir() {
    if (!GLib.file_test(CACHE_DIR, GLib.FileTest.IS_DIR)) GLib.mkdir_with_parents(CACHE_DIR, 0o755)
}

/** Run ffmpeg to a `.part` sibling then rename, so a killed transcode never
 *  leaves a truncated file the cache later trusts. */
async function ffmpegTo(argv: string[], dest: string): Promise<boolean> {
    const part = `${dest}.${GLib.uuid_string_random()}.part${dest.slice(dest.lastIndexOf("."))}`
    try {
        await execAsync([...argv.slice(0, -1), part], { timeoutMs: 10 * 60 * 1000 })
        Gio.File.new_for_path(part).move(Gio.File.new_for_path(dest), Gio.FileCopyFlags.OVERWRITE, null, null)
        return GLib.file_test(dest, GLib.FileTest.EXISTS)
    } catch (e) {
        console.warn(`[AnimatedWallpaper] ffmpeg failed for ${dest}: ${e}`)
        try { Gio.File.new_for_path(part).delete(null) } catch { /* absent */ }
        return false
    }
}

class AnimatedWallpaperEngine {
    private _prepared: PreparedAnimated | null = null
    private _stream: Gtk.MediaFile | null = null
    private _inputs: PauseInputs = { ...CLEAR_INPUTS, reducedMotion: AnimatedWallpaperEngine._readReduceMotion() }

    /** Same gsetting ReduceMotion.ts owns; read directly only for the
     *  pre-wiring initial value (the live listener comes via dynamic import). */
    private static _readReduceMotion(): boolean {
        try {
            return !new Gio.Settings({ schema_id: "org.gnome.desktop.interface" })
                .get_boolean("enable-animations")
        } catch { return false }
    }
    private _decision: PlaybackDecision = "pause"
    private _listeners = new Set<() => void>()
    private _wired = false
    private _cpuTimer = 0
    private _cpuPrev: number[] | null = null
    private _cpuStreak = 0
    private _visibleSurfaces = 0
    private _everHadSurface = false
    private _profileSaver = false
    private _syncPower: (() => void) | null = null
    private _streamError = false

    get prepared() { return this._prepared }
    get stream() { return this._stream }
    get decision() { return this._decision }
    get active() { return this._prepared !== null }

    stats() {
        return {
            active: this.active,
            source: this._prepared?.source ?? "",
            playPath: this._prepared?.playPath ?? "",
            staticFrame: this._prepared?.staticFrame ?? "",
            transcoded: this._prepared?.transcoded ?? false,
            codec: this._prepared?.probe?.codec ?? "",
            width: this._prepared?.probe?.width ?? 0,
            height: this._prepared?.probe?.height ?? 0,
            fps: this._prepared?.probe?.fps ?? 0,
            hasAudio: this._prepared?.probe?.hasAudio ?? false,
            muted: true, // by construction: -an cache copy + muted stream
            loop: true,
            decision: this._decision,
            pauseReasons: pauseReasons(this._inputs),
        }
    }

    onChange(fn: () => void): () => void {
        this._listeners.add(fn)
        return () => this._listeners.delete(fn)
    }

    private _emit() { this._listeners.forEach(fn => { try { fn() } catch { /* listener's bug */ } }) }

    /**
     * Probe + extract the static frame + build the capped copy if the source
     * needs one. Pure preparation: does not start playback (start() does),
     * so Settings can prepare before the shell commits to the change.
     */
    async prepare(source: string, capsRaw?: Partial<AnimatedCaps>): Promise<PreparedAnimated> {
        const caps = normaliseCaps(capsRaw)
        ensureCacheDir()
        const hash = cacheHash(source)

        let probe: MediaProbe | null = null
        try { probe = parseProbe(await execAsync(probeArgv(source), { timeoutMs: 30000 })) }
        catch (e) { console.warn(`[AnimatedWallpaper] ffprobe unavailable/failed: ${e}`) }

        const framePath = `${CACHE_DIR}/${staticFrameName(hash)}`
        let staticFrame: string | null = GLib.file_test(framePath, GLib.FileTest.EXISTS) ? framePath : null
        if (!staticFrame) {
            const ok = await ffmpegTo(staticFrameArgv(source, framePath, probe?.durationSec ?? 0), framePath)
            staticFrame = ok ? framePath : null
        }

        let playPath = source
        let transcoded = false
        if (needsTranscode(probe, caps)) {
            const capped = `${CACHE_DIR}/${cappedVideoName(hash, caps)}`
            if (GLib.file_test(capped, GLib.FileTest.EXISTS)
                || await ffmpegTo(transcodeArgv(source, capped, caps), capped)) {
                playPath = capped
                transcoded = true
            } else {
                // ffmpeg missing/failed: play the source muted rather than
                // refusing the wallpaper; caps are then unenforced (logged).
                console.warn("[AnimatedWallpaper] capped copy failed; playing source muted, caps unenforced")
            }
        }
        return { source, playPath, staticFrame, probe, transcoded }
    }

    /** Start (or replace) playback of a prepared wallpaper. */
    start(prepared: PreparedAnimated) {
        this._wireSignals()
        this.stopStream()
        this._prepared = prepared
        const stream = Gtk.MediaFile.new_for_file(Gio.File.new_for_path(prepared.playPath))
        stream.set_loop(true)
        stream.set_muted(true)
        stream.set_volume(0)
        this._streamError = false
        stream.connect("notify::error", () => {
            if (this._stream !== stream) return
            const err = (stream as any).error
            if (err && !this._streamError) {
                // Missing GStreamer plugin/codec: hide the surface so awww's
                // static frame is the wallpaper, never a black rectangle.
                this._streamError = true
                console.error(`[AnimatedWallpaper] stream error, static frame stays up: ${err.message ?? err}`)
                this._apply()
            }
        })
        this._stream = stream
        this._startCpuSampler()
        this._apply()
        this._emit()
        console.log(`[AnimatedWallpaper] ${prepared.source} → ${prepared.playPath}`
            + ` (transcoded=${prepared.transcoded}, frame=${prepared.staticFrame ?? "none"}, decision=${this._decision})`)
    }

    /** Back to a static wallpaper: stream gone, surfaces hide. */
    stop() {
        this.stopStream()
        this._prepared = null
        if (this._cpuTimer) { GLib.source_remove(this._cpuTimer); this._cpuTimer = 0 }
        this._inputs.cpuHigh = false
        this._decision = "pause"
        this._emit()
    }

    private stopStream() {
        if (this._stream) {
            try { this._stream.set_playing(false) } catch { /* already gone */ }
            this._stream = null
        }
    }

    // ── Pause inputs (app.ts / surfaces feed the ones only they can see) ────

    setLocked(locked: boolean) { this._set("locked", locked) }

    /** Surfaces report map/unmap; zero mapped = every monitor off/removed.
     *  Guarded by _everHadSurface so boot (no surface yet) is not "off". */
    setVisibleSurfaces(count: number) {
        this._visibleSurfaces = count
        if (count > 0) this._everHadSurface = true
        this._set("monitorOff", this._everHadSurface && count === 0)
    }

    private _set<K extends keyof PauseInputs>(key: K, value: PauseInputs[K]) {
        if (this._inputs[key] === value) return
        this._inputs[key] = value
        this._apply()
    }

    private _apply() {
        const next = this._streamError ? "static-only" as const : decidePlayback(this._inputs)
        const changed = next !== this._decision
        this._decision = next
        if (this._stream) {
            // Mute/loop re-asserted on every apply: no path un-mutes this.
            this._stream.set_muted(true)
            this._stream.set_volume(0)
            this._stream.set_loop(true)
            this._stream.set_playing(next === "play" && this.active)
        }
        if (changed) {
            console.log(`[AnimatedWallpaper] decision=${next} (${pauseReasons(this._inputs).join(",") || "clear"})`)
            this._emit()
        }
    }

    private _wireSignals() {
        if (this._wired) return
        this._wired = true
        void this._wireLiveSignals()
    }

    private async _wireLiveSignals() {
        const [{ default: compositor, FULLSCREEN }, { onReduceMotionChange }, Battery] =
            await Promise.all([
                import("./CompositorState"), import("./ReduceMotion"), import("./BatteryService"),
            ])
        const syncFullscreen = () => {
            const c = compositor.focusedClient
            this._set("fullscreenFocused", !!c && c.fullscreen === FULLSCREEN)
        }
        compositor.connect("changed", syncFullscreen)
        syncFullscreen()

        onReduceMotionChange(v => this._set("reducedMotion", v))

        const syncPower = () => {
            const lowBattery = Battery.present() && !Battery.charging() && !Battery.charged()
                && Battery.fraction() < 0.20
            this._set("powerSaver", this._profileSaver || lowBattery)
        }
        Battery.watch(syncPower)
        this._syncPower = syncPower
        syncPower()

        // power-profiles-daemon: ActiveProfile == "power-saver" pauses.
        // Absent daemon (not installed) = never saver by profile; the low-
        // battery rule above still applies. Async proxy: no boot stall.
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null,
            "net.hadess.PowerProfiles", "/net/hadess/PowerProfiles",
            "net.hadess.PowerProfiles", null,
            (_src: any, res: any) => {
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res)
                    const read = () => {
                        const v = proxy.get_cached_property("ActiveProfile")
                        this._profileSaver = v?.get_string?.()[0] === "power-saver"
                        this._syncPower?.()
                    }
                    proxy.connect("g-properties-changed", read)
                    read()
                } catch (e) {
                    console.log(`[AnimatedWallpaper] power-profiles-daemon unavailable: ${e}`)
                }
            })
    }

    private _startCpuSampler() {
        if (this._cpuTimer) return
        this._cpuPrev = null
        this._cpuStreak = 0
        this._cpuTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 2, () => {
            if (!this.active) return GLib.SOURCE_REMOVE
            try {
                const [ok, data] = GLib.file_get_contents("/proc/stat")
                if (ok) {
                    const now = parseProcStatCpu(new TextDecoder().decode(data as Uint8Array))
                    if (now && this._cpuPrev) {
                        const load = cpuLoadBetween(this._cpuPrev, now)
                        if (load !== null) {
                            const r = cpuHighNext(this._inputs.cpuHigh, load, this._cpuStreak)
                            this._cpuStreak = r.consecutiveHigh
                            this._set("cpuHigh", r.high)
                        }
                    }
                    if (now) this._cpuPrev = now
                }
            } catch { /* /proc unreadable: no CPU guard, other rules stand */ }
            return GLib.SOURCE_CONTINUE
        })
    }
}

export const AnimatedWallpaper = new AnimatedWallpaperEngine()
export default AnimatedWallpaper
