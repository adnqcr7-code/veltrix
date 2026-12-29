// Headless probe: workspace switching (Mission Control click, bar dots,
// relative Ctrl+arrow logic, close-desktop, add-desktop) against a MOCK
// compositor, plus system-app close proof (Settings / Files / Assistant /
// About: red light pick+click, Ctrl+W, menu Quit).
// Run: scripts/bundle.sh --js scripts/dev/workspaces-close-probe.ts build/probe/ws-probe.js
//      (on a host without UPower/Wp/NM typelibs, stub those gi:// imports in
//      the bundle with a deep Proxy first — the probe never uses them)
//      VELTRIX_REPO=$PWD xvfb-run -a -s "-screen 0 1920x1080x24" gjs -m build/probe/ws-probe.js
// Screenshots land in screenshots-macos/fix1/workspaces/.
// Mock limit: no real Hyprland/Hyalo here — dispatch itself (Super+1..5,
// slide animation) is compositor-side and needs the Dell; what is proved
// is that every shell surface asks for the RIGHT desktop and closes the
// RIGHT window, which is where both reported bugs lived.
import "../../ui/lib/veltrix-kit/platform/host"
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import compositor from "../../ui/shell/core/CompositorState"
import status, { ISLAND_OVERVIEW, ISLAND_AGENT } from "../../ui/shell/core/Status"
import { relativeWorkspace, parseRelativeWorkspace } from "../../ui/shell/core/workspace-nav"
import WorkspaceOverview from "../../ui/shell/surfaces/overview/WorkspaceOverview"
import { buildActivities, DOTS_ID } from "../../ui/shell/surfaces/island/IslandActivities"
import AgentIsland from "../../ui/shell/surfaces/island/AgentIsland"
import AboutWindow from "../../ui/shell/surfaces/about/AboutWindow"
import FinderWindow from "../../ui/shell/surfaces/finder/Finder"
import Settings from "../../ui/shell/surfaces/settings/Settings"
import { registerConfigEntries } from "../../ui/shell/config-entries"
import { buildAppNameMenu } from "../../ui/shell/surfaces/bar/AppMenus"

const REPO = GLib.getenv("VELTRIX_REPO") || GLib.get_current_dir()
const OUT = `${REPO}/screenshots-macos/fix1/workspaces`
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
const walk = (w: Gtk.Widget, fn: (w: Gtk.Widget) => void) => {
    fn(w)
    let c = w.get_first_child()
    while (c) { walk(c, fn); c = c.get_next_sibling() }
}
const labelOf = (w: Gtk.Widget): string => {
    let s = ""
    walk(w, c => { if (c instanceof Gtk.Label) s += c.label + " " })
    return s.trim()
}
const findButton = (root: Gtk.Widget, pred: (b: Gtk.Button) => boolean): Gtk.Button | null => {
    let found: Gtk.Button | null = null
    walk(root, w => { if (!found && w instanceof Gtk.Button && pred(w)) found = w })
    return found
}
const shot = (win: Gtk.Window, name: string) => {
    pump(150)
    const w = win.get_width(), h = win.get_height()
    const snap = Gtk.Snapshot.new()
    Gtk.WidgetPaintable.new(win).snapshot(snap, w, h)
    const node = snap.to_node()
    if (!node) { check(`screenshot ${name}`, false); return }
    win.get_native()!.get_renderer()!.render_texture(node, null).save_to_png(`${OUT}/${name}.png`)
    print(`shot ${OUT}/${name}.png (${w}x${h})`)
}

