import Gtk from "gi://Gtk?version=4.0"
import { VeltrixScrolled } from "../../../lib/veltrix-kit"
import registry, { widgetAvailable } from "../../widgets/index"
import { WidgetSize } from "../../common/widget-kit"
import { t } from "../../core/i18n"
import { uiIcon } from "../../core/Icons"
import store from "../../core/DesktopWidgetStore"
import { WidgetTier, WidgetTarget } from "../../core/desktop-widgets-logic"
import { clearChildren, disposeWidget } from "../../common/dispose"
import { GRID_WIDTH } from "./CCLayoutManager"

// The widget gallery (macOS-style picker): every widget that can live in the
// Control Center or on the desktop, with an S/M/L size choice and one Add
// button per target. It is a page of the CC stack (IslandGrid), opened from
// edit mode's "+" slot / Add pill — and the same list the desktop surface's
// edit mode points at. Adding to the CC goes through widgetConfig +
// CCLayoutManager (the caller owns that); adding to the desktop goes through
// DesktopWidgetStore, which persists immediately.

export interface WidgetGallery {
    widget: Gtk.Widget
    refresh: () => void
}

const tierOfSize = (s: WidgetSize): WidgetTier =>
    s === WidgetSize.SINGLE ? "S" : s === WidgetSize.SQUARE || s === WidgetSize.FULL_WIDTH ? "L" : "M"

export function createWidgetGallery(opts: {
    desktopEditor?: boolean
    onClose: () => void
    isInCC: (id: string) => boolean
    addToCC: (id: string, tier: WidgetTier) => boolean
    screen: () => { w: number; h: number }
}): WidgetGallery {
    let target: WidgetTarget = opts.desktopEditor ? "desktop" : "cc"
    const chosenSize = new Map<string, WidgetTier>()

    const root = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 10,
        width_request: GRID_WIDTH,
        css_classes: ["vw-gallery"],
    })

    const header = new Gtk.Box({ spacing: 10, margin_start: 4, margin_end: 4 })
    const back = new Gtk.Button({
        child: new Gtk.Image({ gicon: uiIcon("nd-pan-start"), pixel_size: 14, css_classes: ["nd-icon"] }),
        css_classes: ["vw-gallery-back"],
        valign: Gtk.Align.CENTER,
    })
    back.connect("clicked", opts.onClose)
    if (!opts.desktopEditor) header.append(back)
    header.append(new Gtk.Label({
        label: t("widget.gallery.title"),
        css_classes: ["vw-gallery-title"],
        halign: Gtk.Align.START, valign: Gtk.Align.CENTER, hexpand: true,
    }))
    if (opts.desktopEditor) {
        const done = new Gtk.Button({ label: t("cc.grid.done"), css_classes: ["vw-add-btn"] })
        done.connect("clicked", opts.onClose)
        header.append(done)
    }
    root.append(header)

    // Target segmented control: Control Center | Desktop
    const seg = new Gtk.Box({ css_classes: ["vw-seg"], halign: Gtk.Align.CENTER, spacing: 2 })
    const segBtns = new Map<WidgetTarget, Gtk.Button>()
    for (const [value, label] of [["cc", t("widget.gallery.cc")], ["desktop", t("widget.gallery.desktop")]] as Array<[WidgetTarget, string]>) {
        const b = new Gtk.Button({ label, css_classes: ["vw-seg-btn"] })
        b.connect("clicked", () => { target = value; refresh() })
        segBtns.set(value, b)
        seg.append(b)
    }
    root.append(seg)

    const list = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8 })
    const { widget: scroll } = VeltrixScrolled({
        child: list, reserveLane: false,
        minContentHeight: opts.desktopEditor ? Math.max(100, Math.min(520, opts.screen().h - 290)) : undefined,
        propagateNaturalHeight: true, maxContentHeight: opts.desktopEditor ? Math.max(100, Math.min(520, opts.screen().h - 290)) : 520,
    })
    root.append(scroll)

    const status = new Gtk.Label({ label: "", css_classes: ["vw-sub"], halign: Gtk.Align.CENTER })
    root.append(status)

    function refresh() {
        for (const [value, b] of segBtns) {
            if (value === target) b.add_css_class("vw-seg-active")
            else b.remove_css_class("vw-seg-active")
        }
        clearChildren(list)
        const widgets = (target === "cc" ? registry.ccCapable() : registry.desktopCapable())
            .filter(w => widgetAvailable(w))
        for (const w of widgets) {
            if (!chosenSize.has(w.id)) chosenSize.set(w.id, tierOfSize(w.defaultSize))
            const card = new Gtk.Box({ spacing: 10, css_classes: ["vw-gallery-card"] })
            if (w.icon) {
                card.append(new Gtk.Image({
                    gicon: w.icon, pixel_size: 26,
                    css_classes: ["nd-icon", "vw-gallery-icon"],
                    valign: Gtk.Align.CENTER,
                }))
            }
            const text = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 2, hexpand: true, valign: Gtk.Align.CENTER })
            text.append(new Gtk.Label({ label: w.name, css_classes: ["vw-gallery-name"], halign: Gtk.Align.START, ellipsize: 3 }))
            text.append(new Gtk.Label({
                label: target === "cc" ? t("widget.gallery.cc") : t("widget.gallery.desktop"),
                css_classes: ["vw-sub"], halign: Gtk.Align.START,
            }))
            card.append(text)

            const sizes = new Gtk.Box({ spacing: 2, css_classes: ["vw-seg"], valign: Gtk.Align.CENTER })
            for (const tier of ["S", "M", "L"] as WidgetTier[]) {
                const b = new Gtk.Button({ label: tier, css_classes: ["vw-seg-btn", "vw-size-btn"] })
                if (chosenSize.get(w.id) === tier) b.add_css_class("vw-seg-active")
                b.connect("clicked", () => { chosenSize.set(w.id, tier); refresh() })
                sizes.append(b)
            }
            card.append(sizes)

            const already = target === "cc" ? opts.isInCC(w.id) : store.hasDesktop(w.id)
            const add = new Gtk.Button({
                label: already ? t("widget.gallery.added") : t("cc.grid.add"),
                css_classes: already ? ["vw-add-btn", "vw-add-done"] : ["vw-add-btn"],
                valign: Gtk.Align.CENTER,
                sensitive: !already,
            })
            add.connect("clicked", () => {
                const tier = chosenSize.get(w.id) ?? "M"
                if (target === "cc") {
                    status.label = opts.addToCC(w.id, tier) ? "" : t("widget.gallery.full")
                } else {
                    store.add(w.id, tier, opts.screen())
                    status.label = ""
                }
                refresh()
            })
            card.append(add)
            list.append(card)
        }
    }

    refresh()
    const off = store.watch(refresh)
    root.connect("unrealize", off)
    return { widget: root, refresh }
}
