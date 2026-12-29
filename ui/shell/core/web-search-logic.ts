// web-search-logic — which browser a web search opens in, and which engine
// it asks. Pure functions, no GI, so scripts/dev/web-search-probe.ts can
// drive every branch headless. core/WebSearch.ts is the face that reads the
// real machine (mimeapps.list, browser prefs, GSettings) and launches.
//
// The rule (owner, 2026-12-28): Spotlight's web row follows the browser the
// user actually chose as their default, and that browser's own default
// search engine where it can be read. DuckDuckGo is ONLY the fallback when
// neither a browser nor an engine can be detected — it used to be hardcoded
// for everyone, which sent a Helium/Chrome/Firefox user to an engine they
// never picked.

export type WebSearchEngineSetting =
    | "auto" | "duckduckgo" | "google" | "bing" | "brave" | "startpage" | "custom"

export interface SearchEngine {
    /** Stable id, or "custom" for a user/browser-supplied template. */
    id: string
    name: string
    /** URL template; `{query}` (or `%s`) is replaced with the encoded query. */
    template: string
}

export const SEARCH_ENGINES: Record<Exclude<WebSearchEngineSetting, "auto" | "custom">, SearchEngine> = {
    duckduckgo: { id: "duckduckgo", name: "DuckDuckGo", template: "https://duckduckgo.com/?q={query}" },
    google:     { id: "google",     name: "Google",     template: "https://www.google.com/search?q={query}" },
    bing:       { id: "bing",       name: "Bing",       template: "https://www.bing.com/search?q={query}" },
    brave:      { id: "brave",      name: "Brave Search", template: "https://search.brave.com/search?q={query}" },
    startpage:  { id: "startpage",  name: "Startpage",  template: "https://www.startpage.com/sp/search?query={query}" },
}

export const FALLBACK_ENGINE = SEARCH_ENGINES.duckduckgo

/** A custom template is usable only as an http(s) URL carrying the query.
 *  Anything else (no placeholder, a javascript:/file: scheme, junk) is
 *  refused here so no caller can turn a settings string into a launch. */
export function validSearchTemplate(raw: string): string | null {
    const t = (raw ?? "").trim()
    if (!t || !(t.includes("{query}") || t.includes("%s"))) return null
    if (!/^https?:\/\/[^\s]+$/i.test(t)) return null
    return t
}

export function buildSearchUrl(engine: SearchEngine, query: string): string {
    const q = encodeURIComponent(query.trim())
    return engine.template.split("{query}").join(q).split("%s").join(q)
}

/** Name/URL a browser reports for its engine → one of ours, when it is one.
 *  Matching is on the host first (unambiguous), then the display name. */
export function engineFromNameOrUrl(name: string, url: string): SearchEngine | null {
    const u = (url ?? "").toLowerCase()
    const n = (name ?? "").trim().toLowerCase()
    if (u.includes("duckduckgo.com") || n === "duckduckgo") return SEARCH_ENGINES.duckduckgo
    if (u.includes("search.brave.com") || n.startsWith("brave")) return SEARCH_ENGINES.brave
    if (u.includes("startpage.com") || n === "startpage") return SEARCH_ENGINES.startpage
    if (u.includes("bing.com") || n === "bing") return SEARCH_ENGINES.bing
    if (/(^|\.)google\./.test(u) || n === "google") return SEARCH_ENGINES.google
    // A real engine we don't carry (Kagi, Ecosia, Qwant…): keep the browser's
    // own template — Chromium writes {searchTerms}, we write {query}.
    const template = validSearchTemplate((url ?? "").split("{searchTerms}").join("{query}"))
    if (template && name.trim()) return { id: "custom", name: name.trim(), template }
    return null
}

/** The engine a browser ships with, for when its prefs can't be read.
 *  Only mappings that are the browser's documented default; an unknown
 *  browser returns null and the caller falls back — guessing an engine
 *  for a browser we don't know is how the old hardcode happened. */
export function knownEngineForBrowser(browserIdOrName: string): SearchEngine | null {
    const id = (browserIdOrName ?? "").toLowerCase()
    if (/helium/.test(id)) return SEARCH_ENGINES.duckduckgo
    if (/brave/.test(id)) return SEARCH_ENGINES.brave
    if (/edge|microsoft-edge/.test(id)) return SEARCH_ENGINES.bing
    if (/chrome|chromium|vivaldi|opera|arc/.test(id)) return SEARCH_ENGINES.google
    // Firefox's shipped default is Google in most regions (it varies; the
    // prefs read in WebSearch.ts wins whenever the profile is readable).
    if (/firefox|librewolf|waterfox|zen/.test(id)) return SEARCH_ENGINES.google
    if (/epiphany|gnome.*web|falkon|qutebrowser|nyxt|mullvad|tor.?browser/.test(id)) return SEARCH_ENGINES.duckduckgo
    return null
}

