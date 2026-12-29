// Unit tests for the shared Apple motion system (core/motion.ts).
// Run: node ui/shell/core/motion.test.mjs   (pure math, no GTK/GJS needed)
import assert from "node:assert/strict"
import {
    BEZIER, CSS_EASE, DUR, EASE, SPRING, Spring, simulateSpring,
    dockMagnification, dockRowScales, anchorOffset, surfaceAt,
    MENU_MOTION, motionMs, gtkMs, setReducedMotionProvider,
} from "./motion.ts"

let passed = 0
const test = (name, fn) => { fn(); passed++; console.log(`ok ${passed} - ${name}`) }
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`)

// ── Easing curves ────────────────────────────────────────────────────────────
test("every easing curve is monotonic, pinned at 0 and 1", () => {
    for (const [name, fn] of Object.entries(EASE)) {
        assert.equal(fn(0), 0, name)
        assert.equal(fn(1), 1, name)
        let prev = 0
        for (let i = 1; i <= 200; i++) {
            const y = fn(i / 200)
            assert.ok(y >= prev - 1e-9, `${name} not monotonic at t=${i / 200}`)
            assert.ok(y >= 0 && y <= 1.0001, `${name} out of range: ${y}`)
            prev = y
        }
    }
})

test("entrance/gentle decelerate: most travel happens early (Apple landing)", () => {
    // Halfway through the duration, an entrance is already ~85%+ arrived;
    // a linear/robotic curve would be at 50%, ease-in-out at 50%.
    assert.ok(EASE.entrance(0.5) > 0.85, `entrance(0.5)=${EASE.entrance(0.5)}`)
    assert.ok(EASE.gentle(0.5) > 0.80, `gentle(0.5)=${EASE.gentle(0.5)}`)
    assert.ok(EASE.exit(0.5) < 0.25, `exit(0.5)=${EASE.exit(0.5)} (accelerates away)`)
})

test("CSS strings match the token control points", () => {
    assert.equal(CSS_EASE.entrance, "cubic-bezier(0.16, 1, 0.3, 1)")
    assert.equal(CSS_EASE.gentle, "cubic-bezier(0.22, 1, 0.36, 1)")
    for (const [k, b] of Object.entries(BEZIER))
        assert.ok(CSS_EASE[k].includes(String(b.x1)), k)
})

test("durations stay in the Apple bands, exits shorter than entrances", () => {
    assert.ok(DUR.hover >= 120 && DUR.micro <= 200)
    assert.ok(DUR.ui >= 250 && DUR.ui <= 450)
    assert.ok(DUR.menuOut < DUR.menuIn && DUR.popoverOut < DUR.popoverIn)
    assert.ok(DUR.windowClose < DUR.windowOpen)
    assert.ok(DUR.stagger >= 40 && DUR.stagger <= 80)
})

// ── Springs ──────────────────────────────────────────────────────────────────
test("every spring preset settles on target and stops", () => {
    for (const [name, preset] of Object.entries(SPRING)) {
        const frames = simulateSpring(preset, 3)
        const last = frames[frames.length - 1]
        near(last.x, 1, 1e-3, `${name} final`)
        assert.ok(last.t < 2, `${name} took ${last.t}s to settle`)
        assert.ok(frames.every(f => Number.isFinite(f.x) && Number.isFinite(f.v)), name)
    }
})

test("overshoot is spent sparingly: only bouncyDock really overshoots", () => {
    const peak = p => Math.max(...simulateSpring(p, 2).map(f => f.x))
    assert.ok(peak(SPRING.bouncyDock) > 1.06, `bouncy peak ${peak(SPRING.bouncyDock)}`)
    for (const name of ["snappy", "gentle", "island", "notification", "window", "menu"])
        assert.ok(peak(SPRING[name]) < 1.03, `${name} peak ${peak(SPRING[name])}`)
})

test("spring response ordering: menu/snappy land before gentle", () => {
    const settle = p => simulateSpring(p, 3).at(-1).t
    assert.ok(settle(SPRING.menu) < settle(SPRING.gentle))
    assert.ok(settle(SPRING.snappy) < settle(SPRING.gentle))
})

test("retargeting preserves velocity (interruptibility)", () => {
    const s = new Spring(0, SPRING.island)
    s.retarget(100)
    for (let i = 0; i < 10; i++) s.step(1 / 60, false)
    const v = s.velocity
    assert.ok(v > 0, "moving toward first target")
    s.retarget(0)  // user reverses mid-flight
    assert.equal(s.velocity, v, "velocity must survive retarget untouched")
    // …and it still settles on the new target.
    for (let i = 0; i < 600 && s.step(1 / 60, false); i++) {}
    near(s.current, 0, 0.3, "settles after reversal")
})

test("a stalled frame clock (huge dt) cannot diverge the spring", () => {
    const s = new Spring(0, SPRING.snappy)
    s.retarget(50)
    s.step(5, false)  // 5 s stall in one frame — the 2026-07-18 dock bug
    assert.ok(Number.isFinite(s.current) && Math.abs(s.current) < 500, `current=${s.current}`)
    for (let i = 0; i < 600 && s.step(1 / 60, false); i++) {}
    near(s.current, 50, 0.3, "settles after stall")
})

test("reduced motion snaps springs and collapses durations", () => {
    const s = new Spring(0, SPRING.bouncyDock)
    s.retarget(100)
    assert.equal(s.step(1 / 60, true), false)
    assert.equal(s.current, 100)
    assert.equal(motionMs(320, { reduced: true }), 0)
    assert.equal(motionMs(320, { reduced: true, fadeOnly: true }), DUR.reducedFade)
    assert.equal(motionMs(320, { reduced: false }), 320)
    assert.equal(gtkMs(DUR.islandSwap, true), 0)
    setReducedMotionProvider(() => true)
    assert.equal(motionMs(320), 0)
    setReducedMotionProvider(() => false)
    assert.equal(motionMs(320), 320)
})

// ── Dock magnification ───────────────────────────────────────────────────────
test("magnification: peak under pointer, symmetric, falls to 1", () => {
    near(dockMagnification(0, 1.9), 1.9, 1e-9, "peak")
    for (const d of [0.5, 1, 1.7, 3])
        near(dockMagnification(d), dockMagnification(-d), 1e-12, `symmetry at ${d}`)
    assert.ok(dockMagnification(6) < 1.001, "far icons rest at 1")
    let prev = Infinity
    for (let d = 0; d <= 4; d += 0.1) {
        const s = dockMagnification(d)
        assert.ok(s < prev, `falloff not monotonic at ${d}`)
        prev = s
    }
    // Neighbours of a hovered icon grow meaningfully but less (macOS feel):
    assert.ok(dockMagnification(1) > 1.4 && dockMagnification(1) < 1.75,
        `neighbour scale ${dockMagnification(1)}`)
})

test("dock row scales peak at the pointer slot", () => {
    const row = dockRowScales(3, 7)
    assert.equal(Math.max(...row), row[3])
    near(row[2], row[4], 1e-12, "row symmetry")
    assert.ok(row[0] < row[1] && row[1] < row[2] && row[2] < row[3])
})

// ── Anchor growth / surface specs ────────────────────────────────────────────
test("anchorOffset keeps the anchor point fixed while scaling", () => {
    const w = 240, h = 320, s = 0.96, anchor = { x: 0.5, y: 0 }
    const { dx, dy } = anchorOffset(w, h, s, anchor)
    // Anchor point after scale+translate must equal the anchor before.
    near(s * (anchor.x * w) + dx, anchor.x * w, 1e-9, "anchor x fixed")
    near(s * (anchor.y * h) + dy, anchor.y * h, 1e-9, "anchor y fixed")
    assert.deepEqual(anchorOffset(w, h, 1, anchor), { dx: 0, dy: 0 })
})

test("surfaceAt interpolates menu spec from anchor state to rest", () => {
    const a = surfaceAt(MENU_MOTION, 0), b = surfaceAt(MENU_MOTION, 1)
    near(a.scale, 0.96, 1e-9, "menu scaleFrom")
    assert.equal(a.opacity, 0)
    near(b.scale, 1, 1e-9, "menu rest scale")
    assert.equal(b.opacity, 1)
    assert.equal(b.translatePx, 0)
})

console.log(`\n${passed} tests passed`)
