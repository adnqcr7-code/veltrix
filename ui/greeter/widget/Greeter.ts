import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import app from "../../lib/veltrix-kit/platform/host"
import Gtk4LayerShell from "gi://Gtk4LayerShell"
import LoginCard from "./LoginCard"
import PowerBar from "./PowerBar"
import LocaleBar from "./LocaleBar"
import Clock, { readRegionConfig } from "./Clock"
import { DepthClock } from "../../lib/depth-clock"
import { readLockDepthConfig, depthCutoutFor, DEPTH_MIRROR_WALLPAPER } from "../../lib/lock-depth"
import GLib from "gi://GLib"
import { onLocaleChange } from "../lib/i18n"
import { stackPowerBar } from "./PasswordPill"
import { readLockLayout } from "../../lib/lock-layout"
import { applyLockLayout, playLayoutEntrance, type LayoutElements } from "../../lib/lock-layout-apply"
import { getPreferredUser } from "../lib/greeter-prefs"

export default function Greeter(monitor: Gdk.Monitor) {
  const win = new Gtk.ApplicationWindow({
    application: app,
    name: "veltrix-greeter",
    css_classes: ["greeter-window"],
  })

  // Fully-transparent backdrop. The generic login wallpaper is painted by awww
  // in the compositor (see hyprland-greeter.lua); it shows through crisp because
  // the veltrix-greeter layer_rule uses ignore_alpha, so blur frosts only the
  // semi-transparent widgets (card, password, buttons), never the background.
  // Depth effect: the greeter reads the world-readable mirror config
  // (ui/lib/lock-depth.ts). With a depth verdict it paints the user's
  // wallpaper itself — awww's generic login image has no matching
  // foreground — from the helper's mirrored copy; without one, the
  // transparent backdrop and awww's image stand exactly as before.
  const depthCfg = readLockDepthConfig("mirror")
  const cutoutPath = depthCutoutFor(depthCfg, depthCfg.wallpaper || null)
  const fill: Gtk.Widget = cutoutPath && GLib.file_test(DEPTH_MIRROR_WALLPAPER, GLib.FileTest.EXISTS)
    ? (() => {
        const pic = new Gtk.Picture({ hexpand: true, vexpand: true, content_fit: Gtk.ContentFit.COVER })
        pic.set_filename(DEPTH_MIRROR_WALLPAPER)
        return pic
      })()
    : new Gtk.Box({ hexpand: true, vexpand: true, css_classes: ["greeter-backdrop"] })

  const overlay = new Gtk.Overlay()
  overlay.set_child(fill)

  // Wallpaper scrim — the hero text has no glass behind it and vanishes on a
  // light wallpaper. `can_target: false` is load-bearing: a full-size child of a
  // Gtk.Overlay takes input by default, so without it this box would swallow
  // every click meant for the card below.
  const scrim = new Gtk.Box({ hexpand: true, vexpand: true, css_classes: ["greeter-scrim"] })
  scrim.set_can_target(false)
  overlay.add_overlay(scrim)

  // Composition: free layout (ui/lib/lock-layout.ts, edited in Settings
  // → Lock Screen → Customize), NO logo plate/wordmark (owner,
  // 2026-12-28). The greeter reads the world-readable per-username
  // mirror for the user it preselects; default = macOS classic. Every
  // element is clamped on-screen at apply time and the password field
  // takes keyboard focus in any arrangement (lock-layout-apply.ts).
  // Depth effect: DepthClock from the mirror depth config with the
  // layout's clock size/style/colour folded in; the foreground cutout
  // layers over the clock, never over the login card.
  const layout = readLockLayout("mirror", getPreferredUser().username)
  const clockWidget: Gtk.Widget = depthCfg.enabled
    ? DepthClock({
        config: { ...depthCfg, size: Math.max(0.6, Math.min(1.5, layout.clock.size)),
                  style: layout.clock.style, color: layout.clock.color },
        readRegion: readRegionConfig, onLocaleChange,
      })
    : Clock()

  const loginCard = LoginCard()
  const powerBar = stackPowerBar(PowerBar())

  const localeBar = LocaleBar()
  localeBar.halign = Gtk.Align.START
  localeBar.valign = Gtk.Align.END
  localeBar.margin_start = 36
  localeBar.margin_bottom = 36  // overscan-safe inset

  if (loginCard.split) {
    const elements: LayoutElements = {
      clock: clockWidget,
      avatar: loginCard.split.avatar,
      identity: loginCard.split.identity,
      pill: loginCard.split.pill,
      extras: loginCard.split.extras,
      power: powerBar,
      entry: loginCard.entry,
    }
    const handle = applyLockLayout(elements, layout, {
      scale: 1, authSurface: true, separateClockLayer: true,
      clockWidthFrac: depthCfg.enabled ? 0.94 : undefined,
    })
    overlay.add_overlay(handle.clockFixed)
    if (cutoutPath) {
      const fg = new Gtk.Picture({ hexpand: true, vexpand: true, content_fit: Gtk.ContentFit.COVER })
      fg.set_filename(cutoutPath)
      fg.set_can_target(false)
      overlay.add_overlay(fg)
    }
    overlay.add_overlay(handle.fixed)
    playLayoutEntrance(elements)
  } else {
    const column = new Gtk.Box({
      orientation: Gtk.Orientation.VERTICAL, hexpand: true, vexpand: true,
      margin_top: 64, margin_bottom: 28,
    })
    clockWidget.halign = Gtk.Align.CENTER
    loginCard.column.halign = Gtk.Align.CENTER
    powerBar.halign = Gtk.Align.CENTER
    column.append(clockWidget)
    column.append(new Gtk.Box({ vexpand: true }))
    column.append(loginCard.column)
    column.append(new Gtk.Box({ vexpand: true }))
    column.append(powerBar)
    overlay.add_overlay(column)
  }
  overlay.add_overlay(localeBar)

  win.set_child(overlay)

  try {
    Gtk4LayerShell.init_for_window(win)
    Gtk4LayerShell.set_namespace(win, "veltrix-greeter")
    Gtk4LayerShell.set_monitor(win, monitor)
    Gtk4LayerShell.set_layer(win, Gtk4LayerShell.Layer.OVERLAY)
    Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.TOP, true)
    Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.BOTTOM, true)
    Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.LEFT, true)
    Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.RIGHT, true)
    Gtk4LayerShell.set_exclusive_zone(win, -1)
    Gtk4LayerShell.set_keyboard_mode(win, Gtk4LayerShell.KeyboardMode.ON_DEMAND)
  } catch (e) {
    console.error("[Greeter] LayerShell failed — falling back to fullscreen:", e)
    win.fullscreen()
  }

  win.present()
  return win
}
