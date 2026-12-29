import Gtk from "gi://Gtk?version=4.0"
import { AtomicWidget, ContentBudget, WidgetSize, makeRoundTile, makeSplitCapsuleTile, makeBarIcon, panelSwitch } from "../common/widget-kit"
import { t } from "../core/i18n"
import { uiIcon } from "../core/Icons"
import { dontDisturb, toggleDontDisturb, watchDnd } from "../core/NotifService"
import focusService from "../core/FocusService"
import { FOCUS_PRESETS_MIN } from "../core/FocusTimer"

// Focus = Do Not Disturb, optionally for a timed session. The tile's badge
// (and the bar pill) still toggles plain DND in one tap; the tile body
// opens the detail, where the presets live. That split is why the tile is
// no longer a roundToggleSpec: with a detail to open, a whole-tile toggle
// would fire on the same tap that opens the panel (night-light's shape).
// At 1×1 the round tile keeps the toggle and press-and-hold opens the
// detail (IslandGrid's hold gesture).

function buildBarContent() {
    return makeBarIcon({
        getIcon: () => dontDisturb() ? uiIcon("nd-notifications-disabled") : uiIcon("nd-notifications"),
        onAction: toggleDontDisturb,
        activeClass: "bar-widget-active",
        getActive: dontDisturb,
        subscribe: watchDnd,
    })
}

const getIcon = () => dontDisturb() ? uiIcon("nd-notifications-disabled") : uiIcon("nd-notifications")
const getTitle = () => t("cc.focus.title.on")
const getSub = () => {
    if (focusService.phase === "running")
        return t("focus.timer.remaining").replace("%s", focusService.countdown())
    if (focusService.phase === "paused")
        return t("focus.timer.paused").replace("%s", focusService.countdown())
    return dontDisturb() ? t("cc.focus.sub.on") : ""
}

// One subscribe for tile + detail: DND flips and the timer's 1-second tick
// both re-read the getters.
const subscribe = (sync: () => void) => {
    const offDnd = watchDnd(sync)
    const offFocus = focusService.subscribe(sync)
    return () => { offDnd(); offFocus() }
}

const buildContent = (size: WidgetSize, budget: ContentBudget): Gtk.Widget => {
    if (size === WidgetSize.SINGLE)
        return makeRoundTile(getIcon, dontDisturb, toggleDontDisturb, subscribe)
    return makeSplitCapsuleTile(getIcon, getTitle, getSub, toggleDontDisturb, subscribe, budget)
}

