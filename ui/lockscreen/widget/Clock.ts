import Gtk from "gi://Gtk?version=4.0"
import Gio from "gi://Gio"
import { VeltrixClock, type RegionSettings } from "../../lib/clock"

// The lockscreen's half of the shared clock: it runs AS the user, in the session,
// so it reads the clock format from its home — GSettings `org.veltrix.region` (#573).
// No mirror, no other user's home. The greeter's is different for a reason that
// does not apply here (see ui/lib/clock.ts). A missing schema (a broken install)
// paints the fallback instead of throwing: `new Gio.Settings` on one would.
export function readRegionConfig(): RegionSettings {
  const fallback: RegionSettings = { timeFormat: "24h", showSeconds: false }
  try {
    const schema = Gio.SettingsSchemaSource.get_default()?.lookup("org.veltrix.region", true)
    if (!schema) return fallback
    const settings = new Gio.Settings({ settings_schema: schema })
    return {
      timeFormat: settings.get_string("time-format") === "12h" ? "12h" : "24h",
      showSeconds: settings.get_boolean("show-seconds"),
    }
  } catch {
    return fallback
  }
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
  const box = VeltrixClock({ readRegion: readRegionConfig })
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
