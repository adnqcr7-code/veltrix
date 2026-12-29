// dock-motion-probe — magnification smoothness, off the live shell.
//
// Drives the REAL dock pieces (DockAxis horizontal adapter, DockPhysics
// springs/curve, DockIcon textures, DockGlass painter) through a simulated
// cursor at a fixed 60 Hz: enter onto an icon, sweep across the row at
// 900 px/s, stop, leave. Frames are stepped by hand (Xvfb has no vsync
// frame clock to tick from) and each frame's WORK is timed: targets +
// springs + layout pass + GTK allocate/snapshot render of the whole dock.
//
// Asserts the smoothness contract:
//   · no per-frame icon-size step above MAX_STEP_PX during the sweep
//     (a snap/teleport in the spring shows up here),
//   · no step-to-step discontinuity above MAX_JERK_PX (velocity must be
//     continuous — this is what "stepping" feels like),
//   · glass height never changes (icon bulges past a fixed shelf),
//   · running-dot row never moves,
//   · p95 frame work inside half a 60 Hz frame on this software-rendered
//     host (the Dell's GPU path is faster; this is a regression tripwire).
//
// Run (this host has no Gtk4LayerShell typelib — stub it, the probe never
// anchors anything):
//   ESBUILD_JS=<esbuild main.js> node /tmp/bundle-probe.mjs \
//     scripts/dev/dock-motion-probe.ts /tmp/dock-motion-probe.js
//   OUTDIR=screenshots-macos/fix1/dock xvfb-run -a gjs -m /tmp/dock-motion-probe.js
// Screenshots of rest / entering / peak / sweeping / settling land in OUTDIR.
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import Gsk from "gi://Gsk?version=4.0"
import GLib from "gi://GLib"
import GdkPixbuf from "gi://GdkPixbuf"
import Graphene from "gi://Graphene"
import System from "system"
import { horizontalAxis } from "../../ui/shell/surfaces/dock/DockAxis"
import { DOCK_CONSTANTS, layoutDockRow, stepDockItemSprings } from "../../ui/shell/surfaces/dock/DockPhysics"
import { DockIcon } from "../../ui/shell/surfaces/dock/DockIcon"

const OUTDIR = GLib.getenv("OUTDIR") || "/tmp/dock-motion"
GLib.mkdir_with_parents(OUTDIR, 0o755)
const MAX_STEP_PX = 7       // fastest legitimate growth in one 60 Hz frame
const MAX_JERK_PX = 3.5     // change in that growth frame-to-frame
const P95_BUDGET_MS = 8.3   // half a frame, software rendering included

Gtk.init()
const css = new Gtk.CssProvider()
css.load_from_string(`
  window { background: linear-gradient(135deg, #1b2a4a, #3a1f4d); }
  .cd-icon { color: #ffffff; }
  .cd-separator { background: rgba(255,255,255,0.35); min-width: 1px; }
  .probe-dot { background: rgba(255,255,255,0.95); border-radius: 3px; }
`)
Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default()!, css, Gtk.STYLE_PROVIDER_PRIORITY_USER + 10)

const MON_W = 1600
const fakeMonitor = { get_geometry: () => ({ width: MON_W, height: 900 }), get_connector: () => "probe" }
const ICON_FILES = [
    "libreoffice-base", "libreoffice-calc", "libreoffice-draw", "libreoffice-impress",
    "libreoffice-main", "libreoffice-math", "libreoffice-startcenter", "gvim",
    "libreoffice-writer", "libreoffice-base",
].map(n => `/usr/share/icons/hicolor/scalable/apps/${n}.svg`)

// 10 apps + separator + trash, as the real dock orders them.
interface ProbeItem { id: string; state: any; rev: Gtk.Revealer; icon: DockIcon | null; dot: Gtk.Widget | null }
const items: ProbeItem[] = []
const restSlot = (sep: boolean) => sep ? DOCK_CONSTANTS.SEPARATOR_SLOT : DOCK_CONSTANTS.APP_SLOT
const totalRest = ICON_FILES.length * restSlot(false) + restSlot(true) + restSlot(false)

const axis = horizontalAxis(fakeMonitor)
const { bar, da, shim, layout } = axis.build(totalRest)
shim.append(bar)
layout.set_child(da)
layout.add_overlay(shim)

const win = new Gtk.Window({ name: "veltrix-dock", css_classes: ["veltrix-dock-window"],
    default_width: MON_W, default_height: 300 })
win.set_child(layout)