// ── Detail: presets when idle, countdown + pause/cancel when running ────────
//
// Update the timer in place to preserve pointer and keyboard focus.
function buildDetail(_onClose: () => void): Gtk.Widget {
    const outer = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 0, hexpand: true })
    let focusedRole: string | null = null
    let phase = ""
    let minutes = 30
    let tick = () => {}

    const rebuild = () => {
        if (phase === focusService.phase) { tick(); return }
        phase = focusService.phase
        tick = () => {}
        let child = outer.get_first_child()
        while (child) { outer.remove(child); child = outer.get_first_child() }

        const roleButton = (role: string, label: string, classes: string[], onClick: () => void) => {
            const btn = new Gtk.Button({ label, css_classes: classes, hexpand: true })
            btn.connect("clicked", () => { focusedRole = role; onClick() })
            btn.connect("state-flags-changed", () => { if (btn.is_focus()) focusedRole = role })
            if (focusedRole === role) btn.connect("map", () => btn.grab_focus())
            return btn
        }

        if (focusService.active) {
            const countdown = new Gtk.Label({
                label: focusService.countdown(),
                css_classes: ["focus-countdown"],
                halign: Gtk.Align.CENTER, margin_top: 8, margin_bottom: 4,
            })
            outer.append(countdown)
            const progress = new Gtk.ProgressBar({ css_classes: ["focus-progress"], margin_bottom: 8 })
            outer.append(progress)
            const detail = new Gtk.Label({ css_classes: ["veltrix-row-subtitle"], margin_bottom: 8 })
            outer.append(detail)
            const extend = roleButton("extend", t("focus.extend"), ["veltrix-menu-row", "veltrix-confirm-secondary"], () => focusService.extend())
            tick = () => {
                countdown.label = focusService.countdown()
                const total = Math.max(1, focusService.durationMin)
                progress.fraction = Math.max(0, Math.min(1, 1 - focusService.remainingMs() / (total * 60000)))
                detail.label = focusService.phase === "paused"
                    ? t("focus.timer.paused").replace("%s", countdown.label)
                    : t("focus.timer.preset").replace("%s", String(total)) + " · " + Math.floor(progress.fraction * 100) + "%"
                extend.sensitive = total <= 175
            }
            tick()
            const row = new Gtk.Box({ spacing: 8, homogeneous: true, margin_bottom: 4 })
            row.append(focusService.phase === "paused"
                ? roleButton("pause", t("focus.timer.resume"), ["veltrix-menu-row", "veltrix-confirm-primary"], () => focusService.resume())
                : roleButton("pause", t("focus.timer.pause"), ["veltrix-menu-row", "veltrix-confirm-secondary"], () => focusService.pause()))
            row.append(roleButton("cancel", t("focus.timer.cancel"), ["veltrix-menu-row", "veltrix-confirm-secondary"], () => focusService.cancel()))
            outer.append(row)
            outer.append(extend)
            return
        }

        outer.append(new Gtk.Label({
            label: t("focus.timer.title"),
            css_classes: ["veltrix-row-title"],
            halign: Gtk.Align.START, margin_top: 4, margin_bottom: 8,
        }))
        const presets = new Gtk.Box({ spacing: 8, homogeneous: true, margin_bottom: 8 })
        for (const min of FOCUS_PRESETS_MIN) {
            presets.append(roleButton(`preset-${min}`,
                t("focus.timer.preset").replace("%s", String(min)),
                ["veltrix-menu-row", "veltrix-confirm-primary"],
                () => focusService.start(min)))
        }
        outer.append(presets)
        const custom = new Gtk.Box({ spacing: 6, margin_bottom: 8 })
        const duration = new Gtk.Label({ hexpand: true, css_classes: ["veltrix-row-title"] })
        const change = (delta: number) => {
            minutes = Math.min(180, Math.max(1, minutes + delta))
            duration.label = t("focus.timer.preset").replace("%s", String(minutes))
        }
        change(0)
        const secondary = ["veltrix-menu-row", "veltrix-confirm-secondary"]
        custom.append(roleButton("less", "−", secondary, () => change(-1)))
        custom.append(duration)
        custom.append(roleButton("more", "+", secondary, () => change(1)))
        custom.append(roleButton("start", t("focus.start"), ["veltrix-menu-row", "veltrix-confirm-primary"], () => focusService.start(minutes)))
        outer.append(custom)
        outer.append(new Gtk.Label({
            label: t("focus.timer.dnd-note"),
            css_classes: ["veltrix-row-subtitle"],
            halign: Gtk.Align.FILL, hexpand: true, xalign: 0, margin_bottom: 4, wrap: true,
        }))
    }

    rebuild()
    const off = subscribe(rebuild)
    outer.connect("unrealize", off)
    return outer
}

// The master switch on the CC detail's title line (contract.ts
// `ccDetailSwitch`): plain DND, reachable without starting a timer.
function buildMasterSwitch(): Gtk.Widget {
    return panelSwitch(dontDisturb, (on) => { if (on !== dontDisturb()) toggleDontDisturb() }, watchDnd)
}

const focusWidget: AtomicWidget = {
    id: "focus",
    category: "utilities",
    barOrder: 20,
    name: t("widget.focus.name"),
    icon: uiIcon("nd-notifications-disabled"),
    locations: ["bar", "cc"],
    defaultSize: WidgetSize.WIDE,
    supportedSizes: [WidgetSize.SINGLE, WidgetSize.WIDE, WidgetSize.SQUARE],
    buildContent,
    buildBarContent,
    buildCCDetail: buildDetail,
    ccDetailSwitch: buildMasterSwitch,
    ccDetailRows: 4,
    getActive: dontDisturb,
    watchActive: subscribe,
    // Active = Do Not Disturb on. Fixed in the CC, so "When active" can be offered:
    // the CC tile is where it is turned back on (contract.ts `barActive`).
    defaultInBar: true,
    ccFixed: true,
    barActive: dontDisturb,
    watchBarActive: subscribe,
    defaultBarMode: "active",
}

export default focusWidget
