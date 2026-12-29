import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import Gtk4LayerShell from "gi://Gtk4LayerShell"
import Cairo from "gi://cairo"
import app from "../../../lib/veltrix-kit/platform/host"
import AnimatedWallpaper from "../../core/AnimatedWallpaper"
import Wallpaper from "../../core/WallpaperManager"
import { wallpaperGeometry } from "../../../lib/wallpaper-scaling"
import { subscriptionBag } from "../../common/dispose"

// Moving-wallpaper surface: one BACKGROUND layer-shell window per monitor,
// created BEFORE DesktopWidgets so it stacks under the desktop cards and
// over awww's static-frame underlay (same layer: creation order is stacking
// order on Hyprland and Hyalo). Input region is empty — every click falls
// through to the desktop. The window exists only while an animated wallpaper
// is active and reduce-motion is off; a pause keeps the last frame painted
// (the stream holds it), static-only hides the surface so the awww still is
// the wallpaper.
//
// Framing is the SAME scaling the static desktop uses (mode + focal from
// WallpaperManager, geometry from ui/lib/wallpaper-scaling.ts), computed
// per monitor: the Picture is sized/placed by the shared geometry inside
// a Gtk.Fixed, so Fill is a focal crop, Fit letterboxes over the still
// underlay (which awww painted with the blurred backdrop), Centre is
// native size, and Stretch distorts only when chosen. Tile repeats the
// stream in a grid (capped; a tiny tile falls back to Fill rather than
// hundreds of paintables).
//
// This is desktop furniture like the dock/desktop-widgets, not a panel, so
// commandment 5 (panels live in the bar window) does not apply — same
// reasoning DesktopWidgets documents.

let visibleCount = 0
const MAX_TILES = 64

export default function AnimatedWallpaperSurface(monitor: Gdk.Monitor): Gtk.Window {
    const win = new Gtk.Window({
        name: "veltrix-animated-wallpaper",
        application: app,
        css_classes: ["veltrix-animated-wallpaper"],
        visible: false,
    })
    win.set_decorated(false)
    try {
        Gtk4LayerShell.init_for_window(win)
        Gtk4LayerShell.set_namespace(win, "veltrix-animated-wallpaper")
        Gtk4LayerShell.set_monitor(win, monitor)
        Gtk4LayerShell.set_layer(win, Gtk4LayerShell.Layer.BACKGROUND)
        Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.TOP, true)
        Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.BOTTOM, true)
        Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.LEFT, true)
        Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.RIGHT, true)
        Gtk4LayerShell.set_exclusive_zone(win, -1)
        Gtk4LayerShell.set_keyboard_mode(win, Gtk4LayerShell.KeyboardMode.NONE)
    } catch (e) {
        console.error("[AnimatedWallpaper] layer-shell failed:", e)
    }

    const fixed = new Gtk.Fixed({ hexpand: true, vexpand: true })
    fixed.set_can_target(false)
    win.set_child(fixed)
    let pictures: Gtk.Picture[] = []
    let hookedStream: Gtk.MediaFile | null = null
    let sizeHandler = 0
    const detach = () => {
        if (hookedStream && sizeHandler) hookedStream.disconnect(sizeHandler)
        sizeHandler = 0
        hookedStream = null
    }

    const layout = () => {
        const stream = AnimatedWallpaper.stream
        for (const pic of pictures) fixed.remove(pic)
        pictures = []
        if (!stream) return
        const geo = monitor.get_geometry()
        const iw = stream.get_intrinsic_width() || AnimatedWallpaper.prepared?.probe?.width || geo.width
        const ih = stream.get_intrinsic_height() || AnimatedWallpaper.prepared?.probe?.height || geo.height
        const { fit, focal } = Wallpaper.scalingFor(AnimatedWallpaper.prepared?.source ?? Wallpaper.current)
        const g = wallpaperGeometry(fit, iw, ih, geo.width, geo.height, focal)
        const place = (x: number, y: number, w: number, h: number) => {
            const pic = new Gtk.Picture({
                // The box already has the drawn image's exact aspect (or is
                // the stretch target), so FILL here distorts nothing beyond
                // what the chosen mode itself asks for.
                content_fit: Gtk.ContentFit.FILL,
                can_shrink: true,
                width_request: Math.max(1, Math.round(w)),
                height_request: Math.max(1, Math.round(h)),
                css_classes: ["animated-wallpaper-picture"],
            })
            pic.set_can_target(false)
            pic.set_paintable(stream)
            fixed.put(pic, Math.round(x), Math.round(y))
            pictures.push(pic)
        }
        if (fit === "tile" && g.tilesX * g.tilesY <= MAX_TILES) {
            for (let ty = 0; ty < g.tilesY; ty++)
                for (let tx = 0; tx < g.tilesX; tx++)
                    place(tx * iw, ty * ih, iw, ih)
        } else if (fit === "tile") {
            const fill = wallpaperGeometry("fill", iw, ih, geo.width, geo.height, focal)
            place(fill.offsetX, fill.offsetY, fill.drawW, fill.drawH)
        } else {
            place(g.offsetX, g.offsetY, g.drawW, g.drawH)
        }
    }

    const stampEmptyInput = () => {
        const surface = win.get_native()?.get_surface()
        if (surface?.set_input_region) surface.set_input_region(new Cairo.Region())
    }

    let counted = false
    const setCounted = (on: boolean) => {
        if (counted === on) return
        counted = on
        visibleCount += on ? 1 : -1
        AnimatedWallpaper.setVisibleSurfaces(Math.max(0, visibleCount))
    }

    const sync = () => {
        const show = AnimatedWallpaper.active && AnimatedWallpaper.decision !== "static-only"
        if (show && AnimatedWallpaper.stream) {
            // Intrinsic size arrives when the stream loads; reframe then.
            if (hookedStream !== AnimatedWallpaper.stream) {
                detach()
                hookedStream = AnimatedWallpaper.stream
                // Gdk.Paintable reports size changes via invalidate-size, not properties.
                sizeHandler = hookedStream.connect("invalidate-size", layout)
            }
            layout()
            if (!win.visible) win.present()
            stampEmptyInput()
        } else {
            detach()
            for (const pic of pictures) fixed.remove(pic)
            pictures = []
            if (win.visible) win.hide()
        }
    }

    const subs = subscriptionBag(win)
    subs.add(detach)
    subs.connect(monitor, "notify::geometry", sync)
    subs.add(AnimatedWallpaper.onChange(sync))
    // Mode/focal changes reframe the moving surface live, like the still.
    const wallId = Wallpaper.connect("changed", sync)
    win.connect("destroy", () => { try { Wallpaper.disconnect(wallId) } catch { /* gone */ } })
    win.connect("map", () => { stampEmptyInput(); setCounted(true) })
    win.connect("unmap", () => setCounted(false))
    win.connect("destroy", () => setCounted(false))
    sync()
    return win
}