// CSS with token substitution (host GTK 4.14 has no var(); same trick as
// close-probe.ts).
const display = Gdk.Display.get_default()!
const PALETTE: Record<string, string> = {
    "--veltrix-text": "rgba(255,255,255,0.95)", "--veltrix-text-dim": "rgba(255,255,255,0.55)",
    "--veltrix-text-secondary": "rgba(255,255,255,0.8)", "--veltrix-text-disabled": "rgba(255,255,255,0.3)",
    "--veltrix-surface": "rgba(255,255,255,0.08)", "--veltrix-surface-hover": "rgba(255,255,255,0.12)",
    "--veltrix-surface-active": "rgba(255,255,255,0.16)", "--veltrix-surface-raised": "rgba(255,255,255,0.2)",
    "--veltrix-state-hover": "rgba(255,255,255,0.08)", "--veltrix-state-pressed": "rgba(255,255,255,0.2)",
    "--veltrix-border": "rgba(255,255,255,0.13)", "--veltrix-accent": "#027cfe",
    "--veltrix-accent-fg": "#ffffff", "--veltrix-danger-rgb": "255, 59, 48",
    "--mac-radius-menu-item": "6px", "--veltrix-bg": "rgba(30,30,36,0.92)",
    "--veltrix-popover-bg": "rgba(38,38,44,0.95)", "--veltrix-surface-back": "rgba(255,255,255,0.04)",
}
for (const path of [`${REPO}/ui/lib/veltrix-kit/kit.css`, `${REPO}/ui/shell/style.css`]) {
    const [ok, bytes] = GLib.file_get_contents(path)
    if (!ok) continue
    let css = new TextDecoder().decode(bytes)
    css = css.replace(/var\((--[a-z0-9-]+)(?:,[^)]*)?\)/g, (_m, n) => PALETTE[n] ?? "rgba(128,128,128,0.5)")
    css = css.replace(/--[a-z0-9-]+:\s*[^;]+;/g, "")
    const p = new Gtk.CssProvider()
    try { p.load_from_string(css) } catch { /* host GTK older than sheet */ }
    Gtk.StyleContext.add_provider_for_display(display, p, Gtk.STYLE_PROVIDER_PRIORITY_USER + 10)
}
const bg = new Gtk.CssProvider()
bg.load_from_string(`window.probe { background: #101827; color: #eee; }
.veltrix-window-glass, .finder-window-card, .about-window-card, .veltrix-settings-window .veltrix-window-glass {
  background: rgba(32,32,38,0.97); border-radius: 12px; }`)
Gtk.StyleContext.add_provider_for_display(display, bg, Gtk.STYLE_PROVIDER_PRIORITY_USER + 40)

// ── Mock compositor: fixed five desktops, windows pinned per desktop ────
const comp: any = compositor
const mkClient = (address: string, cls: string, ws: number) => ({
    address, class: cls, initialClass: cls, title: cls, workspace: { id: ws, name: String(ws) },
    x: 100, y: 80, width: 900, height: 600, floating: true, fullscreen: 0,
    hidden: false, minimized: false, pid: 1000 + ws,
})
comp.clients = [mkClient("0xa1", "firefox", 1), mkClient("0xb2", "code", 2), mkClient("0xc3", "kitty", 3)]
comp.workspaces = [1, 2, 3, 4, 5].map(id => ({
    id, name: String(id), monitor: "Virtual-1", windows: comp.clients.filter((c: any) => c.workspace.id === id).length,
    hasfullscreen: false, lastwindow: "", lastwindowtitle: "",
}))
comp.focusedWorkspaceId = 1
comp.occupiedWorkspaces = new Set([1, 2, 3])
const switched: number[] = []
const moved: [string, number][] = []
const closedWins: string[] = []
const applySwitch = (id: number) => { switched.push(id); comp.focusedWorkspaceId = id; return Promise.resolve() }
comp.focusWorkspace = applySwitch
comp.focusWorkspaceFromShell = applySwitch
comp.sendToWorkspace = (addr: string, ws: number) => {
    moved.push([addr, ws])
    const c = comp.clients.find((x: any) => x.address === addr)
    if (c) c.workspace = { id: ws, name: String(ws) }
    return Promise.resolve()
}
comp.closeWindow = (addr: string) => { closedWins.push(addr); return Promise.resolve() }
comp.focusWindow = () => Promise.resolve()
comp.readGeometry = () => Promise.resolve(new Map())
comp.readWorkspaces = () => Promise.resolve(comp.workspaces)

// ── 1. Relative navigation logic (Ctrl+Left/Right target) ───────────────
check("relative 1+1=2 (empty desktop reachable)", relativeWorkspace(1, 1) === 2)
check("relative 2+1=3", relativeWorkspace(2, 1) === 3)
check("relative 3-1=2", relativeWorkspace(3, -1) === 2)
check("relative clamps at 5", relativeWorkspace(5, 1) === 5)
check("relative clamps at 1", relativeWorkspace(1, -1) === 1)
check("parse +1/-1, rejects e+1/3", parseRelativeWorkspace("+1") === 1
    && parseRelativeWorkspace("-1") === -1 && parseRelativeWorkspace("e+1") === null
    && parseRelativeWorkspace("3") === null)

// ── 2. Mission Control: click thumbnail switches 1→2→3→1 ───────────────
const monitor = display.get_monitors().get_item(0) as Gdk.Monitor
const mc = WorkspaceOverview(monitor)
const mcWin = new Gtk.Window({ css_classes: ["probe", "veltrix-bar-window"] })
mcWin.set_child(mc)
mcWin.set_default_size(1600, 950)
mcWin.present(); pump(300)
const openMc = () => { status.island_mode = ISLAND_OVERVIEW; (mc as any).onOpen?.(); pump(120) }
const spaceBtn = (n: number) => findButton(mc, b =>
    b.has_css_class("mc-space-btn") && labelOf(b).includes(`Desktop ${n}`))
