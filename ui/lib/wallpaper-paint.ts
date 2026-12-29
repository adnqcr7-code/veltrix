import Gdk from "gi://Gdk?version=4.0"
import GdkPixbuf from "gi://GdkPixbuf"
import Cairo from "gi://cairo"
import {
    wallpaperGeometry, CENTRE_FOCAL,
    type WallpaperFitMode, type WallpaperFocal,
} from "./wallpaper-scaling"

// Painting a wallpaper pixbuf into a Cairo context at an exact output size,
// honouring the scaling mode — shared by the Settings preview frame and the
// lockscreen, which must show the same crop the desktop (awww / fitted
// composite) shows. All geometry comes from wallpaper-scaling.ts; this file
// only turns it into pixels.
//
// The blurred Fit backdrop is the image itself cover-scaled from a ≤48px
// downscale: painting that tiny copy back up IS a blur (bilinear), with no
// gaussian pass and no per-frame cost beyond one scaled paint. The tiny
// copy is cached per source pixbuf.
//
// `native` is for the Settings preview: the pixbuf there is a bounded
// thumbnail and the frame is a scaled-down monitor, but Centre/Tile are
// defined in NATIVE pixels against the MONITOR — geometry is computed in
// monitor space (native image × monitor size) and the whole painting is
// then scaled into the frame, so the preview's tile grid and centre size
// are the desktop's, shrunk. Without it, pixbuf = image and box = output
// (the lockscreen).

const blurCopies = new WeakMap<object, any>()

function blurCopy(pixbuf: any): any {
    let small = blurCopies.get(pixbuf)
    if (small) return small
    const w = pixbuf.get_width(), h = pixbuf.get_height()
    const s = Math.min(1, 48 / Math.max(w, h))
    small = s >= 1 ? pixbuf
        : pixbuf.scale_simple(Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)),
                              GdkPixbuf.InterpType.BILINEAR)
    blurCopies.set(pixbuf, small)
    return small
}

export interface WallpaperNativeSpace {
    imgW: number; imgH: number   // the image's native pixels
    outW: number; outH: number   // the monitor's pixels
}

/** Paint `pixbuf` filling the `w×h` box (already clipped by the caller if a
 *  rounded frame is wanted) under `fit`/`focal`. */
export function paintWallpaper(
    cr: any, pixbuf: any, w: number, h: number,
    fit: WallpaperFitMode, focal: WallpaperFocal = CENTRE_FOCAL,
    native?: WallpaperNativeSpace,
): void {
    if (!pixbuf || w <= 0 || h <= 0) return
    const pw = pixbuf.get_width(), ph = pixbuf.get_height()
    const iw = native?.imgW ?? pw, ih = native?.imgH ?? ph
    const ow = native?.outW ?? w, oh = native?.outH ?? h
    const frame = w / ow   // monitor px → box px (frame keeps monitor aspect)
    const g = wallpaperGeometry(fit, iw, ih, ow, oh, focal)
    // Pixbuf px per native px: a thumbnail stands in for the full image.
    const thumb = pw / iw

    cr.save()
    cr.rectangle(0, 0, w, h)
    cr.clip()
    cr.scale(frame, frame)

    // Backdrop first: blurred cover for Fit, solid obsidian otherwise where
    // the image leaves letterbox. Fill/Stretch/Tile cover everything.
    if (g.backdrop === "blur") {
        const small = blurCopy(pixbuf)
        const bg = wallpaperGeometry("fill", iw, ih, ow, oh)
        cr.save()
        cr.translate(bg.offsetX, bg.offsetY)
        cr.scale(bg.scaleX * iw / small.get_width(), bg.scaleY * ih / small.get_height())
        Gdk.cairo_set_source_pixbuf(cr, small, 0, 0)
        cr.paint()
        cr.restore()
        // Dim the backdrop so the sharp image reads as the subject.
        cr.setSourceRGBA(0, 0, 0, 0.35)
        cr.rectangle(0, 0, ow, oh)
        cr.fill()
    } else if (g.backdrop === "solid") {
        cr.setSourceRGBA(0x09 / 255, 0x09 / 255, 0x0b / 255, 1)
        cr.rectangle(0, 0, ow, oh)
        cr.fill()
    }

    if (fit === "tile") {
        // One tile is iw×ih monitor px; the thumbnail paints into it scaled.
        // A repeating pattern when the pixbuf IS native (lockscreen), a
        // bounded loop otherwise (preview frame, tile count in monitor
        // space but each paint is frame-sized).
        let patterned = false
        if (thumb === 1) {
            try {
                Gdk.cairo_set_source_pixbuf(cr, pixbuf, 0, 0)
                cr.getSource().setExtend(Cairo.Extend.REPEAT)
                cr.rectangle(0, 0, ow, oh)
                cr.fill()
                patterned = true
            } catch { patterned = false }
        }
        if (!patterned) {
            const tilesX = Math.min(g.tilesX, 512), tilesY = Math.min(g.tilesY, 512)
            for (let ty = 0; ty < tilesY; ty++)
                for (let tx = 0; tx < tilesX; tx++) {
                    cr.save()
                    cr.translate(tx * iw, ty * ih)
                    cr.scale(1 / thumb, 1 / thumb)
                    Gdk.cairo_set_source_pixbuf(cr, pixbuf, 0, 0)
                    cr.paint()
                    cr.restore()
                }
        }
        cr.restore()
        return
    }

    cr.save()
    cr.translate(g.offsetX, g.offsetY)
    cr.scale(g.scaleX / thumb, g.scaleY / thumb)
    Gdk.cairo_set_source_pixbuf(cr, pixbuf, 0, 0)
    cr.paint()
    cr.restore()
    cr.restore()
}
