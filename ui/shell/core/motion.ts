/**
 * motion.ts — the one Apple motion system for the shell (macOS-copy lane).
 *
 * Every surface that moves should take its timing from here instead of
 * inventing a duration or a curve inline. Two families, used the way macOS
 * uses them:
 *
 *   1. SPRINGS for anything physical or interruptible — dock magnification
 *      and bounce, the island morph, notification slide-in, window
 *      open/minimize, overview/Launchpad zoom. A spring has no fixed
 *      duration: it has a target, and retargeting it mid-flight PRESERVES
 *      VELOCITY, which is the single biggest reason macOS motion feels
 *      alive instead of canned. If the user can interrupt it, spring it.
 *   2. BÉZIER EASING for short, non-interruptible state changes — hover,
 *      press, menu/popover fade+scale, crossfades. Entrance curves
 *      decelerate hard (fast start, long soft landing); exits accelerate
 *      away and are always shorter than their entrance.
 *
 * ## How to adopt it (other surfaces)
 *
 *   import { SPRING, Spring, EASE, DUR, MENU_MOTION, gtkMs } from "../../core/motion"
 *
 *   - Frame-clock widget: keep a `Spring`, call `spring.retarget(x)` when
 *     the goal changes (velocity is kept), `spring.step(dtSeconds)` per
 *     tick, paint `spring.current`. Stop ticking when step() returns false.
 *   - Gtk.Stack / Gtk.Revealer: GTK owns the interpolation and its easing
 *     is NOT settable (internal ease-in-out — a hard GTK limit, see below).
 *     All you control is the duration: `transition_duration: gtkMs(DUR.ui)`.
 *   - CSS/SCSS: use the `CSS_EASE` strings verbatim, e.g.
 *     `transition: opacity 160ms cubic-bezier(0.16, 1, 0.3, 1);`
 *     (the SCSS mirror tokens live in ui/lib/veltrix-kit/styles/_tokens.scss;
 *     keep the two in step — Cairo/GTK CSS cannot read this file).
 *   - Reduced motion: call `setReducedMotionProvider(reduceMotion)` once
 *     (core/ReduceMotion.ts) or pass the flag explicitly. Springs then
 *     snap to target, durations collapse to 0 (or a short crossfade where
 *     the spec says so). Travel is removed, the feature is not.
 *
 * ## Frame budget / GTK-GJS limits (read before animating anything)
 *
 *   - Animate OPACITY and snapshot/Cairo transforms only. Animating
 *     margin, size requests or allocation forces a relayout of the subtree
 *     every frame (layout thrash) and text re-rounds/jitters by a pixel.
 *   - NO CSS `transform: scale/translate` on clickable widgets — GTK
 *     honours it visually but hit-testing does not follow (repo rule B9).
 *     Grow/shrink a clickable through common/ScaleRevealer.ts (snapshot
 *     transform, ends at identity) or paint the scale in Cairo.
 *   - Gtk.Stack/Gtk.Revealer transitions cannot take a custom curve; their
 *     internal ease-in-out is exactly the "robotic" feel this module exists
 *     to replace, so prefer a Spring + opacity/Cairo where the surface
 *     allows it, and use gtkMs() durations where it does not.
 *   - Window open/close/minimize and workspace motion belong to the
 *     COMPOSITOR (Hyalo), not the shell. WINDOW_MOTION below is the spec
 *     to hand it; the shell cannot paint another app's window.
 *   - The frame clock can stall (occluded surface → ~60 Hz fallback, dt
 *     spikes). Spring.step() substeps internally for exactly this reason —
 *     never integrate a spring with a raw frame dt (see DockPhysics.ts,
 *     2026-07-18: an unsubstepped slide diverged to 1e+68 px).
 *
 * This module is PURE (no gi:// imports) so its math is unit-tested under
 * plain node: `node ui/shell/core/motion.test.mjs`.
 */

// ─── Easing curves (cubic Bézier control points) ────────────────────────────

export interface Bezier { x1: number; y1: number; x2: number; y2: number }

/** The Apple family. Entrance = fast attack, long decelerate landing. */
export const BEZIER = {
    /** Smooth entrance — panels, popovers, anything arriving. */
    entrance:   { x1: 0.16, y1: 1,    x2: 0.30, y2: 1 },
    /** Gentle movement — small shifts, tile/content settles. */
    gentle:     { x1: 0.22, y1: 1,    x2: 0.36, y2: 1 },
    /** Cinematic transition — full-surface morphs, overview zoom. */
    cinematic:  { x1: 0.65, y1: 0,    x2: 0.35, y2: 1 },
    /** Controlled acceleration — exits only; pair with a shorter duration. */
    exit:       { x1: 0.70, y1: 0,    x2: 0.84, y2: 0 },
    /** Legacy system curves, kept so old surfaces can name what they had.
     *  $ease / $ease-emphasized in _tokens.scss. Prefer entrance/gentle. */
    standard:   { x1: 0.40, y1: 0,    x2: 0.20, y2: 1 },
    emphasized: { x1: 0.20, y1: 0,    x2: 0,    y2: 1 },
} as const