openMc()
shot(mcWin, "mission-control-spaces")
for (const target of [2, 3, 1]) {
    openMc()
    const btn = spaceBtn(target)
    check(`MC Desktop ${target} thumbnail exists`, !!btn)
    btn!.emit("clicked"); pump(80)
    check(`MC click Desktop ${target} switches (focused=${comp.focusedWorkspaceId})`,
        comp.focusedWorkspaceId === target && status.island_mode === "")
}
check("windows stayed per-desktop through switches",
    comp.clients[0].workspace.id === 1 && comp.clients[1].workspace.id === 2
    && comp.clients[2].workspace.id === 3)
// Keyboard preview + Enter still switches.
openMc()
;(mc as any).handleKey(Gdk.KEY_Right); pump(50)
check("MC Right previews without switching", comp.focusedWorkspaceId === 1)
;(mc as any).handleKey(Gdk.KEY_Return); pump(50)
check("MC Enter switches to previewed Desktop 2", comp.focusedWorkspaceId === 2)
// Close Desktop 3: its window moves to Desktop 1, nothing closes.
openMc()
const close3 = findButton(mc, b => b.has_css_class("mc-space-close") && b.visible
    && labelOf(b) === "" && b.get_allocation().x > 0)
const closeBtns: Gtk.Button[] = []
walk(mc, w => { if (w instanceof Gtk.Button && w.has_css_class("mc-space-close")) closeBtns.push(w) })
check("MC close-desktop × present for desktops 2..5", closeBtns.length === 4)
closeBtns[1].emit("clicked"); pump(80)   // Desktop 3's × (2,3,4,5 order)
check("close Desktop 3 moved kitty to Desktop 1",
    comp.clients[2].workspace.id === 1 && closedWins.length === 0)
void close3
// Add tile: first empty desktop (now 3) opens and switches.
openMc()
const addBtn = findButton(mc, b => b.has_css_class("mc-space-btn") && labelOf(b).includes("Desktop 3")
    && !spaceBtn(3)!.get_parent()!.get_parent()!.get_first_child()!.has_css_class("mc-space-wrap"))
const addCandidates: Gtk.Button[] = []
walk(mc, w => { if (w instanceof Gtk.Button && w.has_css_class("mc-space-btn")) addCandidates.push(w) })
const addTile = addCandidates[addCandidates.length - 1]
addTile.emit("clicked"); pump(80)
check(`MC + tile opens first empty desktop (focused=${comp.focusedWorkspaceId})`,
    comp.focusedWorkspaceId === 3)
void addBtn
mcWin.destroy(); pump(50)

// ── 3. Bar dots: each dot switches directly ─────────────────────────────
{
    comp.focusedWorkspaceId = 1
    const dots = buildActivities().find(a => a.id === DOTS_ID)!
    const win = new Gtk.Window({ css_classes: ["probe", "veltrix-bar-window"] })
    win.set_child(dots.compact)
    win.set_default_size(220, 48)
    win.present(); pump(150)
    const hits: Gtk.Widget[] = []
    walk(dots.compact, w => { if (w.has_css_class("workspace-dot-hit")) hits.push(w) })
    check("five dot hit wrappers", hits.length === 5)
    for (const [idx, target] of [[1, 2], [2, 3], [0, 1]] as const) {
        const hit = hits[idx]
        const a = hit.get_allocation()
        check(`dot ${target} hit box >=18px (got ${a.width}x${a.height})`, a.width >= 18 && a.height >= 18)
        let gesture: Gtk.GestureClick | null = null
        const ctrls = hit.observe_controllers()
        for (let i = 0; i < ctrls.get_n_items(); i++) {
            const c = ctrls.get_item(i)
            if (c instanceof Gtk.GestureClick) gesture = c
        }
        gesture!.emit("pressed", 1, a.width / 2, a.height / 2); pump(50)
        check(`dot click switches to Desktop ${target}`, comp.focusedWorkspaceId === target)
    }
    shot(win, "bar-workspace-dots")
    win.destroy(); pump(50)
}

// ── 4. System apps: red light pick+click, Ctrl+W, menu Quit ────────────
const pickReaches = (root: Gtk.Widget, btn: Gtk.Button): boolean => {
    const a = btn.get_allocation()
    // Allocation is parent-relative; translate centre into root coords.
    const [, px, py] = btn.translate_coordinates(root, a.width / 2, a.height / 2)
    let hit = root.pick(px, py, Gtk.PickFlags.DEFAULT)
    while (hit && hit !== btn) hit = hit.get_parent()
    return hit === btn
}
const closeLightOf = (root: Gtk.Widget): Gtk.Button | null =>
    findButton(root, b => b.has_css_class("veltrix-window-control--close") && b.get_mapped())
    ?? findButton(root, b => b.has_css_class("finder-traffic-btn") && b.has_css_class("close"))
    ?? findButton(root, b => b.has_css_class("agent-close-light"))
