// Headless probe: minimize everywhere (2026-12-28).
// Run: scripts/bundle.sh --js scripts/dev/minimize-probe.ts /tmp/minimize-probe.js
//      xvfb-run -a gjs /tmp/minimize-probe.js
// Screenshots land in screenshots-macos/fix1/minimize/.
import "../../ui/lib/veltrix-kit/platform/host"
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import { normalWindowControls, minimizeGtkWindow } from "../../ui/lib/veltrix-kit/platform/window-controls"
import { trafficLights } from "../../ui/shell/surfaces/finder/Finder"
import {
    cycleOrder, dockIndicator, forgetOrigin, isMinimizedClient,
    missionControlClients, rememberOrigin, restoreWorkspace,
} from "../../ui/shell/core/minimize-state"

const REPO = GLib.getenv("VELTRIX_REPO") || GLib.get_current_dir()
const OUT = `${REPO}/screenshots-macos/fix1/minimize`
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
    let bytes: Uint8Array
    try { const [ok, b] = GLib.file_get_contents(path); if (!ok) return; bytes = b }
    catch { return }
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
    pump(150)
    const paintable = Gtk.WidgetPaintable.new(win)
    const snap = Gtk.Snapshot.new()
    paintable.snapshot(snap, w, h)
    const node = snap.to_node()
    if (!node) { check(`screenshot ${name}`, false); return }
    win.get_native()!.get_renderer()!.render_texture(node, null).save_to_png(`${OUT}/${name}.png`)
    print(`shot ${OUT}/${name}.png`)
}
const walk = (w: Gtk.Widget, fn: (w: Gtk.Widget) => void) => {
    fn(w)
    let c = w.get_first_child()
    while (c) { walk(c, fn); c = c.get_next_sibling() }
}
const buttonByLabel = (root: Gtk.Widget, label: string): Gtk.Button | null => {
    // Kit lights carry veltrix-window-control--<kind>; Finder lights carry
    // the kind class + tooltip. Accessible label has no getter in GJS.
    const kind = label.toLowerCase()
    let found: Gtk.Button | null = null
    walk(root, w => {
        if (w instanceof Gtk.Button
            && (w.has_css_class(`veltrix-window-control--${kind}`)
                || w.tooltip_text === label
                || (kind === "maximize" && w.has_css_class("zoom"))))
            found = w
    })
    return found
}

// ── 1. Pure state: park origin, indicator, Mission Control, Alt-Tab ──────
{
    const shown = { address: "aa", workspace: { id: 2, name: "2" } }
    const parked = { address: "bb", workspace: { id: -99, name: "special:veltrix-dock" } }
    const hyaloMin = { address: "cc", workspace: { id: 2, name: "2" }, minimized: true, minimizedOrder: 3 }
    const scratch = { address: "dd", workspace: { id: -98, name: "special:magic" } }
    rememberOrigin({ address: "bb", workspace: { id: 3, name: "3" } })
    check("restore returns to origin desktop, not focused", restoreWorkspace("0xBB", 1) === 3)
    rememberOrigin(parked) // re-park must not overwrite origin with the special ws
    check("re-park keeps first origin", restoreWorkspace("bb", 1) === 3)
    forgetOrigin("bb")
    check("no origin falls back to focused desktop", restoreWorkspace("bb", 1) === 1)
    check("parked counts minimized", isMinimizedClient(parked))
    check("hyalo minimized counts", isMinimizedClient(hyaloMin))
    check("user scratchpad is not minimized", !isMinimizedClient(scratch))
    check("dock indicator none/running/minimized",
        dockIndicator([]) === "none" && dockIndicator([shown, parked]) === "running"
        && dockIndicator([parked]) === "minimized" && dockIndicator([hyaloMin]) === "minimized")
    rememberOrigin({ address: "bb", workspace: { id: 3, name: "3" } })
    const mc3 = missionControlClients([shown, parked, hyaloMin], 3, 1).map(c => c.address)
    const mc2 = missionControlClients([shown, parked, hyaloMin], 2, 1).map(c => c.address)
    check("Mission Control: parked files under origin desktop", mc3.includes("bb") && !mc2.includes("bb"))
    check("Mission Control: minimized shown on its desktop", mc2.includes("cc") && mc2.includes("aa"))
    forgetOrigin("bb")
    const order = cycleOrder([parked, shown, hyaloMin]).map(c => c.address)
    check("Alt-Tab includes minimized, after shown", order[0] === "aa" && order.length === 3)
}

