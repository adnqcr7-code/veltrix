import GLib from "gi://GLib"
import Gio from "gi://Gio"

// Conversation HISTORY for the built-in Assistant — every chat, kept locally,
// reopenable. The single rolling session (transcript.json + the daemon's
// session.json, see AgentService) still exists as the CURRENT conversation's
// mirror; this store is the shelf it sits on.
//
// Layout, under the same state dir the session already uses
// (~/.local/state/veltrix/agent — NOT ~/.config/veltrix, which is a git repo;
// see AgentService's STATE_DIR comment):
//
//   conversations/            0700
//     <id>.json               0600, one whole conversation per file
//     current                 0600, the id of the open conversation
//
// One file per conversation, deliberately: delete is a real unlink of that
// chat's bytes (not a rewrite that leaves them in a bigger file's slack),
// a corrupt file quarantines alone, and there is no index to desync — the
// list IS the directory. Writes are atomic (file_set_contents_full CONSISTENT
// = temp + fsync + rename) at 0600. Nothing here ever leaves the machine:
// no sync, no telemetry, the only reader is this shell.
//
// A record carries BOTH halves of a chat: `transcript` (the bubbles + tool
// chips the user saw) and `modelHistory` (the daemon's neutral context,
// snapshotted from session.json at the turn boundary), so reopening restores
// what the user reads AND what the model remembers.

export interface HistoryToolCall {
    id?: string
    name: string
    summary: string
    ok?: boolean
    resultSummary?: string
    interim?: string
}
export interface HistoryTurn {
    role: "user" | "assistant"
    text: string
    tools: HistoryToolCall[]
    error?: string
    stopped?: boolean
}

export interface ConversationRecord {
    version: 1
    id: string
    title: string
    createdAt: number
    updatedAt: number
    provider: string
    model: string
    transcript: HistoryTurn[]
    /** The daemon's neutral history entries, opaque to the shell. */
    modelHistory: unknown[]
}

export interface ConversationSummary {
    id: string
    title: string
    createdAt: number
    updatedAt: number
    provider: string
    model: string
    preview: string
    turnCount: number
}

export const HISTORY_VERSION = 1
/** Mirrors AgentService/daemon MAX_PERSISTED: the shelf never holds more of a
 *  chat than the live session would have kept. */
export const MAX_HISTORY_TURNS = 120
const ID_RE = /^[a-z0-9][a-z0-9-]{0,80}$/

export function makeConversationId(now: number, rand: number): string {
    // Time-ordered + random suffix: sortable in a directory listing, unique
    // across two chats started in the same millisecond.
    return `${now.toString(36)}-${Math.floor(rand * 0xffffffff).toString(36)}`
}

/** Title from the first user message: first line, whitespace folded, cut at a
 *  word boundary. Never empty — an untitled chat is unfindable in the list. */
export function autoTitle(firstMessage: string): string {
    const line = firstMessage.split("\n").map(s => s.trim()).find(Boolean) ?? ""
    const folded = line.replace(/\s+/g, " ").trim()
    if (!folded) return "New conversation"
    if (folded.length <= 56) return folded
    const cut = folded.slice(0, 56)
    const atWord = cut.lastIndexOf(" ")
    return `${(atWord > 24 ? cut.slice(0, atWord) : cut).trimEnd()}…`
}

export type RelativeGroup = "today" | "yesterday" | "week" | "month" | "older"

/** Calendar-day grouping (Today / Yesterday / Previous 7 days / …), the way
 *  macOS lists group — a chat from 23:50 last night is Yesterday at 00:10,
 *  not "20 minutes ago" filed under Today. */
export function relativeGroup(ts: number, now: number): RelativeGroup {
    const day = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() }
    const diffDays = Math.round((day(now) - day(ts)) / 86_400_000)
    if (diffDays <= 0) return "today"
    if (diffDays === 1) return "yesterday"
    if (diffDays <= 7) return "week"
    if (diffDays <= 30) return "month"
    return "older"
}

