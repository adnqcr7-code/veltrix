// WebSearch — the ONE door every web link/search in the shell opens
// through (Spotlight's web row, notification links, the Wi-Fi captive
// check, any AI "open in browser" action). Pure resolution lives in
// web-search-logic.ts; this file reads the machine and launches.
//
// Detection, in order:
//   browser — Settings override → `xdg-settings get default-web-browser`
//             (async, cached) → mimeapps.list x-scheme-handler/http(s)
//             → GIO's default for http. No browser at all → xdg-open.
//   engine  — Settings picker → the browser's own prefs (Chromium-family
//             Preferences default_search_provider_data, Firefox prefs.js;
//             ONLY the search-provider keys, never history) → the
//             browser's shipped default (Helium→DuckDuckGo, Chrome→
//             Google, Brave→Brave Search, Firefox→Google, Edge→Bing)
//             → DuckDuckGo fallback.
// Settings live in GSettings org.veltrix.search, so the separate Settings
// process and the shell hear each other's changes immediately (dconf).

import GLib from "gi://GLib"
import Gio from "gi://Gio"
import { defineSettings } from "./configFile"
import { execAsync, spawn } from "../../lib/process"
import {
    engineFromChromiumPreferences, engineFromFirefoxPrefs, parseMimeappsDefaultBrowser,
    resolveWebSearch, type BrowserRef, type ResolvedWebSearch, type SearchEngine,
    type WebSearchEngineSetting,
} from "./web-search-logic"

export type { BrowserRef, ResolvedWebSearch, WebSearchEngineSetting }
export { SEARCH_ENGINES, validSearchTemplate } from "./web-search-logic"

const store = defineSettings("search", {
    webSearchEngine: "auto" as WebSearchEngineSetting,
    webSearchCustomUrl: "",
    webBrowserOverride: "",
})

export const webSearchSettings = {
    get engine(): WebSearchEngineSetting { return store.get("webSearchEngine") },
    get customUrl(): string { return store.get("webSearchCustomUrl") },
    get browserOverride(): string { return store.get("webBrowserOverride") },
    setEngine(v: WebSearchEngineSetting) { store.set("webSearchEngine", v) },
    setCustomUrl(v: string) { store.set("webSearchCustomUrl", v.trim()) },
    setBrowserOverride(desktopId: string) { store.set("webBrowserOverride", desktopId) },
    onChange(cb: () => void): () => void { return store.subscribeAll(cb) },
}

// ── Installed / default browser ──────────────────────────────────────────────

export function installedBrowsers(): BrowserRef[] {
    const seen = new Set<string>()
    const out: BrowserRef[] = []
    try {
        for (const app of Gio.AppInfo.get_all_for_type("x-scheme-handler/http") ?? []) {
            const id = app.get_id()
            const name = app.get_name()
            if (!id || !name || seen.has(id)) continue
            seen.add(id)
            out.push({ id, name })
        }
    } catch (e) { console.error("[WebSearch] listing browsers:", e) }
    return out.sort((a, b) => a.name.localeCompare(b.name))
}

function browserById(id: string): BrowserRef | null {
    if (!id) return null
    const want = id.endsWith(".desktop") ? id : `${id}.desktop`
    const hit = installedBrowsers().find(b => b.id === want || b.id === id)
    if (hit) return hit
    try {
        const app = Gio.DesktopAppInfo.new(want)
        if (app) return { id: app.get_id() ?? want, name: app.get_name() ?? want.replace(/\.desktop$/, "") }
    } catch { /* not installed */ }
    return null
}

function readTextFile(path: string, maxBytes = 8 * 1024 * 1024): string | null {
    try {
        const file = Gio.File.new_for_path(path)
        const info = file.query_info("standard::size", Gio.FileQueryInfoFlags.NONE, null)
        if (info.get_size() > maxBytes) return null
        const [ok, bytes] = GLib.file_get_contents(path)
        return ok ? new TextDecoder().decode(bytes) : null
    } catch { return null }
}

