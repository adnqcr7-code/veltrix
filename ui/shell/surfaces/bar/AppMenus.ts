import Gtk from "gi://Gtk?version=4.0"
import GLib from "gi://GLib"
import { barItem, barOpen, isBarCustomAnchor, CUSTOM_EXPANSION_ID } from "./capsule"
import compositor from "../../core/CompositorState"
import appService from "../../core/AppService"
import status from "../../core/Status"
import shellActions from "../../core/ShellActions"
import { execAsync } from "../../../lib/process"
import { menuRow, menuSeparator } from "../../common/MenuRow"
import buildWindowMenu from "./WindowMenu"
import { t } from "../../core/i18n"

// The macOS menu-bar titles after the bold app name: File · Edit · View · Go ·
// Window · Help (macOS-copy pass, 2026-12-28). Each title is a bar item; a
// click drops its menu in the bar's shared expansion capsule, anchored under
// the title and left-aligned with it, the way a macOS menu hangs from its
// title. While one menu is down, sliding the pointer across the other titles
// switches menus without a second click — the macOS behaviour, and the reason
// `openId` lives at module scope shared by all six titles.
//
// Honesty rule: a row either runs a real shell/compositor action or is
// DISABLED (greyed, like macOS greys what the front app cannot do). The shell
// cannot drive another app's document or editing commands, so File's
// New/Open/Save family and the whole Edit menu are present-but-greyed rather
// than fake. Shortcut hints are the REAL Veltrix bindings (Super+Q closes,
// Super+Shift+F fullscreens, Super+Space is Spotlight — config/hypr), never
// ⌘-glyphs for keys that do not do that here.

type OpenMenu = (anchor: Gtk.Widget, build: (onClose: () => void) => Gtk.Widget, align?: "center" | "start") => void

let openId = ""

const hint = (text: string) => new Gtk.Label({
    label: text,
    css_classes: ["bar-menu-hint"],
    halign: Gtk.Align.END,
    valign: Gtk.Align.CENTER,
})

const row = (label: string, onClick: () => void, opts: { hint?: string; sensitive?: boolean; checked?: boolean } = {}) =>
    menuRow({
        label,
        onClick,
        sensitive: opts.sensitive ?? true,
        checked: opts.checked,
        trailing: opts.hint ? hint(opts.hint) : undefined,
    })

const menuBox = () => new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 2,
    width_request: 250,
})

const quitFocusedApp = () => {
    const client = compositor.focusedClient
    if (!client) return
    const app = appService.resolveWindowApp(client.class || "")
    for (const c of compositor.clients) {
        if (appService.resolveWindowApp(c.class || "") === app) compositor.closeWindow(c.address)
    }
}

/** The bold app name's own menu (macOS: About / Settings / Quit). */
export function buildAppNameMenu(onClose: () => void): Gtk.Widget {
    const root = menuBox()
    const client = compositor.focusedClient
    const appName = client ? appService.appNameForWindow(client) : "Veltrix"
    const appId = client ? appService.appIdForWindow(client) : null
    root.append(row(`About ${appName}`, () => { onClose(); status.toggleAbout() }))
    root.append(menuSeparator())
    if (appId && appService.getAppData(appId)?.visible) {
        root.append(row(t("bar.window-menu.app-settings"), () => { onClose(); shellActions.openAppSettings?.(appId) }))
    } else {
        root.append(row(t("bar.system-menu.settings"), () => { onClose(); shellActions.openSettings?.() }))
    }
    root.append(menuSeparator())
    root.append(row(t("bar.window-menu.quit").replace("%s", appName),
        () => { quitFocusedApp(); onClose() }, { hint: "Super+Q", sensitive: !!client }))
    return root
}

function buildFileMenu(onClose: () => void): Gtk.Widget {
    const root = menuBox()
    const client = compositor.focusedClient
    const appName = client ? appService.appNameForWindow(client) : "Veltrix"
    const appId = client ? appService.appIdForWindow(client) : null
    // A second window of the front app, through the one launch path (Prism's).
    root.append(row("New Window", () => {
        onClose()
        if (appId) { appService.recordLaunch(appId); execAsync(appService.getLaunchArgv(appId)).catch(console.error) }
    }, { sensitive: !!appId }))
    root.append(menuSeparator())
    root.append(row(t("bar.window-menu.close"),
        () => { if (client) compositor.closeWindow(client.address); onClose() },
        { hint: "Super+Q", sensitive: !!client }))
    root.append(menuSeparator())
    root.append(row(t("bar.window-menu.quit").replace("%s", appName),
        () => { quitFocusedApp(); onClose() }, { sensitive: !!client }))
    return root
}

function buildEditMenu(onClose: () => void): Gtk.Widget {
    // Present, greyed: the shell has no honest way to run the front app's
    // editing commands (synthetic keys are gated computer-use, never a menu).
    const root = menuBox()
    const dead = (label: string, h: string) => row(label, onClose, { hint: h, sensitive: false })
    root.append(dead("Undo", "Ctrl+Z"))
    root.append(dead("Redo", "Ctrl+Shift+Z"))
    root.append(menuSeparator())
    root.append(dead("Cut", "Ctrl+X"))
    root.append(dead("Copy", "Ctrl+C"))
    root.append(dead("Paste", "Ctrl+V"))
    root.append(menuSeparator())
    root.append(dead("Select All", "Ctrl+A"))
    return root
}

