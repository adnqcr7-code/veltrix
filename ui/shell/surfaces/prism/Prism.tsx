import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import { ScaleRevealer, OVERLAY_POP } from "../../common/ScaleRevealer"
import { execAsync, spawn } from "../../../lib/process"
import GLib from "gi://GLib"
import Gio from "gi://Gio"
import appService, { AppData } from "../../core/AppService"
import status from "../../core/Status"
import SquircleContainer from "../../common/SquircleContainer"
import { RADIUS } from "../../../lib/veltrix-kit/platform/tokens"
import { t } from "../../core/i18n"
import { uiIcon } from "../../core/Icons"
import { prismActions, webSearchAction, type PrismAction } from "../../core/prism-actions"
import { openUrl, resolveSpotlightWebSearch } from "../../core/WebSearch"
import shellActions from "../../core/ShellActions"
import { dontDisturb, toggleDontDisturb } from "../../core/NotifService"
import focusService from "../../core/FocusService"
import nightLight from "../../core/NightLightManager"
import { clearChildren, subscriptionBag } from "../../common/dispose"

const MAX_FILE_RESULTS = 6

function AppResultRow(appData: AppData): Gtk.ListBoxRow {
    const box = new Gtk.Box({ css_classes: ["prism-result-content"], spacing: 11, margin_start: 10, margin_end: 10, margin_top: 7, margin_bottom: 7 })
    const icon = new Gtk.Image({ pixel_size: 32 })
    const resolved = appService.getIconName(appData.icon)
    if (resolved && (resolved.startsWith("/") || resolved.startsWith("file://"))) icon.file = resolved.replace("file://", "")
    else icon.icon_name = resolved || "application-x-executable"

    const labels = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, valign: Gtk.Align.CENTER })
    labels.append(new Gtk.Label({ label: appData.name, css_classes: ["prism-result-title"], halign: Gtk.Align.START, xalign: 0 }))
    if (appData.id) labels.append(new Gtk.Label({ label: appData.id, css_classes: ["prism-result-description"], halign: Gtk.Align.START, xalign: 0 }))
    box.append(icon); box.append(labels)

    const row = new Gtk.ListBoxRow({ child: box, css_classes: ["prism-result-row"] })
    ;(row as any).appData = appData
    return row
}

function FileResultRow(uri: string, displayName: string, mimeType: string): Gtk.ListBoxRow {
    const box = new Gtk.Box({ css_classes: ["prism-result-content"], spacing: 11, margin_start: 10, margin_end: 10, margin_top: 7, margin_bottom: 7 })

    const icon = new Gtk.Image({ pixel_size: 32 })
    try {
        const gicon = Gio.content_type_get_icon(mimeType)
        if (gicon) icon.gicon = gicon
        else icon.icon_name = "text-x-generic"
    } catch { icon.icon_name = "text-x-generic" }

    const path = (() => {
        try { return Gio.File.new_for_uri(uri).get_path() || uri } catch { return uri }
    })()
    const shortPath = path.replace(GLib.get_home_dir(), "~")

    const labels = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, valign: Gtk.Align.CENTER })
    labels.append(new Gtk.Label({ label: displayName, css_classes: ["prism-result-title"], halign: Gtk.Align.START, xalign: 0, ellipsize: 3, max_width_chars: 40 }))
    labels.append(new Gtk.Label({ label: shortPath, css_classes: ["prism-result-description"], halign: Gtk.Align.START, xalign: 0, ellipsize: 3, max_width_chars: 50 }))
    box.append(icon); box.append(labels)

    const row = new Gtk.ListBoxRow({ child: box, css_classes: ["prism-result-row"] })
    ;(row as any).fileUri = uri
    return row
}


