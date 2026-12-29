// prism-actions — the non-app answers Prism can give, as pure functions.
//
// Prism used to know two things: applications and recent files. Everything
// else a person types into a launcher — "12*8", "5 km to mi", "emoji fire",
// "lock" — fell through to "No results". This module is the brain for those
// rows; `surfaces/prism/Prism.tsx` is only the face. It imports nothing (no
// Gtk, no GLib), so `scripts/ci/prism-actions-check.mjs` can drive it in
// node with fixtures, the same shape as the other pure-core probes.
//
// Safety rules, deliberately boring:
//   - arithmetic is a hand-written recursive-descent parser. No `eval`, no
//     `Function`, no identifier resolution beyond sqrt/abs and the constants
//     pi/e. Input is length- and depth-capped; anything unparseable is
//     simply "not arithmetic" and produces no row.
//   - the web-search row is DATA here (a URL). Prism shows it last and it
//     only ever runs on an explicit Enter/click on that row — typing never
//     sends a query anywhere.
//   - system actions are ids, not commands. Prism maps each id to the
//     shell's own door (ShellActions.lockScreen, NotifService, …); nothing
//     here can name a process to spawn.

export type PrismSystemAction = "lock" | "dnd" | "night-light" | "settings"

export interface PrismAction {
    /** Stable row id, unique within one query's results. */
    id: string
    kind: "copy" | "web" | "system"
    /** What the row says. For system/web rows this is a fallback; Prism
     *  re-titles those from i18n by `systemId`/kind. */
    title: string
    /** The quiet second line: the expression, the conversion, the keywords. */
    subtitle: string
    /** kind "copy": the exact text Enter puts on the clipboard. */
    focusMinutes?: number
    copyText?: string
    /** kind "web": the URL Enter opens in the default browser. */
    url?: string
    /** kind "system": which shell door Enter walks through. */
    systemId?: PrismSystemAction
}

// ── Number formatting ────────────────────────────────────────────────────────

/** Human number: integers stay integers, fractions keep up to 6 places with
 *  trailing zeros trimmed, very large/small fall back to exponent form.
 *  Never "NaN"/"Infinity" — callers treat non-finite as no result. */
export function formatNumber(n: number): string {
    if (!Number.isFinite(n)) return ""
    if (Object.is(n, -0)) n = 0
    const abs = Math.abs(n)
    if (abs !== 0 && (abs >= 1e15 || abs < 1e-6)) return n.toExponential(6).replace(/\.?0+e/, "e")
    const rounded = Math.round(n * 1e6) / 1e6
    return String(rounded)
}

// ── Arithmetic ───────────────────────────────────────────────────────────────
//
// Grammar (precedence low → high):
//   expr    := term (("+" | "-") term)*
//   term    := factor (("*" | "/" | "%" | "x" | "×" | "÷") factor)*
//   factor  := ("-" | "+") factor | power
//   power   := atom ("^" factor)?          // right-associative via factor
//   atom    := number | "pi" | "e" | ("sqrt" | "abs") "(" expr ")" | "(" expr ")"
//
// A bare number is NOT arithmetic ("42" is a search, not a sum), and neither
// is a lone constant. Something must be computed: an operator or a function.

const MAX_EXPR_LEN = 200
const MAX_DEPTH = 32

interface Token { type: "num" | "op" | "lparen" | "rparen" | "ident"; value: string }

function tokenize(src: string): Token[] | null {
    const tokens: Token[] = []
    let i = 0
    while (i < src.length) {
        const c = src[i]
        if (c === " " || c === "\t") { i++; continue }
        if (/[0-9.]/.test(c)) {
            const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i))
            if (!m) return null
            tokens.push({ type: "num", value: m[0] })
            i += m[0].length
            continue
        }
        if (/[a-zA-Z]/.test(c)) {
            const m = /^[a-zA-Z]+/.exec(src.slice(i))!
            tokens.push({ type: "ident", value: m[0].toLowerCase() })
            i += m[0].length
            continue
        }
        if (c === "(") { tokens.push({ type: "lparen", value: c }); i++; continue }
        if (c === ")") { tokens.push({ type: "rparen", value: c }); i++; continue }
        if ("+-*/%^".includes(c)) { tokens.push({ type: "op", value: c }); i++; continue }
        if (c === "×") { tokens.push({ type: "op", value: "*" }); i++; continue }
        if (c === "÷") { tokens.push({ type: "op", value: "/" }); i++; continue }
        if (c === "−") { tokens.push({ type: "op", value: "-" }); i++; continue }
        if (c === ",") { i++; continue }   // thousands separator: 1,000+2
        return null
    }
    return tokens
}

