import { resolveWallpaper } from "../../../../lib/wallpaper"
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import Wallpaper from "../../../core/WallpaperManager"
import { VeltrixButton, makeHSlider } from "../../../../lib/veltrix-kit"
import { bindWhileRealized } from "../SettingsHelpers"
import { clearChildren, disposeWidget } from "../../../common/dispose"
import { safeDisconnect } from "../../../core/signals"
import { DepthClock } from "../../../../lib/depth-clock"
import type { RegionSettings } from "../../../../lib/clock"
import { makeAvatar } from "../../../../lib/avatar"
import { getCurrentUser } from "../../../../lib/users"
import { ndIcon } from "../../../../lib/veltrix-kit/platform/icons"
import { cairoDraw } from "../../../../lib/veltrix-kit/platform/cairo-draw"
import {
    DEPTH_STYLES,
    readLockDepthConfig, writeLockDepthConfig, ensureDepthCutout,
    type LockDepthConfig, type DepthClockStyle,
} from "../../../../lib/lock-depth"
import {
    readLockLayout, writeLockLayout, presetLayout, snapCentrePx,
    LAYOUT_PRESETS, type LockLayout, type LockElementId, type LayoutPresetId,
} from "../../../../lib/lock-layout"
import { applyLockLayout, type LayoutHandle, type LayoutElements } from "../../../../lib/lock-layout-apply"

// Settings → Appearance → Lock Screen → Customize (owner, 2026-12-28):
// the lock screen / greeter layout editor. The preview is the REAL lock
// composition — same element widgets, same apply engine
// (ui/lib/lock-layout-apply.ts), same layer order (wallpaper → clock →
// depth cutout → identity/pill/power) — scaled to the panel, and every
// element drags in place with centre snap guides. Controls under it
// cover size/style/colour per element; every change persists immediately
// (lock-layout.json + greeter mirror; clock style/colour/size also fold
// into lock-depth.json so the depth panel above never disagrees).
//
// The preview's password field is a replica: not focusable, no auth
// behind it. The real surfaces enforce the safety contract (clamped
// on-screen, keyboard focus guaranteed, Ctrl+Shift+R resets live).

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

const hexToRgba = (hex: string): Gdk.RGBA => {
    const rgba = new Gdk.RGBA()
    rgba.parse(hex)
    return rgba
}
const rgbaToHex = (c: Gdk.RGBA): string =>
    "#" + [c.red, c.green, c.blue]
        .map(v => Math.round(v * 255).toString(16).padStart(2, "0")).join("")