// One row for every prism-actions answer. The icon says what Enter DOES:
// copy rows wear the clipboard, system rows their own glyph, the web row
// the globe. Titles/subtitles for system and web rows come from i18n here —
// the pure module only names the action.
function ActionResultRow(action: PrismAction): Gtk.ListBoxRow {
    const box = new Gtk.Box({ css_classes: ["prism-result-content"], spacing: 11, margin_start: 10, margin_end: 10, margin_top: 7, margin_bottom: 7 })
    const iconName = action.kind === "web" ? "nd-globe"
        : action.systemId === "lock" ? "nd-system-lock-screen"
        : action.focusMinutes ? "nd-notifications-disabled"
        : action.systemId === "dnd" ? "nd-notifications-disabled"
        : action.systemId === "night-light" ? "nd-night-light"
        : action.systemId === "settings" ? "nd-preferences-system"
        : "nd-clipboard"
    box.append(new Gtk.Image({ gicon: uiIcon(iconName as any), pixel_size: 32, css_classes: ["nd-icon"] }))

    let title = action.title
    let subtitle = action.subtitle
    if (action.kind === "web") {
        // Honest row: where Enter actually goes, resolved live
        // ("Search Google in Helium"), query underneath.
        title = action.subtitle
        subtitle = action.title
    } else if (action.focusMinutes) {
        title = t("focus.timer.title") + " · " + t("focus.timer.preset").replace("%s", String(action.focusMinutes))
        subtitle = focusService.active ? t("focus.replace") : t("focus.timer.dnd-note")
    } else if (action.kind === "system") {
        title = t(`prism.system.${action.systemId}` as any)
        if (action.systemId === "dnd") subtitle = dontDisturb() ? t("prism.system.on") : t("prism.system.off")
        else if (action.systemId === "night-light") subtitle = nightLight.enabled ? t("prism.system.on") : t("prism.system.off")
    } else if (action.id === "calculator" || action.id === "conversion") {
        subtitle = `${action.subtitle} · ${t("prism.action.copy-hint")}`
    }
    const labels = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, valign: Gtk.Align.CENTER })
    labels.append(new Gtk.Label({ label: title, css_classes: ["prism-result-title"], halign: Gtk.Align.START, xalign: 0, ellipsize: 3, max_width_chars: 48 }))
    if (subtitle) labels.append(new Gtk.Label({ label: subtitle, css_classes: ["prism-result-description"], halign: Gtk.Align.START, xalign: 0, ellipsize: 3, max_width_chars: 56 }))
    box.append(labels)

    const row = new Gtk.ListBoxRow({ child: box, css_classes: ["prism-result-row"] })
    ;(row as any).prismAction = action
    return row
}

function SeparatorRow(label: string): Gtk.ListBoxRow {
    const box = new Gtk.Box({ margin_start: 12, margin_top: 4, margin_bottom: 2 })
    box.append(new Gtk.Label({ label, css_classes: ["prism-section-label"], halign: Gtk.Align.START }))
    const row = new Gtk.ListBoxRow({ child: box, css_classes: ["prism-section-row"], selectable: false, activatable: false, focusable: false })
    return row
}

