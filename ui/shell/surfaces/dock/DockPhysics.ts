/**
 * Veltrix - Dock Physics Engine
 * Unified animation math: constants, magnification curve, spring stepping, and integer layout.
 */

import { dockSettings, DOCK_SCREEN_GAP } from "./state"
import type { AnimState } from "./state"
import { reduceMotion } from "../../core/ReduceMotion"
import { SPRING } from "../../core/motion"

/**
 * Reduce motion, for a spring: land on the target this frame and report "done".
 *
 * 🔑 Magnification itself is OFF under reduce motion (calculateDockItemMetrics
 * returns rest metrics): a wave of icons swelling and parting under the
 * pointer is exactly the large-area movement the setting asks to stop, and
 * snapping it instantly — the old behaviour — turned it into stepping, which
 * is worse than either. What remains is the label's gentle fade (DockItem).
 * Auto-hide still hides; it just arrives without travel.
 *
 * Returning `false` is what stops the caller's frame tick, so a reduced dock also
 * costs nothing per frame instead of ticking to a target it already reached.
 */
function snapToTarget(ch: SpringChannel): boolean {
    ch.current = ch.target
    ch.velocity = 0
    return false
}

// ─── CONSTANTS ───────────────────────────────────────────────────────────────
// Values derived from dockSettings. Call syncConstants() before dock recreation.
// FIXED values (gaps/paddings) stay constant. SCALED values derive from iconSize.

function deriveConstants(iconSize: number, maxSize: number, magnification: boolean) {
    // All geometry must be integer: a fractional input (e.g. a slider that stored 8.19)
    // flows into EXCLUSIVE_ZONE and gets truncated by Cairo's int rectangles downstream,
    // which silently dropped the dock's outermost interactive pixel at the screen wall.
    iconSize  = Math.round(iconSize)
    maxSize   = Math.round(maxSize)
    // ── FIXED AIR AND GAP (owner, 2026-11-01) ──
    // The air round the icons and the gap between them stay the same at every icon size,
    // as on the reference dock (measured 2026-10-08: air 10 at T=64 → 84 tall, gap 4).
    // They were 22 % and 16 % of the icon until then: equal at 48, 8 px taller at 64.
    // design3 (concept-measured): resting icons occupy ~68% of the glass
    // height, not 76% — the concept's depth is mostly AIR above/below the
    // icons (dot lives in the bottom air), so pad 15 at icon 64 (pill 94).
    const PILL_PAD = 18                                  // Top/Bottom air (pill 100 at icon 64)
    const GAP_TOTAL = 8   // design3: concept spacing ~12% of icon; 6 read touching
    const IM = GAP_TOTAL / 2                             // Margin each side
    const BASE_MARGIN = PILL_PAD - IM                    // Result: Side Air == PILL_PAD
    
    const INDICATOR_PAD = 4

    // ── DERIVED ──
    const pillHeight = Math.round(iconSize + PILL_PAD * 2)
    // The reference dock's separator line spans ~60 % of the pill, centred —
    // air above and below, never a full-height rule dividing the glass.
    const separatorHeight = Math.round(pillHeight * 0.62)   // design3: concept hairline ~62% of glass
    // The pill's corner (design-system.md: the icon's corner, 14/64 of the
    // icon, plus the air round it — 24 at icon 64, ~21 at the macOS-default
    // 52). NOT a capsule: min(w,h)/2 made the ends semicircles, which reads
    // as a floating pill, not the reference's rounded rectangle.
    const pillRadius = Math.round(iconSize * 0.34)   // design3: ~22 at 64 — concept shoulder is ~23% of glass height; pad-derived radius read as a capsule

    return {
        minSize: iconSize,
        maxSize: magnification ? maxSize : iconSize,
        // Magnification reach, in slots: the cosine bell (below) is exactly
        // zero this far from the pointer — ~2½ icons each way, as measured
        // on the reference (neighbours ~¾, second neighbours ~¼, third still).
        MAGNIFY_RADIUS: 1.9,   // design3: concept wave is narrow — neighbours barely grow, far icons still
        // core/motion.ts SPRING.snappy (response 0.35 s, ζ 0.86): the same
        // stiffness the dock always had (k≈322 vs 320) with the overdamped
        // drag (c 38, ζ 1.06) taken out, so velocity carries through a
        // retarget instead of the wave feeling like it pushes through honey.
        // Clocked in REAL seconds by DockCore — see its frame-pacing note
        // for the 2.4× simulation speed that made this step on a 60 Hz Dell.
        STIFFNESS: SPRING.snappy.stiffness,
        DAMPING: SPRING.snappy.damping,

        // LAYOUT
        ICON_SIZE: iconSize,
        APP_SLOT: iconSize + GAP_TOTAL,
        // The separator's air: the reference gives the line ~7 px each side,
        // visibly more than the 4 px between icons — it is a section break.
        SEPARATOR_SLOT: 22,   // design3: concept gives the break ~1/3 icon of air each side
        SEPARATOR_LINE: 1,
        SEPARATOR_OFFSET: GAP_TOTAL,
        SEPARATOR_HEIGHT: separatorHeight,
        BASE_MARGIN: BASE_MARGIN,
        ICON_MARGIN: IM,                                 // Balanced gap
        INDICATOR_GAP: INDICATOR_PAD,
        PILL_PADDING: PILL_PAD,

        // Snap thresholds, in PIXELS — for the px channels (width, margin,
        // height). ⚠️ These were once applied to the SCALE channel too, where
        // 0.3 is 40 % of the whole 1→1.75 travel: any target within 0.3 of
        // the current scale (19 px of icon) with velocity under 0.5 snapped
        // there instantly, so the spring never ran while tracking the cursor
        // and the icon stepped from motion event to motion event — the
        // "magnification is not smooth" report. Scale has its own thresholds
        // in stepDockItemSprings, in scale units.
        SNAP_POS: 0.3,
        SNAP_VEL: 0.5,

        // WINDOW GEOMETRY
        PILL_HEIGHT: pillHeight,
        PILL_RADIUS: pillRadius,
        EXCLUSIVE_ZONE: pillHeight + DOCK_SCREEN_GAP,
    }
}

