import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import app from "../../lib/veltrix-kit/platform/host"
import Gtk4LayerShell from "gi://Gtk4LayerShell"
import LockCard from "./LockCard"
import PowerBar from "./PowerBar"
import Clock, { readRegionConfig } from "./Clock"
import { DepthClock } from "../../lib/depth-clock"
import { readLockDepthConfig, depthCutoutFor } from "../../lib/lock-depth"
import { readLockLayout } from "../../lib/lock-layout"
import { applyLockLayout, playLayoutEntrance, type LayoutElements } from "../../lib/lock-layout-apply"
import { stackPowerBar } from "./PasswordPill"
import { resolveWallpaper, resolveWallpaperScaling, readWallpaperConfig } from "../../lib/wallpaper"
import { paintWallpaper } from "../../lib/wallpaper-paint"
import { cairoDraw } from "../../lib/veltrix-kit/platform/cairo-draw"
import GdkPixbuf from "gi://GdkPixbuf"
import { setCapsuleBackdrop } from "../../lib/veltrix-kit/platform/glass-capsule"
import { playExit } from "../../lib/entrance"
import GLib from "gi://GLib"

// Every monitor's fadeable UI, so the exit covers all of them at once.
const exitTargets: Gtk.Widget[] = []
let unlocking = false

/**
 * Dissolve the lock UI, then unlock.
 *
 * ⚠️ This is a DELAY, not a transition, and that is not a compromise we chose: the
 * moment `unlock()` is called the compositor takes the surface down and the session
 * is there, so there is no window in which a cross-fade could happen. Every system
 * with a pretty unlock IS the compositor. 150ms is priced to read as "password
 * accepted" rather than as waiting.
 *
 * ⚠️ `playExit` guarantees the callback runs even if the frame clock stops. Losing
 * it here would leave the user locked out of their own machine.
 */
function requestUnlock(onUnlock: () => void) {
  if (unlocking) return
  unlocking = true
  playExit(exitTargets, onUnlock, 150)
}