export function buildLockEditorPanel(page: Gtk.Widget): Gtk.ListBoxRow {
    let layout: LockLayout = readLockLayout("user")
    let depth: LockDepthConfig = readLockDepthConfig("user")
    // The layout is the clock's source of truth (the surfaces fold it
    // into the depth config); every save below pushes style/colour/size
    // back into lock-depth.json, and the depth panel folds its changes
    // into the layout — so the two panels cannot disagree for long.

    const pieces: LockElementId[] = ["clock", "avatar", "identity", "pill", "power"]
    const names = { clock: "Clock", avatar: "Picture", identity: "Name", pill: "Password", power: "Power" }
    let selected: LockElementId = "clock"
    let elements: LayoutElements | null = null
    const tabs = new Map<LockElementId, Gtk.Button>()
    const groups = new Map<LockElementId, Gtk.Box>()
    const select = (id: LockElementId) => {
        selected = id
        for (const key of pieces) {
            const tab = tabs.get(key)
            const active = key === id
            if (active) {
                tab?.add_css_class("veltrix-btn--primary")
                elements?.[key].add_css_class("ll-selected")
            } else {
                tab?.remove_css_class("veltrix-btn--primary")
                elements?.[key].remove_css_class("ll-selected")
            }
            groups.get(key)?.set_visible(active)
        }
        guides.queue_draw()
    }
    let handle: LayoutHandle | null = null
    let previewLayers: Gtk.Widget[] = []
    let guideX: number | null = null
    let guideY: number | null = null

    const undo = VeltrixButton({ label: "Undo", variant: "secondary", pill: true })
    undo.sensitive = false
    const snapshot = () => JSON.stringify({ layout, enabled: depth.enabled })
    const previous: string[] = []
    let saved = snapshot()
    const save = (record = true) => {
        const next = snapshot()
        if (next === saved) return
        if (record) {
            previous.push(saved)
            if (previous.length > 32) previous.shift()
        }
        saved = next
        undo.sensitive = previous.length > 0
        writeLockLayout(layout)
        depth = {
            ...readLockDepthConfig("user"), enabled: depth.enabled,
            style: layout.clock.style,
            color: layout.clock.color,
            size: Math.max(0.6, Math.min(1.5, layout.clock.size)),
        }
        writeLockDepthConfig(depth)
    }

    const root = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12 })
    root.append(new Gtk.Label({
        label: "Customize lock screen", css_classes: ["veltrix-row-title"], halign: Gtk.Align.START,
    }))
    root.append(new Gtk.Label({
        label: "Drag a piece to move it, or drag its corner handles to resize. Changes save automatically.",
        css_classes: ["veltrix-row-subtitle"], halign: Gtk.Align.START, wrap: true, xalign: 0,
    }))

    // ── Live preview ─────────────────────────────────────────────────────
    const preview = new Gtk.Overlay({
        css_classes: ["depth-preview", "lock-editor-preview"],
    })
    // 16:9 frame: normalized positions + width-based scale only agree
    // with the real surface when the preview has a screen's aspect.
    const previewFrame = new Gtk.AspectFrame({
        ratio: 16 / 9, obey_child: false, height_request: 324,
    })
    previewFrame.set_child(preview)
    const previewBg = new Gtk.Picture({ hexpand: true, vexpand: true, content_fit: Gtk.ContentFit.COVER })
    // Wallpaper dimensions must never determine the minimum size of Settings.
    preview.set_overflow(Gtk.Overflow.HIDDEN)
    preview.set_child(new Gtk.Box({ hexpand: true, vexpand: true }))
    previewBg.set_can_target(false)
    preview.add_overlay(previewBg)
    const guides = new Gtk.DrawingArea({ hexpand: true, vexpand: true })
    guides.set_can_target(false)
    const selectedBox = (): { x: number; y: number; w: number; h: number } | null => {
        if (!handle || !elements) return null
        const el = elements[selected]
        const c = handle.centrePx(selected)
        if (!c || !el.visible) return null
        const w = el.get_width(), h = el.get_height()
        if (w < 8 || h < 8) return null
        return { x: c.x - w / 2, y: c.y - h / 2, w, h }
    }
    const cornerPoints = (b: { x: number; y: number; w: number; h: number }) => [
        { x: b.x, y: b.y },
        { x: b.x + b.w, y: b.y },
        { x: b.x, y: b.y + b.h },
        { x: b.x + b.w, y: b.y + b.h },
    ]
    guides.set_draw_func(cairoDraw((_a: any, cr: any, w: number, h: number) => {
        cr.setSourceRGBA(0.28, 0.85, 0.91, 0.9)
        cr.setLineWidth(1)
        cr.setDash([5, 4], 0)
        if (guideX !== null) { cr.moveTo(guideX + 0.5, 0); cr.lineTo(guideX + 0.5, h); cr.stroke() }
        if (guideY !== null) { cr.moveTo(0, guideY + 0.5); cr.lineTo(w, guideY + 0.5); cr.stroke() }
        const b = selectedBox()
        if (b && selected !== "power") {
            cr.setDash([], 0)
            cr.setLineWidth(1.5)
            cr.setSourceRGBA(0.28, 0.85, 0.91, 0.85)
            cr.rectangle(b.x, b.y, b.w, b.h)
            cr.stroke()
            for (const p of cornerPoints(b)) {
                cr.setSourceRGBA(1, 1, 1, 0.98)
                cr.rectangle(p.x - 4, p.y - 4, 8, 8)
                cr.fill()
                cr.setSourceRGBA(0.18, 0.72, 0.82, 0.98)
                cr.rectangle(p.x - 4, p.y - 4, 8, 8)
                cr.stroke()
            }
        }
    }))
    const toolbar = new Gtk.Box({ spacing: 6, css_classes: ["lock-toolbar"] })
    root.append(toolbar)
    root.append(previewFrame)
    const tabRow = new Gtk.Box({ homogeneous: true, css_classes: ["settings-preset-group", "linked"] })
    for (const id of pieces) {
        const btn = new Gtk.Button({ label: names[id], css_classes: ["settings-preset-btn"] })
        btn.connect("clicked", () => select(id))
        tabs.set(id, btn)
        tabRow.append(btn)
    }
    root.append(tabRow)

    const currentWallpaper = (): string => {
        const cur = resolveWallpaper("lockscreen")
        if (cur && GLib.file_test(cur, GLib.FileTest.EXISTS)) return cur
        if (depth.wallpaper && GLib.file_test(depth.wallpaper, GLib.FileTest.EXISTS)) return depth.wallpaper
        return ""
    }

    // Match the logical display width used by the real, unscaled lock surface.
    const screenWidth = () => {
        const display = preview.get_display()
        const surface = preview.get_native()?.get_surface()
        const monitor = surface ? display.get_monitor_at_surface(surface)
            : display.get_monitors().get_item(0) as Gdk.Monitor | null
        return monitor?.get_geometry().width || 1920
    }
    const replicaElements = (scale: number): LayoutElements => {
        const user = getCurrentUser()
        const clock: Gtk.Widget = depth.enabled
            ? DepthClock({
                config: { ...depth, size: Math.max(0.6, Math.min(1.5, layout.clock.size)),
                          style: layout.clock.style, color: layout.clock.color },
                readRegion, preview: true,
                heightPx: Math.max(40, Math.round(340 * Math.min(1.5, layout.clock.size) * scale)),
            })
            : (() => {
                const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 0 })
                const now = GLib.DateTime.new_now_local()
                const time = new Gtk.Label({
                    label: now.format(readRegion().timeFormat === "12h" ? "%I:%M" : "%H:%M") ?? "",
                    css_classes: ["greeter-clock"], halign: Gtk.Align.CENTER,
                })
                const date = new Gtk.Label({
                    label: now.format("%A, %B %-d") ?? "",
                    css_classes: ["greeter-date"], halign: Gtk.Align.CENTER,
                })
                box.append(time)
                box.append(date)
                return box
            })()

        const avatar = makeAvatar(Math.max(24, Math.round(layout.avatar.size * scale)))
        avatar.setSource(user.avatarPath)

        const identity = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 0 })
        identity.append(new Gtk.Label({
            label: user.displayName, css_classes: ["greeter-username"], halign: Gtk.Align.CENTER,
        }))
        identity.append(new Gtk.Label({
            label: "Welcome back", css_classes: ["greeter-welcome"], halign: Gtk.Align.CENTER,
        }))

        // Password pill replica: same classes/shape as PasswordPill.ts,
        // no auth behind it and not focusable — dragging it must never
        // fight text selection, and Settings must never hold a password.
        const entry = new Gtk.Label({
            label: "Password",
            css_classes: ["greeter-password", "mac-password-entry"],
            width_request: Math.round(layout.pill.width * scale),
        })
        entry.set_can_focus(false)
        entry.set_can_target(false)
        const arrow = new Gtk.Button({
            css_classes: ["greeter-login-btn", "mac-arrow-btn"],
            width_request: Math.max(14, Math.round(42 * scale)),
            height_request: Math.max(14, Math.round(42 * scale)),
            child: new Gtk.Label({ label: "→", css_classes: ["mac-arrow-glyph"] }),
        })
        arrow.set_can_focus(false)
        arrow.set_can_target(false)
        const pillOverlay = new Gtk.Overlay({ halign: Gtk.Align.CENTER, css_classes: ["mac-password-pill"] })
        pillOverlay.set_child(entry)
        arrow.halign = Gtk.Align.END
        arrow.valign = Gtk.Align.CENTER
        arrow.margin_end = 2
        pillOverlay.add_overlay(arrow)
        const lockIcon = ndIcon("nd-system-lock-screen")
        if (lockIcon) {
            const lock = new Gtk.Image({
                gicon: lockIcon, pixel_size: 9, css_classes: ["mac-pill-lock"],
                halign: Gtk.Align.START, valign: Gtk.Align.CENTER, margin_start: 6,
            })
            lock.set_can_target(false)
            pillOverlay.add_overlay(lock)
        }
        const pill = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
        pill.append(pillOverlay)

        const power = new Gtk.Box({ spacing: Math.round(30 * scale), css_classes: ["greeter-power-bar", "mac-power-bar"] })
        for (const [icon, label] of [
            ["nd-system-suspend", "Sleep"], ["nd-system-reboot", "Restart"], ["nd-system-shutdown", "Shut Down"],
        ] as const) {
            const inner = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 3 })
            const glyph = ndIcon(icon)
            if (glyph) inner.append(new Gtk.Image({
                gicon: glyph, pixel_size: Math.max(12, Math.round(22 * scale)), css_classes: ["mac-power-icon"],
            }))
            inner.append(new Gtk.Label({ label, css_classes: ["mac-power-label"] }))
            const btn = new Gtk.Button({ css_classes: ["greeter-power-btn", "mac-power-btn"], child: inner })
            btn.set_can_focus(false)
            btn.set_can_target(false)
            power.append(btn)
        }

        return { clock, avatar: avatar.widget, identity, pill, extras: null, power, pillEntry: entry }
    }

    // Keep gesture coordinates on the stationary preview. An element moves
    // during a drag, and the clock may sit behind two overlay layers.
    const drag = new Gtk.GestureDrag({ button: 1 })
    drag.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
    let moving: LockElementId | null = null
    let resizing: {
        id: LockElementId
        centre: { x: number; y: number }
        startX: number
        startY: number
        startDist: number
        startVal: number
        min: number
        max: number
    } | null = null
    let start = { x: 0, y: 0 }
    drag.connect("drag-begin", (_g, x, y) => {
        moving = null
        resizing = null
        if (!handle || !elements) return
        // Check corner resize handles on the currently selected element first.
        const b = selectedBox()
        const cSel = handle.centrePx(selected)
        if (b && cSel && selected !== "power") {
            const hit = cornerPoints(b).some(p => Math.abs(x - p.x) <= 12 && Math.abs(y - p.y) <= 12)
            if (hit) {
                const startDist = Math.max(12, Math.hypot(x - cSel.x, y - cSel.y))
                const spec = selected === "clock"
                    ? { val: layout.clock.size, min: 0.4, max: 2.2 }
                    : selected === "avatar"
                    ? { val: layout.avatar.size, min: 48, max: 220 }
                    : selected === "identity"
                    ? { val: layout.identity.size, min: 0.6, max: 2.0 }
                    : { val: layout.pill.width, min: 260, max: 520 }
                resizing = {
                    id: selected, centre: cSel, startX: x, startY: y, startDist,
                    startVal: spec.val, min: spec.min, max: spec.max,
                }
                drag.set_state(Gtk.EventSequenceState.CLAIMED)
                return
            }
        }
        for (const id of [selected, ...pieces.filter(p => p !== selected)]) {
            const widget = elements[id]
            const c = handle.centrePx(id)
            if (!c || !widget.visible || Math.abs(x - c.x) > widget.get_width() / 2 + 5 ||
                Math.abs(y - c.y) > widget.get_height() / 2 + 5) continue
            moving = id
            start = c
            select(id)
            drag.set_state(Gtk.EventSequenceState.CLAIMED)
            return
        }
        drag.set_state(Gtk.EventSequenceState.DENIED)
    })
    drag.connect("drag-update", (_g, dx, dy) => {
        if (resizing && handle) {
            const { id, centre, startX, startY, startDist, startVal, min, max } = resizing
            const curDist = Math.max(8, Math.hypot(startX + dx - centre.x, startY + dy - centre.y))
            const next = Math.max(min, Math.min(max, startVal * (curDist / startDist)))
            if (id === "clock") layout.clock.size = Math.round(next * 100) / 100
            else if (id === "avatar") layout.avatar.size = Math.round(next)
            else if (id === "identity") layout.identity.size = Math.round(next * 100) / 100
            else if (id === "pill") layout.pill.width = Math.round(next)
            handle.setLayout(layout)
            guides.queue_draw()
            return
        }
        const id = moving
        const W = preview.get_width(), H = preview.get_height()
        if (!id || W < 50 || H < 50 || !handle) return
        const others = pieces.filter(p => p !== id && elements?.[p].visible)
            .map(p => handle!.centrePx(p))
            .filter((c): c is { x: number; y: number } => !!c)
        const snapped = snapCentrePx(start.x + dx, start.y + dy, W, H, others, 5)
        guideX = snapped.guideX
        guideY = snapped.guideY
        guides.queue_draw()
        layout[id].x = snapped.x / W
        layout[id].y = snapped.y / H
        handle.setLayout(layout)
    })
    drag.connect("drag-end", (_g, dx, dy) => {
        if (resizing) {
            resizing = null
            save()
            scheduleRebuild()
            guides.queue_draw()
            return
        }
        if (!moving) return
        const id = moving
        moving = null
        guideX = guideY = null
        guides.queue_draw()
        const c = handle?.centrePx(id)
        if (!c || !(dx || dy) || !preview.get_width() || !preview.get_height()) return
        layout[id].x = c.x / preview.get_width()
        layout[id].y = c.y / preview.get_height()
        save()
    })
    preview.add_controller(drag)

    let rebuildTimer = 0
    const scheduleRebuild = () => {
        if (rebuildTimer) return
        rebuildTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            rebuildTimer = 0
            rebuildPreview()
            return GLib.SOURCE_REMOVE
        })
    }

    const rebuildPreview = () => {
        const wall = currentWallpaper()
        if (wall) previewBg.set_file(Gio.File.new_for_path(wall))
        for (const layer of previewLayers) {
            preview.remove_overlay(layer)
            // Destroy, not just unparent: an orphaned DepthClock keeps
            // its 1s timer (and the layout's tick callback) alive.
            if (layer !== guides) disposeWidget(layer)
        }
        previewLayers = []
        const W = Math.max(320, preview.get_width() || 640)
        const scale = W / screenWidth()
        elements = replicaElements(scale)
        handle = applyLockLayout(elements, layout, {
            scale: () => Math.max(320, preview.get_width() || 640) / screenWidth(),
            authSurface: false, separateClockLayer: true,
            clockWidthFrac: depth.enabled ? 0.94 : undefined,
        })
        preview.add_overlay(handle.clockFixed)
        previewLayers.push(handle.clockFixed)
        if (depth.enabled && depth.verdict === "depth" && depth.cutout &&
            GLib.file_test(depth.cutout, GLib.FileTest.EXISTS) &&
            (!wall || depth.wallpaper === wall)) {
            const fg = new Gtk.Picture({ hexpand: true, vexpand: true, content_fit: Gtk.ContentFit.COVER })
            fg.set_filename(depth.cutout)
            fg.set_can_target(false)
            preview.add_overlay(fg)
            previewLayers.push(fg)
        }
        preview.add_overlay(handle.fixed)
        previewLayers.push(handle.fixed)
        preview.add_overlay(guides)
        previewLayers.push(guides)
        select(selected)
        handle.relayout()
    }

    // ── Controls ─────────────────────────────────────────────────────────
    const inspector = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 10 })
    root.append(inspector)

    const rowOf = (label: string, control: Gtk.Widget, value?: Gtk.Widget) => {
        const row = new Gtk.Box({ spacing: 12 })
        row.append(new Gtk.Label({
            label, css_classes: ["veltrix-row-subtitle"], halign: Gtk.Align.START, hexpand: true,
        }))
        row.append(control)
        if (value) row.append(value)
        return row
    }
    const sliderRow = (
        label: string, min: number, max: number, value: number, fmt: (v: number) => string,
        onChange: (v: number) => void, structural = false,
    ) => {
        const valueLabel = new Gtk.Label({
            label: fmt(value), css_classes: ["slider-value-label"], width_chars: 6, xalign: 1,
        })
        const slider = makeHSlider({
            min, max, value, width_request: 180, debounce: 100,
            onChange: (v: number) => {
                onChange(v)
                save()
                if (structural) rebuildPreview()
                else handle?.setLayout(layout)
            },
            onValueChanged: (v: number) => { valueLabel.label = fmt(v) },
        })
        return rowOf(label, slider, valueLabel)
    }
    const colourRow = (label: string, hex: string, onChange: (hex: string) => void) => {
        const btn = new Gtk.ColorDialogButton({
            dialog: new Gtk.ColorDialog({ with_alpha: false }),
            rgba: hexToRgba(hex),
            css_classes: ["lock-colour-btn"],
        })
        const hexLabel = new Gtk.Label({
            label: hex, css_classes: ["slider-value-label"], width_chars: 8, xalign: 1,
        })
        btn.connect("notify::rgba", () => {
            const next = rgbaToHex(btn.rgba)
            hexLabel.label = next
            onChange(next)
            save()
            handle?.setLayout(layout)
        })
        return rowOf(label, btn, hexLabel)
    }
    const toggleRow = (label: string, active: boolean, onChange: (v: boolean) => void) => {
        const toggle = new Gtk.Switch({ active, valign: Gtk.Align.CENTER })
        toggle.connect("notify::active", () => {
            onChange(toggle.active)
            save()
            handle?.setLayout(layout)
        })
        return rowOf(label, toggle)
    }
    const segmented = <T extends string>(
        options: Array<{ value: T; label: string }>, current: T, onPick: (v: T) => void,
    ) => {
        const box = new Gtk.Box({
            spacing: 0, homogeneous: true, css_classes: ["settings-preset-group", "linked"],
        })
        const btns: Array<{ btn: Gtk.Button; value: T }> = []
        const paint = (cur: T) => btns.forEach(({ btn, value }) => {
            if (value === cur) btn.add_css_class("veltrix-btn--primary")
            else btn.remove_css_class("veltrix-btn--primary")
        })
        for (const opt of options) {
            const btn = new Gtk.Button({ label: opt.label, css_classes: ["settings-preset-btn"] })
            btn.connect("clicked", () => { onPick(opt.value); paint(opt.value) })
            btns.push({ btn, value: opt.value })
            box.append(btn)
        }
        paint(current)
        return box
    }

    const labels = { macos: "Classic", depth: "Depth", minimal: "Minimal" }
    for (const id of Object.keys(LAYOUT_PRESETS) as LayoutPresetId[]) {
        const btn = VeltrixButton({ label: labels[id], variant: "secondary", pill: true })
        btn.connect("clicked", () => {
            layout = presetLayout(id)
            depth = { ...readLockDepthConfig("user"), enabled: LAYOUT_PRESETS[id].depth }
            save()
            rebuildPreview()
            buildControls()
            if (depth.enabled) void ensureDepthCutout(currentWallpaper()).then(() => {
                if (!preview.get_realized()) return
                depth = readLockDepthConfig("user")
                rebuildPreview()
            })
        })
        toolbar.append(btn)
    }
    toolbar.append(new Gtk.Box({ hexpand: true }))
    const center = VeltrixButton({ label: "Center", variant: "secondary", pill: true })
    center.tooltip_text = "Center the selected piece horizontally"
    center.connect("clicked", () => {
        layout[selected].x = 0.5
        handle?.setLayout(layout)
        save()
    })
    toolbar.append(center)
    undo.connect("clicked", () => {
        const last = previous.pop()
        if (!last) return
        const state = JSON.parse(last)
        layout = state.layout
        depth.enabled = state.enabled
        save(false)
        rebuildPreview()
        buildControls()
    })
    toolbar.append(undo)

    const buildControls = () => {
        clearChildren(inspector)
        groups.clear()
        const group = (id: LockElementId) => {
            const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8 })
            groups.set(id, box)
            inspector.append(box)
            return box
        }
        let controls = group("clock")
        controls.append(segmented(
            (Object.keys(DEPTH_STYLES) as DepthClockStyle[])
                .map(v => ({ value: v, label: DEPTH_STYLES[v].label })),
            layout.clock.style,
            v => { layout.clock.style = v; save(); rebuildPreview() },
        ))
        controls.append(sliderRow("Clock size", 40, 220, Math.round(layout.clock.size * 100),
            v => `${Math.round(v)}%`, v => { layout.clock.size = v / 100 }, true))
        controls.append(colourRow("Clock colour", layout.clock.color,
            hex => { layout.clock.color = hex; scheduleRebuild() }))

        controls = group("avatar")
        controls.append(sliderRow("Picture size", 48, 220, layout.avatar.size,
            v => `${Math.round(v)}px`, v => { layout.avatar.size = Math.round(v) }))
        controls.append(segmented(
            [{ value: "circle" as const, label: "Circle" }, { value: "squircle" as const, label: "Squircle" }],
            layout.avatar.shape,
            v => { layout.avatar.shape = v; save(); handle?.setLayout(layout) },
        ))
        controls.append(sliderRow("Ring width", 0, 8, layout.avatar.ringWidth,
            v => v === 0 ? "Off" : `${Math.round(v)}px`,
            v => { layout.avatar.ringWidth = Math.round(v) }))
        controls.append(colourRow("Ring colour", layout.avatar.ringColor,
            hex => { layout.avatar.ringColor = hex }))

        controls = group("identity")
        controls.append(toggleRow("Show name and welcome", !layout.identity.hidden,
            v => { layout.identity.hidden = !v }))
        controls.append(sliderRow("Name size", 60, 180, Math.round(layout.identity.size * 100),
            v => `${Math.round(v)}%`, v => { layout.identity.size = v / 100 }))
        controls.append(colourRow("Name colour", layout.identity.color,
            hex => { layout.identity.color = hex }))

        controls = group("pill")
        controls.append(sliderRow("Pill width", 260, 720, layout.pill.width,
            v => `${Math.round(v)}px`, v => { layout.pill.width = Math.round(v) }))
        controls.append(colourRow("Arrow button colour", layout.pill.arrowColor,
            hex => { layout.pill.arrowColor = hex }))
        controls.append(colourRow("Pill tint", layout.pill.tintColor,
            hex => { layout.pill.tintColor = hex }))
        controls.append(sliderRow("Tint strength", 0, 85, Math.round(layout.pill.tintOpacity * 100),
            v => `${Math.round(v)}%`, v => { layout.pill.tintOpacity = v / 100 }))

        controls.append(toggleRow("Focus ring", layout.focusRing.enabled,
            v => { layout.focusRing.enabled = v }))
        controls.append(colourRow("Focus ring colour", layout.focusRing.color,
            hex => { layout.focusRing.color = hex }))
        controls = group("power")
        controls.append(colourRow("Power buttons colour", layout.power.color,
            hex => { layout.power.color = hex }))
        select(selected)
    }

    bindWhileRealized(page, () => {
        layout = readLockLayout("user")
        depth = readLockDepthConfig("user")
        if (snapshot() !== saved) {
            saved = snapshot()
            previous.length = 0
            undo.sensitive = false
        }
        rebuildPreview()
        buildControls()
        const id = Wallpaper.connect("changed", () => rebuildPreview())
        return () => {
            safeDisconnect(Wallpaper, id)
            if (rebuildTimer) GLib.source_remove(rebuildTimer)
            rebuildTimer = 0
        }
    })

    const row = new Gtk.ListBoxRow({
        css_classes: ["veltrix-row", "depth-panel-row", "lock-editor-row"],
        activatable: false,
        selectable: false,
    })
    row.set_child(root)
    return row
}
