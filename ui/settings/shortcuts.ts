// shortcuts.ts — the keyboard-shortcut cheat sheet's data layer.
//
// Pure functions, no GI imports: the window (ShortcutsWindow.ts) reads the
// compositor's own config files and hands their text here, so what the sheet
// shows is what is actually bound — the shipped defaults with the user's own
// binds merged over them — never a hand-kept list that drifts from the config.
//
// Two config shapes, one per compositor:
//   Hyalo    config/hyalo/hyalo.toml   [binds]  "Super+Space" = "spawn …"
//   Hyprland config/hypr/hyprland.lua  hl.bind(mainMod .. " + SPACE", …)
// Both normalize to the same { chord, action } pair, and `describeAction`
// turns the action into the sentence a person reads. An action nobody has
// written a sentence for still shows, prettified — a bind the sheet cannot
// describe is still a bind the user has, and hiding it would be a lie.

export interface Shortcut {
    /** Normalized chord, e.g. "Super+Shift+R" — the merge key. */
    chord: string
    /** The chord as a person reads it, e.g. "Super + Shift + R". */
    keys: string
    /** Normalized action, e.g. "spawn veltrix-ipc togglePrism". */
    action: string
    /** What it does, in words. */
    description: string
    category: ShortcutCategory
    /** True when the bind came from the user's own config file. */
    custom: boolean
}

export type ShortcutCategory =
    | "Shell" | "Apps" | "Windows" | "Workspaces"
    | "Screenshots" | "Media & hardware" | "Other"

export const CATEGORY_ORDER: ShortcutCategory[] = [
    "Shell", "Apps", "Windows", "Workspaces", "Screenshots", "Media & hardware", "Other",
]

interface RawBind { chord: string, action: string }

// ── Chord normalization ─────────────────────────────────────────────────────

const MOD_ORDER = ["Super", "Ctrl", "Alt", "Shift"]

const KEY_NAMES: Record<string, string> = {
    SUPER: "Super", SUPER_L: "Super", SUPER_R: "Super",
    SHIFT: "Shift", CTRL: "Ctrl", CONTROL: "Ctrl", ALT: "Alt",
    ESCAPE: "Esc", ESC: "Esc", SPACE: "Space", TAB: "Tab", RETURN: "Enter",
    COMMA: ",", PERIOD: ".", SLASH: "/", BACKSLASH: "\\", MINUS: "-", EQUAL: "=",
    LEFT: "Left", RIGHT: "Right", UP: "Up", DOWN: "Down",
    PRINT: "Print", "MOUSE:272": "Mouse Left", "MOUSE:273": "Mouse Right",
    MOUSELEFT: "Mouse Left", MOUSERIGHT: "Mouse Right", MOUSEMIDDLE: "Mouse Middle",
    MOUSE_DOWN: "Wheel Down", MOUSE_UP: "Wheel Up",
    WHEELDOWN: "Wheel Down", WHEELUP: "Wheel Up",
    XF86AUDIORAISEVOLUME: "Volume Up", XF86AUDIOLOWERVOLUME: "Volume Down",
    XF86AUDIOMUTE: "Mute", XF86AUDIOMICMUTE: "Mic Mute",
    XF86MONBRIGHTNESSUP: "Brightness Up", XF86MONBRIGHTNESSDOWN: "Brightness Down",
    XF86KBDBRIGHTNESSUP: "Keyboard Light Up", XF86KBDBRIGHTNESSDOWN: "Keyboard Light Down",
    XF86AUDIOPLAY: "Play/Pause", XF86AUDIOPAUSE: "Pause",
    XF86AUDIONEXT: "Next Track", XF86AUDIOPREV: "Previous Track",
    XF86POWEROFF: "Power",
}

function prettyKey(part: string): string {
    const upper = part.trim().toUpperCase()
    if (KEY_NAMES[upper]) return KEY_NAMES[upper]
    if (/^[a-z0-9]$/i.test(part.trim())) return part.trim().toUpperCase()
    // F1…F12 and friends stay as written; anything else gets title case.
    if (/^F\d{1,2}$/i.test(part.trim())) return part.trim().toUpperCase()
    return part.trim().charAt(0).toUpperCase() + part.trim().slice(1)
}

/**
 * One chord, one spelling, whichever compositor wrote it: modifiers first in
 * a fixed order, the key last. "SUPER + SHIFT + R", "Super+Shift+R" and
 * "shift+super+r" are the same bind and must merge as one.
 */
