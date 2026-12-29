import GLib from "gi://GLib"
import Gio from "gi://Gio"
import status, { ISLAND_AGENT } from "./Status"
import { SHELL_ROOT } from "./Paths"
import agentConfig from "./AgentConfig"
import { brainBadge } from "./AgentProviders"
import {
    ConversationStore, autoTitle, makeConversationId, searchRecords, summarize,
    type ConversationRecord, type ConversationSummary,
} from "./AgentHistory"
import { t } from "./i18n"
import { spawn } from "../../lib/process"

// Facade over `bin/veltrix-agent` — the built-in Assistant's brain (an LLM
// tool-use loop: Kilo Gateway free models by default, local Ollama as the
// private option, Off makes no network calls — see the daemon's header).
// This owns the subprocess and the
// conversation state; the UI (surfaces/island/AgentIsland) subscribes and
// renders. Like every core service it NEVER imports a widget — it flows state
// out (getters + subscribe) and drives visibility only through Status.
//
// The daemon is a stdio child speaking JSON-lines (the inverse of veltrix-mcp):
//   shell→daemon: {t:"user",text} · {t:"cancel"} · {t:"reset"}
//   daemon→shell: {t:"state",s} · {t:"delta",text} · {t:"tool",name,summary} ·
//                 {t:"toolresult",ok,summary} · {t:"done",usage} · {t:"error",message}
//                 {t:"stopped"} — STOP landed; partial answer kept, marked.
// It's PREWARMED at login idle when a provider is configured (and on island
// open), so the first send is not also the cold start; respawned if it dies.
// Off spawns nothing and makes no network calls.

export interface ToolCall {
    /** Daemon call id: parallel read-only tools settle out of order, so a
     *  toolresult must find ITS chip, not the last one pushed. */
    id?: string
    name: string
    summary: string
    ok?: boolean
    resultSummary?: string
    /**
     * What the model said immediately BEFORE deciding on this call — "I'll check
     * whether Nautilus is focused first". It belongs to the chip rather than to
     * the turn because that is what it is: the reason for THIS action, written
     * before it ran.
     *
     * Nothing marks it as interim on the wire and nothing needs to. The daemon
     * streams a step's deltas and only then emits that step's `tool` events (see
     * its step loop), so arrival order already carries the interleaving — text
     * that turns out to have a chip behind it was narration, and text still
     * unclaimed when the turn ends is the answer. Deriving it here means the two
     * can never disagree.
     */
    interim?: string
}
export interface Turn {
    // "system" = a UI note in the transcript (brain switched mid-chat).
    // It is never sent to a model; the daemon's own history is untouched,
    // which is exactly why the context survives the switch.
    role: "user" | "assistant" | "system"
    /**
     * The FINAL answer, not everything the assistant said. A multi-step turn
     * narrates between tool calls (measured 2026-07-29: 148 + 109 + 79 chars
     * across five steps, of which only the last 79 answered the question), and
     * concatenating those into one string presented four expired status reports
     * as the reply — including one announcing something that had not happened
     * yet. Narration lives on the chip it preceded, in `ToolCall.interim`.
     */
    text: string
    tools: ToolCall[]
    /**
     * Abnormal end of this turn — provider error, daemon death, empty
     * completion. Kept SEPARATE from `text` so it survives a turn that already
     * streamed something (the old code only filled empty turns, so an error
     * after the first token was invisible) and so the UI can tint it.
     *
     * The rule: every turn ends either with text or with this. Silence is a bug.
     */
    error?: string
    /** The user pressed STOP: partial text kept, turn marked stopped. */
    stopped?: boolean
}

// ── Session persistence (the UI half) ────────────────────────────────────────
// The daemon persists its own `history` (the MODEL's context); this persists the
// `transcript` (what the USER sees). Two files, each owned by whoever holds the
// data — the shell never had the daemon's neutral history and the daemon never
// had the bubbles.
//
// They cannot meaningfully desync: the daemon is a child of this process, so they
// die together and are restored together, and both are written at the same turn
// boundary. `reset()` clears both.
//
// Location matches the daemon's and breaks the "all user state under
// ~/.config/veltrix" convention on purpose: that directory is now a git repo (the
// assistant's undo history), and committing the user's conversations into it is
// not a thing to do by accident. See bin/veltrix-agent's STATE_DIR comment.
const STATE_DIR = `${GLib.getenv("XDG_STATE_HOME") ?? `${GLib.get_home_dir()}/.local/state`}/veltrix/agent`
const TRANSCRIPT_FILE = `${STATE_DIR}/transcript.json`
const TRANSCRIPT_VERSION = 1
/** Mirrors the daemon's MAX_PERSISTED so the two views stay the same length. */
const MAX_PERSISTED = 120