export type EaseName = keyof typeof BEZIER

/** CSS spelling of each curve, for SCSS/CSS adoption verbatim. */
export const CSS_EASE: Record<EaseName, string> = Object.fromEntries(
    Object.entries(BEZIER).map(([k, b]) => [k, `cubic-bezier(${b.x1}, ${b.y1}, ${b.x2}, ${b.y2})`]),
) as Record<EaseName, string>

/**
 * Evaluate a cubic Bézier easing at progress t ∈ [0,1].
 * Bisection on x(u)=t (24 iterations ≈ 1e-7, far below a pixel); Newton is
 * unstable where these curves run near-vertical, which entrance/gentle do.
 */
export function cubicBezier(b: Bezier, t: number): number {
    if (t <= 0) return 0
    if (t >= 1) return 1
    const at = (u: number, a: number, c: number) => {
        const v = 1 - u
        return 3 * v * v * u * a + 3 * v * u * u * c + u * u * u
    }
    let lo = 0, hi = 1, u = t
    for (let i = 0; i < 24; i++) {
        u = (lo + hi) / 2
        if (at(u, b.x1, b.x2) < t) lo = u; else hi = u
    }
    return at(u, b.y1, b.y2)
}

/** Named easing functions: EASE.entrance(t) → eased progress. */
export const EASE: Record<EaseName, (t: number) => number> = Object.fromEntries(
    Object.entries(BEZIER).map(([k, b]) => [k, (t: number) => cubicBezier(b, t)]),
) as Record<EaseName, (t: number) => number>

// ─── Durations (ms) ─────────────────────────────────────────────────────────
// Micro 120–200, UI 250–450 (apple-motion skill). Exits ≈ 0.65× entrances:
// macOS never makes you watch something leave as long as it took to arrive.

export const DUR = {
    hover:        120,  // hover/press tint
    micro:        160,  // small state change, chip swap fade
    menuIn:       220,  // menu/popover scale+fade from anchor
    menuOut:      140,
    ui:           320,  // default panel/surface transition
    islandSwap:   340,  // compact capsule mutation (was an inline 350)
    popoverIn:    280,
    popoverOut:   180,
    windowOpen:   380,  // compositor spec (see WINDOW_MOTION)
    windowClose:  240,
    minimize:     520,  // genie/scale into the dock (compositor spec)
    restore:      460,
    overview:     450,  // Mission Control zoom in/out
    launchpad:    400,  // Launchpad fade+scale
    stagger:       50,  // per-item delay in a staggered group (40–80)
    reducedFade:  120,  // the crossfade reduced motion keeps
} as const

// ─── Springs ────────────────────────────────────────────────────────────────
// Specified the Apple way — response (seconds to mostly arrive) and damping
// ratio ζ — then converted: ω = 2π/response, stiffness k = ω², damping
// c = 2ζω. ζ = 1 is critically damped (no overshoot); ζ < 1 overshoots by
// exp(-πζ/√(1-ζ²)). Overshoot is spent sparingly: only the dock bounce and
// a whisper in the island/notification springs.

export interface SpringPreset {
    response: number      // seconds
    dampingRatio: number  // ζ
    stiffness: number     // k, derived
    damping: number       // c, derived
}

export function springPreset(response: number, dampingRatio: number): SpringPreset {
    const omega = (2 * Math.PI) / response
    return {
        response,
        dampingRatio,
        stiffness: omega * omega,
        damping: 2 * dampingRatio * omega,
    }
}

export const SPRING = {
    /** Dock magnification/autohide, reorder slide. Near-critical: tracks the
     *  pointer, settles without wobble. (Existing dock: k=320 c=38, ζ≈1.06;
     *  this is the same response with the overdamped drag taken out.) */
    snappy:       springPreset(0.35, 0.86),
    /** Panels, overview/Launchpad zoom, large-surface settles. */
    gentle:       springPreset(0.55, 0.92),
    /** Dock icon launch bounce — the one place real overshoot (~11%) reads
     *  as macOS. Never use for panels or text. */
    bouncyDock:   springPreset(0.50, 0.58),
    /** Activity Island capsule morph/swap. */
    island:       springPreset(0.42, 0.84),
    /** Notification banner slide-in from the top-right. */
    notification: springPreset(0.48, 0.82),
    /** Window open/restore (compositor spec). */
    window:       springPreset(0.45, 0.90),
    /** Menu/popover when driven by a spring instead of EASE.entrance. */
    menu:         springPreset(0.32, 0.90),
} as const

