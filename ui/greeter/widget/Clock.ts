import Gtk from "gi://Gtk?version=4.0"
import GLib from "gi://GLib"
import { VeltrixClock, type RegionSettings } from "../../lib/clock"
import { onLocaleChange } from "../lib/i18n"

// The greeter's half of the shared clock: WHERE to read the clock format, which is a
// privilege question this bundle is the only one that has. Everything the widget
// does with the answer lives in ui/lib/clock.ts.
export function readRegionConfig(): RegionSettings {
  const fallback: RegionSettings = { timeFormat: "24h", showSeconds: false }
  // The mirror the shell writes to /var/tmp/veltrix (0644) — the only copy a system
  // user outside the session can read. The user's own region.json used to be tried
  // first; the clock format lives in their dconf now (#573), which is not ours to read.
  const candidates = ["/var/tmp/veltrix/region.json"]
  for (const path of candidates) {
    try {
      const [ok, data] = GLib.file_get_contents(path)
      if (!ok) continue
      const cfg = JSON.parse(new TextDecoder().decode(data as Uint8Array))
      return {
        timeFormat: cfg.timeFormat === "12h" ? "12h" : "24h",
        showSeconds: cfg.showSeconds === true,
      }
    } catch { /* try next */ }
  }
  return fallback
}

// Returns time + date labels — the hero at the top of the screen
// (no logo plate above it; owner removed it 2026-12-28).
// Concept order (login-concept.webp): the big thin clock first, the small
// tracked date UNDER it. The shared VeltrixClock stacks date-over-time
// (ui/lib/clock.ts is not this bundle's to edit), so the two labels are
// swapped here — presentation only, both timers keep writing to the same
// label widgets. Guarded: if the shared structure changes shape, the
// original order stands rather than a broken hero.
export default function Clock(): Gtk.Widget {
  const box = VeltrixClock({ readRegion: readRegionConfig, onLocaleChange })
  try {
    if (box instanceof Gtk.Box) {
      const date = box.get_first_child()
      const time = date?.get_next_sibling()
      if (date && time) {
        box.remove(date)
        box.insert_child_after(date, time)
        date.margin_top = 2
      }
    }
  } catch { /* date-over-time stands */ }
  return box
}