export default function Prism(connector = "") {
    const entry = new Gtk.Text({
        placeholder_text: t("prism.placeholder"),
        css_classes: ["prism-search-entry"],
        hexpand: true,
        valign: Gtk.Align.CENTER,
    })
    const resultsList = new Gtk.ListBox({ css_classes: ["prism-results-list"], selection_mode: Gtk.SelectionMode.SINGLE, activate_on_single_click: true })
    // A hairline divider precedes the list so it's part of the revealed content:
    // in the empty state the panel is just the search field on the glass (no rule),
    // and the divider slides in together with the results.
    const resultsWrap = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
    resultsWrap.append(new Gtk.Box({ css_classes: ["prism-divider"] }))
    resultsWrap.append(resultsList)
    const revealer = new (Gtk as any).Revealer({
        transition_type: (Gtk as any).RevealerTransitionType.SLIDE_DOWN,
        transition_duration: 180,
        reveal_child: false,
        child: resultsWrap,
    })
    const contentBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 0, css_classes: ["prism-box"], width_request: 640, halign: Gtk.Align.CENTER })
    const searchContainer = new Gtk.Box({ css_classes: ["prism-search-box"], spacing: 12 })
    searchContainer.append(new Gtk.Image({ gicon: uiIcon("nd-system-search"), pixel_size: 18, css_classes: ["nd-icon", "prism-search-icon"] }))
    searchContainer.append(entry)
    contentBox.append(searchContainer)
    contentBox.append(revealer)

    const prismWrapper = SquircleContainer({ child: contentBox, radius: 22, n: 3.2, css_classes: ["prism-wrapper"], useShellOpacity: true, gloss: true, borderColor: { r: 1, g: 1, b: 1, a: 0.15 } })   // radius 20: Spotlight corner (was RADIUS.xl 32)

    // Rows are rebuilt per keystroke and disposed (A11), not just removed.
    const clearList = () => clearChildren(resultsList)

    const launchResult = (row: any) => {
        const action = (row as any).prismAction as PrismAction | undefined
        if (action) {
            try {
                if (action.kind === "copy" && action.copyText !== undefined) {
                    // The clipboard widget's wl-copy path: bytes on stdin,
                    // through spawn() so the child never inherits our theme.
                    const proc = spawn(["wl-copy"], Gio.SubprocessFlags.STDIN_PIPE)
                    proc.communicate_async(new GLib.Bytes(new TextEncoder().encode(action.copyText)), null, () => {})
                } else if (action.kind === "web" && action.url) {
                    openUrl(action.url)
                } else if (action.focusMinutes) focusService.start(action.focusMinutes)
                else if (action.systemId === "lock") execAsync(["veltrix-lock"]).catch(console.error)   // the system menu's door; shellActions.lockScreen only hides the bar
                else if (action.systemId === "dnd") toggleDontDisturb()
                else if (action.systemId === "night-light") nightLight.setEnabled(!nightLight.enabled)
                else if (action.systemId === "settings") shellActions.openSettings?.()
            } catch (e) { console.error("[Prism] action failed:", e) }
            return
        }
        if ((row as any).fileUri) {
            execAsync(["xdg-open", (row as any).fileUri]).catch(console.error)
            return
        }
        const data = (row as any).appData as AppData
        if (data) {
            try {
                // Single launch path for the whole shell — origin-aware (flatpak
                // run / gtk-launch) and cd $HOME so the app doesn't inherit the
                // shell's CWD (ui/shell). Never hand-parse Exec=. See AppService.
                appService.recordLaunch(data.id)
                execAsync(appService.getLaunchArgv(data.id)).catch(console.error)
            } catch (e) { console.error("[Prism] launch failed:", e) }
        }
    }

    resultsList.connect("row-activated", (_, row) => {
        if (row && (row as Gtk.ListBoxRow).selectable !== false) {
            launchResult(row)
            status.prism_open = false
        }
    })

    entry.connect("changed", () => {
        const query = entry.text.trim()
        clearList()

        if (query.length === 0) { revealer.reveal_child = false; return }

        revealer.reveal_child = true

        // ── Actions (calculator, conversions, emoji, system) ────────────────
        // Above the apps: an exact answer ("12*8" = 96) is what was asked
        // for. The web row is the opposite — appended last, below — so
        // Enter keeps opening the app/file/action when one exists and only
        // searches the web when the person arrows to it (or nothing else
        // matched). Typing alone never sends a query anywhere.
        const actions = prismActions(query)
        if (actions.length > 0) {
            resultsList.append(SeparatorRow(t("prism.section.actions")))
            actions.forEach(a => resultsList.append(ActionResultRow(a)))
        }

        // ── Apps ─────────────────────────────────────────────────────────────
        const appResults = appService.search(query)
        if (appResults.length > 0) {
            resultsList.append(SeparatorRow(t("prism.section.apps")))
            appResults.forEach(res => resultsList.append(AppResultRow(res)))
        }

        // ── Recent files ─────────────────────────────────────────────────────
        try {
            const recentMgr = Gtk.RecentManager.get_default()
            const lowerQuery = query.toLowerCase()
            const fileMatches = recentMgr.get_items()
                .filter(item => {
                    if (!item.exists()) return false
                    return item.get_display_name().toLowerCase().includes(lowerQuery) ||
                           (item.get_uri_display() || "").toLowerCase().includes(lowerQuery)
                })
                .slice(0, MAX_FILE_RESULTS)

            if (fileMatches.length > 0) {
                resultsList.append(SeparatorRow(t("prism.section.files")))
                fileMatches.forEach(item =>
                    resultsList.append(FileResultRow(item.get_uri(), item.get_display_name(), item.get_mime_type() || "application/octet-stream"))
                )
            }
        } catch (e) { console.error("[Prism] Recent files error:", e) }

        const resolved = resolveSpotlightWebSearch(query)
        const web = webSearchAction(query, {
            url: resolved.url,
            label: t("prism.web-search.in")
                .replace("{engine}", resolved.engine.name)
                .replace("{browser}", resolved.browserName),
        })
        if (web) resultsList.append(ActionResultRow(web))

        // No matches at all: say so. An empty revealed panel read as a hang
        // (sandbox test: typing "settings" with no Settings desktop entry).
        if (!resultsList.get_first_child()) {
            const label = new Gtk.Label({
                label: t("prism.no-results").replace("{query}", query),
                css_classes: ["prism-section-label"], halign: Gtk.Align.CENTER,
            })
            resultsList.append(new Gtk.ListBoxRow({
                child: label, css_classes: ["prism-section-row"],
                selectable: false, activatable: false, focusable: false,
            }))
        }

        // Select first selectable row
        let first = resultsList.get_first_child()
        while (first && (first as Gtk.ListBoxRow).selectable === false) first = (first as any).get_next_sibling?.()
        if (first) resultsList.select_row(first as Gtk.ListBoxRow)
    })

    // Find the first selectable row, or the next/prev selectable sibling — so
    // arrow nav skips section headers (selectable:false) entirely.
    const firstSelectable = (): Gtk.ListBoxRow | null => {
        let r: any = resultsList.get_first_child()
        while (r && (r as Gtk.ListBoxRow).selectable === false) r = r.get_next_sibling?.()
        return (r as Gtk.ListBoxRow) ?? null
    }
    const siblingSelectable = (row: Gtk.ListBoxRow, dir: 1 | -1): Gtk.ListBoxRow | null => {
        let r: any = row
        do { r = dir === 1 ? r.get_next_sibling?.() : r.get_prev_sibling?.() }
        while (r && (r as Gtk.ListBoxRow).selectable === false)
        return (r as Gtk.ListBoxRow) ?? null
    }

    const key = new Gtk.EventControllerKey()
    key.connect("key-pressed", (_, keyval) => {
        if (keyval === Gdk.KEY_Escape) { status.prism_open = false; return true }
        if (keyval === Gdk.KEY_Return || keyval === Gdk.KEY_KP_Enter) {
            const s = resultsList.get_selected_row()
            if (s && (s as any).selectable !== false) { launchResult(s); status.prism_open = false; return true }
            return false
        }
        // Own arrow nav fully: move SELECTION (not focus), skipping headers, so
        // focus stays on the entry (keep typing) and you never "land" on a title.
        if (keyval === Gdk.KEY_Down) {
            const sel = resultsList.get_selected_row() as Gtk.ListBoxRow | null
            const next = sel ? siblingSelectable(sel, 1) : firstSelectable()
            if (next) resultsList.select_row(next)
            return true
        }
        if (keyval === Gdk.KEY_Up) {
            const sel = resultsList.get_selected_row() as Gtk.ListBoxRow | null
            if (sel) {
                const prev = siblingSelectable(sel, -1)
                if (prev) resultsList.select_row(prev)
                else resultsList.unselect_all()   // above the first result → back to the search field
            }
            return true
        }
        return false
    })
    prismWrapper.add_controller(key)

    // Visibility/animation is driven by the bar (popToggle on the returned
    // ScaleRevealer); this handler only resets the search state. The focus grab
    // is deferred one frame because the bar's notify handler (which makes the
    // wrapper visible) connects AFTER this one and runs second.
    const sync = () => {
        // Only the panel monitor's Prism resets and takes the entry focus
        // (A12): every bar has one, and a hidden entry grabbing focus is
        // focus stolen from the monitor the user is actually on.
        if (status.prism_open && status.isPanelMonitor(connector)) {
            entry.text = ""
            clearList()
            revealer.reveal_child = false
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
                if (status.prism_open && status.isPanelMonitor(connector)) entry.grab_focus()
                return GLib.SOURCE_REMOVE
            })
        }
    }
    const revealerRoot = new ScaleRevealer(prismWrapper, { ...OVERLAY_POP, pivot: "center" })
    subscriptionBag(revealerRoot).connect(status, "notify::prism-open", sync)

    return revealerRoot
}
