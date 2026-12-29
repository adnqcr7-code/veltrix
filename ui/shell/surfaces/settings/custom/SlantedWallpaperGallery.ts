import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GdkPixbuf from "gi://GdkPixbuf"
import Gio from "gi://Gio"
import { cairoDraw } from "../../../../lib/veltrix-kit/platform/cairo-draw"
import { hexToFloatRgb, makeCoverFit } from "../../../common/DrawingUtils"
import { kitAppearance } from "../../../../lib/veltrix-kit/appearance"
import {
    layoutSlantedPanels, hitSlantedPanel, slantedGalleryHeight, slantedRowWidth,
    type SlantedPanel,
} from "./slantedGeometry"

// The slanted-panel wallpaper gallery (Appearance → Wallpaper).
//
// One Cairo-painted DrawingArea, not a row of buttons: the panels overlap,
// so no row of rectangular buttons could own the clicks — only a single
// widget with a point-in-parallelogram hit test can tell which panel a
// click landed on. Each wallpaper is cover-fit into its parallelogram;
// every panel gets a dark separator edge, and the active one an accent ring
// (the accent, the only colour a selected state ever takes).
//
// Pixbufs decode ASYNCHRONOUSLY, once per path, at 2× the panel size.
// They used to decode synchronously inside the draw func — first paint of
// Appearance blocked on every wallpaper JPEG in a row, which is exactly
// the "Settings hangs opening a page" feel. Now the panel paints its
// placeholder, the decode lands off the main thread, and queue_draw
// swaps the real thumb in. The cover-fit copy is cached by makeCoverFit
// and only recomputed when the box actually changes.

const DECODE_W = 220
const DECODE_H = 124

export interface SlantedGallery {
    /** The horizontal scroller holding the one-row strip — pack this. */
    widget: Gtk.Widget
    /** Mark a new wallpaper active (repaints the accent ring, scrolls it into view). */
    refresh: (currentPath: string) => void
}

/** Two paths name the same wallpaper when their basenames agree: the
 *  bundled list can point at the dev repo while Wallpaper.current points at
 *  /usr/share/veltrix/wallpapers, or the other way round. */
function sameWallpaper(a: string, b: string): boolean {
    if (!a || !b) return false
    if (a === b) return true
    return (a.split("/").pop() ?? a) === (b.split("/").pop() ?? b)
}

