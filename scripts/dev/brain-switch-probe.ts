// brain-switch-probe.ts — screenshot evidence for the Local/Cloud switch
// (common/BrainSwitch.ts) in both states. The COMPONENT and styles are the
// shipped ones; the brain is mock: cloud passes a fake actual-model (as the
// daemon's {t:"brain"} would report after a Kilo rotation), local expects a
// stub Ollama on localhost:11434 serving /v1/models.
//
//   scripts/bundle.sh --js scripts/dev/brain-switch-probe.ts /tmp/brain-switch-probe.js
//   Xvfb + gjs -m /tmp/brain-switch-probe.js <cloud|local> <out.png>
//   (env: GSettings keyfile + schema dir, VELTRIX_SHELL_ROOT=ui/shell)
import "./gtk-init"
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import { makeBrainSwitch } from "../../ui/shell/common/BrainSwitch"
import agentConfig from "../../ui/shell/core/AgentConfig"
import { SHELL_ROOT } from "../../ui/shell/core/Paths"

const mode = ARGV[0] || "cloud"
const outPng = ARGV[1] || "/tmp/brain-switch.png"

const display = Gdk.Display.get_default()!
for (const css of [`${SHELL_ROOT}/../lib/veltrix-kit/kit.css`, `${SHELL_ROOT}/style.css`]) {
    try {
        const provider = new Gtk.CssProvider()
        provider.load_from_path(css)
        Gtk.StyleContext.add_provider_for_display(display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
    } catch (e) { print(`css ${css}: ${e}`) }
}

const win = new Gtk.Window({ title: "Assistant", default_width: 520, default_height: 420 })
win.add_css_class("veltrix-bar-window")
const bgCss = new Gtk.CssProvider()
bgCss.load_from_string(`
.brain-probe-bg { background: #101014; padding: 24px; }
.brain-probe-caption { color: rgba(255,255,255,0.55); font-size: 11px; }
/* Runtime tokens as ThemeManager injects them in the real shell (dark). */
.brain-probe-bg { --veltrix-text: rgba(233,239,248,0.92);
    --veltrix-text-secondary: rgba(233,239,248,0.62);
    --mac-label-secondary: rgba(233,239,248,0.62);
    --mac-control-raised: rgba(255,255,255,0.20);
    --mac-fill-tertiary: rgba(255,255,255,0.07);
    --mac-separator: rgba(255,255,255,0.14); }
/* Headless has no ThemeManager token injection; pin the dark values the
   runtime would emit so the shot is legible (probe only, not shipped CSS). */
.veltrix-bar-window .brain-badge { color: rgba(233,239,248,0.95); }
.veltrix-bar-window .brain-privacy { color: rgba(233,239,248,0.62); }
.veltrix-bar-window .agent-title { color: rgba(233,239,248,0.95); }
.veltrix-bar-window .brain-seg { background: rgba(160,195,255,0.08); }
.veltrix-bar-window button.veltrix-seg-btn.suggested-action {
    background: rgba(170,205,255,0.22); color: rgba(240,246,255,0.98); }
.veltrix-bar-window button.veltrix-seg-btn { color: rgba(215,230,255,0.62); }
.veltrix-bar-window .agent-system-note { color: rgba(233,239,248,0.75);
    background: rgba(160,195,255,0.08); }
`)
Gtk.StyleContext.add_provider_for_display(display, bgCss, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION + 1)

const bg = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 14, hexpand: true, vexpand: true })
bg.add_css_class("brain-probe-bg")
const caption = new Gtk.Label({
    label: mode === "local"
        ? "MOCK — real switch component, stub Ollama on localhost"
        : "MOCK — real switch component, mock actual model after rotation",
    css_classes: ["brain-probe-caption"], halign: Gtk.Align.START,
})
const title = new Gtk.Label({ label: "Assistant", css_classes: ["agent-title"], halign: Gtk.Align.START })
bg.append(caption)
bg.append(title)
bg.append(makeBrainSwitch({
    actualModel: () => mode === "cloud" ? "upstage/solar-mini-4-5-free" : "",
}))
if (mode === "local") {
    // A switch note as it lands in the transcript mid-conversation.
    const note = new Gtk.Label({
        label: "Switched to Local · Ollama · llama3.2:3b",
        css_classes: ["agent-system-note"], halign: Gtk.Align.CENTER,
    })
    bg.append(note)
}
win.set_child(bg)
win.present()

// Drive the real store into the requested state (persisted to the probe's
// keyfile, exactly like a toggle tap).
if (mode === "local") {
    agentConfig.setBrainMode("local")
    agentConfig.setBrainModel("llama3.2:3b")
} else {
    agentConfig.setBrainMode("cloud")
}

const loop = GLib.MainLoop.new(null, false)
// Let the Ollama probe answer + one paint settle, then snapshot.
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
    try {
        const paintable = Gtk.WidgetPaintable.new(win)
        const snapshot = Gtk.Snapshot.new()
        paintable.snapshot(snapshot, win.get_width(), win.get_height())
        const node = snapshot.to_node()
        const renderer = win.get_native()?.get_renderer()
        if (node && renderer) {
            renderer.render_texture(node, null).save_to_png(outPng)
            print(`wrote ${outPng} badge-state=${agentConfig.brainProvider}/${agentConfig.brainModel}`)
        } else print("snapshot failed: no node/renderer")
    } catch (e) { print(`snapshot failed: ${e}`) }
    loop.quit()
    return GLib.SOURCE_REMOVE
})
loop.run()