function sanitizeTurn(raw: any): HistoryTurn | null {
    if (!raw || (raw.role !== "user" && raw.role !== "assistant")) return null
    const tools: HistoryToolCall[] = Array.isArray(raw.tools)
        ? raw.tools.filter((tc: any) => tc && typeof tc.name === "string").map((tc: any) => ({
            id: typeof tc.id === "string" ? tc.id : undefined,
            name: tc.name,
            summary: typeof tc.summary === "string" ? tc.summary : tc.name,
            ok: typeof tc.ok === "boolean" ? tc.ok : undefined,
            resultSummary: typeof tc.resultSummary === "string" ? tc.resultSummary : undefined,
            interim: typeof tc.interim === "string" ? tc.interim : undefined,
        }))
        : []
    return {
        role: raw.role,
        text: typeof raw.text === "string" ? raw.text : "",
        tools,
        error: typeof raw.error === "string" ? raw.error : undefined,
        stopped: raw.stopped === true ? true : undefined,
    }
}

/** Parse + validate one record. Anything malformed returns null — the caller
 *  quarantines the file instead of crashing the Assistant on a bad byte. */
export function validateRecord(raw: unknown): ConversationRecord | null {
    const r = raw as any
    if (!r || typeof r !== "object") return null
    if (r.version !== HISTORY_VERSION) return null
    if (typeof r.id !== "string" || !ID_RE.test(r.id)) return null
    if (!Array.isArray(r.transcript)) return null
    const transcript = r.transcript.map(sanitizeTurn).filter(Boolean) as HistoryTurn[]
    // A trailing empty assistant turn is a turn that was mid-flight when the
    // shell died; restoring it paints an empty bubble (AgentService's rule).
    const last = transcript[transcript.length - 1]
    if (last?.role === "assistant" && !last.text && !last.error && !last.tools.length) transcript.pop()
    const createdAt = typeof r.createdAt === "number" && r.createdAt > 0 ? r.createdAt : Date.now()
    return {
        version: HISTORY_VERSION,
        id: r.id,
        title: typeof r.title === "string" && r.title.trim() ? r.title : autoTitle(transcript.find(tn => tn.role === "user")?.text ?? ""),
        createdAt,
        updatedAt: typeof r.updatedAt === "number" && r.updatedAt > 0 ? r.updatedAt : createdAt,
        provider: typeof r.provider === "string" ? r.provider : "",
        model: typeof r.model === "string" ? r.model : "",
        transcript: transcript.slice(-MAX_HISTORY_TURNS),
        modelHistory: Array.isArray(r.modelHistory) ? r.modelHistory.slice(-MAX_HISTORY_TURNS) : [],
    }
}

