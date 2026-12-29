import app from "../lib/veltrix-kit/platform/host"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib"
import { exit } from "system"
// Gtk4SessionLock is loaded DYNAMICALLY inside lockMain's try (2026-12-21
// red-team): as a static import, a missing/renamed typelib killed the
// process during module evaluation — before the OVERLAY fallback existed —
// and the watchdog then restored keybinds on an exposed session. Fail-open.
import { Lock, LockOverlay } from "./widget/Lock"
import { getLocale } from "./lib/i18n"
import { applyLocaleDirection } from "../lib/rtl"
import { initAppearance } from "../lib/veltrix-kit/platform/appearance-css"
import { withKitSheet } from "../lib/veltrix-kit/platform/kit-css"
import { applyCrispFontRendering } from "../lib/veltrix-kit/platform/font-rendering"
import { useNoGtkTheme } from "../lib/veltrix-kit/platform/gtk-theme"
import { registerGlassMaterial } from "../lib/veltrix-kit/platform/glass-material"
import { GLASS_BLUR } from "../lib/veltrix-kit/platform/theme-tokens"
import { kitAppearance } from "../lib/veltrix-kit/appearance"

// No GTK theme at all — the greeter's sheet is the only CSS there is (commandment 11).
useNoGtkTheme()

const cssPath = GLib.file_test("/usr/share/veltrix/ui/greeter/style.css", GLib.FileTest.EXISTS)
  ? "/usr/share/veltrix/ui/greeter/style.css"
  : "../greeter/style.css"


/**
 * The OVERLAY fallback, held to a fail-closed rule.
 *
 * In this mode there is no ext-session-lock primer behind us: a monitor
 * without one of these windows IS the live session, interactive. So
 * partial cover is never a resting state — it is retried, loudly, for as
 * long as the lock lasts, and a monitor that arrives while locked
 * (hotplug) is covered when it arrives, not at the next lock.
 *
 * ⚠️ And this process does not EXIT its way out of a failed cover.
 * Exiting 0 is the unlock path. Staying alive with the covers it has,
 * retrying the ones it lacks, keeps the launcher waiting (keybinds off,
 * bar hidden, flock held) and the covered monitors covered. The only
 * clean exit is authentication (Lock.ts). A throw BEFORE any cover
 * exists is different: runLockMain exits non-zero and bin/veltrix-lock's
 * watchdog relaunches forever (fail-closed, keybinds stay off) — an
 * unhandled rejection would instead leave a live, uncovered process
 * the watchdog never relaunches.
 */
let fallbackStarted = false
function startFallback(display: Gdk.Display) {
  if (fallbackStarted) return
  fallbackStarted = true
  console.log("[Lock] Starting OVERLAY layer fallback")

  const monitors: any = display.get_monitors()
  const covers = new Map<Gdk.Monitor, any>()
  let failures = 0
  let retryId = 0
  let reconciling = false
  let reconcileAgain = false

  const scheduleRetry = () => {
    if (retryId) return
    retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
      retryId = 0
      reconcile()
      return GLib.SOURCE_REMOVE
    })
  }

  const reconcile = () => {
    if (reconciling) { reconcileAgain = true; return }
    reconciling = true
    try {
      const present: Gdk.Monitor[] = []
      for (let i = 0; i < monitors.get_n_items(); i++) {
        present.push(monitors.get_item(i) as Gdk.Monitor)
      }

      // A monitor that left takes its cover with it.
      for (const [monitor, win] of [...covers]) {
        if (!present.includes(monitor)) {
          covers.delete(monitor)
          try { win.destroy() } catch { /* already gone */ }
        }
      }

      let uncovered = 0
      for (const monitor of present) {
        if (covers.has(monitor)) continue
        try {
          const win = LockOverlay(monitor)
          covers.set(monitor, win)
          // If this cover dies under us (compositor teardown, a crash in
          // a widget), the monitor is exposed until it is rebuilt.
          win.connect("destroy", () => {
            if (covers.get(monitor) === win) {
              covers.delete(monitor)
              console.error("[Lock] Fallback cover destroyed — rebuilding it")
              scheduleRetry()
            }
          })
        } catch (e) {
          uncovered++
          failures++
          // Loud, but not once a second forever: the first failure and
          // every tenth after it. The retry itself never stops.
          if (failures === 1 || failures % 10 === 0) {
            console.error(
              `[Lock] FALLBACK COVER FAILED (attempt ${failures}) — a monitor is ` +
              `showing the live session; retrying every second:`, e)
          }
        }
      }

      if (present.length === 0) {
        // No monitor to cover and none to authenticate on. Wait for one
        // (items-changed fires on hotplug; the retry is the belt) rather
        // than exiting into the watchdog's give-up path.
        console.error("[Lock] Fallback: no monitors present — waiting for one")
        scheduleRetry()
      } else if (uncovered > 0) {
        scheduleRetry()
      } else {
        failures = 0
        console.log(`[Lock] Fallback covering ${covers.size} monitor(s)`)
      }
    } finally {
      reconciling = false
      if (reconcileAgain) {
        reconcileAgain = false
        reconcile()
      }
    }
  }

  // Hotplug while locked: a display plugged in after locking was the
  // uncovered, interactive one. items-changed is the list model's own
  // add/remove signal; reconcile diffs against it either way.
  monitors.connect("items-changed", () => reconcile())
  reconcile()
}

