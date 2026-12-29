// web-search-probe — Spotlight web search follows the user's browser.
//
//   scripts/dev/web-search-probe.sh
//
// The .sh builds a fixture machine (fake HOME: mimeapps.list naming
// Helium, a Helium profile whose Preferences choose Google, stub
// gtk-launch/xdg-open/xdg-settings recording argv) and runs this twice:
// once on that machine, once on an empty one (the DuckDuckGo fallback).
// Nothing here touches the real desktop, browser, or settings.

import GLib from "gi://GLib"
import {
    openUrl, openWebSearch, resolveSpotlightWebSearch, webSearchSettings,
} from "../../ui/shell/core/WebSearch"
import {
    parseMimeappsDefaultBrowser, resolveWebSearch,
} from "../../ui/shell/core/web-search-logic"

let failures = 0
const assert = (cond: boolean, label: string) => {
    console.log(`${cond ? "ok  " : "FAIL"} ${label}`)
    if (!cond) failures++
}
const record = (): string => {
    try {
        const [ok, bytes] = GLib.file_get_contents(GLib.getenv("RECORD")!)
        return ok ? new TextDecoder().decode(bytes) : ""
    } catch { return "" }
}

// Pure-logic branches the fixture can't reach in one machine.
assert(parseMimeappsDefaultBrowser(
    "[Added Associations]\nx-scheme-handler/http=firefox.desktop;\n" +
    "[Default Applications]\nx-scheme-handler/https=brave.desktop;\n") === "brave.desktop",
    "mimeapps: Added Associations is not a default; https used when http absent")
assert(resolveWebSearch({ query: "a b", engineSetting: "auto", browser: { id: "firefox.desktop", name: "Firefox" } })
    .engine.name === "Google", "known mapping: Firefox → Google")
assert(resolveWebSearch({ query: "a b", engineSetting: "auto", browser: { id: "brave.desktop", name: "Brave" } })
    .url === "https://search.brave.com/search?q=a%20b", "known mapping: Brave → Brave Search")
assert(resolveWebSearch({ query: "x", engineSetting: "custom", customTemplate: "javascript:alert({query})", browser: null })
    .engine.name === "DuckDuckGo", "invalid custom template refused, falls back")

const mode = GLib.getenv("MODE") ?? "fixture"
const loop = GLib.MainLoop.new(null, false)
const later = (ms: number, fn: () => void) =>
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { fn(); return GLib.SOURCE_REMOVE })

if (mode === "fallback") {
    const r = resolveSpotlightWebSearch("hello world")
    assert(r.engine.name === "DuckDuckGo" && r.engineSource === "fallback",
        `no browser detectable → DuckDuckGo fallback (got ${r.engine.name}/${r.engineSource})`)
    assert(r.browser === null, "no browser invented")
    openWebSearch("hello world")
    later(400, () => {
        assert(record().includes("xdg-open https://duckduckgo.com/?q=hello%20world"),
            `fallback opens via xdg-open (record: ${record().trim()})`)
        console.log(failures ? `RESULT FAIL (${failures})` : "RESULT PASS")
        loop.quit()
    })
} else {
    // Fixture: default browser Helium (mimeapps + xdg-settings), its
    // Preferences choose Google — prefs must beat Helium's shipped DDG.
    const r = resolveSpotlightWebSearch("hello world")
    assert(r.browser?.name === "Helium", `default browser detected: ${r.browser?.name}`)
    assert(r.engine.name === "Google" && r.engineSource === "browser-prefs",
        `engine from Helium prefs: ${r.engine.name}/${r.engineSource}`)
    assert(r.url === "https://www.google.com/search?q=hello%20world", `url: ${r.url}`)
    openWebSearch("hello world")

    later(400, () => {
        assert(record().includes("gtk-launch helium.desktop https://www.google.com/search?q=hello%20world"),
            `opens in Helium via gtk-launch (record: ${record().trim()})`)

        // Settings override wins, instantly.
        webSearchSettings.setEngine("bing")
        const r2 = resolveSpotlightWebSearch("cats")
        assert(r2.engine.name === "Bing" && r2.engineSource === "setting",
            `Settings engine override wins: ${r2.engine.name}`)
        webSearchSettings.setBrowserOverride("brave.desktop")
        const r3 = resolveSpotlightWebSearch("cats")
        assert(r3.browser?.name === "Brave", `Settings browser override wins: ${r3.browser?.name}`)
        openUrl("https://example.com/page")

        later(400, () => {
            assert(record().includes("gtk-launch brave.desktop https://example.com/page"),
                "web link opens in override browser")
            // Custom template, then reset to Auto for a clean fixture.
            webSearchSettings.setEngine("custom")
            webSearchSettings.setCustomUrl("https://search.example.org/?q={query}")
            assert(resolveSpotlightWebSearch("a b").url === "https://search.example.org/?q=a%20b",
                "custom template used")
            webSearchSettings.setEngine("auto")
            webSearchSettings.setBrowserOverride("")
            assert(resolveSpotlightWebSearch("cats").engine.name === "Google",
                "back to Auto → browser prefs again")
            console.log(failures ? `RESULT FAIL (${failures})` : "RESULT PASS")
            loop.quit()
        })
    })
}
loop.run()
if (failures) throw new Error(`${failures} failure(s)`)
