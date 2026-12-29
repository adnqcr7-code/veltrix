import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import agentConfig from "../core/AgentConfig"
import {
    providerById, brainBadge, modePrivacyLine,
    OLLAMA_INSTALL_CMD, OLLAMA_PULL_CMD, OLLAMA_SPEED_NOTE,
} from "../core/AgentProviders"
import { fetchModels } from "../core/AgentCatalog"
import { VeltrixButton, VeltrixDropDown } from "../../lib/veltrix-kit"
import { bindWhileRealized } from "../../lib/veltrix-kit/lifetime"

// The Local/Cloud switch — ONE component, two homes: the Assistant header
// and Settings → AI. Both read/write the same agentConfig store, so they
// can never disagree, and the choice persists (GSettings) across restarts.
//
//   [ Local | Cloud ]        ← prominent segmented toggle, one tap
//   Cloud · Kilo · <model>   ← always-visible badge (actual model when the
//                              daemon has reported one — see AgentService)
//   Cloud — prompts go to…   ← privacy line for the current mode
//   (Local only) installed Ollama models to pick from, or plain install /
//   pull help with copy-paste commands when Ollama is absent or empty —
//   never a dead-end error. Plus the honest speed note.
//
// The cloud provider/model picker + keyring rows stay where they already
// live (Settings → AI, custom/ai.ts); this component only answers
// "local or cloud, and which brain exactly?" Switching mid-conversation
// keeps the full context: the daemon re-reads the provider per turn over
// provider-neutral history, and AgentService drops a "Switched to …" note
// into the transcript.

export interface BrainSwitchOpts {
    /** Model that actually served the last leg (Assistant passes
     *  agentService.actualModel; Settings has no live turn, passes none). */
    actualModel?: () => string
    /** Extra live source to refresh on (Assistant: agentService.subscribe). */
    subscribeExtra?: (fn: () => void) => () => void
}