app.start({
  applicationId: "org.veltrix.lock",
  applicationName: "Veltrix Lock Screen",
  processName: "veltrix-lock",
  logDomain: "veltrix-lock",
  css: withKitSheet(cssPath),

  main() { runLockMain() },
})

function runLockMain() {
  lockMain().catch((e) => {
    console.error("[Lock] lockMain failed before cover — exiting for watchdog relaunch:", e)
    exit(1)
  })
}

async function lockMain() {
  // First: the process-wide text direction, from the session language
  // (LANG) the lockscreen resolved at module load. See ui/lib/rtl.ts.
  applyLocaleDirection(getLocale())
  // Before any window exists: put glyph baselines on the pixel grid. The lock
  // screen has no ThemeManager, so without this it renders text the shell would not.
  applyCrispFontRendering()

  const display = Gdk.Display.get_default()
  if (!display) {
    // Not a resting state either: a live process with no window holds
    // the launcher's flock and keeps keybinds off, which is fail-closed
    // but bricked. Poll for the display (it can arrive late on wake)
    // and start for real when it does; never exit into the watchdog.
    console.error("[Lock] No display yet — waiting for one")
    let waits = 0
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
      if (Gdk.Display.get_default()) {
        // Re-enter main() with a display. Everything above this point
        // is idempotent setup; everything below needs the display.
        runLockMain()
        return GLib.SOURCE_REMOVE
      }
      if (++waits % 30 === 0) console.error(`[Lock] Still no display after ${waits}s`)
      return GLib.SOURCE_CONTINUE
    })
    return
  }

  // The token ramp, the kit's Cairo seam and the glass rim — read from the Settings
  // portal like any application: the lock runs inside the user's own session, so the
  // portal there answers for exactly the person it is locking. See ui/lib/veltrix-kit/platform/appearance.ts.
  // See the greeter's app.ts for why the login screens pin their ink (#612).
  initAppearance({ fixedDarkInk: true })
  // The desktop's one glass material (#705): on Hyalo the card's capsules are Hyalo's glass.
  registerGlassMaterial({
    reduceTransparency: () => kitAppearance().reduceTransparency?.() === true,
    material: () => (kitAppearance().materialEffective?.() ?? "glass") as "liquid" | "glass" | "frosted" | "solid",
    panelBlur: () => ({ ...GLASS_BLUR }),
    onChange: (cb) => kitAppearance().onChange(cb),
  })

  try {
    // @ts-ignore — dynamic gi:// load, see header note
    const Gtk4SessionLock = (await import("gi://Gtk4SessionLock?version=1.0")).default
    const supported = Gtk4SessionLock.is_supported()
    console.log(`[Lock] ext-session-lock-v1 supported: ${supported}`)

    if (!supported) {
      startFallback(display)
      return
    }

    const lockInst = new Gtk4SessionLock.Instance()
    const lockWindows: any[] = []
    console.log("[Lock] Instance created, calling lock()")

    lockInst.connect("locked", () => {
      console.log("[Lock] Session locked successfully")
    })

    lockInst.connect("monitor", (_: any, monitor: Gdk.Monitor) => {
      console.log("[Lock] monitor signal — assigning window")
      // Retry a failed assignment instead of leaving that monitor with
      // no lock window. Unlike the fallback this is not fail-open while
      // it retries — the compositor holds the session lock and paints
      // its primer, input forced to the lock surface — but a monitor
      // with no window is a monitor nobody can authenticate on, and a
      // transient construction failure should not brick it.
      let attempt = 0
      const assign = () => {
        attempt++
        try {
          const win = Lock(lockInst, monitor)
          lockWindows.push(win)
          console.log("[Lock] Window assigned to monitor")
        } catch (e) {
          console.error(
            `[Lock] assign_window_to_monitor failed (attempt ${attempt}/10):`, e)
          if (attempt < 10) {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
              assign()
              return GLib.SOURCE_REMOVE
            })
          } else {
            console.error(
              "[Lock] Giving up assigning a window to this monitor — the " +
              "compositor still holds the lock, but this display cannot " +
              "be used to unlock")
          }
        }
      }
      assign()
    })

    lockInst.connect("unlocked", () => {
      console.log("[Lock] Session unlocked — destroying windows")
      for (const w of lockWindows) {
        try { w.destroy() } catch (e) { console.warn("[Lock] destroy:", e) }
      }
      lockWindows.length = 0
      GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        console.log("[Lock] Quitting")
        app.quit()
        return GLib.SOURCE_REMOVE
      })
    })

    lockInst.connect("failed", () => {
      console.error("[Lock] Session lock failed — falling back to overlay")
      try {
        startFallback(display)
      } catch (e) {
        console.error("[Lock] Fallback failed — exiting for watchdog relaunch:", e)
        exit(1)
      }
    })

    lockInst.lock()
    console.log("[Lock] lock() called")

  } catch (e) {
    console.error("[Lock] Session lock init error:", e)
    startFallback(display)
  }
}