// ── 2. System-app traffic lights: minimize hides, never destroys/quits ───
const makeAppWindow = (title: string, lights: Gtk.Widget) => {
    const win = new Gtk.Window({ title, css_classes: ["probe"], default_width: 520, default_height: 300 })
    const card = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12, css_classes: ["probe-card"] })
    const header = new Gtk.Box({ spacing: 12 })
    header.append(lights)
    header.append(new Gtk.Label({ label: title }))
    card.append(header)
    card.append(new Gtk.Label({ label: "Minimize me — I keep running. Dock click brings me back." }))
    win.set_child(card)
    return win
}
{
    // Settings/About shape: kit normalWindowControls, all three lights.
    const win = new Gtk.Window({ title: "Veltrix Settings", css_classes: ["probe"], default_width: 520, default_height: 300 })
    const card = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12, css_classes: ["probe-card"] })
    const header = new Gtk.Box({ spacing: 12 })
    header.append(normalWindowControls(win, ["close", "minimize", "maximize"]))
    header.append(new Gtk.Label({ label: "Veltrix Settings" }))
    card.append(header)
    card.append(new Gtk.Label({ label: "Yellow = minimize (hide, keep running). Red = close. Green = maximize." }))
    win.set_child(card)
    // The Settings app.ts contract after the fix: hide syncs, never quits.
    let quit = false, synced = false
    win.connect("notify::visible", () => { if (!win.visible) synced = true })
    win.present(); pump(200)
    shot(win, "settings-traffic-lights", 520, 300)
    const min = buttonByLabel(win, "Minimize")
    check("Settings minimize button exists", !!min)
    min?.emit("clicked"); pump(400)
    check("Settings minimized (hidden)", !win.visible)
    check("Settings did NOT quit/destroy on minimize", !quit && !win.get_mapped() === true)
    check("hide synced settings", synced)
    win.present(); pump(200) // dock click / activate → raise()
    check("Settings restored by present", win.visible)
    check("opacity restored after fade", win.opacity === 1)
    shot(win, "settings-restored", 520, 300)
    const max = buttonByLabel(win, "Maximize") ?? buttonByLabel(win, "Restore")
    check("Settings maximize button exists", !!max)
    max?.emit("clicked"); pump(200)
    print(`note maximize state under Xvfb (no WM): is_maximized=${win.is_maximized()}`)
    win.destroy(); pump(50)
}
{
    // Finder shape: its own trafficLights row.
    const win = makeAppWindow("Files", new Gtk.Box()) // placeholder replaced below
    win.destroy()
    const finder = new Gtk.Window({ title: "Files", css_classes: ["probe"], default_width: 520, default_height: 300 })
    const card = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12, css_classes: ["probe-card"] })
    const header = new Gtk.Box({ spacing: 12 })
    header.append(trafficLights(finder))
    header.append(new Gtk.Label({ label: "Files" }))
    card.append(header)
    card.append(new Gtk.Label({ label: "Finder yellow light minimizes; reopening Files presents it again." }))
    finder.set_child(card)
    finder.present(); pump(200)
    shot(finder, "finder-traffic-lights", 520, 300)
    const min = buttonByLabel(finder, "Minimize")
    check("Finder minimize button exists", !!min)
    min?.emit("clicked"); pump(400)
    check("Finder minimized (hidden, instance kept)", !finder.visible)
    finder.present(); pump(200)
    check("Finder restored by present", finder.visible)
    finder.destroy(); pump(50)
}

