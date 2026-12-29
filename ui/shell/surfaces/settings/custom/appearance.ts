import { runSettingsAction } from "../SettingsErrors"
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GdkPixbuf from "gi://GdkPixbuf"
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import Theme from "../../../core/ThemeManager"
import { VeltrixButton, VeltrixFontButton, VeltrixRow } from "../../../../lib/veltrix-kit"
import NightLight from "../../../core/NightLightManager"
import Wallpaper from "../../../core/WallpaperManager"
import { ANIMATED_MIME_TYPES, ANIMATED_EXTENSIONS } from "../../../../lib/animated-wallpaper"
import { getBundledWallpapers, isAnimatedWallpaper } from "../../../../lib/wallpaper"
import { paintWallpaper } from "../../../../lib/wallpaper-paint"
import { wallpaperGeometry, normalizeFocal } from "../../../../lib/wallpaper-scaling"
import { cairoDraw } from "../../../../lib/veltrix-kit/platform/cairo-draw"
import { createSlantedWallpaperGallery } from "./SlantedWallpaperGallery"
import { buildLockDepthPanel } from "./lock-depth"
import { buildLockEditorPanel } from "./lock-editor"
import { t } from "../../../core/i18n"
import { createRow, bindWhileRealized } from "../SettingsHelpers"
import { safeDisconnect } from "../../../core/signals"
import type { PageCtx, ItemBuilder } from "../PreferencePage"

