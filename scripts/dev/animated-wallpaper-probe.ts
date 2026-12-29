// animated-wallpaper-probe — moving wallpapers, proven headless.
//
//   ./scripts/bundle.sh --js scripts/dev/animated-wallpaper-probe.ts /tmp/aw-probe.js \
//     && gjs -m /tmp/aw-probe.js [workdir]
//
// Generates a real test clip (lavfi gradient, 1920x1200@60 WITH an audio
// track — the hostile case), then drives the exact pure rules + ffmpeg argv
// builders the shell uses: probe → needsTranscode → capped muted cache copy →
// static frame, and enumerates the pause decision table (fullscreen, lock,
// power-saver, CPU, monitor-off, reduce-motion). Exits non-zero on failure.

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import {
    CLEAR_INPUTS, DEFAULT_CAPS, cpuHighNext, decidePlayback, isAnimatedWallpaper,
    needsTranscode, normaliseCaps, parseProbe, probeArgv, staticFrameArgv,
    transcodeArgv,
} from "../../ui/lib/animated-wallpaper"

let failures = 0
const check = (name: string, ok: boolean, detail = "") => {
    print(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`)
    if (!ok) failures++
}

function run(argv: string[]): { ok: boolean; out: string; ms: number } {
    const t0 = GLib.get_monotonic_time()
    try {
        const proc = Gio.Subprocess.new(argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE)
        const [, out, err] = proc.communicate_utf8(null, null)
        return { ok: proc.get_successful(), out: (out ?? "") + (err ?? ""), ms: (GLib.get_monotonic_time() - t0) / 1000 }
    } catch (e) {
        return { ok: false, out: String(e), ms: (GLib.get_monotonic_time() - t0) / 1000 }
    }
}

const work = (globalThis as any).ARGV?.[0] ?? GLib.dir_make_tmp("veltrix-aw-probe-XXXXXX")
GLib.mkdir_with_parents(work, 0o755)
const src = `${work}/test-wallpaper.mp4`
const capped = `${work}/capped.mp4`
const frame = `${work}/frame.jpg`

// ── Detection + caps ─────────────────────────────────────────────────────────
check("mp4/webm/gif are animated", ["a.mp4", "a.WEBM", "a.gif"].every(isAnimatedWallpaper))
check("jpg/png are not", !["a.jpg", "a.png", ""].some(isAnimatedWallpaper))
check("caps default 30fps/1080p", DEFAULT_CAPS.fps === 30 && DEFAULT_CAPS.maxHeight === 1080)
check("junk caps normalise to default", normaliseCaps({ fps: 999, maxHeight: 333 }).fps === 30)

// ── Pause decision table ─────────────────────────────────────────────────────
check("all clear → play", decidePlayback(CLEAR_INPUTS) === "play")
for (const key of ["fullscreenFocused", "locked", "powerSaver", "cpuHigh", "monitorOff"] as const) {
    check(`${key} → pause`, decidePlayback({ ...CLEAR_INPUTS, [key]: true }) === "pause")
    check(`${key} clears → resume`, decidePlayback(CLEAR_INPUTS) === "play")
}
check("reduce-motion → static-only", decidePlayback({ ...CLEAR_INPUTS, reducedMotion: true }) === "static-only")
check("reduce-motion beats pause", decidePlayback({ ...CLEAR_INPUTS, reducedMotion: true, locked: true }) === "static-only")
// CPU hysteresis: two hot samples to pause, cool below 60% to resume.
let cpu = cpuHighNext(false, 0.95, 0)
check("one hot sample does not pause", !cpu.high)
cpu = cpuHighNext(cpu.high, 0.95, cpu.consecutiveHigh)
check("two hot samples pause", cpu.high)
check("still hot at 70% (hysteresis)", cpuHighNext(true, 0.70, 2).high)
check("resumes below 60%", !cpuHighNext(true, 0.50, 2).high)

// ── Real clip: gradient + sine audio, over both caps ────────────────────────
const gen = run(["ffmpeg", "-nostdin", "-v", "error", "-y",
    "-f", "lavfi", "-i", "gradients=s=1920x1200:r=60:d=3:c0=0x0A1E40:c1=0x48D9E8:c2=0x7656C8:c3=0x09090B",
    "-f", "lavfi", "-i", "sine=frequency=440:d=3",
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", src])
check("test clip generated (1920x1200@60 + audio)", gen.ok && GLib.file_test(src, GLib.FileTest.EXISTS), gen.ok ? "" : gen.out.slice(-200))
if (!gen.ok) { print(`${failures} FAILURE(S)`); imports.system.exit(1) }

const probe = parseProbe(run(probeArgv(src)).out)
check("probe reads shape", !!probe && probe.width === 1920 && probe.height === 1200, JSON.stringify(probe))
check("probe sees audio + ~60fps", !!probe && probe.hasAudio && probe.fps > 59)
check("over-cap + audio → transcode", needsTranscode(probe, DEFAULT_CAPS))

const tc = run(transcodeArgv(src, capped, DEFAULT_CAPS))
check("capped copy built", tc.ok && GLib.file_test(capped, GLib.FileTest.EXISTS), `${Math.round(tc.ms)}ms`)
const cappedProbe = parseProbe(run(probeArgv(capped)).out)
check("capped: NO audio track (mute is in the file)", !!cappedProbe && !cappedProbe.hasAudio)
check("capped: height ≤1080", !!cappedProbe && cappedProbe.height <= 1080, `${cappedProbe?.width}x${cappedProbe?.height}`)
check("capped: fps ≤30.5", !!cappedProbe && cappedProbe.fps <= 30.5, `${cappedProbe?.fps}`)
check("capped copy needs no further transcode", !needsTranscode(cappedProbe, DEFAULT_CAPS))

const fr = run(staticFrameArgv(src, frame, probe?.durationSec ?? 0))
const frameSize = (() => { try { return Gio.File.new_for_path(frame).query_info("standard::size", 0, null).get_size() } catch { return 0 } })()
check("static frame extracted", fr.ok && frameSize > 5000, `${frameSize} bytes, ${Math.round(fr.ms)}ms`)

// Loop/mute are stream properties set in core/AnimatedWallpaper.start()
// (set_loop(true), set_muted(true), volume 0, re-asserted on every apply);
// the screenshot probe exercises the live Gtk.MediaFile under Xvfb.

print(failures === 0 ? "ALL OK" : `${failures} FAILURE(S)`)
imports.system.exit(failures === 0 ? 0 : 1)