function saveTranscript() {
    // History OFF means chats are not written to disk at all: no mirror, and
    // the daemon's session.json (written just before idle) goes too. The live
    // conversation keeps its in-memory context; a restart starts fresh.
    if (!agentConfig.historyEnabled) { clearSessionFiles(); return }
    try {
        GLib.mkdir_with_parents(STATE_DIR, 0o700)
        GLib.file_set_contents_full(TRANSCRIPT_FILE, JSON.stringify({
            version: TRANSCRIPT_VERSION,
            updated: Date.now(),
            transcript: transcript.slice(-MAX_PERSISTED),
        }), GLib.FileSetContentsFlags.CONSISTENT, 0o600)
    } catch (e) {
        // Never fatal — losing the saved copy is worth less than the live one.
        log(`transcript save failed: ${e}`)
    }
}

function loadTranscript() {
    try {
        if (!GLib.file_test(TRANSCRIPT_FILE, GLib.FileTest.EXISTS)) return
        const [ok, bytes] = GLib.file_get_contents(TRANSCRIPT_FILE)
        if (!ok) return
        const data = JSON.parse(new TextDecoder().decode(bytes))
        if (data?.version !== TRANSCRIPT_VERSION || !Array.isArray(data.transcript)) return
        // A turn that was mid-flight when the shell died has no ending. Drop a
        // trailing assistant turn with nothing in it rather than restoring an
        // empty bubble the user would read as the assistant ignoring them.
        const restored: Turn[] = data.transcript
        const last = restored[restored.length - 1]
        if (last?.role === "assistant" && !last.text && !last.error && !last.tools?.length) restored.pop()
        transcript = restored
        log(`transcript restored: ${transcript.length} turns`)
    } catch (e) {
        log(`transcript restore failed: ${e} — starting fresh`)
        transcript = []
    }
}

/**
 * End the persisted session — BOTH halves, including the daemon's.
 *
 * The daemon clears its own `session.json` when it receives `{t:"reset"}`, but it
 * is spawned LAZILY, so "New conversation" on an idle desktop reaches a daemon
 * that is not running: `writeLine` returns false and nothing happens on disk. The
 * next message would then spawn a daemon that restores the very thread the user
 * just discarded — the UI empty and the model still remembering.
 *
 * So the shell, which owns the session LIFECYCLE (it decides when a conversation
 * ends), removes both files; the daemon still owns what goes INSIDE its own.
 * Deleting it under a running daemon is harmless: the reset message it also
 * receives clears the in-memory history, and the next turn rewrites the file.
 */
function clearSessionFiles() {
    for (const path of [TRANSCRIPT_FILE, `${STATE_DIR}/session.json`]) {
        try {
            if (GLib.file_test(path, GLib.FileTest.EXISTS))
                Gio.File.new_for_path(path).delete(null)
        } catch (e) {
            log(`session clear failed for ${path}: ${e}`)
        }
    }
}

// ── Conversation history (the shelf) ─────────────────────────────────────────
// Every chat is filed in conversations/<id>.json (core/AgentHistory.ts) at
// send + at the turn boundary, so New Chat ARCHIVES instead of destroying and
// any old chat reopens with bubbles + model context. The mirrors above stay
// the current conversation's restart path; the record is the durable copy.
const historyStore = new ConversationStore(`${STATE_DIR}/conversations`, undefined, m => log(m))
let historyRecords: ConversationRecord[] = []
let currentConversationId: string | null = null
let currentCreatedAt = 0
let currentTitle = ""

/** The daemon's neutral context, read back from its session.json at the same
 *  turn boundary it wrote it — the snapshot that lets a reopened chat resume
 *  with the model remembering, not just the bubbles repainting. */
function readModelHistory(): unknown[] {
    try {
        const [ok, bytes] = GLib.file_get_contents(`${STATE_DIR}/session.json`)
        if (!ok) return []
        const data = JSON.parse(new TextDecoder().decode(bytes))
        return Array.isArray(data?.history) ? data.history : []
    } catch { return [] }
}