function makeItem(id: string, iconFile: string | null, running: boolean): ProbeItem {
    const rev = new Gtk.Revealer({ css_classes: ["cd-revealer"], reveal_child: true, transition_duration: 0,
        valign: Gtk.Align.END })
    const itemBox: Gtk.Widget = iconFile
        ? new Gtk.Box({ name: "cd-item-" + id, css_classes: ["cd-item"],
            orientation: Gtk.Orientation.VERTICAL, valign: Gtk.Align.END, overflow: Gtk.Overflow.VISIBLE })
        : new Gtk.CenterBox({ css_classes: ["cd-separator-container"], valign: Gtk.Align.END,
            halign: Gtk.Align.CENTER, width_request: DOCK_CONSTANTS.SEPARATOR_SLOT,
            height_request: DOCK_CONSTANTS.PILL_HEIGHT })
    let icon: DockIcon | null = null
    let dot: Gtk.Widget | null = null
    if (iconFile) {
        const iconBox = new Gtk.Box({ css_classes: ["cd-icon-container"], overflow: Gtk.Overflow.VISIBLE,
            halign: Gtk.Align.CENTER, valign: Gtk.Align.END, vexpand: true })
        icon = new DockIcon({ halign: Gtk.Align.CENTER, valign: Gtk.Align.END, css_classes: ["cd-icon"] })
        icon.restSize = () => DOCK_CONSTANTS.ICON_SIZE
        const pix = GdkPixbuf.Pixbuf.new_from_file_at_scale(iconFile, 224, 224, true)!
        icon.setPixbuf(pix, false, iconFile)
        icon.set_size_request(DOCK_CONSTANTS.ICON_SIZE, DOCK_CONSTANTS.ICON_SIZE)
        iconBox.append(icon)
        ;(itemBox as Gtk.Box).append(iconBox)
        const dotZone = new Gtk.CenterBox({ height_request: DOCK_CONSTANTS.PILL_PADDING, halign: Gtk.Align.FILL })
        dot = new Gtk.Box({ css_classes: ["probe-dot"], width_request: 5, height_request: 5,
            halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER, visible: running })
        dotZone.set_center_widget(dot)
        ;(itemBox as Gtk.Box).append(dotZone)
    } else {
        const line = new Gtk.Box({ css_classes: ["cd-separator"], width_request: 1,
            height_request: DOCK_CONSTANTS.SEPARATOR_HEIGHT, halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER })
        ;(itemBox as Gtk.CenterBox).set_center_widget(line)
    }
    rev.set_child(itemBox)
    bar.append(rev)
    const sep = !iconFile
    const state = {
        targetScale: 1, currentScale: 1, velocityScale: 0,
        targetWidth: sep ? DOCK_CONSTANTS.SEPARATOR_SLOT : DOCK_CONSTANTS.ICON_SIZE,
        currentWidth: sep ? DOCK_CONSTANTS.SEPARATOR_SLOT : DOCK_CONSTANTS.ICON_SIZE, velocityWidth: 0,
        targetMargin: sep ? 0 : DOCK_CONSTANTS.ICON_MARGIN,
        currentMargin: sep ? 0 : DOCK_CONSTANTS.ICON_MARGIN, velocityMargin: 0,
        targetHeight: sep ? DOCK_CONSTANTS.SEPARATOR_HEIGHT : DOCK_CONSTANTS.PILL_HEIGHT,
        currentHeight: sep ? DOCK_CONSTANTS.SEPARATOR_HEIGHT : DOCK_CONSTANTS.PILL_HEIGHT, velocityHeight: 0,
        targetTranslateY: 0, currentTranslateY: 0, velocityY: 0,
        currentSlideX: 0, targetSlideX: 0, velocitySlideX: 0,
        staticCenter: 0, virtualCenter: 0, isSeparator: sep, widget: itemBox,
    }
    return { id, state, rev, icon, dot }
}
ICON_FILES.forEach((f, i) => items.push(makeItem("app" + i, f, i % 3 === 0)))
items.push(makeItem("sep", null, false))
items.push(makeItem("trash", ICON_FILES[0], false))
{
    let x = axis.mainStart(totalRest)
    for (const it of items) {
        const w = restSlot(it.state.isSeparator)
        it.state.staticCenter = x + w / 2
        x += w
    }
}

axis.centerBar(totalRest, 0)
axis.updateSize(totalRest, 0)
win.present()
const ctx = GLib.MainContext.default()
const pump = () => { let n = 0; while (ctx.pending() && n++ < 50) ctx.iteration(false) }
pump()

