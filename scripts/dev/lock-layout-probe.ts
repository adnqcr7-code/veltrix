// lock-layout-probe — the lock-screen layout editor's safety math, headless.
//
//   ./scripts/bundle.sh --js scripts/dev/lock-layout-probe.ts /tmp/lock-layout-probe.js \
//     && gjs -m /tmp/lock-layout-probe.js
//
// No window, no GTK. Covers what must never break on an auth surface:
// corrupt config → default layout, positions clamped on-screen with the
// overscan inset, snap guides, presets, config round-trip (user copy +
// greeter mirror), and the keyboard focus order. The config files it
// touches are backed up and restored, so it is safe on a real install.

import GLib from "gi://GLib"
import {
    LAYOUT_DEFAULTS, FOCUS_ORDER, OVERSCAN_PX,
    sanitiseLayout, presetLayout, clampCentrePx, snapCentrePx,
    readLockLayout, writeLockLayout, syncLayoutClock,
} from "../../ui/lib/lock-layout"

let failures = 0
const check = (name: string, cond: boolean, detail = "") => {
    if (cond) print(`ok   ${name}`)
    else { failures++; printerr(`FAIL ${name} ${detail}`) }
}
const eq = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b)

// ── Fail-safe sanitise ───────────────────────────────────────────────────
check("null → defaults", eq(sanitiseLayout(null), LAYOUT_DEFAULTS))
check("string → defaults", eq(sanitiseLayout("garbage"), LAYOUT_DEFAULTS))
check("array → defaults-ish", eq(sanitiseLayout([1, 2]).pill, LAYOUT_DEFAULTS.pill))
const wild = sanitiseLayout({
    clock: { x: 5, y: -3, size: 99, style: "comic-sans", color: "red" },
    avatar: { x: NaN, y: "top", size: 10000, shape: "hexagon", ringWidth: -2, ringColor: "#12" },
    identity: { size: 0, hidden: "yes" },
    pill: { x: 0, y: 1, width: 10, arrowColor: 42, tintOpacity: 7 },
    focusRing: { enabled: "no", color: "#GGGGGG" },
    power: { x: Infinity, y: 0.5, color: "#AABBCC" },
})
check("off-screen clock clamped", wild.clock.x <= 0.98 && wild.clock.y >= 0.02, JSON.stringify(wild.clock))
check("clock size bounded", wild.clock.size === 2.2)
check("unknown style → default", wild.clock.style === LAYOUT_DEFAULTS.clock.style)
check("bad colour → default", wild.clock.color === LAYOUT_DEFAULTS.clock.color)
check("NaN pos → default", wild.avatar.x === LAYOUT_DEFAULTS.avatar.x)
check("avatar size bounded", wild.avatar.size === 220)
check("ring width floored at 0", wild.avatar.ringWidth === 0)
check("pill width floor is auth-safe", wild.pill.width === 260, `${wild.pill.width}`)
check("tint opacity bounded", wild.pill.tintOpacity === 0.85)
check("focus ring stays on unless boolean false", wild.focusRing.enabled === true)
check("hex colour normalised", wild.power.color === "#aabbcc")
check("identity hidden only on true", wild.identity.hidden === false)

// ── Clamp math (overscan-safe, any surface) ──────────────────────────────
for (const [W, H] of [[1920, 1080], [1366, 768], [800, 600], [3840, 2160]]) {
    const c = clampCentrePx(-500, 99999, 400, 52, W, H)
    check(`clamp corner ${W}x${H}`,
        c.x - 200 >= OVERSCAN_PX - 0.01 && c.y + 26 <= H - OVERSCAN_PX + 0.01,
        JSON.stringify(c))
    const c2 = clampCentrePx(W + 500, -500, 400, 52, W, H)
    check(`clamp opposite ${W}x${H}`,
        c2.x + 200 <= W - OVERSCAN_PX + 0.01 && c2.y - 26 >= OVERSCAN_PX - 0.01,
        JSON.stringify(c2))
}
const oversize = clampCentrePx(0, 0, 4000, 52, 1920, 1080)
check("oversize element centres", oversize.x === 960)

