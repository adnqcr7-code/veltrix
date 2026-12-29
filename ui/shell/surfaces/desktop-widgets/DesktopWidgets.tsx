import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import Gtk4LayerShell from "gi://Gtk4LayerShell"
import Cairo from "gi://cairo"
import app from "../../../lib/veltrix-kit/platform/host"
import registry, { widgetAvailable } from "../../widgets/index"
import { WidgetSize, makeWidgetCard } from "../../common/widget-kit"
import store from "../../core/DesktopWidgetStore"
import {
    DESKTOP_SIZE_PX, DESKTOP_MARGIN, WidgetTier, clampDesktopPos, widgetRequest,
} from "../../core/desktop-widgets-logic"
import { t } from "../../core/i18n"
import { uiIcon } from "../../core/Icons"
import { clearChildren, subscriptionBag } from "../../common/dispose"
import { createWidgetGallery } from "../control-center/WidgetGallery"
import ccLayout from "../control-center/CCLayoutManager"
import widgetConfig from "../../core/WidgetConfig"

// Desktop widgets (macOS-style): navy-glass cards on the desktop itself, in
// their own BACKGROUND layer-shell surface per monitor — under app windows,
// above the wallpaper. This is deliberately NOT a panel in the bar window
// (commandment 5 governs panels; these are desktop furniture, like the dock).
// The menu opens editing above apps. Only cards and the gallery take clicks.
// In edit mode the × badge
// removes, drag moves, the size badge cycles S→M→L, and the gallery panel
// adds. Every change persists through DesktopWidgetStore immediately.

const SIZE_FOR_TIER: Record<WidgetTier, WidgetSize> = {
    S: WidgetSize.SINGLE,
    M: WidgetSize.WIDE,
    L: WidgetSize.SQUARE,
}
const NEXT_TIER: Record<WidgetTier, WidgetTier> = { S: "M", M: "L", L: "S" }

export function addAssistantWidget(args: string[]): string {
    const request = widgetRequest(args)
    if (!request) return "Usage: addDesktopWidget clock|calendar|weather|battery|cpu_memory|notes|text S|M|L <plain message only for text, up to 160 characters>"
    const { widgetId, size, message } = request
    const def = registry.get(widgetId)
    if (!def?.locations?.includes("desktop") || !widgetAvailable(def)) return "Widget unavailable on this device"
    if (store.desktop.some(d => d.widgetId === widgetId && d.message === message))
        return "Widget already on desktop"
    if (store.desktop.length >= 24) return "Remove a desktop widget before adding more"
    const monitor = Gdk.Display.get_default()?.get_monitors()?.get_item(0) as Gdk.Monitor | null
    if (!monitor) return "No display available"
    const { width, height } = monitor.get_geometry()
    if (!store.add(widgetId, size, { w: width, h: height }, message)) return "Failed to save desktop widget"
    return `Added ${def.name} (${size}) to the desktop. Use Edit Widgets to move or remove it.`
}

