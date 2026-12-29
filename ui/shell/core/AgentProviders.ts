// The built-in Assistant's PROVIDER registry — the user-facing vocabulary of
// the brain picker (Settings → AI). Picking a provider here makes it the
// MAIN AI; Kilo free stays the default so the Assistant works with no key.
//
//   - "kilo" (DEFAULT): Kilo Gateway free models. Keyless, no account, $0.
//     Prompts + tool results go to api.kilo.ai and its upstream free-model
//     providers (which may log/train on them); free pools are shared daily
//     caps, so the daemon ROTATES across direct free models on 429/422.
//     An optional keyring key buys the user's own limits.
//   - "openai" / "anthropic" / "gemini" / "openrouter" / "groq": the user's
//     own API key (login keyring ONLY, attribute provider=<id>), pinned
//     vendor endpoint, their account, their bill. Anthropic and Gemini use
//     their NATIVE wire (Messages / generateContent) because that is where
//     thinking budgets live; the rest speak OpenAI-compatible chat.
//   - "custom": any OpenAI-compatible server the user names (base URL +
//     key + model). The one editable endpoint — validated https (or
//     loopback http for a local server), no embedded credentials.
//   - "ollama": local, private, nothing leaves, works offline.
//   - "" (Off): no brain, no network calls at all.
//
// KEEP IN SYNC with bin/veltrix-agent's provider table + effort rules: the
// daemon re-derives everything from org.veltrix.ai per turn; this file is
// what the picker offers and what Settings validates against.
export type AgentBackend = "openai" | "anthropic" | "gemini"
export type EffortLevel = "" | "low" | "medium" | "high" | "max"

export interface AgentProvider {
    /** Stable id. Persisted in org.veltrix.ai; also the keyring attribute. */
    id: string
    /** Brand name for labels/privacy lines (not translated). */
    name: string
    /** Wire protocol the daemon speaks to it. */
    backend: AgentBackend
    /** Base URL. Fixed per provider; "" for custom (user-supplied). */
    endpoint: string
    /** Host shown in the privacy line. */
    host: string
    /** Local runtime: no key, nothing leaves the machine. */
    local?: boolean
    /** Free cloud brain: works keyless; an optional keyring key raises limits. */
    freeCloud?: boolean
    /** A keyring key is required before a turn can run. */
    keyRequired?: boolean
    /** User supplies the base URL (custom only). */
    customEndpoint?: boolean
    /** Where to get a key, shown as a hint (never fetched). */
    keyHint?: string
}

/** Free models the daemon rotates across when no model is typed. Mirror of
 *  KILO_FREE_MODELS in bin/veltrix-agent — display/catalog use only. */
export const KILO_FREE_MODELS = [
    "nvidia/nemotron-3.5-lightning:free",
    "upstage/solar-mini-4-5-free",
    "recursive/flint-v1.1:free",
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
    "prime-intellect/intellect-4:free",
]

export const AGENT_PROVIDERS: AgentProvider[] = [
    { id: "kilo", name: "Kilo", backend: "openai", endpoint: "https://api.kilo.ai/api/gateway", host: "api.kilo.ai", freeCloud: true },
    { id: "openai", name: "OpenAI", backend: "openai", endpoint: "https://api.openai.com/v1", host: "api.openai.com", keyRequired: true, keyHint: "platform.openai.com → API keys" },
    { id: "anthropic", name: "Anthropic", backend: "anthropic", endpoint: "https://api.anthropic.com/v1", host: "api.anthropic.com", keyRequired: true, keyHint: "console.anthropic.com → API keys" },
    { id: "gemini", name: "Google Gemini", backend: "gemini", endpoint: "https://generativelanguage.googleapis.com/v1beta", host: "generativelanguage.googleapis.com", keyRequired: true, keyHint: "aistudio.google.com → Get API key" },
    { id: "openrouter", name: "OpenRouter", backend: "openai", endpoint: "https://openrouter.ai/api/v1", host: "openrouter.ai", keyRequired: true, keyHint: "openrouter.ai → Keys" },
    { id: "groq", name: "Groq", backend: "openai", endpoint: "https://api.groq.com/openai/v1", host: "api.groq.com", keyRequired: true, keyHint: "console.groq.com → API Keys" },
    { id: "custom", name: "Custom", backend: "openai", endpoint: "", host: "", customEndpoint: true, keyHint: "Any OpenAI-compatible server" },
    { id: "ollama", name: "Ollama", backend: "openai", endpoint: "http://localhost:11434/v1", host: "localhost", local: true },
]

export const DEFAULT_PROVIDER = "kilo"