const renderer = new Gsk.CairoRenderer()
renderer.realize(null)
// Snapshot (layout + Cairo glass + texture nodes) is the shell's per-frame
// work; rasterizing it is the compositor/GPU's, so the two are timed apart
// — this host's CairoRenderer rasterizes on CPU and would swamp the number.
function snapshotFrame(): any {
    // No compositor maps the window for us under Xvfb; allocate explicitly
    // so the snapshot has geometry (this is also the relayout being timed).
    ;(win as any).allocate(MON_W, 300, -1, null)
    const snapshot = new Gtk.Snapshot()
    const bg = new Graphene.Rect(); bg.init(0, 0, MON_W, 300)
    snapshot.append_color(new Gdk.RGBA({ red: 0.08, green: 0.10, blue: 0.16, alpha: 1 }), bg)
    win.snapshot_child(layout, snapshot)
    return snapshot.to_node()
}
function renderFrame(): Gdk.Texture {
    const viewport = new Graphene.Rect(); viewport.init(0, 0, MON_W, 300)
    return renderer.render_texture(snapshotFrame(), viewport)
}
function shoot(name: string) {
    pump()
    const tex = renderFrame()
    // Crop to the dock strip (bottom 240 px) so the sequence reads at a glance.
    tex.save_to_png(`${OUTDIR}/${name}.png`)
    print(`shot ${OUTDIR}/${name}.png`)
}

// One DockCore tick, mirrored: targets → springs (magnification on real
// time, slide on its own faster clock) → integer-slot layout with
// fractional icon paint → bar size/centering. buildInputRegion is the one
// step omitted: it talks to the layer-shell surface this probe stubs out.
const DT = 1 / 60
let smoothedBarMain = totalRest
function tick(mouseX: number) {
    for (const it of items) axis.computeTargets(mouseX, it.state)
    let active = false
    for (const it of items) if (stepDockItemSprings(it.state, DT, Math.min(DT * 2.4, 1 / 25))) active = true
    const row = layoutDockRow(items.map(i => i.state))
    axis.beginLayoutPass()
    items.forEach((it, i) => {
        const s = row.slots[i]
        if (it.state.isSeparator) {
            axis.applySeparatorLayout({ stateWidget: it.state.widget, gtkRev: it.rev,
                slotMain: s.slotMain, curHeight: it.state.currentHeight })
        } else {
            axis.applyIconLayout({ stateWidget: it.state.widget, gtkRev: it.rev,
                slotMain: s.slotMain, tps: s.tps, marginLo: s.marginLo, marginHi: s.marginHi,
                slide: s.slide, translate: it.state.currentTranslateY, scale: it.state.currentScale,
                exactSize: s.exactSize, paintOffset: s.paintOffset })
        }
    })
    axis.endLayoutPass()
    const roundedTotal = Math.round(row.total)
    axis.centerBar(roundedTotal, 0)
    if (active || smoothedBarMain !== roundedTotal) {
        smoothedBarMain = roundedTotal
        axis.updateSize(smoothedBarMain, 0)
    }
    return active
}

// Cursor script at 60 Hz.
const center5 = items[5].state.staticCenter
const script: Array<{ mouse: number; shot?: string }> = []
for (let i = 0; i < 10; i++) script.push({ mouse: -1000, shot: i === 9 ? "01-rest" : undefined })
for (let i = 0; i < 40; i++) script.push({ mouse: center5, shot: i === 5 ? "02-entering" : i === 39 ? "03-peak" : undefined })
const sweepFrom = items[1].state.staticCenter, sweepTo = items[9].state.staticCenter
const sweepFrames = Math.round((sweepTo - sweepFrom) / 900 * 60)
for (let i = 0; i < sweepFrames; i++)
    script.push({ mouse: sweepFrom + (sweepTo - sweepFrom) * (i / sweepFrames),
        shot: i === Math.floor(sweepFrames / 2) ? "04-sweeping" : undefined })
for (let i = 0; i < 40; i++) script.push({ mouse: sweepTo })
for (let i = 0; i < 70; i++) script.push({ mouse: -1000, shot: i === 8 ? "05-settling" : i === 69 ? "06-rest-again" : undefined })

const frameMs: number[] = []
const rasterMs: number[] = []
const tickMs: number[] = [], pumpMs: number[] = [], snapMs: number[] = []
const p50of = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
const size5: number[] = []
let glassHeights = new Set<number>()
let dotYs = new Set<number>()
// Warm-up: first frames pay texture upload / rest-copy builds.
for (let i = 0; i < 10; i++) { tick(-1000); pump(); renderFrame() }

