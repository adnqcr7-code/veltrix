// Animated (moving) wallpaper — the pure rules, shared and probe-testable.
//
// Route chosen (2026-12-28): Veltrix's OWN layer-shell video surface
// (ui/shell/surfaces/animated-wallpaper/), painting a Gtk.MediaFile — GTK4's
// GStreamer backend (gtk4paintablesink), which decodes through the VAAPI
// plugin (gst-plugin-va) when present and falls back to software decode
// honestly when it is not. NOT mpvpaper: it is AUR-only like awww, adds a
// second wallpaper daemon whose pause/mute state the shell cannot see, and
// its IPC would be one more thing to race at lock time. NOT awww for video:
// awww animates GIFs but has no video decode and no pause verb, so a GIF
// routed through awww could never honour the pause rules below — GIFs take
// the same MediaFile surface as MP4/WebM, with awww painting the extracted
// static frame underneath as the fallback/underlay for every animated file.
//
// This module is deliberately GI-free: every rule that decides WHETHER the
// wallpaper may move, and every ffmpeg argv that prepares it, is a pure
// function scripts/dev/animated-wallpaper-probe.ts can drive headless.

export const ANIMATED_EXTENSIONS = [".mp4", ".webm", ".gif", ".m4v", ".mov"] as const
export const ANIMATED_MIME_TYPES = ["video/mp4", "video/webm", "image/gif", "video/x-m4v", "video/quicktime"] as const

/** True for a file the moving-wallpaper surface should own (MP4/WebM/GIF…). */
export function isAnimatedWallpaper(path: string | null | undefined): boolean {
    if (!path) return false
    const lower = path.toLowerCase()
    return ANIMATED_EXTENSIONS.some(ext => lower.endsWith(ext))
}

export function isAnimatedMime(mime: string): boolean {
    return (ANIMATED_MIME_TYPES as readonly string[]).includes(mime)
}

// ── Performance caps (iGPU guard) ────────────────────────────────────────────
// Defaults are sized for the Dell Latitude 7400's UHD 620: 30 fps at 1080p
// hardware-decodes at a few percent of the iGPU; a 4K60 software decode would
// compete with the dock. Caps are enforced by transcoding ONCE into the cache
// (audio stripped — mute is then a property of the file, not just the player)
// whenever the source exceeds them or carries an audio track.

export interface AnimatedCaps {
    /** Frames per second ceiling: 15 | 24 | 30 | 60. */
    fps: number
    /** Height ceiling in px (1080 = 1080p); 0 = source resolution. */
    maxHeight: number
}

export const DEFAULT_CAPS: AnimatedCaps = { fps: 30, maxHeight: 1080 }
export const FPS_CHOICES = [15, 24, 30, 60] as const
export const RESOLUTION_CHOICES = [
    { id: "720p", maxHeight: 720 },
    { id: "1080p", maxHeight: 1080 },
    { id: "1440p", maxHeight: 1440 },
    { id: "source", maxHeight: 0 },
] as const

export function normaliseCaps(raw: Partial<AnimatedCaps> | null | undefined): AnimatedCaps {
    const fps = FPS_CHOICES.includes(raw?.fps as typeof FPS_CHOICES[number]) ? (raw!.fps as number) : DEFAULT_CAPS.fps
    const heights = RESOLUTION_CHOICES.map(r => r.maxHeight) as readonly number[]
    const maxHeight = heights.includes(raw?.maxHeight ?? -1) ? (raw!.maxHeight as number) : DEFAULT_CAPS.maxHeight
    return { fps, maxHeight }
}

export interface MediaProbe {
    width: number
    height: number
    fps: number
    durationSec: number
    hasAudio: boolean
    codec: string
}

/** Parse `ffprobe -of json -show_streams -show_format` output. Null on junk. */
export function parseProbe(jsonText: string): MediaProbe | null {
    try {
        const data = JSON.parse(jsonText)
        const streams: any[] = Array.isArray(data?.streams) ? data.streams : []
        const video = streams.find(s => s?.codec_type === "video")
        if (!video) return null
        const rate = String(video.avg_frame_rate ?? video.r_frame_rate ?? "0/1")
        const [num, den] = rate.split("/").map(Number)
        const fps = den > 0 && num > 0 ? num / den : 0
        return {
            width: Number(video.width) || 0,
            height: Number(video.height) || 0,
            fps,
            durationSec: Number(data?.format?.duration ?? video.duration) || 0,
            hasAudio: streams.some(s => s?.codec_type === "audio"),
            codec: String(video.codec_name ?? ""),
        }
    } catch {
        return null
    }
}

export function probeArgv(path: string): string[] {
    return ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path]
}

/** Does this source need the capped, audio-stripped cache copy? */
export function needsTranscode(probe: MediaProbe | null, caps: AnimatedCaps): boolean {
    if (!probe) return true // unknown shape: normalise rather than trust it
    if (probe.hasAudio) return true // mute must be a property of the file
    if (probe.fps > caps.fps + 0.5) return true
    if (caps.maxHeight > 0 && probe.height > caps.maxHeight) return true
    // GIF/WebM decode paths vary; H.264 in MP4 is the VAAPI-friendly shape.
    if (probe.codec !== "h264") return true
    return false
}