function persistCurrentConversation() {
    if (!agentConfig.historyEnabled) return
    if (!transcript.some(tn => tn.role === "user")) return
    const now = Date.now()
    if (!currentConversationId) {
        currentConversationId = makeConversationId(now, Math.random())
        currentCreatedAt = now
        currentTitle = autoTitle(transcript.find(tn => tn.role === "user")?.text ?? "")
    }
    const existing = historyRecords.find(r => r.id === currentConversationId)
    const modelHistory = readModelHistory()
    const rec: ConversationRecord = {
        version: 1,
        id: currentConversationId,
        title: currentTitle || existing?.title || autoTitle(transcript[0]?.text ?? ""),
        createdAt: currentCreatedAt || existing?.createdAt || now,
        updatedAt: now,
        provider: agentConfig.brainProvider,
        model: agentConfig.brainModel,
        transcript: JSON.parse(JSON.stringify(transcript.slice(-MAX_PERSISTED))),
        // At send-time the daemon has not written this turn yet; keep the
        // previous snapshot rather than filing an emptier context.
        modelHistory: modelHistory.length ? modelHistory : (existing?.modelHistory ?? []),
    }
    if (historyStore.save(rec)) {
        historyRecords = [rec, ...historyRecords.filter(r => r.id !== rec.id)]
        historyStore.setCurrentId(rec.id)
    }
}

/** Point both mirrors at a reopened conversation: transcript for the shell's
 *  restart path, session.json so a not-yet-spawned daemon loads its context
 *  (a running one gets {t:"restore"} instead — see openConversation). */
function writeMirrors(rec: ConversationRecord) {
    try {
        GLib.mkdir_with_parents(STATE_DIR, 0o700)
        if (agentConfig.historyEnabled)
            GLib.file_set_contents_full(TRANSCRIPT_FILE, JSON.stringify({
                version: TRANSCRIPT_VERSION, updated: rec.updatedAt, transcript: rec.transcript,
            }), GLib.FileSetContentsFlags.CONSISTENT, 0o600)
        GLib.file_set_contents_full(`${STATE_DIR}/session.json`, JSON.stringify({
            version: 1, updated: rec.updatedAt, history: rec.modelHistory,
        }), GLib.FileSetContentsFlags.CONSISTENT, 0o600)
    } catch (e) { log(`mirror write failed: ${e}`) }
}

let proc: Gio.Subprocess | null = null
// Typed via InstanceType, not `Gio.DataOutputStream`: the @girs Gio namespace
// exposes these two as values but not as types (unlike Gio.Subprocess), so the
// namespace form fails typecheck. Resolving through the value works everywhere.
let stdin: InstanceType<typeof Gio.DataOutputStream> | null = null

let transcript: Turn[] = []
let busy = false
let agentState: "idle" | "thinking" | "acting" = "idle"
let usage = { input: 0, output: 0, cached: 0 }
let lastError: string | null = null
let cancelling = false      // user pressed cancel → an empty turn is expected, not a fault
// A turn ENDED without the island being able to show it — the desktop was busy
// with another overlay, so expand-on-finish stood down. Without this the answer
// (or the failure) simply never happened as far as the screen was concerned:
// the working pill settled back to the workspace dots and that was all. The
// island's indicator chip wears it as a badge until the island is opened.
let unread: "answer" | "error" | null = null
// What ACTUALLY served the last leg, from the daemon's {t:"brain"} — the
// badge shows this over the configured model, so a Kilo rotation is visible.
let actualBrain: { provider: string; model: string } | null = null
// A brain switch made while a turn runs: its note waits for idle, because
// inserting it after the pending assistant turn would orphan that turn.
let pendingSwitchNote: string | null = null

let turnStartedAt = 0

// ── Confirmation cards + per-session computer-use grant ────────────────────
// The daemon asks before destructive actions and before first computer-use
// without a standing Settings grant ({t:"confirm",id,kind,title,detail});
// the island renders the card, respondConfirm answers. A "grant" approval
// flips the REAL toggles (so helpers/cursor/kill-switch share one grant)
// and remembers which ones it flipped; reset() revokes exactly those.
export interface PendingConfirm { id: string; kind: string; title: string; detail: string }
let pendingConfirm: PendingConfirm | null = null
let grantFlipped: { use: boolean; control: boolean; screenshot: boolean } | null = null
function applySessionGrant() {
    grantFlipped = {
        use: !agentConfig.allowComputerUse,
        control: !agentConfig.allowComputerControl,
        screenshot: !agentConfig.allowScreenshot,
    }
    if (grantFlipped.screenshot) agentConfig.setAllowScreenshot(true)
    if (grantFlipped.control) agentConfig.setAllowComputerControl(true)  // implies use
    else if (grantFlipped.use) agentConfig.setAllowComputerUse(true)
    log(`session grant applied (flipped use=${grantFlipped.use} control=${grantFlipped.control} screenshot=${grantFlipped.screenshot})`)
}
function revokeSessionGrant() {
    if (!grantFlipped) return
    if (grantFlipped.control) agentConfig.setAllowComputerControl(false)
    if (grantFlipped.use) agentConfig.setAllowComputerUse(false)
    if (grantFlipped.screenshot) agentConfig.setAllowScreenshot(false)
    log("session grant revoked")
    grantFlipped = null
}
let prewarmedProc: Gio.Subprocess | null = null   // daemon instance already sent {t:prewarm}

