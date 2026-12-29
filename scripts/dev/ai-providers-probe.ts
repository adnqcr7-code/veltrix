// ai-providers-probe.ts — screenshot evidence for any-provider AI settings
// and the Assistant STOP button, through the shipped widgets.
//
//   scripts/bundle.sh --js scripts/dev/ai-providers-probe.ts /tmp/ai-probe.js
//   Xvfb + gjs -m /tmp/ai-probe.js settings <out.png>
//   Xvfb + gjs -m /tmp/ai-probe.js stop <out.png>   (needs a slow stub brain:
//     GSettings keyfile brain-provider=kilo, brain-endpoint=loopback stub,
//     stub veltrix-ipc + veltrix-agent on PATH — see agent-any-provider-test)
import "./gtk-init"
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import AgentIsland from "../../ui/shell/surfaces/island/AgentIsland"
import agentService from "../../ui/shell/core/AgentService"
import { build as buildAiRows } from "../../ui/shell/surfaces/settings/custom/ai"
import { createStackedRow } from "../../ui/shell/surfaces/settings/SettingsHelpers"
import { VeltrixDropDown } from "../../ui/lib/veltrix-kit"
import agentConfig from "../../ui/shell/core/AgentConfig"
import { AGENT_PROVIDERS } from "../../ui/shell/core/AgentProviders"
import { SHELL_ROOT } from "../../ui/shell/core/Paths"

const mode = ARGV[0] || "settings"
const outPng = ARGV[1] || "/tmp/ai-probe.png"

const display = Gdk.Display.get_default()!
for (const css of [`${SHELL_ROOT}/../lib/veltrix-kit/kit.css`, GLib.getenv("VELTRIX_PROBE_CSS") || `${SHELL_ROOT}/style.css`]) {
    try {
        const provider = new Gtk.CssProvider()
        provider.load_from_path(css)
        Gtk.StyleContext.add_provider_for_display(display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
    } catch (e) { print(`css ${css}: ${e}`) }
}
const bgCss = new Gtk.CssProvider()
bgCss.load_from_string(`
.probe-bg { background: #101014; padding: 24px; }
* { --veltrix-text: rgba(255,255,255,0.92); --veltrix-text-secondary: rgba(255,255,255,0.62);
    --veltrix-text-dim: rgba(255,255,255,0.5); --veltrix-bg: rgba(30,30,32,0.85);
    --veltrix-surface: rgba(255,255,255,0.10); }
`)
Gtk.StyleContext.add_provider_for_display(display, bgCss, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION + 1)

function shot(win: Gtk.Window) {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
        try {
            const paintable = Gtk.WidgetPaintable.new(win)
            const snapshot = Gtk.Snapshot.new()
            paintable.snapshot(snapshot, win.get_width(), win.get_height())
            const node = snapshot.to_node()
            const renderer = win.get_native()?.get_renderer()
            if (node && renderer) {
                renderer.render_texture(node, null).save_to_png(outPng)
                print(`wrote ${outPng}`)
            } else print("snapshot failed: no node/renderer")
        } catch (e) { print(`snapshot failed: ${e}`) }
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { imports.system.exit(0); return GLib.SOURCE_REMOVE })
        return GLib.SOURCE_REMOVE
    })
}

const win = new Gtk.Window({
    title: mode === "settings" ? "Settings — AI" : "Assistant",
    default_width: mode === "settings" ? 760 : 560,
    default_height: mode === "settings" ? 1100 : 640,
})
const bg = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, hexpand: true, vexpand: true })
bg.add_css_class("probe-bg")

if (mode === "settings") {
    win.add_css_class("veltrix-settings-window")
    // The shipped AI rows (custom/ai.ts) under a provider picker wired the
    // same way the manifest enum row wires it. The full Settings page
    // pulls NetworkManager typelibs this host lacks; these are the rows
    // under test, unmodified.
    const page = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12 })
    const title = new Gtk.Label({ label: "AI — Assistant", halign: Gtk.Align.START, xalign: 0 })
    title.add_css_class("veltrix-row-title")
    page.append(title)
    const ids = ["", ...AGENT_PROVIDERS.map(p => p.id)]
    const labels = ["Off", ...AGENT_PROVIDERS.map(p =>
        p.id === "kilo" ? "Kilo (free)" : p.id === "ollama" ? "Ollama (local)"
        : p.id === "custom" ? "Custom (OpenAI-compatible)" : p.name)]
    const drop = VeltrixDropDown({
        model: new Gtk.StringList({ strings: labels }), valign: Gtk.Align.CENTER,
    })
    drop.selected = Math.max(0, ids.indexOf(agentConfig.brainProvider))
    drop.connect("notify::selected", () => agentConfig.setBrainProvider(ids[drop.selected]))
    const list = new Gtk.ListBox({ css_classes: ["veltrix-list"] })
    list.append(createStackedRow("Provider", "Your main AI", drop))
    const rows = buildAiRows({ page, pageId: "ai" })
    list.append(rows.brainModel({ title: "Model", subtitle: "Find models lists what your key can use" } as any))
    list.append(rows.brainEndpoint({ title: "Connection", subtitle: "Endpoint, API key (login keyring only), effort and a connection test" } as any))
    page.append(list)
    const scrolled = new Gtk.ScrolledWindow({ hexpand: true, vexpand: true })
    scrolled.set_child(page)
    bg.append(scrolled)
    win.set_child(bg)
    win.present()
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => { shot(win); return GLib.SOURCE_REMOVE })
} else {
    win.add_css_class("veltrix-bar-window")
    bg.append(AgentIsland())
    win.set_child(bg)
    win.present()
    let sent = false
    const deadline = Date.now() + 30000
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
        if (!sent) { sent = true; agentService.send("Write a long story about a lighthouse."); print("sent") }
        const last = agentService.transcript[agentService.transcript.length - 1]
        const streaming = agentService.busy && !!last?.text
        if (streaming || Date.now() > deadline) {
            print(`busy=${agentService.busy} partial=${JSON.stringify(last?.text ?? "")}`)
            shot(win)
            return GLib.SOURCE_REMOVE
        }
        return GLib.SOURCE_CONTINUE
    })
}

const loop = GLib.MainLoop.new(null, false)
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60000, () => { loop.quit(); return GLib.SOURCE_REMOVE })
loop.run()
