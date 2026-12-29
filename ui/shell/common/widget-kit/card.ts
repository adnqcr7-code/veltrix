import Gtk from "gi://Gtk?version=4.0"
import Gio from "gi://Gio"
import { WidgetSize } from "./contract"

// Shared card layout for information widgets (clock, calendar, notes, custom
// text/command, weather): a small header (icon + name) over a hero line and a
// sub line, sized by tier. Leaf module like the rest of the kit — styling is
// the .vw-* classes in styles/_widgets.scss, scoped to the bar window (CC)
// and the desktop-widgets window, so the same content reads identically in
// both hosts. Every card always carries its name: a widget with no data yet
// says so in words, it never renders as a blank shape.

export interface WidgetCard {
    root: Gtk.Box
    hero: Gtk.Label
    sub: Gtk.Label
}

export function makeWidgetCard(opts: {
    icon: Gio.FileIcon
    title: string
    size: WidgetSize
    hero?: string
    sub?: string
}): WidgetCard {
    const root = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 4,
        hexpand: true, vexpand: true,
        margin_start: 12, margin_end: 12, margin_top: 10, margin_bottom: 10,
        css_classes: ["vw-card"],
    })
    const header = new Gtk.Box({ spacing: 6, valign: Gtk.Align.START })
    header.append(new Gtk.Image({
        gicon: opts.icon, pixel_size: 14,
        css_classes: ["nd-icon", "vw-card-icon"],
        valign: Gtk.Align.CENTER,
    }))
    header.append(new Gtk.Label({
        label: opts.title.toUpperCase(),
        css_classes: ["vw-card-title"],
        halign: Gtk.Align.START, valign: Gtk.Align.CENTER,
        ellipsize: 3,
    }))
    root.append(header)

    const hero = new Gtk.Label({
        label: opts.hero ?? "",
        css_classes: ["vw-hero", opts.size === WidgetSize.SQUARE ? "vw-hero-lg" : "vw-hero-md"],
        halign: Gtk.Align.START, valign: Gtk.Align.CENTER,
        hexpand: true, vexpand: true,
        wrap: true, xalign: 0,
    })
    root.append(hero)

    const sub = new Gtk.Label({
        label: opts.sub ?? "",
        css_classes: ["vw-sub"],
        halign: Gtk.Align.START, valign: Gtk.Align.END,
        wrap: true, ellipsize: 3,
    })
    root.append(sub)
    return { root, hero, sub }
}