const listeners = new Set<() => void>()
const notify = () => listeners.forEach(fn => fn())

// Delta coalescing: providers can stream many tiny tokens per frame, and
// every notify() re-runs the island's reconcile (label sets + layout). The
// FIRST delta of a burst renders immediately (time-to-first-token is the
// number the user feels); the rest batch into one render per ~32ms. Any
// non-delta event flushes first, so tool chips / errors / idle never paint
// ahead of text that arrived before them.
let deltaFlushTimer = 0
let lastDeltaNotifyAt = 0
function notifyDelta() {
    const now = Date.now()
    if (now - lastDeltaNotifyAt >= 32) {
        lastDeltaNotifyAt = now
        notify()
        return
    }
    if (!deltaFlushTimer) {
        deltaFlushTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 32, () => {
            deltaFlushTimer = 0
            lastDeltaNotifyAt = Date.now()
            notify()
            return GLib.SOURCE_REMOVE
        })
    }
}
function flushDelta() {
    if (!deltaFlushTimer) return
    GLib.source_remove(deltaFlushTimer)
    deltaFlushTimer = 0
    lastDeltaNotifyAt = Date.now()
    notify()
}

// Reading IS opening: the answer is the last thing in the transcript, so there
// is nothing finer to mark read. Cleared here rather than in the island so the
// badge cannot survive a surface that opened by some other route — Super+A,
// IPC, the indicator chip, or expand-on-finish itself.
status.connect("notify::island-mode", () => {
    if (status.island_mode === ISLAND_AGENT) {
        if (unread !== null) { unread = null; notify() }
        agentService.prewarm()
    }
})

// Half of the agent's telemetry (the other half is the daemon's own stderr,
// which lands in the same veltrix-ui.log). Together they make a failed turn
// reconstructible after the fact — see the daemon header for the rules. Never
// log the prompt or the reply, only shape.
const log = (msg: string) => console.log(`[AgentService] ${msg}`)

// End a turn that produced no text with a VISIBLE reason. Called for every
// abnormal end; `expand` pops the island open when the failure happened with it
// closed (a background turn dying invisibly was the worst bug of the first live
// run — see tech-debt #39).
function failTurn(message: string, expand = true) {
    lastError = message
    const a = currentAssistant()
    if (a) a.error = message
    // Same fork as the answer's: pop the island, or leave a mark. `expand:false`
    // means the caller knows the state:idle right behind it will do the popping,
    // so it must not mark here either — that would badge an island about to open.
    if (expand) {
        if (!status.isAnyOverlayOpen) status.island_mode = ISLAND_AGENT
        else unread = "error"
    }
    notify()
}

// Keep a development shell and its action catalogue on the same revision.
function resolveDaemon(): string[] {
    const dev = GLib.canonicalize_filename(`${SHELL_ROOT}/../../bin/veltrix-agent`, null)
    const host = "/usr/lib/veltrix/veltrix-agent"
    if (GLib.file_test(dev, GLib.FileTest.IS_REGULAR) &&
        GLib.file_test(host, GLib.FileTest.IS_EXECUTABLE)) return [host, dev]
    const onPath = GLib.find_program_in_path("veltrix-agent")
    if (onPath) return [onPath]
    if (GLib.file_test(dev, GLib.FileTest.EXISTS)) return ["gjs", "-m", dev]
    return []
}

function readLoop(din: InstanceType<typeof Gio.DataInputStream>) {
    din.read_line_async(GLib.PRIORITY_DEFAULT, null, (src, res) => {
        let line: string | null
        try { [line] = src.read_line_finish_utf8(res) } catch { return }
        if (line === null) return   // daemon closed stdout / exited
        if (line.trim()) {
            try { handleEvent(JSON.parse(line)) } catch (e) { console.error("[AgentService] bad event:", e) }
        }
        readLoop(din)
    })
}