export let DOCK_CONSTANTS = deriveConstants(
    dockSettings.iconSize,
    dockSettings.maxIconSize,
    dockSettings.magnification,
)

/** Re-derive constants from current dockSettings. Call before dock rebuild. */
export function syncConstants() {
    DOCK_CONSTANTS = deriveConstants(
        dockSettings.iconSize,
        dockSettings.maxIconSize,
        dockSettings.magnification,
    )
}



// ─── TYPES ───────────────────────────────────────────────────────────────────

export interface DockItemMetrics {
    width: number;
    height: number;
    translateY: number;
    scale: number;
    margin: number;
}

export interface SpringChannel {
    target: number;
    current: number;
    velocity: number;
}



// ─── MAGNIFICATION CURVE ─────────────────────────────────────────────────────

/**
 * Calculates target metrics for a single item based on cosine bell magnification.
 * Pure function: no side effects, no state mutation.
 *
 * The bell is a raised cosine of FINITE reach (MAGNIFY_RADIUS slots), the
 * reference dock's falloff: full growth under the pointer, ~¾ at the
 * neighbours, ~¼ at the second neighbours, and exactly rest beyond — so a
 * hover never stirs the far end of a long dock. It replaced a Gaussian
 * (sigma 1.1 slots), whose infinite tail kept every icon fractionally
 * grown and whose second neighbours grew too little to read as the wave
 * travelling outward.
 */