function mimeappsDefaultId(): string | null {
    const dirs = [
        GLib.get_user_config_dir(),
        ...GLib.get_system_config_dirs(),
        GLib.build_filenamev([GLib.get_home_dir(), ".local", "share", "applications"]),
    ]
    for (const dir of dirs) {
        const text = readTextFile(GLib.build_filenamev([dir, "mimeapps.list"]), 256 * 1024)
        const id = text ? parseMimeappsDefaultBrowser(text) : null
        if (id) return id
    }
    return null
}

// xdg-settings is the canonical reporter of the default browser, but it is
// a subprocess: ask async, cache the answer, never block a keystroke on it.
// mimeapps.list (what xdg-settings itself reads) covers the first paint.
let xdgSettingsId: string | null = null
let xdgSettingsAt = 0
function refreshXdgSettings() {
    const now = Date.now()
    if (now - xdgSettingsAt < 30_000) return
    xdgSettingsAt = now
    execAsync(["xdg-settings", "get", "default-web-browser"], { timeoutMs: 2000 })
        .then(out => {
            const id = out.trim().split(/\s+/)[0] ?? ""
            if (id && id !== xdgSettingsId) { xdgSettingsId = id; cache = null }
        })
        .catch(() => { /* xdg-utils absent: mimeapps/GIO already answered */ })
}

export function systemDefaultBrowser(): BrowserRef | null {
    refreshXdgSettings()
    for (const id of [xdgSettingsId, mimeappsDefaultId()]) {
        const hit = id ? browserById(id) : null
        if (hit) return hit
    }
    try {
        const app = Gio.AppInfo.get_default_for_type("x-scheme-handler/http", true)
        if (app?.get_id() && app.get_name()) return { id: app.get_id()!, name: app.get_name()! }
    } catch { /* no handler registered */ }
    return null
}

export function effectiveBrowser(): BrowserRef | null {
    const override = webSearchSettings.browserOverride
    if (override) {
        const hit = browserById(override)
        if (hit) return hit   // a stale override (browser uninstalled) falls back, never breaks links
    }
    return systemDefaultBrowser()
}

// ── The browser's own search engine, from its prefs ─────────────────────────

const CHROMIUM_CONFIG_DIRS: [RegExp, string[]][] = [
    [/helium/, ["helium", "Helium"]],
    [/brave/, ["BraveSoftware/Brave-Browser"]],
    [/edge/, ["microsoft-edge"]],
    [/vivaldi/, ["vivaldi"]],
    [/opera/, ["opera"]],
    [/chrome/, ["google-chrome"]],
    [/chromium/, ["chromium"]],
]
const FIREFOX_DIRS: [RegExp, string[]][] = [
    [/librewolf/, [".librewolf"]],
    [/zen/, [".zen"]],
    [/waterfox/, [".waterfox"]],
    [/firefox/, [".mozilla/firefox", ".config/mozilla/firefox"]],
]

function chromiumEngine(browser: BrowserRef): SearchEngine | null {
    const key = `${browser.id} ${browser.name}`.toLowerCase()
    for (const [match, dirs] of CHROMIUM_CONFIG_DIRS) {
        if (!match.test(key)) continue
        for (const dir of dirs) {
            const base = GLib.build_filenamev([GLib.get_user_config_dir(), dir])
            // Default profile first, then any Profile N — first readable
            // provider wins; profiles are the user's, not history.
            const profiles = ["Default"]
            try {
                const en = Gio.File.new_for_path(base).enumerate_children(
                    "standard::name,standard::type", Gio.FileQueryInfoFlags.NONE, null)
                let info: any
                while ((info = en.next_file(null)) !== null) {
                    const name = info.get_name()
                    if (/^Profile \d+$/.test(name)) profiles.push(name)
                }
            } catch { /* config dir absent */ }
            for (const profile of profiles) {
                const text = readTextFile(GLib.build_filenamev([base, profile, "Preferences"]))
                const engine = text ? engineFromChromiumPreferences(text) : null
                if (engine) return engine
            }
        }
    }
    return null
}

