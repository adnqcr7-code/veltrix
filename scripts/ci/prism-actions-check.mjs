#!/usr/bin/env node
/*
 * prism-actions-check — fixtures for core/prism-actions.ts, the pure brain
 * behind Prism's calculator / conversion / emoji / system / web rows.
 *
 * The control matters most here: the arithmetic parser must REFUSE things
 * that are not arithmetic (app names, code, a bare number), because a
 * launcher that answers "firefox" with a sum — or worse, evaluates it —
 * is broken in a way no screenshot shows.
 */
import { loadPure, checker } from "./pure-module.mjs"

const { prismActions, evaluateArithmetic, convertUnits, searchEmoji, webSearchAction, formatNumber } =
    await loadPure("ui/shell/core/prism-actions.ts")
const c = checker("prism-actions-check")

// ── Arithmetic ───────────────────────────────────────────────────────────────
c.eq(evaluateArithmetic("12*8"), 96, "multiplication")
c.eq(evaluateArithmetic("2+3*4"), 14, "precedence: * before +")
c.eq(evaluateArithmetic("(2+3)*4"), 20, "parentheses")
c.eq(evaluateArithmetic("2^3^2"), 512, "power is right-associative")
c.eq(evaluateArithmetic("-5+3"), -2, "unary minus")
c.eq(evaluateArithmetic("10%3"), 1, "modulo")
c.eq(evaluateArithmetic("sqrt(144)"), 12, "sqrt")
c.eq(evaluateArithmetic("abs(-7)"), 7, "abs")
c.eq(evaluateArithmetic("1,000+2"), 1002, "thousands separator")
c.eq(evaluateArithmetic("3x4"), 12, "x as multiply")
c.eq(evaluateArithmetic("7/2"), 3.5, "division")
c.eq(evaluateArithmetic("2*pi"), Math.PI * 2, "pi constant")

// Refusals — the control half.
c.eq(evaluateArithmetic("42"), null, "a bare number is a search, not a sum")
c.eq(evaluateArithmetic("firefox"), null, "an app name is not arithmetic")
c.eq(evaluateArithmetic("1/0"), null, "division by zero yields no row")
c.eq(evaluateArithmetic("sqrt(-1)"), null, "sqrt of a negative yields no row")
c.eq(evaluateArithmetic("process.exit(1)"), null, "code is refused, never evaluated")
c.eq(evaluateArithmetic("2+"), null, "a trailing operator is refused")
c.eq(evaluateArithmetic("((2+3)"), null, "unbalanced parentheses are refused")
c.eq(evaluateArithmetic(""), null, "empty query")
c.eq(evaluateArithmetic("9".repeat(300) + "+1"), null, "over-long input is refused")

// ── Conversions ──────────────────────────────────────────────────────────────
c.eq(convertUnits("5 km to mi")?.value.toFixed(4), "3.1069", "km to mi")
c.eq(convertUnits("100 c to f")?.value, 212, "celsius to fahrenheit")
c.eq(convertUnits("32 f in c")?.value, 0, "fahrenheit to celsius with 'in'")
c.eq(convertUnits("0 c to k")?.value, 273.15, "celsius to kelvin")
c.eq(convertUnits("1 kg to lb")?.value.toFixed(4), "2.2046", "kg to lb")
c.eq(convertUnits("1 gib to mib")?.value, 1024, "GiB to MiB is binary")
c.eq(convertUnits("1 gb to mb")?.value, 1000, "GB to MB is SI")
c.eq(convertUnits("90 min to h")?.value, 1.5, "minutes to hours")
c.eq(convertUnits("5 ft in in")?.value, 60, "feet to inches ('in' twice)")
c.eq(convertUnits("5 kg to km"), null, "cross-category is refused")
c.eq(convertUnits("5 km to km"), null, "same unit is not a conversion")
c.eq(convertUnits("hello to world"), null, "words are not units")

// ── Emoji ────────────────────────────────────────────────────────────────────
c.check(searchEmoji("emoji fire")[0]?.copyText === "🔥", "emoji fire finds the flame")
c.check(searchEmoji(":rocket")[0]?.copyText === "🚀", ":rocket shorthand")
c.eq(searchEmoji("fire"), [], "bare 'fire' stays an app search")
c.eq(searchEmoji("emoji zzzqqq"), [], "unknown emoji keyword finds nothing")

// ── System actions + web ─────────────────────────────────────────────────────
c.check(prismActions("lock").some(a => a.systemId === "lock"), "'lock' offers the lock action")
c.check(prismActions("dnd").some(a => a.systemId === "dnd"), "'dnd' offers do-not-disturb")
c.check(prismActions("night").some(a => a.systemId === "night-light"), "'night' offers night light")
c.eq(prismActions("l"), [], "one letter offers nothing")
const resolved = { url: "https://example.org/?q=a%20b%26c", label: "Search" }
c.eq(webSearchAction("a b&c", resolved)?.url, resolved.url, "keeps the browser's resolved URL")
c.eq(webSearchAction("  "), null, "blank web query")

// ── The composed entry point ─────────────────────────────────────────────────
const calc = prismActions("12*8")
c.eq(calc.length, 1, "a sum yields exactly one row")
c.eq(calc[0].copyText, "96", "Enter copies the result")
const conv = prismActions("5 km to mi")
c.check(conv[0].title.endsWith(" mi"), "conversion row titles the target unit")
c.eq(prismActions("firefox"), [], "an app name yields no action rows (web is Prism's to append)")
c.eq(formatNumber(0.1 + 0.2), "0.3", "float noise is trimmed")


c.eq(prismActions("focus 1h 15m")[0]?.focusMinutes, 75, "combined duration")
c.eq(prismActions("Focus 35")[0]?.focusMinutes, 35, "minutes")
for (const q of ["focus 0", "focus 181", "focus 1h 60m", "focus 1x"])
    c.eq(prismActions(q), [], "invalid duration " + q)
c.eq(convertUnits("36 km/h to m/s")?.value, 10, "speed")
c.eq(convertUnits("1 kwh to kj")?.value, 3600, "energy")
c.eq(convertUnits("1 l to ml")?.value, 1000, "volume")

c.done()
