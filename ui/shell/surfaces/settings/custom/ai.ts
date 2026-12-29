import Gtk from "gi://Gtk?version=4.0"
import Secret from "gi://Secret"
import { createRow, createStackedRow, staticLabel, actionRow, bindWhileRealized } from "../SettingsHelpers"
import { VeltrixButton, VeltrixDropDown } from "../../../../lib/veltrix-kit"
import agentConfig from "../../../core/AgentConfig"
import { providerById, providerPrivacy, effortSupport, type EffortLevel } from "../../../core/AgentProviders"
import { fetchModels, testVerdict } from "../../../core/AgentCatalog"
import { makeBrainSwitch } from "../../../common/BrainSwitch"
import { configKeys } from "../../../core/ConfigRegistry"
import { t } from "../../../core/i18n"
import type { PageCtx, ItemBuilder } from "../PreferencePage"

// The main AI (core/AgentProviders.ts): Kilo free by default (keyless),
// OpenAI / Anthropic / Gemini / OpenRouter / Groq on the user's own key,
// a custom OpenAI-compatible server, local Ollama, or Off. The provider
// picker above IS "set as main" — whichever is picked is the Assistant.
//
// Keys live ONLY in the login keyring via Secret Service — schema
// org.veltrix.assistant, attribute provider=<id>, the exact slots the
// daemon reads. Never GSettings, a config file or a log; the entry is a
// masked password field that clears itself after saving, and a saved key
// is never shown back (only "a key is saved").
const KEY_SCHEMA = Secret.Schema.new(
    "org.veltrix.assistant",
    Secret.SchemaFlags.DONT_MATCH_NAME,
    { provider: Secret.SchemaAttributeType.STRING },
)

const EFFORTS: Array<{ id: EffortLevel; label: string }> = [
    { id: "", label: "Default" },
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "max", label: "Max" },
]

