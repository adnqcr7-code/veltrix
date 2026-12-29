// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Celebration themes — a dated, reversible look for a celebration that fits
 * the month (owner, 2026-12-28: the monthly Veltrix update carries one).
 *
 * The rules, in the owner's words, as this module enforces them:
 *  - pick a celebration that fits that month and looks good;
 *  - the theme sticks for the whole month, and if the celebration itself is
 *    shorter, the theme ends when it ends (the window below IS the theme's
 *    life — outside it, nothing here paints anything);
 *  - Ramadan/Eid themes run only for their actual dates when they fall in
 *    that month (so their windows are the real dates, never a whole month);
 *  - no Pride theme;
 *  - reversible and auto-expire back to the normal look;
 *  - never break login/session (nothing here is read by the greeter, the
 *    lock screen or the portal — ThemeManager paints it, shell-only, and
 *    the greeter's mirror keeps the STORED accent);
 *  - never override a theme the user set themselves, and user settings
 *    always win: a user-set accent is never repainted, a user-picked
 *    wallpaper is never swapped, and changing either DURING the window
 *    ends that half of the celebration for good (see resolveCelebration).
 *  - dark default: a celebration is a dark look; it never flips the mode.
 *
 * This module is PURE — no GI, no settings, no clock of its own — so the
 * date/window/override logic is probeable headless
 * (scripts/dev/celebration-theme-probe.ts). core/ThemeManager.ts owns the
 * wiring: the gsettings keys, the hourly re-check, the wallpaper swap.
 */

/** One celebration's look. Dates are LOCAL calendar dates, inclusive both
 *  ends, `YYYY-MM-DD` — a celebration starts at local midnight on `start`
 *  and is gone at local midnight after `end`, wherever the machine is. */
export interface CelebrationTheme {
    /** Stable id, stored in gsettings bookkeeping (`celebration-applied`,
     *  `celebration-dismissed`). Never reuse an id for a different window. */
    id: string
    name: string
    start: string
    end: string
    /** The accent painted while active — ONLY over the factory default
     *  accent, never over one the user picked. Paint-only: it is never
     *  written to `accent-hex`, so expiry needs no restore. */
    accentHex: string
    /** The celebration's second colour, used sparingly (the popover
     *  hairline). One loud colour is the accent; this is the sparkle. */
    sparkleHex: string
    /** Glass tint for the shell chrome while active, as an `r, g, b`
     *  triple (the token engine's shape). Dark, always. */
    glassTintRgb: string
    /** Bundled wallpaper file name (defaults/wallpaper/, installed to
     *  /usr/share/veltrix/wallpapers/), swapped in ONLY over the shipped
     *  default wallpaper and restored exactly on expiry. Null = the
     *  celebration leaves the wallpaper alone. */
    wallpaper: string | null
}

/**
 * The shipped celebrations. One entry per monthly update; past entries are
 * harmless (their window has closed) and stay as the record of what ran.
 */
export const CELEBRATION_THEMES: readonly CelebrationTheme[] = [
    {
        // New Year: the celebration is the turn of the year, so the theme
        // runs the week around it and ends when that week ends — not the
        // whole of January. Obsidian/charcoal with electric cyan as the
        // loud colour and a sparing gold sparkle (the owner's palette).
        id: "new-year-2027",
        name: "New Year",
        start: "2026-12-31",
        end: "2027-01-07",
        accentHex: "#48D9E8",
        sparkleHex: "#E8C97A",
        glassTintRgb: "9, 11, 18",
        wallpaper: "wallpaper-new-year.jpg",
    },
]

/** The factory accent (schema default + DEFAULT_CONFIG's preset). A stored
 *  accent equal to this AND never explicitly picked is the one accent a
 *  celebration may paint over. */
export const FACTORY_ACCENT_HEX = "#0A84FF"  // macOS blue factory accent; moves with theme-tokens + gschema

/** Wallpaper file names that count as "the shipped default, not a pick":
 *  `wallpaper.jpg` is the canonical default and `wallpaper-midnight.jpg`
 *  is the same image in the bundled catalogue (identical bytes), so
 *  swapping over either and restoring the exact path afterwards can never
 *  lose a choice the user made. Anything else is the user's wallpaper. */
export const DEFAULT_WALLPAPER_NAMES: readonly string[] = [
    "wallpaper.jpg",
    "wallpaper-midnight.jpg",
]

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/

/** `now` as a local `YYYY-MM-DD` key. Local, not UTC: New Year starts at
 *  local midnight. String comparison on this shape is date comparison. */
export function localDateKey(now: Date): string {
    const p = (n: number) => String(n).padStart(2, "0")
    return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

/** Is `dateKey` inside the theme's window, inclusive both ends? A theme
 *  whose dates are malformed or backwards is never active — fail closed,
 *  a typo in a future entry must not paint a permanent theme. */
export function isWithinWindow(theme: CelebrationTheme, dateKey: string): boolean {
    if (!DATE_KEY.test(theme.start) || !DATE_KEY.test(theme.end)) return false
    if (theme.start > theme.end) return false
    return dateKey >= theme.start && dateKey <= theme.end
}

/** The celebration whose window contains `now`, or null. First match wins;
 *  entries must not overlap (the probe holds the shipped list to that). */
export function celebrationForDate(
    now: Date,
    themes: readonly CelebrationTheme[] = CELEBRATION_THEMES,
): CelebrationTheme | null {
    const key = localDateKey(now)
    return themes.find(t => isWithinWindow(t, key)) ?? null
}

export interface CelebrationInputs {
    now: Date
    /** The manual off switch (`celebration-themes`). False = no celebration
     *  paints, and one already applied is taken down (wallpaper restored). */
    enabled: boolean
    /** The stored accent hex (`accent-hex`), exactly as persisted. */
    storedAccentHex: string
    /** The user has explicitly picked an accent at some point
     *  (`accent-user-set`, set by ThemeManager.setAccentColor). Needed
     *  because picking the factory cyan itself is still a pick; a stored
     *  hex that merely DIFFERS from the factory one is treated as a pick
     *  even without the marker (installs from before the marker). */
    accentUserSet: boolean
    /** The desktop wallpaper's current path ("" = never set). */
    currentWallpaperPath: string
    /** Wallpaper rotation is on — the user asked the wallpaper to change on
     *  its own, so a celebration never swaps it underneath the rotation. */
    wallpaperRotationOn: boolean
    /** Id of the celebration whose wallpaper is currently applied
     *  (`celebration-applied`), "" when none. This is the bookkeeping that
     *  makes expiry restore the previous look instead of guessing. */
    appliedId: string
    /** The wallpaper path that was current before `appliedId` swapped it
     *  (`celebration-previous-wallpaper`), restored verbatim on expiry. */
    previousWallpaperPath: string
    /** Id of a celebration the user opted out of by changing the wallpaper
     *  while it was applied (`celebration-dismissed`). That celebration
     *  never re-applies its wallpaper; the accent half is unaffected. */
    dismissedId: string
    /** The celebration wallpaper's resolved absolute path, or null when the
     *  file is not on this machine (then the wallpaper half simply does
     *  not happen — the accent/glass half still does). */
    celebrationWallpaperPath: string | null
}

export type WallpaperAction =
    /** Swap the celebration wallpaper in (bookkeeping first). */
    | { kind: "apply"; theme: CelebrationTheme; path: string; previousPath: string }
    /** The window closed (or the switch went off) and the celebration
     *  wallpaper is still up: put the previous wallpaper back. */
    | { kind: "restore"; previousPath: string }
    /** The user changed the wallpaper while a celebration's was applied:
     *  theirs wins, clear the bookkeeping, never re-apply that theme. */
    | { kind: "yield"; dismissedId: string }
    | { kind: "none" }

export interface CelebrationResolution {
    /** The active celebration, or null outside every window / switched off. */
    theme: CelebrationTheme | null
    /** Why there is no theme, for the log. Null when there is one. */
    inactiveReason: "switched-off" | "outside-window" | null
    /** The accent to paint instead of the stored one, or null to paint the
     *  stored accent (user-set, or no celebration). */
    accentOverrideHex: string | null
    wallpaper: WallpaperAction
}

/** Is this path the shipped default wallpaper (or no wallpaper at all)? */
export function isDefaultWallpaper(path: string): boolean {
    if (!path) return true
    const name = path.split("/").pop() ?? ""
    return DEFAULT_WALLPAPER_NAMES.includes(name)
}

/**
 * The whole decision, pure: given the clock and the user's state, what (if
 * anything) paints, and what happens to the wallpaper. ThemeManager calls
 * this at start, hourly, and whenever a relevant setting changes, then
 * carries out the wallpaper action exactly once per state change (the
 * bookkeeping keys make a repeated call a no-op: once applied, the current
 * wallpaper IS the celebration's, so the action resolves to "none").
 */
export function resolveCelebration(input: CelebrationInputs): CelebrationResolution {
    const theme = input.enabled ? celebrationForDate(input.now) : null
    const inactiveReason = theme ? null
        : !input.enabled ? "switched-off" as const
        : "outside-window" as const

    // ── The wallpaper half ──────────────────────────────────────────────
    // Bookkeeping first: a celebration wallpaper left applied by an earlier
    // window (or by the switch going off) is taken down before anything
    // new is considered, and only while it is still the wallpaper up —
    // if the user has since picked another, theirs stays.
    let wallpaper: WallpaperAction = { kind: "none" }
    if (input.appliedId && input.appliedId !== theme?.id) {
        const applied = CELEBRATION_THEMES.find(t => t.id === input.appliedId)
        const appliedName = applied?.wallpaper ?? null
        const currentName = input.currentWallpaperPath.split("/").pop() ?? ""
        wallpaper = appliedName && currentName === appliedName
            ? { kind: "restore", previousPath: input.previousWallpaperPath }
            : { kind: "yield", dismissedId: input.appliedId }
    } else if (
        theme?.wallpaper
        && input.celebrationWallpaperPath
        && input.appliedId !== theme.id
        && input.dismissedId !== theme.id
        && !input.wallpaperRotationOn
        && isDefaultWallpaper(input.currentWallpaperPath)
    ) {
        wallpaper = {
            kind: "apply",
            theme,
            path: input.celebrationWallpaperPath,
            previousPath: input.currentWallpaperPath,
        }
    }

    // ── The accent half ─────────────────────────────────────────────────
    // Paint-only, so it needs no bookkeeping: inside the window it paints,
    // outside it the stored accent simply paints again. It never paints
    // over an accent the user picked — marker or non-factory hex either
    // one is a pick.
    const accentIsUsers = input.accentUserSet
        || input.storedAccentHex.toUpperCase() !== FACTORY_ACCENT_HEX
    const accentOverrideHex = theme && !accentIsUsers ? theme.accentHex : null

    return { theme, inactiveReason, accentOverrideHex, wallpaper }
}

function hexToRgbTriple(hex: string): string {
    const r = parseInt(hex.slice(1, 3), 16)
    const g = parseInt(hex.slice(3, 5), 16)
    const b = parseInt(hex.slice(5, 7), 16)
    return `${r}, ${g}, ${b}`
}

/**
 * The celebration's CSS, appended after the token engine's blocks in the
 * same provider (ThemeManager.applyTokens). It only re-points tokens that
 * already have readers — no token nothing reads:
 *  - `--veltrix-popover-border`: the sparkle as a faint hairline on
 *    popovers/dialogs (kit _base-layer/_components read it);
 *  - `--veltrix-bg` on the shell chrome only: the glass tint deepened
 *    toward obsidian. Chrome-scoped because the chrome skin is always
 *    dark, while the global block follows the system mode and a dark tint
 *    must never land on a light-mode window. `windowOpacity` is the
 *    config's own, so reduce-transparency and the window-background
 *    setting keep their say — user settings always win.
 * The accent itself is NOT here: it goes through the token engine's config
 * (a copy with the celebration hex), so every accent-derived token moves
 * together and Cairo painters reading Theme.accentHex agree with the CSS.
 *
 * `chromeSelectors` is the shell's chrome scope (`window#veltrix-bar` …),
 * passed in so this module stays free of shell surface names.
 */
export function celebrationCss(
    theme: CelebrationTheme,
    chromeSelectors: readonly string[],
    windowOpacity: number,
): string {
    const sparkle = hexToRgbTriple(theme.sparkleHex)
    const alpha = Math.min(1, Math.max(0, windowOpacity)).toFixed(2)
    const chrome = chromeSelectors
        .flatMap(sel => [sel, `${sel} *`])
        .join(", ")
    return [
        `/* Celebration theme: ${theme.name} (${theme.start} to ${theme.end}) */`,
        `* { --veltrix-popover-border: rgba(${sparkle}, 0.30); }`,
        chrome
            ? `${chrome} { --veltrix-bg: rgba(${theme.glassTintRgb}, ${alpha}); }`
            : "",
    ].filter(Boolean).join("\n")
}