// ── Snap guides ──────────────────────────────────────────────────────────
const snapC = snapCentrePx(963, 300, 1920, 1080, [])
check("snap to centre x", snapC.x === 960 && snapC.guideX === 960 && snapC.guideY === null)
const snapO = snapCentrePx(500, 737, 1920, 1080, [{ x: 960, y: 734 }])
check("snap to other element y", snapO.y === 734 && snapO.guideY === 734)
const snapNone = snapCentrePx(500, 300, 1920, 1080, [{ x: 960, y: 734 }])
check("no snap outside threshold", snapNone.guideX === null && snapNone.guideY === null
    && snapNone.x === 500 && snapNone.y === 300)

// ── Presets ──────────────────────────────────────────────────────────────
check("macos preset = defaults", eq(presetLayout("macos"), LAYOUT_DEFAULTS))
const depthPreset = presetLayout("depth")
check("depth preset huge clock", depthPreset.clock.size === 1.5 && depthPreset.clock.style === "condensed")
check("depth preset pill below clock", depthPreset.pill.y > depthPreset.clock.y)
const minimal = presetLayout("minimal")
check("minimal hides identity, small clock", minimal.identity.hidden && minimal.clock.size < 0.6)
for (const id of ["macos", "depth", "minimal"] as const) {
    const l = presetLayout(id)
    const pill = clampCentrePx(l.pill.x * 1366, l.pill.y * 768, l.pill.width, 52, 1366, 768)
    check(`${id} pill on-screen at 1366x768`,
        pill.x - l.pill.width / 2 >= 0 && pill.y + 26 <= 768)
}

// ── Focus order ──────────────────────────────────────────────────────────
check("focus order password first", FOCUS_ORDER[0] === "password" && FOCUS_ORDER[1] === "arrow")

// ── Config round-trip (backed up + restored) ─────────────────────────────
const userPath = `${GLib.get_user_config_dir()}/veltrix/lock-layout.json`
const mirrorPath = "/var/tmp/veltrix/lock-layout.json"
const backup = (path: string): string | null => {
    try {
        const [ok, data] = GLib.file_get_contents(path)
        return ok ? new TextDecoder().decode(data as Uint8Array) : null
    } catch { return null }
}
const userBackup = backup(userPath)
const mirrorBackup = backup(mirrorPath)
try {
    const custom = presetLayout("depth")
    custom.avatar.size = 160
    custom.avatar.ringColor = "#48d9e8"
    custom.pill.arrowColor = "#ff2d78"
    custom.focusRing.color = "#48d9e8"
    custom.pill.x = 0.5
    custom.pill.y = 0.82
    writeLockLayout(custom)
    check("user round-trip", eq(readLockLayout("user"), sanitiseLayout(custom)))
    check("mirror round-trip (greeter, per user)",
        eq(readLockLayout("mirror", GLib.get_user_name()), sanitiseLayout(custom)))
    check("mirror unknown user → defaults",
        eq(readLockLayout("mirror", "no-such-user-xyz"), LAYOUT_DEFAULTS))

    syncLayoutClock({ style: "serif", size: 1.2 })
    const synced = readLockLayout("user")
    check("depth-panel clock sync folds into layout",
        synced.clock.style === "serif" && synced.clock.size === 1.2 && synced.avatar.size === 160)

    // Corrupt file on disk → default layout, never a throw.
    GLib.file_set_contents(userPath, "{not json!!")
    check("corrupt file → defaults", eq(readLockLayout("user"), LAYOUT_DEFAULTS))
    GLib.file_set_contents(userPath, JSON.stringify({ pill: { width: 1, x: 9, y: 9 } }))
    const partial = readLockLayout("user")
    check("partial file → bounded + defaults elsewhere",
        partial.pill.width === 260 && partial.clock.size === LAYOUT_DEFAULTS.clock.size)
} finally {
    if (userBackup !== null) GLib.file_set_contents(userPath, userBackup)
    else { try { GLib.unlink(userPath) } catch { /* was absent */ } }
    if (mirrorBackup !== null) GLib.file_set_contents(mirrorPath, mirrorBackup)
    else { try { GLib.unlink(mirrorPath) } catch { /* was absent */ } }
}

if (failures) {
    printerr(`lock-layout-probe: ${failures} FAILURE(S)`)
    imports.system.exit(1)
}
print("lock-layout-probe: all ok")