const ctrlW = (win: Gtk.Window) => {
    const ctrls = win.observe_controllers()
    let sent = false
    for (let i = 0; i < ctrls.get_n_items(); i++) {
        const c = ctrls.get_item(i)
        if (c instanceof Gtk.EventControllerKey) {
            c.emit("key-pressed", Gdk.KEY_w, 0, Gdk.ModifierType.CONTROL_MASK)
            sent = true
        }
    }
    pump(80)
    return sent
}

// About (real window, create+destroy)
{
    status.about_open = true
    const win = AboutWindow() as Gtk.Window
    win.present(); pump(250)
    const light = closeLightOf(win)
    check("About has visible red light", !!light)
    check("About red light pick reaches button", !!light && pickReaches(win, light))
    shot(win, "about-traffic-light")
    light!.emit("clicked"); pump(100)
    check("About red light closes window", !win.visible)
}
// Files / Finder (real window)
{
    const win = FinderWindow()!
    win.present(); pump(400)
    const light = closeLightOf(win)
    check("Files has visible red light", !!light)
    check("Files red light pick reaches button", !!light && pickReaches(win, light))
    shot(win, "files-traffic-light")
    ctrlW(win)
    check("Files Ctrl+W closes window", !win.visible)
    const win2 = FinderWindow()!
    win2.present(); pump(300)
    closeLightOf(win2)!.emit("clicked"); pump(100)
    check("Files red light closes window", !win2.visible)
}
// Settings (real window; closeMode hide + host exits on hide in its process)
{
    registerConfigEntries()
    const handle: any = Settings()
    const win: Gtk.Window = handle.window ?? handle
    win.present(); pump(600)
    const light = closeLightOf(win)
    check("Settings has visible red light", !!light)
    check("Settings red light pick reaches button", !!light && pickReaches(win, light))
    shot(win, "settings-traffic-light")
    light!.emit("clicked"); pump(150)
    check("Settings red light closes (hides → host quits) window", !win.visible)
    win.present(); pump(200)
    ctrlW(win)
    check("Settings Ctrl+W closes window", !win.visible)
}
// Assistant (island panel: red light + Ctrl+W collapse it)
{
    const panel = AgentIsland()
    const win = new Gtk.Window({ css_classes: ["probe", "veltrix-bar-window"] })
    win.set_child(panel)
    win.set_default_size(720, 520)
    win.present(); pump(300)
    status.island_mode = ISLAND_AGENT
    const light = closeLightOf(panel)
    check("Assistant has red close light", !!light)
    check("Assistant red light pick reaches button", !!light && pickReaches(win, light!))
    shot(win, "assistant-traffic-light")
    light!.emit("clicked"); pump(80)
    check("Assistant red light closes panel", status.island_mode === "")
    status.island_mode = ISLAND_AGENT
    const handled = (panel as any).handleKey(Gdk.KEY_w, Gdk.ModifierType.CONTROL_MASK)
    check("Assistant Ctrl+W closes panel", handled && status.island_mode === "")
    win.destroy(); pump(50)
}
// Menu Quit per system app (mock focused client; Quit closes its windows)
for (const [name, cls] of [["Settings", "veltrix-settings"], ["Files", "veltrix-finder"],
    ["About", "veltrix-about"]] as const) {
    const addr = `0xquit-${cls}`
    comp.clients = [mkClient(addr, cls, 1)]
    Object.defineProperty(comp, "focusedClient", { value: comp.clients[0], configurable: true })
    closedWins.length = 0
    const menu = buildAppNameMenu(() => {})
    const win = new Gtk.Window({ css_classes: ["probe", "veltrix-bar-window"] })
    win.set_child(menu)
    win.set_default_size(300, 220)
    win.present(); pump(150)
    const quit = findButton(menu, b => labelOf(b).toLowerCase().includes("quit"))
    check(`${name} app menu has Quit row`, !!quit)
    quit!.emit("clicked"); pump(80)
    check(`${name} menu Quit closes its window(s)`, closedWins.includes(addr))
    win.destroy(); pump(50)
}

print(`switches: ${switched.join("→")} moves: ${JSON.stringify(moved)}`)
print(failures ? `${failures} FAILURE(S)` : "ALL OK")
if (failures) imports.system.exit(1)
