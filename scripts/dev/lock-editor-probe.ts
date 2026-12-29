// lock-editor-probe — render the Customize editor + a customized lock
// composition offscreen, to PNGs.
//
//   npx esbuild scripts/dev/lock-editor-probe.ts --bundle --format=esm \
//     --external:'gi://*' --outfile=/tmp/lock-editor-probe.js
//   xvfb-run -a env GTK_THEME=Empty gjs -m /tmp/lock-editor-probe.js <outdir>
//
// Seeds a customized layout (big avatar, cyan focus ring, custom arrow
// colour — the owner's greeter photo, restyled), renders Settings →
// Lock Screen → Customize and the resulting lock composition at
// 1280×800, then restores the config files it touched. CSS env:
// SHELL_CSS / GREETER_CSS / KIT_CSS point at compiled sheets.

import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import { buildLockEditorPanel } from "../../ui/shell/surfaces/settings/custom/lock-editor"
import { writeLockLayout, presetLayout } from "../../ui/lib/lock-layout"
import { writeLockDepthConfig, DEPTH_DEFAULTS } from "../../ui/lib/lock-depth"
import { applyLockLayout } from "../../ui/lib/lock-layout-apply"
import { makeAvatar } from "../../ui/lib/avatar"
import { ndIcon } from "../../ui/lib/veltrix-kit/platform/icons"

const OUT = ARGV[0] || "/tmp/lock-editor-shots"
const REPO = GLib.getenv("VELTRIX_REPO") || GLib.get_current_dir()
GLib.mkdir_with_parents(OUT, 0o755)

const WALL = GLib.getenv("LOCK_PROBE_WALL") || `${REPO}/defaults/wallpaper/wallpaper-sunset.jpg`
const AVATAR_IMG = GLib.getenv("LOCK_PROBE_AVATAR") || `${REPO}/defaults/wallpaper/wallpaper-midnight.jpg`

// ── Seed + backup ────────────────────────────────────────────────────────
const files = [
    `${GLib.get_user_config_dir()}/veltrix/lock-layout.json`,
    `${GLib.get_user_config_dir()}/veltrix/lock-depth.json`,
    "/var/tmp/veltrix/lock-layout.json",
    "/var/tmp/veltrix/lock-depth.json",
]
const backups = files.map(path => {
    try {
        const [ok, data] = GLib.file_get_contents(path)
        return ok ? new TextDecoder().decode(data as Uint8Array) : null
    } catch { return null }
})
const restore = () => files.forEach((path, i) => {
    if (backups[i] !== null) GLib.file_set_contents(path, backups[i]!)
    else { try { GLib.unlink(path) } catch { /* was absent */ } }
})

const layout = presetLayout("macos")
layout.clock = { x: 0.5, y: 0.15, size: 1.15, style: "thin", color: "#ffffff" }
layout.avatar = { x: 0.5, y: 0.47, size: 150, shape: "circle", ringColor: "#48d9e8", ringWidth: 3 }
layout.identity = { x: 0.5, y: 0.6, size: 1.1, color: "#ffffff", hidden: false }
layout.pill = { x: 0.5, y: 0.69, width: 460, arrowColor: "#ff2d78", tintColor: "#000000", tintOpacity: 0.35 }
layout.focusRing = { enabled: true, color: "#48d9e8" }
layout.power = { x: 0.5, y: 0.94, color: "#ffffff" }
writeLockLayout(layout)
writeLockDepthConfig({ ...DEPTH_DEFAULTS, enabled: false, wallpaper: WALL })

Gtk.init()
const display = Gdk.Display.get_default()!
const loadCss = (path: string | null) => {
    if (!path || !GLib.file_test(path, GLib.FileTest.EXISTS)) return
    const provider = new Gtk.CssProvider()
    provider.load_from_path(path)
    Gtk.StyleContext.add_provider_for_display(display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
}
loadCss(GLib.getenv("KIT_CSS") || `${REPO}/ui/lib/veltrix-kit/kit.css`)

const snapshot = (win: Gtk.Window, name: string) => {
    const paintable = Gtk.WidgetPaintable.new(win)
    const snap = Gtk.Snapshot.new()
    paintable.snapshot(snap, win.get_width(), win.get_height())
    const node = snap.to_node()
    const renderer = (win as any).get_renderer?.() ?? null
    if (node && renderer) {
        renderer.render_texture(node, null).save_to_png(`${OUT}/${name}`)
        print(`wrote ${OUT}/${name} ${win.get_width()}x${win.get_height()}`)
    } else printerr(`snapshot failed for ${name}`)
}

// ── Scene 1: the editor ──────────────────────────────────────────────────
loadCss(GLib.getenv("SHELL_CSS") || `${REPO}/ui/shell/style.css`)
// Probe-only: the real Settings window gets its dark material from the
// compositor/appearance engine, which this offscreen render lacks.
const probeBg = new Gtk.CssProvider()
probeBg.load_from_string("window.veltrix-settings-window { background-color: #1e1e20; }")
Gtk.StyleContext.add_provider_for_display(display, probeBg, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION + 5)
const editorWin = new Gtk.Window({ title: "Lock editor", default_width: 780, default_height: 1020 })
editorWin.add_css_class("veltrix-settings-window")
const page = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
const list = new Gtk.ListBox({ css_classes: ["veltrix-list"] })
list.append(buildLockEditorPanel(page))
page.append(list)
const scroller = new Gtk.ScrolledWindow({ hexpand: true, vexpand: true })
scroller.set_child(page)
editorWin.set_child(scroller)
editorWin.present()

GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
    const dump = (w: Gtk.Widget, depth: number) => {
        const alloc = (w as any).get_allocation?.()
        print(`${" ".repeat(depth)}${w.get_name?.() || w.constructor.name} ${w.get_width()}x${w.get_height()} @${alloc?.x},${alloc?.y} ${w.get_css_classes?.().join(".")}`)
        if (depth < 10) { let c = w.get_first_child(); while (c) { dump(c, depth + 1); c = c.get_next_sibling() } }
    }
    dump(editorWin, 0)
    snapshot(editorWin, "editor.png")
    editorWin.destroy()
    scene2()
    return GLib.SOURCE_REMOVE
})