export function calculateDockItemMetrics(
    mouseX: number,
    staticCenter: number,
    isSeparator = false
): DockItemMetrics {
    // Reduce motion: no magnification at all (see snapToTarget's note).
    // Rest metrics, so every spring target is where the icon already is.
    if (reduceMotion()) {
        return isSeparator
            ? { scale: 1.0, width: DOCK_CONSTANTS.SEPARATOR_SLOT, height: DOCK_CONSTANTS.SEPARATOR_HEIGHT, translateY: 0, margin: 0 }
            : { scale: 1.0, width: DOCK_CONSTANTS.minSize, height: DOCK_CONSTANTS.PILL_HEIGHT, translateY: 0, margin: DOCK_CONSTANTS.ICON_MARGIN };
    }
    const distance = Math.abs(mouseX - staticCenter);
    const reach = DOCK_CONSTANTS.APP_SLOT * DOCK_CONSTANTS.MAGNIFY_RADIUS;
    // design3: sharpen the bell (power 1.7). The plain cosine at any reach
    // that lets the second neighbour move also grows the immediate
    // neighbour ~1.5x — a wide slab wave, not the concept's single peak
    // with a slight shoulder (~1.18x neighbour, ~1.02x second).
    const bell = distance >= reach
        ? 0
        : 0.5 * (1 + Math.cos(Math.PI * distance / reach));
    const intensity = Math.pow(bell, 1.7);

    if (isSeparator) {
        // Separators only expand when magnification is active — they must respect the same flag
        // as regular icons. If maxSize === minSize the user disabled magnification, and the
        // separator expanding would still push the icons after it (trash/right-edge items).
        if (DOCK_CONSTANTS.maxSize > DOCK_CONSTANTS.minSize) {
            const targetScale = 1.0 + (intensity * 0.4);
            return {
                scale: targetScale,
                width: DOCK_CONSTANTS.SEPARATOR_SLOT * targetScale,
                // Height is NOT animated: neither axis applies currentHeight to the
                // separator line (H uses the SEPARATOR_HEIGHT constant, V ignores it),
                // so returning the rest height keeps the height spring settled instead
                // of pointlessly animating a value nobody renders.
                height: DOCK_CONSTANTS.SEPARATOR_HEIGHT,
                translateY: 0,
                margin: 0,
            };
        }
        return { scale: 1.0, width: DOCK_CONSTANTS.SEPARATOR_SLOT, height: DOCK_CONSTANTS.SEPARATOR_HEIGHT, translateY: 0, margin: 0 };
    }

    const targetScale = 1 + (intensity * ((DOCK_CONSTANTS.maxSize / DOCK_CONSTANTS.minSize) - 1));
    const targetWidth = DOCK_CONSTANTS.minSize * targetScale;

    return {
        width: targetWidth,
        // Same as the separator: icon layout never reads currentHeight (both axes size
        // the item from width/scale/margins), so keep the height channel at rest.
        height: DOCK_CONSTANTS.PILL_HEIGHT,
        scale: targetScale,
        translateY: 0,
        margin: DOCK_CONSTANTS.ICON_MARGIN,
    };
}

// ─── SPRING STEPPER ──────────────────────────────────────────────────────────

/**
 * Advances a single spring channel by one time step.
 * Returns true if the spring is still active (hasn't settled).
 *
 * Uses aggressive snap: if |delta| < SNAP_POS AND |velocity| < SNAP_VEL,
 * snap immediately to target. This eliminates perpetual micro-oscillation.
 */
// ── Integration ──────────────────────────────────────────────────────────
// Semi-implicit Euler: v += (k·Δ − c·v)·h; x += v·h. The velocity update
// multiplies v by (1 − c·h) each step — when c·h > 2 the damping term itself
// flips v's sign and GROWS it every frame, so the spring diverges exponentially
// instead of settling (seen live 2026-07-18: a fullscreen window starves the
// dock's frame clock down to GDK's ~60 Hz fallback, dt clamps to MAX_DT = 1/25,
// and the auto-hide slide with c = 52 hits c·h = 2.08 → slideCurrent reached
// 1e+68 px and the exclusive zone stormed until the NaN snap reset it).
// Stability is a property of the SUBSTEP, not of the simulated time: integrate
// any dt in substeps of at most H_STABLE. H_STABLE = 1/240 (core/motion.ts's
// Spring uses the same) keeps every damping used here far inside the bound
// (c·h ≤ 53/240 ≈ 0.22); the cost is a handful of flops per channel.
const H_STABLE = 1 / 240

