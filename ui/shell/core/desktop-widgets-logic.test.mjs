// Headless tests for desktop/gallery widget logic.
// Run: node ui/shell/core/desktop-widgets-logic.test.mjs
import assert from "node:assert/strict"
import {
    widgetRequest, emptyState, addDesktopWidget, removeDesktopWidget, moveDesktopWidget,
    resizeDesktopWidget, setPrefs, sanitizeState, serializeState, parseState,
    parseCommandArgv, visibleSlotCells, clampDesktopPos, DESKTOP_MARGIN,
} from "./desktop-widgets-logic.ts"

let passed = 0
const test = (name, fn) => { fn(); passed++; console.log(`ok ${passed} - ${name}`) }
const SCREEN = { w: 1920, h: 1080 }
const KNOWN = new Set(["clock", "weather", "battery", "cpu_memory", "calendar", "notes", "custom_text", "custom_command"])

test("add places widgets without overlap, inside overscan margins", () => {
    let s = emptyState()
    s = addDesktopWidget(s, "clock", "S", SCREEN, "a")
    s = addDesktopWidget(s, "weather", "M", SCREEN, "b")
    s = addDesktopWidget(s, "calendar", "L", SCREEN, "c")
    assert.equal(s.desktop.length, 3)
    for (const d of s.desktop) {
        assert.ok(d.x >= DESKTOP_MARGIN.left && d.y >= DESKTOP_MARGIN.top, d.uid)
    }
    const [a, b] = s.desktop
    assert.ok(!(a.x === b.x && a.y === b.y), "no exact stack")
})

test("remove drops only the named instance (duplicates of a widget survive)", () => {
    let s = emptyState()
    s = addDesktopWidget(s, "clock", "S", SCREEN, "a")
    s = addDesktopWidget(s, "clock", "M", SCREEN, "b")
    s = removeDesktopWidget(s, "a")
    assert.deepEqual(s.desktop.map(d => d.uid), ["b"])
})

test("move clamps to overscan-safe area on every edge", () => {
    let s = addDesktopWidget(emptyState(), "clock", "L", SCREEN, "a")
    s = moveDesktopWidget(s, "a", -500, -500, SCREEN)
    assert.deepEqual([s.desktop[0].x, s.desktop[0].y], [DESKTOP_MARGIN.left, DESKTOP_MARGIN.top])
    s = moveDesktopWidget(s, "a", 99999, 99999, SCREEN)
    assert.ok(s.desktop[0].x + 356 <= SCREEN.w - DESKTOP_MARGIN.right)
    assert.ok(s.desktop[0].y + 356 <= SCREEN.h - DESKTOP_MARGIN.bottom)
})

test("resize S→M→L keeps the widget on screen", () => {
    let s = addDesktopWidget(emptyState(), "weather", "S", SCREEN, "a")
    s = moveDesktopWidget(s, "a", 99999, 99999, SCREEN)
    s = resizeDesktopWidget(s, "a", "L", SCREEN)
    assert.equal(s.desktop[0].size, "L")
    assert.ok(s.desktop[0].x + 356 <= SCREEN.w - DESKTOP_MARGIN.right)
    assert.ok(s.desktop[0].y + 356 <= SCREEN.h - DESKTOP_MARGIN.bottom)
})

test("persist round-trip: serialize → parse is identity", () => {
    let s = emptyState()
    s = addDesktopWidget(s, "notes", "M", SCREEN, "n1")
    s = setPrefs(s, { notes: "buy milk", customText: "hi", commandText: "date +%H:%M", commandIntervalSec: 60 })
    const back = parseState(serializeState(s), KNOWN)
    assert.deepEqual(back, s)
})

test("sanitize drops unknown ids / bad sizes / dup uids — never a blank widget", () => {
    const s = sanitizeState({
        desktop: [
            { uid: "1", widgetId: "clock", size: "S", x: 100, y: 100 },
            { uid: "2", widgetId: "gone_widget", size: "S", x: 100, y: 100 },
            { uid: "1", widgetId: "weather", size: "M", x: 100, y: 100 },
            { uid: "3", widgetId: "battery", size: "XL", x: 100, y: 100 },
            { uid: "4", widgetId: "calendar", size: "L", x: "nope", y: null },
            null, "junk",
        ],
        prefs: { commandIntervalSec: 1 },
    }, KNOWN)
    assert.deepEqual(s.desktop.map(d => d.uid), ["1", "4"])
    assert.equal(s.prefs.commandIntervalSec, 10) // floor
    assert.equal(parseState("{not json", KNOWN).desktop.length, 0)
    assert.equal(sanitizeState(null, KNOWN).desktop.length, 0)
})

test("command argv: quotes group, shell operators stay literal, no shell", () => {
    assert.deepEqual(parseCommandArgv("date +%H:%M"), ["date", "+%H:%M"])
    assert.deepEqual(parseCommandArgv(`echo "a b" 'c d'`), ["echo", "a b", "c d"])
    assert.deepEqual(parseCommandArgv("echo hi; rm -rf /"), ["echo", "hi;", "rm", "-rf", "/"])
    assert.deepEqual(parseCommandArgv("echo $(id) `id` a|b"), ["echo", "$(id)", "`id`", "a|b"])
    assert.equal(parseCommandArgv(""), null)
    assert.equal(parseCommandArgv('echo "unclosed'), null)
})

test("empty CC cells: resting edit mode shows ONE add-slot, drag shows drop outlines", () => {
    const empty = [{ x: 2, y: 3 }, { x: 3, y: 3 }, { x: 0, y: 4 }, { x: 1, y: 4 }]
    assert.deepEqual(visibleSlotCells(empty, false), [{ x: 2, y: 3 }])
    assert.equal(visibleSlotCells(empty, true).length, 4)
    assert.deepEqual(visibleSlotCells([], false), [])
})

test("clamp on a small screen still respects top/left margins", () => {
    const p = clampDesktopPos({ size: "L", x: 0, y: 0 }, { w: 800, h: 600 })
    assert.equal(p.x, DESKTOP_MARGIN.left)
    assert.equal(p.y, DESKTOP_MARGIN.top)
})

test("note cap preserves the last emoji", () => {
    const notes = "a".repeat(3999) + "🌊"
    assert.equal(setPrefs(emptyState(), { notes: notes + "!" }).prefs.notes, notes)
})

test("assistant requests allow built-ins but never command widgets", () => {
    assert.deepEqual(widgetRequest(["clock"]), { widgetId: "clock", size: "M", message: undefined })
    for (const args of [[], ["custom_command"], ["clock", "XXL"], ["notes", "S", "overwrite"], ["text","L"], ["text", "M", "a".repeat(161)]])
        assert.equal(widgetRequest(args), null)
})

test("assistant text cards keep independent messages after reload and resizing", () => {
    const first = widgetRequest(["text", "m", "Bring", "lunch"])
    const second = widgetRequest(["text", "S", "Study"])
    let s = emptyState()
    for (const card of [first, second])
        s = addDesktopWidget(s, card.widgetId, card.size, SCREEN, undefined, card.message)
    s = resizeDesktopWidget(s, s.desktop[0].uid, "L", SCREEN)
    const loaded = parseState(serializeState(s), KNOWN)
    assert.deepEqual(loaded.desktop.map(w => w.message), ["Bring lunch", "Study"])
    assert.equal(loaded.prefs.customText, emptyState().prefs.customText)
})

console.log(`\n${passed} tests passed`)