function ensureDaemon(): boolean {
    if (proc) return true
    const argv = resolveDaemon()
    if (!argv.length) {
        lastError = "veltrix-agent not found — re-run install.sh"
        notify()
        return false
    }
    try {
        proc = spawn(argv, Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE)
        log(`spawn: ${argv.join(" ")}`)
        stdin = new Gio.DataOutputStream({ base_stream: proc.get_stdin_pipe()! })
        readLoop(new Gio.DataInputStream({ base_stream: proc.get_stdout_pipe()! }))
        // Detect death → drop refs so the next send respawns (fresh daemon = fresh
        // history; the UI transcript survives, a rare crash just loses model context).
        // stderr is deliberately NOT piped: inherited, it flows to veltrix-ui.log.
        const dead = proc
        proc.wait_async(null, () => {
            // WHY it died, not just that it did: a signal (killed with the shell,
            // OOM, segfault) reads completely differently from a clean exit, and
            // without this the daemon's disappearance left no trace at all.
            const how = dead.get_if_signaled()
                ? `signal ${dead.get_term_sig()}`
                : `exit ${dead.get_exit_status()}`
            log(`daemon gone (${how})${busy ? " MID-TURN" : ""}`)
            proc = null
            stdin = null
            if (busy) {
                busy = false
                agentState = "idle"
                failTurn(t("island.agent.error.died"))
            }
        })
        return true
    } catch (e) {
        lastError = String((e as any)?.message ?? e)
        log(`spawn failed: ${lastError}`)
        proc = null
        stdin = null
        notify()
        return false
    }
}

/** @returns false if the daemon could not be written to (caller must surface it). */
function writeLine(obj: unknown): boolean {
    if (!stdin) return false
    try {
        stdin.put_string(JSON.stringify(obj) + "\n", null)
        stdin.flush(null)
        return true
    } catch (e) {
        log(`write failed: ${e}`)
        return false
    }
}

// Append to the assistant Turn opened by send() — one assistant Turn per user
// turn, accumulating its streamed text and tool chips.
function currentAssistant(): Turn | null {
    const last = transcript[transcript.length - 1]
    return last?.role === "assistant" ? last : null
}

function handleEvent(ev: any) {
    if (ev?.t !== "delta") flushDelta()
    switch (ev?.t) {
        case "state":
            agentState = ev.s
            if (ev.s === "idle") {
                busy = false
                // Last line of defence against a silent turn: the daemon promises
                // text OR an error before going idle, but if it ever goes idle with
                // neither (a protocol gap, a future backend), say so rather than
                // leaving an empty bubble. Cancelled turns are the user's own doing
                // and stay quiet.
                const a = currentAssistant()
                if (a && !a.text && !a.error && !a.tools.length && !a.stopped && !cancelling)
                    a.error = t("island.agent.error.empty")
                const cancelledThisTurn = cancelling
                cancelling = false
                // `text` is the answer and `interim` the narration, logged apart:
                // the ratio between them is the whole reason this split exists, and
                // a single total hid it for as long as it was one string.
                const interimChars = a?.tools.reduce((n, tc) => n + (tc.interim?.length ?? 0), 0) ?? 0
                log(`turn end: ${Math.round((Date.now() - turnStartedAt))}ms text=${a?.text.length ?? 0}c interim=${interimChars}c tools=${a?.tools.length ?? 0}${a?.error ? " ERROR" : ""}`)
                // Same boundary the daemon writes its own half on, so the two
                // files always describe the same conversation.
                if (pendingSwitchNote) {
                    transcript.push({ role: "system", text: pendingSwitchNote, tools: [] })
                    pendingSwitchNote = null
                }
                saveTranscript()
                persistCurrentConversation()
                // Expand-on-finish: work may have run with the island closed
                // (background). If the desktop is otherwise idle, pop the answer
                // open. Never steal from another open overlay (CC/Prism/…) or
                // re-open while already showing (island already counts as open).
                // When we DON'T pop, the turn still has to have visibly happened:
                // mark it unread so the island's chip badges it. A cancelled turn
                // is the user's own doing and is not news. An error already marked
                // itself in failTurn, and stays an error — it is the more
                // consequential of the two.
                if (!status.isAnyOverlayOpen) status.island_mode = ISLAND_AGENT
                else if (!cancelledThisTurn && unread !== "error") unread = a?.error ? "error" : "answer"
            } else {
                busy = true
            }
            notify()
            break
        case "delta": {
            // After STOP, late deltas from the dying stream are dropped —
            // the partial the user saw when they pressed it is the record.
            if (cancelling) break
            const a = currentAssistant()
            if (a) a.text += ev.text ?? ""
            notifyDelta()
            break
        }
        case "stopped": {
            const a = currentAssistant()
            if (a) a.stopped = true
            notify()
            break
        }
        case "tool": {
            const a = currentAssistant()
            // Text still unclaimed at the moment a call starts was the reason for
            // it, so it moves onto the chip and stops being the answer. `text` is
            // therefore always "what is currently the final word" — correct at
            // every instant of the stream, not only at the end.
            if (a) {
                const interim = a.text.trim()
                if (interim) a.text = ""
                a.tools.push({ id: ev.id, name: ev.name, summary: ev.summary, interim: interim || undefined })
            }
            log(`tool: ${ev.summary ?? ev.name}`)
            notify()
            break
        }
        case "toolresult": {
            const a = currentAssistant()
            const tool = (ev.id ? a?.tools.find(tc => tc.id === ev.id) : undefined)
                ?? a?.tools[a.tools.length - 1]
            if (tool) { tool.ok = ev.ok; tool.resultSummary = ev.summary }
            notify()
            break
        }
        case "brain":
            if (typeof ev.provider === "string" && typeof ev.model === "string") {
                actualBrain = { provider: ev.provider, model: ev.model }
                log(`brain: ${ev.provider} · ${ev.model}`)
            }
            notify()
            break
        case "confirm": {
            pendingConfirm = { id: String(ev.id || ""), kind: String(ev.kind || "action"),
                title: String(ev.title || ""), detail: String(ev.detail || "") }
            log(`confirm requested: ${pendingConfirm.kind} ${pendingConfirm.title}`)
            // A card nobody can see is a hang: surface the island.
            if (!status.isAnyOverlayOpen) status.island_mode = ISLAND_AGENT
            notify()
            break
        }
        case "done":
            usage.input += ev.usage?.input ?? 0
            usage.output += ev.usage?.output ?? 0
            // Prompt tokens the provider served from cache — a SUBSET of input,
            // not an extra. Surfaced separately because it is the difference
            // between "this conversation is getting expensive" and "most of it
            // is being re-read cheaply".
            usage.cached += ev.usage?.cached ?? 0
            notify()
            break
        case "error": {
            // Always its own line in the bubble: an error that arrives AFTER some
            // text used to vanish (only empty turns were filled), which reads as
            // "it answered fine" when it did not.
            const message = ev.message ?? "Something went wrong."
            log(`error: ${message}`)
            // While busy, the state:idle that follows does the expanding; if the
            // error arrives after it (the daemon's outer catch), expand here.
            failTurn(message, !busy)
            break
        }
    }
}