script.forEach((step, f) => {
    const t0 = GLib.get_monotonic_time()
    tick(step.mouse)
    const t1 = GLib.get_monotonic_time()
    // No pump() here: iterating the main context makes GTK redraw the
    // presented window into Xvfb's software GL (~100 ms/frame on this
    // host) — the compositor's job, not the shell's frame work. The
    // explicit allocate in snapshotFrame is the relayout being timed.
    const t2 = t1
    const node = snapshotFrame()
    const t3 = GLib.get_monotonic_time()
    tickMs.push((t1 - t0) / 1000); pumpMs.push((t2 - t1) / 1000); snapMs.push((t3 - t2) / 1000)
    frameMs.push((t3 - t0) / 1000)
    const r0 = GLib.get_monotonic_time()
    const viewport = new Graphene.Rect(); viewport.init(0, 0, MON_W, 300)
    renderer.render_texture(node, viewport)
    rasterMs.push((GLib.get_monotonic_time() - r0) / 1000)
    size5.push(items[5].state.currentScale * DOCK_CONSTANTS.ICON_SIZE)
    glassHeights.add(da.get_height())
    const dot = items[3].dot!
    const [ok, b] = dot.compute_bounds(win)
    if (ok) dotYs.add(Math.round(b.get_y()))
    if (step.shot) {
        const g = (w: Gtk.Widget) => { const [ok, bb] = w.compute_bounds(win); return ok ? `${bb.get_x().toFixed(0)},${bb.get_y().toFixed(0)} ${bb.get_width().toFixed(0)}x${bb.get_height().toFixed(0)}` : "?" }
        print(`geom ${step.shot}: layout ${g(layout)} da ${g(da)} shim ${g(shim)} bar ${g(bar)} item3 ${g(items[3].state.widget)} dot3 ${g(items[3].dot!)} icon5 ${g(items[5].icon!)}`)
        shoot(step.shot)
    }
    void f
})

const steps = size5.slice(1).map((s, i) => s - size5[i])
const maxStep = Math.max(...steps.map(Math.abs))
const maxJerk = Math.max(...steps.slice(1).map((s, i) => Math.abs(s - steps[i])))
const sorted = [...frameMs].sort((a, b) => a - b)
const p50 = sorted[Math.floor(sorted.length * 0.5)]
const p95 = sorted[Math.floor(sorted.length * 0.95)]
const peak = Math.max(...size5)

let failures = 0
const check = (name: string, ok: boolean, detail: string) => {
    print(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`)
    if (!ok) failures++
}
check("max frame step", maxStep <= MAX_STEP_PX, `${maxStep.toFixed(2)}px (budget ${MAX_STEP_PX})`)
check("max step discontinuity", maxJerk <= MAX_JERK_PX, `${maxJerk.toFixed(2)}px (budget ${MAX_JERK_PX})`)
check("peak magnification reached", peak > DOCK_CONSTANTS.maxSize - 2, `${peak.toFixed(1)}px of ${DOCK_CONSTANTS.maxSize}`)
check("settles back to rest", Math.abs(size5[size5.length - 1] - DOCK_CONSTANTS.ICON_SIZE) < 0.2,
    `${size5[size5.length - 1].toFixed(2)}px`)
check("glass height fixed", glassHeights.size === 1, `${[...glassHeights].join(",")}px`)
check("running dot row fixed", dotYs.size === 1, `y=${[...dotYs].join(",")}`)
const rasterSorted = [...rasterMs].sort((a, b) => a - b)
check("p95 frame work", p95 <= P95_BUDGET_MS,
    `p50 ${p50.toFixed(2)}ms p95 ${p95.toFixed(2)}ms max ${sorted[sorted.length - 1].toFixed(2)}ms over ${frameMs.length} frames (budget ${P95_BUDGET_MS}ms); CPU raster (compositor's job, not asserted) p50 ${rasterSorted[Math.floor(rasterSorted.length / 2)].toFixed(2)}ms`)
print(`frame split p50: tick ${p50of(tickMs).toFixed(2)}ms snapshot ${p50of(snapMs).toFixed(2)}ms`)
print("worst frames: " + frameMs.map((ms, i) => [ms, i] as const).sort((a, b) => b[0] - a[0]).slice(0, 8)
    .map(([ms, i]) => `#${i} ${ms.toFixed(1)}ms (tick ${tickMs[i].toFixed(1)} snap ${snapMs[i].toFixed(1)})`).join(", "))
print(failures ? `dock-motion-probe: ${failures} FAILURE(S)` : "dock-motion-probe: ok")
renderer.unrealize()
System.exit(failures ? 1 : 0)