export type SpringName = keyof typeof SPRING

/**
 * One spring channel. Semi-implicit Euler, substepped at ≤1/240 s so a
 * stalled frame clock (dt spike) can never diverge it — stability is a
 * property of the substep, not of dt (DockPhysics.ts, 2026-07-18).
 */
export class Spring {
    current: number
    target: number
    velocity = 0
    preset: SpringPreset
    /** Settle thresholds, in the channel's own units (px, scale, …). */
    snapPos: number
    snapVel: number

    constructor(initial: number, preset: SpringPreset = SPRING.snappy, snapPos = 0.3, snapVel = 0.5) {
        this.current = initial
        this.target = initial
        this.preset = preset
        this.snapPos = snapPos
        this.snapVel = snapVel
    }

    /** New goal, SAME velocity — the interruptibility rule. Never zero the
     *  velocity on retarget; that is what makes motion feel canned. */
    retarget(target: number): void {
        this.target = target
    }

    /** Jump with no travel (reduced motion, first paint, teleport). */
    snap(target = this.target): void {
        this.current = target
        this.target = target
        this.velocity = 0
    }

    get settled(): boolean {
        return Math.abs(this.target - this.current) < this.snapPos
            && Math.abs(this.velocity) < this.snapVel
    }

    /**
     * Advance by dt seconds. Returns true while still moving (keep the
     * frame tick alive), false once settled (stop ticking — a settled
     * spring must cost nothing per frame).
     */
    step(dt: number, reduced = reducedMotion()): boolean {
        if (reduced) { this.snap(); return false }
        if (this.settled) { this.snap(); return false }
        const { stiffness: k, damping: c } = this.preset
        let rem = Math.min(dt, 0.1)  // a longer stall is a teleport, not physics
        const H = 1 / 240
        while (rem > 1e-9) {
            const h = rem > H ? H : rem
            this.velocity += (k * (this.target - this.current) - c * this.velocity) * h
            this.current += this.velocity * h
            rem -= h
        }
        if (this.settled) { this.snap(); return false }
        return true
    }
}

/** Simulate a spring 0→1 (or from→to) at 240 Hz; for tests and previews. */
export function simulateSpring(
    preset: SpringPreset, seconds = 2, from = 0, to = 1,
): Array<{ t: number; x: number; v: number }> {
    const s = new Spring(from, preset, 1e-3, 5e-3)
    s.retarget(to)
    const out = [{ t: 0, x: s.current, v: s.velocity }]
    const dt = 1 / 240
    for (let t = dt; t <= seconds + 1e-9; t += dt) {
        const moving = s.step(dt, false)
        out.push({ t, x: s.current, v: s.velocity })
        if (!moving) break
    }
    return out
}

// ─── Dock magnification ─────────────────────────────────────────────────────
// Gaussian falloff, matching the curve DockPhysics.ts already ships
// (σ = 1.1 slots): peak scale under the pointer, symmetric, →1 far away.
// Kept here as the shared spec so dock, Launchpad-adjacent grids and any
// future magnifying row agree on one curve.

export function dockMagnification(
    distanceSlots: number, maxScale = 1.9, sigmaSlots = 1.1,
): number {
    const d = distanceSlots / sigmaSlots
    return 1 + (maxScale - 1) * Math.exp(-0.5 * d * d)
}

/** Target scales for a row of icons given the pointer's slot position. */
export function dockRowScales(
    pointerSlot: number, count: number, maxScale = 1.9, sigmaSlots = 1.1,
): number[] {
    return Array.from({ length: count }, (_, i) =>
        dockMagnification(i - pointerSlot, maxScale, sigmaSlots))
}

// ─── Surface specs ──────────────────────────────────────────────────────────
// Numbers a surface (or the compositor) implements; scale/opacity/translate
// only, per the frame budget above. `anchor` is the transform-origin as a
// fraction of the surface (0,0 = top-left) — menus grow FROM the thing
// that opened them, never from their own centre.

export interface SurfaceMotion {
    durationMs: number
    ease: EaseName
    scaleFrom: number
    opacityFrom: number
    /** Travel in px at the start, closing to 0. Sign = direction of arrival. */
    translateFromPx: number
    anchor: { x: number; y: number }
}

export const MENU_MOTION: SurfaceMotion = {
    durationMs: DUR.menuIn, ease: "entrance",
    scaleFrom: 0.96, opacityFrom: 0, translateFromPx: -4,
    anchor: { x: 0.5, y: 0 },  // grows down out of the menu-bar item
}
export const MENU_MOTION_OUT: SurfaceMotion = {
    durationMs: DUR.menuOut, ease: "exit",
    scaleFrom: 0.98, opacityFrom: 0, translateFromPx: -2,
    anchor: { x: 0.5, y: 0 },
}
export const POPOVER_MOTION: SurfaceMotion = {
    durationMs: DUR.popoverIn, ease: "entrance",
    scaleFrom: 0.94, opacityFrom: 0, translateFromPx: 0,
    anchor: { x: 0.5, y: 0 },  // set to the real anchor point per popover
}