export const agentService = {
    get transcript(): Turn[] { return transcript },
    get busy(): boolean { return busy },
    get state() { return agentState },
    get usage() { return usage },
    get lastError(): string | null { return lastError },

    /** Whether a provider is configured (Settings → AI) — drives the empty state. */
    configured(): boolean { return agentConfig.brainProvider !== "" },

    /** The active brain id ("kilo" | "ollama" | "" = off), for the panel's
     *  privacy line: the user should always be able to see where words go. */
    get provider(): string { return agentConfig.brainProvider },
    get mode() { return agentConfig.brainMode },
    /** Model that actually served the last leg ("" before the first turn
     *  on the current provider — a stale actual must not outlive a switch). */
    get actualModel(): string {
        return actualBrain?.provider === agentConfig.brainProvider ? actualBrain.model : ""
    },
    /** "Cloud · Kilo · <model>" / "Local · Ollama · <model>" — always shown. */
    get badge(): string {
        return brainBadge(agentConfig.brainProvider, agentConfig.brainModel,
            agentService.actualModel, agentConfig.brainEndpoint)
    },
    /** One-tap Local/Cloud switch; context + transcript are kept. */
    switchMode(mode: "local" | "cloud") { agentConfig.setBrainMode(mode) },
    get model(): string { return agentConfig.brainModel },
    get endpoint(): string { return agentConfig.brainEndpoint },
    /** True between STOP and the daemon's idle — the button reads Stopping… */
    get stopping(): boolean { return cancelling && busy },

    /** Turn the Assistant on with the free default brain (empty-state button).
     *  Explicit user action only — this is the consent the default relies on
     *  for installs that had it off; fresh installs default to Kilo. */
    enable() { agentConfig.setBrainProvider("kilo"); notify(); agentService.prewarm() },

    /** Spawn + warm the daemon ahead of the first ask (login idle, island
     *  open, enable): gjs start, toolset IPC and keyring load then happen
     *  before the user types, not inside their first turn's wait. No
     *  provider request is made — Off/unconfigured never spawns at all. */
    prewarm() {
        if (busy || !agentService.configured()) return
        if (!ensureDaemon() || !proc || prewarmedProc === proc) return
        prewarmedProc = proc
        writeLine({ t: "prewarm" })
    },

    /** A finished turn the island never got to show, or null. `"error"` outranks
     *  `"answer"`: a turn that failed silently is the one worth interrupting for.
     *  Cleared by opening the island. */
    get unread(): "answer" | "error" | null { return unread },
    get pendingConfirm(): PendingConfirm | null { return pendingConfirm },

    /** Answer the confirmation card. Grant approvals flip the real toggles
     *  BEFORE replying, so the daemon's verification read sees them. */
    respondConfirm(ok: boolean) {
        const c = pendingConfirm
        if (!c) return
        pendingConfirm = null
        if (ok && c.kind === "grant") applySessionGrant()
        log(`confirm ${c.kind} → ${ok ? "approved" : "declined"}`)
        writeLine({ t: "confirmResult", id: c.id, ok })
        notify()
    },

    send(text: string) {
        const msg = text.trim()
        if (!msg || busy) return
        // Both turns go in BEFORE the daemon is touched: a failure to spawn (or to
        // write) then has a bubble to paint itself into. The old order returned
        // early on spawn failure, leaving the user staring at nothing.
        transcript.push({ role: "user", text: msg, tools: [] })
        transcript.push({ role: "assistant", text: "", tools: [] })
        // File it NOW (title from this first message on a new chat): a crash
        // mid-turn keeps the question in History instead of losing the chat.
        persistCurrentConversation()
        lastError = null
        cancelling = false
        turnStartedAt = Date.now()
        log(`turn start: ${msg.length} chars, transcript=${transcript.length}`)
        if (!ensureDaemon()) { failTurn(lastError ?? t("island.agent.error.died"), false); return }
        busy = true
        agentState = "thinking"
        if (!writeLine({ t: "user", text: msg })) {
            busy = false
            agentState = "idle"
            failTurn(t("island.agent.error.died"), false)
            return
        }
        notify()
    },

    /** STOP: abort the stream / kill the tool subprocess NOW. The partial
     *  answer stays and is marked stopped immediately; the daemon confirms
     *  with {t:"stopped"} + idle, which returns the UI to ready. */
    cancel() {
        if (pendingConfirm) { pendingConfirm = null; notify() }  // daemon denies it on cancel
        if (!busy || cancelling) return
        log("cancel requested")
        cancelling = true
        const a = currentAssistant()
        if (a) a.stopped = true
        writeLine({ t: "cancel" })
        notify()
    },

    /** New Chat: the current conversation is FILED in History first (it is
     *  already saved at every turn boundary; this catches a mid-flight one),
     *  then a fresh chat starts. Nothing is destroyed — delete is explicit,
     *  in the history list. `reset` is the old name for the same door. */
    newChat() {
        revokeSessionGrant()   // per-session grant ends with the conversation
        pendingConfirm = null
        persistCurrentConversation()
        log(`new chat: ${transcript.length} turns filed${currentConversationId ? ` as ${currentConversationId}` : ""}`)
        transcript = []
        currentConversationId = null
        currentCreatedAt = 0
        currentTitle = ""
        historyStore.setCurrentId(null)
        usage = { input: 0, output: 0, cached: 0 }
        lastError = null
        cancelling = false
        pendingSwitchNote = null
        clearSessionFiles()
        writeLine({ t: "reset" })
        notify()
    },

    reset() { agentService.newChat() },

    // ── History ──────────────────────────────────────────────────────────
    get currentConversationId(): string | null { return currentConversationId },
    get historyEnabled(): boolean { return agentConfig.historyEnabled },

    /** Summaries for the list, newest first; `query` searches title/content. */
    conversations(query = ""): ConversationSummary[] {
        return searchRecords(historyRecords, query).map(summarize)
    },

    /** Re-read the shelf from disk (history pane opening; another shell
     *  instance or a hand-restored backup shows up). */
    refreshHistory() {
        historyRecords = historyStore.loadAll().records
        notify()
    },

    /** Open an old conversation: bubbles repaint AND the model gets its
     *  context back ({t:"restore"} to a running daemon; session.json for one
     *  not yet spawned). Refused mid-turn — STOP first. */
    openConversation(id: string): boolean {
        if (busy || id === currentConversationId) return id === currentConversationId
        persistCurrentConversation()
        const rec = historyRecords.find(r => r.id === id)
            ?? historyStore.loadAll().records.find(r => r.id === id)
        if (!rec) return false
        transcript = JSON.parse(JSON.stringify(rec.transcript))
        currentConversationId = rec.id
        currentCreatedAt = rec.createdAt
        currentTitle = rec.title
        historyStore.setCurrentId(rec.id)
        usage = { input: 0, output: 0, cached: 0 }
        lastError = null
        cancelling = false
        writeMirrors(rec)
        // Running daemon: hand it the context directly. Not running: the
        // session.json mirror above is what its loadSession() will read.
        if (proc) writeLine({ t: "restore", history: rec.modelHistory })
        log(`history: opened ${rec.id} (${rec.transcript.length} turns, ${rec.modelHistory.length} context entries)`)
        notify()
        return true
    },

    renameConversation(id: string, title: string): boolean {
        const clean = title.replace(/\s+/g, " ").trim().slice(0, 120)
        const rec = historyRecords.find(r => r.id === id)
        if (!clean || !rec) return false
        rec.title = clean
        if (id === currentConversationId) currentTitle = clean
        const ok = historyStore.save(rec)
        if (ok) notify()
        return ok
    },

    /** Delete ONE conversation for real (its file is unlinked). Deleting the
     *  open one also ends it live — the model must not keep remembering a
     *  chat the user just erased. */
    deleteConversation(id: string) {
        if (busy && id === currentConversationId) return
        historyStore.remove(id)
        historyRecords = historyRecords.filter(r => r.id !== id)
        if (id === currentConversationId) {
            transcript = []
            currentConversationId = null
            currentCreatedAt = 0
            currentTitle = ""
            usage = { input: 0, output: 0, cached: 0 }
            clearSessionFiles()
            writeLine({ t: "reset" })
        }
        log(`history: deleted ${id}`)
        notify()
    },

    /** Erase the whole shelf + the live chat. The UI confirms first. */
    clearHistory() {
        if (busy) return
        historyStore.clearAll()
        historyRecords = []
        transcript = []
        currentConversationId = null
        currentCreatedAt = 0
        currentTitle = ""
        usage = { input: 0, output: 0, cached: 0 }
        clearSessionFiles()
        writeLine({ t: "reset" })
        log("history: cleared all")
        notify()
    },

    subscribe(fn: () => void): () => void {
        listeners.add(fn)
        return () => listeners.delete(fn)
    },
}

