import Gtk from "gi://Gtk?version=4.0"
import GLib from "gi://GLib"
import Pango from "gi://Pango"
import PangoCairo from "gi://PangoCairo"
import Cairo from "gi://cairo"
import { formatDatePart, foldEasternDigits } from "./date-names"
import { playEntrance } from "./entrance"
import { cairoDraw } from "./veltrix-kit/platform/cairo-draw"
import { DEPTH_STYLES, depthGradient, type LockDepthConfig } from "./lock-depth"
import type { RegionSettings } from "./clock"

// The depth effect's clock: huge gradient digits painted with Cairo +
// Pango, because GTK CSS cannot gradient-fill text and the reference
// digits ARE the gradient (bright top, dissolving into the foreground
// that occludes them). The date stays a label above the digits, iOS
// order; the foreground cutout layers over BOTH (the palm fronds cross
// the date in the reference too). Avatar/password are never in here —
// they render above the cutout, always.
//
// Sizing: digits fit a target WIDTH (58% of the surface × size setting),
// measured from the real glyphs, so "9:38" and "22:13" and a mono face
// all land at the same visual weight. Height is requested up front so
// the card below never jumps when the minute ticks.

export interface DepthClockOpts {
    config: LockDepthConfig
    readRegion: () => RegionSettings
    onLocaleChange?: (fn: () => void) => void
    /** Fixed digit-band height (Settings preview); default 340 × size. */
    heightPx?: number
    /** Preview: no entrance rise, no per-second timer churn beyond 1s. */
    preview?: boolean
}

export function DepthClock(opts: DepthClockOpts): Gtk.Widget {
    const cfg = opts.config
    const style = DEPTH_STYLES[cfg.style] ?? DEPTH_STYLES.condensed
    const gradient = depthGradient(cfg.color)
    const region = opts.readRegion()
    const timeFmt = region.timeFormat === "12h" ? "%I:%M %p" : "%H:%M"
    const formatTime = () => {
        const s = GLib.DateTime.new_now_local().format(timeFmt) ?? ""
        const folded = foldEasternDigits(s)
        // Depth digits are the hero: no AM/PM suffix in the band (iOS
        // shows none at this size), no leading zero in 12h.
        return region.timeFormat === "12h"
            ? folded.replace(/\s*[AP]M$/i, "").replace(/^0/, "")
            : folded
    }
    const formatDate = () => formatDatePart("long", GLib.DateTime.new_now_local())

    const dateLabel = new Gtk.Label({
        label: formatDate(),
        css_classes: ["greeter-date"],
        halign: Gtk.Align.CENTER,
        xalign: 0.5,
    })

    const bandH = opts.heightPx ?? Math.round(340 * cfg.size)
    const area = new Gtk.DrawingArea({
        hexpand: true,
        height_request: bandH,
        css_classes: ["depth-clock"],
    })
    area.set_can_target(false)

    area.set_draw_func(cairoDraw((_da: any, cr: any, w: number, h: number) => {
        if (w < 40 || h < 40) return
        const text = formatTime()
        const layout = PangoCairo.create_layout(cr)
        const desc = Pango.FontDescription.new()
        desc.set_family(style.family)
        desc.set_weight(style.weight as Pango.Weight)
        if (style.condensed) desc.set_stretch(Pango.Stretch.CONDENSED)
        // Measure at 100px, then scale to the target width — and never
        // taller than the band (the yScale stretch counts).
        desc.set_absolute_size(100 * Pango.SCALE)
        layout.set_font_description(desc)
        layout.set_text(text, -1)
        const [, logical] = layout.get_pixel_extents()
        if (!logical.width || !logical.height) return
        const targetW = w * (opts.preview ? 0.8 : 0.72 * cfg.size)
        const scale = Math.min(targetW / logical.width,
            (h * 0.96) / (logical.height * style.yScale))
        const fontPx = 100 * scale
        desc.set_absolute_size(fontPx * Pango.SCALE)
        layout.set_font_description(desc)
        const [, ext] = layout.get_pixel_extents()
        const x = (w - ext.width) / 2 - ext.x
        const glyphH = ext.height * style.yScale
        const y = (h - glyphH) / 2 - ext.y * style.yScale

        const paint = (dx: number, dy: number, setSource: () => void) => {
            cr.save()
            cr.translate(x + dx, y + dy)
            cr.scale(1, style.yScale)
            setSource()
            PangoCairo.show_layout(cr, layout)
            cr.restore()
        }
        // Soft shadow first — the digits sit on a photograph, and the
        // gradient's dissolving bottom needs an edge against bright sky.
        // (Cairo.SolidPattern is not constructible in GJS; setSourceRGBA is.)
        paint(0, 3, () => cr.setSourceRGBA(0, 0, 0, 0.22))
        const grad = new Cairo.LinearGradient(0, (h - glyphH) / 2, 0, (h + glyphH) / 2)
        grad.addColorStopRGBA(0, ...gradient.top)
        grad.addColorStopRGBA(1, ...gradient.bottom)
        paint(0, 0, () => cr.setSource(grad))
    }))

    const tick = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
        area.queue_draw()
        return GLib.SOURCE_CONTINUE
    })
    const dateTick = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60000, () => {
        dateLabel.label = formatDate()
        return GLib.SOURCE_CONTINUE
    })
    opts.onLocaleChange?.(() => { dateLabel.label = formatDate() })

    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 2,
        hexpand: true,
        css_classes: ["greeter-hero"],
    })
    box.append(dateLabel)
    box.append(area)
    box.connect("destroy", () => {
        GLib.source_remove(tick)
        GLib.source_remove(dateTick)
    })
    if (!opts.preview) playEntrance(box, { rise: 21 })
    return box
}