/** Compositor spec — the shell cannot paint other apps' windows. */
export const WINDOW_MOTION = {
    open:     { durationMs: DUR.windowOpen,  spring: SPRING.window, scaleFrom: 0.96, opacityFrom: 0 },
    close:    { durationMs: DUR.windowClose, ease: "exit" as EaseName, scaleTo: 0.97, opacityTo: 0 },
    minimize: { durationMs: DUR.minimize,    spring: SPRING.gentle, note: "genie/scale into dock icon; compositor-owned" },
    restore:  { durationMs: DUR.restore,     spring: SPRING.window, note: "reverse of minimize, velocity preserved" },
} as const

/** Mission Control: windows shrink into the overview, desktop scales back. */
export const OVERVIEW_MOTION = {
    durationMs: DUR.overview, ease: "cinematic" as EaseName, spring: SPRING.gentle,
    windowScaleTo: 0.82, desktopScaleTo: 0.96, opacityFrom: 0,
} as const

/** Launchpad: grid arrives slightly large and settles, fading in. */
export const LAUNCHPAD_MOTION = {
    durationMs: DUR.launchpad, ease: "gentle" as EaseName, spring: SPRING.gentle,
    scaleFrom: 1.06, opacityFrom: 0, staggerMs: DUR.stagger,
} as const

/** Notification banner: springs in from the right edge, fades as it lands. */
export const NOTIFICATION_MOTION = {
    spring: SPRING.notification, translateFromPx: 380, opacityFrom: 0,
    dismissMs: 200, dismissEase: "exit" as EaseName,
} as const

export const ISLAND_MOTION = {
    spring: SPRING.island,
    compactSwapMs: DUR.islandSwap,
    /** CC tile entrance (BaseIsland): opacity only — the panel's own
     *  ScaleRevealer owns the geometry; a second transform would fight it. */
    tileEntranceMs: 260, tileOpacityFrom: 0.4, tileEase: "gentle" as EaseName,
} as const

export const DOCK_MOTION = {
    magnifySpring: SPRING.snappy,
    bounceSpring: SPRING.bouncyDock,
    bounceHeightPx: 28,          // launch bounce apex at rest icon size
    autohideSpring: SPRING.snappy,
    sigmaSlots: 1.1,
} as const

/**
 * Translation that keeps `anchor` (fraction of w/h) fixed while scaling —
 * i.e. growth FROM the anchor point. Apply as: paint at scale s, offset by
 * (dx, dy). dx = ax·w·(1−s), dy = ay·h·(1−s).
 */
export function anchorOffset(
    w: number, h: number, scale: number, anchor: { x: number; y: number },
): { dx: number; dy: number } {
    return { dx: anchor.x * w * (1 - scale), dy: anchor.y * h * (1 - scale) }
}

/** Interpolate a SurfaceMotion at eased progress p ∈ [0,1]. */
export function surfaceAt(spec: SurfaceMotion, p: number): {
    scale: number; opacity: number; translatePx: number
} {
    return {
        scale: spec.scaleFrom + (1 - spec.scaleFrom) * p,
        opacity: spec.opacityFrom + (1 - spec.opacityFrom) * p,
        translatePx: spec.translateFromPx * (1 - p) + 0,  // +0: never hand out -0
    }
}

// ─── Reduced motion ─────────────────────────────────────────────────────────
// Injected, not imported: core/ReduceMotion.ts pulls in Gio, and this
// module must stay pure for node tests. Wire it once at startup:
//   setReducedMotionProvider(reduceMotion)   // from core/ReduceMotion.ts
// Until wired, motion is on (the gsetting's own default).

let _reducedProvider: (() => boolean) | null = null

export function setReducedMotionProvider(fn: () => boolean): void {
    _reducedProvider = fn
}

export function reducedMotion(): boolean {
    return _reducedProvider ? _reducedProvider() : false
}

/**
 * Duration to actually use. Reduced motion removes TRAVEL, not feedback:
 * a fade-only change keeps a short crossfade (macOS does the same); a
 * moving/resizing change collapses to 0 so it simply is already there.
 */
export function motionMs(ms: number, opts: { fadeOnly?: boolean; reduced?: boolean } = {}): number {
    const reduced = opts.reduced ?? reducedMotion()
    if (!reduced) return ms
    return opts.fadeOnly ? Math.min(ms, DUR.reducedFade) : 0
}

/** Duration for a Gtk.Stack/Gtk.Revealer transition (GTK owns the curve). */
export function gtkMs(ms: number, reduced?: boolean): number {
    return motionMs(ms, { reduced })
}