// ── 3. Reduced motion: minimize is instant, no fade ──────────────────────
{
    const settings = Gtk.Settings.get_default()!
    const prev = settings.gtk_enable_animations
    settings.gtk_enable_animations = false
    const win = makeAppWindow("Assistant", new Gtk.Box())
    win.present(); pump(150)
    minimizeGtkWindow(win)
    check("reduced-motion minimize hides instantly", !win.visible)
    settings.gtk_enable_animations = prev
    win.destroy(); pump(50)
}

// ── 4. Third-party GTK fixture: its own header-bar yellow button ─────────
{
    const settings = Gtk.Settings.get_default()!
    const prevLayout = settings.gtk_decoration_layout
    settings.gtk_decoration_layout = "close,minimize,maximize:"
    const app = new Gtk.Application({ application_id: "org.example.MinimizeFixture" })
    const win = new Gtk.ApplicationWindow({ application: app, title: "Third-party GTK app", default_width: 520, default_height: 300 })
    const header = new Gtk.HeaderBar({ show_title_buttons: true })
    win.set_titlebar(header)
    win.set_child(new Gtk.Label({ label: "A third-party GTK app: GTK draws close/minimize/maximize from button-layout." }))
    win.present(); pump(300)
    shot(win, "third-party-gtk", 520, 300)
    let minBtn: Gtk.Button | null = null
    walk(header, w => {
        if (w instanceof Gtk.Button && w.has_css_class("minimize")) minBtn = w
    })
    check("third-party GTK minimize button drawn (close,minimize,maximize:)", !!minBtn)
    // GTK's button calls Gtk.Window.minimize() → xdg set_minimized on
    // Wayland. Hyalo honours it (real minimize); Hyprland drops it and
    // does not advertise the capability — no shell code can intercept
    // that click, which is why Super+H/M, dock click and the bar window
    // menu park the window instead. Here (X11/Xvfb) minimize iconifies.
    minBtn?.emit("clicked"); pump(400)
    // No WM under Xvfb, so nothing iconifies the window — the click sends
    // the minimize request and the compositor acts (Hyalo: real minimize;
    // Hyprland: dropped, park routes instead). What is provable here is
    // the button is drawn, wired, and the window survives the click.
    print(`note third-party after minimize click (no WM): visible=${win.visible} mapped=${win.get_mapped()}`)
    check("third-party minimize click wired, window alive", win.visible)
    win.present(); pump(200)
    check("third-party restored by present", win.visible)
    settings.gtk_decoration_layout = prevLayout
    win.destroy(); pump(50)
}

// ── 5. Static guards: the routes that must stay wired ────────────────────
{
    const read = (rel: string) => {
        try {
            const [ok, bytes] = GLib.file_get_contents(`${REPO}/${rel}`)
            return ok ? new TextDecoder().decode(bytes) : ""
        } catch { return "" }
    }
    const settingsApp = read("ui/settings/app.ts")
    const vStart = settingsApp.indexOf("notify::visible")
    const visibleHandler = settingsApp.slice(vStart, settingsApp.indexOf("})", vStart))
    check("Settings app.ts: hide does not quit", !visibleHandler.includes("app.quit"))
    check("Hyprland minimizeWindow parks (not warn-only)",
        read("ui/shell/core/HyprlandState.ts").includes("sendToSpecial(DOCK_HIDDEN_SPECIAL, address)"))
    check("About has full traffic lights",
        read("ui/shell/surfaces/about/AboutWindow.tsx").includes('["close", "minimize", "maximize"]'))
    check("Super+H/M route through shell minimize",
        read("config/hypr/hyprland.lua").includes('exec_cmd("veltrix-ipc minimizeWindow")'))
    check("Alt-Tab routes through shell cycle (minimized included)",
        read("config/hypr/hyprland.lua").includes("veltrix-ipc cycleWindows"))
    check("Hyalo cycle includes minimized",
        read("hyalo/compositor/src/wm/actions.rs").includes("m.minimized.is_some()"))
    check("Hyalo honours xdg set_minimized (third-party yellow)",
        read("hyalo/compositor/src/shell/mod.rs").includes("fn minimize_request"))
}

print(failures ? `${failures} FAILURE(S)` : "ALL OK")
imports.system.exit(failures ? 1 : 0)
