// Desktop / gallery widget layout logic — pure, no GTK, no GJS imports, so it
// is unit-testable headless (desktop-widgets-logic.test.mjs) and shared by the
// Control Center gallery and the desktop surface. The store
// (core/DesktopWidgetStore.ts) owns persistence; this file owns the rules:
// add / remove / move / resize, sanitising whatever was on disk, and parsing a
// user-entered command into an argv (never a shell string).

export type WidgetTier = "S" | "M" | "L"
export type WidgetTarget = "cc" | "desktop"

export interface DesktopWidgetInstance {
    uid: string
    widgetId: string
    /** Plain text scoped to one card. Existing gallery widgets still share their preference. */
    message?: string
    size: WidgetTier
    x: number
    y: number
}

export interface WidgetPrefs {
    notes: string
    customText: string
    commandText: string
    commandIntervalSec: number
}

export interface DesktopWidgetState {
    version: 1
    desktop: DesktopWidgetInstance[]
    prefs: WidgetPrefs
}

export const DEFAULT_PREFS: WidgetPrefs = {
    notes: "",
    customText: "Hello from Veltrix",
    commandText: "",
    commandIntervalSec: 30,
}

export const emptyState = (): DesktopWidgetState => ({
    version: 1,
    desktop: [],
    prefs: { ...DEFAULT_PREFS },
})

/** Desktop card footprint per tier (macOS S/M/L proportions, our numbers). */
export const DESKTOP_SIZE_PX: Record<WidgetTier, { w: number; h: number }> = {
    S: { w: 170, h: 170 },
    M: { w: 356, h: 170 },
    L: { w: 356, h: 356 },
}

/** Overscan-safe desktop margins: nothing a widget can be dragged into hides
 *  under the bar (top), the dock (bottom) or a TV-style edge crop (sides). */
export const DESKTOP_MARGIN = { top: 64, bottom: 118, left: 48, right: 48 }

export const isTier = (v: unknown): v is WidgetTier => v === "S" || v === "M" || v === "L"

/** CC footprint name per tier (the CC grid's WidgetSize vocabulary). */
export const CC_SIZE_FOR_TIER: Record<WidgetTier, string> = {
    S: "1x1",
    M: "2x1",
    L: "2x2",
}

export function clampDesktopPos(
    inst: Pick<DesktopWidgetInstance, "size" | "x" | "y">,
    screen: { w: number; h: number },
): { x: number; y: number } {
    const { w, h } = DESKTOP_SIZE_PX[inst.size]
    const maxX = Math.max(DESKTOP_MARGIN.left, screen.w - DESKTOP_MARGIN.right - w)
    const maxY = Math.max(DESKTOP_MARGIN.top, screen.h - DESKTOP_MARGIN.bottom - h)
    return {
        x: Math.round(Math.min(Math.max(inst.x, DESKTOP_MARGIN.left), maxX)),
        y: Math.round(Math.min(Math.max(inst.y, DESKTOP_MARGIN.top), maxY)),
    }
}

let uidCounter = 0
export function makeUid(widgetId: string, now = Date.now()): string {
    uidCounter += 1
    return `${widgetId}-${now.toString(36)}-${uidCounter}`
}

/** First free desktop slot, scanning a coarse grid left→right, top→bottom so a
 *  newly added widget never lands exactly on top of an existing one. */
export function nextDesktopPos(
    existing: DesktopWidgetInstance[],
    size: WidgetTier,
    screen: { w: number; h: number },
): { x: number; y: number } {
    const { w, h } = DESKTOP_SIZE_PX[size]
    const gap = 16
    for (let y = DESKTOP_MARGIN.top; y + h <= screen.h - DESKTOP_MARGIN.bottom; y += 92) {
        for (let x = DESKTOP_MARGIN.left; x + w <= screen.w - DESKTOP_MARGIN.right; x += 92) {
            const clash = existing.some(e => {
                const s = DESKTOP_SIZE_PX[e.size]
                return x < e.x + s.w + gap && x + w + gap > e.x && y < e.y + s.h + gap && y + h + gap > e.y
            })
            if (!clash) return { x, y }
        }
    }
    // Screen full of widgets: cascade from the corner rather than refuse.
    const n = existing.length % 6
    return clampDesktopPos({ size, x: DESKTOP_MARGIN.left + n * 28, y: DESKTOP_MARGIN.top + n * 28 }, screen)
}

export function widgetRequest(args: string[]) {
    const kind = args[0]?.toLowerCase()
    const widgetId = kind === "text" ? "custom_text" : kind
    const size = (args[1] ?? "M").toUpperCase()
    // Never let assistant output create a command widget or change shared notes.
    if (!isTier(size) || !["battery", "calendar", "clock", "cpu_memory", "weather", "notes", "custom_text"].includes(widgetId))
        return null
    const message = args.slice(2).join(" ").trim()
    if (widgetId !== "custom_text") return args.length <= 2 ? { widgetId, size, message: undefined } : null
    if (!message || Array.from(message).length > 160 || /[\x00-\x1f\x7f]/.test(message)) return null
    return { widgetId, size, message }
}

export function addDesktopWidget(
    state: DesktopWidgetState,
    widgetId: string,
    size: WidgetTier,
    screen: { w: number; h: number },
    uid = makeUid(widgetId),
    message?: string,
): DesktopWidgetState {
    const pos = nextDesktopPos(state.desktop, size, screen)
    return { ...state, desktop: [...state.desktop, { uid, widgetId, size, ...pos, ...(message && widgetId === "custom_text" ? { message } : {}) }] }
}

export function removeDesktopWidget(state: DesktopWidgetState, uid: string): DesktopWidgetState {
    return { ...state, desktop: state.desktop.filter(d => d.uid !== uid) }
}

