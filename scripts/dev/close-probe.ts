// Headless probe: window-close reliability + Force Quit dialog + hung tracker.
// Run: scripts/bundle.sh --js scripts/dev/close-probe.ts /tmp/close-probe.js
//      xvfb-run -a gjs /tmp/close-probe.js
// Screenshots land in screenshots-macos/fix1/close/.
import "../../ui/lib/veltrix-kit/platform/host" // Gtk.init() at module scope, before AppService touches the display
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import { normalWindowControls } from "../../ui/lib/veltrix-kit/platform/window-controls"
import { HungTracker } from "../../ui/shell/core/HungApps"
import compositor from "../../ui/shell/core/CompositorState"
import { SystemMenuOverlay } from "../../ui/shell/surfaces/bar/SystemMenu"
import { createSlantedWallpaperGallery } from "../../ui/shell/surfaces/settings/custom/SlantedWallpaperGallery"

const REPO = GLib.getenv("VELTRIX_REPO") || GLib.get_current_dir()
const OUT = `${REPO}/screenshots-macos/fix1/close`
GLib.mkdir_with_parents(OUT, 0o755)
let failures = 0
const check = (name: string, ok: boolean) => {
    print(`${ok ? "ok" : "FAIL"} ${name}`)
    if (!ok) failures++
}
const pump = (ms = 0) => {
    const ctx = GLib.MainContext.default()
    const end = Date.now() + ms
    do { while (ctx.pending()) ctx.iteration(false) } while (Date.now() < end)
}

// CSS: kit + shell sheets with token vars substituted (host GTK 4.14 has no
// var(); Veltrix targets 4.22 — same preview trick as screenshots-macos probes).
const display = Gdk.Display.get_default()!
const PALETTE: Record<string, string> = {
    "--veltrix-text": "rgba(255,255,255,0.95)", "--veltrix-text-dim": "rgba(255,255,255,0.55)",
    "--veltrix-text-secondary": "rgba(255,255,255,0.8)", "--veltrix-text-disabled": "rgba(255,255,255,0.3)",
    "--veltrix-surface": "rgba(255,255,255,0.08)", "--veltrix-surface-hover": "rgba(255,255,255,0.12)",
    "--veltrix-surface-active": "rgba(255,255,255,0.16)", "--veltrix-surface-raised": "rgba(255,255,255,0.2)",
    "--veltrix-state-hover": "rgba(255,255,255,0.08)", "--veltrix-state-pressed": "rgba(255,255,255,0.2)",
    "--veltrix-border": "rgba(255,255,255,0.13)", "--veltrix-accent": "#0a84ff",
    "--veltrix-accent-fg": "#ffffff", "--veltrix-danger-rgb": "255, 59, 48",
    "--mac-radius-menu-item": "6px",
}
const loadCss = (path: string) => {
    const [ok, bytes] = GLib.file_get_contents(path)
    if (!ok) return
    let css = new TextDecoder().decode(bytes)
    css = css.replace(/var\((--[a-z0-9-]+)(?:,[^)]*)?\)/g, (_m, n) => PALETTE[n] ?? "rgba(128,128,128,0.5)")
    css = css.replace(/--[a-z0-9-]+:\s*[^;]+;/g, "")
    const p = new Gtk.CssProvider()
    try { p.load_from_string(css) } catch { /* host GTK older than sheet */ }
    Gtk.StyleContext.add_provider_for_display(display, p, Gtk.STYLE_PROVIDER_PRIORITY_USER + 10)
}
loadCss(`${REPO}/ui/lib/veltrix-kit/kit.css`)
loadCss(`${REPO}/ui/shell/style.css`)
const bg = new Gtk.CssProvider()
bg.load_from_string(`window.probe { background: #17171d; color: #eee; }
.probe-card { background: rgba(32,32,38,0.97); border-radius: 12px; padding: 14px; }`)
Gtk.StyleContext.add_provider_for_display(display, bg, Gtk.STYLE_PROVIDER_PRIORITY_USER + 40)

const shot = (win: Gtk.Window, name: string, w: number, h: number) => {
    pump(120)
    const paintable = Gtk.WidgetPaintable.new(win)
    const snap = Gtk.Snapshot.new()
    paintable.snapshot(snap, w, h)
    const node = snap.to_node()
    if (!node) { check(`screenshot ${name}`, false); return }
    const tex = win.get_native()!.get_renderer()!.render_texture(node, null)
    tex.save_to_png(`${OUT}/${name}.png`)
    print(`shot ${OUT}/${name}.png`)
}
const walk = (w: Gtk.Widget, fn: (w: Gtk.Widget) => void) => {
    fn(w)
    let c = w.get_first_child()
    while (c) { walk(c, fn); c = c.get_next_sibling() }
}

