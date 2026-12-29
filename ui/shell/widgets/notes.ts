import Gtk from "gi://Gtk?version=4.0"
import GObject from "gi://GObject"
import { NOTE_LIMIT } from "../core/desktop-widgets-logic"
import GLib from "gi://GLib"
import { AtomicWidget, WidgetSize, makeWidgetCard } from "../common/widget-kit"
import { t } from "../core/i18n"
import { uiIcon } from "../core/Icons"
import store from "../core/DesktopWidgetStore"

function buildContent(size: WidgetSize) {
    const card = makeWidgetCard({
        icon: uiIcon("nd-clipboard-list"),
        title: t("widget.notes.name"),
        size,
    })
    card.hero.add_css_class("vw-notes-text")
    const sync = () => {
        const text = store.prefs.notes.trim()
        card.hero.label = text || t("widget.notes.empty")
        card.sub.label = text ? "" : t("widget.notes.name")
    }
    sync()
    const off = store.watch(sync)
    card.root.connect("unrealize", off)
    return card.root
}

function buildCCDetail(_onClose: () => void) {
    const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8, hexpand: true })
    const view = new Gtk.TextView({
        css_classes: ["vw-notes-editor"],
        wrap_mode: Gtk.WrapMode.WORD_CHAR,
        height_request: 140,
        hexpand: true,
    })
    const buffer = view.buffer
    buffer.text = store.prefs.notes
    buffer.enable_undo = true
    const scroll = new Gtk.ScrolledWindow({
        child: view, min_content_height: 140, hscrollbar_policy: Gtk.PolicyType.NEVER,
    })
    box.append(scroll)
    const tools = new Gtk.Box({ spacing: 6 })
    const undo = new Gtk.Button({ label: t("notes.undo"), css_classes: ["veltrix-menu-row"] })
    const redo = new Gtk.Button({ label: t("notes.redo"), css_classes: ["veltrix-menu-row"] })
    const count = new Gtk.Label({ hexpand: true, xalign: 1, css_classes: ["veltrix-row-subtitle"] })
    tools.append(undo)
    tools.append(redo)
    tools.append(count)
    box.append(tools)
    undo.connect("clicked", () => buffer.undo())
    redo.connect("clicked", () => buffer.redo())
    const update = () => {
        undo.sensitive = buffer.can_undo
        redo.sensitive = buffer.can_redo
        count.label = buffer.get_char_count() + " / " + NOTE_LIMIT
    }
    buffer.connect("notify::can-undo", update)
    buffer.connect("notify::can-redo", update)
    buffer.connect("insert-text", (_buf, _iter, text) => {
        if (buffer.get_char_count() + Array.from(text).length > NOTE_LIMIT) {
            GObject.signal_stop_emission_by_name(buffer, "insert-text")
            count.label = t("notes.full") + " · " + buffer.get_char_count() + " / " + NOTE_LIMIT
        }
    })
    update()
    let timer: number | null = null
    const save = () => {
        timer = null
        if (buffer.text !== store.prefs.notes) store.setPrefs({ notes: buffer.text })
        return GLib.SOURCE_REMOVE
    }
    buffer.connect("changed", () => {
        update()
        if (timer !== null) GLib.source_remove(timer)
        timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, save)
    })
    box.connect("unmap", () => {
        if (timer !== null) { GLib.source_remove(timer); save() }
    })
    return box
}

const notesWidget: AtomicWidget = {
    id: "notes",
    category: "utilities",
    name: t("widget.notes.name"),
    icon: uiIcon("nd-clipboard-list"),
    locations: ["cc", "desktop"],
    defaultInCc: false,
    defaultSize: WidgetSize.WIDE,
    supportedSizes: [WidgetSize.SINGLE, WidgetSize.WIDE, WidgetSize.SQUARE],
    buildContent,
    buildCCDetail,
    ccDetailRows: 4,
}

export default notesWidget