/** Boot restore: the shelf first, then the live chat. The `current` pointer
 *  names the open conversation; without one, a legacy single-session
 *  transcript (pre-History build) is MIGRATED into the shelf — adopted as a
 *  record with its model context — never dropped. Corrupt files quarantine
 *  inside loadAll/loadTranscript; the Assistant always starts. */
function loadHistoryAndSession() {
    historyRecords = historyStore.loadAll().records
    if (!agentConfig.historyEnabled) {
        // Off = nothing restored, mirrors erased; the shelf itself stays
        // listable/deletable until the user clears it.
        clearSessionFiles()
        log(`history: off (${historyRecords.length} saved chats kept on shelf)`)
        return
    }
    const pointer = historyStore.currentId()
    const open = pointer ? historyRecords.find(r => r.id === pointer) : undefined
    if (open) {
        transcript = JSON.parse(JSON.stringify(open.transcript))
        currentConversationId = open.id
        currentCreatedAt = open.createdAt
        currentTitle = open.title
        log(`history: restored open conversation ${open.id} (${transcript.length} turns, ${historyRecords.length} on shelf)`)
        return
    }
    loadTranscript()
    if (transcript.some(tn => tn.role === "user")) {
        // Migration / crash-between-writes: file the live chat so it joins
        // the shelf instead of being the one chat History cannot see.
        persistCurrentConversation()
        log(`history: migrated live session into shelf (${historyRecords.length} chats)`)
    }
}