function firefoxEngine(browser: BrowserRef): SearchEngine | null {
    const key = `${browser.id} ${browser.name}`.toLowerCase()
    for (const [match, dirs] of FIREFOX_DIRS) {
        if (!match.test(key)) continue
        for (const dir of dirs) {
            const base = GLib.build_filenamev([GLib.get_home_dir(), dir])
            const ini = readTextFile(GLib.build_filenamev([base, "profiles.ini"]), 256 * 1024)
            const paths: string[] = []
            if (ini) {
                // Default profile first: the [Install…] Default=, then any Path=.
                const def = ini.match(/^Default=(.+)$/m)?.[1]?.trim()
                if (def) paths.push(def)
                for (const m of ini.matchAll(/^Path=(.+)$/gm)) paths.push(m[1].trim())
            }
            for (const p of [...new Set(paths)]) {
                const profileDir = GLib.path_is_absolute(p) ? p : GLib.build_filenamev([base, p])
                const text = readTextFile(GLib.build_filenamev([profileDir, "prefs.js"]), 4 * 1024 * 1024)
                const engine = text ? engineFromFirefoxPrefs(text) : null
                if (engine) return engine
            }
        }
    }
    return null
}

export function detectedBrowserEngine(browser: BrowserRef | null): SearchEngine | null {
    if (!browser) return null
    return chromiumEngine(browser) ?? firefoxEngine(browser)
}

// ── Resolve + open ───────────────────────────────────────────────────────────

// Prism rebuilds its rows per keystroke; detection reads files. Cache the
// inputs briefly, and drop the cache the instant a setting changes so
// Settings → Spotlight is immediate.
let cache: { at: number; browser: BrowserRef | null; detected: SearchEngine | null } | null = null
store.subscribeAll(() => { cache = null })

function inputs(): { browser: BrowserRef | null; detected: SearchEngine | null } {
    if (cache && Date.now() - cache.at < 2000) return cache
    const browser = effectiveBrowser()
    cache = { at: Date.now(), browser, detected: detectedBrowserEngine(browser) }
    return cache
}

/** What Spotlight's web row will do for `query` — label and URL together,
 *  so the row can never promise one engine and open another. */
export function resolveSpotlightWebSearch(query: string): ResolvedWebSearch {
    const { browser, detected } = inputs()
    return resolveWebSearch({
        query,
        engineSetting: webSearchSettings.engine,
        customTemplate: webSearchSettings.customUrl,
        browser,
        detectedEngine: detected,
    })
}

function launchInBrowser(browser: BrowserRef | null, url: string) {
    // gtk-launch through spawn(): the desktop entry's Exec (field codes,
    // flatpak wrapping) is honoured and the child never inherits our
    // GTK_THEME=Empty (commandment 11). No known browser → xdg-open, the
    // system handler, as the last resort.
    // Flatpak browsers: gtk-launch's D-Bus activation dies silently for
    // them (AppService.getLaunchCommand) — `flatpak run <id> <url>` instead.
    let flatpakId: string | null = null
    try { flatpakId = browser ? Gio.DesktopAppInfo.new(browser.id)?.get_string("X-Flatpak") ?? null : null } catch { /* not keyfile-backed */ }
    const argv = flatpakId ? ["flatpak", "run", flatpakId, url]
        : browser ? ["gtk-launch", browser.id, url] : ["xdg-open", url]
    try { spawn(argv) } catch (e) {
        console.error(`[WebSearch] ${argv[0]} failed, falling back to xdg-open:`, e)
        try { spawn(["xdg-open", url]) } catch (e2) { console.error("[WebSearch] xdg-open failed:", e2) }
    }
}

/** Open an http(s) URL in the effective browser. The shared helper for
 *  every web link the shell opens — nothing else may hardcode a browser
 *  or xdg-open a web URL. Non-web schemes are refused. */
export function openUrl(url: string): boolean {
    if (!/^https?:\/\/[^\s]+$/i.test(url.trim())) {
        console.error(`[WebSearch] refusing non-web URL: ${url}`)
        return false
    }
    launchInBrowser(effectiveBrowser(), url.trim())
    return true
}

/** Search the web for `query`: resolved engine, effective browser. */
export function openWebSearch(query: string): ResolvedWebSearch {
    const resolved = resolveSpotlightWebSearch(query)
    launchInBrowser(resolved.browser, resolved.url)
    return resolved
}
