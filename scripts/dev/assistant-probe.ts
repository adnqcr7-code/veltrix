// assistant-probe.ts — screenshot evidence for the Assistant panel answering
// a REAL question through the REAL path: AgentIsland → AgentService →
// bin/veltrix-agent → Kilo Gateway free models (keyless). Only veltrix-ipc
// is stubbed (no shell/compositor in the probe); the model, the stream and
// the rendering are the shipped code.
//
//   scripts/bundle.sh --js scripts/dev/assistant-probe.ts /tmp/assistant-probe.js
//   (env: GSettings keyfile with brain-provider=kilo, stub veltrix-ipc on
//    PATH, VELTRIX_SHELL_ROOT=ui/shell — see agent-provider-test.py)
//   Xvfb + gjs -m /tmp/assistant-probe.js <out.png> "<question>"
import "./gtk-init"
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import AgentIsland from "../../ui/shell/surfaces/island/AgentIsland"
import agentService from "../../ui/shell/core/AgentService"
import { SHELL_ROOT } from "../../ui/shell/core/Paths"

const outPng = ARGV[0] || "/tmp/assistant.png"
const question = ARGV[1] || "In one short sentence, what is Veltrix?"

// Shipped styles, as the shell loads them.
const display = Gdk.Display.get_default()!
for (const css of [`${SHELL_ROOT}/../lib/veltrix-kit/kit.css`, GLib.getenv("VELTRIX_PROBE_CSS") || `${SHELL_ROOT}/style.css`]) {
    try {
        const provider = new Gtk.CssProvider()
        provider.load_from_path(css)
        Gtk.StyleContext.add_provider_for_display(display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
    } catch (e) { print(`css ${css}: ${e}`) }
}

const win = new Gtk.Window({ title: "Assistant", default_width: 560, default_height: 640 })
// The island lives inside the bar window in the real shell, and the agent
// styles are scoped to it (#veltrix-bar / .veltrix-bar-window in _bar.scss).
win.add_css_class("veltrix-bar-window")
const bg = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, hexpand: true, vexpand: true })
bg.add_css_class("assistant-probe-bg")
const bgCss = new Gtk.CssProvider()
// Runtime theme vars, as generateTokensCss injects them in the real shell
// (dark mode values); without them the probe renders startup fallbacks.
bgCss.load_from_string(`
.assistant-probe-bg { background: #101014; padding: 24px; }
* { --veltrix-text: rgba(255,255,255,0.92); --veltrix-text-secondary: rgba(255,255,255,0.62);
    --veltrix-text-dim: rgba(255,255,255,0.5); --veltrix-bg: rgba(30,30,32,0.85);
    --veltrix-surface: rgba(255,255,255,0.10); }
`)
Gtk.StyleContext.add_provider_for_display(display, bgCss, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION + 1)
bg.append(AgentIsland())
win.set_child(bg)
win.present()

let sent = false
let shot = false
const deadline = Date.now() + 90000
const tick = () => {
    if (!sent) { sent = true; agentService.send(question); print(`sent: ${question}`) }
    const last = agentService.transcript[agentService.transcript.length - 1]
    const answered = last?.role === "assistant" && (last.text.trim() || last.error) && !agentService.busy
    if ((answered || Date.now() > deadline) && !shot) {
        shot = true
        print(`answer: ${JSON.stringify(last?.text ?? "")} error: ${JSON.stringify(last?.error ?? null)}`)
        // One frame for the final paint, then snapshot the window itself.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
            try {
                const paintable = Gtk.WidgetPaintable.new(win)
                const snapshot = Gtk.Snapshot.new()
                paintable.snapshot(snapshot, win.get_width(), win.get_height())
                const node = snapshot.to_node()
                const renderer = win.get_native()?.get_renderer()
                if (node && renderer) {
                    const texture = renderer.render_texture(node, null)
                    texture.save_to_png(outPng)
                    print(`wrote ${outPng}`)
                } else print("snapshot failed: no node/renderer")
            } catch (e) { print(`snapshot failed: ${e}`) }
            const app = Gtk.Application.get_default()
            if (app) app.quit()
            else GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { imports.system.exit(0); return GLib.SOURCE_REMOVE })
            return GLib.SOURCE_REMOVE
        })
        return GLib.SOURCE_REMOVE
    }
    return GLib.SOURCE_CONTINUE
}
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, tick)

const loop = GLib.MainLoop.new(null, false)
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100000, () => { loop.quit(); return GLib.SOURCE_REMOVE })
// Quit the loop when the png lands (poll from a second timer).
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
    if (shot && GLib.file_test(outPng, GLib.FileTest.EXISTS)) { loop.quit(); return GLib.SOURCE_REMOVE }
    return GLib.SOURCE_CONTINUE
})
loop.run()
