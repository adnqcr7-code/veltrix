import Gio from "gi://Gio"
import { SHELL_ROOT } from "../../core/Paths"
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import SquircleContainer from "../../common/SquircleContainer"
import { RADIUS } from "../../../lib/veltrix-kit/platform/tokens"
import { BAR_ICON_SIZE, PANEL_W } from "../../common/widget-kit"
import { VeltrixButton, VeltrixScrolled } from "../../../lib/veltrix-kit"
import { makePulseDots, pulseOpacity } from "../../common/PulseDots"
import { uiIcon } from "../../core/Icons"
import agentService, { Turn, ToolCall } from "../../core/AgentService"
import { relativeGroup, type ConversationSummary, type RelativeGroup } from "../../core/AgentHistory"
import { providerById } from "../../core/AgentProviders"
import { makeBrainSwitch } from "../../common/BrainSwitch"
import shellActions from "../../core/ShellActions"
import status, { ISLAND_AGENT } from "../../core/Status"
import { t } from "../../core/i18n"
import { clearChildren, disposeWidget, subscriptionBag } from "../../common/dispose"

// The Activity Island's AGENT mode — the built-in Assistant's face. Both halves:
//
//   - AgentIsland(): the EXPANDED surface (a registered island mode, morphs out
//     of the capsule like the player/overview). Header + a scrolling transcript
//     of user/assistant bubbles with tool chips + a text entry. Empty state when
//     no provider is configured, pointing at Settings → AI.
//   - AgentCompact(): the capsule's COMPACT form while the agent is live — a
//     sparkles glyph + a status word ("Assistant" / "Thinking…" / "Working…").
//     This is the "working pill" the agent shows while a turn runs in the
//     background; clicking it (or Super+A) expands here.
//
// The WHEN (liveness, priority, expand-on-finish) lives in IslandActivities.tsx
// + AgentService; this file only renders. All model/transport logic is
// in bin/veltrix-agent (see core/AgentService.ts).

// Glass recipe for the expanded container — exported for ActivityIsland's
// MorphRevealer (same contract as PLAYER_GLASS / WO_GLASS / BATTERY_GLASS).
export const AGENT_GLASS = { radius: RADIUS.xl, n: 3.2, border: { r: 1, g: 1, b: 1, a: 0.1 } }

