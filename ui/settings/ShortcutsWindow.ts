// ShortcutsWindow.ts — Settings' keyboard-shortcut cheat sheet.
//
// A small window of its own in the Settings process, opened with F1 or
// Ctrl+/ while Settings is focused, or over D-Bus (`Request ["shortcuts"]`)
// so the shell can grow a button for it without this file changing. It reads
// the compositor's OWN config — the shipped defaults with the user's binds
// merged over them (shortcuts.ts) — so the sheet can never promise a chord
// the desktop does not actually have, and a rebind shows up the next time
// the sheet opens. Read-only by construction: nothing here writes config,
// so nothing here can break a login or a session.
//
// Strings are plain English for now: new copy belongs in the locale files
// under ui/shell/core/i18n/, which this change deliberately does not touch;
// wiring these through t() is a follow-up, not a redesign.

import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import app from "../lib/veltrix-kit/platform/host"
import { VeltrixWindow, VeltrixList, VeltrixRow, VeltrixScrolled } from "../lib/veltrix-kit"
import {
    parseHyaloBinds, parseHyprBinds, mergeBinds, groupShortcuts, matchesQuery,
    type Shortcut,
} from "./shortcuts"

function readFile(path: string): string | null {
    try {
        const [ok, bytes] = GLib.file_get_contents(path)
        if (ok) return new TextDecoder().decode(bytes)
    } catch { /* absent or unreadable: the caller treats it as no binds */ }
    return null
}

/** The dev checkout, when this machine runs one (~/.config/veltrix/.dev). */
function devRepo(): string | null {
    const marker = readFile(`${GLib.get_user_config_dir()}/veltrix/.dev`)
    return marker?.trim() || null
}

/**
 * The binds in force for the running compositor: shipped defaults first,
 * the user's own file over them. Either file may be missing (a desktop
 * with no user binds is the normal case); both missing is an empty sheet,
 * which the window says out loud instead of showing a blank card.
 */
export function loadShortcuts(kind: "hyalo" | "hyprland"): Shortcut[] {
    const configDir = `${GLib.get_user_config_dir()}/veltrix`
    const repo = devRepo()
    if (kind === "hyalo") {
        const shipped = readFile("/usr/share/veltrix/hyalo/hyalo.toml")
            ?? (repo ? readFile(`${repo}/config/hyalo/hyalo.toml`) : null)
        const user = readFile(`${configDir}/hyalo.toml`)
        return mergeBinds([
            { binds: shipped ? parseHyaloBinds(shipped) : [], custom: false },
            { binds: user ? parseHyaloBinds(user) : [], custom: true },
        ])
    }
    const shipped = readFile("/usr/share/veltrix/config/hypr/hyprland.lua")
        ?? (repo ? readFile(`${repo}/config/hypr/hyprland.lua`) : null)
    const user = readFile(`${configDir}/hyprland-user.lua`)
    return mergeBinds([
        { binds: shipped ? parseHyprBinds(shipped) : [], custom: false },
        { binds: user ? parseHyprBinds(user) : [], custom: true },
    ])
}

let sheetWindow: Gtk.Window | null = null
let rebuild: (() => void) | null = null

/**
 * Open (or raise) the cheat sheet. Built once per Settings process and
 * re-read on every open, so an edited config is reflected without
 * restarting Settings. Never throws into the caller: a cheat sheet that
 * fails must not take Settings down with it.
 */
export function openShortcutsWindow(kind: "hyalo" | "hyprland", parent: Gtk.Window | null): void {
    try {
        if (sheetWindow) {
            rebuild?.()
            sheetWindow.present()
            return
        }

        const searchInput = new Gtk.Text({
            placeholder_text: "Search shortcuts",
            css_classes: ["settings-search-text"],
            hexpand: true,
            valign: Gtk.Align.CENTER,
        })
        const searchBox = new Gtk.Box({
            css_classes: ["settings-search"],
            spacing: 8,
            hexpand: true,
            halign: Gtk.Align.FILL,
            valign: Gtk.Align.CENTER,
            // The page's own side padding ($space-10), so the search box
            // lines up with the cards below it instead of the glass edge.
            margin_start: 40,
            margin_end: 40,
            margin_top: 8,
        })
        searchBox.append(searchInput)

        // Same page shape as a Settings page: groups of boxed rows, 24px
        // between groups (`.settings-page`), inside the shared scroller.
        const page = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 24,
            css_classes: ["settings-page"],
        })
        const { widget: scroll } = VeltrixScrolled({ child: page })
        scroll.vexpand = true

        const content = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 16,
        })
        content.append(searchBox)
        content.append(scroll)

        const paint = () => {
            const query = searchInput.text
            const shortcuts = loadShortcuts(kind).filter(s => matchesQuery(s, query))
            let child = page.get_first_child()
            while (child) { const next = child.get_next_sibling(); page.remove(child); child = next }
            if (shortcuts.length === 0) {
                const { box, listBox } = VeltrixList("Keyboard shortcuts")
                listBox.append(VeltrixRow(
                    query.trim() ? "No shortcut matches that search" : "No shortcuts found",
                    query.trim()
                        ? "Try a different word — a key, or what the shortcut does."
                        : "The compositor config could not be read, so there is nothing honest to show.",
                    undefined,
                ))
                page.append(box)
                return
            }
            for (const group of groupShortcuts(shortcuts)) {
                const { box, listBox } = VeltrixList(group.category)
                for (const s of group.items) {
                    const keys = new Gtk.Label({
                        label: s.keys,
                        css_classes: ["dimmed"],
                        halign: Gtk.Align.END,
                        valign: Gtk.Align.CENTER,
                    })
                    listBox.append(VeltrixRow(
                        s.description,
                        s.custom ? "Your shortcut" : "",
                        keys,
                    ))
                }
                page.append(box)
            }
        }
        rebuild = paint
        searchInput.connect("changed", paint)

        const cw = VeltrixWindow({
            app,
            title: "Keyboard Shortcuts",
            name: "veltrix-settings-window",
            appId: "veltrix-settings",
            // The Settings sheet's scope: this window is part of Settings and
            // paints with its rules (search box, page, rows), nothing global.
            cssClasses: ["nd-ignore", "veltrix-settings-window"],
            content,
            // A header is what earns the window its title and its close
            // controls (the kit's fallback buttons, or Hyalo's own).
            header: {
                start: new Gtk.Label({
                    label: "Keyboard Shortcuts",
                    css_classes: ["veltrix-window-title"],
                    halign: Gtk.Align.START,
                    valign: Gtk.Align.CENTER,
                }),
            },
            closeMode: "hide",
            closeOnEscape: true,
            defaultWidth: 640,
            defaultHeight: 720,
        })
        sheetWindow = cw.window
        if (parent) sheetWindow.set_transient_for(parent)

        // F1 / Ctrl+/ close it again, the same chords that opened it.
        const keys = new Gtk.EventControllerKey()
        keys.connect("key-pressed", (_: any, keyval: number, _code: number, state: Gdk.ModifierType) => {
            const ctrl = (state & Gdk.ModifierType.CONTROL_MASK) !== 0
            if (keyval === Gdk.KEY_F1 || (ctrl && (keyval === Gdk.KEY_slash || keyval === Gdk.KEY_question))) {
                cw.close()
                return true
            }
            return false
        })
        sheetWindow.add_controller(keys)

        paint()
        sheetWindow.present()
        searchInput.grab_focus()
    } catch (e) {
        console.error("[Settings] Keyboard shortcuts sheet failed:", String(e))
    }
}