export function stepSpring(ch: SpringChannel, dt: number, stiffness: number, damping: number): void {
    // EQUAL substeps: the old loop took 1/60 steps plus one ragged remainder
    // (dt 1/25 → 1/60, 1/60, 1/150), so the integration error itself varied
    // with the frame time — a small velocity wobble exactly when frames
    // were already irregular. n equal steps of dt/n integrate the same
    // spring every frame, and 1/240 matches core/motion.ts's Spring.
    const n = Math.max(1, Math.ceil(dt / H_STABLE))
    const h = dt / n
    for (let i = 0; i < n; i++) {
        ch.velocity += (stiffness * (ch.target - ch.current) - damping * ch.velocity) * h
        ch.current  += ch.velocity * h
    }
}

/**
 * One spring channel, with settle thresholds IN THE CHANNEL'S OWN UNITS.
 * The defaults are the px thresholds; the scale channel passes its own
 * (see SNAP_POS — sharing them was the stepping bug).
 */
export function springStep(
    ch: SpringChannel, dt: number,
    snapPos: number = DOCK_CONSTANTS.SNAP_POS,
    snapVel: number = DOCK_CONSTANTS.SNAP_VEL,
): boolean {
    if (reduceMotion()) return snapToTarget(ch)
    const delta = ch.target - ch.current;
    const absDelta = Math.abs(delta);
    const absVel = Math.abs(ch.velocity);

    // Aggressive snap — kill vibration. Checked BEFORE integrating (a
    // channel already at rest costs nothing) and the caller re-checks by
    // the return value next frame, so the final approach still springs
    // until it is inside the threshold — sub-pixel for scale, so the snap
    // itself is never visible.
    if (absDelta < snapPos && absVel < snapVel) {
        ch.current = ch.target;
        ch.velocity = 0;
        return false;
    }

    stepSpring(ch, dt, DOCK_CONSTANTS.STIFFNESS, DOCK_CONSTANTS.DAMPING)
    return true;
}

/**
 * Faster spring for reorder slide animation — critically damped so it settles
 * quickly (~250 ms) without overshoot.
 */
export function slideSpringStep(ch: SpringChannel, dt: number): boolean {
    if (reduceMotion()) return snapToTarget(ch)
    const STIFFNESS = 700
    const DAMPING   = 53   // ≈ 2√700 → critically damped

    const delta  = ch.target - ch.current
    if (Math.abs(delta) < 0.5 && Math.abs(ch.velocity) < 1.0) {
        ch.current = ch.target
        ch.velocity = 0
        return false
    }
    stepSpring(ch, dt, STIFFNESS, DAMPING)
    return true
}



// ─── PER-ITEM TICK ───────────────────────────────────────────────────────────
// One item's springs for one frame, shared by DockCore's tick and
// scripts/dev/dock-motion-probe.ts so the probe measures the shipped math,
// not a copy of it. Returns true while anything is still moving.
//
// Two clocks: magnification channels (scale/width/margin/height) run in
// REAL seconds (dtMag) — the wave's lag behind the pointer is the feel —
// while the reorder slide keeps its faster clock (dtSlide): a drag preview
// that lags the pointer by a spring response reads as broken, not smooth.
//
// Scale settle thresholds are in SCALE units: 0.0015 ≈ 0.1 px at a 64 px
// icon, velocity 0.01/s ≈ 0.6 px/s. The px thresholds (0.3/0.5) applied to
// scale were the stepping bug (see SNAP_POS).
const SCALE_SNAP_POS = 0.0015
const SCALE_SNAP_VEL = 0.01

const scratch: SpringChannel = { target: 0, current: 0, velocity: 0 }