export function moveDesktopWidget(
    state: DesktopWidgetState,
    uid: string,
    x: number,
    y: number,
    screen: { w: number; h: number },
): DesktopWidgetState {
    return {
        ...state,
        desktop: state.desktop.map(d => d.uid === uid ? { ...d, ...clampDesktopPos({ size: d.size, x, y }, screen) } : d),
    }
}

export function resizeDesktopWidget(
    state: DesktopWidgetState,
    uid: string,
    size: WidgetTier,
    screen: { w: number; h: number },
): DesktopWidgetState {
    return {
        ...state,
        desktop: state.desktop.map(d => d.uid === uid
            ? { ...d, size, ...clampDesktopPos({ size, x: d.x, y: d.y }, screen) }
            : d),
    }
}

export const NOTE_LIMIT = 4000

export function setPrefs(state: DesktopWidgetState, patch: Partial<WidgetPrefs>): DesktopWidgetState {
    const prefs = { ...state.prefs, ...patch }
    prefs.notes = Array.from(String(prefs.notes ?? "")).slice(0, NOTE_LIMIT).join("")
    prefs.customText = String(prefs.customText ?? "").slice(0, 500)
    prefs.commandText = String(prefs.commandText ?? "").slice(0, 500)
    prefs.commandIntervalSec = Math.min(3600, Math.max(10, Math.round(prefs.commandIntervalSec) || 30))
    return { ...state, prefs }
}

/** Whatever was on disk → a state we can render. Unknown widget ids, duplicate
 *  uids, bad sizes and non-finite positions are dropped, never rendered as a
 *  blank card (the blank-circle bug's other half: unknown ids must not paint). */
export function sanitizeState(raw: unknown, knownIds: ReadonlySet<string>): DesktopWidgetState {
    if (!raw || typeof raw !== "object") return emptyState()
    const r = raw as Record<string, unknown>
    const seen = new Set<string>()
    const desktop: DesktopWidgetInstance[] = []
    if (Array.isArray(r.desktop)) {
        for (const item of r.desktop) {
            if (!item || typeof item !== "object") continue
            const d = item as Record<string, unknown>
            if (typeof d.widgetId !== "string" || !knownIds.has(d.widgetId)) continue
            if (!isTier(d.size)) continue
            const uid = typeof d.uid === "string" && d.uid ? d.uid : makeUid(d.widgetId)
            if (seen.has(uid)) continue
            seen.add(uid)
            desktop.push({
                uid,
                widgetId: d.widgetId,
                ...(d.widgetId === "custom_text" && typeof d.message === "string" && d.message.trim()
                    ? { message: Array.from(d.message.trim()).slice(0, 160).join("") } : {}),
                size: d.size,
                x: Number.isFinite(d.x) ? Math.round(d.x as number) : DESKTOP_MARGIN.left,
                y: Number.isFinite(d.y) ? Math.round(d.y as number) : DESKTOP_MARGIN.top,
            })
        }
    }
    const p = (r.prefs && typeof r.prefs === "object" ? r.prefs : {}) as Record<string, unknown>
    return setPrefs({ version: 1, desktop, prefs: { ...DEFAULT_PREFS } }, {
        notes: typeof p.notes === "string" ? p.notes : DEFAULT_PREFS.notes,
        customText: typeof p.customText === "string" ? p.customText : DEFAULT_PREFS.customText,
        commandText: typeof p.commandText === "string" ? p.commandText : DEFAULT_PREFS.commandText,
        commandIntervalSec: typeof p.commandIntervalSec === "number" ? p.commandIntervalSec : DEFAULT_PREFS.commandIntervalSec,
    })
}

export const serializeState = (state: DesktopWidgetState): string => JSON.stringify(state, null, 2) + "\n"

export function parseState(text: string, knownIds: ReadonlySet<string>): DesktopWidgetState {
    try {
        return sanitizeState(JSON.parse(text), knownIds)
    } catch {
        return emptyState()
    }
}

/** Split a user-entered command into argv. Quotes group words; there is NO
 *  shell — `;`, `|`, `$(…)`, backticks and redirects are inert literal
 *  characters inside an argument, never operators. Returns null for empty /
 *  unbalanced input so the widget shows "set a command" instead of running
 *  something half-parsed. */
export function parseCommandArgv(text: string): string[] | null {
    const src = String(text ?? "").trim()
    if (!src || src.length > 500) return null
    const argv: string[] = []
    let cur = ""
    let quote: string | null = null
    let has = false
    for (let i = 0; i < src.length; i++) {
        const c = src[i]
        if (quote) {
            if (c === quote) quote = null
            else if (c === "\\" && quote === '"' && i + 1 < src.length) cur += src[++i]
            else cur += c
            has = true
        } else if (c === '"' || c === "'") {
            quote = c
            has = true
        } else if (/\s/.test(c)) {
            if (has) { argv.push(cur); cur = ""; has = false }
        } else if (c === "\\" && i + 1 < src.length) {
            cur += src[++i]
            has = true
        } else {
            cur += c
            has = true
        }
    }
    if (quote) return null
    if (has) argv.push(cur)
    if (argv.length === 0 || !argv[0]) return null
    return argv
}

/** Which empty CC cells get a visible slot in edit mode. Resting: ONE add-slot
 *  (the first empty cell) — a "+" target that opens the gallery. The bug photo
 *  was every empty cell painted as a solid cream circle; an empty cell is not
 *  a widget and must never look like one. During a drag every empty cell is a
 *  faint drop outline, which is the only time the full set is shown. */
export function visibleSlotCells<T extends { x: number; y: number }>(
    empty: T[],
    dragging: boolean,
): T[] {
    if (dragging) return empty
    return empty.slice(0, 1)
}