export function providerById(id: string): AgentProvider | null {
    return AGENT_PROVIDERS.find(p => p.id === id) ?? null
}

/** Honest per-provider privacy line, shared by Settings and the island. */
export function providerPrivacy(id: string, endpoint = ""): string {
    const p = providerById(id)
    if (!p) return ""
    if (p.local) return "Runs on this machine only. Nothing leaves it, and it works offline once a model is pulled."
    if (p.freeCloud) return "Messages and tool results are sent to Kilo Gateway (api.kilo.ai) and its free-model providers, which may log them. No account, no key needed, $0 — limits are shared."
    if (p.customEndpoint) {
        const host = endpoint.replace(/^https?:\/\//, "").split("/")[0]
        return host
            ? `Messages and tool results are sent to your custom server (${host}) under your key. Its privacy rules are that server's, not Veltrix's.`
            : "Messages and tool results are sent to the custom server you enter, under your key. Its privacy rules are that server's, not Veltrix's."
    }
    return `Messages and tool results are sent to ${p.name} (${p.host}) under your API key and billed to your account. ${p.name}'s privacy policy applies.`
}

/** Validate a custom base URL. Returns "" when usable, else plain words.
 *  https anywhere; plain http only to loopback (a local server). No
 *  embedded credentials, query or fragment — the key travels in a header,
 *  never in a URL that could land in a log. */
export function customEndpointProblem(raw: string): string {
    const url = raw.trim().replace(/\/+$/, "")
    if (!url) return "Enter the server's base URL, e.g. https://api.example.com/v1"
    const m = /^(https?):\/\/([^/?#@\s]+)(\/[^\s?#]*)?$/.exec(url)
    if (!m) return "That doesn't look like a base URL. Use https://host/v1 with no key or query in it."
    const host = m[2].replace(/:\d+$/, "").toLowerCase()
    const loopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]"
    if (m[1] === "http" && !loopback)
        return "Plain http would send your key and messages unencrypted. Use https, or http only for a server on this machine (localhost)."
    return ""
}

// ── Effort (reasoning) support ──────────────────────────────────────────────
// One vocabulary (low/medium/high/max) mapped per wire by the daemon:
// reasoning_effort (OpenAI/Groq/custom), reasoning.effort (OpenRouter),
// thinking.budget_tokens (Anthropic), thinkingConfig.thinkingBudget
// (Gemini). Support is model-shaped, so this is a heuristic over the model
// id — deliberately conservative: an unsupported knob is disabled with a
// note rather than sent and 400ing the turn. KEEP IN SYNC with
// effortPayload() in bin/veltrix-agent.
export interface EffortSupport {
    supported: boolean
    /** Plain-words note shown under the control either way. */
    note: string
}

export function effortSupport(providerId: string, model: string): EffortSupport {
    const m = model.trim().toLowerCase()
    switch (providerId) {
        case "anthropic":
            return /claude/.test(m) || !m
                ? { supported: true, note: "Sets Claude's thinking budget (low ≈ 2k tokens, max ≈ 32k). Higher thinks longer and costs more." }
                : { supported: false, note: "Effort needs a Claude model — this model id doesn't look like one." }
        case "gemini":
            return /gemini-(2\.5|3)/.test(m) || !m
                ? { supported: true, note: "Sets Gemini's thinking budget (low ≈ 1k tokens, max ≈ 24k). Higher thinks longer and costs more." }
                : { supported: false, note: "Effort needs a Gemini 2.5 or newer model." }
        case "openai":
            return /^(gpt-5|o[134])/.test(m)
                ? { supported: true, note: "Sets reasoning effort. Higher thinks longer and costs more; max maps to the highest level this API accepts." }
                : { supported: false, note: m ? "This model doesn't take a reasoning-effort setting (GPT-5 and o-series models do)." : "Pick a GPT-5 or o-series model to unlock effort." }
        case "openrouter":
            return m
                ? { supported: true, note: "Sent as OpenRouter reasoning effort. Models without reasoning ignore it." }
                : { supported: false, note: "Pick a model first — effort is remembered per model." }
        case "groq":
            return /(gpt-oss|qwen3)/.test(m)
                ? { supported: true, note: "Sets reasoning effort on Groq's reasoning models. Higher thinks longer." }
                : { supported: false, note: m ? "This Groq model doesn't take reasoning effort (gpt-oss and Qwen3 models do)." : "Pick a gpt-oss or Qwen3 model to unlock effort." }
        case "custom":
            return { supported: true, note: "Sent as reasoning_effort, the OpenAI-compatible field. A server that doesn't know it may reject the request — set Default if yours does." }
        case "kilo":
            return { supported: false, note: "Kilo's free models don't take an effort setting. Add your own provider key above for effort control." }
        case "ollama":
            return { supported: false, note: "Local Ollama models don't take an effort setting here." }
        default:
            return { supported: false, note: "" }
    }
}

// ── Local vs Cloud: the mode the user actually thinks in ────────────────────
// Providers are the detail; the first question is always "is this running on
// my machine or somebody else's?" Local = Ollama (or a custom server on
// loopback); Cloud = every pinned vendor + Kilo + a remote custom server;
// Off = no brain. The toggle in the Assistant header and Settings → AI both
// drive setBrainMode() (AgentConfig), which restores the last cloud provider
// instead of resetting to Kilo — switching to Local to try a model must not
// lose the Anthropic key setup you switch back to.
export type BrainMode = "local" | "cloud" | "off"

export function isLoopbackEndpoint(url: string): boolean {
    const host = (/^https?:\/\/(\[[^\]]+\]|[^/:]+)/.exec(url || "") || [])[1] || ""
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1"
}

export function brainMode(providerId: string, endpoint = ""): BrainMode {
    const p = providerById(providerId)
    if (!p) return "off"
    if (p.local) return "local"
    if (p.customEndpoint && isLoopbackEndpoint(endpoint)) return "local"
    return "cloud"
}

/** Provider a mode switch lands on: Local is always Ollama; Cloud restores
 *  the last cloud provider (Kilo free until the user picks another). */
export function modeSwitchTarget(mode: "local" | "cloud", lastCloudProvider: string): string {
    if (mode === "local") return "ollama"
    const p = providerById(lastCloudProvider)
    return p && !p.local ? p.id : DEFAULT_PROVIDER
}

/**
 * The always-visible badge: "Cloud · Kilo · <model>" / "Local · Ollama ·
 * <model>". `actualModel` is what the daemon reports actually served the
 * last leg (bin/veltrix-agent {t:"brain"}), so a Kilo 429 rotation shows the
 * model that answered, not the one that refused. Before any turn, an
 * automatic model is named honestly instead of guessed: Kilo rotates its
 * free pool, Ollama auto-picks the first installed model.
 */
export function brainBadge(providerId: string, model: string, actualModel = "", endpoint = ""): string {
    const p = providerById(providerId)
    if (!p) return "Off · no AI running"
    const mode = brainMode(providerId, endpoint) === "local" ? "Local" : "Cloud"
    const shown = actualModel || model.trim()
        || (p.freeCloud ? "free pool (rotates)" : p.local ? "automatic (first installed)" : "no model picked yet")
    return `${mode} · ${p.name} · ${shown}`
}

/** One privacy line under the toggle, per mode. Short on purpose: the long
 *  per-provider version is providerPrivacy() in Settings. */
export function modePrivacyLine(providerId: string, endpoint = ""): string {
    const p = providerById(providerId)
    if (!p) return "Off — the Assistant makes no network calls."
    if (brainMode(providerId, endpoint) === "local")
        return "Local — nothing leaves this machine."
    return `Cloud — your prompts go to ${p.name}${p.host ? ` (${p.host})` : ""}.`
}

/** Ollama setup help, shown instead of a dead end when it is absent or has
 *  no models. Arch commands (Veltrix's platform); copy-paste ready. */
export const OLLAMA_INSTALL_CMD = "sudo pacman -S ollama && sudo systemctl enable --now ollama"
export const OLLAMA_PULL_CMD = "ollama pull llama3.2:3b"
export const OLLAMA_SPEED_NOTE =
    "Local is private and works offline, but slower — on this machine's integrated graphics a small model (3B) answers in seconds, a big one can take a minute. Cloud is faster and smarter; your prompts leave the machine."

/** Parse an Ollama model list in either shape: native /api/tags
 *  ({models:[{name}]}) or OpenAI-compatible /v1/models ({data:[{id}]}).
 *  Embedding/audio models are not chat brains and are dropped. */
export function parseOllamaModels(json: string): string[] {
    try {
        const body = JSON.parse(json)
        const rows = Array.isArray(body?.models) ? body.models
            : Array.isArray(body?.data) ? body.data : []
        const out: string[] = []
        for (const r of rows) {
            const id = typeof r?.name === "string" ? r.name
                : typeof r?.id === "string" ? r.id : ""
            if (id && !/(embed|whisper|tts|audio|image)/i.test(id) && !out.includes(id))
                out.push(id)
        }
        return out
    } catch { return [] }
}