function buildWindow(onUnlock: () => void): Gtk.ApplicationWindow {
  const win = new Gtk.ApplicationWindow({
    application: app,
    // The second class scopes the "capsules are painted, not CSS-drawn"
    // overrides to the lockscreen: the greeter shares this stylesheet but has
    // no painter (it gets compositor blur and keeps the CSS glass).
    css_classes: ["greeter-window", "veltrix-lock-window"],
  })

  // The lockscreen runs inside the locked user's session, so its own config
  // dir is the right source — never getDefaultUser(), which points at the
  // first /etc/passwd user and reads the wrong home on multi-user machines.
  const wallpaperPath = resolveWallpaper("lockscreen")
  // Same image the glass elements blur behind themselves — they must show the
  // wallpaper that is actually on screen, not a second one.
  setCapsuleBackdrop(wallpaperPath)
  // On Hyalo the compositor draws the wallpaper under the lock surface (and nothing else of
  // the session), so the window stays transparent and the capsules' glass is Hyalo's, over
  // the real wallpaper. On Hyprland nothing is drawn behind a lock surface: it paints its own.
  const compositorDrawsWallpaper = !!GLib.getenv("HYALO_SOCKET")
  // Same scaling as the desktop (mode + focal from the wallpaper config,
  // keyed by the SOURCE path — an animated wallpaper paints its still
  // here but keeps its own framing), painted per monitor at that
  // monitor's exact size: Fill crops, Fit letterboxes over blur, Tile
  // repeats — never a stretch nobody chose. Gtk.Picture COVER was the
  // old paint: right for Fill-centre, wrong for every other mode.
  const scaling = resolveWallpaperScaling(readWallpaperConfig().path ?? wallpaperPath)
  const fill: Gtk.Widget = wallpaperPath && !compositorDrawsWallpaper
    ? (() => {
        try {
          const raw = GdkPixbuf.Pixbuf.new_from_file(wallpaperPath)
          const pixbuf = raw.apply_embedded_orientation() ?? raw
          const area = new Gtk.DrawingArea({ hexpand: true, vexpand: true })
          area.set_draw_func(cairoDraw((_a: any, cr: any, dw: number, dh: number) =>
            paintWallpaper(cr, pixbuf, dw, dh, scaling.fit, scaling.focal)))
          return area
        } catch {
          const pic = new Gtk.Picture({ hexpand: true, vexpand: true, content_fit: Gtk.ContentFit.COVER })
          pic.set_filename(wallpaperPath)
          return pic
        }
      })()
    : new Gtk.Box({ hexpand: true, vexpand: true, css_classes: ["greeter-backdrop"] })

  // Composition: free layout (ui/lib/lock-layout.ts, edited in Settings
  // → Lock Screen → Customize), NO logo plate/wordmark (owner,
  // 2026-12-28). Default layout = the macOS classic column this screen
  // shipped with. Every element is clamped on-screen at apply time and
  // the password field takes keyboard focus in any arrangement — see
  // lock-layout-apply.ts for the auth-safety contract.
  // Depth effect (ui/lib/lock-depth.ts): when enabled the hero is the
  // huge gradient DepthClock, built from the depth config with the
  // layout's clock size/style/colour folded in, and the wallpaper's
  // foreground cutout layers OVER the clock but UNDER everything else.
  const depthCfg = readLockDepthConfig("user")
  const cutoutPath = depthCutoutFor(depthCfg, wallpaperPath)
  const layout = readLockLayout("user")

  const clockWidget: Gtk.Widget = depthCfg.enabled
    ? DepthClock({
        config: { ...depthCfg, size: Math.max(0.6, Math.min(1.5, layout.clock.size)),
                  style: layout.clock.style, color: layout.clock.color },
        readRegion: readRegionConfig,
      })
    : Clock()

  // The exit runs on EVERY monitor, not just the one that took the password, so
  // the fade targets are collected module-wide (`exitTargets`) and `buildWindow`
  // is called once per monitor. Without that, a two-screen setup would dissolve
  // one and hard-cut the other.
  const lockCard = LockCard(() => requestUnlock(onUnlock))
  const powerBar = stackPowerBar(PowerBar())

  const overlay = new Gtk.Overlay()
  overlay.set_child(fill)

  // Wallpaper scrim — the hero text has no glass behind it and vanishes on a
  // light wallpaper. `can_target: false` is load-bearing: a full-size child of a
  // Gtk.Overlay takes input by default, so without it this box would swallow
  // every click meant for the card below.
  const scrim = new Gtk.Box({ hexpand: true, vexpand: true, css_classes: ["greeter-scrim"] })
  scrim.set_can_target(false)
  overlay.add_overlay(scrim)

  // macOS lock wallpaper reads blurred/dimmed behind the hero. The lock
  // paints its own wallpaper (no compositor blur to borrow, and no blur
  // threshold to respect — that invariant is the greeter's), so a flat dark
  // veil over the sharp image is the honest approximation; the capsules
  // still paint their own blurred glass above it. NOT on the greeter: there
  // this alpha would cross ignore_alpha and frost a band across the login
  // wallpaper (see .greeter-scrim in style.scss). can_target false, same
  // load-bearing reason as the scrim.
  const veil = new Gtk.Box({ hexpand: true, vexpand: true, css_classes: ["mac-lock-veil"] })
  veil.set_can_target(false)
  overlay.add_overlay(veil)

  let targets: Gtk.Widget[]
  if (lockCard.split) {
    const elements: LayoutElements = {
      clock: clockWidget,
      avatar: lockCard.split.avatar,
      identity: lockCard.split.identity,
      pill: lockCard.split.pill,
      extras: lockCard.split.extras,
      power: powerBar,
      entry: lockCard.entry,
    }
    const handle = applyLockLayout(elements, layout, {
      scale: 1, authSurface: true, separateClockLayer: true,
      clockWidthFrac: depthCfg.enabled ? 0.94 : undefined,
    })
    // Layer order IS the depth effect: wallpaper → clock → foreground
    // cutout → identity/pill/power. Auth is never under the cutout.
    overlay.add_overlay(handle.clockFixed)
    if (cutoutPath) {
      const fg = new Gtk.Picture({ hexpand: true, vexpand: true, content_fit: Gtk.ContentFit.COVER })
      fg.set_filename(cutoutPath)
      fg.set_can_target(false)
      overlay.add_overlay(fg)
    }
    overlay.add_overlay(handle.fixed)
    playLayoutEntrance(elements)
    targets = [clockWidget, elements.avatar, elements.identity, elements.pill, powerBar]
  } else {
    // Card shape changed under splitAuthCard: classic column, still
    // unlockable — layout customization is what is lost, never auth.
    const column = new Gtk.Box({
      orientation: Gtk.Orientation.VERTICAL, hexpand: true, vexpand: true,
      margin_top: 64, margin_bottom: 28,
    })
    clockWidget.halign = Gtk.Align.CENTER
    lockCard.column.halign = Gtk.Align.CENTER
    powerBar.halign = Gtk.Align.CENTER
    column.append(clockWidget)
    column.append(new Gtk.Box({ vexpand: true }))
    column.append(lockCard.column)
    column.append(new Gtk.Box({ vexpand: true }))
    column.append(powerBar)
    overlay.add_overlay(column)
    targets = [clockWidget, lockCard.column, powerBar]
  }

  // The UI fades on unlock; the WALLPAPER and the scrim deliberately do not. The
  // lockscreen paints the same image the desktop does — the `surfaces` override in
  // wallpaper.ts is a reserved schema slot that nothing writes and Settings does
  // not expose — so holding it makes the final cut a change of what is ON the
  // wallpaper rather than a change of everything. See ui/lib/entrance.ts for what
  // to revisit if per-surface wallpapers ever ship.
  exitTargets.push(...targets)
  // A monitor can leave while locked (hotplug), and its window is destroyed
  // with it. Its fade targets must leave too, or the unlock exit animates
  // widgets that no longer exist.
  win.connect("destroy", () => {
    for (const target of targets) {
      const i = exitTargets.indexOf(target)
      if (i !== -1) exitTargets.splice(i, 1)
    }
  })

  win.set_child(overlay)
  return win
}