// Brain-switch note: ANY provider change (toggle here, picker in Settings)
// drops a small system line into a live conversation — "Switched to Local ·
// Ollama · x" — so the transcript itself records who said what. The daemon
// re-reads the provider per turn over its provider-neutral history, so the
// next reply comes from the new brain WITH the full context. First load and
// empty transcripts stay silent (nothing was switched mid-conversation).
{
    let prevProvider = agentConfig.brainProvider
    let prevModel = agentConfig.brainModel
    agentConfig.onChange(() => {
        const provider = agentConfig.brainProvider
        const model = agentConfig.brainModel
        if (provider === prevProvider && model === prevModel) return
        const hadBrain = prevProvider !== ""
        prevProvider = provider
        prevModel = model
        if (actualBrain && (actualBrain.provider !== provider || model !== actualBrain.model)) actualBrain = null
        if (!hadBrain || !provider || transcript.length === 0) { notify(); return }
        const note = `Switched to ${agentService.badge}`
        if (busy) pendingSwitchNote = note
        else {
            transcript.push({ role: "system", text: note, tools: [] })
            saveTranscript()
        }
        log(note)
        notify()
    })
}

// At the BOTTOM on purpose: `log`, `transcript` and the rest are `const`/`let`
// bindings above, so calling this any earlier in the module hits their temporal
// dead zone. The island reads `agentService.transcript` when it first renders,
// which is well after module evaluation, so the restored conversation is already
// there.
loadHistoryAndSession()

// Prewarm once the desktop has settled after login (2.5s: past the bar/dock
// first paint, long before a human summons the Assistant and types). The
// daemon then idles as one small gjs; the first ask skips cold start.
GLib.timeout_add(GLib.PRIORITY_LOW, 2500, () => {
    agentService.prewarm()
    return GLib.SOURCE_REMOVE
})

export default agentService
