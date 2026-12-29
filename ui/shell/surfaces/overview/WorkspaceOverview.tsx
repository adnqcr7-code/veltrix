import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import Gio from "gi://Gio"
import GObject from "gi://GObject"
// @ts-ignore
import Pango from "gi://Pango"
import status, { ISLAND_OVERVIEW } from "../../core/Status"
import SquircleContainer from "../../common/SquircleContainer"
import { RADIUS } from "../../../lib/veltrix-kit/platform/tokens"
import { t, currentLocale } from "../../core/i18n"
import { createSchematicMap } from "../../common/WorkspaceSchematic"
import compositor, { type ClientGeometry } from "../../core/CompositorState"
import appService from "../../core/AppService"
import { uiIcon } from "../../core/Icons"
import { makeWorkspaceDot, WS_COUNT } from "../../common/WorkspaceDot"
import { makeWorkspaceModeBadge } from "../../common/WorkspaceModeControl"
import { warmUp as warmUpCapture, captureWindow } from "../../core/WindowCapture"
import { makeWindowThumbnail } from "../../common/WindowThumbnail"
import { clearChildren, subscriptionBag } from "../../common/dispose"
import { isMinimizedClient, missionControlClients } from "../../core/minimize-state"

/**
 * Mission Control (macOS copy, 2026-12-28).
 *
 * The old overview was five workspace cards in a floating panel. This is the
 * macOS arrangement instead: a near-full-screen blurred desktop (the glass
 * squircle is the compositor blur; `.mc-scrim` darkens it the way Mission
 * Control dims the wallpaper), a Spaces strip across the top with a
 * thumbnail per desktop plus an add-space tile, and below it the selected
 * desktop's windows as large thumbnails grouped and labelled by app.
 *
 * Host contract is unchanged — this is still the island's overview mode,
 * morphing out of the capsule (MorphRevealer, ~300ms cubic ease-in-out,
 * which IS the zoom-out: the panel grows from the bar to full screen and
 * shrinks back on close). `onOpen` / `handleKey` / `onMonitorResized` /
 * `morphContent` / `morphGlass` / `morphDots` keep their shapes.
 *
 * Interactions:
 *  - Click a Space thumbnail: SWITCH to that desktop and close (macOS).
 *    Preview-only was the owner's "can't open Desktop 2" bug (2026-12-28):
 *    the click changed an internal selection and nothing on screen moved.
 *    ←/→ + 1..5 still preview a desktop's windows; Enter switches.
 *  - Hover a Space (2..5) with windows: an × closes that desktop — its
 *    windows move to Desktop 1 (fixed five desktops, so closing empties
 *    the slot rather than renumbering the rest).
 *  - Click a window: close, then focus it (switching desktop if needed).
 *  - Hover a window: a close button appears top-left (macOS Option-hover,
 *    made plain hover here so it is discoverable).
 *  - Drag a window onto a Space thumbnail (or the + tile): move it there
 *    via `compositor.sendToWorkspace`. The + tile is the first empty
 *    desktop — Veltrix has a fixed WS_COUNT desktops, so there is no
 *    truly-new Space to create; the tile selects/moves to the first empty
 *    one and dims when every desktop is occupied.
 *  - ←/→ move the Space selection, Enter switches to it and closes,
 *    1..5 jump, Esc closes.
 */

const MC_EDGE = 8          // hairline of desktop left around the glass
const MC_PAD = 44          // inset from glass edge to content (overscan-safe, design3)
const MC_STRIP_GAP = 22
const MC_TILE_GAP = 36

const WINDOWS_PLURAL = {
    zero: "overview.windows.zero",
    one: "overview.windows.one",
    two: "overview.windows.two",
    few: "overview.windows.few",
    many: "overview.windows.many",
    other: "overview.windows.other",
} as const
const windowsPluralRules = new Intl.PluralRules(currentLocale())
const windowsLabel = (n: number): string => {
    if (n === 0) return t("overview.empty")
    return `${n} ${t(WINDOWS_PLURAL[windowsPluralRules.select(n)])}`
}

// Glass recipe for the island container — exported so the bar's MorphRevealer
// paints its interpolated Cairo clone with the exact same params.
export const WO_GLASS = { radius: RADIUS.xl, n: 3.2, border: { r: 1, g: 1, b: 1, a: 0.1 } }