export function makeBrainSwitch(opts: BrainSwitchOpts = {}): Gtk.Widget {
    const localBtn = new Gtk.Button({ label: "Local", css_classes: ["veltrix-seg-btn", "brain-seg-btn"], hexpand: true })
    const cloudBtn = new Gtk.Button({ label: "Cloud", css_classes: ["veltrix-seg-btn", "brain-seg-btn"], hexpand: true })
    localBtn.tooltip_text = "Run on this machine (Ollama). Private, offline, slower."
    cloudBtn.tooltip_text = "Run on a provider's servers. Faster; prompts leave this machine."
    localBtn.connect("clicked", () => agentConfig.setBrainMode("local"))
    cloudBtn.connect("clicked", () => agentConfig.setBrainMode("cloud"))
    const seg = new Gtk.Box({ css_classes: ["brain-seg"], spacing: 0, homogeneous: true })
    seg.append(localBtn)
    seg.append(cloudBtn)

    const badge = new Gtk.Label({
        css_classes: ["brain-badge"], halign: Gtk.Align.START, xalign: 0,
        ellipsize: 3, max_width_chars: 52,
    })
    const privacy = new Gtk.Label({
        css_classes: ["brain-privacy"], halign: Gtk.Align.START, xalign: 0, wrap: true,
    })

    // ── Local panel: installed models, or install/pull help ──────────────
    const localBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8, visible: false })
    const localStatus = new Gtk.Label({
        css_classes: ["brain-privacy"], halign: Gtk.Align.START, xalign: 0, wrap: true,
    })
    const modelList = new Gtk.StringList({ strings: [] })
    const modelDrop = VeltrixDropDown({ model: modelList, visible: false, hexpand: true })
    let suppressDrop = false
    modelDrop.connect("notify::selected", () => {
        if (suppressDrop) return
        const item = modelList.get_string(modelDrop.selected)
        if (item) agentConfig.setBrainModel(item)
    })
    const helpLabel = new Gtk.Label({
        css_classes: ["brain-help"], halign: Gtk.Align.START, xalign: 0,
        wrap: true, selectable: true, visible: false,
    })
    const copyBtn = VeltrixButton({ label: "Copy commands", pill: true })
    copyBtn.visible = false
    copyBtn.connect("clicked", () => {
        const cmd = `${OLLAMA_INSTALL_CMD}\n${OLLAMA_PULL_CMD}`
        try {
            const clipboard: any = Gdk.Display.get_default()?.get_clipboard()
            clipboard?.set_text(cmd)
            copyBtn.label = "Copied — paste in a terminal"
        } catch { copyBtn.label = "Copy failed — select the text above" }
    })
    const recheckBtn = VeltrixButton({ label: "Check again", pill: true })
    recheckBtn.visible = false
    recheckBtn.connect("clicked", () => probeOllama(true))
    const helpBtns = new Gtk.Box({ spacing: 8 })
    helpBtns.append(copyBtn)
    helpBtns.append(recheckBtn)
    const speedLabel = new Gtk.Label({
        label: OLLAMA_SPEED_NOTE, css_classes: ["brain-privacy"],
        halign: Gtk.Align.START, xalign: 0, wrap: true,
    })
    localBox.append(localStatus)
    localBox.append(modelDrop)
    localBox.append(helpLabel)
    localBox.append(helpBtns)
    localBox.append(speedLabel)

    // Query localhost Ollama (/v1/models via AgentCatalog — same pinned
    // loopback request Settings' Find models makes). Cached per probe;
    // re-probed on switch to Local and on Check again, never on a timer.
    let probing = false
    let probedFor = ""
    function probeOllama(force = false) {
        const p = providerById("ollama")!
        const key = `${agentConfig.brainProvider}/${agentConfig.brainModel}`
        if (probing || (!force && probedFor === key)) return
        probing = true
        probedFor = key
        localStatus.label = "Asking Ollama on this machine which models are installed…"
        fetchModels(p, p.endpoint, null, (r) => {
            probing = false
            if (agentConfig.brainMode !== "local") return
            if (r.models.length) {
                suppressDrop = true
                while (modelList.get_n_items() > 0) modelList.remove(0)
                r.models.forEach(m => modelList.append(m))
                const cur = agentConfig.brainModel
                modelDrop.selected = Math.max(0, r.models.indexOf(cur))
                suppressDrop = false
                modelDrop.visible = true
                helpLabel.visible = false
                copyBtn.visible = false
                recheckBtn.visible = false
                localStatus.label = cur && r.models.includes(cur)
                    ? `Installed on this machine — using ${cur}. Pick another to switch model.`
                    : `Installed on this machine — using ${r.models[0]} (first installed). Pick one to pin it.`
            } else {
                modelDrop.visible = false
                const absent = r.httpCode === 0
                localStatus.label = absent
                    ? "Ollama isn't running on this machine yet — that's the only thing Local needs. Two commands fix it:"
                    : "Ollama is running but has no chat model installed yet. One command fixes it:"
                helpLabel.label = absent
                    ? `${OLLAMA_INSTALL_CMD}\n${OLLAMA_PULL_CMD}`
                    : OLLAMA_PULL_CMD
                helpLabel.visible = true
                copyBtn.visible = true
                copyBtn.label = "Copy commands"
                recheckBtn.visible = true
            }
        })
    }

    const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 6, css_classes: ["brain-switch"] })
    box.append(seg)
    box.append(badge)
    box.append(privacy)
    box.append(localBox)

    const refresh = () => {
        const mode = agentConfig.brainMode
        // House segmented control: raised neutral pill = selected
        // (button.veltrix-seg-btn.suggested-action in _components.scss).
        localBtn.set_css_classes(["veltrix-seg-btn", "brain-seg-btn", ...(mode === "local" ? ["suggested-action"] : [])])
        cloudBtn.set_css_classes(["veltrix-seg-btn", "brain-seg-btn", ...(mode === "cloud" ? ["suggested-action"] : [])])
        badge.label = brainBadge(agentConfig.brainProvider, agentConfig.brainModel,
            opts.actualModel?.() ?? "", agentConfig.brainEndpoint)
        privacy.label = modePrivacyLine(agentConfig.brainProvider, agentConfig.brainEndpoint)
        localBox.visible = mode === "local"
        if (mode === "local") probeOllama()
    }

    bindWhileRealized(box, () => {
        refresh()
        const offConfig = agentConfig.onChange(refresh)
        const offExtra = opts.subscribeExtra?.(refresh)
        return () => { offConfig(); offExtra?.() }
    })
    refresh()
    return box
}