export function normalizeChord(raw: string): string {
    const parts = raw.split("+").map(p => prettyKey(p)).filter(Boolean)
    // The app-grid bind is Super tapped alone: Hyprland writes it
    // "SUPER + SUPER_L", Hyalo just "Super_L". Both mean one Super press.
    const deduped = [...new Set(parts)]
    const mods = MOD_ORDER.filter(m => deduped.includes(m) && deduped.length > 1)
    const keys = deduped.filter(p => !mods.includes(p))
    return [...mods, ...keys].join("+")
}

/** The chord for display: "Super+Shift+R" → "Super + Shift + R". */
export function displayChord(chord: string, action: string): string {
    if (chord === "Super") return "Super (tap)"
    return chord.split("+").join(" + ")
}

// ── Hyalo: hyalo.toml [binds] ───────────────────────────────────────────────

/** Strip a trailing `# comment` that is not inside a quoted string. */
function stripTomlComment(line: string): string {
    let inString = false
    for (let i = 0; i < line.length; i++) {
        if (line[i] === '"' && line[i - 1] !== "\\") inString = !inString
        if (line[i] === "#" && !inString) return line.slice(0, i)
    }
    return line
}

function unquoteToml(s: string): string {
    try { return JSON.parse(s) } catch { return s.slice(1, -1) }
}

/** Every bind in a hyalo.toml's [binds] table, in file order. */
export function parseHyaloBinds(toml: string): RawBind[] {
    const binds: RawBind[] = []
    let inBinds = false
    for (const rawLine of toml.split("\n")) {
        const line = stripTomlComment(rawLine).trim()
        if (!line) continue
        const section = line.match(/^\[([^\]]+)\]/)
        if (section) { inBinds = section[1].trim() === "binds"; continue }
        if (!inBinds) continue
        // "Chord" = "action"   |   "Chord" = { action = "…", locked = true }
        const m = line.match(/^"((?:[^"\\]|\\.)*)"\s*=\s*(.+)$/)
        if (!m) continue
        const chord = unquoteToml(`"${m[1]}"`)
        const value = m[2].trim()
        let action = ""
        if (value.startsWith('"')) {
            const a = value.match(/^"((?:[^"\\]|\\.)*)"/)
            if (a) action = unquoteToml(`"${a[1]}"`)
        } else {
            const a = value.match(/action\s*=\s*"((?:[^"\\]|\\.)*)"/)
            if (a) action = unquoteToml(`"${a[1]}"`)
        }
        if (chord && action) binds.push({ chord, action })
    }
    return binds
}

// ── Hyprland: hyprland.lua hl.bind(…) ───────────────────────────────────────

/** The text inside the parens that open at `open`, strings respected. */
function balanced(text: string, open: number): string {
    let depth = 0, inString: string | null = null
    for (let i = open; i < text.length; i++) {
        const c = text[i]
        if (inString === "]]") {
            if (c === "]" && text[i + 1] === "]") { inString = null; i++ }
            continue
        }
        if (inString) {
            if (c === "\\") i++
            else if (c === inString) inString = null
            continue
        }
        // Lua long strings [[…]] carry whole shell commands, parens and all
        // (the screenshot binds) — inside one, nothing is syntax.
        if (c === "[" && text[i + 1] === "[") { inString = "]]"; i++ }
        else if (c === '"' || c === "'") inString = c
        else if (c === "(") depth++
        else if (c === ")" && --depth === 0) return text.slice(open + 1, i)
    }
    return text.slice(open + 1)
}

/** Split a Lua argument list on its top-level commas. */
function splitArgs(args: string): string[] {
    const out: string[] = []
    let depth = 0, inString: string | null = null, start = 0
    for (let i = 0; i < args.length; i++) {
        const c = args[i]
        if (inString === "]]") {
            if (c === "]" && args[i + 1] === "]") { inString = null; i++ }
            continue
        }
        if (inString) {
            if (c === "\\") i++
            else if (c === inString) inString = null
            continue
        }
        if (c === "[" && args[i + 1] === "[") { inString = "]]"; i++ }
        else if (c === '"' || c === "'") inString = c
        else if (c === "(" || c === "{" || c === "[") depth++
        else if (c === ")" || c === "}" || c === "]") depth--
        else if (c === "," && depth === 0) { out.push(args.slice(start, i)); start = i + 1 }
    }
    out.push(args.slice(start))
    return out.map(a => a.trim())
}

/**
 * A chord expression — `mainMod .. " + SHIFT + R"`, `"ALT + TAB"`, or the
 * workspace loop's `mainMod .. " + " .. i` — as chord strings. The loop form
 * expands over its `for i = a, b` range, which the caller passes in.
 */