// Session-lock protocol variant — assign_window_to_monitor() calls present() internally
export function Lock(lockInstance: any, monitor: Gdk.Monitor) {
  const win = buildWindow(() => lockInstance.unlock())
  lockInstance.assign_window_to_monitor(win, monitor)
  return win
}

/**
 * OVERLAY layer fallback — one monitor's cover, or a thrown error.
 *
 * ⚠️ There is deliberately NO fullscreen fallback under this. The old code
 * caught a layer-shell failure and called `win.fullscreen()`: a regular
 * toplevel, on whichever monitor the compositor chose, with no keyboard
 * grab — while the caller carried on as if that monitor were locked. In
 * fallback mode this layer IS the lock (no session-lock primer behind
 * it), so a cover that is not an anchored OVERLAY surface with exclusive
 * keyboard is not a cover. Throwing lets the caller retry loudly and
 * keep every monitor it CAN cover covered (app.ts); presenting a
 * best-effort window would report success over an exposed session.
 */
export function LockOverlay(monitor: Gdk.Monitor) {
  if (!Gtk4LayerShell.is_supported()) {
    throw new Error("zwlr_layer_shell_v1 not supported by this compositor")
  }
  const win = buildWindow(() => app.quit())
  try {
    Gtk4LayerShell.init_for_window(win)
    if (!Gtk4LayerShell.is_layer_window(win)) {
      throw new Error("window did not become a layer surface")
    }
    Gtk4LayerShell.set_namespace(win, "veltrix-lock")
    Gtk4LayerShell.set_monitor(win, monitor)
    Gtk4LayerShell.set_layer(win, Gtk4LayerShell.Layer.OVERLAY)
    Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.TOP, true)
    Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.BOTTOM, true)
    Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.LEFT, true)
    Gtk4LayerShell.set_anchor(win, Gtk4LayerShell.Edge.RIGHT, true)
    Gtk4LayerShell.set_exclusive_zone(win, -1)
    // The keyboard grab the fallback can have: EXCLUSIVE on the OVERLAY
    // layer is wlr-layer-shell's "this surface takes the keyboard", the
    // closest the protocol gets to session-lock's forced focus. Verified
    // by reading it back — a mode that did not stick is a failed cover,
    // not a detail.
    Gtk4LayerShell.set_keyboard_mode(win, Gtk4LayerShell.KeyboardMode.EXCLUSIVE)
    if (Gtk4LayerShell.get_keyboard_mode(win) !== Gtk4LayerShell.KeyboardMode.EXCLUSIVE) {
      throw new Error("exclusive keyboard mode did not stick")
    }
  } catch (e) {
    try { win.destroy() } catch { /* never presented */ }
    throw e
  }

  // A close request is not an unlock. Only authentication ends this
  // window (requestUnlock → app.quit); anything else asking — a
  // compositor close, a stray keybind that reached it — is refused.
  win.connect("close-request", () => true)

  win.present()
  return win
}