// ── Scene 2: the customized lock composition ─────────────────────────────
function scene2() {
    loadCss(GLib.getenv("GREETER_CSS") || `${REPO}/ui/greeter/style.css`)
    const win = new Gtk.Window({ title: "Lock", default_width: 1280, default_height: 800 })
    win.add_css_class("greeter-window")
    const overlay = new Gtk.Overlay()
    const bg = new Gtk.Picture({ hexpand: true, vexpand: true, content_fit: Gtk.ContentFit.COVER })
    bg.set_file(Gio.File.new_for_path(WALL))
    overlay.set_child(bg)
    const veil = new Gtk.Box({ hexpand: true, vexpand: true, css_classes: ["mac-lock-veil"] })
    veil.set_can_target(false)
    overlay.add_overlay(veil)

    const now = GLib.DateTime.new_now_local()
    const clock = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
    clock.append(new Gtk.Label({
        label: now.format("%H:%M") ?? "", css_classes: ["greeter-clock"], halign: Gtk.Align.CENTER,
    }))
    clock.append(new Gtk.Label({
        label: now.format("%A, %B %-d") ?? "", css_classes: ["greeter-date"], halign: Gtk.Align.CENTER,
    }))
    const avatar = makeAvatar(150)
    avatar.setSource(AVATAR_IMG)
    const identity = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 3 })
    identity.append(new Gtk.Label({ label: "ADN_q", css_classes: ["greeter-username"], halign: Gtk.Align.CENTER }))
    identity.append(new Gtk.Label({ label: "Welcome back", css_classes: ["greeter-welcome"], halign: Gtk.Align.CENTER }))

    const entry = new Gtk.PasswordEntry({
        placeholder_text: "Password", show_peek_icon: true,
        css_classes: ["greeter-password", "mac-password-entry"], width_request: 460,
    })
    const arrow = new Gtk.Button({
        css_classes: ["greeter-login-btn", "mac-arrow-btn"], width_request: 42, height_request: 42,
        child: new Gtk.Label({ label: "→", css_classes: ["mac-arrow-glyph"] }),
    })
    arrow.halign = Gtk.Align.END
    arrow.valign = Gtk.Align.CENTER
    arrow.margin_end = 5
    const pillOverlay = new Gtk.Overlay({ halign: Gtk.Align.CENTER, css_classes: ["mac-password-pill"] })
    pillOverlay.set_child(entry)
    pillOverlay.add_overlay(arrow)
    const lockIcon = ndIcon("nd-system-lock-screen")
    if (lockIcon) {
        const lock = new Gtk.Image({
            gicon: lockIcon, pixel_size: 16, css_classes: ["mac-pill-lock"],
            halign: Gtk.Align.START, valign: Gtk.Align.CENTER, margin_start: 20,
        })
        lock.set_can_target(false)
        pillOverlay.add_overlay(lock)
    }
    const pill = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
    pill.append(pillOverlay)

    const power = new Gtk.Box({ spacing: 30, css_classes: ["greeter-power-bar", "mac-power-bar"] })
    for (const [icon, label] of [
        ["nd-system-suspend", "Sleep"], ["nd-system-reboot", "Restart"], ["nd-system-shutdown", "Shut Down"],
    ] as const) {
        const inner = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 7 })
        const glyph = ndIcon(icon)
        if (glyph) inner.append(new Gtk.Image({ gicon: glyph, pixel_size: 22, css_classes: ["mac-power-icon"] }))
        inner.append(new Gtk.Label({ label, css_classes: ["mac-power-label"] }))
        power.append(new Gtk.Button({ css_classes: ["greeter-power-btn", "mac-power-btn"], child: inner }))
    }

    const handle = applyLockLayout(
        { clock, avatar: avatar.widget, identity, pill, extras: null, power, entry },
        layout, { scale: 1, authSurface: true, separateClockLayer: true })
    overlay.add_overlay(handle.clockFixed)
    overlay.add_overlay(handle.fixed)
    win.set_child(overlay)
    win.present()
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 900, () => {
        entry.grab_focus()
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            snapshot(win, "customized-lock.png")
            // Focus-order probe: Tab from the entry must reach the arrow.
            const focus = win.get_focus()
            print(`focus after map: ${focus === entry ? "password entry" : focus?.get_name?.() ?? focus}`)
            restore()
            imports.system.exit(0)
            return GLib.SOURCE_REMOVE
        })
        return GLib.SOURCE_REMOVE
    })
}

const loop = GLib.MainLoop.new(null, false)
loop.run()