function buildViewMenu(onClose: () => void): Gtk.Widget {
    const root = menuBox()
    const client = compositor.focusedClient
    const fullscreen = client ? compositor.isRealFullscreen(client) : false
    root.append(row(fullscreen ? t("bar.fullscreen.exit") : "Enter Full Screen",
        () => { if (client) compositor.toggleFullscreen(client.address); onClose() },
        { hint: "Super+Shift+F", sensitive: !!client, checked: fullscreen }))
    root.append(menuSeparator())
    root.append(row("Show Overview", () => { onClose(); shellActions.toggleOverview?.() }))
    root.append(row("Show Applications", () => { onClose(); shellActions.toggleAppGrid?.() }))
    root.append(menuSeparator())
    root.append(row("Control Center", () => { onClose(); status.toggleCC() }))
    root.append(row("Spotlight Search…", () => { onClose(); status.prism_open = true }, { hint: "Super+Space" }))
    return root
}

function buildWindowTitleMenu(onClose: () => void): Gtk.Widget {
    // The real window menu (Minimize / Maximize / Full Screen / Move to
    // Desktop / Close / Quit) — WindowMenu.ts, unchanged.
    if (compositor.focusedClient) return buildWindowMenu(onClose)
    const root = menuBox()
    const dead = (label: string, h?: string) => row(label, onClose, { hint: h, sensitive: false })
    root.append(dead(t("bar.window-menu.minimize")))
    root.append(dead(t("bar.window-menu.maximize"), "Super+M"))
    root.append(dead("Enter Full Screen", "Super+Shift+F"))
    root.append(menuSeparator())
    root.append(row("Show Overview", () => { onClose(); shellActions.toggleOverview?.() }))
    return root
}

function buildHelpMenu(onClose: () => void): Gtk.Widget {
    const root = menuBox()
    root.append(row(t("bar.system-menu.about"), () => { onClose(); status.toggleAbout() }))
    root.append(menuSeparator())
    root.append(row(t("bar.system-menu.settings"), () => { onClose(); shellActions.openSettings?.() }))
    root.append(row(t("widget.gallery.edit-desktop"), () => { onClose(); shellActions.editDesktopWidgets?.() }))
    root.append(row("Spotlight Search…", () => { onClose(); status.prism_open = true }, { hint: "Super+Space" }))
    return root
}

// Go (design3, concept menu order): real folders in OUR Files (Finder) —
// xdg-open routed to Nautilus on machines whose mime default predates it;
// Applications opens the app grid. No fake rows.
function buildGoMenu(onClose: () => void): Gtk.Widget {
    const root = menuBox()
    const go = (label: string, dir: string | null, hint?: string) =>
        root.append(row(label, () => {
            onClose()
            if (dir) shellActions.openFinder?.(dir)
        }, { hint, sensitive: !!dir }))
    go("Home", GLib.get_home_dir())
    go("Documents", GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOCUMENTS))
    go("Downloads", GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD))
    go("Desktop", GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP))
    go("Pictures", GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES))
    root.append(menuSeparator())
    root.append(row("Applications", () => { onClose(); shellActions.toggleAppGrid?.() }))
    root.append(row("Spotlight Search…", () => { onClose(); status.prism_open = true }, { hint: "Super+Space" }))
    return root
}

const MENUS: Array<{ id: string; title: string; build: (onClose: () => void) => Gtk.Widget }> = [
    { id: "file", title: "File", build: buildFileMenu },
    { id: "edit", title: "Edit", build: buildEditMenu },
    { id: "view", title: "View", build: buildViewMenu },
    { id: "go", title: "Go", build: buildGoMenu },
    { id: "window", title: "Window", build: buildWindowTitleMenu },
    { id: "help", title: "Help", build: buildHelpMenu },
]

/** The six menu titles, in bar order. Mount after the app name. */
export function AppMenus(openMenu: OpenMenu): Gtk.Widget[] {
    return MENUS.map(({ id, title, build }) => {
        const label = new Gtk.Label({ label: title, css_classes: ["bar-menu-title"] })
        const item: Gtk.Widget = barItem({
            child: label,
            ...barOpen(() => isBarCustomAnchor(item)),
            onClick: () => {
                if (status.cc_edit_mode) return
                // Second click on the open title closes it (macOS).
                if (openId === id && status.bar_expanded_id === CUSTOM_EXPANSION_ID) {
                    openId = ""
                    status.bar_expanded_id = ""
                    return
                }
                openId = id
                openMenu(item, (onClose) => build(() => { openId = ""; onClose() }), "start")
            },
        })
        // Menu-tracking: with a menu down, hovering a sibling title switches.
        const motion = new Gtk.EventControllerMotion()
        motion.connect("enter", () => {
            if (status.cc_edit_mode) return
            if (openId && openId !== id && status.bar_expanded_id === CUSTOM_EXPANSION_ID) {
                openId = id
                openMenu(item, (onClose) => build(() => { openId = ""; onClose() }), "start")
            }
        })
        item.add_controller(motion)
        return item
    })
}