export function stepDockItemSprings(state: AnimState, dtMag: number, dtSlide: number): boolean {
    const ch = scratch
    let active = false

    ch.target = state.targetScale; ch.current = state.currentScale; ch.velocity = state.velocityScale
    if (springStep(ch, dtMag, SCALE_SNAP_POS, SCALE_SNAP_VEL)) active = true
    state.currentScale = ch.current; state.velocityScale = ch.velocity

    ch.target = state.targetWidth; ch.current = state.currentWidth; ch.velocity = state.velocityWidth
    if (springStep(ch, dtMag)) active = true
    state.currentWidth = ch.current; state.velocityWidth = ch.velocity

    ch.target = state.targetMargin; ch.current = state.currentMargin; ch.velocity = state.velocityMargin
    if (springStep(ch, dtMag)) active = true
    state.currentMargin = ch.current; state.velocityMargin = ch.velocity

    if (state.currentSlideX !== 0 || state.targetSlideX !== 0) {
        ch.target = state.targetSlideX; ch.current = state.currentSlideX; ch.velocity = state.velocitySlideX
        if (slideSpringStep(ch, dtSlide)) active = true
        state.currentSlideX = ch.current; state.velocitySlideX = ch.velocity
    }

    if (state.currentHeight !== state.targetHeight) {
        ch.target = state.targetHeight; ch.current = state.currentHeight; ch.velocity = state.velocityHeight
        if (springStep(ch, dtMag)) active = true
        state.currentHeight = ch.current; state.velocityHeight = ch.velocity
    }

    return active
}

// ─── ROW LAYOUT ──────────────────────────────────────────────────────────────
// Integer slots, fractional paint. GTK allocations are integer px, so the
// row's slots must be too — cumulative rounding (error diffusion) keeps
// each slot within half a pixel of exact and the total exact. But the ICON
// inside its slot no longer has to be: it is a GPU texture (DockIcon), so
// it paints at the spring's exact fractional size, offset by the exact
// fractional amount that centres it in its exact slot. Rounding the icon
// to whole px (the old tps) made its size step 1 px at a time and its
// centre wobble ±½ px as the margin parity flipped — visible stepping on
// top of the spring, worst at 60 Hz where each frame's growth is largest.
//
// `tps` is now only the ALLOCATION (ceil of exact, so the fractional paint
// always fits inside it; paintOffset may still push a fraction of a pixel
// past the leading edge, which DockIcon's visible overflow allows).
// `flipPaintOffset` mirrors the offset for RTL horizontal layout, where
// the row runs right-to-left and a logical +x is a physical −x.
export interface DockSlotLayout {
    slotMain: number
    tps: number
    exactSize: number
    marginLo: number
    marginHi: number
    slide: number
    paintOffset: number
}

export function layoutDockRow(
    states: Array<Pick<AnimState,
        "isSeparator" | "currentScale" | "currentMargin" | "currentWidth" | "currentSlideX">>,
    flipPaintOffset = false,
): { total: number; slots: DockSlotLayout[] } {
    const slots: DockSlotLayout[] = []
    let total = 0
    let currentFloat = 0
    let lastRounded = 0

    for (const state of states) {
        if (state.isSeparator) {
            total += state.currentWidth
            currentFloat += state.currentWidth
            const newRounded = Math.round(currentFloat)
            slots.push({
                slotMain: newRounded - lastRounded,
                tps: 0, exactSize: 0, marginLo: 0, marginHi: 0, slide: 0, paintOffset: 0,
            })
            lastRounded = newRounded
            continue
        }
        const exactSize = DOCK_CONSTANTS.ICON_SIZE * state.currentScale
        const exactSlot = exactSize + state.currentMargin * 2
        const cumExactBefore = currentFloat
        total += exactSlot
        currentFloat += exactSlot
        const newRounded = Math.round(currentFloat)
        const slotMain = newRounded - lastRounded
        const tps = Math.ceil(exactSize)
        const remaining = slotMain - tps
        const marginLo = Math.floor(remaining / 2)
        const marginHi = Math.ceil(remaining / 2)
        const slide = Math.round(state.currentSlideX)
        // Where the icon's leading edge belongs (exact) vs where its integer
        // allocation puts it; DockIcon paints shifted by the difference.
        const desired = cumExactBefore + (exactSlot - exactSize) / 2 + state.currentSlideX
        const allocated = lastRounded + marginLo + slide
        slots.push({
            slotMain, tps, exactSize, marginLo, marginHi, slide,
            paintOffset: (desired - allocated) * (flipPaintOffset ? -1 : 1),
        })
        lastRounded = newRounded
    }
    return { total, slots }
}