/** `[Default Applications]` x-scheme-handler/http(s) from a mimeapps.list.
 *  Returns the desktop id (`helium.desktop`), first listed wins, http
 *  before https. `[Added Associations]` is NOT a default and is ignored. */
export function parseMimeappsDefaultBrowser(text: string): string | null {
    let section = ""
    const found: Record<string, string> = {}
    for (const rawLine of (text ?? "").split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith("#")) continue
        const sec = line.match(/^\[(.+)\]$/)
        if (sec) { section = sec[1].trim().toLowerCase(); continue }
        if (section !== "default applications") continue
        const eq = line.indexOf("=")
        if (eq < 0) continue
        const key = line.slice(0, eq).trim().toLowerCase()
        if (key !== "x-scheme-handler/http" && key !== "x-scheme-handler/https") continue
        const first = line.slice(eq + 1).split(";").map(s => s.trim()).filter(Boolean)[0]
        if (first && !found[key]) found[key] = first
    }
    return found["x-scheme-handler/http"] ?? found["x-scheme-handler/https"] ?? null
}

/** Chromium-family `Preferences` JSON → its default search provider.
 *  Reads ONLY default_search_provider_data — never history/session keys. */
export function engineFromChromiumPreferences(jsonText: string): SearchEngine | null {
    try {
        const prefs = JSON.parse(jsonText)
        const data = prefs?.default_search_provider_data?.template_url_data
            ?? prefs?.default_search_provider
        if (!data) return null
        const name = String(data.short_name ?? data.name ?? "")
        const url = String(data.url ?? data.search_url ?? "")
        if (!name && !url) return null
        return engineFromNameOrUrl(name, url)
    } catch { return null }
}

/** Firefox-family `prefs.js` → the chosen engine name, when recorded.
 *  (Modern Firefox keeps the live choice in a compressed search.json;
 *  prefs.js still carries it on many profiles. Absent → known mapping.) */
export function engineFromFirefoxPrefs(text: string): SearchEngine | null {
    for (const key of ["browser.search.defaultenginename", "browser.search.selectedEngine"]) {
        const m = (text ?? "").match(new RegExp(
            `user_pref\\(\\s*"${key.split(".").join("\\.")}"\\s*,\\s*"([^"]+)"\\s*\\)`))
        if (m) {
            const engine = engineFromNameOrUrl(m[1], "")
            if (engine) return engine
        }
    }
    return null
}

export interface BrowserRef { id: string; name: string }

export interface ResolvedWebSearch {
    url: string
    engine: SearchEngine
    /** Where the engine came from — for the honest row + the probe. */
    engineSource: "setting" | "custom-setting" | "browser-prefs" | "browser-default" | "fallback"
    browser: BrowserRef | null
    browserName: string
}

/**
 * The one resolution every web search goes through.
 * Precedence: explicit Settings engine (incl. a valid custom template)
 * → the browser's own configured engine → that browser's shipped default
 * → DuckDuckGo fallback. An invalid custom template falls through to
 * auto rather than breaking search.
 */
export function resolveWebSearch(opts: {
    query: string
    engineSetting: WebSearchEngineSetting | string
    customTemplate?: string
    browser: BrowserRef | null
    /** Engine read from the browser's own prefs, when readable. */
    detectedEngine?: SearchEngine | null
}): ResolvedWebSearch {
    const { browser } = opts
    const browserName = browser?.name || "your default browser"
    let engine: SearchEngine
    let engineSource: ResolvedWebSearch["engineSource"]

    const setting = opts.engineSetting as WebSearchEngineSetting
    if (setting === "custom") {
        const template = validSearchTemplate(opts.customTemplate ?? "")
        if (template) {
            engine = { id: "custom", name: "Custom search", template }
            engineSource = "custom-setting"
        } else {
            engine = opts.detectedEngine ?? knownEngineForBrowser(browser?.id ?? browser?.name ?? "") ?? FALLBACK_ENGINE
            engineSource = opts.detectedEngine ? "browser-prefs"
                : engine === FALLBACK_ENGINE ? "fallback" : "browser-default"
        }
    } else if (setting !== "auto" && SEARCH_ENGINES[setting as keyof typeof SEARCH_ENGINES]) {
        engine = SEARCH_ENGINES[setting as keyof typeof SEARCH_ENGINES]
        engineSource = "setting"
    } else if (opts.detectedEngine) {
        engine = opts.detectedEngine
        engineSource = "browser-prefs"
    } else {
        const known = browser ? knownEngineForBrowser(`${browser.id} ${browser.name}`) : null
        engine = known ?? FALLBACK_ENGINE
        engineSource = known ? "browser-default" : "fallback"
    }
    return { url: buildSearchUrl(engine, opts.query), engine, engineSource, browser, browserName }
}
