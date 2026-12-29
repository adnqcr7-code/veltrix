import { resolveWallpaper } from "../../../../lib/wallpaper"
import Gtk from "gi://Gtk?version=4.0"
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import Wallpaper from "../../../core/WallpaperManager"
import { VeltrixButton, makeHSlider } from "../../../../lib/veltrix-kit"
import { bindWhileRealized } from "../SettingsHelpers"
import { safeDisconnect } from "../../../core/signals"
import { DepthClock } from "../../../../lib/depth-clock"
import type { RegionSettings } from "../../../../lib/clock"
import {
    DEPTH_STYLES, DEPTH_COLOURS,
    readLockDepthConfig, writeLockDepthConfig, ensureDepthCutout,
    type LockDepthConfig, type DepthClockStyle,
} from "../../../../lib/lock-depth"
import { syncLayoutClock } from "../../../../lib/lock-layout"

// Settings → Wallpaper → Lock Screen: the depth effect's controls with a
// live preview over the current wallpaper (wallpaper → clock → foreground
// cutout, the same layer order as the lock screen itself). Every change
// persists immediately to ~/.config/veltrix/lock-depth.json + the greeter
// mirror (ui/lib/lock-depth.ts); there is no Apply button to forget.
//
function readRegion(): RegionSettings {
    try {
        const schema = Gio.SettingsSchemaSource.get_default()?.lookup("org.veltrix.region", true)
        if (!schema) return { timeFormat: "24h", showSeconds: false }
        const s = new Gio.Settings({ settings_schema: schema })
        return {
            timeFormat: s.get_string("time-format") === "12h" ? "12h" : "24h",
            showSeconds: s.get_boolean("show-seconds"),
        }
    } catch {
        return { timeFormat: "24h", showSeconds: false }
    }
}

const rgbaHex = (c: [number, number, number, number]) =>
    "#" + c.slice(0, 3).map(v => Math.round(v * 255).toString(16).padStart(2, "0")).join("")