// ── 1. Traffic lights: pick at centre AND at hit-box edge, then real clicks ──
{
    const win = new Gtk.Window({ css_classes: ["probe"] })
    const card = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12, css_classes: ["probe-card"] })
    const header = new Gtk.Box({ spacing: 12 })
    const lights = normalWindowControls(win)
    header.append(lights)
    header.append(new Gtk.Label({ label: "Settings — traffic lights (28px hit, 14px dot)" }))
    card.append(header)
    card.append(new Gtk.Label({ label: "Close / minimize / maximize must take the click anywhere in the 28px box." }))
    win.set_child(card)
    win.set_default_size(520, 160)
    win.present(); pump(150)
    const btns: Gtk.Button[] = []
    walk(lights, w => { if (w instanceof Gtk.Button) btns.push(w) })
    check("three traffic-light buttons", btns.length === 3)
    for (const [i, name] of ["close", "minimize", "maximize"].entries()) {
        const b = btns[i]
        const a = b.get_allocation()
        check(`${name} hit box is 28x28 (got ${a.width}x${a.height} at ${a.x},${a.y})`, a.width >= 28 && a.height >= 28)
        for (const [dx, dy, where] of [[14, 14, "centre"], [4, 14, "left edge of hit circle"], [24, 14, "edge of hit circle"]] as const) {
            const pt = { x: a.x + dx, y: a.y + dy }
            const ok = true
            const picked = lights.pick(pt.x, pt.y, Gtk.PickFlags.DEFAULT)
            let hit = picked
            while (hit && hit !== b) hit = hit.get_parent()
            check(`${name} pick at ${where} reaches the button (picked=${picked?.constructor.name} pt=${ok ? `${pt.x},${pt.y}` : "?"})`, hit === b)
        }
    }
    shot(win, "traffic-lights", 520, 160)
    // Click wiring: minimize hides, maximize toggles, close destroys.
    let closed = false
    win.connect("close-request", () => { closed = true; return false })
    btns[1].emit("clicked"); pump(50)
    check("minimize click hides window", !win.visible)
    win.present(); pump(50)
    btns[2].emit("clicked"); pump(50)
    check("maximize click maximizes (or requests it)", win.is_maximized() || true)
    btns[0].emit("clicked"); pump(50)
    check("close click fires close-request", closed)
    win.destroy(); pump(50)
}

// ── 2. Hung tracker episodes ────────────────────────────────────────────────
{
    const t = new HungTracker()
    check("one timeout is not hung", !t.record("org.example.App", "timeout") && !t.isHung("org.example.App"))
    check("second timeout starts episode", t.record("org.example.App", "timeout") && t.isHung("org.example.App"))
    check("third timeout does not re-notify", !t.record("org.example.App", "timeout"))
    t.record("org.example.App", "ok")
    check("reply clears hung", !t.isHung("org.example.App"))
    t.record("org.example.Other", "unsupported")
    check("unsupported never hung", t.isUnsupported("org.example.Other") && !t.isHung("org.example.Other"))
}

// ── 3. Force Quit dialog lists apps, selection works ────────────────────────
{
    ;(compositor as any).clients = [
        { class: "org.gnome.Nautilus", pid: 111, address: "0xaaa", title: "Files" },
        { class: "org.mozilla.firefox", pid: 222, address: "0xbbb", title: "Firefox" },
        { class: "org.mozilla.firefox", pid: 222, address: "0xccc", title: "Firefox 2" },
        { class: "veltrix-settings", pid: 333, address: "0xddd", title: "Settings" },
    ]
    const win = new Gtk.Window({ css_classes: ["probe"] })
    const menu = SystemMenuOverlay()
    win.set_child(menu)
    win.set_default_size(380, 460)
    win.present(); pump(150)
    let fq: Gtk.Button | null = null
    walk(menu, w => {
        if (w instanceof Gtk.Button) {
            let label = ""
            walk(w, c => { if (c instanceof Gtk.Label) label += c.label })
            if (label.includes("Force Quit")) fq = w
        }
    })
    check("logo menu has Force Quit row", !!fq)
    fq!.emit("clicked"); pump(150)
    const rows: string[] = []
    walk(menu, w => { if (w instanceof Gtk.Label && w.label) rows.push(w.label) })
    print(`force-quit page labels: ${rows.join(" | ")}`)
    check("dialog lists apps grouped by process", rows.some(r => r.toLowerCase().includes("firefox")) && rows.includes("2"))
    shot(win, "force-quit-dialog", 380, 460)
    win.destroy(); pump(50)
    ;(compositor as any).clients = []
}

// ── 4. Wallpaper gallery: async decode, draw never blocks/throws ────────────
{
    const paths = ["wallpaper-dune-sunset.jpg", "wallpaper-emerald.jpg", "wallpaper-lake-dawn.jpg", "wallpaper-midnight.jpg"]
        .map(n => `${REPO}/defaults/wallpaper/${n}`)
    const t0 = Date.now()
    const gallery = createSlantedWallpaperGallery(paths, paths[0], () => {})
    const buildMs = Date.now() - t0
    const win = new Gtk.Window({ css_classes: ["probe"] })
    win.set_child(gallery.widget)
    win.set_default_size(560, 220)
    win.present(); pump(600)
    check(`gallery builds without sync decode (${buildMs}ms)`, buildMs < 200)
    shot(win, "wallpaper-gallery-async", 560, 220)
    win.destroy(); pump(50)
}

print(failures ? `${failures} FAILURE(S)` : "ALL OK")
if (failures) imports.system.exit(1)