/**
 * ffmpeg argv for the capped cache copy: scaled to the height cap (never
 * upscaled, even dimensions), fps-capped, audio REMOVED, H.264 so the
 * GStreamer VAAPI decoder can take it on Intel iGPUs.
 */
export function transcodeArgv(src: string, dest: string, caps: AnimatedCaps): string[] {
    const scale = caps.maxHeight > 0
        ? `scale=-2:'min(${caps.maxHeight},ih)':flags=bicubic`
        : "scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=bicubic"
    return [
        "ffmpeg", "-nostdin", "-v", "error", "-y",
        "-i", src,
        "-an", // no audio track ever reaches the wallpaper surface
        "-vf", `${scale},fps=${caps.fps}`,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        dest,
    ]
}

/**
 * ffmpeg argv for the representative static frame: seek ~10% in (past fade-ins
 * and black first frames, capped at 5 s), one frame, JPEG. This frame is the
 * greeter/lockscreen/depth-effect/thumbnail still — see ui/lib/wallpaper.ts.
 */
export function staticFrameArgv(src: string, dest: string, durationSec: number): string[] {
    const seek = durationSec > 0 ? Math.min(5, Math.max(0.1, durationSec * 0.1)) : 0.5
    return [
        "ffmpeg", "-nostdin", "-v", "error", "-y",
        "-ss", seek.toFixed(3),
        "-i", src,
        "-an", "-frames:v", "1", "-q:v", "3",
        dest,
    ]
}

/** Cache file names, keyed by the caller's content hash of the source. */
export function staticFrameName(hash: string): string {
    return `${hash}-frame.jpg`
}
export function cappedVideoName(hash: string, caps: AnimatedCaps): string {
    return `${hash}-${caps.fps}fps-${caps.maxHeight || "src"}.mp4`
}

// ── Pause rules ──────────────────────────────────────────────────────────────
// The wallpaper moves ONLY when every input is clear. Each input is owned by
// the engine (core/AnimatedWallpaper.ts); the decision itself is pure so the
// probe can enumerate it. `reducedMotion` is stronger than a pause: the video
// surface hides entirely and the static frame (awww underlay) is the wallpaper.

export interface PauseInputs {
    /** A real-fullscreen window is focused (games/video own the screen). */
    fullscreenFocused: boolean
    /** Lockscreen or greeter is up. */
    locked: boolean
    /** power-profiles-daemon says power-saver, or battery is low & draining. */
    powerSaver: boolean
    /** Sustained high CPU — the wallpaper yields rather than compete. */
    cpuHigh: boolean
    /** No monitor is showing the desktop (all outputs off/removed). */
    monitorOff: boolean
    /** Accessibility reduce-motion: static frame only, no surface at all. */
    reducedMotion: boolean
}

export const CLEAR_INPUTS: PauseInputs = {
    fullscreenFocused: false, locked: false, powerSaver: false,
    cpuHigh: false, monitorOff: false, reducedMotion: false,
}

export type PlaybackDecision = "play" | "pause" | "static-only"

export function decidePlayback(inputs: PauseInputs): PlaybackDecision {
    if (inputs.reducedMotion) return "static-only"
    if (inputs.fullscreenFocused || inputs.locked || inputs.powerSaver
        || inputs.cpuHigh || inputs.monitorOff) return "pause"
    return "play"
}

/** Human-readable reason list for doctor/settings notes (empty = playing). */
export function pauseReasons(inputs: PauseInputs): string[] {
    const reasons: string[] = []
    if (inputs.reducedMotion) reasons.push("reduce-motion")
    if (inputs.fullscreenFocused) reasons.push("fullscreen-app")
    if (inputs.locked) reasons.push("locked")
    if (inputs.powerSaver) reasons.push("power-saver")
    if (inputs.cpuHigh) reasons.push("cpu-load")
    if (inputs.monitorOff) reasons.push("monitor-off")
    return reasons
}

// CPU guard hysteresis: pause above HIGH for two consecutive samples, resume
// only below LOW — a single threshold would flap around it.
export const CPU_HIGH = 0.85
export const CPU_LOW = 0.60

export function cpuHighNext(currentlyHigh: boolean, load: number, consecutiveHigh: number): { high: boolean; consecutiveHigh: number } {
    if (currentlyHigh) {
        return load < CPU_LOW
            ? { high: false, consecutiveHigh: 0 }
            : { high: true, consecutiveHigh }
    }
    const next = load >= CPU_HIGH ? consecutiveHigh + 1 : 0
    return { high: next >= 2, consecutiveHigh: next }
}

/** Busy fraction between two /proc/stat cpu lines; null when unusable. */
export function cpuLoadBetween(prev: number[], next: number[]): number | null {
    if (prev.length < 5 || next.length < 5) return null
    const total = (v: number[]) => v.reduce((a, b) => a + b, 0)
    const idle = (v: number[]) => v[3] + (v[4] ?? 0) // idle + iowait
    const dTotal = total(next) - total(prev)
    if (dTotal <= 0) return null
    return Math.max(0, Math.min(1, 1 - (idle(next) - idle(prev)) / dTotal))
}

export function parseProcStatCpu(text: string): number[] | null {
    const line = text.split("\n").find(l => l.startsWith("cpu "))
    if (!line) return null
    const nums = line.slice(4).trim().split(/\s+/).map(Number)
    return nums.every(Number.isFinite) ? nums : null
}