export function buildLockDepthPanel(page: Gtk.Widget): Gtk.ListBoxRow {
    let cfg: LockDepthConfig = readLockDepthConfig("user")
    const save = () => writeLockDepthConfig(cfg)

    const root = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12 })

    const heading = new Gtk.Label({
        label: "Lock Screen",
        css_classes: ["veltrix-row-title"],
        halign: Gtk.Align.START,
    })
    const sub = new Gtk.Label({
        label: "Place the clock behind a skyline or silhouette. Veltrix finds edges offline, without AI or downloads.",
        css_classes: ["veltrix-row-subtitle"],
        halign: Gtk.Align.START,
        wrap: true,
        xalign: 0,
    })
    root.append(heading)
    root.append(sub)

    // ── Live preview ─────────────────────────────────────────────────────
    const preview = new Gtk.Overlay({ height_request: 240, css_classes: ["depth-preview"] })
    const previewBg = new Gtk.Picture({ hexpand: true, vexpand: true, content_fit: Gtk.ContentFit.COVER })
    preview.set_child(new Gtk.Box())
    preview.add_overlay(previewBg)
    preview.set_overflow(Gtk.Overflow.HIDDEN)
    let previewClock: Gtk.Widget | null = null
    let previewFg: Gtk.Picture | null = null

    const currentWallpaper = (): string => {
        const cur = resolveWallpaper("lockscreen")
        if (cur && GLib.file_test(cur, GLib.FileTest.EXISTS)) return cur
        if (cfg.wallpaper && GLib.file_test(cfg.wallpaper, GLib.FileTest.EXISTS)) return cfg.wallpaper
        return ""
    }

    const refreshPreview = () => {
        const wall = currentWallpaper()
        if (wall) previewBg.set_file(Gio.File.new_for_path(wall))
        if (previewClock) { preview.remove_overlay(previewClock); previewClock = null }
        if (previewFg) { preview.remove_overlay(previewFg); previewFg = null }
        if (!cfg.enabled) return
        const clockLayer = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL, hexpand: true, vexpand: true, margin_top: 14,
        })
        clockLayer.set_can_target(false)
        clockLayer.append(DepthClock({
            config: cfg, readRegion, preview: true,
            heightPx: Math.round(120 * cfg.size),
        }))
        previewClock = clockLayer
        preview.add_overlay(clockLayer)
        if (cfg.verdict === "depth" && cfg.cutout &&
            GLib.file_test(cfg.cutout, GLib.FileTest.EXISTS) &&
            (!wall || cfg.wallpaper === wall)) {
            const fg = new Gtk.Picture({ hexpand: true, vexpand: true, content_fit: Gtk.ContentFit.COVER })
            fg.set_filename(cfg.cutout)
            fg.set_can_target(false)
            previewFg = fg
            preview.add_overlay(fg)
        }
    }
    root.append(preview)

    // ── Status + quick re-analyse ────────────────────────────────────────
    const statusRow = new Gtk.Box({ spacing: 8 })
    const status = new Gtk.Label({
        label: "", css_classes: ["veltrix-row-subtitle"],
        halign: Gtk.Align.START, hexpand: true, wrap: true, xalign: 0,
    })
    const reanalyseBtn = VeltrixButton({
        label: "Re-scan",
        variant: "ghost",
    })
    reanalyseBtn.connect("clicked", () => { void analyse() })
    reanalyseBtn.valign = Gtk.Align.CENTER
    statusRow.append(status)
    statusRow.append(reanalyseBtn)
    root.append(statusRow)

    let analysing = false
    const analyse = async () => {
        const wall = currentWallpaper()
        if (!wall || analysing) return
        analysing = true
        reanalyseBtn.sensitive = false
        status.label = "Scanning wallpaper offline…"
        const res = await ensureDepthCutout(wall)
        analysing = false
        reanalyseBtn.sensitive = true
        cfg = readLockDepthConfig("user")
        status.label = !cfg.enabled ? "Turn on Depth effect to place the clock behind your wallpaper."
            : !res.ok ? "Couldn't read this wallpaper — try another image."
            : res.verdict === "depth" ? "Looks great! Your clock sits behind the foreground."
            : "No clear subject edge found, so the clock stays in front to stay readable."
        refreshPreview()
    }
    const refreshStatus = () => {
        if (!cfg.enabled) {
            status.label = "Off — your clock stays in front of the wallpaper."
            reanalyseBtn.visible = false
            return
        }
        reanalyseBtn.visible = true
        if (cfg.wallpaper === currentWallpaper() && cfg.cutout.endsWith("-edges.png") &&
            GLib.file_test(cfg.cutout, GLib.FileTest.EXISTS)) {
            status.label = cfg.verdict === "depth"
                ? "Depth effect ready · clock sits behind the foreground."
                : "No clear subject edge found · clock stays in front."
            return
        }
        void analyse()
    }

    // ── Toggle ───────────────────────────────────────────────────────────
    const toggleRowBox = new Gtk.Box({ spacing: 12 })
    const toggleLabel = new Gtk.Label({
        label: "Depth effect", css_classes: ["veltrix-row-title"],
        halign: Gtk.Align.START, hexpand: true,
    })
    const toggle = new Gtk.Switch({ active: cfg.enabled, valign: Gtk.Align.CENTER })
    toggle.connect("notify::active", () => {
        cfg.enabled = toggle.active
        save()
        refreshPreview()
        refreshStatus()
    })
    toggleRowBox.append(toggleLabel)
    toggleRowBox.append(toggle)
    root.append(toggleRowBox)

    // ── Clock style ──────────────────────────────────────────────────────
    const styleLabel = new Gtk.Label({
        label: "Clock style", css_classes: ["veltrix-row-title"], halign: Gtk.Align.START,
    })
    root.append(styleLabel)
    const styleBox = new Gtk.Box({
        spacing: 0, homogeneous: true,
        css_classes: ["settings-preset-group", "linked"],
    })
    const styleBtns: Array<{ btn: Gtk.Button; value: DepthClockStyle }> = []
    const paintStyles = () => styleBtns.forEach(({ btn, value }) => {
        if (value === cfg.style) btn.add_css_class("veltrix-btn--primary")
        else btn.remove_css_class("veltrix-btn--primary")
    })
    ;(Object.keys(DEPTH_STYLES) as DepthClockStyle[]).forEach(value => {
        const btn = new Gtk.Button({
            label: DEPTH_STYLES[value].label, css_classes: ["settings-preset-btn"],
        })
        btn.connect("clicked", () => {
            cfg.style = value
            save(); paintStyles(); refreshPreview()
            syncLayoutClock({ style: value })
        })
        styleBtns.push({ btn, value })
        styleBox.append(btn)
    })
    paintStyles()
    root.append(styleBox)

    // ── Colour / gradient ────────────────────────────────────────────────
    const colourLabel = new Gtk.Label({
        label: "Clock colour", css_classes: ["veltrix-row-title"], halign: Gtk.Align.START,
    })
    root.append(colourLabel)
    const colourBox = new Gtk.FlowBox({
        selection_mode: Gtk.SelectionMode.NONE,
        row_spacing: 6,
        column_spacing: 6,
        max_children_per_line: 7,
        min_children_per_line: 2,
        homogeneous: false,
    })
    const colourBtns: Array<{ btn: Gtk.Button; value: string }> = []
    const paintColours = () => colourBtns.forEach(({ btn, value }) => {
        if (value === cfg.color) btn.add_css_class("veltrix-btn--primary")
        else btn.remove_css_class("veltrix-btn--primary")
    })
    Object.entries(DEPTH_COLOURS).forEach(([value, preset]) => {
        const btn = new Gtk.Button({ css_classes: ["settings-preset-btn", "depth-swatch"] })
        const lbl = new Gtk.Label({ use_markup: true })
        lbl.set_markup(`<span foreground="${rgbaHex(preset.bottom)}" size="large">●</span> ${preset.label}`)
        btn.set_child(lbl)
        btn.connect("clicked", () => {
            cfg.color = value
            save(); paintColours(); refreshPreview()
            syncLayoutClock({ color: rgbaHex(preset.bottom) })
        })
        colourBtns.push({ btn, value })
        colourBox.insert(btn, -1)
    })
    paintColours()
    root.append(colourBox)

    // ── Size ─────────────────────────────────────────────────────────────
    const sizeRow = new Gtk.Box({ spacing: 12 })
    const sizeLabel = new Gtk.Label({
        label: "Clock size", css_classes: ["veltrix-row-title"],
        halign: Gtk.Align.START, hexpand: true,
    })
    const sizeValue = new Gtk.Label({
        label: `${Math.round(cfg.size * 100)}%`, css_classes: ["slider-value-label"],
        width_chars: 5, xalign: 1,
    })
    let syncSize = (_value: number) => {}
    const sizeSlider = makeHSlider({
        onExtChange: cb => {
            syncSize = cb
            cb(Math.round(cfg.size * 100))
            return () => { syncSize = () => {} }
        },
        min: 60, max: 150, value: Math.round(cfg.size * 100),
        width_request: 180, debounce: 0,
        onChange: (v: number) => {
            cfg.size = Math.round(v) / 100
            save(); refreshPreview()
            syncLayoutClock({ size: cfg.size })
        },
        onValueChanged: (v: number) => { sizeValue.label = `${Math.round(v)}%` },
    })
    const resetBtn = VeltrixButton({
        label: "Reset",
        variant: "ghost",
    })
    resetBtn.connect("clicked", () => {
            cfg.style = "condensed"
            cfg.color = "glass"
            cfg.size = 1
            save()
            paintStyles(); paintColours()
            syncSize(100)
            sizeValue.label = "100%"
            refreshPreview()
            syncLayoutClock({ style: "condensed", color: rgbaHex(DEPTH_COLOURS.glass.bottom), size: 1 })
    })
    resetBtn.valign = Gtk.Align.CENTER
    sizeRow.append(sizeLabel)
    sizeRow.append(sizeSlider)
    sizeRow.append(sizeValue)
    sizeRow.append(resetBtn)
    root.append(sizeRow)

    // Wallpaper changed elsewhere (gallery above, rotation, agent):
    // preview follows, and the new image is segmented at set time.
    bindWhileRealized(page, () => {
        cfg = readLockDepthConfig("user")
        toggle.active = cfg.enabled
        syncSize(Math.round(cfg.size * 100))
        sizeValue.label = `${Math.round(cfg.size * 100)}%`
        paintStyles(); paintColours()
        refreshPreview()
        void refreshStatus()
        const id = Wallpaper.connect("changed", () => {
            refreshPreview()
            if (cfg.enabled) void analyse()
        })
        return () => safeDisconnect(Wallpaper, id)
    })
    refreshPreview()
    void refreshStatus()

    const row = new Gtk.ListBoxRow({
        css_classes: ["veltrix-row", "depth-panel-row"],
        activatable: false,
        selectable: false,
    })
    row.set_child(root)
    return row
}
