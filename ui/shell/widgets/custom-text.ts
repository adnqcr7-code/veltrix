import Gtk from "gi://Gtk?version=4.0"
import { AtomicWidget, WidgetSize, makeWidgetCard } from "../common/widget-kit"
import { t } from "../core/i18n"
import { uiIcon } from "../core/Icons"
import store from "../core/DesktopWidgetStore"

function buildContent(size: WidgetSize) {
    const card = makeWidgetCard({
        icon: uiIcon("nd-dialog-information"),
        title: t("widget.custom-text.name"),
        size,
    })
    const sync = () => {
        card.hero.label = store.prefs.customText.trim() || t("widget.custom-text.name")
        card.sub.label = ""
    }
    sync()
    const off = store.watch(sync)
    card.root.connect("unrealize", off)
    return card.root
}

function buildCCDetail(_onClose: () => void) {
    const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8, hexpand: true })
    const entry = new Gtk.Entry({
        text: store.prefs.customText,
        css_classes: ["vw-entry"],
        hexpand: true,
    })
    entry.connect("changed", () => store.setPrefs({ customText: entry.text }))
    box.append(entry)
    return box
}

const customTextWidget: AtomicWidget = {
    id: "custom_text",
    category: "utilities",
    name: t("widget.custom-text.name"),
    icon: uiIcon("nd-dialog-information"),
    locations: ["cc", "desktop"],
    defaultInCc: false,
    defaultSize: WidgetSize.WIDE,
    supportedSizes: [WidgetSize.SINGLE, WidgetSize.WIDE, WidgetSize.SQUARE],
    buildContent,
    buildCCDetail,
}

export default customTextWidget
