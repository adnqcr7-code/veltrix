// celebration-theme-probe.ts — the celebration decision, held to its rules.
//
//   npx --yes esbuild@0.28.2 scripts/dev/celebration-theme-probe.ts --bundle \
//     --platform=node --format=esm --outfile=/tmp/celebration-probe.mjs && node /tmp/celebration-probe.mjs
//
// Pure: no GI, no display, no clock (every case passes its own `now`).
// Exits non-zero on any failure. The rules under test are the owner's
// (2026-12-28): dated window, auto-expire, never override a user-set
// accent/wallpaper, manual off switch, user change during the window wins.
import {
    CELEBRATION_THEMES, FACTORY_ACCENT_HEX, celebrationCss, celebrationForDate,
    isDefaultWallpaper, isWithinWindow, localDateKey, resolveCelebration,
    type CelebrationInputs, type CelebrationTheme,
} from "../../ui/shell/core/CelebrationTheme"

let failures = 0
const check = (ok: boolean, what: string) => {
    if (ok) console.log(`ok    ${what}`)
    else { failures++; console.log(`FAIL  ${what}`) }
}

// Local noon on a date, so no timezone can push the case across midnight.
const noon = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12, 0, 0)
const NY = CELEBRATION_THEMES.find(t => t.id === "new-year-2027")!
const CELEB_PATH = "/usr/share/veltrix/wallpapers/wallpaper-new-year.jpg"
const DEFAULT_PATH = "/usr/share/veltrix/wallpaper.jpg"

const base: CelebrationInputs = {
    now: noon(2027, 1, 1),
    enabled: true,
    storedAccentHex: FACTORY_ACCENT_HEX,
    accentUserSet: false,
    currentWallpaperPath: DEFAULT_PATH,
    wallpaperRotationOn: false,
    appliedId: "",
    previousWallpaperPath: "",
    dismissedId: "",
    celebrationWallpaperPath: CELEB_PATH,
}
const resolve = (patch: Partial<CelebrationInputs>) => resolveCelebration({ ...base, ...patch })

// ── 1. The shipped list is sane ─────────────────────────────────────────
check(!!NY, "new-year-2027 is shipped")
check(NY.start === "2026-12-31" && NY.end === "2027-01-07",
      "New Year window is 2026-12-31..2027-01-07 (the week, not the month)")
check(/^#[0-9A-F]{6}$/.test(NY.accentHex) && NY.accentHex === "#48D9E8",
      "New Year accent is electric cyan #48D9E8")
check(CELEBRATION_THEMES.every(t => t.start <= t.end), "every shipped window is forwards")
check(new Set(CELEBRATION_THEMES.map(t => t.id)).size === CELEBRATION_THEMES.length,
      "celebration ids are unique")
{
    let overlap = false
    for (const a of CELEBRATION_THEMES) for (const b of CELEBRATION_THEMES)
        if (a !== b && a.start <= b.end && b.start <= a.end) overlap = true
    check(!overlap, "no two shipped windows overlap")
}

// ── 2. Window boundaries (local dates, inclusive both ends) ─────────────
check(localDateKey(noon(2026, 12, 31)) === "2026-12-31", "localDateKey is the local calendar date")
check(celebrationForDate(noon(2026, 12, 30)) === null, "2026-12-30: not yet")
check(celebrationForDate(noon(2026, 12, 31))?.id === NY.id, "2026-12-31: first day paints")
check(celebrationForDate(noon(2027, 1, 1))?.id === NY.id, "2027-01-01: paints")
check(celebrationForDate(noon(2027, 1, 7))?.id === NY.id, "2027-01-07: last day paints")
check(celebrationForDate(noon(2027, 1, 8)) === null, "2027-01-08: expired")
check(celebrationForDate(new Date(2026, 11, 31, 0, 0, 1))?.id === NY.id,
      "starts at local midnight, not UTC")
check(celebrationForDate(new Date(2027, 0, 8, 0, 0, 1)) === null,
      "gone at local midnight after the last day")

// ── 3. Malformed definitions fail closed ────────────────────────────────
const bad = (patch: Partial<CelebrationTheme>): CelebrationTheme => ({ ...NY, ...patch })
check(!isWithinWindow(bad({ start: "31-12-2026" }), "2026-12-31"), "malformed start never paints")
check(!isWithinWindow(bad({ end: "soon" }), "2027-01-01"), "malformed end never paints")
check(!isWithinWindow(bad({ start: "2027-01-07", end: "2026-12-31" }), "2027-01-01"),
      "backwards window never paints")

// ── 4. The off switch ───────────────────────────────────────────────────
{
    const r = resolve({ enabled: false })
    check(r.theme === null && r.inactiveReason === "switched-off", "switched off: no theme")
    check(r.accentOverrideHex === null, "switched off: stored accent paints")
    check(r.wallpaper.kind === "none", "switched off, nothing applied: wallpaper untouched")
    const down = resolve({ enabled: false, appliedId: NY.id, currentWallpaperPath: CELEB_PATH, previousWallpaperPath: DEFAULT_PATH })
    check(down.wallpaper.kind === "restore" && down.wallpaper.previousPath === DEFAULT_PATH,
          "switched off while applied: previous wallpaper restored")
}

// ── 5. Accent: only over the unpicked factory default ───────────────────
check(resolve({}).accentOverrideHex === NY.accentHex,
      "factory accent, unpicked: celebration accent paints")
check(resolve({ accentUserSet: true }).accentOverrideHex === null,
      "factory accent explicitly picked (marker): never painted over")
