import { AtomicWidget, WidgetSize, makeWidgetCard } from "../common/widget-kit"
import { pollWhileMapped } from "../common/poll"
import { t } from "../core/i18n"
import { uiIcon } from "../core/Icons"

const pad = (n: number) => String(n).padStart(2, "0")

function buildContent(size: WidgetSize) {
    const card = makeWidgetCard({
        icon: uiIcon("nd-preferences-system-time"),
        title: t("widget.clock.name"),
        size,
    })
    const sync = () => {
        const now = new Date()
        const h12 = now.getHours() % 12 || 12
        card.hero.label = size === WidgetSize.SQUARE
            ? `${h12}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
            : `${h12}:${pad(now.getMinutes())}`
        card.sub.label = now.toLocaleDateString(undefined, {
            weekday: "long", month: "long", day: "numeric",
        }) + (now.getHours() >= 12 ? " · PM" : " · AM")
    }
    pollWhileMapped(card.root, 1000, sync)
    return card.root
}

const clockWidget: AtomicWidget = {
    id: "clock",
    category: "utilities",
    name: t("widget.clock.name"),
    icon: uiIcon("nd-preferences-system-time"),
    locations: ["cc", "desktop"],
    defaultInCc: false,
    defaultSize: WidgetSize.WIDE,
    supportedSizes: [WidgetSize.SINGLE, WidgetSize.WIDE, WidgetSize.SQUARE],
    buildContent,
}

export default clockWidget
