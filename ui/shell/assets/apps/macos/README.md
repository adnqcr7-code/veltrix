# macOS-style core icons — own drawings (2026-12-28, theme lane)

Thirteen SVGs drawn in code for the macOS copy: finder, launchpad,
settings, trash, browser, mail, photos, music, calendar, clock, notes,
terminal, files. **No Apple artwork** — the macOS style *language*
(squircle, glossy vertical gradient, top sheen, hairline edge, one bold
glyph, no text except Calendar's date) applied to our own geometry.

## Style guide (for new icons in this set)
- Canvas 128×128; squircle = superellipse (n≈4.2), radius 56, centred.
- Vertical gradient, lighter at top; white sheen fading by mid-height;
  1.5px black edge at 18% opacity. Glyph occupies ~55–65% of the tile.
- Flat glyph, one idea, readable at 32px; no drop shadow inside the tile
  (the dock/surface casts it), no animal/human figures.
- Calendar/Notes: white body + coloured top band (red / yellow).

Not yet wired: the dock/app-grid still resolve app icons through the
WhiteSur theme + `assets/apps/*.svg` seeds. Coordinator/dock lane: point
core-app icon overrides at these files (finder→files app, settings,
trash, launchpad) or seed them via AppService like the existing set.

## Brand pass 2026-12-28
Refined: sheen 0.35→0.16, edge navy `#0A1E40` 16%, glyph box 76–88px,
all blues from the logo ramp (`#027CFE/#0355F9/#0333BB`, navy fields
`#1B2F57→#0A1E40`) separated by value. Calendar = red weekday + light
day (no red slab); terminal cursor = brand blue block; files = real
folder on navy. Full system: `screenshots-macos/design2/brand-spec.md`.
