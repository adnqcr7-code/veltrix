import Gtk from "gi://Gtk?version=4.0"
import type { AuthCard } from "../../lib/auth-card"
import { ndIcon } from "../../lib/veltrix-kit/platform/icons"

// Concept login composition (design-reference/login-concept.webp): the
// password field is ONE wide pill — lock glyph at the leading end, round
// blue arrow disc inside the trailing end — and there is no separate
// full-width button under the field.
//
// ⚠️ VISUAL REPARENT ONLY, and deliberately so. The entry and the button are
// the exact widgets `buildAuthCard` built, with the exact signal handlers the
// caller wired (`activate`/`clicked` → onSubmit): this moves their painted
// capsules into a Gtk.Overlay and shrinks the button to a disc. No auth
// state, no submit path, no focus call is touched — Enter in the field and
// clicking the arrow reach the same `submit()` they always did. The text
// label is hidden, not deleted: `setPrimaryLabel` (loading / PAM-continue /
// locale change) keeps writing to it, and it stays the button's tooltip, so
// the disc still says what it does. The spinner, when the bundle built one,
// replaces the arrow while authenticating instead of widening the disc.
//
// The shake/error mirror below is the same rule: auth-card.ts puts
// `.greeter-shake` on the ENTRY, which would slide the text inside a still
// capsule. Watching that class and mirroring it onto the pill overlay makes
// the whole pill shake and wear the error ring — feedback presentation
// only; when the class comes off (400ms) or typing resumes, both clear.
//
// Duplicated in ui/lockscreen/widget/PasswordPill.ts — the two bundles share
// chrome through ui/lib/auth-card.ts but keep their own widget folders, and
// this rearrangement is a per-surface composition choice, not shared logic.
export function makePasswordPill(card: AuthCard): void {
  const entryCapsule = card.passwordEntry.get_parent()
  const buttonCapsule = card.primaryButton.get_parent()
  const col = card.widget
  if (!entryCapsule || !buttonCapsule) return

  // Avatar at concept scale (auth-card builds 80; the concept's disc is the
  // identity hero under the clock). Both children exist from construction —
  // photo Picture and glyph fallback — so resizing both keeps a later
  // setUser()/setSource() swap at the same size. A photo pixbuf is scaled
  // to 80 by avatar.ts and displays at 92: a 1.2× upscale, invisible on a
  // circular crop behind the glow ring.
  try {
    const avatarBox = col.get_first_child()
    let w = avatarBox?.get_first_child()
    while (w) {
      w.width_request = 92
      w.height_request = 92
      if (w instanceof Gtk.Image) w.pixel_size = 60
      w = w.get_next_sibling()
    }
  } catch { /* 80px avatar stands */ }

  const prev = entryCapsule.get_prev_sibling()
  col.remove(entryCapsule)
  col.remove(buttonCapsule)

  card.passwordEntry.add_css_class("mac-password-entry")
  // Concept pill is ~29% of a 1920 screen; 400 keeps that presence on a
  // 1366 laptop without crowding the locale bar, and leaves the peek/caps
  // icons a clear lane before the arrow disc.
  card.passwordEntry.width_request = 400

  const btn = card.primaryButton
  btn.add_css_class("mac-arrow-btn")
  btn.width_request = 42
  btn.height_request = 42

  const arrow = new Gtk.Label({ label: "→", css_classes: ["mac-arrow-glyph"] })
  const child = btn.get_child()
  if (child instanceof Gtk.Box) {
    // Greeter shape: spinner + label. Hide the label, arrow takes its place.
    let w = child.get_first_child()
    while (w) {
      if (w instanceof Gtk.Label) {
        btn.tooltip_text = w.label
        w.visible = false
      }
      if (w instanceof Gtk.Spinner) {
        const spinner = w
        spinner.connect("notify::visible", () => { arrow.visible = !spinner.visible })
      }
      w = w.get_next_sibling()
    }
    child.spacing = 0
    child.append(arrow)
  } else if (child instanceof Gtk.Label) {
    // Lockscreen shape: the label IS the child. Keep it (hidden) beside the
    // arrow so setPrimaryLabel keeps a live target.
    btn.tooltip_text = child.label
    child.visible = false
    const inner = new Gtk.Box({ spacing: 0, halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER })
    btn.set_child(inner)
    inner.append(child)
    inner.append(arrow)
  }

  buttonCapsule.margin_top = 0
  buttonCapsule.margin_bottom = 0
  buttonCapsule.margin_end = 5
  buttonCapsule.halign = Gtk.Align.END
  buttonCapsule.valign = Gtk.Align.CENTER

  const overlay = new Gtk.Overlay({ halign: Gtk.Align.CENTER, css_classes: ["mac-password-pill"] })
  // The entry capsule carries the card's top margin; on the overlay it would
  // inflate the pill's box and centre the arrow disc above the field.
  overlay.margin_top = entryCapsule.margin_top
  entryCapsule.margin_top = 0
  overlay.set_child(entryCapsule)
  overlay.add_overlay(buttonCapsule)

  // Leading lock glyph (the concept's). Decorative and click-transparent:
  // the entry's left padding (style.scss) is its lane. Missing asset costs
  // the glyph, never the field.
  const lockIcon = ndIcon("nd-system-lock-screen")
  if (lockIcon) {
    const lock = new Gtk.Image({
      gicon: lockIcon,
      pixel_size: 16,
      css_classes: ["mac-pill-lock"],
      halign: Gtk.Align.START,
      valign: Gtk.Align.CENTER,
      margin_start: 20,
    })
    lock.set_can_target(false)
    overlay.add_overlay(lock)
  }

  // Whole-pill failure feedback: mirror auth-card's shake class onto the
  // overlay (shake + error ring in style.scss). Typing clears the ring the
  // same moment auth-card clears its message.
  card.passwordEntry.connect("notify::css-classes", () => {
    const shaking = card.passwordEntry.has_css_class("greeter-shake")
    if (shaking) {
      overlay.add_css_class("greeter-shake")
      overlay.add_css_class("mac-pill-error")
    } else {
      overlay.remove_css_class("greeter-shake")
    }
  })
  card.passwordEntry.connect("notify::text", () => {
    overlay.remove_css_class("mac-pill-error")
  })

  if (prev) col.insert_child_after(overlay, prev)
  else col.prepend(overlay)
}

