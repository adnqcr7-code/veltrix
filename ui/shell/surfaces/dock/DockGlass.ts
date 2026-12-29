/**
 * Veltrix — dock glass painter (design2). Split from DockAxis so the
 * screenshot probe can render the real material without layer-shell.
 */
import Gtk from "gi://Gtk?version=4.0"
import Cairo from "gi://cairo"
import { DOCK_CONSTANTS } from "./DockPhysics"
import { compositorPaintsGlass } from "../../../lib/veltrix-kit/platform/material"
import { drawSquircle } from "../../common/DrawingUtils"
import { chromeIsDarkFor, glassAlphaFor, glassTintFor } from "../../common/ShellGlass"
import Theme from "../../core/ThemeManager"

/** Corner radius grows with the magnified capsule: at rest PILL_RADIUS, and
 *  ~0.18px per extra px of height (capped), so a tall magnified dock keeps
 *  the reference's soft shoulder instead of reading as a square slab. */
/** design3: room the glass painter needs OUTSIDE the capsule for its
 *  drop shadow + blue glow. The horizontal axis expands its DrawingArea
 *  by this much (capsule inset by x, shadow tail in the screen gap);
 *  the vertical axis's area already spans the surface. */
export const DOCK_SHADOW = { x: 24, bottom: 12 }

export const dockGlassRadius = (_h: number) => DOCK_CONSTANTS.PILL_RADIUS
// design3: radius is a property of the resting capsule (~22% of its
// height, concept-measured) and no longer grows with magnification —
// the glass itself no longer grows (DockAxis endLayoutPass).

function roundedPath(cr: any, x: number, y: number, w: number, h: number, r: number) {
    cr.newPath()
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0)
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2)
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI)
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2)
    cr.closePath()
}

/** Navy-tinted liquid glass (design2): the brand navy #0A1E40 folded into
 *  the shared tint, a top specular wash, a bottom inner shade and a rim
 *  that is bright on top and quiet underneath — light falling on glass,
 *  not a flat grey slab with a uniform outline. Light mode is the same
 *  material in pale blue-white; the trash/separator ink flips with it. */
/**
 * The dock's specular gradients, CACHED by (height, skin, specular): during
 * magnification the capsule is repainted every frame, and rebuilding three
 * Cairo gradients per frame is pure allocation on the iGPU path. The glass
 * itself does not grow with magnification (DockAxis), so the height key is
 * stable while icons swell; a material switch changes `specular` and the
 * cache misses exactly once. A Cairo pattern is reusable as a source on any
 * context, so handing the same gradient to each frame's `cr` is safe.
 */
const gradientCache = new Map<string, { wash: any, shelf: any, rim: any }>()
function dockGradients(h: number, dark: boolean, specular: number) {
    const key = `${Math.round(h)}:${dark ? 1 : 0}:${specular}`
    let g = gradientCache.get(key)
    if (g) return g
    const a = (v: number) => Math.min(1, v * specular)
    const wash = new Cairo.LinearGradient(0, 0, 0, h)
    if (dark) {
        wash.addColorStopRGBA(0, 0.62, 0.80, 1, a(0.16))
        wash.addColorStopRGBA(0.18, 0.55, 0.75, 1, a(0.05))
        wash.addColorStopRGBA(0.55, 0.30, 0.50, 1, a(0.01))
        wash.addColorStopRGBA(1, 0, 0.02, 0.12, 0.30)
    } else {
        wash.addColorStopRGBA(0, 1, 1, 1, a(0.42))
        wash.addColorStopRGBA(0.20, 1, 1, 1, a(0.12))
        wash.addColorStopRGBA(0.55, 1, 1, 1, a(0.02))
        wash.addColorStopRGBA(1, 0.04, 0.12, 0.25, 0.14)
    }
    const shelf = new Cairo.LinearGradient(0, 0, 0, Math.min(14, h * 0.16))
    shelf.addColorStopRGBA(0, 1, 1, 1, a(dark ? 0.14 : 0.30))
    shelf.addColorStopRGBA(1, 1, 1, 1, 0)
    const rim = new Cairo.LinearGradient(0, 0, 0, h)
    const navy = { r: 0x0A / 255, g: 0x1E / 255, b: 0x40 / 255 }
    if (dark) {
        rim.addColorStopRGBA(0, 1, 1, 1, a(0.68))
        rim.addColorStopRGBA(0.12, 0.80, 0.90, 1, a(0.28))
        rim.addColorStopRGBA(0.55, 0.55, 0.75, 1, a(0.10))
        rim.addColorStopRGBA(0.92, 0.45, 0.65, 1, a(0.16))
        rim.addColorStopRGBA(1, 0.65, 0.82, 1, a(0.38))
    } else {
        rim.addColorStopRGBA(0, 1, 1, 1, a(0.95))
        rim.addColorStopRGBA(0.15, 1, 1, 1, a(0.45))
        rim.addColorStopRGBA(0.6, 0.75, 0.85, 1, a(0.18))
        rim.addColorStopRGBA(1, navy.r, navy.g, navy.b, 0.30)
    }
    g = { wash, shelf, rim }
    if (gradientCache.size > 8) gradientCache.clear()
    gradientCache.set(key, g)
    return g
}

