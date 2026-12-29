import Gio from "gi://Gio"
import { AgentProvider, customEndpointProblem } from "./AgentProviders"
import { spawn } from "../../lib/process"

// Model CATALOG + connection test — asks the provider which models it
// actually offers, so the model field can be picked from a list instead of
// typed from memory, and "Test connection" can prove a key works without
// spending a token (GET /models is free on every provider here).
//
// Transport is `curl` in a subprocess, the same house pattern bin/veltrix-agent
// uses for SSE: no new dependency, and the shell never blocks.
//
// The key, when one is needed, is read from the login keyring by the caller
// (Settings → AI) and passed in transiently: it goes into a curl header
// argument for this one request and is never logged, stored or echoed.
// Pinned providers are only ever asked at their pinned host; custom is
// asked at the user's validated URL (same rule the daemon enforces).

/** Ids that are clearly not chat models. Best-effort and deliberately shallow:
 *  only drops the obvious, and anything it fails to drop is still selectable
 *  rather than hidden. Never filter so hard that a valid model disappears. */
const NON_CHAT = /(embed|whisper|tts|audio|speech|image|dall-?e|moderation|rerank|vision-encoder|aqa|imagen|veo)/i

function parseModels(json: string): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    try {
        const body = JSON.parse(json)
        // OpenAI/Anthropic answer `{ data: [ { id }, … ] }`; Gemini answers
        // `{ models: [ { name: "models/…" }, … ] }`. Accept both shapes.
        const rows = Array.isArray(body?.data) ? body.data
            : Array.isArray(body?.models) ? body.models
            : []
        for (const r of rows) {
            const raw = typeof r?.id === "string" ? r.id
                : typeof r?.name === "string" ? r.name
                : ""
            const id = raw.replace(/^models\//, "")
            if (!id || seen.has(id) || NON_CHAT.test(id)) continue
            // Gemini rows say what they can do; keep only generateContent.
            if (Array.isArray(r?.supportedGenerationMethods)
                && !r.supportedGenerationMethods.includes("generateContent")) continue
            seen.add(id)
            out.push(id)
        }
    } catch {
        return []
    }
    return out.sort()
}

export interface CatalogResult {
    models: string[]
    /** Populated when the catalog could not be read — shown to the user as-is. */
    error: string
    /** HTTP status when one was received (0 = no answer). */
    httpCode: number
}

/** The /models URL + auth headers for a provider. Null + problem when the
 *  endpoint itself is not askable (custom URL missing/invalid, unpinned). */
function catalogRequest(p: AgentProvider, endpoint: string, key: string | null):
    { url: string; headers: string[] } | { problem: string } {
    const base = endpoint.replace(/\/+$/, "")
    if (p.customEndpoint) {
        const problem = customEndpointProblem(base)
        if (problem) return { problem }
    } else {
        // Pinned-host guard, mirroring bin/veltrix-agent: the provider's own
        // host (or loopback for Ollama) — a stored endpoint pointing
        // elsewhere is refused instead of asked, key and all.
        const host = (/^https?:\/\/([^/:]+)/.exec(base) || [])[1] || ""
        const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1"
        if (host !== p.host && !(p.local && loopback))
            return { problem: `refusing unpinned endpoint ${host || base}` }
    }
    const headers: string[] = []
    if (p.backend === "anthropic") {
        if (key) headers.push("-H", `x-api-key: ${key}`)
        headers.push("-H", "anthropic-version: 2023-06-01")
    } else if (p.backend === "gemini") {
        if (key) headers.push("-H", `x-goog-api-key: ${key}`)
    } else if (key) {
        headers.push("-H", `Authorization: Bearer ${key}`)
    }
    return { url: `${base}/models`, headers }
}

/**
 * Fetch the provider's model list. Never throws and never blocks: a failure
 * comes back as `error` and the caller keeps its free-text field, which stays
 * the source of truth.
 */
export function fetchModels(
    p: AgentProvider,
    endpoint: string,
    key: string | null,
    done: (r: CatalogResult) => void,
): void {
    const req = catalogRequest(p, endpoint, key)
    if ("problem" in req) { done({ models: [], error: req.problem, httpCode: 0 }); return }
    // --fail-with-body keeps the provider's explanation; the -w marker on
    // stderr carries the HTTP status so 401 (bad key) reads differently
    // from 404 (no catalog) and from silence (offline).
    const argv = ["curl", "-sS", "--fail-with-body", "--max-time", "15",
        "-w", "%{stderr}veltrix-http:%{http_code}", ...req.headers, req.url]
    let proc: Gio.Subprocess
    try {
        proc = spawn(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE)
    } catch (e) {
        done({ models: [], error: String(e), httpCode: 0 })
        return
    }
    proc.communicate_utf8_async(null, null, (_s: any, res: any) => {
        let out = "", err = ""
        try {
            const [, stdout, stderr] = proc.communicate_utf8_finish(res)
            out = stdout ?? ""
            err = stderr ?? ""
        } catch (e) {
            done({ models: [], error: String(e), httpCode: 0 })
            return
        }
        const httpCode = parseInt((/veltrix-http:(\d+)/.exec(err) || [])[1] || "0", 10)
        const models = parseModels(out)
        if (models.length) { done({ models, error: "", httpCode }); return }
        let msg = err.replace(/veltrix-http:\d+/, "").trim()
        try {
            const body = JSON.parse(out)
            msg = body?.error?.message || body?.message || msg
        } catch {}
        done({ models: [], error: msg || "no models returned", httpCode })
    })
}

/** Plain-words verdict for Test connection, from a catalog fetch. */
export function testVerdict(p: AgentProvider, model: string, hasKey: boolean, r: CatalogResult): string {
    if (r.models.length) {
        const picked = model.trim()
        if (picked && !r.models.includes(picked))
            return `Connected to ${p.name} — the key works and ${r.models.length} models are available, but "${picked}" isn't one of them. Pick from Find models or check the spelling.`
        return `Connected to ${p.name}${hasKey ? " — your key works" : ""}. ${r.models.length} model${r.models.length === 1 ? "" : "s"} available${picked ? `, including ${picked}` : ""}.`
    }
    if (r.httpCode === 401 || r.httpCode === 403)
        return `${p.name} rejected the key (HTTP ${r.httpCode}). Check it was copied whole, or make a new one${p.keyHint ? ` (${p.keyHint})` : ""}.`
    if (r.httpCode === 404)
        return p.customEndpoint
            ? "The server answered but has no /models list (HTTP 404). It may still chat — type the model id yourself and send a message to check."
            : `${p.name} answered 404 for its model list — unexpected. ${r.error}`
    if (r.httpCode === 429)
        return `${p.name} is rate-limiting this key right now (HTTP 429). The key itself was accepted; wait a bit and test again.`
    if (r.httpCode === 0)
        return p.local
            ? "Ollama isn't answering on this machine. Start it with `sudo systemctl enable --now ollama`, then test again."
            : `Couldn't reach ${p.name} at all — you look offline, or the network is blocking it. (${r.error})`
    return `${p.name} answered HTTP ${r.httpCode}: ${r.error}`
}