/** Evaluate an arithmetic expression, or null when it is not one (or does
 *  not compute: division by zero, sqrt of a negative, overflow). */
export function evaluateArithmetic(query: string): number | null {
    const src = query.trim().replace(/=$/, "").trim()
    if (!src || src.length > MAX_EXPR_LEN) return null
    // Cheap gate before parsing: only arithmetic characters, and at least
    // one digit. This keeps "firefox" and "5 km" out of the parser entirely
    // ("x" as multiply is handled inside, once the gate has passed).
    if (!/\d/.test(src)) return null
    if (!/^[\d\s.+\-*/%^()a-zA-Z×÷−,]+$/.test(src)) return null
    const tokens = tokenize(src.replace(/(\d),(?=\d)/g, "$1").replace(/(\d)\s*x\s*(?=[\d(])/gi, "$1*"))
    if (!tokens || tokens.length === 0) return null

    let pos = 0
    let computed = false
    const peek = () => tokens[pos]

    function parseExpr(depth: number): number | null {
        if (depth > MAX_DEPTH) return null
        let left = parseTerm(depth)
        if (left === null) return null
        while (peek()?.type === "op" && (peek().value === "+" || peek().value === "-")) {
            const op = tokens[pos++].value
            const right = parseTerm(depth)
            if (right === null) return null
            computed = true
            left = op === "+" ? left + right : left - right
        }
        return left
    }
    function parseTerm(depth: number): number | null {
        let left = parseFactor(depth)
        if (left === null) return null
        while (peek()?.type === "op" && ["*", "/", "%"].includes(peek().value)) {
            const op = tokens[pos++].value
            const right = parseFactor(depth)
            if (right === null) return null
            computed = true
            if (op === "*") left = left * right
            else if (op === "/") { if (right === 0) return null; left = left / right }
            else { if (right === 0) return null; left = left % right }
        }
        return left
    }
    function parseFactor(depth: number): number | null {
        if (depth > MAX_DEPTH) return null
        if (peek()?.type === "op" && (peek().value === "-" || peek().value === "+")) {
            const op = tokens[pos++].value
            const v = parseFactor(depth + 1)
            if (v === null) return null
            return op === "-" ? -v : v
        }
        return parsePower(depth)
    }
    function parsePower(depth: number): number | null {
        const base = parseAtom(depth)
        if (base === null) return null
        if (peek()?.type === "op" && peek().value === "^") {
            pos++
            const exp = parseFactor(depth + 1)
            if (exp === null) return null
            computed = true
            return Math.pow(base, exp)
        }
        return base
    }
    function parseAtom(depth: number): number | null {
        const tok = tokens[pos]
        if (!tok) return null
        if (tok.type === "num") { pos++; return Number(tok.value) }
        if (tok.type === "lparen") {
            pos++
            const v = parseExpr(depth + 1)
            if (v === null || tokens[pos]?.type !== "rparen") return null
            pos++
            return v
        }
        if (tok.type === "ident") {
            if (tok.value === "pi") { pos++; return Math.PI }
            if (tok.value === "e") { pos++; return Math.E }
            if (tok.value === "sqrt" || tok.value === "abs") {
                pos++
                if (tokens[pos]?.type !== "lparen") return null
                pos++
                const v = parseExpr(depth + 1)
                if (v === null || tokens[pos]?.type !== "rparen") return null
                pos++
                computed = true
                if (tok.value === "sqrt") return v < 0 ? null : Math.sqrt(v)
                return Math.abs(v)
            }
            return null
        }
        return null
    }

    const result = parseExpr(0)
    if (result === null || pos !== tokens.length || !computed) return null
    return Number.isFinite(result) ? result : null
}

// ── Unit conversion ──────────────────────────────────────────────────────────
//
// "5 km to mi", "100 f in c", "2.5kg = lb", "1 gib to mb". Same category
// only; a cross-category ask ("5 kg to km") is not a conversion and yields
// no row rather than a wrong one. Temperature is affine, the rest are
// ratios to a base unit. Data: KB/MB/… are SI (×1000), KiB/MiB/… binary
// (×1024) — the distinction people actually trip over.

type Category = "length" | "mass" | "temperature" | "data" | "time" | "speed" | "volume" | "energy"

interface Unit { category: Category; /** to base (ratio units) */ factor: number; label: string }

const UNITS: Record<string, Unit> = {}
function def(category: Category, factor: number, label: string, ...names: string[]) {
    for (const n of names) UNITS[n] = { category, factor, label }
}
def("speed", 1, "km/h", "km/h", "kph", "kmh")
def("speed", 1.609344, "mph", "mph")
def("speed", 3.6, "m/s", "m/s", "mps")
def("volume", 1, "L", "l", "liter", "liters", "litre", "litres")
def("volume", 0.001, "mL", "ml", "milliliters", "millilitres")
def("volume", 3.785411784, "US gal", "usgal", "us-gallon", "us-gallons")
def("energy", 1, "J", "j", "joule", "joules")
def("energy", 1000, "kJ", "kj")
def("energy", 3600, "Wh", "wh")
def("energy", 3600000, "kWh", "kwh")
// length, base metre
def("length", 0.001, "mm", "mm", "millimeter", "millimeters", "millimetre", "millimetres")
def("length", 0.01, "cm", "cm", "centimeter", "centimeters", "centimetre", "centimetres")
def("length", 1, "m", "m", "meter", "meters", "metre", "metres")
def("length", 1000, "km", "km", "kilometer", "kilometers", "kilometre", "kilometres")
def("length", 0.0254, "in", "in", "inch", "inches")
def("length", 0.3048, "ft", "ft", "foot", "feet")
def("length", 0.9144, "yd", "yd", "yard", "yards")
def("length", 1609.344, "mi", "mi", "mile", "miles")
// mass, base gram
def("mass", 0.001, "mg", "mg", "milligram", "milligrams")
def("mass", 1, "g", "g", "gram", "grams")
def("mass", 1000, "kg", "kg", "kilogram", "kilograms")
def("mass", 1e6, "t", "t", "tonne", "tonnes", "metric-ton")
def("mass", 28.349523125, "oz", "oz", "ounce", "ounces")
def("mass", 453.59237, "lb", "lb", "lbs", "pound", "pounds")
// data, base byte
def("data", 1, "B", "b", "byte", "bytes")
def("data", 1e3, "KB", "kb", "kilobyte", "kilobytes")
def("data", 1e6, "MB", "mb", "megabyte", "megabytes")
def("data", 1e9, "GB", "gb", "gigabyte", "gigabytes")
def("data", 1e12, "TB", "tb", "terabyte", "terabytes")
def("data", 1024, "KiB", "kib", "kibibyte", "kibibytes")
def("data", 1024 ** 2, "MiB", "mib", "mebibyte", "mebibytes")
def("data", 1024 ** 3, "GiB", "gib", "gibibyte", "gibibytes")
def("data", 1024 ** 4, "TiB", "tib", "tebibyte", "tebibytes")
// time, base second
def("time", 0.001, "ms", "ms", "millisecond", "milliseconds")
def("time", 1, "s", "s", "sec", "secs", "second", "seconds")
def("time", 60, "min", "min", "mins", "minute", "minutes")
def("time", 3600, "h", "h", "hr", "hrs", "hour", "hours")
def("time", 86400, "days", "day", "days")
def("time", 604800, "weeks", "week", "weeks")

const TEMP_NAMES: Record<string, "c" | "f" | "k"> = {
    c: "c", celsius: "c", centigrade: "c",
    f: "f", fahrenheit: "f",
    k: "k", kelvin: "k",
}
const TEMP_LABEL = { c: "°C", f: "°F", k: "K" } as const

function convertTemp(value: number, from: "c" | "f" | "k", to: "c" | "f" | "k"): number {
    const celsius = from === "c" ? value : from === "f" ? (value - 32) * 5 / 9 : value - 273.15
    return to === "c" ? celsius : to === "f" ? celsius * 9 / 5 + 32 : celsius + 273.15
}

export interface Conversion { value: number; fromLabel: string; toLabel: string; input: number }

/** Parse "5 km to mi" and friends. Null when it is not a conversion. */
export function convertUnits(query: string): Conversion | null {
    const m = /^(-?\d+(?:\.\d+)?)\s*°?\s*([a-zA-Z\/-]+)\s+(?:to|in)\s+°?\s*([a-zA-Z\/-]+)$/.exec(query.trim())
        ?? /^(-?\d+(?:\.\d+)?)\s*°?\s*([a-zA-Z\/-]+)\s*=\s*°?\s*([a-zA-Z\/-]+)$/.exec(query.trim())
    if (!m) return null
    const input = Number(m[1])
    const fromName = m[2].toLowerCase()
    const toName = m[3].toLowerCase()
    if (!Number.isFinite(input) || fromName === toName) return null

    const fromTemp = TEMP_NAMES[fromName]
    const toTemp = TEMP_NAMES[toName]
    if (fromTemp || toTemp) {
        if (!fromTemp || !toTemp) return null
        return {
            value: convertTemp(input, fromTemp, toTemp),
            fromLabel: TEMP_LABEL[fromTemp], toLabel: TEMP_LABEL[toTemp], input,
        }
    }
    const from = UNITS[fromName]
    const to = UNITS[toName]
    if (!from || !to || from.category !== to.category) return null
    // "in" is both the inch and the preposition; the regex already consumed
    // the preposition slot, so "5 ft in in" is feet→inches and works.
    const value = input * from.factor / to.factor
    return Number.isFinite(value) ? { value, fromLabel: from.label, toLabel: to.label, input } : null
}

// ── Emoji ────────────────────────────────────────────────────────────────────
//
// A small bundled set, searched by keyword. Deliberately NOT the full
// Unicode chart: Prism is a launcher, and the hundred glyphs people reach
// for by name cover the need without shipping a database. Triggered
// explicitly — "emoji fire" or ":fire" — so an app search for "fire"
// (Firefox) is never polluted with pictures. The glyph is the CONTENT of
// the row (what gets copied), never interface iconography.

interface EmojiEntry { glyph: string; name: string; keywords: string }

const EMOJI: EmojiEntry[] = [
    ["😀", "grinning face", "smile happy grin"], ["😂", "face with tears of joy", "laugh cry funny lol"],
    ["🤣", "rolling on the floor laughing", "laugh rofl funny"], ["😊", "smiling face", "smile blush happy"],
    ["😍", "smiling face with heart-eyes", "love hearts adore"], ["😎", "smiling face with sunglasses", "cool shades"],
    ["🤔", "thinking face", "think hmm consider"], ["😴", "sleepy face", "sleep tired zzz"],
    ["😭", "loudly crying face", "cry sob sad tears"], ["😡", "pouting face", "angry mad rage"],
    ["🥳", "partying face", "party celebrate birthday"], ["🤯", "exploding head", "mind blown shock wow"],
    ["👍", "thumbs up", "like approve yes good"], ["👎", "thumbs down", "dislike no bad"],
    ["👏", "clapping hands", "clap applause bravo"], ["🙏", "folded hands", "please thanks pray hope"],
    ["💪", "flexed biceps", "strong muscle gym"], ["👀", "eyes", "look see watch"],
    ["❤️", "red heart", "love heart"], ["💔", "broken heart", "heartbreak sad"],
    ["🔥", "fire", "flame hot lit"], ["✨", "sparkles", "sparkle magic shiny stars"],
    ["⭐", "star", "favorite rating"], ["🎉", "party popper", "party celebrate confetti"],
    ["🎂", "birthday cake", "birthday cake celebrate"], ["🍕", "pizza", "food cheese slice"],
    ["🍔", "hamburger", "burger food"], ["☕", "hot beverage", "coffee tea cup"],
    ["🍺", "beer mug", "beer drink cheers"], ["🚀", "rocket", "launch space ship"],
    ["✈️", "airplane", "plane flight travel"], ["🚗", "automobile", "car drive"],
    ["🏠", "house", "home building"], ["💻", "laptop", "computer code work"],
    ["📱", "mobile phone", "phone smartphone"], ["🎵", "musical note", "music song note"],
    ["🎮", "video game", "game controller gaming"], ["⚽", "soccer ball", "football sport ball"],
    ["🏀", "basketball", "sport ball hoop"], ["🐶", "dog face", "dog puppy pet"],
    ["🐱", "cat face", "cat kitten pet"], ["🦊", "fox", "fox animal"],
    ["🐼", "panda", "panda bear animal"], ["🌍", "globe showing Europe-Africa", "earth world globe planet"],
    ["🌙", "crescent moon", "moon night sleep"], ["☀️", "sun", "sunny weather day"],
    ["🌧️", "cloud with rain", "rain weather storm"], ["❄️", "snowflake", "snow winter cold"],
    ["⚡", "high voltage", "lightning bolt energy zap"], ["💡", "light bulb", "idea light bright"],
    ["📌", "pushpin", "pin note mark"], ["📎", "paperclip", "clip attach"],
    ["✂️", "scissors", "cut trim"], ["🔒", "locked", "lock secure private"],
    ["🔑", "key", "key unlock password"], ["⏰", "alarm clock", "clock time wake"],
    ["📅", "calendar", "date schedule day"], ["✅", "check mark button", "check done yes ok"],
    ["❌", "cross mark", "cross no wrong delete"], ["⚠️", "warning", "warning alert caution"],
    ["💰", "money bag", "money cash rich"], ["💸", "money with wings", "money spent fly"],
    ["📈", "chart increasing", "chart growth stocks up"], ["📉", "chart decreasing", "chart down stocks"],
    ["🧠", "brain", "brain mind smart"], ["👑", "crown", "king queen royal"],
    ["💎", "gem stone", "diamond gem jewel"], ["🎁", "wrapped gift", "gift present birthday"],
    ["📚", "books", "books read study library"], ["✏️", "pencil", "pencil write draw"],
    ["🛠️", "hammer and wrench", "tools fix build"], ["🐛", "bug", "bug insect error"],
    ["🌱", "seedling", "plant grow sprout green"], ["🍎", "red apple", "apple fruit food"],
    ["🥑", "avocado", "avocado food green"], ["🍓", "strawberry", "strawberry fruit berry"],
    ["👋", "waving hand", "wave hello hi bye"], ["🤝", "handshake", "deal agree shake"],
    ["🫡", "saluting face", "salute respect yes sir"], ["🥹", "face holding back tears", "touched emotional proud"],
    ["😅", "grinning face with sweat", "nervous laugh awkward"], ["🙄", "face with rolling eyes", "eyeroll annoyed whatever"],
    ["😏", "smirking face", "smirk sly"], ["🥰", "smiling face with hearts", "love adore affection"],
].map(([glyph, name, keywords]) => ({ glyph, name, keywords }))

/** Emoji rows for "emoji <words>" / ":<words>", best matches first. */
export function searchEmoji(query: string, limit = 6): PrismAction[] {
    const m = /^(?:emoji\s+|:)(.+)$/i.exec(query.trim())
    if (!m) return []
    const words = m[1].toLowerCase().split(/\s+/).filter(Boolean)
    if (words.length === 0) return []
    const scored: { e: EmojiEntry; score: number }[] = []
    for (const e of EMOJI) {
        const hay = `${e.name} ${e.keywords}`.toLowerCase()
        let score = 0
        for (const w of words) {
            if (e.name.toLowerCase().startsWith(w)) score += 3
            else if (hay.split(/\s+/).some(h => h.startsWith(w))) score += 2
            else if (hay.includes(w)) score += 1
            else { score = -1; break }
        }
        if (score >= 0) scored.push({ e, score })
    }
    return scored
        .sort((a, b) => b.score - a.score || a.e.name.localeCompare(b.e.name))
        .slice(0, limit)
        .map(({ e }) => ({
            id: `emoji:${e.name}`,
            kind: "copy" as const,
            title: `${e.glyph}  ${e.name}`,
            subtitle: e.keywords,
            copyText: e.glyph,
        }))
}

// ── System actions ───────────────────────────────────────────────────────────
//
// Matched by prefix/substring against a small keyword set, minimum three
// characters so "l" does not offer to lock the screen. The row is an offer,
// never an ambush: it sits above the apps and only Enter/click runs it.

const SYSTEM_ACTIONS: { id: PrismSystemAction; title: string; keywords: string[] }[] = [
    { id: "lock", title: "Lock screen", keywords: ["lock", "lock screen", "lockscreen"] },
    { id: "dnd", title: "Do not disturb", keywords: ["dnd", "do not disturb", "focus", "silence notifications"] },
    { id: "night-light", title: "Night light", keywords: ["night light", "nightlight", "warm screen"] },
    { id: "settings", title: "Settings", keywords: ["settings", "preferences", "options"] },
]

export function searchSystemActions(query: string): PrismAction[] {
    const q = query.trim().toLowerCase()
    if (q.length < 3) return []
    return SYSTEM_ACTIONS
        .filter(a => a.keywords.some(k => k.startsWith(q) || q.startsWith(k) || k.includes(q)))
        .map(a => ({ id: `system:${a.id}`, kind: "system" as const, title: a.title, subtitle: "", systemId: a.id }))
}

// ── Web search ───────────────────────────────────────────────────────────────

/** The fallback row. The engine/browser/URL are RESOLVED by the caller
 *  (core/WebSearch: Settings picker → the default browser's own engine →
 *  DuckDuckGo only when nothing is detectable) — this pure module must
 *  never hardcode an engine again. `subtitle` carries the resolved
 *  "Search <engine> in <browser>" label Prism shows. */
export function webSearchAction(
    query: string,
    resolved: { url: string; label: string },
): PrismAction | null {
    const q = query.trim()
    if (!q) return null
    return {
        id: "web-search",
        kind: "web",
        title: q,
        subtitle: resolved.label,
        url: resolved.url,
    }
}

// ── The one entry point ──────────────────────────────────────────────────────

/** Every non-app answer for a query, in display order: calculator and
 *  conversion first (they are exact), then emoji, then system actions.
 *  The web row is NOT included — Prism appends it after apps and files so
 *  Enter keeps meaning "the thing I was looking for" when one exists. */
export function prismActions(query: string): PrismAction[] {
    const q = query.trim()
    if (!q) return []
    // A malformed duration must never fall through to the plain DND toggle.
    if (/^focus\s/i.test(q)) {
        const match = /^focus\s+(?:(\d)h(?:\s*(\d{1,2})m)?|(\d{1,3})(?:\s*(?:m|min))?)$/i.exec(q)
        if (!match || Number(match[2] ?? 0) >= 60) return []
        const minutes = Number(match[1] ?? 0) * 60 + Number(match[2] ?? match[3] ?? 0)
        if (minutes < 1 || minutes > 180) return []
        return [{ id: "focus-timer", kind: "system", title: "Focus", subtitle: "", focusMinutes: minutes }]
    }
    const out: PrismAction[] = []

    const conv = convertUnits(q)
    if (conv) {
        const text = `${formatNumber(conv.value)} ${conv.toLabel}`
        out.push({
            id: "conversion", kind: "copy", title: text,
            subtitle: `${formatNumber(conv.input)} ${conv.fromLabel} = ${text}`,
            copyText: text,
        })
        return out
    }

    const value = evaluateArithmetic(q)
    if (value !== null) {
        const text = formatNumber(value)
        out.push({ id: "calculator", kind: "copy", title: text, subtitle: `${q.replace(/=$/, "")} = ${text}`, copyText: text })
        return out
    }

    out.push(...searchEmoji(q))
    if (out.length === 0) out.push(...searchSystemActions(q))
    return out
}