export const build = (ctx: PageCtx) => {
    const onTheme = <T,>(read: () => T) => (apply: (v: T) => void) => {
        apply(read())
        const id = Theme.connect("changed", () => apply(read()))
        return () => safeDisconnect(Theme, id)
    }

    // ── Bundled wallpapers, Navy Silk first ─────────────────────────────────
    // Navy Silk is the default wallpaper (owner, 2026-12-28): it leads the
    // strip so the default selection is the first thing seen, and it is the
    // fallback selection/preview when no wallpaper is recorded yet.
    const bundled = getBundledWallpapers()
        .filter(p => !p.includes("wallpaper-greeter"))
        .sort((a, b) => {
            const rank = (p: string) => p.endsWith("wallpaper-navy-silk.jpg") ? 0 : 1
            return rank(a) - rank(b)
        })
    const navySilk = bundled.find(p => p.endsWith("wallpaper-navy-silk.jpg")) ?? bundled[0] ?? ""

    /** What the picker shows as selected. A recorded wallpaper that exists
     *  wins; an empty/dangling record (fresh install, deleted file) falls
     *  back to Navy Silk instead of showing nothing selected over a blank
     *  preview box — the giant empty cream/grey slab in the field photos. */
    const effectiveCurrent = (): string => {
        const cur = Wallpaper.current
        if (cur && GLib.file_test(cur, GLib.FileTest.EXISTS)) return cur
        return navySilk
    }

    // ── Wallpaper Preview ───────────────────────────────────────────────────
    // The frame is the MONITOR's aspect (first monitor — the TV on Adnan's
    // desk), not a fixed 16:9 box, and the still is painted with the shared
    // scaling geometry (ui/lib/wallpaper-scaling.ts) in native-image ×
    // monitor space: the crop in this frame is the crop on the desktop,
    // for every mode. Dragging the frame in Fill mode moves the focal
    // point; releasing persists it (per wallpaper) and re-applies live.
    const monitorSize = ((): { w: number; h: number } => {
        try {
            const monitors = Gdk.Display.get_default()?.get_monitors()
            const geo = (monitors?.get_item(0) as Gdk.Monitor | null)?.get_geometry()
            if (geo && geo.width > 0 && geo.height > 0) return { w: geo.width, h: geo.height }
        } catch { /* no display yet: 16:9 frame, geometry still exact for it */ }
        return { w: 1920, h: 1080 }
    })()
    const FRAME_W = 320
    const frameH = Math.max(110, Math.min(320, Math.round(FRAME_W * monitorSize.h / monitorSize.w)))

    let previewPixbuf: any = null
    let previewNative = { w: 0, h: 0 }
    let dragFocal: { x: number; y: number } | null = null

    const preview = new Gtk.DrawingArea({
        width_request: FRAME_W,
        height_request: frameH,
        css_classes: ["wallpaper-preview"],
        halign: Gtk.Align.CENTER,
    })
    preview.set_cursor(Gdk.Cursor.new_from_name("grab", null))
    preview.set_draw_func(cairoDraw((_area: any, cr: any, dw: number, dh: number) => {
        // Rounded frame clip (CSS radius does not clip a DrawingArea paint).
        const r = 12
        cr.newPath()
        cr.arc(r, r, r, Math.PI, 1.5 * Math.PI)
        cr.arc(dw - r, r, r, 1.5 * Math.PI, 2 * Math.PI)
        cr.arc(dw - r, dh - r, r, 0, 0.5 * Math.PI)
        cr.arc(r, dh - r, r, 0.5 * Math.PI, Math.PI)
        cr.closePath()
        cr.clip()
        if (!previewPixbuf) {
            cr.setSourceRGBA(0.05, 0.06, 0.09, 1)
            cr.rectangle(0, 0, dw, dh)
            cr.fill()
            return
        }
        const { fit, focal } = Wallpaper.scalingFor(previewWanted || effectiveCurrent())
        paintWallpaper(cr, previewPixbuf, dw, dh, fit, dragFocal ?? focal, {
            imgW: previewNative.w || previewPixbuf.get_width(),
            imgH: previewNative.h || previewPixbuf.get_height(),
            outW: monitorSize.w, outH: monitorSize.h,
        })
    }))

    // Drag to reframe (Fill): the image follows the pointer, so the focal
    // point moves opposite the drag, scaled by the drawn image size.
    let dragStartFocal = { x: 0.5, y: 0.5 }
    const drag = new Gtk.GestureDrag({ button: 1 })
    drag.connect("drag-begin", () => {
        if (Wallpaper.fit !== "fill" || !previewPixbuf) return
        dragStartFocal = Wallpaper.focal
        dragFocal = { ...dragStartFocal }
    })
    drag.connect("drag-update", (_g: any, dx: number, dy: number) => {
        if (!dragFocal || !previewPixbuf) return
        const iw = previewNative.w || previewPixbuf.get_width()
        const ih = previewNative.h || previewPixbuf.get_height()
        const g = wallpaperGeometry("fill", iw, ih, monitorSize.w, monitorSize.h, dragStartFocal)
        const frame = FRAME_W / monitorSize.w
        dragFocal = normalizeFocal({
            x: dragStartFocal.x - dx / Math.max(1, g.drawW * frame),
            y: dragStartFocal.y - dy / Math.max(1, g.drawH * frame),
        })
        preview.queue_draw()
    })
    drag.connect("drag-end", () => {
        if (!dragFocal) return
        const focal = dragFocal
        dragFocal = null
        void runSettingsAction(() => Wallpaper.setFocal(focal))
        preview.queue_draw()
    })
    preview.add_controller(drag)

    // Moving badge + hover preview: an animated wallpaper's still is its
    // extracted frame; hovering plays the file itself, muted and looping,
    // small, framed by the same mode (Gtk.Picture content-fit; the exact
    // focal point is the still frame's and the desktop surface's — a
    // Picture cannot express it). Leaving pauses and the still returns.
    const movingBadge = new Gtk.Label({
        label: t("settings.appearance.moving"),
        css_classes: ["wallpaper-moving-badge"],
        halign: Gtk.Align.END, valign: Gtk.Align.START,
        margin_top: 8, margin_end: 8,
        visible: false,
    })
    movingBadge.set_can_target(false)
    const hoverPicture = new Gtk.Picture({
        width_request: FRAME_W,
        height_request: frameH,
        content_fit: Gtk.ContentFit.COVER,
        can_shrink: true,
        css_classes: ["wallpaper-preview"],
        halign: Gtk.Align.CENTER,
        visible: false,
    })
    hoverPicture.set_can_target(false)
    const previewOverlay = new Gtk.Overlay({ halign: Gtk.Align.CENTER })
    previewOverlay.set_child(preview)
    previewOverlay.add_overlay(hoverPicture)
    previewOverlay.add_overlay(movingBadge)

    let hoverStream: Gtk.MediaFile | null = null
    let previewWanted = ""
    let previewStill = ""
    const stopHoverPreview = () => {
        if (hoverStream) { try { hoverStream.set_playing(false) } catch { /* gone */ } hoverStream = null }
        hoverPicture.set_paintable(null)
        hoverPicture.visible = false
    }
    const updatePreview = (path: string) => {
        const wanted = path && GLib.file_test(path, GLib.FileTest.EXISTS) ? path : navySilk
        if (!wanted) return
        previewWanted = wanted
        stopHoverPreview()
        movingBadge.visible = isAnimatedWallpaper(wanted)
        // The still to frame: the file itself, or an animated wallpaper's
        // extracted frame (the shell wrote its path into the config).
        const still = isAnimatedWallpaper(wanted)
            ? (wanted === Wallpaper.current ? Wallpaper.staticFrame : "")
            : wanted
        if (!still || !GLib.file_test(still, GLib.FileTest.EXISTS)) {
            previewStill = ""; previewPixbuf = null; preview.queue_draw(); return
        }
        if (still === previewStill && previewPixbuf) { preview.queue_draw(); return }
        previewStill = still
        try {
            const [, nw, nh] = GdkPixbuf.Pixbuf.get_file_info(still)
            previewNative = { w: nw, h: nh }
        } catch { previewNative = { w: 0, h: 0 } }
        Gio.File.new_for_path(still).read_async(GLib.PRIORITY_DEFAULT, null, (file: any, res: any) => {
            let stream: any
            try { stream = file.read_finish(res) } catch { return }
            // Bounded decode, aspect PRESERVED (960 box): the paint scales
            // it into monitor space, so a portrait still stays portrait.
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                stream, 960, 960, true, null, (_s: any, r: any) => {
                    if (previewStill !== still) return   // a newer pick won
                    try {
                        const pb = GdkPixbuf.Pixbuf.new_from_stream_finish(r)
                        previewPixbuf = pb.apply_embedded_orientation() ?? pb
                    } catch { previewPixbuf = null }
                    preview.queue_draw()
                })
        })
    }
    const hover = new Gtk.EventControllerMotion()
    hover.connect("enter", () => {
        if (!isAnimatedWallpaper(previewWanted)) return
        stopHoverPreview()
        hoverStream = Gtk.MediaFile.new_for_file(Gio.File.new_for_path(previewWanted))
        hoverStream.set_loop(true)
        hoverStream.set_muted(true) // preview is always silent, like the wallpaper
        hoverStream.set_volume(0)
        hoverPicture.content_fit = {
            fill: Gtk.ContentFit.COVER, fit: Gtk.ContentFit.CONTAIN,
            stretch: Gtk.ContentFit.FILL, centre: Gtk.ContentFit.SCALE_DOWN,
            tile: Gtk.ContentFit.COVER,
        }[Wallpaper.fit]
        hoverPicture.set_paintable(hoverStream)
        hoverPicture.visible = true
        hoverStream.connect("notify::error", () => {
            // No decoder for this file here: back to the still, not black.
            if ((hoverStream as any)?.error) { stopHoverPreview(); preview.queue_draw() }
        })
        hoverStream.set_playing(true)
    })
    hover.connect("leave", () => {
        if (!hoverStream) return
        stopHoverPreview()
        preview.queue_draw() // back to the still frame
    })
    previewOverlay.connect("unmap", stopHoverPreview)
    previewOverlay.add_controller(hover)
    updatePreview(effectiveCurrent())
    Wallpaper.refreshFromDaemon()

    const previewRow = new Gtk.ListBoxRow({
        css_classes: ["veltrix-row", "wallpaper-preview-row"],
        activatable: false,
        selectable: false,
    })
    previewRow.set_child(previewOverlay)

    // ── Bundled Wallpapers Gallery (slanted panels) ─────────────────────────
    // ONE horizontal scrollable line of thumbnails under the preview
    // (owner, 2026-12-28), in the slanted parallelogram frames of his
    // reference picker. One Cairo-painted DrawingArea inside a scroller,
    // not a row of buttons: the panels overlap, so only a single widget
    // with a point-in-parallelogram hit test can tell which panel a click
    // landed on. No CenterBox wrapper: centring a wider-than-the-row child
    // is exactly what painted the old strip past both card edges.
    let refreshThumbActive: ((currentPath: string) => void) | null = null
    let galleryRow: Gtk.ListBoxRow

    if (bundled.length > 0) {
        const gallery = createSlantedWallpaperGallery(bundled, effectiveCurrent(), (wallPath) => {
            void runSettingsAction(() => Wallpaper.setWallpaper(wallPath))
            updatePreview(wallPath)
            if (refreshThumbActive) refreshThumbActive(wallPath)
        })

        refreshThumbActive = (currentPath: string) => gallery.refresh(currentPath)

        galleryRow = new Gtk.ListBoxRow({
            css_classes: ["veltrix-row", "wallpaper-gallery-row"],
            activatable: false,
            selectable: false,
        })
        galleryRow.set_child(gallery.widget)
    } else {
        galleryRow = new Gtk.ListBoxRow({
            css_classes: ["veltrix-row", "wallpaper-gallery-row"],
            activatable: false,
            selectable: false,
            visible: false,
        })
    }

    // ── Wallpaper File Picker ───────────────────────────────────────────────
    const changeBtn = VeltrixButton({
        label: t("settings.appearance.browse"),
        variant: "secondary",
        pill: true,
        valign: Gtk.Align.CENTER,
    })
    const videoBtn = VeltrixButton({
        label: t("widget.screenrecord.settings.video-group") + "…",
        variant: "primary", pill: true, valign: Gtk.Align.CENTER,
    })
    videoBtn.tooltip_text = "MP4 · WebM · GIF · MOV · M4V"
    const actions = new Gtk.Box({ spacing: 8, valign: Gtk.Align.CENTER })
    const spinner = new Gtk.Spinner({ visible: false })
    actions.append(spinner)
    actions.append(changeBtn)
    actions.append(videoBtn)

    const applyChoice = async (path: string) => {
        actions.sensitive = galleryRow.sensitive = false
        spinner.visible = true
        spinner.start()
        try {
            await runSettingsAction(() => Wallpaper.setWallpaper(path))
            updatePreview(effectiveCurrent())
            refreshThumbActive?.(effectiveCurrent())
        } finally {
            spinner.stop()
            spinner.visible = false
            actions.sensitive = galleryRow.sensitive = true
        }
    }
    const openPicker = (moving: boolean) => {
        const dialog = new Gtk.FileDialog({
            title: t("settings.appearance.dialog.wallpaper"),
            modal: true,
        })
        const filter = new Gtk.FileFilter()
        if (!moving) {
            for (const mime of ["image/jpeg", "image/png", "image/webp", "image/avif"])
                filter.add_mime_type(mime)
        }
        for (const mime of ANIMATED_MIME_TYPES) filter.add_mime_type(mime)
        for (const ext of ANIMATED_EXTENSIONS) filter.add_suffix(ext.slice(1))
        filter.set_name(moving ? "MP4 · WebM · GIF · MOV · M4V" : t("settings.appearance.filter.moving"))
        const filters = new Gio.ListStore({ item_type: Gtk.FileFilter.$gtype })
        filters.append(filter)
        dialog.set_filters(filters)

        const videos = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_VIDEOS)
        const initial = moving && videos && GLib.file_test(videos, GLib.FileTest.IS_DIR) ? videos : GLib.get_home_dir()
        dialog.set_initial_folder(Gio.File.new_for_path(initial))

        // Parent the dialog to the Settings window so it opens modal/centered over
        // it (like the font picker) instead of as an unparented, tiled toplevel.
        dialog.open(changeBtn.get_root() as Gtk.Window, null, (_: any, result: any) => {
            try {
                const file = dialog.open_finish(result)
                const path = file?.get_path()
                if (path) void applyChoice(path)
            } catch (_) { /* user cancelled */ }
        })
    }
    changeBtn.connect("clicked", () => openPicker(false))
    videoBtn.connect("clicked", () => openPicker(true))

    // Unconditionally follow wallpaper changes from external tools.
    // Use bindWhileRealized because Settings hides rather than destroys its window.
    bindWhileRealized(ctx.page, () => {
        updatePreview(effectiveCurrent())
        if (refreshThumbActive) refreshThumbActive(effectiveCurrent())
        const wallId = Wallpaper.connect("changed", () => {
            updatePreview(effectiveCurrent())
            if (refreshThumbActive) refreshThumbActive(effectiveCurrent())
        })
        return () => safeDisconnect(Wallpaper, wallId)
    })

    // ── Accent Color Picker ─────────────────────────────────────────────────
    // REMOVED (cyan-only, owner decision 2026-11-12): cyan #00E5FF is the only
    // accent and the picker is gone entirely — no swatches, no slot. The accent
    // itself still comes from Theme (always cyan); see core/ThemeManager.

    // ── Night Light Schedule Times ──────────────────────────────────────────
    const timePicker = (initial: string, onChange: (t: string) => void) => {
        const [ih, im] = initial.split(":").map(Number)
        const safeH = isNaN(ih) ? 20 : Math.max(0, Math.min(23, ih))
        const safeM = isNaN(im) ? 0  : Math.max(0, Math.min(59, im))

        const makeSpin = (lo: number, hi: number, val: number) => {
            const spin = new Gtk.SpinButton({
                adjustment: new Gtk.Adjustment({ lower: lo, upper: hi, step_increment: 1, value: val }),
                width_chars: 2, wrap: true, numeric: true, digits: 0,
                valign: Gtk.Align.CENTER,
                css_classes: ["time-spin"],
            })
            spin.connect("output", () => {
                spin.set_text(String(Math.round(spin.value)).padStart(2, "0"))
                return true
            })
            return spin
        }

        const hSpin = makeSpin(0, 23, safeH)
        const mSpin = makeSpin(0, 59, safeM)

        let syncing = false
        const emit = () => {
            if (syncing) return
            const h = String(Math.round(hSpin.value)).padStart(2, "0")
            const m = String(Math.round(mSpin.value)).padStart(2, "0")
            onChange(`${h}:${m}`)
        }
        hSpin.connect("value-changed", emit)
        mSpin.connect("value-changed", emit)

        const box = new Gtk.Box({ spacing: 4, valign: Gtk.Align.CENTER })
        box.append(hSpin)
        box.append(new Gtk.Label({ label: ":", css_classes: ["veltrix-row-subtitle"] }))
        box.append(mSpin)
        const sync = (time: string) => {
            const [h, m] = time.split(":").map(Number)
            if (isNaN(h) || isNaN(m)) return
            syncing = true
            hSpin.value = h
            mSpin.value = m
            syncing = false
        }
        return { box, sync }
    }

    const schedTimeBox = new Gtk.Box({ spacing: 24, valign: Gtk.Align.CENTER })

    const from = timePicker(NightLight.scheduleFrom, (v) => NightLight.setScheduleFrom(v))
    const to   = timePicker(NightLight.scheduleTo,   (v) => NightLight.setScheduleTo(v))

    const fromBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4 })
    fromBox.append(new Gtk.Label({ label: t("settings.appearance.night-light-from"), halign: Gtk.Align.START, css_classes: ["veltrix-row-subtitle"] }))
    fromBox.append(from.box)

    const toBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4 })
    toBox.append(new Gtk.Label({ label: t("settings.appearance.night-light-to"), halign: Gtk.Align.START, css_classes: ["veltrix-row-subtitle"] }))
    toBox.append(to.box)

    schedTimeBox.append(fromBox)
    schedTimeBox.append(toBox)

    const schedTimeRow = VeltrixRow("", "", schedTimeBox)

    const syncNightLightTimes = () => {
        from.sync(NightLight.scheduleFrom)
        to.sync(NightLight.scheduleTo)
    }
    bindWhileRealized(ctx.page, () => {
        syncNightLightTimes()
        const nlChangedId = NightLight.connect("changed", syncNightLightTimes)
        return () => safeDisconnect(NightLight, nlChangedId)
    })

    // ── Fonts ───────────────────────────────────────────────────────────────
    // Inside VeltrixFontButton, title is used in the font picker modal dialog.
    // The row label and subtitle are rendered via createRow from slot.title/slot.subtitle.
    const makeInterfaceFontBtn = (title: string) => VeltrixFontButton({
        font: Theme.interfaceFont,
        title,
        onFontSet: (f) => Theme.setFont(f),
        onExtChange: onTheme(() => Theme.interfaceFont),
    })

    const makeMonoFontBtn = (title: string) => VeltrixFontButton({
        font: Theme.monoFont,
        title,
        onFontSet: (f) => Theme.setMonoFont(f),
        onExtChange: onTheme(() => Theme.monoFont),
    })

    return {
        wallpaperPreview: () => previewRow,
        wallpaperGallery: () => galleryRow,
        wallpaperPicker: (slot) => createRow(
            slot.title + " · " + t("widget.screenrecord.settings.video-group") + " · GIF",
            t("settings.appearance.moving.desc"), actions),
        lockDepth: () => buildLockDepthPanel(ctx.page),
        lockEditor: () => buildLockEditorPanel(ctx.page),
        nightScheduleTimes: () => schedTimeRow,
        interfaceFont: (slot) => createRow(slot.title, slot.subtitle, makeInterfaceFontBtn(slot.title)),
        monoFont: (slot) => createRow(slot.title, slot.subtitle, makeMonoFontBtn(slot.title)),
    } satisfies Record<string, ItemBuilder>
}