function luaChords(expr: string, loopRange: [number, number] | null): string[] {
    const hasLoopVar = /(^|\.\.)\s*i\s*($|\.\.)/.test(expr)
    const build = (i: number | null) => expr.split("..").map(part => {
        const p = part.trim()
        if (p === "mainMod") return "SUPER"
        if (p === "i" && i !== null) return String(i)
        const s = p.match(/^"([^"]*)"$/) || p.match(/^'([^']*)'$/)
        return s ? s[1] : ""
    }).join("")
    if (hasLoopVar && loopRange) {
        const chords: string[] = []
        for (let i = loopRange[0]; i <= loopRange[1]; i++) chords.push(build(i))
        return chords
    }
    const chord = build(null).trim()
    return chord ? [chord] : []
}

/** A dispatcher expression as the action vocabulary Hyalo's binds use. */
function luaAction(expr: string, loopValue: string | null): string {
    if (/exec_cmd\(/.test(expr)) {
        // The command is every string literal in the call, joined: a plain
        // "…", a '…', or the screenshot binds' [[…]] .. [[…]] long strings.
        const literals = [...expr.matchAll(/\[\[([\s\S]*?)\]\]|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)]
            .map(m => (m[1] ?? m[2] ?? m[3] ?? "").replace(/\\"/g, '"'))
        let cmd = literals.join("").replace(/\s+/g, " ").trim()
        // The launcher binds name their app through a local (`.. terminal`);
        // resolve the two locals the shipped config defines.
        const local = expr.match(/\.\.\s*(terminal|fileManager)\b/)
        if (local) cmd += ` ${local[1] === "terminal" ? "kitty.desktop" : "org.gnome.Nautilus.desktop"}`
        if (cmd) return `spawn ${cmd}`
    }
    const snap = expr.match(/snapActiveWindow\("(\w+)"\)/)
    if (snap) return snap[1] === "center" ? "center" : `snap ${snap[1]}`
    if (/window\.close\(\)/.test(expr)) return "close-window"
    if (/window\.cycle_next\(\{\s*next\s*=\s*false/.test(expr)) return "cycle prev"
    if (/window\.cycle_next\(\)/.test(expr)) return "cycle next"
    if (/window\.drag\(\)/.test(expr)) return "move-with-pointer"
    if (/window\.resize\(\{\s*x\s*=\s*(-?\d+),\s*y\s*=\s*(-?\d+)/.test(expr)) {
        const m = expr.match(/window\.resize\(\{\s*x\s*=\s*(-?\d+),\s*y\s*=\s*(-?\d+)/)!
        return `resize ${m[1]} ${m[2]}`
    }
    if (/window\.resize\(\)/.test(expr)) return "resize-with-pointer"
    if (/window\.float/.test(expr)) return "toggle-floating"
    if (/window\.fullscreen\(\{\s*mode\s*=\s*"maximized"/.test(expr)) return "maximize"
    if (/window\.fullscreen\(\)/.test(expr)) return "fullscreen"
    if (/window\.pseudo\(\)/.test(expr)) return "pseudo"
    const moveWs = expr.match(/window\.move\(\{\s*workspace\s*=\s*([^}]+)\}/)
    if (moveWs) return `move-to-workspace ${moveWs[1].trim() === "i" && loopValue ? loopValue : moveWs[1].trim().replace(/"/g, "")}`
    const focusDir = expr.match(/focus\(\{\s*direction\s*=\s*"(\w+)"/)
    if (focusDir) return `focus ${focusDir[1]}`
    const focusWs = expr.match(/focus\(\{\s*workspace\s*=\s*([^}]+)\}/)
    if (focusWs) return `workspace ${focusWs[1].trim() === "i" && loopValue ? loopValue : focusWs[1].trim().replace(/"/g, "")}`
    const submap = expr.match(/submap\("(\w+)"\)/)
    if (submap) return `submap ${submap[1]}`
    // Unknown dispatcher: keep its name so the sheet can still show the bind.
    const name = expr.match(/hl\.dsp\.([\w.]+)/)
    return name ? name[1] : expr.replace(/\s+/g, " ").slice(0, 60)
}

/** Every bind in a hyprland.lua (or a user's hyprland-user.lua), in file order. */
export function parseHyprBinds(lua: string): RawBind[] {
    const binds: RawBind[] = []
    // Comment lines out first: the shipped file talks about binds in prose,
    // and a `-- hl.bind(…)` in a comment is not a bind.
    const code = lua.split("\n").filter(l => !l.trimStart().startsWith("--")).join("\n")
    const loop = code.match(/for\s+i\s*=\s*(\d+)\s*,\s*(\d+)\s+do/)
    const loopRange: [number, number] | null = loop ? [parseInt(loop[1]), parseInt(loop[2])] : null
    let at = 0
    for (;;) {
        const found = code.indexOf("hl.bind(", at)
        if (found < 0) break
        const args = splitArgs(balanced(code, found + "hl.bind".length))
        at = found + "hl.bind(".length
        if (args.length < 2) continue
        const chords = luaChords(args[0], loopRange)
        chords.forEach((chord, idx) => {
            const loopValue = chords.length > 1 && loopRange ? String(loopRange[0] + idx) : null
            binds.push({ chord, action: luaAction(args[1], loopValue) })
        })
    }
    return binds
}

// ── Describing actions ──────────────────────────────────────────────────────

const IPC_DESCRIPTIONS: Record<string, string> = {
    openSettings: "Open Settings",
    toggleAppGrid: "Open the app grid",
    toggleAgent: "Open the Assistant",
    toggleBarOverlay: "Show or hide the top bar",
    togglePrism: "Open Prism search",
    toggleCC: "Open the Control Center",
    toggleNC: "Open notifications",
    focusBar: "Move keyboard focus to the top bar",
    focusDock: "Move keyboard focus to the dock",
    toggleOverview: "Open the workspace overview",
    disableComputerControl: "Stop AI computer control now",
}

const ACTION_DESCRIPTIONS: Record<string, string> = {
    "close-window": "Close the focused window",
    "minimize": "Minimize the focused window",
    "maximize": "Maximize or restore the focused window",
    "fullscreen": "Fullscreen or restore the focused window",
    "toggle-floating": "Float or tile the focused window",
    "pseudo": "Toggle pseudo-tiling",
    "center": "Centre the focused window",
    "display-selector": "Choose which display to use",
    "cycle next": "Switch to the next window",
    "cycle prev": "Switch to the previous window",
    "move-with-pointer": "Drag to move the window",
    "resize-with-pointer": "Drag to resize the window",
    "toggle-shortcuts-inhibit": "Let the focused app keep its shortcuts, or take them back",
    "submap reset": "Leave the current key mode",
    "focus left": "Focus the window on the left",
    "focus right": "Focus the window on the right",
    "focus up": "Focus the window above",
    "focus down": "Focus the window below",
    "snap left": "Snap the window to the left half",
    "snap right": "Snap the window to the right half",
    "snap top": "Snap the window to the top half",
    "snap bottom": "Snap the window to the bottom half",
    "move-to-workspace special:veltrix-dock": "Hide the focused window to the dock",
}

function describeSpawn(cmd: string): string | null {
    const ipc = cmd.match(/^veltrix-ipc\s+(\S+)/)
    if (ipc && IPC_DESCRIPTIONS[ipc[1]]) return IPC_DESCRIPTIONS[ipc[1]]
    if (/^veltrix-lock\b/.test(cmd)) return "Lock the screen"
    if (/restart\s+veltrix(-rust-shell)?\.service/.test(cmd)) return "Reload the desktop shell"
    if (/kitty\.desktop/.test(cmd)) return "Open the terminal"
    if (/Nautilus\.desktop/.test(cmd)) return "Open Files"
    if (/^grim\b/.test(cmd)) {
        const toFile = /Pictures\/Screenshot/.test(cmd)
        const region = /slurp/.test(cmd)
        if (region) return toFile ? "Screenshot a region, saved to Pictures" : "Screenshot a region, copied"
        return toFile ? "Screenshot the whole screen, saved to Pictures" : "Screenshot the whole screen, copied"
    }
    if (/wpctl set-volume.*5%\+/.test(cmd)) return "Volume up"
    if (/wpctl set-volume.*5%-/.test(cmd)) return "Volume down"
    if (/wpctl set-mute @DEFAULT_AUDIO_SINK@/.test(cmd)) return "Mute or unmute sound"
    if (/wpctl set-mute @DEFAULT_AUDIO_SOURCE@/.test(cmd)) return "Mute or unmute the microphone"
    if (/brightnessctl.*5%\+|veltrix-display-brightness up/.test(cmd)) return "Brightness up"
    if (/brightnessctl.*5%-|veltrix-display-brightness down/.test(cmd)) return "Brightness down"
    if (/veltrix-kbd-light up/.test(cmd)) return "Keyboard light up"
    if (/veltrix-kbd-light down/.test(cmd)) return "Keyboard light down"
    if (/playerctl play-pause|veltrix-media-key play-pause/.test(cmd)) return "Play or pause media"
    if (/playerctl pause|veltrix-media-key pause/.test(cmd)) return "Pause media"
    if (/playerctl next|veltrix-media-key next/.test(cmd)) return "Next track"
    if (/playerctl previous|veltrix-media-key previous/.test(cmd)) return "Previous track"
    if (/^veltrix-power-key\b/.test(cmd)) return "Power menu"
    return null
}

/** The sentence for an action; prettified raw text when nobody wrote one. */
export function describeAction(action: string): string {
    const a = action.trim().replace(/\s+/g, " ")
    if (ACTION_DESCRIPTIONS[a]) return ACTION_DESCRIPTIONS[a]
    const ws = a.match(/^workspace (\S+)$/)
    if (ws) return ws[1] === "e+1" ? "Go to the next workspace"
        : ws[1] === "e-1" ? "Go to the previous workspace"
        : `Go to workspace ${ws[1]}`
    const move = a.match(/^move-to-workspace (\S+)$/)
    if (move) return move[1] === "e+1" ? "Move the window to the next workspace"
        : move[1] === "e-1" ? "Move the window to the previous workspace"
        : `Move the window to workspace ${move[1]}`
    const resize = a.match(/^resize (-?\d+) (-?\d+)$/)
    if (resize) {
        const [x, y] = [parseInt(resize[1]), parseInt(resize[2])]
        return x > 0 ? "Make the window wider" : x < 0 ? "Make the window narrower"
            : y > 0 ? "Make the window taller" : "Make the window shorter"
    }
    if (a.startsWith("spawn ")) {
        const described = describeSpawn(a.slice("spawn ".length))
        if (described) return described
        return `Run: ${a.slice("spawn ".length)}`
    }
    return a.charAt(0).toUpperCase() + a.slice(1).replace(/[-_]/g, " ")
}

function categorize(action: string, chord: string): ShortcutCategory {
    if (/^XF86|Volume|Brightness|Mute|Play|Track|Power$/.test(chord)
        || /wpctl|brightness|playerctl|media-key|kbd-light|power-key/.test(action))
        return "Media & hardware"
    if (/grim/.test(action) || chord.includes("Print")) return "Screenshots"
    if (/workspace/.test(action)) return "Workspaces"
    if (/kitty|Nautilus/.test(action)) return "Apps"
    if (/veltrix-ipc|veltrix-lock|restart veltrix|toggle-shortcuts|submap/.test(action))
        return "Shell"
    if (/close-window|minimize|maximize|fullscreen|floating|pseudo|center|focus |cycle|snap|resize|move-with|display-selector/.test(action))
        return "Windows"
    return "Other"
}

// ── Merging ─────────────────────────────────────────────────────────────────

/**
 * Shipped binds with the user's merged over them: a chord the user rebound
 * keeps its place in the list but does the user's thing, and is marked
 * custom; a chord only the user has is appended. Later sources win.
 */
export function mergeBinds(sources: { binds: RawBind[], custom: boolean }[]): Shortcut[] {
    const byChord = new Map<string, Shortcut>()
    for (const { binds, custom } of sources) {
        for (const raw of binds) {
            const chord = normalizeChord(raw.chord)
            if (!chord || !raw.action.trim()) continue
            const action = raw.action.trim().replace(/\s+/g, " ")
            byChord.set(chord, {
                chord,
                keys: displayChord(chord, action),
                action,
                description: describeAction(action),
                category: categorize(action, chord),
                custom,
            })
        }
    }
    return [...byChord.values()]
}

/** Grouped for display, in CATEGORY_ORDER, empty groups dropped. */
export function groupShortcuts(shortcuts: Shortcut[]): { category: ShortcutCategory, items: Shortcut[] }[] {
    return CATEGORY_ORDER
        .map(category => ({ category, items: shortcuts.filter(s => s.category === category) }))
        .filter(g => g.items.length > 0)
}

/** Search matches the description, the keys, or the raw action. */
export function matchesQuery(s: Shortcut, query: string): boolean {
    const q = query.trim().toLowerCase()
    if (!q) return true
    return s.description.toLowerCase().includes(q)
        || s.keys.toLowerCase().includes(q)
        || s.action.toLowerCase().includes(q)
        || s.category.toLowerCase().includes(q)
}