export function summarize(rec: ConversationRecord): ConversationSummary {
    const firstAssistant = rec.transcript.find(tn => tn.role === "assistant" && tn.text)
    const lastUser = [...rec.transcript].reverse().find(tn => tn.role === "user")
    return {
        id: rec.id, title: rec.title, createdAt: rec.createdAt, updatedAt: rec.updatedAt,
        provider: rec.provider, model: rec.model,
        preview: (firstAssistant?.text ?? lastUser?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
        turnCount: rec.transcript.filter(tn => tn.role === "user").length,
    }
}

/** Search title + every message + tool summaries, case-insensitive, all
 *  whitespace-separated terms must hit somewhere in the chat. */
export function searchRecords(records: ConversationRecord[], query: string): ConversationRecord[] {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    const sorted = [...records].sort((a, b) => b.updatedAt - a.updatedAt)
    if (!terms.length) return sorted
    return sorted.filter(rec => {
        const hay = [
            rec.title, rec.provider, rec.model,
            ...rec.transcript.flatMap(tn => [tn.text, ...tn.tools.map(tc => `${tc.name} ${tc.summary}`)]),
        ].join("\n").toLowerCase()
        return terms.every(term => hay.includes(term))
    })
}

// ── IO ───────────────────────────────────────────────────────────────────────
// Injected so the probe can drive the whole store against a temp dir (and a
// fake that fails) without a desktop. The default is GLib/Gio.

export interface HistoryIO {
    mkdir(dir: string): void
    list(dir: string): string[]
    read(path: string): string | null
    /** Atomic + 0600. */
    write(path: string, contents: string): void
    remove(path: string): void
    rename(from: string, to: string): void
    exists(path: string): boolean
}

export const glibHistoryIO: HistoryIO = {
    mkdir(dir) { GLib.mkdir_with_parents(dir, 0o700) },
    list(dir) {
        const out: string[] = []
        try {
            const en = Gio.File.new_for_path(dir).enumerate_children(
                "standard::name", Gio.FileQueryInfoFlags.NONE, null)
            let info: ReturnType<typeof en.next_file>
            while ((info = en.next_file(null)) !== null) out.push(info.get_name())
            en.close(null)
        } catch { /* no dir yet = no history */ }
        return out
    },
    read(path) {
        try {
            const [ok, bytes] = GLib.file_get_contents(path)
            return ok ? new TextDecoder().decode(bytes) : null
        } catch { return null }
    },
    write(path, contents) {
        // CONSISTENT = write temp in the same dir, fsync, rename over; the
        // mode lands on the temp BEFORE the rename, so the file is never
        // briefly world-readable and a crash never leaves a torn record.
        GLib.file_set_contents_full(path, contents, GLib.FileSetContentsFlags.CONSISTENT, 0o600)
    },
    remove(path) {
        try { Gio.File.new_for_path(path).delete(null) } catch { /* already gone */ }
    },
    rename(from, to) {
        Gio.File.new_for_path(from).move(
            Gio.File.new_for_path(to), Gio.FileCopyFlags.OVERWRITE, null, null)
    },
    exists(path) { return GLib.file_test(path, GLib.FileTest.EXISTS) },
}

export class ConversationStore {
    constructor(
        private dir: string,
        private io: HistoryIO = glibHistoryIO,
        private log: (msg: string) => void = () => {},
    ) {}

    private pathFor(id: string) { return `${this.dir}/${id}.json` }
    private get pointerPath() { return `${this.dir}/current` }

    /** Every readable conversation, newest first. A corrupt/foreign file is
     *  quarantined (`<name>.corrupt-<ts>`, bytes kept for the user to inspect)
     *  and skipped — history must never take the Assistant down with it. */
    loadAll(): { records: ConversationRecord[]; quarantined: string[] } {
        const records: ConversationRecord[] = []
        const quarantined: string[] = []
        for (const name of this.io.list(this.dir)) {
            if (!name.endsWith(".json")) continue
            const path = `${this.dir}/${name}`
            let rec: ConversationRecord | null = null
            try {
                const text = this.io.read(path)
                if (text !== null) rec = validateRecord(JSON.parse(text))
            } catch { rec = null }
            if (rec && `${rec.id}.json` === name) { records.push(rec); continue }
            const aside = `${path}.corrupt-${Date.now()}`
            try { this.io.rename(path, aside); quarantined.push(aside) }
            catch (e) { this.log(`history quarantine failed for ${name}: ${e}`) }
            this.log(`history: quarantined unreadable ${name}`)
        }
        records.sort((a, b) => b.updatedAt - a.updatedAt)
        return { records, quarantined }
    }

    save(rec: ConversationRecord): boolean {
        try {
            this.io.mkdir(this.dir)
            const bounded: ConversationRecord = {
                ...rec,
                transcript: rec.transcript.slice(-MAX_HISTORY_TURNS),
                modelHistory: rec.modelHistory.slice(-MAX_HISTORY_TURNS),
            }
            this.io.write(this.pathFor(rec.id), JSON.stringify(bounded))
            return true
        } catch (e) {
            // Never fatal: a chat that cannot be filed is still a chat.
            this.log(`history save failed: ${e}`)
            return false
        }
    }

    /** Real delete: the file (the chat's only copy) is unlinked. */
    remove(id: string): void {
        if (!ID_RE.test(id)) return
        this.io.remove(this.pathFor(id))
        if (this.currentId() === id) this.setCurrentId(null)
    }

    clearAll(): void {
        for (const name of this.io.list(this.dir))
            if (name.endsWith(".json")) this.io.remove(`${this.dir}/${name}`)
        this.setCurrentId(null)
    }

    currentId(): string | null {
        const text = this.io.read(this.pointerPath)?.trim()
        return text && ID_RE.test(text) ? text : null
    }

    setCurrentId(id: string | null): void {
        try {
            if (id === null) { this.io.remove(this.pointerPath); return }
            this.io.mkdir(this.dir)
            this.io.write(this.pointerPath, id)
        } catch (e) { this.log(`history pointer write failed: ${e}`) }
    }
}