// 950 → "950", 5432 → "5.4k", 25310 → "25k". A long conversation must not push
// the header title around.
function compactCount(n: number): string {
    if (n < 1000) return String(n)
    return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`
}

// Total tokens, plus the SHARE served from the provider's cache when there is
// one. The share, not the raw count: what the user wants at a glance is whether
// this conversation is being re-read cheaply — "74% cached" answers that where
// "9812" does not. `cached` is a subset of input, never added on top.
function formatUsage(u: { input: number; output: number; cached: number }): string {
    const label = t("island.agent.tokens").replace("%s", compactCount(u.input + u.output))
    if (u.input <= 0) return label
    // Shown even at 0%, deliberately. Hiding it when there is no cache hides the
    // number exactly when it matters most — "0% cached" means you are paying full
    // price for every token, which is the case worth noticing. Blank would be
    // indistinguishable from the feature not working (user-caught 2026-07-21).
    const pct = Math.round((u.cached / u.input) * 100)
    return `${label} · ${t("island.agent.tokens-cached").replace("%d", String(pct))}`
}

// Compact status word from the service state.
function statusWord(): string {
    if (agentService.state === "acting") return t("island.agent.status.acting")
    if (agentService.state === "thinking") return t("island.agent.status.thinking")
    return t("island.agent.status.idle")
}

// ── Compact form ─────────────────────────────────────────────────────────────
export function AgentCompact(opts: { ghost?: boolean } = {}): Gtk.Widget {
    const glyph = new Gtk.Image({ gicon: uiIcon("nd-ai"), pixel_size: BAR_ICON_SIZE, css_classes: ["nd-icon", "agent-glyph"], valign: Gtk.Align.CENTER })
    const label = new Gtk.Label({ css_classes: ["agent-compact-label"], valign: Gtk.Align.CENTER, label: statusWord() })
    // Ghost twins carry NO margins (MorphRevealer gotcha — snapshot_child already
    // applies the child's own margin offset). halign CENTER so the pill resizes
    // symmetrically mid-mutation (the compact-page rule in ActivityIsland.tsx).
    const box = opts.ghost
        ? new Gtk.Box({ spacing: 8 })
        : new Gtk.Box({ spacing: 8, margin_start: 16, margin_end: 16, halign: Gtk.Align.CENTER })
    box.append(glyph)
    box.append(label)
    // The glyph breathes while a turn is in flight — this pill IS the only sign
    // of life when the work is happening with the island closed, and a static
    // icon next to a static word reads as "stuck", not "busy". Ghost twins take
    // no subscription: the morph's own redraw paints them from the shared phase.
    const breath = pulseOpacity(glyph, { ghost: opts.ghost })
    // Both real and ghost track the status word so a dissolving twin matches the
    // capsule mid-morph (a label update is trivial — no timer, unlike the EQ).
    // Ghost twins are built per morph and discarded: the subscription dies
    // with the box or it roots the twin forever (A11).
    box.connect("destroy", agentService.subscribe(() => {
        label.label = statusWord()
        breath.setActive(agentService.busy)
    }))
    breath.setActive(agentService.busy)
    return box
}

// ── Transcript bubbles ───────────────────────────────────────────────────────

function makeToolChip(): { row: Gtk.Widget; update: (tc: ToolCall) => void } {
    // Size comes from CSS `min-width`/`min-height`, NOT from a size request. In
    // GTK4 a CSS margin is drawn INSIDE the widget's allocation and a size
    // request is the minimum of that allocation, so request + margin SHRINKS the
    // visible box: 6×6 requested with a 2px margin measured 6×4 on screen and
    // rendered the dot as a horizontal oval. `min-height` is the content box, so
    // it survives the nudge below.
    const dot = new Gtk.Box({ css_classes: ["agent-tool-dot"], valign: Gtk.Align.CENTER })
    const label = new Gtk.Label({ css_classes: ["agent-tool-label"], valign: Gtk.Align.CENTER, ellipsize: 3, max_width_chars: 40, xalign: 0 })
    // halign START so the pill HUGS its label. Inside a bubble it could span the
    // full width harmlessly; bare on the glass, a full-width pill reads as a band
    // across the panel instead of as a marker on a line of prose.
    const pill = new Gtk.Box({ css_classes: ["agent-tool-chip"], spacing: 8, halign: Gtk.Align.START })
    pill.append(dot)
    pill.append(label)
    // The narration that preceded this call, dimmed but at FULL SIZE, above it.
    // Not ellipsized and not clipped: "Nautilus wasn't focused, focusing it" was
    // the most useful sentence of the run it came from — the point is to demote
    // it from answer to context, not to hide it or to shrink it into a caption.
    const interim = new Gtk.Label({ css_classes: ["agent-interim-text"], wrap: true, xalign: 0, halign: Gtk.Align.START, visible: false })
    const row = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4 })
    row.append(interim)
    row.append(pill)
    // A chip appears when the tool STARTS and only later learns its outcome, so
    // between those two beats the dot breathes: that is the difference between
    // "running this now" and "ran this", which the chip could not express before.
    const breath = pulseOpacity(dot)
    return {
        row,
        update: (tc) => {
            label.label = tc.summary
            interim.label = tc.interim ?? ""
            interim.visible = !!tc.interim
            breath.setActive(tc.ok === undefined)
            // Semantic, never accent: a shell rejection tints the dot danger.
            if (tc.ok === false) pill.add_css_class("agent-tool-fail")
            else pill.remove_css_class("agent-tool-fail")
        },
    }
}

interface RenderedTurn {
    // One updater per turn. A turn must paint AT CREATION, not only while it is
    // the streaming (last) one: send() pushes the user turn and an empty
    // assistant turn together, so the user's turn is never "last" and would
    // otherwise render as an empty bubble.
    //
    // `pending` = this is the assistant turn currently being worked on and it
    // has nothing to show yet. That used to render as NOTHING (empty rows are
    // hidden), so the transcript sat blank for the whole wait — the one place
    // the user is looking. It now holds the working indicator.
    update: (turn: Turn, pending?: boolean) => void
}

function makeBubble(turn: Turn): { row: Gtk.Widget; rendered: RenderedTurn } {
    // Brain-switch note: a quiet centered line, not a bubble — nobody said
    // it, and the transcript around it keeps its full context.
    if (turn.role === "system") {
        const note = new Gtk.Label({
            label: turn.text, css_classes: ["agent-system-note"],
            halign: Gtk.Align.CENTER, xalign: 0.5, wrap: true,
        })
        const row = new Gtk.Box({ halign: Gtk.Align.CENTER })
        row.append(note)
        return { row, rendered: { update: (tn) => { note.label = tn.text } } }
    }
    const isUser = turn.role === "user"
    const textLabel = new Gtk.Label({
        css_classes: ["agent-bubble-text"],
        wrap: true,
        xalign: 0,
        halign: Gtk.Align.START,
        selectable: !isUser,
    })
    // 6, not the old 4: each entry is now a STEP (its narration plus the chip it
    // led to), not a bare pill in a stack, and the gap between steps is the only
    // thing grouping a sentence with the action it explains.
    const toolsBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8, css_classes: ["agent-tool-chips"] })
    // Abnormal end (provider error, daemon death, empty completion). Its own row,
    // not appended to the text: a turn that streamed half an answer and then died
    // must SHOW that it died.
    //
    // The DOT carries the danger colour and the text stays neutral — the house
    // rule (same as the failed tool chip right above, same as the critical
    // battery glyph). Red text on glass reads badly, which is why the first cut
    // of this was rejected.
    // Sized in CSS for the same reason as the tool-chip dot, and here the bug it
    // avoids was already SHIPPED: this dot requested 6×6 and carries a 5px top
    // margin, so it was rendering 6×1 — a hairline, not a dot. Only an abnormal
    // turn end paints it, which is why nobody caught it.
    const errorDot = new Gtk.Box({ css_classes: ["agent-error-dot"], valign: Gtk.Align.START })
    const errorText = new Gtk.Label({ css_classes: ["agent-error-text"], wrap: true, xalign: 0, halign: Gtk.Align.START })
    const errorLabel = new Gtk.Box({ css_classes: ["agent-error-row"], spacing: 8, visible: false })
    errorLabel.append(errorDot)
    errorLabel.append(errorText)
    // ── THE WORK IS NOT BUBBLED; ONLY THE ANSWER IS ──────────────────────────
    //
    // A bubble says "one utterance". A turn with six calls is not one utterance,
    // and wrapping the whole thing in a single bubble was what made the steps
    // read as one undifferentiated block — the user's words: everything ends up
    // in the same bubble, only the final answer reads well.
    //
    // So the work — narration and chips — renders BARE on the panel glass, and
    // the answer keeps the bubble. The differentiator is the BACKGROUND, which
    // costs no chrome at all: the reply is the only thing in the turn wearing
    // one, so it separates itself no matter how many steps ran. Same model as
    // Claude Code / Cursor, where an assistant turn is a stream of blocks and
    // the reply is simply the last one.
    //
    // The corollary is that narration goes back to FULL SIZE (dim, not shrunk).
    // Shrinking it was the first cut's real mistake: the opening sentence of a
    // turn is not the caption of the chip that happens to follow it, and typing
    // it at 11px labelled it as one.
    //
    // Ordering is chronological — chips ran BEFORE the sentence that ends the
    // turn — and that is also why the answer lands where the transcript
    // auto-scrolls to. Do not put the answer back on top.
    const bubble = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 8,
        halign: Gtk.Align.START,
        css_classes: ["agent-bubble", isUser ? "agent-bubble-user" : "agent-bubble-assistant"],
    })
    bubble.append(textLabel)
    bubble.append(errorLabel)
    const stoppedLabel = new Gtk.Label({
        label: t("island.agent.stopped"), css_classes: ["agent-stopped-text"],
        halign: Gtk.Align.START, xalign: 0, visible: false,
    })
    bubble.append(stoppedLabel)
    // Working indicator — only ever mounted in an assistant turn.
    const pulse = isUser ? null : makePulseDots()
    // A user turn is one utterance and keeps the plain bubble; only the
    // assistant's splits into work + answer.
    const row = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 8,
        halign: isUser ? Gtk.Align.END : Gtk.Align.FILL,
    })
    if (pulse) row.append(pulse.widget)
    if (!isUser) row.append(toolsBox)
    row.append(bubble)

    const chips: Array<ReturnType<typeof makeToolChip>> = []
    const update = (tn: Turn, pending = false) => {
        textLabel.label = tn.text
        textLabel.visible = !!tn.text
        // The dots hold the empty bubble open until the first token lands, then
        // get out of the way — they mark "nothing yet", not "still working"
        // (streaming text is its own proof of life). While tools run the chips
        // carry the beat instead.
        const waiting = pending && !tn.text && !tn.tools.length && !tn.error
        if (pulse) {
            pulse.widget.visible = waiting
            pulse.setActive(waiting)
        }
        for (let j = chips.length; j < tn.tools.length; j++) {
            const chip = makeToolChip()
            toolsBox.append(chip.row)
            chips.push(chip)
        }
        tn.tools.forEach((tc, j) => chips[j]?.update(tc))
        toolsBox.visible = tn.tools.length > 0
        errorText.label = tn.error ?? ""
        errorLabel.visible = !!tn.error
        stoppedLabel.visible = !!tn.stopped
        // The bubble now holds ONLY the ending — the answer, or the error that
        // replaced it. It must not paint while a turn is still working its way
        // through tools, or an empty rounded rectangle sits under the chips for
        // the length of the turn.
        bubble.visible = !!tn.text || !!tn.error || !!tn.stopped
        // An assistant turn is pushed EMPTY the moment you send. It stays hidden
        // when there is genuinely nothing to say (a finished turn with no
        // content is a bug caught elsewhere), but while it is PENDING the row
        // shows so the dots have somewhere to live.
        row.visible = !!tn.text || tn.tools.length > 0 || !!tn.error || !!tn.stopped || waiting
    }
    update(turn)
    return { row, rendered: { update } }
}

// ── Expanded surface ─────────────────────────────────────────────────────────

// The scrollbar's lane. It is the panel's own right padding, NOT a slice taken
// out of the text column: the transcript alone spans into it (every other row
// keeps margin_end: LANE), so the bar rides flush to the glass edge, ~11px clear
// of the bubbles, and its hover growth eats padding instead of text. The panel's
// outer size is unchanged — inner is LANE wider and its right margin is 0. 14 from the
// glass (16 from the box until #762, whose glass was painted 2 px inside it).
const LANE = 14

export default function AgentIsland() {
    const svc = agentService

    // Header: history toggle + title + status + New Chat (prominent — it
    // files the current chat in History and starts fresh, destroying nothing).
    const title = new Gtk.Label({ label: t("island.agent.title"), css_classes: ["agent-title"], halign: Gtk.Align.START })
    const statusLabel = new Gtk.Label({ css_classes: ["agent-status"], halign: Gtk.Align.END, valign: Gtk.Align.CENTER })
    const historyBtn = new Gtk.Button({
        css_classes: ["agent-history-toggle", "nd-icon-button"], valign: Gtk.Align.CENTER,
        tooltip_text: t("island.agent.history.toggle"),
    })
    historyBtn.set_child(new Gtk.Image({ gicon: uiIcon("nd-sidebar-show"), pixel_size: 16, css_classes: ["nd-icon"] }))
    const newChatBtn = new Gtk.Button({
        css_classes: ["agent-new-chat"], valign: Gtk.Align.CENTER,
        label: `+ ${t("island.agent.history.new")}`,
        tooltip_text: t("island.agent.reset"),
    })
    newChatBtn.connect("clicked", () => { if (!svc.busy) svc.newChat() })
    // Collapse the island without interrupting a running conversation.
    const closeBtn = new Gtk.Button({
        css_classes: ["agent-close-light"], valign: Gtk.Align.CENTER,
        tooltip_text: "Close",
    })
    closeBtn.set_child(new Gtk.Label({ label: "✕", css_classes: ["agent-close-glyph"] }))
    closeBtn.update_property([Gtk.AccessibleProperty.LABEL], ["Close"])
    closeBtn.connect("clicked", () => { status.island_mode = "" })
    const header = new Gtk.Box({ css_classes: ["agent-header"], spacing: 8, margin_end: LANE })
    header.append(historyBtn)
    header.append(title)
    header.append(new Gtk.Box({ hexpand: true }))
    header.append(statusLabel)
    header.append(newChatBtn)
    header.append(closeBtn)

    // Transcript (configured state).
    const listBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12, css_classes: ["agent-transcript"] })
    // Nothing is reserved for a gutter that appears and disappears: the bar must not
    // resize the chat when the transcript starts overflowing. The indicator rides the
    // transcript's own right padding (a RESERVED lane) and, being can_target false,
    // cannot grow toward the bubbles the way GTK's overlay slider did — that fight is
    // over, see lib/veltrix-kit/scrolled.ts and design-system.md, "Any ScrolledWindow".
    const { widget: scrollerWidget, scrolled: scroller } = VeltrixScrolled({
        child: listBox,
        propagateNaturalHeight: true,
        maxContentHeight: 300,
        // .agent-transcript already pads the lane in CSS.
        lane: LANE, reserveLane: false,
        cssClasses: ["agent-scroller"],
    })

    // Entry row.
    const entry = new Gtk.Text({ placeholder_text: t("island.agent.placeholder"), css_classes: ["agent-entry"], hexpand: true, valign: Gtk.Align.CENTER })
    const sendBtn = new Gtk.Button({ css_classes: ["agent-send", "nd-icon-button"], valign: Gtk.Align.CENTER })
    sendBtn.set_child(new Gtk.Image({ gicon: uiIcon("nd-pan-up"), pixel_size: 16, css_classes: ["nd-icon"] }))
    const voice = new Gtk.Button({ css_classes: ["agent-mic"], valign: Gtk.Align.CENTER,
        tooltip_text: "Dictate in English on this device" })
    const voiceIcon = new Gtk.Image({ gicon: uiIcon("nd-audio-input-microphone"), pixel_size: 17, css_classes: ["nd-icon"] })
    voice.set_child(voiceIcon)
    const voiceHint = new Gtk.Label({ visible: false, xalign: 0, wrap: true, css_classes: ["veltrix-row-subtitle"] })
    let recorder: Gio.Subprocess | null = null
    const voiceState = (text: string) => {
        voiceHint.label = text
        voiceHint.visible = !!text
        voice.set_child(recorder ? new Gtk.Label({ label: "Done" }) : voiceIcon)
        voice.tooltip_text = recorder ? "Finish dictation" : "Dictate in English on this device"
        voice.sensitive = !svc.busy
        sendBtn.sensitive = !recorder
        if (recorder) voice.add_css_class("listening")
        else voice.remove_css_class("listening")
    }
    const discardVoice = () => {
        if (!recorder) return
        recorder.send_signal(15)
        recorder = null
        voiceState("")
    }
    voice.connect("unmap", discardVoice)
    voice.connect("clicked", () => {
        if (recorder) {
            recorder.send_signal(2)
            voice.sensitive = false
            voiceHint.label = "Finishing dictation…"
            return
        }
        if (svc.busy) return
        const python = GLib.get_user_data_dir() + "/veltrix/dictation/bin/python"
        const localHelper = GLib.canonicalize_filename(SHELL_ROOT + "/../../bin/veltrix-dictate", null)
        const helper = GLib.file_test(localHelper, GLib.FileTest.IS_REGULAR) ? localHelper : "/usr/bin/veltrix-dictate"
        try {
            const proc = Gio.Subprocess.new([python, helper], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE)
            recorder = proc
            voiceState("Listening locally · 45 s max · Esc discards")
            proc.communicate_utf8_async(null, null, (_source, result) => {
                if (proc !== recorder) return
                recorder = null
                try {
                    const [, output] = proc.communicate_utf8_finish(result)
                    if (!proc.get_successful()) { voiceState("Check the microphone and local speech model."); return }
                    const words = (output ?? "").trim()
                    if (!words) { voiceState("No speech detected. Try again."); return }
                    entry.set_text([entry.get_text(), words].filter(Boolean).join(" "))
                    entry.set_position(-1)
                    entry.grab_focus()
                    voiceState("Review your draft before sending.")
                } catch { voiceState("Dictation stopped.") }
            })
        } catch { voiceState("Local dictation is unavailable.") }
    })
    const doSend = () => {
        if (recorder) return
        voiceState("")
        const text = entry.get_text().trim()
        if (!text || svc.busy) return
        entry.set_text("")
        svc.send(text)
    }
    entry.connect("activate", doSend)
    sendBtn.connect("clicked", doSend)
    // STOP replaces Send while a turn runs: abort the stream / kill the
    // tool subprocess, keep the partial answer, back to ready.
    const stopBtn = new Gtk.Button({
        css_classes: ["agent-stop"], valign: Gtk.Align.CENTER,
        label: t("island.agent.stop"), visible: false,
        tooltip_text: t("island.agent.stop.tooltip"),
    })
    stopBtn.connect("clicked", () => svc.cancel())
    const entryBox = new Gtk.Box({ css_classes: ["agent-entry-box"], spacing: 8, margin_end: LANE })
    entryBox.append(entry)
    entryBox.append(voice)
    entryBox.append(sendBtn)
    entryBox.append(stopBtn)

    // Empty state (Assistant off): say what off means (no network calls),
    // offer the free brain in one tap, and keep Settings one tap away for
    // the private local option. No dead end, no silent nothing.
    const emptyLabel = new Gtk.Label({ label: t("island.agent.empty"), css_classes: ["agent-empty-text"], wrap: true, xalign: 0, halign: Gtk.Align.START })
    const enableBtn = VeltrixButton({ label: t("island.agent.enable"), variant: "primary", pill: true })
    enableBtn.connect("clicked", () => { svc.enable(); reconcile() })
    const emptyBtn = VeltrixButton({ label: t("island.agent.open-settings"), pill: true })
    emptyBtn.connect("clicked", () => { shellActions.openSettingsPage?.("ai"); status.island_mode = "" })
    const emptyBtnRow = new Gtk.Box({ spacing: 8 })
    emptyBtnRow.append(enableBtn)
    emptyBtnRow.append(emptyBtn)
    const emptyBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12, css_classes: ["agent-empty"], margin_end: LANE })
    emptyBox.append(emptyLabel)
    emptyBox.append(emptyBtnRow)

    // Suggestion chips (empty transcript): real prompts, sent for real —
    // the fastest proof the Assistant works, and the writing-tools-style
    // starting points. They vanish once a conversation exists.
    const suggestBox = new Gtk.Box({ spacing: 8, margin_end: LANE, css_classes: ["agent-suggest-row"] })
    for (const key of ["island.agent.suggest.help", "island.agent.suggest.windows",
                       "island.agent.suggest.settings"] as const) {
        const chip = VeltrixButton({ label: t(key), pill: true })
        chip.connect("clicked", () => { if (!svc.busy) svc.send(t(key)) })
        suggestBox.append(chip)
    }

    const widgetPrompt = VeltrixButton({ label: "Make a widget", pill: true })
    widgetPrompt.connect("clicked", () => {
        if (svc.busy || recorder) return
        if (!entry.get_text()) entry.set_text("Add a medium text widget that says ")
        entry.set_position(-1)
        entry.grab_focus()
    })
    suggestBox.append(widgetPrompt)

    // Confirmation card: destructive actions + per-session computer-use
    // grant. The daemon waits on this answer (STOP/Esc = no).
    const confirmTitle = new Gtk.Label({ css_classes: ["agent-confirm-title"], wrap: true, xalign: 0, halign: Gtk.Align.START })
    const confirmDetail = new Gtk.Label({ css_classes: ["agent-confirm-detail"], wrap: true, xalign: 0, halign: Gtk.Align.START })
    const confirmAllow = VeltrixButton({ label: t("island.agent.confirm.allow"), variant: "primary", pill: true })
    const confirmDeny = VeltrixButton({ label: t("island.agent.confirm.deny"), pill: true })
    confirmAllow.connect("clicked", () => svc.respondConfirm(true))
    confirmDeny.connect("clicked", () => svc.respondConfirm(false))
    const confirmBtnRow = new Gtk.Box({ spacing: 8 })
    confirmBtnRow.append(confirmAllow)
    confirmBtnRow.append(confirmDeny)
    const confirmBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL, spacing: 8, visible: false,
        margin_end: LANE, css_classes: ["agent-confirm"],
    })
    confirmBox.append(confirmTitle)
    confirmBox.append(confirmDetail)
    confirmBox.append(confirmBtnRow)

    const chatBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12 })
    chatBox.append(scrollerWidget)
    chatBox.append(confirmBox)
    chatBox.append(suggestBox)
    chatBox.append(voiceHint)
    chatBox.append(entryBox)

    // ── History sidebar (macOS-style list, left of the chat) ────────────────
    // Search + grouped rows (Today/Yesterday/…) + rename/delete per chat +
    // Clear All with inline confirmation. Opening a row restores bubbles AND
    // model context (AgentService.openConversation). The panel widens by the
    // sidebar while it is open; the chat column keeps its width.
    const SIDEBAR_W = 212
    let historyOpen = false
    let renamingId: string | null = null
    let clearArmed = false
    let historySignature = ""

    const historySearch = new Gtk.Text({
        placeholder_text: t("island.agent.history.search"),
        css_classes: ["agent-history-search"], hexpand: true,
    })
    const historyNewBtn = new Gtk.Button({
        css_classes: ["agent-history-new"], label: `+ ${t("island.agent.history.new")}`,
    })
    historyNewBtn.connect("clicked", () => { if (!svc.busy) svc.newChat() })
    const historyList = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 2, css_classes: ["agent-history-list"] })
    const { widget: historyScroller } = VeltrixScrolled({
        child: historyList, propagateNaturalHeight: true, maxContentHeight: 430,
        lane: 10, reserveLane: false, cssClasses: ["agent-history-scroller"],
    })
    const historyFooter = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 6 })
    const sidebar = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL, spacing: 8, visible: false,
        width_request: SIDEBAR_W, css_classes: ["agent-history-sidebar"],
    })
    sidebar.append(historyNewBtn)
    sidebar.append(historySearch)
    sidebar.append(historyScroller)
    sidebar.append(historyFooter)

    const GROUP_LABEL: Record<RelativeGroup, string> = {
        today: t("island.agent.history.today"),
        yesterday: t("island.agent.history.yesterday"),
        week: t("island.agent.history.week"),
        month: t("island.agent.history.month"),
        older: t("island.agent.history.older"),
    }
    const metaLine = (c: ConversationSummary): string => {
        const d = new Date(c.updatedAt)
        const group = relativeGroup(c.updatedAt, Date.now())
        const when = group === "today"
            ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
            : group === "yesterday" ? t("island.agent.history.yesterday")
            : d.toLocaleDateString([], { month: "short", day: "numeric", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) })
        const who = [providerById(c.provider)?.name ?? c.provider, c.model].filter(Boolean).join(" · ")
        return who ? `${when} · ${who}` : when
    }

    const renderHistory = () => {
        if (!historyOpen) return
        const query = historySearch.get_text().trim()
        const rows = svc.conversations(query)
        const signature = [query, svc.currentConversationId ?? "", renamingId ?? "",
            String(clearArmed), String(svc.historyEnabled),
            ...rows.map(r => `${r.id}:${r.updatedAt}:${r.title}`)].join("|")
        if (signature === historySignature) return
        historySignature = signature
        clearChildren(historyList)
        clearChildren(historyFooter)

        if (!svc.historyEnabled) {
            historyList.append(new Gtk.Label({
                label: t("island.agent.history.off"), wrap: true, xalign: 0,
                css_classes: ["agent-history-empty"],
            }))
        }
        if (!rows.length) {
            historyList.append(new Gtk.Label({
                label: query ? t("island.agent.history.no-results") : t("island.agent.history.empty"),
                wrap: true, xalign: 0, css_classes: ["agent-history-empty"],
            }))
        }
        let lastGroup: RelativeGroup | null = null
        for (const c of rows) {
            const group = relativeGroup(c.updatedAt, Date.now())
            if (group !== lastGroup) {
                lastGroup = group
                historyList.append(new Gtk.Label({
                    label: GROUP_LABEL[group], xalign: 0, halign: Gtk.Align.START,
                    css_classes: ["agent-history-group"],
                }))
            }
            const isCurrent = c.id === svc.currentConversationId
            const row = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL, spacing: 2,
                css_classes: ["agent-history-row", ...(isCurrent ? ["agent-history-row-current"] : [])],
            })
            if (renamingId === c.id) {
                const entry = new Gtk.Text({ text: c.title, css_classes: ["agent-history-rename-entry"], hexpand: true })
                const commit = () => { svc.renameConversation(c.id, entry.get_text()); renamingId = null; historySignature = ""; renderHistory() }
                entry.connect("activate", commit)
                const saveBtn = new Gtk.Button({ label: t("island.agent.history.rename"), css_classes: ["agent-history-action"] })
                saveBtn.connect("clicked", commit)
                const cancelBtn = new Gtk.Button({ label: t("island.agent.history.cancel"), css_classes: ["agent-history-action"] })
                cancelBtn.connect("clicked", () => { renamingId = null; historySignature = ""; renderHistory() })
                const btnRow = new Gtk.Box({ spacing: 6 })
                btnRow.append(saveBtn); btnRow.append(cancelBtn)
                row.append(entry); row.append(btnRow)
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => { entry.grab_focus(); return GLib.SOURCE_REMOVE })
            } else {
                const openBtn = new Gtk.Button({ css_classes: ["agent-history-open"], hexpand: true })
                const texts = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 1 })
                texts.append(new Gtk.Label({
                    label: c.title, xalign: 0, halign: Gtk.Align.START, ellipsize: 3,
                    max_width_chars: 26, css_classes: ["agent-history-title"],
                }))
                texts.append(new Gtk.Label({
                    label: metaLine(c), xalign: 0, halign: Gtk.Align.START, ellipsize: 3,
                    max_width_chars: 30, css_classes: ["agent-history-meta"],
                }))
                if (c.preview) texts.append(new Gtk.Label({
                    label: c.preview, xalign: 0, halign: Gtk.Align.START, ellipsize: 3,
                    max_width_chars: 30, css_classes: ["agent-history-preview"],
                }))
                openBtn.set_child(texts)
                openBtn.sensitive = !svc.busy
                openBtn.connect("clicked", () => { svc.openConversation(c.id) })
                const renameBtn = new Gtk.Button({ label: t("island.agent.history.rename"), css_classes: ["agent-history-action"] })
                renameBtn.connect("clicked", () => { renamingId = c.id; historySignature = ""; renderHistory() })
                const deleteBtn = new Gtk.Button({
                    css_classes: ["agent-history-action", "agent-history-delete"],
                    tooltip_text: t("island.agent.history.delete"),
                })
                deleteBtn.set_child(new Gtk.Image({ gicon: uiIcon("nd-user-trash"), pixel_size: 13, css_classes: ["nd-icon"] }))
                deleteBtn.sensitive = !(svc.busy && isCurrent)
                deleteBtn.connect("clicked", () => svc.deleteConversation(c.id))
                const actionRow = new Gtk.Box({ spacing: 6 })
                actionRow.append(renameBtn)
                actionRow.append(new Gtk.Box({ hexpand: true }))
                actionRow.append(deleteBtn)
                row.append(openBtn)
                row.append(actionRow)
            }
            historyList.append(row)
        }

        if (rows.length || svc.conversations().length) {
            if (!clearArmed) {
                const clearBtn = new Gtk.Button({
                    label: t("island.agent.history.clear"),
                    css_classes: ["agent-history-clear"],
                })
                clearBtn.sensitive = !svc.busy
                clearBtn.connect("clicked", () => { clearArmed = true; historySignature = ""; renderHistory() })
                historyFooter.append(clearBtn)
            } else {
                historyFooter.append(new Gtk.Label({
                    label: t("island.agent.history.clear.confirm"), wrap: true, xalign: 0,
                    css_classes: ["agent-history-clear-confirm"],
                }))
                const yesBtn = new Gtk.Button({
                    label: t("island.agent.history.clear.yes"),
                    css_classes: ["agent-history-clear", "agent-history-clear-yes"],
                })
                yesBtn.connect("clicked", () => { clearArmed = false; svc.clearHistory() })
                const noBtn = new Gtk.Button({
                    label: t("island.agent.history.cancel"), css_classes: ["agent-history-action"],
                })
                noBtn.connect("clicked", () => { clearArmed = false; historySignature = ""; renderHistory() })
                const btnRow = new Gtk.Box({ spacing: 6 })
                btnRow.append(yesBtn); btnRow.append(noBtn)
                historyFooter.append(btnRow)
            }
        }
    }
    historySearch.connect("notify::text", () => renderHistory())

    const body = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12, hexpand: true })
    body.append(chatBox)
    body.append(emptyBox)
    const columns = new Gtk.Box({ spacing: 12 })
    columns.append(sidebar)
    columns.append(body)

    const inner = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL, spacing: 12,
        // margin_end 0 + a LANE-wider request: same outer glass as before, but the
        // right padding now lives INSIDE, where the scrollbar can use it.
        margin_top: 14, margin_bottom: 14, margin_start: 18, margin_end: 0,
        width_request: PANEL_W.full + LANE,
        css_classes: ["agent-panel"],
    })
    inner.append(header)
    // Local/Cloud toggle + always-visible badge + privacy line. Outside
    // `body` so it shows in the Off state too — tapping Local or Cloud is
    // how you turn a brain on, and the badge always answers "what is
    // running right now?" (actual model once the daemon reports one).
    const brainSwitch = makeBrainSwitch({
        actualModel: () => svc.actualModel,
        subscribeExtra: (fn) => svc.subscribe(fn),
    })
    brainSwitch.margin_end = LANE
    inner.append(brainSwitch)
    inner.append(columns)

    const setHistoryOpen = (open: boolean) => {
        historyOpen = open
        sidebar.visible = open
        // The panel widens by the sidebar; the chat column never squeezes.
        inner.width_request = PANEL_W.full + LANE + (open ? SIDEBAR_W + 12 : 0)
        if (open) historyBtn.add_css_class("agent-history-toggle-active")
        else historyBtn.remove_css_class("agent-history-toggle-active")
        if (open) { historySignature = ""; svc.refreshHistory(); renderHistory() }
    }
    historyBtn.connect("clicked", () => setHistoryOpen(!historyOpen))

    // ── Incremental render (deltas fire per token — never full rebuild) ──────
    const rendered: RenderedTurn[] = []
    // Which conversation the bubbles belong to: opening another chat swaps
    // the whole transcript, and index-keyed bubbles would repaint the old
    // chat's words under the new one. A change here = full rebuild.
    let renderedFor: string | null | undefined = undefined
    const scrollToBottom = () => {
        const adj = scroller.get_vadjustment()
        if (adj) adj.set_value(Math.max(0, adj.get_upper() - adj.get_page_size()))
    }
    const reconcile = () => {
        const configured = svc.configured()
        chatBox.visible = configured
        emptyBox.visible = !configured
        newChatBtn.sensitive = configured && !svc.busy
        historyNewBtn.sensitive = !svc.busy
        renderHistory()
        suggestBox.visible = configured && svc.transcript.length === 0 && !svc.busy
        const pc = svc.pendingConfirm
        confirmBox.visible = !!pc
        if (pc) { confirmTitle.label = pc.title; confirmDetail.label = pc.detail }
        if (svc.busy) discardVoice()
        voice.visible = !svc.busy
        sendBtn.visible = !svc.busy
        stopBtn.visible = svc.busy
        stopBtn.sensitive = !svc.stopping
        stopBtn.label = svc.stopping ? t("island.agent.stopping") : t("island.agent.stop")
        entry.sensitive = !svc.busy

        // Header status: the working word, else a token count.
        const u = svc.usage
        statusLabel.label = svc.busy
            ? statusWord()
            : (u.input + u.output > 0 ? formatUsage(u) : "")

        if (!configured) return

        const tr = svc.transcript
        if (renderedFor !== svc.currentConversationId) {
            renderedFor = svc.currentConversationId
            rendered.length = 0
            clearChildren(listBox)
        }
        for (let i = rendered.length; i < tr.length; i++) {
            const { row, rendered: r } = makeBubble(tr[i])
            listBox.append(row)
            rendered.push(r)
        }
        // Truncate on reset (transcript shrank): drop rendered rows.
        while (rendered.length > tr.length) {
            rendered.pop()
            const last = listBox.get_last_child()
            if (last) disposeWidget(last)   // truncated turn row: dispose (A11)
        }
        // Only the last turn mutates after creation (deltas + tool events stream
        // into it); every earlier turn already painted in makeBubble. It is also
        // the only turn that can be pending — the working indicator belongs to
        // the turn in flight, never to history.
        if (tr.length) rendered[tr.length - 1].update(tr[tr.length - 1], svc.busy)
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => { scrollToBottom(); return GLib.SOURCE_REMOVE })
    }
    const offReconcile = svc.subscribe(reconcile)
    reconcile()

    // Glass + morph wrapper, same shape as PlayerIsland/BatteryIsland.
    const squircle = SquircleContainer({
        child: inner,
        n: AGENT_GLASS.n,
        radius: AGENT_GLASS.radius,
        useShellOpacity: true,
        gloss: true,
        borderColor: AGENT_GLASS.border,
    })
    const windowContent = new Gtk.Box({ halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER, hexpand: true, vexpand: true })
    windowContent.append(squircle)
    const lifetime = subscriptionBag(windowContent)
    lifetime.add(offReconcile)
    lifetime.connect(status, "notify::island-mode", () => {
        if (status.island_mode !== ISLAND_AGENT) discardVoice()
    })

    // Morph handles (no morphArt — the sparkles compact dissolves via the source
    // twin, it doesn't fly a slot into the panel).
    ;(windowContent as any).morphContent = inner
    ;(windowContent as any).morphGlass = squircle
    // Probe hook (scripts/dev/agent-history-probe.ts): open the sidebar
    // without synthesizing a click on the header toggle.
    ;(windowContent as any).openHistory = () => setHistoryOpen(true)

    // Keyboard-driven mode (needsKeyboard:true in the registration): grab the
    // entry on open (deferred one frame — the bar makes us visible AFTER this,
    // same as Prism). handleKey only claims Escape; everything else falls through
    // to the focused entry so typing works (the bar's CAPTURE controller forwards
    // keys here while island_mode is set).
    ;(windowContent as any).onOpen = () => {
        reconcile()
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            if (status.island_mode === ISLAND_AGENT && svc.configured()) entry.grab_focus()
            return GLib.SOURCE_REMOVE
        })
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 32, () => { scrollToBottom(); return GLib.SOURCE_REMOVE })
    }
    ;(windowContent as any).handleKey = (keyval: number, state = 0): boolean => {
        if ((state & Gdk.ModifierType.CONTROL_MASK) !== 0
            && (keyval === Gdk.KEY_w || keyval === Gdk.KEY_W
                || keyval === Gdk.KEY_q || keyval === Gdk.KEY_Q)) {
            status.island_mode = ""; return true
        }
        if (keyval === Gdk.KEY_Escape) {
            if (recorder) { discardVoice(); return true }
            // Esc halts first: deny an open card, stop a running turn;
            // only an idle panel closes. (Global kill switch stays
            // Super+Shift+Esc — plain Esc belongs to apps when closed.)
            if (svc.pendingConfirm) { svc.respondConfirm(false); return true }
            if (svc.busy) { svc.cancel(); return true }
            status.island_mode = ""; return true
        }
        return false
    }
    return windowContent
}