export const build = (ctx: PageCtx) => {
    const provider = () => providerById(agentConfig.brainProvider)

    // Read the current provider's key transiently (catalog/test headers).
    // The value never lands in a label, log or file.
    const withKey = (done: (key: string | null) => void) => {
        const p = provider()
        if (!p || p.local) { done(null); return }
        Secret.password_lookup(KEY_SCHEMA, { provider: p.id }, null, (_s: any, res: any) => {
            let key: string | null = null
            try { key = Secret.password_lookup_finish(res) } catch {}
            done(key)
        })
    }

    // ── Model row: free text + catalog fetched from the provider ────────────
    // The ENTRY stays the source of truth. The dropdown is an aid: it appears
    // only after a successful fetch and just fills the entry.
    const modelEntry = new Gtk.Entry({
        text: agentConfig.brainModel, hexpand: true,
        placeholder_text: t("settings.ai.brain.model.placeholder"),
    })
    const commitModel = () => {
        const v = modelEntry.get_text().trim()
        if (v !== agentConfig.brainModel) agentConfig.setBrainModel(v)
        refreshEffort()
    }
    modelEntry.connect("activate", commitModel)
    const modelFocus = new Gtk.EventControllerFocus()
    modelFocus.connect("leave", commitModel)
    modelEntry.add_controller(modelFocus)

    const modelList = new Gtk.StringList({ strings: [] })
    const modelDrop = VeltrixDropDown({ model: modelList, visible: false, valign: Gtk.Align.CENTER })
    let suppressDropCb = false
    // Index 0 is a PLACEHOLDER ("Choose a model…") the dropdown rests on:
    // GtkDropDown autoselect refuses "nothing selected", and the entry above
    // is the single display of the value (see git history, 2026-08-02).
    modelDrop.connect("notify::selected", () => {
        if (suppressDropCb || modelDrop.selected === 0) return
        const item = modelList.get_string(modelDrop.selected)
        if (item) { modelEntry.set_text(item); commitModel() }
        suppressDropCb = true
        modelDrop.selected = 0
        suppressDropCb = false
    })

    const fetchBtn = VeltrixButton({ label: t("settings.ai.brain.model.fetch"), pill: true })
    const modelStatus = new Gtk.Label({
        css_classes: ["veltrix-row-subtitle"], halign: Gtk.Align.START, xalign: 0,
        wrap: true, visible: false,
    })
    fetchBtn.connect("clicked", () => {
        const p = provider()
        if (!p) return
        commitModel()
        fetchBtn.sensitive = false
        modelStatus.visible = true
        modelStatus.label = t("settings.ai.brain.model.fetching")
        withKey(key => fetchModels(p, agentConfig.brainEndpoint, key, (r) => {
            fetchBtn.sensitive = true
            if (r.models.length) {
                suppressDropCb = true
                while (modelList.get_n_items() > 0) modelList.remove(0)
                modelList.append(t("settings.ai.brain.model.choose"))
                r.models.forEach(m => modelList.append(m))
                modelDrop.selected = 0
                suppressDropCb = false
                modelDrop.visible = true
                modelStatus.visible = false
            } else {
                modelDrop.visible = false
                modelStatus.label = r.httpCode === 401 || r.httpCode === 403
                    ? `${p.name} rejected the saved key — fix it under Connection below, or type the model id.`
                    : t("settings.ai.brain.model.failed").replace("%s", r.error)
            }
        }))
    })
    modelEntry.hexpand = true
    modelDrop.hexpand = true
    const modelBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8 })
    modelBox.append(modelEntry)
    modelBox.append(modelDrop)
    modelBox.append(actionRow(fetchBtn))
    modelBox.append(modelStatus)

    // ── Connection row: endpoint, key, effort, test, privacy ───────────────
    const mainLabel = new Gtk.Label({
        css_classes: ["veltrix-row-subtitle"], halign: Gtk.Align.START, xalign: 0, wrap: true,
    })
    const endpointLabel = new Gtk.Label({
        label: agentConfig.brainEndpoint, halign: Gtk.Align.START, xalign: 0, selectable: true,
    })
    // Custom only: the one editable endpoint, validated on commit.
    const customEntry = new Gtk.Entry({
        text: agentConfig.brainCustomEndpoint, hexpand: true,
        placeholder_text: "https://api.example.com/v1",
    })
    const customStatus = new Gtk.Label({
        css_classes: ["veltrix-row-subtitle"], halign: Gtk.Align.START, xalign: 0, wrap: true, visible: false,
    })
    const commitCustom = () => {
        const problem = agentConfig.setBrainCustomEndpoint(customEntry.get_text())
        customStatus.visible = !!problem
        customStatus.label = problem
        if (!problem) refreshSensitivity()
    }
    customEntry.connect("activate", commitCustom)
    const customFocus = new Gtk.EventControllerFocus()
    customFocus.connect("leave", commitCustom)
    customEntry.add_controller(customFocus)

    const privacyLabel = new Gtk.Label({
        css_classes: ["veltrix-row-subtitle"], halign: Gtk.Align.START, xalign: 0, wrap: true,
    })

    // Key: masked entry + Save/Remove + honest status, per provider.
    const keyEntry = new Gtk.PasswordEntry({
        hexpand: true, show_peek_icon: true, placeholder_text: "Paste API key",
    })
    const keySave = VeltrixButton({ label: "Save key", pill: true })
    const keyRemove = VeltrixButton({ label: "Remove", pill: true })
    const keyStatus = new Gtk.Label({
        css_classes: ["veltrix-row-subtitle"], halign: Gtk.Align.START, xalign: 0, wrap: true,
    })
    const refreshKeyStatus = () => {
        const p = provider()
        if (!p || p.local) return
        Secret.password_lookup(KEY_SCHEMA, { provider: p.id }, null, (_s: any, res: any) => {
            let has = false
            try { has = !!Secret.password_lookup_finish(res) } catch {}
            keyStatus.label = has
                ? `A ${p.name} key is saved in your login keyring. It is never shown or stored in a file.`
                : p.keyRequired
                    ? `No key saved yet — ${p.name} needs one${p.keyHint ? ` (${p.keyHint})` : ""}. Paste it above; it goes straight to your login keyring.`
                    : p.freeCloud
                        ? "No key saved — using Kilo's shared free models ($0, daily limits shared with everyone). A key is optional, for your own limits."
                        : "No key saved. Add one if your server needs it; it goes straight to your login keyring."
            keyRemove.sensitive = has
        })
    }
    keySave.connect("clicked", () => {
        const p = provider()
        if (!p) return
        const value = keyEntry.get_text().trim()
        if (!value) { keyStatus.label = "Paste a key first."; return }
        Secret.password_store(KEY_SCHEMA, { provider: p.id }, Secret.COLLECTION_DEFAULT,
            `Veltrix Assistant API key (${p.name})`, value, null, (_s: any, res: any) => {
                keyEntry.set_text("")
                try {
                    Secret.password_store_finish(res)
                    keyStatus.label = `Key saved in your login keyring. ${p.name} is your main AI.`
                } catch (e) {
                    keyStatus.label = `Couldn't save to the keyring (${e}). Is the login keyring unlocked?`
                }
                refreshKeyStatus()
            })
    })
    keyRemove.connect("clicked", () => {
        const p = provider()
        if (!p) return
        Secret.password_clear(KEY_SCHEMA, { provider: p.id }, null, (_s: any, res: any) => {
            try { Secret.password_clear_finish(res) } catch {}
            refreshKeyStatus()
        })
    })
    const keyRow = new Gtk.Box({ spacing: 8 })
    keyRow.append(keyEntry)
    keyRow.append(keySave)
    keyRow.append(keyRemove)

    // Effort: low/medium/high/max, remembered per provider+model, disabled
    // with a plain note when the model doesn't take it.
    const effortLabel = new Gtk.Label({ label: "Effort", halign: Gtk.Align.START, xalign: 0 })
    const effortList = new Gtk.StringList({ strings: EFFORTS.map(e => e.label) })
    const effortDrop = VeltrixDropDown({ model: effortList, valign: Gtk.Align.CENTER })
    let suppressEffortCb = false
    effortDrop.connect("notify::selected", () => {
        if (suppressEffortCb) return
        const e = EFFORTS[effortDrop.selected]
        if (e) agentConfig.setBrainEffort(e.id)
    })
    const effortNote = new Gtk.Label({
        css_classes: ["veltrix-row-subtitle"], halign: Gtk.Align.START, xalign: 0, wrap: true,
    })
    const effortRow = new Gtk.Box({ spacing: 8 })
    effortRow.append(effortLabel)
    effortRow.append(effortDrop)
    function refreshEffort() {
        const p = provider()
        if (!p) return
        const support = effortSupport(p.id, agentConfig.brainModel)
        effortDrop.sensitive = support.supported
        effortNote.label = support.note
        suppressEffortCb = true
        effortDrop.selected = Math.max(0, EFFORTS.findIndex(e => e.id === agentConfig.brainEffort))
        suppressEffortCb = false
    }

    // Test connection: GET /models with the saved key — free, no tokens.
    const testBtn = VeltrixButton({ label: "Test connection", pill: true })
    const testStatus = new Gtk.Label({
        css_classes: ["veltrix-row-subtitle"], halign: Gtk.Align.START, xalign: 0, wrap: true, visible: false,
    })
    testBtn.connect("clicked", () => {
        const p = provider()
        if (!p) return
        commitModel()
        if (p.customEndpoint) commitCustom()
        testBtn.sensitive = false
        testStatus.visible = true
        testStatus.label = `Asking ${p.name}…`
        withKey(key => {
            if (p.keyRequired && !key) {
                testBtn.sensitive = true
                testStatus.label = `No ${p.name} key is saved yet — paste one above and Save key, then test.`
                return
            }
            fetchModels(p, agentConfig.brainEndpoint, key, (r) => {
                testBtn.sensitive = true
                testStatus.label = testVerdict(p, agentConfig.brainModel, !!key, r)
            })
        })
    })

    const endpointBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8 })
    endpointBox.append(mainLabel)
    endpointBox.append(endpointLabel)
    endpointBox.append(customEntry)
    endpointBox.append(customStatus)
    endpointBox.append(privacyLabel)
    endpointBox.append(keyRow)
    endpointBox.append(keyStatus)
    endpointBox.append(effortRow)
    endpointBox.append(effortNote)
    endpointBox.append(actionRow(testBtn))
    endpointBox.append(testStatus)

    // "" ≠ any provider, so the first sync runs the full refresh —
    // otherwise privacy/key/effort labels start blank until a switch.
    let shownProvider = ""
    let modelRow: Gtk.ListBoxRow | null = null
    let endpointRow: Gtk.ListBoxRow | null = null

    function refreshSensitivity() {
        shownProvider = agentConfig.brainProvider
        const p = provider()
        if (modelRow) modelRow.sensitive = !!p
        if (endpointRow) endpointRow.visible = !!p
        if (!p) return
        modelEntry.set_text(agentConfig.brainModel)
        modelEntry.placeholder_text = p.freeCloud || p.local
            ? t("settings.ai.brain.model.placeholder")
            : `Model id (Find models lists them)`
        mainLabel.label = `${p.name} is your main AI. Pick another provider above to change it.`
        endpointLabel.visible = !p.customEndpoint
        endpointLabel.label = p.endpoint
        customEntry.visible = !!p.customEndpoint
        if (p.customEndpoint && !customEntry.has_focus)
            customEntry.set_text(agentConfig.brainCustomEndpoint)
        privacyLabel.label = providerPrivacy(p.id, agentConfig.brainEndpoint)
        keyRow.visible = !p.local
        keyStatus.visible = !p.local
        keyEntry.placeholder_text = p.keyRequired
            ? `Paste your ${p.name} API key`
            : p.freeCloud ? "Optional API key — only for your own limits; free works without one"
            : "API key, if your server needs one"
        if (!p.local) refreshKeyStatus()
        refreshEffort()
        testStatus.visible = false
        // A catalog belongs to the provider that answered it — drop on switch.
        modelDrop.visible = false
        modelStatus.visible = false
    }

    bindWhileRealized(ctx.page, () => {
        const sync = () => {
            if (agentConfig.brainProvider !== shownProvider) { refreshSensitivity(); return }
            if (!modelEntry.has_focus && modelEntry.get_text() !== agentConfig.brainModel) {
                modelEntry.set_text(agentConfig.brainModel)
                refreshEffort()
            }
        }
        sync()
        return agentConfig.onChange(sync)
    })

    return {
        // Local/Cloud toggle + badge + privacy + Ollama models/help — the
        // same component as the Assistant header, same store, always synced.
        // The provider picker below it is the cloud detail (Kilo free
        // default, own-key vendors); this row is the first question.
        brainMode: (slot) => createStackedRow(slot.title, slot.subtitle, makeBrainSwitch()),
        brainModel: (slot) => {
            modelRow = createStackedRow(slot.title, slot.subtitle, modelBox)
            return modelRow
        },
        brainEndpoint: (slot) => {
            endpointRow = createStackedRow(slot.title, slot.subtitle, endpointBox)
            return endpointRow
        },
        mcpConnectPath: (slot) => createRow(
            slot.title,
            slot.subtitle,
            staticLabel("~/.config/veltrix/.mcp.json"),
        ),
        exposedSettings: (slot) => createRow(
            slot.title,
            slot.subtitle,
            staticLabel(String(configKeys().length)),
        ),
        stateRead: (slot) => createRow(
            slot.title,
            slot.subtitle,
            staticLabel(t("settings.ai.state-read.value")),
        ),
    } satisfies Record<string, ItemBuilder>
}