interface McGeometry { panelW: number; panelH: number; stripW: number; contentW: number }
function geometryFor(gdkmonitor: Gdk.Monitor): McGeometry {
    const g = gdkmonitor.get_geometry()
    const panelW = Math.max(720, g.width - 2 * MC_EDGE)
    // The island revealer is top-anchored at the capsule; leave room for that
    // offset so the panel never runs off the bottom of the monitor.
    const panelH = Math.max(520, g.height - 28)
    const contentW = panelW - 2 * MC_PAD
    // WS_COUNT spaces + the add tile, capped so the strip reads as a strip
    // (macOS thumbnails are ~1/8 of the screen), not a second window grid.
    const stripW = Math.max(110, Math.min(196,
        Math.floor((contentW - WS_COUNT * MC_STRIP_GAP) / (WS_COUNT + 1))))
    return { panelW, panelH, stripW, contentW }
}

export default function WorkspaceOverview(gdkmonitor: Gdk.Monitor) {
    let geo = geometryFor(gdkmonitor)
    let selectedSpace = compositor.focusedWorkspace?.id || 1
    // Address of the window tile being dragged (the DropTarget idiom used by
    // the bar edit mode / IslandGrid: the drop reads this, not the value).
    let draggingAddress = ""
    // Captures are one-shot per open, keyed by address+size in WindowCapture;
    // this set stops a rebuild storm re-asking for the same tile.
    let captureGeneration = 0

    const overview = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 26,
        css_classes: ["workspace-overview", "mc-root"],
        halign: Gtk.Align.CENTER,
        valign: Gtk.Align.CENTER,
        width_request: geo.panelW - 2 * MC_PAD,
        height_request: geo.panelH - 2 * MC_PAD,
        margin_top: MC_PAD,
        margin_bottom: MC_PAD,
        margin_start: MC_PAD,
        margin_end: MC_PAD,
    })

    const windowContent = new Gtk.Box({
        css_classes: ["cockpit-window-content"],
        halign: Gtk.Align.CENTER,
        valign: Gtk.Align.CENTER,
        hexpand: true,
        vexpand: true,
    })

    const overviewSquircle = SquircleContainer({
        child: overview,
        n: WO_GLASS.n,
        radius: WO_GLASS.radius,
        useShellOpacity: true,
        gloss: true,
        borderColor: WO_GLASS.border,
    })
    windowContent.append(overviewSquircle)

    const isOpen = () => status.island_mode === ISLAND_OVERVIEW
    const close = () => { status.island_mode = "" }
    const switchToWorkspace = (id: number) => {
        close()
        compositor.focusWorkspaceFromShell(id)
    }
    const focusWindow = (address: string) => {
        close()
        // Let the island hand the keyboard grab back before focusing, the
        // same order switchToWorkspace relies on.
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            compositor.focusWindow(address)
            return GLib.SOURCE_REMOVE
        })
    }
    const firstEmptySpace = (): number => {
        const occupied = new Set<number>()
        for (const c of compositor.clients) {
            const id = c?.workspace?.id
            if (typeof id === "number") occupied.add(id)
        }
        for (let i = 1; i <= WS_COUNT; i++) if (!occupied.has(i)) return i
        return 0
    }
    const closeDesktop = (id: number) => {
        if (id <= 1) return
        for (const c of compositor.clients ?? [])
            if (c?.workspace?.id === id) compositor.sendToWorkspace(c.address, 1)
        if ((compositor.focusedWorkspace?.id || 1) === id) { switchToWorkspace(1); return }
        if (selectedSpace === id) selectedSpace = 1
        syncAll()
    }

    // ── Spaces strip ────────────────────────────────────────────────────
    const strip = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: MC_STRIP_GAP,
        halign: Gtk.Align.CENTER,
        valign: Gtk.Align.START,
        css_classes: ["mc-strip"],
    })

    interface SpaceSlot {
        frame: Gtk.Box
        label: Gtk.Label
        schematic: (geom?: ClientGeometry) => void
        refreshThumbs: () => void
        setWidth: (px: number) => void
    }
    const slots = new Map<number, SpaceSlot>()
    const closeBtns = new Map<number, Gtk.Button>()
    const cardDots: Gtk.Widget[] = []

    const addDropTarget = (widget: Gtk.Widget, targetSpace: () => number, frame: Gtk.Box) => {
        const drop = Gtk.DropTarget.new(GObject.TYPE_STRING, Gdk.DragAction.MOVE)
        drop.connect("enter", () => { frame.add_css_class("drop-hover"); return Gdk.DragAction.MOVE })
        drop.connect("leave", () => frame.remove_css_class("drop-hover"))
        drop.connect("drop", () => {
            frame.remove_css_class("drop-hover")
            const address = draggingAddress
            const dest = targetSpace()
            if (!address || !dest) return false
            compositor.sendToWorkspace(address, dest)
            selectedSpace = dest
            return true
        })
        widget.add_controller(drop)
    }

    for (let i = 1; i <= WS_COUNT; i++) {
        const schematic = createSchematicMap(i, geo.stripW, { thumbnails: false })
        const dot = makeWorkspaceDot(i)
        cardDots.push(dot)
        const label = new Gtk.Label({
            label: `${t("overview.workspace")} ${i}`,
            css_classes: ["mc-space-label"],
        })
        const labelRow = new Gtk.Box({ spacing: 6, halign: Gtk.Align.CENTER })
        labelRow.append(dot)
        labelRow.append(label)
        labelRow.append(makeWorkspaceModeBadge(i))

        const frame = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
            css_classes: ["mc-space"],
            width_request: geo.stripW + 12,
        })
        const thumbWrap = new Gtk.Box({ css_classes: ["mc-space-thumb"], halign: Gtk.Align.CENTER })
        thumbWrap.append(schematic.wrapper)
        frame.append(thumbWrap)
        frame.append(labelRow)

        const btn = new Gtk.Button({ child: frame, css_classes: ["mc-space-btn"] })
        btn.set_focus_on_click(false)
        btn.connect("clicked", () => switchToWorkspace(i))
        addDropTarget(btn, () => i, frame)
        // Close-desktop × (hover, top-left of the thumbnail, macOS): sibling
        // of the button in an overlay so its click never switches. Desktop 1
        // cannot close; an empty desktop has nothing to close (syncAll hides
        // it then). Windows move to Desktop 1, never close with it.
        const closeSpaceBtn = new Gtk.Button({
            css_classes: ["mc-space-close"],
            halign: Gtk.Align.START, valign: Gtk.Align.START,
            margin_top: 2, margin_start: 2,
            visible: i > 1,
        })
        closeSpaceBtn.set_focus_on_click(false)
        closeSpaceBtn.set_child(new Gtk.Image({
            gicon: uiIcon("nd-window-close"), pixel_size: 11,
            css_classes: ["nd-icon"], halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER,
        }))
        closeSpaceBtn.update_property([Gtk.AccessibleProperty.LABEL], [`Close Desktop ${i}`])
        closeSpaceBtn.connect("clicked", () => closeDesktop(i))
        const wrap = new Gtk.Overlay({ css_classes: ["mc-space-wrap"], valign: Gtk.Align.START })
        wrap.set_child(btn)
        if (i > 1) wrap.add_overlay(closeSpaceBtn)
        strip.append(wrap)
        closeBtns.set(i, closeSpaceBtn)
        slots.set(i, { frame, label, schematic: schematic.sync, refreshThumbs: schematic.refresh, setWidth: schematic.setWidth })
    }

    // Add-space tile: first empty desktop (see header — fixed desktop count).
    const addFrame = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 8,
        css_classes: ["mc-space", "mc-space-add"],
        width_request: geo.stripW + 12,
    })
    const addThumb = new Gtk.Box({
        css_classes: ["mc-space-thumb", "mc-space-add-thumb"],
        halign: Gtk.Align.CENTER,
        width_request: geo.stripW,
        height_request: Math.round(geo.stripW * 9 / 16),
    })
    const plus = new Gtk.Image({
        gicon: uiIcon("nd-value-increase"),
        pixel_size: 30,
        css_classes: ["mc-space-plus", "nd-icon"],
        halign: Gtk.Align.CENTER,
        valign: Gtk.Align.CENTER,
        hexpand: true,
        vexpand: true,
    })
    addThumb.append(plus)
    const addLabel = new Gtk.Label({ label: "+", css_classes: ["mc-space-label", "mc-space-add-label"], halign: Gtk.Align.CENTER })
    addFrame.append(addThumb)
    addFrame.append(addLabel)
    const addBtn = new Gtk.Button({ child: addFrame, css_classes: ["mc-space-btn"], valign: Gtk.Align.START })
    addBtn.set_focus_on_click(false)
    addBtn.connect("clicked", () => {
        // Create = open the first empty desktop and go there (macOS + tile).
        const dest = firstEmptySpace()
        if (dest) switchToWorkspace(dest)
    })
    addDropTarget(addBtn, () => firstEmptySpace(), addFrame)
    strip.append(addBtn)
    overview.append(strip)

    // ── Window area ─────────────────────────────────────────────────────
    const groupsBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 30,
        css_classes: ["mc-groups"],
        halign: Gtk.Align.CENTER,
        valign: Gtk.Align.START,
    })
    const scroll = new Gtk.ScrolledWindow({
        css_classes: ["mc-scroll"],
        hexpand: true,
        vexpand: true,
        hscrollbar_policy: Gtk.PolicyType.NEVER,
        vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
    })
    scroll.set_child(groupsBox)
    overview.append(scroll)

    const appIconImage = (cls: string, initialClass: string, size: number): Gtk.Image => {
        const iconId = appService.resolveWindowApp(cls || "") || cls || "application-x-executable"
        const resolved = appService.getIconName(iconId)
            || appService.getIconName(initialClass || "")
            || "application-x-executable"
        const img = new Gtk.Image({ pixel_size: size, halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER })
        if (resolved.startsWith("/")) img.gicon = Gio.FileIcon.new(Gio.File.new_for_path(resolved))
        else img.icon_name = resolved
        return img
    }

    const tileWidthFor = (count: number): number => {
        const byCount = count <= 1 ? 640 : count <= 2 ? 540 : count <= 4 ? 460
            : count <= 6 ? 390 : count <= 9 ? 330 : 280
        return Math.max(240, Math.min(byCount, geo.contentW - 80))
    }

    const buildWindowTile = (client: any, tileW: number, generation: number): Gtk.Widget => {
        const address: string = client.address
        const appName = appService.appNameForWindow(client)
        const title: string = client.title || appName
        const aspect = client.width > 0 && client.height > 0
            ? Math.max(0.42, Math.min(0.85, client.height / client.width))
            : 0.62
        const thumbH = Math.round(tileW * aspect)

        const thumb = makeWindowThumbnail()
        thumb.setRadius(12)
        thumb.set_size_request(tileW, thumbH)
        const placeholder = appIconImage(client.class, client.initialClass, 72)
        placeholder.hexpand = true
        placeholder.vexpand = true
        const frame = new Gtk.Overlay({ css_classes: ["mc-win-frame"] })
        frame.set_size_request(tileW, thumbH)
        const frameBg = new Gtk.Box({ css_classes: ["mc-win-frame-bg"] })
        frameBg.set_size_request(tileW, thumbH)
        frame.set_child(frameBg)
        frame.add_overlay(thumb)
        frame.add_overlay(placeholder)

        const sf = windowContent.get_scale_factor() || 1
        captureWindow(address, Math.round(tileW * sf), Math.round(thumbH * sf))
            .then(texture => {
                if (!texture || generation !== captureGeneration) return
                thumb.setTexture(texture)
                placeholder.pixel_size = 30
                placeholder.halign = Gtk.Align.END
                placeholder.valign = Gtk.Align.END
                placeholder.hexpand = false
                placeholder.vexpand = false
                placeholder.margin_end = 12
                placeholder.margin_bottom = 12
                placeholder.add_css_class("mc-win-badge")
            })
            .catch(() => { /* placeholder stays — a missing thumb is not an error */ })

        const captionIcon = appIconImage(client.class, client.initialClass, 20)
        const caption = new Gtk.Label({
            label: title === appName ? appName : `${appName} — ${title}`,
            css_classes: ["mc-win-caption"],
            halign: Gtk.Align.CENTER,
            justify: Gtk.Justification.CENTER,
            max_width_chars: 42,
            ellipsize: (Pango as any).EllipsizeMode.END,
            lines: 1,
        })
        const captionRow = new Gtk.Box({ spacing: 7, halign: Gtk.Align.CENTER })
        captionRow.append(captionIcon)
        captionRow.append(caption)

        const minimized = isMinimizedClient(client)
        const content = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            css_classes: minimized ? ["mc-win", "minimized"] : ["mc-win"],
            width_request: tileW,
        })
        content.append(frame)
        content.append(captionRow)

        const btn = new Gtk.Button({ child: content, css_classes: ["mc-win-btn"] })
        btn.set_focus_on_click(false)
        let suppressClick = false
        btn.connect("clicked", () => { if (!suppressClick) focusWindow(address) })

        // Drag the window onto a Space thumbnail to move it there.
        const drag = new Gtk.DragSource({ actions: Gdk.DragAction.MOVE })
        drag.connect("prepare", () => {
            const val = new GObject.Value()
            val.init(GObject.TYPE_STRING)
            val.set_string(address)
            return Gdk.ContentProvider.new_for_value(val)
        })
        drag.connect("drag-begin", (_s: any, d: any) => {
            draggingAddress = address
            suppressClick = true
            try {
                Gtk.DragIcon.set_from_paintable(d, new Gtk.WidgetPaintable({ widget: content }),
                    Math.round(tileW / 2), Math.round(thumbH / 2))
            } catch { /* drag still works without a custom icon */ }
            content.add_css_class("dragging")
        })
        drag.connect("drag-end", () => {
            draggingAddress = ""
            content.remove_css_class("dragging")
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { suppressClick = false; return GLib.SOURCE_REMOVE })
        })
        btn.add_controller(drag)

        // Hover close button, top-left over the thumbnail (sibling of the
        // button in the overlay, so its click never focuses the window).
        const closeBtn = new Gtk.Button({
            css_classes: ["mc-win-close"],
            halign: Gtk.Align.START,
            valign: Gtk.Align.START,
            margin_top: 10,
            margin_start: 10,
        })
        closeBtn.set_focus_on_click(false)
        closeBtn.set_child(new Gtk.Image({
            gicon: uiIcon("nd-window-close"),
            pixel_size: 12,
            css_classes: ["nd-icon"],
            halign: Gtk.Align.CENTER,
            valign: Gtk.Align.CENTER,
        }))
        closeBtn.connect("clicked", () => { compositor.closeWindow(address) })

        const overlay = new Gtk.Overlay({ css_classes: ["mc-win-overlay"] })
        overlay.set_child(btn)
        overlay.add_overlay(closeBtn)
        if (minimized) {
            const badge = new Gtk.Label({
                label: t("overview.minimized"),
                css_classes: ["mc-win-minimized-badge"],
                halign: Gtk.Align.END, valign: Gtk.Align.START,
                margin_top: 10, margin_end: 10,
            })
            overlay.add_overlay(badge)
        }
        return overlay
    }

    const rebuildWindows = () => {
        clearChildren(groupsBox)
        // Minimized windows SHOW here (macOS Mission Control): dimmed,
        // badged, click restores (focusWindow unminimizes/un-parks).
        // Hyprland-parked ones file under their origin desktop.
        const clients = missionControlClients(
            compositor.clients ?? [], selectedSpace, compositor.focusedWorkspaceId)
        if (!clients.length) {
            const empty = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 10,
                halign: Gtk.Align.CENTER,
                valign: Gtk.Align.CENTER,
                margin_top: 90,
                css_classes: ["mc-empty"],
            })
            empty.append(new Gtk.Label({
                label: `${t("overview.workspace")} ${selectedSpace}`,
                css_classes: ["mc-empty-title"],
            }))
            empty.append(new Gtk.Label({
                label: windowsLabel(0),
                css_classes: ["mc-empty-sub"],
            }))
            groupsBox.append(empty)
            return
        }
        // Grouped by app (apps alphabetical, windows together), labelled by
        // the caption under each thumbnail — one grid, sized to FIT the
        // screen the way Mission Control scales every window down rather
        // than scrolling. Tile width is solved from both axes: the count
        // table, the content width per column, and the height left under
        // the Spaces strip per row.
        const sorted = [...clients].sort((a: any, b: any) => {
            const byApp = appService.appNameForWindow(a).localeCompare(appService.appNameForWindow(b))
            return byApp !== 0 ? byApp : String(a.title || "").localeCompare(String(b.title || ""))
        })
        const n = sorted.length
        const cols = Math.max(1, Math.min(n, Math.ceil(Math.sqrt(n * 1.7))))
        const rows = Math.ceil(n / cols)
        const stripH = Math.round(geo.stripW * 9 / 16) + 64
        const availH = Math.max(240, geo.panelH - 2 * MC_PAD - stripH - 22)
        const byWidth = Math.floor((geo.contentW - (cols - 1) * MC_TILE_GAP) / cols)
        const byHeight = Math.floor(((availH - (rows - 1) * MC_TILE_GAP) / rows - 52) / 0.62)
        const tileW = Math.max(220, Math.min(tileWidthFor(n), byWidth, byHeight))
        const generation = captureGeneration
        const flow = new Gtk.FlowBox({
            halign: Gtk.Align.CENTER,
            valign: Gtk.Align.START,
            max_children_per_line: cols,
            min_children_per_line: 1,
            selection_mode: Gtk.SelectionMode.NONE,
            column_spacing: MC_TILE_GAP,
            row_spacing: MC_TILE_GAP,
            homogeneous: false,
            css_classes: ["mc-flow"],
        })
        for (const c of sorted) flow.append(buildWindowTile(c, tileW, generation))
        groupsBox.append(flow)
    }

    const syncAll = (geom?: ClientGeometry) => {
        try {
            const focusedId = compositor.focusedWorkspace?.id || 1
            slots.forEach((ctx, i) => {
                const classes = ["mc-space"]
                if (i === selectedSpace) classes.push("selected")
                if (i === focusedId) classes.push("active")
                ctx.frame.set_css_classes(classes)
                ctx.label.set_css_classes(["mc-space-label", i === selectedSpace ? "selected" : ""])
                ctx.schematic(geom)
            })
            closeBtns.forEach((b, i) => {
                b.visible = i > 1 && (compositor.clients ?? []).some((c: any) => c?.workspace?.id === i)
            })
            const empty = firstEmptySpace()
            addFrame.set_css_classes(["mc-space", "mc-space-add", empty ? "" : "full"])
            addLabel.label = empty ? `${t("overview.workspace")} ${empty}` : "+"
            rebuildWindows()
        } catch (e) {
            console.error(`[MissionControl] syncAll failed: ${e}`)
        }
    }
    const syncAllFresh = () => {
        compositor.readGeometry().then(geom => { if (isOpen()) syncAll(geom) })
    }

    const subs = subscriptionBag(windowContent)
    subs.connect(compositor, "changed", () => { if (isOpen()) syncAllFresh() })
    subs.connect(status, "notify::island-mode", () => {
        if (!isOpen()) return
        captureGeneration++
        selectedSpace = compositor.focusedWorkspace?.id || 1
        slots.forEach(ctx => ctx.refreshThumbs())
        syncAllFresh()
    })

    ;(windowContent as any).onOpen = () => {
        captureGeneration++
        selectedSpace = compositor.focusedWorkspace?.id || 1
        syncAll()
    }
    ;(windowContent as any).onMonitorResized = () => {
        const next = geometryFor(gdkmonitor)
        if (next.panelW === geo.panelW && next.panelH === geo.panelH) return
        geo = next
        overview.width_request = geo.panelW - 2 * MC_PAD
        overview.height_request = geo.panelH - 2 * MC_PAD
        slots.forEach(ctx => ctx.setWidth(geo.stripW))
        addThumb.width_request = geo.stripW
        addThumb.height_request = Math.round(geo.stripW * 9 / 16)
        if (isOpen()) syncAll()
    }
    ;(windowContent as any).handleKey = (keyval: number): boolean => {
        if (keyval === Gdk.KEY_Escape) { close(); return true }
        if (keyval === Gdk.KEY_Left) {
            if (selectedSpace > 1) { selectedSpace--; syncAll() }
            return true
        }
        if (keyval === Gdk.KEY_Right) {
            if (selectedSpace < WS_COUNT) { selectedSpace++; syncAll() }
            return true
        }
        if (keyval === Gdk.KEY_Return || keyval === Gdk.KEY_KP_Enter) {
            switchToWorkspace(selectedSpace)
            return true
        }
        const digit = keyval >= Gdk.KEY_1 && keyval < Gdk.KEY_1 + WS_COUNT ? keyval - Gdk.KEY_0
            : keyval >= Gdk.KEY_KP_1 && keyval < Gdk.KEY_KP_1 + WS_COUNT ? keyval - Gdk.KEY_KP_0
            : 0
        if (digit) { selectedSpace = digit; syncAll(); return true }
        return false
    }

    ;(windowContent as any).morphContent = overview
    ;(windowContent as any).morphGlass = overviewSquircle
    ;(windowContent as any).morphDots = cardDots

    warmUpCapture()
    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { syncAll(); return GLib.SOURCE_REMOVE })

    return windowContent
}