export default function DesktopWidgets(monitor: Gdk.Monitor): Gtk.Window {
    const geo = () => monitor.get_geometry()
    const screen = () => ({ w: geo().width, h: geo().height })
    let editMode = false
    let panelBounds: { x: number; y: number; w: number; h: number } | null = null

    function surfaceFor(editing: boolean) {
        const win = new Gtk.Window({
            name: editing ? "veltrix-widget-editor" : "veltrix-desktop-widgets",
            application: app,
            css_classes: ["veltrix-desktop-widgets"],
            visible: false,
        })
        win.set_decorated(false)
        try {
            Gtk4LayerShell.init_for_window(win)
            Gtk4LayerShell.set_namespace(win, editing ? "veltrix-widget-editor" : "veltrix-desktop-widgets")
            Gtk4LayerShell.set_monitor(win, monitor)
            Gtk4LayerShell.set_layer(win, editing ? Gtk4LayerShell.Layer.OVERLAY : Gtk4LayerShell.Layer.BACKGROUND)
            Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.TOP, true)
            Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.BOTTOM, true)
            Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.LEFT, true)
            Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.RIGHT, true)
            Gtk4LayerShell.set_exclusive_zone(win, -1)
            Gtk4LayerShell.set_keyboard_mode(win, Gtk4LayerShell.KeyboardMode.ON_DEMAND)
        } catch (e) {
            console.error("[DesktopWidgets] layer-shell failed:", e)
        }

        return win
    }
    const win = surfaceFor(false)
    let editor: Gtk.Window | null = null
    const desktop = new Gtk.Fixed({ hexpand: true, vexpand: true })
    let fixed = desktop
    fixed.set_overflow(Gtk.Overflow.VISIBLE)
    win.set_child(fixed)

    const subs = subscriptionBag(win)

    const stampInputRegion = () => {
        const host = editor ?? win
        const surface = host.get_native()?.get_surface()
        if (!surface?.set_input_region) return
        const region = new Cairo.Region()
        const add = (x: number, y: number, w: number, h: number) => {
            const rect = new Cairo.RectangleInt()
            rect.x = Math.round(x); rect.y = Math.round(y)
            rect.width = Math.round(w); rect.height = Math.round(h)
            region.unionRectangle(rect)
        }
        for (const inst of store.desktop) {
            const { w, h } = DESKTOP_SIZE_PX[inst.size]
            const pos = clampDesktopPos(inst, screen())
            add(pos.x - 10, pos.y - 10, w + 20, h + 20) // × badge overhang
        }
        if (panelBounds) add(panelBounds.x, panelBounds.y, panelBounds.w, panelBounds.h)
        surface.set_input_region(region)
        host.queue_draw()
    }

    const rebuild = () => {
        clearChildren(fixed)
        const { w: sw } = screen()
        panelBounds = null

        for (const inst of store.desktop) {
            const def = registry.get(inst.widgetId)
            if (!def) continue // sanitised on load; never paint a blank card
            const { w, h } = DESKTOP_SIZE_PX[inst.size]
            const pos = clampDesktopPos(inst, screen())

            const card = new Gtk.Box({
                css_classes: editMode ? ["vw-desktop-card", "vw-editing"] : ["vw-desktop-card"],
                width_request: w, height_request: h,
            })
            let content: Gtk.Widget
            try {
                if (inst.widgetId === "custom_text" && inst.message) {
                    const text = makeWidgetCard({
                        icon: uiIcon("nd-dialog-information"), title: def.name, size: SIZE_FOR_TIER[inst.size],
                    })
                    text.hero.add_css_class("vw-notes-text")
                    text.hero.label = inst.message
                    text.hero.wrap_mode = 2 // WORD_CHAR
                    text.hero.ellipsize = 3 // END
                    text.hero.lines = inst.size === "L" ? 10 : 4
                    text.root.tooltip_text = inst.message
                    content = text.root
                } else content = def.buildContent(SIZE_FOR_TIER[inst.size], {
                    width: w - 24, height: h - 20, pitch: 186,
                })
            } catch (e) {
                console.error(`[DesktopWidgets] ${inst.widgetId} failed to build:`, e)
                content = new Gtk.Label({
                    label: def.name, css_classes: ["vw-hero", "vw-hero-md"],
                    halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER,
                    hexpand: true, vexpand: true,
                })
            }
            content.hexpand = true
            content.vexpand = true
            card.append(content)

            const overlay = new Gtk.Overlay()
            overlay.set_child(card)
            overlay.set_size_request(w, h)

            if (editMode) {
                content.set_can_target(false)
                const remove = new Gtk.Button({
                    child: new Gtk.Image({ gicon: uiIcon("nd-window-close"), pixel_size: 12, css_classes: ["nd-icon"] }),
                    css_classes: ["vw-remove-badge"],
                    halign: Gtk.Align.START, valign: Gtk.Align.START,
                })
                remove.set_margin_top(6); remove.set_margin_start(6)
                remove.connect("clicked", () => store.remove(inst.uid))
                overlay.add_overlay(remove)

                const sizeBtn = new Gtk.Button({
                    label: inst.size,
                    css_classes: ["vw-size-badge"],
                    halign: Gtk.Align.END, valign: Gtk.Align.START,
                })
                sizeBtn.set_margin_top(6); sizeBtn.set_margin_end(6)
                sizeBtn.connect("clicked", () => store.resize(inst.uid, NEXT_TIER[inst.size], screen()))
                overlay.add_overlay(sizeBtn)

                const drag = new Gtk.GestureDrag()
                let startX = pos.x, startY = pos.y
                drag.connect("drag-begin", () => { startX = pos.x; startY = pos.y })
                drag.connect("drag-update", (_g: any, dx: number, dy: number) => {
                    const p = clampDesktopPos({ size: inst.size, x: startX + dx, y: startY + dy }, screen())
                    fixed.move(overlay, p.x, p.y)
                })
                drag.connect("drag-end", (_g: any, dx: number, dy: number) => {
                    store.move(inst.uid, startX + dx, startY + dy, screen())
                })
                overlay.add_controller(drag)
            }
            fixed.put(overlay, pos.x, pos.y)
        }

        // Gallery panel (edit mode only), right side, overscan-safe.
        if (editMode) {
            const gallery = createWidgetGallery({
                desktopEditor: true,
                onClose: () => setEditing(false),
                isInCC: id => ccLayout.activeIds().includes(id),
                addToCC: (id, tier) => {
                    const def = registry.get(id)
                    const sizes = def?.supportedSizes ?? [WidgetSize.SINGLE]
                    const rank = (s: WidgetSize) => s === WidgetSize.SINGLE ? 0
                        : s === WidgetSize.WIDE || s === WidgetSize.TALL ? 1 : 2
                    const want = tier === "S" ? 0 : tier === "M" ? 1 : 2
                    const size = [...sizes].sort((a, b) =>
                        Math.abs(rank(a) - want) - Math.abs(rank(b) - want))[0]
                    if (!ccLayout.addWithSize(id, size)) return false
                    widgetConfig.setCC(id, true)
                    return true
                },
                screen,
            })
            const panel = new Gtk.Box({ css_classes: ["vw-gallery-panel"] })
            panel.append(gallery.widget)
            fixed.put(panel, 0, DESKTOP_MARGIN.top)
            const [, w] = panel.measure(Gtk.Orientation.HORIZONTAL, -1)
            const [, h] = panel.measure(Gtk.Orientation.VERTICAL, w)
            const x = Math.max(0, sw - DESKTOP_MARGIN.right - w)
            panelBounds = { x, y: DESKTOP_MARGIN.top, w, h }
            fixed.move(panel, x, DESKTOP_MARGIN.top)
        }
        stampInputRegion()
    }

    function setEditing(active: boolean) {
        if (active === editMode) return
        editMode = active
        // A fresh layer surface avoids a stale background stacking order.
        if (active) {
            editor = surfaceFor(true)
            clearChildren(desktop)
            fixed = new Gtk.Fixed({ hexpand: true, vexpand: true })
            fixed.set_overflow(Gtk.Overflow.VISIBLE)
            win.get_surface()?.set_input_region(new Cairo.Region())
            editor.set_child(fixed)
            editor.connect("map", stampInputRegion)
            const keys = new Gtk.EventControllerKey()
            keys.connect("key-pressed", (_ctrl, key) => {
                if (key !== Gdk.KEY_Escape) return false
                setEditing(false)
                return true
            })
            editor.add_controller(keys)
            editor.connect("close-request", () => { setEditing(false); return true })
            rebuild()
            editor.present()
        } else {
            clearChildren(fixed)
            editor?.destroy()
            editor = null
            fixed = desktop
            rebuild()
        }
    }
    subs.add(() => { editor?.destroy(); editor = null })
    Object.assign(win, { editWidgets: () => setEditing(!editMode) })

    subs.add(store.watch(rebuild))
    subs.connect(monitor, "notify::geometry", rebuild)
    win.connect("map", stampInputRegion)
    rebuild()
    win.present()
    return win
}