export function createSlantedWallpaperGallery(
    paths: string[],
    currentPath: string,
    onSelect: (path: string) => void,
): SlantedGallery {
    let current = currentPath
    const pixbufs = new Map<string, any | null>()
    const coverFit = makeCoverFit()
    // The live accent, read at draw time from the kit's appearance seam
    // (this gallery runs in the Settings process, which paints through the
    // portal — there is no ThemeManager here). A const captured at creation
    // would freeze the ring on the accent the gallery opened with.

    // ONE horizontal line of thumbnails (owner, 2026-12-28). The strip's
    // natural width is every panel in a row (~1900px for the bundled set);
    // it lives inside a scroller whose own minimum is small, so the strip
    // can never paint past its card or the window the way the old two-row
    // natural-width layout did (1037px in an 800px pane).
    const da = new Gtk.DrawingArea({
        width_request: Math.max(1, slantedRowWidth(paths.length)),
        height_request: slantedGalleryHeight(paths.length),
        css_classes: ["wallpaper-slanted-gallery"],
        focusable: true,
    })
    da.set_cursor(Gdk.Cursor.new_from_name("pointer", null))

    const scroller = new Gtk.ScrolledWindow({
        hscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
        vscrollbar_policy: Gtk.PolicyType.NEVER,
        overlay_scrolling: true,
        kinetic_scrolling: true,
        css_classes: ["wallpaper-strip-scroll"],
        hexpand: true,
    })
    scroller.set_child(da)

    /** Scroll so the selected panel is visible (centred when it can be). */
    const scrollToCurrent = () => {
        const idx = paths.findIndex(p => sameWallpaper(p, current))
        if (idx < 0) return
        const adj = scroller.get_hadjustment()
        const panel = layoutSlantedPanels(paths.length, da.get_allocated_width())[idx]
        if (!panel || adj.page_size <= 0) return
        const target = panel.x + panel.w / 2 - adj.page_size / 2
        adj.value = Math.max(adj.lower, Math.min(target, adj.upper - adj.page_size))
    }
    // First allocation is when page_size becomes real; centre the selection
    // then, once — later refreshes scroll only on an actual change.
    let centredOnce = false
    scroller.connect("map", () => {
        if (centredOnce) return
        centredOnce = true
        scrollToCurrent()
    })

    const loadPixbuf = (path: string): any | null => pixbufs.get(path) ?? null
    // Kick every decode off now, async: draw never waits on IO or JPEG.
    for (const path of paths) {
        if (pixbufs.has(path)) continue
        pixbufs.set(path, null)
        try {
            const file = Gio.File.new_for_path(path)
            file.read_async(0, null, (_f: any, res: any) => {
                try {
                    const stream = file.read_finish(res)
                    // Aspect PRESERVED: `false` here stretched every
                    // non-16:9 wallpaper to 220×124 before the cover-fit
                    // ever saw it (owner's "discaled" wallpaper, 2026-12-28).
                    GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                        stream, DECODE_W, DECODE_H, true, null,
                        (_s: any, r: any) => {
                            try { pixbufs.set(path, GdkPixbuf.Pixbuf.new_from_stream_finish(r)) }
                            catch { pixbufs.set(path, null) }
                            da.queue_draw()
                        })
                } catch { pixbufs.set(path, null) }
            })
        } catch { pixbufs.set(path, null) }
    }

    const parallelogram = (cr: any, p: SlantedPanel) => {
        // GJS Cairo is camelCase only — cr.move_to does not exist and threw
        // "cr.move_to is not a function" on every draw (issue #1), so the
        // gallery painted nothing. Verified against gjs: moveTo/lineTo/
        // closePath are functions, the snake_case names are undefined.
        cr.moveTo(p.x + p.slant, p.y)
        cr.lineTo(p.x + p.w + p.slant, p.y)
        cr.lineTo(p.x + p.w, p.y + p.h)
        cr.lineTo(p.x, p.y + p.h)
        cr.closePath()
    }

    da.set_draw_func(cairoDraw((_area: any, cr: any, dw: number, dh: number) => {
        if (dw <= 0 || dh <= 0 || paths.length === 0) return
        const panels = layoutSlantedPanels(paths.length, dw)
        for (const p of panels) {
            const path = paths[p.index]
            const pb = loadPixbuf(path)
            cr.save()
            parallelogram(cr, p)
            cr.clip()
            if (pb) {
                // Cover the parallelogram's bounding box (panel + slant).
                const fit = coverFit(pb, p.w + p.slant, p.h)
                Gdk.cairo_set_source_pixbuf(cr, fit.pixbuf, p.x + fit.x, p.y + fit.y)
                cr.paint()
            } else {
                // An undecodable file still draws its panel, dimmed, instead
                // of leaving a hole in the strip.
                cr.setSourceRGBA(1, 1, 1, 0.08)
                cr.paint()
            }
            cr.restore()
            // Separator: a dark edge so neighbouring panels read apart.
            cr.save()
            parallelogram(cr, p)
            cr.setSourceRGBA(0, 0, 0, 0.55)
            cr.setLineWidth(2)
            cr.stroke()
            cr.restore()
            if (sameWallpaper(path, current)) {
                cr.save()
                parallelogram(cr, p)
                const accent = hexToFloatRgb(kitAppearance().accent())
                cr.setSourceRGBA(accent.r, accent.g, accent.b, 1)
                cr.setLineWidth(3)
                cr.stroke()
                cr.restore()
            }
        }
    }))

    // Drag scrolls the strip; a press that barely moves is a click and
    // applies that panel. Selecting on release (not press) is what lets
    // the two share one surface without a drag also changing the wallpaper.
    let dragMoved = 0
    let dragStartValue = 0
    const drag = new Gtk.GestureDrag({ button: 1 })
    drag.connect("drag-begin", () => {
        dragMoved = 0
        dragStartValue = scroller.get_hadjustment().value
    })
    drag.connect("drag-update", (_g: any, offsetX: number) => {
        dragMoved = Math.max(dragMoved, Math.abs(offsetX))
        if (dragMoved > 6) scroller.get_hadjustment().value = dragStartValue - offsetX
    })
    da.add_controller(drag)

    const click = new Gtk.GestureClick({ button: 1 })
    click.connect("released", (_g: any, _n: number, x: number, y: number) => {
        if (dragMoved > 6) return
        const panels = layoutSlantedPanels(paths.length, da.get_allocated_width())
        const hit = hitSlantedPanel(panels, x, y)
        if (hit >= 0 && !sameWallpaper(paths[hit], current)) onSelect(paths[hit])
    })
    da.add_controller(click)

    // Keyboard: Left/Right move the selection (and apply, like a click).
    const keys = new Gtk.EventControllerKey()
    keys.connect("key-pressed", (_c: any, keyval: number) => {
        const dir = keyval === Gdk.KEY_Right ? 1 : keyval === Gdk.KEY_Left ? -1 : 0
        if (!dir || paths.length === 0) return false
        const idx = paths.findIndex(p => sameWallpaper(p, current))
        const next = Math.max(0, Math.min(paths.length - 1, (idx < 0 ? 0 : idx) + dir))
        if (!sameWallpaper(paths[next], current)) onSelect(paths[next])
        return true
    })
    da.add_controller(keys)

    return {
        widget: scroller,
        refresh: (next: string) => {
            if (sameWallpaper(next, current)) return
            current = next
            da.queue_draw()
            scrollToCurrent()
        },
    }
}