check(resolve({ storedAccentHex: "#E9873A" }).accentOverrideHex === null,
      "non-factory stored accent (pre-marker install): never painted over")
check(resolve({ storedAccentHex: "#00e5ff" }).accentOverrideHex === NY.accentHex,
      "factory accent in lower case still counts as the factory accent")
check(resolve({ now: noon(2027, 2, 1) }).accentOverrideHex === null,
      "outside the window: stored accent paints (auto-expire, nothing to restore)")

// ── 6. Wallpaper: apply only over the shipped default ───────────────────
check(isDefaultWallpaper("") && isDefaultWallpaper(DEFAULT_PATH)
      && isDefaultWallpaper("/usr/share/veltrix/wallpapers/wallpaper-midnight.jpg"),
      "unset / wallpaper.jpg / wallpaper-midnight.jpg count as the shipped default")
check(!isDefaultWallpaper("/home/user/Pictures/mine.jpg")
      && !isDefaultWallpaper("/usr/share/veltrix/wallpapers/wallpaper-violet.jpg"),
      "a user photo and a catalogue pick are the user's wallpaper")
{
    const r = resolve({})
    check(r.wallpaper.kind === "apply" && r.wallpaper.path === CELEB_PATH
          && r.wallpaper.previousPath === DEFAULT_PATH,
          "in window over the default: apply, remembering the exact previous path")
    check(resolve({ currentWallpaperPath: "" }).wallpaper.kind === "apply",
          "in window, no wallpaper ever set: apply (previous = none)")
    check(resolve({ currentWallpaperPath: "/home/user/Pictures/mine.jpg" }).wallpaper.kind === "none",
          "user-picked wallpaper: never swapped")
    check(resolve({ currentWallpaperPath: "/usr/share/veltrix/wallpapers/wallpaper-violet.jpg" }).wallpaper.kind === "none",
          "catalogue-picked wallpaper: never swapped")
    check(resolve({ wallpaperRotationOn: true }).wallpaper.kind === "none",
          "rotation on: never swapped underneath it")
    check(resolve({ dismissedId: NY.id }).wallpaper.kind === "none",
          "dismissed by an earlier change: never re-applies")
    check(resolve({ celebrationWallpaperPath: null }).wallpaper.kind === "none",
          "celebration file missing on this machine: wallpaper half skipped")
    check(resolve({ celebrationWallpaperPath: null }).accentOverrideHex === NY.accentHex,
          "…but the accent half still paints")
    check(resolve({ appliedId: NY.id, currentWallpaperPath: CELEB_PATH, previousWallpaperPath: DEFAULT_PATH }).wallpaper.kind === "none",
          "already applied: repeat resolve is a no-op (idempotent)")
}

// ── 7. Expiry and yield ─────────────────────────────────────────────────
{
    const expired = resolve({
        now: noon(2027, 1, 8), appliedId: NY.id,
        currentWallpaperPath: CELEB_PATH, previousWallpaperPath: DEFAULT_PATH,
    })
    check(expired.theme === null && expired.inactiveReason === "outside-window",
          "after the window: no theme")
    check(expired.wallpaper.kind === "restore" && expired.wallpaper.previousPath === DEFAULT_PATH,
          "after the window: exact previous wallpaper restored")
    const expiredNone = resolve({
        now: noon(2027, 1, 8), appliedId: NY.id,
        currentWallpaperPath: CELEB_PATH, previousWallpaperPath: "",
    })
    check(expiredNone.wallpaper.kind === "restore" && expiredNone.wallpaper.previousPath === "",
          "previous was unset: restore reports none (caller uses the shipped default)")
    const yielded = resolve({
        now: noon(2027, 1, 8), appliedId: NY.id,
        currentWallpaperPath: "/home/user/Pictures/mine.jpg", previousWallpaperPath: DEFAULT_PATH,
    })
    check(yielded.wallpaper.kind === "yield" && yielded.wallpaper.dismissedId === NY.id,
          "user changed wallpaper during the window: theirs wins, celebration dismissed")
    const yieldedInWindow = resolve({
        appliedId: NY.id, currentWallpaperPath: "/home/user/Pictures/mine.jpg",
        previousWallpaperPath: DEFAULT_PATH,
    })
    check(yieldedInWindow.wallpaper.kind === "none",
          "in window with bookkeeping still set: no fight (yield is settled at expiry/off)")
}

// ── 8. CSS: only tokens with readers, chrome-scoped tint ────────────────
{
    const css = celebrationCss(NY, ["window#veltrix-bar", "window#veltrix-dock"], 1)
    check(css.includes("--veltrix-popover-border: rgba(232, 201, 122, 0.30)"),
          "sparkle gold #E8C97A as the popover hairline")
    check(css.includes("window#veltrix-bar, window#veltrix-bar *, window#veltrix-dock, window#veltrix-dock *"),
          "glass tint is chrome-scoped (never lands on a light-mode window)")
    check(css.includes("--veltrix-bg: rgba(9, 11, 18, 1.00)"),
          "obsidian glass tint at the config's own window opacity")
    check(celebrationCss(NY, ["window#veltrix-bar"], 0.78).includes("rgba(9, 11, 18, 0.78)"),
          "window-background setting keeps its say over the tint alpha")
    check(!css.includes("--veltrix-accent"),
          "accent is not in the CSS (it goes through the token config, one source)")
}

console.log(failures === 0 ? "\nall ok" : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
