import Gtk from "gi://Gtk?version=4.0"
import { AtomicWidget, WidgetSize, makeWidgetCard } from "../common/widget-kit"
import { pollWhileMapped } from "../common/poll"
import { t } from "../core/i18n"
import { uiIcon } from "../core/Icons"

function monthGrid(now: Date): Gtk.Widget {
    const grid = new Gtk.Grid({ column_spacing: 6, row_spacing: 2, halign: Gtk.Align.START })
    const year = now.getFullYear(), month = now.getMonth()
    const first = new Date(year, month, 1).getDay()
    const days = new Date(year, month + 1, 0).getDate()
    "SMTWTFS".split("").forEach((d, i) => {
        grid.attach(new Gtk.Label({ label: d, css_classes: ["vw-cal-head"] }), i, 0, 1, 1)
    })
    for (let day = 1; day <= days; day++) {
        const cell = first + day - 1
        const label = new Gtk.Label({
            label: String(day),
            css_classes: day === now.getDate() ? ["vw-cal-day", "vw-cal-today"] : ["vw-cal-day"],
        })
        grid.attach(label, cell % 7, 1 + Math.floor(cell / 7), 1, 1)
    }
    return grid
}

function buildContent(size: WidgetSize) {
    const card = makeWidgetCard({
        icon: uiIcon("nd-view-grid"),
        title: t("widget.calendar.name"),
        size,
    })
    let grid: Gtk.Widget | null = null
    const sync = () => {
        const now = new Date()
        card.hero.label = String(now.getDate())
        card.sub.label = now.toLocaleDateString(undefined, {
            weekday: "long", month: "long", year: "numeric",
        })
        if (size === WidgetSize.SQUARE) {
            if (grid) card.root.remove(grid)
            grid = monthGrid(now)
            card.root.append(grid)
        }
    }
    // Minute poll: the date only changes at midnight, but a widget added at
    // 23:59 must not show yesterday all day.
    pollWhileMapped(card.root, 60_000, sync)
    return card.root
}

const calendarWidget: AtomicWidget = {
    id: "calendar",
    category: "utilities",
    name: t("widget.calendar.name"),
    icon: uiIcon("nd-view-grid"),
    locations: ["cc", "desktop"],
    defaultInCc: false,
    defaultSize: WidgetSize.WIDE,
    supportedSizes: [WidgetSize.SINGLE, WidgetSize.WIDE, WidgetSize.SQUARE],
    buildContent,
}

export default calendarWidget