// Concept power row: Sleep / Restart / Shut Down as BARE icon-over-label
// columns centred at the bottom — no tray capsule behind them. The shared
// VeltrixPowerBar (ui/lib/power-bar.ts) builds the buttons, owns the
// systemctl calls, and wraps them in a painted glass capsule; this lifts
// the bar out of that capsule (visual only — same buttons, same handlers)
// and restacks each icon above its label. Returns the widget to seat: the
// bare bar, or the original capsule if the shared structure ever changes
// shape under the guards.
export function stackPowerBar(powerBar: Gtk.Widget): Gtk.Widget {
  try {
    const bar = powerBar.get_first_child()
    if (!(bar instanceof Gtk.Box)) return powerBar
    bar.spacing = 30
    bar.add_css_class("mac-power-bar")
    let btn = bar.get_first_child()
    while (btn) {
      if (btn instanceof Gtk.Button) {
        btn.add_css_class("mac-power-btn")
        const inner = btn.get_child()
        if (inner instanceof Gtk.Box) {
          inner.orientation = Gtk.Orientation.VERTICAL
          inner.spacing = 7
          let w = inner.get_first_child()
          while (w) {
            if (w instanceof Gtk.Image) {
              w.pixel_size = 22
              w.add_css_class("mac-power-icon")
            }
            if (w instanceof Gtk.Label) w.add_css_class("mac-power-label")
            w = w.get_next_sibling()
          }
        }
      }
      btn = btn.get_next_sibling()
    }
    // Lift the bar out of its painted capsule. The capsule is discarded
    // unparented; nothing else referenced it.
    if (powerBar instanceof Gtk.Box) powerBar.remove(bar)
    bar.halign = Gtk.Align.CENTER
    return bar
  } catch {
    return powerBar /* original pill stands */
  }
}
