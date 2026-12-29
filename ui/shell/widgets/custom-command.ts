import Gtk from "gi://Gtk?version=4.0"
import { AtomicWidget, WidgetSize, makeWidgetCard } from "../common/widget-kit"
import { pollWhileMapped } from "../common/poll"
import { t } from "../core/i18n"
import { uiIcon } from "../core/Icons"
import store from "../core/DesktopWidgetStore"
import { parseCommandArgv } from "../core/desktop-widgets-logic"
import { execAsync } from "../../lib/process"

// Custom command output. Safety contract:
//  · the command is ONLY what the user typed into this widget's detail;
//  · it is parsed to an argv (desktop-widgets-logic.parseCommandArgv) and run
//    directly — no shell ever sees it, so ; | $(…) are inert characters;
//  · 5 s timeout (child killed), output capped, display-only: nothing in the
//    output is executed, opened or interpreted as markup.

const OUTPUT_CAP = 2000

function buildContent(size: WidgetSize) {
    const card = makeWidgetCard({
        icon: uiIcon("nd-utilities-terminal"),
        title: t("widget.custom-command.name"),
        size,
    })
    card.hero.add_css_class("vw-command-text")
    let running = false
    const run = () => {
        const argv = parseCommandArgv(store.prefs.commandText)
        if (!argv) {
            card.hero.label = t("widget.custom-command.unset")
            card.sub.label = ""
            return
        }
        if (running) return
        running = true
        card.sub.label = argv.join(" ")
        execAsync(argv, { timeoutMs: 5000 })
            .then(out => {
                card.hero.label = out.slice(0, OUTPUT_CAP) || "—"
            })
            .catch(() => {
                card.hero.label = t("widget.custom-command.failed")
            })
            .finally(() => { running = false })
    }
    // Interval is user-set (≥10 s, enforced in the store logic); re-read it on
    // every tick via a 10 s poll gate so a change applies without a rebuild.
    let lastRun = 0
    pollWhileMapped(card.root, 10_000, () => {
        const now = Date.now()
        if (now - lastRun >= store.prefs.commandIntervalSec * 1000 || lastRun === 0) {
            lastRun = now
            run()
        }
    })
    const off = store.watch(() => { lastRun = 0; run() })
    card.root.connect("unrealize", off)
    return card.root
}

function buildCCDetail(_onClose: () => void) {
    const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8, hexpand: true })
    const entry = new Gtk.Entry({
        text: store.prefs.commandText,
        placeholder_text: "date +%H:%M",
        css_classes: ["vw-entry"],
        hexpand: true,
    })
    const apply = new Gtk.Button({ label: t("cc.grid.add"), css_classes: ["vw-apply-btn"], halign: Gtk.Align.END })
    const commit = () => store.setPrefs({ commandText: entry.text })
    apply.connect("clicked", commit)
    entry.connect("activate", commit)
    const hint = new Gtk.Label({
        label: "Runs directly, no shell. Output only.",
        css_classes: ["vw-sub"],
        halign: Gtk.Align.START, wrap: true,
    })
    box.append(entry)
    box.append(hint)
    box.append(apply)
    return box
}

const customCommandWidget: AtomicWidget = {
    id: "custom_command",
    category: "utilities",
    name: t("widget.custom-command.name"),
    icon: uiIcon("nd-utilities-terminal"),
    locations: ["cc", "desktop"],
    defaultInCc: false,
    defaultSize: WidgetSize.WIDE,
    supportedSizes: [WidgetSize.SINGLE, WidgetSize.WIDE, WidgetSize.SQUARE],
    buildContent,
    buildCCDetail,
}

export default customCommandWidget