export function paintDockGlass(widget: Gtk.Widget, cr: any, x: number, y: number, w: number, h: number) {
    if (w <= 0 || h <= 0 || compositorPaintsGlass(widget)) return
    const dark = chromeIsDarkFor(widget)
    const spec = Theme.materialSpec
    const tint = glassTintFor(widget)
    const navy = { r: 0x0A / 255, g: 0x1E / 255, b: 0x40 / 255 }
    const mix = dark ? 0.68 : 0.30   // design3: deeper navy in dark; paler, less milky in light
    const base = {
        r: tint.r * (1 - mix) + (dark ? navy.r : 0.92) * mix,
        g: tint.g * (1 - mix) + (dark ? navy.g : 0.95) * mix,
        b: tint.b * (1 - mix) + (dark ? navy.b : 1.0) * mix,
    }
    const radius = dockGlassRadius(h)
    // design3: soft drop shadow + faint blue glow under the capsule —
    // layered expanding strokes (cheap blur). Without it the glass sat
    // flat on the wallpaper; the concept dock floats. Painted outside
    // the capsule rect, so callers must give the area DOCK_SHADOW room.
    cr.save()
    cr.translate(x, y)
    for (let i = 6; i >= 1; i--) {
        roundedPath(cr, -i * 2.2, -i * 0.6 + 3, w + i * 4.4, h + i * 1.2, radius + i * 2)
        cr.setSourceRGBA(0.01, 0.03, 0.10, dark ? 0.055 : 0.035)
        cr.setLineWidth(3.4)
        cr.stroke()
    }
    roundedPath(cr, -3, 5, w + 6, h + 2, radius + 3)
    cr.setSourceRGBA(0.15, 0.40, 1, dark ? 0.10 : 0.05)   // blue glow hugging the bottom rim
    cr.setLineWidth(2.5)
    cr.stroke()
    cr.restore()
    cr.save()
    cr.translate(x, y)
    drawSquircle(cr, w, h, undefined, glassAlphaFor(widget, "dock"), true,
        base, radius, true,
        { r: 1, g: 1, b: 1, a: 0 }, 3.2, 1, 0,   // rim is the gradient stroke below; a second border read as a double line
        undefined, undefined, undefined, undefined, spec.edge, spec.specular)
    // Specular wash + inner shade, clipped to the capsule. The alphas scale
    // with the material's specular: liquid turns the dock's lip up, frosted
    // and solid quiet it (the inner shade at the foot is not specular and
    // does not scale).
    const grads = dockGradients(h, dark, spec.specular)
    roundedPath(cr, 0.5, 0.5, w - 1, h - 1, radius)
    cr.clip()
    cr.setSource(grads.wash)
    cr.rectangle(0, 0, w, h)
    cr.fill()
    // design3: a soft specular shelf just under the top edge — the thick
    // glass lip catching light, brightest at the ends of the concept dock.
    cr.setSource(grads.shelf)
    cr.rectangle(0, 0, w, Math.min(14, h * 0.16))
    cr.fill()
    cr.restore()
    // Rim: bright hairline along the top edge only (the light source),
    // fading down the sides; a quiet navy line closes the bottom in light.
    cr.save()
    cr.translate(x, y)
    roundedPath(cr, 0.5, 0.5, w - 1, h - 1, radius)
    cr.setSource(grads.rim)
    cr.setLineWidth(1)
    cr.stroke()
    cr.restore()
}
