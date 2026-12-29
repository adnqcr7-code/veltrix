// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * VELTRIX TOKEN ENGINE — the whole `--veltrix-*` ramp, for EVERY bundle
 * ==================================================================
 *
 * One config (accent, reduce transparency, window transparency) plus one boolean
 * (is this surface dark?) produce the ~60 custom properties that every Veltrix
 * surface is painted from. The tokens are scoped to the GJS process — external
 * GTK apps are not affected; they get the accent through the portal instead.
 *
 * ⚠️ **It lived in `ui/shell/core/VeltrixTheme.ts` until 2026-08-26, and that was
 * an accident of history, not a coupling.** It imports four things, all of them
 * from `ui/lib/`, and nothing from the shell — but because of where the file sat,
 * the greeter, the lockscreen and the installer could not have it. Each of them
 * grew a hand-typed partial copy of the ramp in its own SCSS, plus
 * `accentCssFor()` for a six-token accent subset, and the copies drifted: the
 * installer's was missing `--veltrix-surface-strong`, so a kit button's hover
 * resolved to nothing at all (GTK4 does not warn about an undefined custom
 * property — the declaration simply does not apply).
 *
 * The shell's own module is still `core/VeltrixTheme.ts`: it re-exports this file
 * and keeps the one piece that IS shell knowledge, the chrome scope naming the
 * shell's four skin surfaces.
 *
 * Feed it from `ui/lib/veltrix-kit/platform/appearance.ts`, which answers the "what did the user
 * pick?" half from the portal or the mirror file, whichever this process can
 * reach.
 */

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import { readFile, writeFile } from "./file"
import { ACCENT_HEX, ACCENT_NAMES, asAccent, hexToRgb, isValidAccentHex, type AccentKey } from "./accent"
import { DANGER_HEX, WARNING_HEX } from "./status-colors"
import { GLASS_SPECULAR, GLASS_STATE_MIX, GLASS_TINT } from "./tokens"
import { TEXT_INK } from "./glass-legibility"

// -- COLOR PALETTES ---------------------------------------------------
// The accent palette is the single source of truth in ui/lib/veltrix-kit/platform/accent.ts.
// Here we reshape it to { color, name } for existing consumers (Settings, etc).

export const ACCENT_PALETTE = Object.fromEntries(
  (Object.keys(ACCENT_HEX) as AccentKey[]).map((k) => [k, { color: ACCENT_HEX[k], name: ACCENT_NAMES[k] }]),
) as Record<AccentKey, { color: string; name: string }>

export type { AccentKey }

// ── TYPES & INTERFACES ──────────────────────────────────────────────

// There is no shell-skin PIN any more (`shellAppearance`, removed 2026-09-29, #676).
// It existed to keep the shell legible over any wallpaper; on Hyalo the compositor paints
// the shell's glass and turns its ink where the backdrop needs it (references/hyalo.md).

export interface VeltrixThemeConfig {
  accent: AccentKey
  /** The exact accent hex the shell paints (owner, 2026-11-15: the accent is
   *  a real setting again, any #RRGGBB, set by Studio or `appearance.accentHex`).
   *  `accent` above is the NEAREST PRESET NAME to this hex — the name the
   *  outside world sees (`appearance.accent`, the GNOME enum, the hook) — and
   *  is what an old config that never stored a hex falls back to. When the two
   *  disagree, this hex wins for painting: see effectiveAccentHex().
   *  When ABSENT, the named preset's hex is used. The default hex lives in
   *  the GSettings schema default and the ThemeManager store, NOT in
   *  DEFAULT_CONFIG: a default hex here would shadow the `accent` name in
   *  every config built by spreading DEFAULT_CONFIG (the token exporter
   *  enumerates accents exactly that way, and a stale default hex turned
   *  every set cyan). */
  accentHex?: string
  // What the user picks (#674): reduce transparency, from Accessibility.
  reduceTransparency: boolean
  /** Settings → Appearance → Material (owner, 2026-12-28 — the choice #674 offered
   *  and 2026-10-11 removed, back in the form the owner asked for): the interface's
   *  material. `glass` is the shipped look and the default; `liquid` is glass with
   *  the specular edge turned up; `frosted` is the thick, readable one for bright
   *  wallpapers; `solid` is opaque; `auto` resolves by wallpaper brightness.
   *  Reduce transparency wins over all of them. See `MATERIALS`. */
  material: Material
  /** DERIVED, never picked: what `material` resolves to right now (`withGlass`).
   *  The shell also writes it to `material-effective` in GSettings so the portal
   *  can serve it — an application cannot sample the wallpaper, and `auto` must
   *  mean the same thing in every process. */
  materialEffective: EffectiveMaterial
  /** Input to `auto` only: the wallpaper's mean relative luminance (0..1), sampled
   *  by the shell on wallpaper change. Null where nobody sampled (an app, the
   *  greeter): `withGlass` then keeps the served `materialEffective`. */
  wallpaperLuminance: number | null
  /** Settings → Appearance → Windows: Veltrix's windows opaque, tinted or translucent
   *  (`WINDOW_BACKGROUNDS`). */
  windowBackground: WindowBackground
  // ⚠️ DERIVED, never stored: the glass opacity per surface (higher = more opaque) that
  // the two above give, through `glassOpacities`. Whoever changes either of them calls
  // `withGlass` — the painters read these four and nothing else.
  glassFrost: number      // The material's haze over the tint (`frostedFill`)
  barOpacity: number      // Bar capsules (Cairo)
  overlayOpacity: number  // Overlays CC/NC/Prism/… (Cairo)
  dockOpacity: number     // Dock (Cairo)
  windowOpacity: number   // Settings + About windows (CSS tokens)
}

/**
 * The range every glass FLOOR lies in — every entry of `GLASS_FLOORS` below.
 *
 * **Why the floor is 0.24 and not 0.05** (2026-08-23). Until then the floor was
 * 0.05 and the range was documented as "WYSIWYG — no floor": you could drag the
 * glass down to illegible, deliberately. That decision was sound while it was
 * made, because 5% glass was NOT actually 5% of anything — Hyprland's
 * `decoration:blur:brightness = 0.8` was dimming the blurred backdrop under every
 * one of our surfaces by 20%, so the material had a body no token in this repo
 * accounted for. That brightness had to go (it applies at FULL strength the
 * instant a pixel clears `ignore_alpha`, which draws a hard dark step along every
 * antialiased edge — see `tech-debt.md` #81), and removing it took the hidden body
 * with it: white text on 5% glass over a bright wallpaper measured **2.78:1**.
 *
 * 0.24 is the arithmetic of what was removed, not a taste: compositing at alpha α
 * over a backdrop dimmed to 80% is the same coverage as compositing at
 * `0.2 + 0.8·α` over an undimmed one, and `0.2 + 0.8 × 0.05 = 0.24`. So the new
 * floor IS the old default, honestly named.
 *
 * ⚠️ It is a floor, NOT a legibility guarantee: on Hyalo the shell's glass is the
 * compositor's, and legibility is its tone and its ink. `scripts/ci/blur-threshold-check.mjs` reads
 * `min` from this line: it must stay above every layer's `ignore_alpha`.
 */
export const GLASS_RANGE = { min: 0.24, max: 0.80 } as const

/**
 * The `ignore_alpha` every shell layer runs under (`veltrix-bar` and `veltrix-dock` in
 * `config/hypr/hyprland.lua`). A pixel whose alpha
 * is at or below it gets NO backdrop blur. `scripts/ci/blur-threshold-check.mjs`
 * holds every one of those rules to this number — it is one decision in two languages.
 */
export const LAYER_IGNORE_ALPHA = 0.23

/** One layer of an elevation shadow: down by `dy`, blurred over `blur` px, black at `alpha`. */
export type ShadowLayer = { dy: number; blur: number; alpha: number }

/**
 * The elevation shadows — "whisper" range, heavier in dark (less ambient contrast) — as
 * NUMBERS. `--veltrix-shadow-sm/-md` are generated from them, and a widget that draws its
 * own content as textures (the dock's icons, `DockIcon`, through a GSK shadow node) reads
 * the same layers instead of copying a CSS string.
 */
export const ELEVATION_SHADOW: Record<"dark" | "light", Record<"sm" | "md", ShadowLayer[]>> = {
  dark: {
    sm: [{ dy: 1, blur: 2, alpha: 0.20 }, { dy: 1, blur: 1, alpha: 0.16 }],
    md: [{ dy: 2, blur: 8, alpha: 0.28 }, { dy: 1, blur: 2, alpha: 0.18 }],
  },
  light: {
    sm: [{ dy: 1, blur: 2, alpha: 0.06 }, { dy: 1, blur: 1, alpha: 0.04 }],
    md: [{ dy: 2, blur: 8, alpha: 0.08 }, { dy: 1, blur: 2, alpha: 0.05 }],
  },
}

const shadowCss = (layers: ShadowLayer[]) =>
  layers.map(l => `0 ${l.dy}px ${l.blur}px rgba(0,0,0,${l.alpha.toFixed(2)})`).join(", ")

/**
 * The material choice (owner, 2026-12-28). History, so the numbers are not
 * re-litigated: #674 offered clear / regular / frosted, 2026-10-11 removed the
 * choice ("one material, no choice" — it predated measuring the reference), and
 * the owner brought it back because the shipped glass is unreadable over a
 * white/light wallpaper (white text on the bar's 0.32 glass over white measures
 * ≈2.0:1 — `scripts/dev/material-probe.ts`). The ask, in his words: a way to
 * change the glass to frosted blur so the UI stays readable on a light
 * background, plus Liquid Glass (the specular, lensing edge) as its own option.
 *
 * `glass` is byte-for-byte the material that shipped before the choice existed
 * (`GLASS_FLOORS`, `GLASS_FROST`, `GLASS_BLUR`, the `--mac-material-*` alphas of
 * `_macos.scss`) and stays the default. Every other material is ONE row of
 * `MATERIALS`: floors per surface, haze, compositor blur, and how loudly the
 * specular edge speaks. Painters read the derived opacities and
 * `materialSpec()`; CSS surfaces read the `--mac-material-*` tokens
 * `veltrixVars` emits from the same row, so bar, dock, Control Center,
 * Spotlight, notifications, Finder/Settings chrome, widgets and the Assistant
 * switch together, live, with no restart.
 *
 * ⚠️ GTK CSS has no backdrop-filter and no refraction shader. On Hyprland the
 * blur behind a surface is the compositor's one global `decoration:blur`
 * (size 8, passes 2 — already frosted-strength; a per-surface radius does not
 * exist there), so `frosted` does its work with tint opacity, which is also
 * what the contrast numbers rest on. On Hyalo the glass is the compositor's
 * (`veltrix-material-v1`): `refraction`/`rim` below scale its real lensing, and
 * the wash in glass-material.ts thickens its tone. Liquid's painted edge
 * (Cairo edge light + rim, CSS sheen) is the Hyprland half of the same row.
 */
export type Material = "liquid" | "glass" | "frosted" | "solid" | "auto"
export type EffectiveMaterial = Exclude<Material, "auto">
export const MATERIALS_ORDER: readonly Material[] = ["liquid", "glass", "frosted", "solid", "auto"]

/** A stored or served value as a material: anything else is the default, glass. */
export function asMaterial(v: unknown): Material {
  return v === "liquid" || v === "frosted" || v === "solid" || v === "auto" ? v : "glass"
}
/** A stored or served value as an EFFECTIVE material (never `auto`). */
export function asEffectiveMaterial(v: unknown): EffectiveMaterial {
  const m = asMaterial(v)
  return m === "auto" ? "glass" : m
}

export interface GlassFloors { bar: number; overlay: number; dock: number }

/** Per surface. Every entry lies in `GLASS_RANGE`. The `glass` row's floors. */
export const GLASS_FLOORS: GlassFloors = { bar: 0.32, overlay: 0.36, dock: GLASS_RANGE.min }

/** The `--mac-material-*` roles (ui/shell/styles/_macos.scss names them). */
export type MacMaterialRole =
  "menubar" | "dock" | "menu" | "panel" | "popover" | "sidebar" | "window" | "hud" | "tooltip"

export interface MaterialSpec {
  floors: GlassFloors
  /** The white haze over the tint (`frostedFill`); gives way as glass thickens. */
  frost: number
  /** Client-painted blur (Hyalo's per-surface blur / a popover's). Hyprland's is
   *  global and already stronger; see the header. */
  blur: { size: number; passes: number }
  /** Multiplier on the Fresnel rim ramp + `--mac-edge-highlight` (1 = shipped). */
  specular: number
  /** The painted lens edge (`drawGlassEdgeLight`): reach, light, tint cleared. */
  edge: { width: number; alpha: number; clear: number }
  /** Hyalo only: multipliers on the glass's refraction and rim (glass-material.ts). */
  refraction: number
  rim: number
  /** Alpha of each `--mac-material-*` CSS slab, per role. `glass` = _macos.scss. */
  macAlpha: Record<MacMaterialRole, number>
  /** Alpha of the liquid sheen gradient's stops (0 = no sheen painted). */
  sheen: number
}

export const MATERIALS: Record<EffectiveMaterial, MaterialSpec> = {
  // Liquid Glass: a touch thinner than glass — the edge carries it. The rim
  // speaks 1.6×, the lens band reaches further and clears more tint, and CSS
  // slabs get the sheen gradient. On Hyalo the compositor's real refraction
  // and rim scale up instead (the painted half is skipped there).
  liquid: {
    floors: { bar: 0.30, overlay: 0.34, dock: GLASS_RANGE.min },
    frost: 0.02, blur: { size: 2, passes: 2 }, specular: 1.6,
    edge: { width: 14, alpha: 0.20, clear: 0.85 }, refraction: 1.3, rim: 1.7,
    macAlpha: { menubar: 0.52, dock: 0.44, menu: 0.72, panel: 0.66, popover: 0.80,
                sidebar: 0.54, window: 0.82, hud: 0.60, tooltip: 0.88 },
    sheen: 1,
  },
  // The shipped material, unchanged. Do not retune this row: it is the
  // reference every measurement was made on, and the default.
  glass: {
    floors: GLASS_FLOORS,
    frost: 0.04, blur: { size: 2, passes: 2 }, specular: 1,
    edge: { width: 10, alpha: 0.12, clear: 0.7 }, refraction: 1, rim: 1,
    macAlpha: { menubar: 0.58, dock: 0.50, menu: 0.78, panel: 0.72, popover: 0.84,
                sidebar: 0.60, window: 0.86, hud: 0.66, tooltip: 0.90 },
    sheen: 0,
  },
  // Frosted: thick enough that text holds over pure white — bar 0.72 measures
  // 7.1:1, overlay 0.78 measures 8.9:1 (white on dark glass; probe). The edge
  // quiets down (a frosted slab has no lens), the blur deepens where the
  // compositor allows a per-surface one.
  frosted: {
    floors: { bar: 0.72, overlay: 0.78, dock: 0.62 },
    frost: 0.18, blur: { size: 4, passes: 3 }, specular: 0.55,
    edge: { width: 6, alpha: 0.05, clear: 0 }, refraction: 0.35, rim: 0.6,
    macAlpha: { menubar: 0.88, dock: 0.84, menu: 0.94, panel: 0.92, popover: 0.96,
                sidebar: 0.90, window: 0.95, hud: 0.90, tooltip: 0.97 },
    sheen: 0,
  },
  // Solid: opaque navy (dark) / opaque white-blue (light). No lens, no sheen;
  // a whisper of rim so the silhouette still separates from a same-colour
  // backdrop. Reduce transparency lands here too.
  solid: {
    floors: { bar: 1, overlay: 1, dock: 1 },  // SOLID_GLASS, below
    frost: 0, blur: { size: 2, passes: 2 }, specular: 0.4,
    edge: { width: 0, alpha: 0, clear: 0 }, refraction: 0, rim: 0.5,
    macAlpha: { menubar: 1, dock: 1, menu: 1, panel: 1, popover: 1,
                sidebar: 1, window: 1, hud: 1, tooltip: 1 },
    sheen: 0,
  },
}

/** `auto`'s thresholds on the wallpaper's mean relative luminance, with
 *  hysteresis: bright → frosted, dark → glass, between → keep what is showing,
 *  so a wallpaper on the line does not flip the desktop back and forth. */
export const AUTO_FROSTED_ABOVE = 0.42
export const AUTO_GLASS_BELOW = 0.28
export function resolveAutoMaterial(luminance: number, previous: EffectiveMaterial): EffectiveMaterial {
  if (luminance >= AUTO_FROSTED_ABOVE) return "frosted"
  if (luminance <= AUTO_GLASS_BELOW) return "glass"
  return previous === "frosted" ? "frosted" : "glass"
}

/** What a config's material resolves to. Reduce transparency wins over every
 *  choice, Liquid included (Accessibility is not a preference to outvote). */
export function effectiveMaterialOf(
  c: Pick<VeltrixThemeConfig, "material" | "materialEffective" | "reduceTransparency" | "wallpaperLuminance">,
): EffectiveMaterial {
  if (c.reduceTransparency) return "solid"
  const m = asMaterial(c.material)
  if (m !== "auto") return m
  if (c.wallpaperLuminance !== null && Number.isFinite(c.wallpaperLuminance))
    return resolveAutoMaterial(c.wallpaperLuminance, asEffectiveMaterial(c.materialEffective))
  return asEffectiveMaterial(c.materialEffective)
}

/** The spec row a config paints with. */
export function materialSpec(
  c: Pick<VeltrixThemeConfig, "material" | "materialEffective" | "reduceTransparency" | "wallpaperLuminance">,
): MaterialSpec {
  return MATERIALS[effectiveMaterialOf(c)]
}

/**
 * Profile-specific floors for shell surfaces that share a Wayland layer with another
 * surface. The launcher is intentionally denser than a generic overlay: it carries a
 * persistent grid of labels, but it is still lighter than a solid application menu.
 *
 * Keep them here, rather than in a widget, so the visual hierarchy remains one token
 * decision and can be calibrated without scattering alpha literals through the shell.
 */
export const GLASS_ROLE_FLOORS = { launcher: 0.42 }

/**
 * Veltrix's WINDOWS are not glass material (owner, 2026-09-30): the glass is the interface's.
 * A window is opaque, TINTED — the colour of what is behind it comes through, heavily
 * blurred: subtle — or TRANSLUCENT — less opaque, less blurred: what is behind it shows
 * (owner, 2026-10-18: one choice, opaque by default; a window that lets anything through is
 * always blurred). Each is ONE pair, its opacity over the window's colour and the blur under
 * it; Hyalo draws both (toolkit/PHASE1.md D6), the shell writes this table into its
 * `[windows.background]` (AppearanceSync), and GTK windows paint the same opacity
 * themselves. Another app's translucent window gets the translucent blur, whatever is
 * chosen here: the tinted one is for the tint, not for seeing through.
 *
 * ⚠️ PROVISIONAL numbers (owner: not measured against the reference yet). The blur is the
 * kawase offset (logical px) and passes, as `GLASS_BLUR`.
 */
export type WindowBackground = "opaque" | "tinted" | "translucent"
export const WINDOW_BACKGROUNDS: Record<Exclude<WindowBackground, "opaque">, { opacity: number, blur: { size: number, passes: number } }> = {
  tinted: { opacity: 0.92, blur: { size: 6, passes: 4 } },
  translucent: { opacity: 0.78, blur: { size: 3, passes: 3 } },
}

/** A stored or served value as a window background: anything else is the default, opaque. */
export function asWindowBackground(v: unknown): WindowBackground {
  return v === "tinted" || v === "translucent" ? v : "opaque"
}

/** The white haze laid over the tint (`frostAt` in glass-legibility.ts). It gives way by
 *  itself as the glass thickens. Provisional. */
export const GLASS_FROST = MATERIALS.glass.frost

/** The compositor's blur: Hyalo's per surface (a large pane one pass further,
 *  `pieceBlur` in glass-material.ts), Hyprland's `decoration:blur` for everything — which is
 *  what `config/hypr/hyprland.lua` ships, so the shell pushes nothing there. */
export const GLASS_BLUR = MATERIALS.glass.blur

/**
 * Reduce transparency (Settings → Accessibility → Vision, #674): every glass surface
 * at this opacity — the tint, solid. Hyprland still blurs behind it — nothing of that blur shows — and the
 * blur is left on deliberately: it is ONE compositor option, and switching it off would
 * reach every other app's translucent window, which is not what the switch says.
 */
export const SOLID_GLASS = 1

/** The four opacities the material, reduce transparency and the window background
 *  give. The ONE place the table is read. Solid (chosen, or reduce transparency)
 *  makes the windows opaque too; frosted floors the window opacity at 0.92 so
 *  Finder/Settings chrome is as readable as the panels; liquid and glass leave
 *  the window choice exactly as it was. */
export function glassOpacities(
  c: Pick<VeltrixThemeConfig, "material" | "materialEffective" | "reduceTransparency" | "wallpaperLuminance" | "windowBackground">,
): Pick<VeltrixThemeConfig, "materialEffective" | "glassFrost" | "barOpacity" | "overlayOpacity" | "dockOpacity" | "windowOpacity"> {
  const effective = effectiveMaterialOf(c)
  const spec = MATERIALS[effective]
  const windowOpacity = effective === "solid" ? SOLID_GLASS
    : Math.max(
        c.windowBackground === "opaque" ? SOLID_GLASS : WINDOW_BACKGROUNDS[c.windowBackground].opacity,
        effective === "frosted" ? 0.92 : 0,
      )
  return { materialEffective: effective, glassFrost: spec.frost,
           barOpacity: spec.floors.bar, overlayOpacity: spec.floors.overlay,
           dockOpacity: spec.floors.dock, windowOpacity }
}

/** `c` with its effective material and four opacities re-derived. Call it after
 *  changing the material, reduce transparency, the window background, or the
 *  sampled wallpaper luminance. */
export function withGlass<T extends VeltrixThemeConfig>(c: T): T {
  return Object.assign(c, glassOpacities(c))
}

export const DEFAULT_CONFIG: VeltrixThemeConfig = withGlass({
  // VELTRIX fork (Phase 0 fix): the default accent is cyan, never Nidara blue.
  // The hex is deliberately absent — the named preset's hex is used (see
  // accentHex above); a default hex here would shadow the name in every
  // config built by spreading DEFAULT_CONFIG.
  accent: "blue",  // macOS default blue (2026-12-28); was cyan
  reduceTransparency: false,
  material: "glass",        // the shipped look stays the default (2026-12-28)
  materialEffective: "glass",
  wallpaperLuminance: null,
  windowBackground: "opaque",
  glassFrost: 0,
  barOpacity: 0, overlayOpacity: 0, dockOpacity: 0, windowOpacity: 0,
})

/** The hex the shell actually paints for a config: the stored `accentHex`
 *  when it is a valid #RRGGBB, else the named preset's hex. The one place
 *  the choice is made, so the token engine, the groupbar and the kit's
 *  Cairo painters cannot disagree about which colour the accent is. */
export function effectiveAccentHex(config: VeltrixThemeConfig): string {
  return isValidAccentHex(config.accentHex)
    ? (config.accentHex as string).toUpperCase()
    : ACCENT_PALETTE[asAccent(config.accent)].color
}

// ── LOGIC ────────────────────────────────────────────────────────────

function generateTokenHeader(config: VeltrixThemeConfig, isDark: boolean): string {
  // effectiveAccentHex: the stored hex when valid, else the named preset's —
  // so a pre-accentHex config can never index ACCENT_PALETTE into undefined.
  const accent = effectiveAccentHex(config)

  const lines = [
    `/* Veltrix Token Engine */`,
    // libadwaita named-colour bridge: AGS force-loads libadwaita in-process (it
    // calls Adw.init), so keep its accent named colours pointed at ours.
    `@define-color accent_bg_color ${accent};`,
    `@define-color accent_fg_color #ffffff;`,
    `@define-color accent_color ${accent};`,
    `* {`,
  ]

  // No `--accent-<key>` tokens any more: they existed only for the shell
  // picker's swatches (`.accent-<key>` in _settings.scss), and the shell has
  // no picker — the accent is picked in Studio (any hex + presets) and
  // arrives here as `accentHex`. The accent itself is `--veltrix-accent` below.

  // No `.nd-icon` rule rides along any more: the shipped drawings are symbolic
  // files, so they take the CSS `color` that `--veltrix-text` above already
  // carries for this mode. This used to append `-gtk-icon-filter: none` in light
  // mode, to undo the invert the sheets applied for dark.
  lines.push(
    ...veltrixVars(config, isDark),
    `}`,
  )
  return lines.join("\n")
}

/**
 * The mode-dependent `--veltrix-*` custom properties (everything between `* {`
 * and `}`). Extracted so the same block can be re-emitted under a scoped
 * selector for the bar/dock chrome override (see generateChromeTokenScope) —
 * the chrome must carry the FULL token family, not just `--veltrix-text`, or its
 * surfaces/edges/shadows would desync from its text colour.
 */
/**
 * The `--mac-material-*` slabs (ui/shell/styles/_macos.scss declares the same
 * names as the startup fallback; this runtime emission, at the token
 * provider's priority, is what a material switch moves). RGB per role and skin
 * is _macos.scss's navy / white-blue family; the ALPHA is the material row's
 * (`MATERIALS[].macAlpha`), so a CSS slab and a Cairo capsule of the same role
 * thicken together. Solid keeps the role's colour at alpha 1 — opaque navy in
 * dark, opaque white-blue in light, never a flat grey.
 */
const MAC_MATERIAL_RGB: Record<"dark" | "light", Record<MacMaterialRole, string>> = {
  dark: { menubar: "13, 26, 48", dock: "16, 32, 58", menu: "18, 34, 60", panel: "15, 29, 52",
          popover: "20, 38, 66", sidebar: "12, 24, 44", window: "14, 27, 50", hud: "8, 18, 36",
          tooltip: "24, 44, 76" },
  light: { menubar: "244, 248, 255", dock: "240, 246, 255", menu: "250, 252, 255", panel: "246, 250, 255",
           popover: "252, 253, 255", sidebar: "233, 240, 252", window: "248, 251, 255", hud: "238, 244, 253",
           tooltip: "253, 254, 255" },
}

function macMaterialVars(config: VeltrixThemeConfig, isDark: boolean): string[] {
  const spec = materialSpec(config)
  const rgb = MAC_MATERIAL_RGB[isDark ? "dark" : "light"]
  const roles = Object.keys(rgb) as MacMaterialRole[]
  const lines = roles.map(role =>
    `  --mac-material-${role}: rgba(${rgb[role]}, ${spec.macAlpha[role].toFixed(2)});`)
  // The top inner rim, scaled by the material's specular (liquid 1.6× the
  // shipped 0.22 dark / capped near-white in light, frosted and solid quieter).
  const edge = isDark
    ? `rgba(190, 220, 255, ${Math.min(0.60, 0.22 * spec.specular).toFixed(2)})`
    : `rgba(255, 255, 255, ${Math.min(0.97, 0.90 * Math.min(spec.specular, 1.08)).toFixed(2)})`
  lines.push(`  --mac-edge-highlight: ${edge};`)
  // Liquid's painted lensing for CSS slabs: a specular band at the top edge, a
  // clear middle, a ground-bounce band at the bottom — gradient stops, because
  // GTK CSS has no refraction to bend the backdrop with. Alpha 0 (a gradient
  // of nothing) for every other material, so surfaces can spend the token
  // unconditionally as `background-image`.
  const sh = spec.sheen
  const top = isDark ? "210, 232, 255" : "255, 255, 255"
  lines.push(
    `  --mac-liquid-sheen: linear-gradient(to bottom, `
    + `rgba(${top}, ${(0.20 * sh).toFixed(3)}) 0, rgba(${top}, ${(0.07 * sh).toFixed(3)}) 18%, `
    + `rgba(${top}, 0) 42%, rgba(${top}, 0) 78%, `
    + `rgba(${top}, ${(0.10 * sh).toFixed(3)}) 100%);`,
  )
  return lines
}

export function veltrixVars(config: VeltrixThemeConfig, isDark: boolean): string[] {
  const accent = effectiveAccentHex(config)
  // Token glass (--veltrix-bg, materials, popovers) tracks the WINDOW opacity — it
  // styles the CSS-painted Settings/About windows (`.veltrix-window-glass` etc.).
  // The Cairo overlays use overlayOpacity directly. WYSIWYG — no legibility floor
  // (removed by design; for contrast raise the slider or pin the shell skin).
  const bgAlphaNum = config.windowOpacity
  const bgAlpha = bgAlphaNum.toFixed(2)

  const popoverBg = isDark ? GLASS_TINT.dark.hex : GLASS_TINT.light.hex
  // A popover floats over content: frosted and solid floor it near-opaque
  // whatever the window choice says (the 0.38 is the shipped glass floor).
  const eff = effectiveMaterialOf(config)
  const popoverFloor = eff === "solid" ? 1 : eff === "frosted" ? 0.94 : 0.38
  const popoverAlpha = Math.max(bgAlphaNum, popoverFloor).toFixed(2)
  const popoverBorder = isDark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.10)"

  const whiteOrBlack = isDark ? "#ffffff" : "#000000"
  const ink = TEXT_INK[isDark ? "dark" : "light"]
  const r = parseInt(accent.slice(1, 3), 16)
  const g = parseInt(accent.slice(3, 5), 16)
  const b = parseInt(accent.slice(5, 7), 16)
  const fg = isDark ? "255, 255, 255" : "0, 0, 0"
  const bg = isDark ? GLASS_TINT.dark.rgb : GLASS_TINT.light.rgb
  const pbR = parseInt(popoverBg.slice(1, 3), 16)
  const pbG = parseInt(popoverBg.slice(3, 5), 16)
  const pbB = parseInt(popoverBg.slice(5, 7), 16)

  const shadows = ELEVATION_SHADOW[isDark ? "dark" : "light"]
  const sh = { sm: shadowCss(shadows.sm), md: shadowCss(shadows.md) }
  // ⚠️ `--veltrix-edge` (the rim of light) is NOT emitted any more, and neither are
  // the four `--veltrix-material-*` or `--veltrix-shadow-popover`. Buried 2026-09-20,
  // tech-debt #106: the rim is painted in Cairo (`ui/lib/veltrix-kit/platform/glass-paint.ts`, mirrored
  // as numbers in `LOCK_GLASS`), the CSS copy had one reader left — the window card
  // — and #600 correctly took that away by giving window chrome back to Hyprland.
  // A token nothing reads is a value that drifts from the one on screen.

  // The one hover and press of an icon button on glass or in window chrome — the bar's
  // pills (GLASS_STATE_MIX, painted in Cairo), the window controls Hyalo draws (the same
  // numbers in render/controls.rs) and the kit's icon buttons all show these (owner,
  // 2026-10-06: one hover). White ink on dark, the glass's own dark tint on light.
  const stateInk = isDark ? GLASS_SPECULAR : GLASS_TINT.dark
  const stateRgb = [stateInk.r, stateInk.g, stateInk.b].map((v) => Math.round(v * 255)).join(", ")
  const stateMix = (m: { dark: number, light: number }) => (isDark ? m.dark : m.light)

  return [
    `  --veltrix-accent: ${accent};`,
    `  --veltrix-accent-rgb: ${r}, ${g}, ${b};`,
    `  --veltrix-accent-fg: #ffffff;`,
    `  --veltrix-accent-30: rgba(${r}, ${g}, ${b}, 0.3);`,
    `  --veltrix-accent-10: rgba(${r}, ${g}, ${b}, 0.1);`,
    `  --veltrix-bg: rgba(${bg}, ${bgAlpha});`,
    `  --veltrix-surface-back: rgba(${fg}, 0.04);`,
    `  --veltrix-surface: rgba(${fg}, 0.08);`,
    `  --veltrix-surface-hover: rgba(${fg}, 0.12);`,
    `  --veltrix-surface-active: rgba(${fg}, 0.16);`,
    // ── Interaction states ───────────────────────────────────────────────────
    // hover/pressed are MODE-AWARE (--veltrix-surface-hover/-active = rgba(fg,…)):
    // they lighten in dark / darken in light, always moving toward the mode's
    // contrast, so they stay visible on ANY background — including a translucent
    // panel over a dark wallpaper, where a fixed dark "deepen" overlay vanished.
    // Selection is the ONLY place accent enters.
    `  --veltrix-state-selected: rgba(${r}, ${g}, ${b}, ${isDark ? "0.22" : "0.16"});`,
    `  --veltrix-state-hover: rgba(${stateRgb}, ${stateMix(GLASS_STATE_MIX.hover)});`,
    `  --veltrix-state-pressed: rgba(${stateRgb}, ${stateMix(GLASS_STATE_MIX.open)});`,
    `  --veltrix-surface-raised: rgba(${fg}, 0.20);`,
    `  --veltrix-surface-strong: rgba(${fg}, 0.30);`,   // one step above raised, for hover on raised fills
    `  --veltrix-text: ${whiteOrBlack};`,
    // The ramp's alphas live in `TEXT_INK` (glass-legibility.ts), which is also what the
    // tooltips' floors are checked against — so the tiers held to a target are the tiers
    // on screen by construction, not a copy that can drift.
    `  --veltrix-text-secondary: rgba(${fg}, ${ink.secondary});`,
    `  --veltrix-text-dim: rgba(${fg}, ${ink.dim});`,
    `  --veltrix-text-disabled: rgba(${fg}, 0.3);`,
    // The switch thumb. WHITE in both modes, deliberately: it is the moving part
    // of a control whose track goes accent when on, and it has to stay legible
    // against both the accent and the off-track. It is emitted here rather than
    // left in the shell's static block because the switch rules moved to the KIT
    // on 2026-09-20 — every bundle that uses `VeltrixToggleRow` now paints with it.
    `  --veltrix-thumb: #ffffff;`,
    // What is ON in the Control Center (a capsule's icon circle; the 1×1 and the gauge are
    // Cairo's, `ON_WHITE` in tokens.ts): white in both modes, its icon in the accent.
    `  --veltrix-on: #ffffff;`,
    `  --veltrix-danger: ${DANGER_HEX};`,
    `  --veltrix-danger-rgb: ${hexToRgb(DANGER_HEX)};`,
    `  --veltrix-warning: ${WARNING_HEX};`,
    `  --veltrix-popover-bg: rgba(${pbR}, ${pbG}, ${pbB}, ${popoverAlpha});`,
    `  --veltrix-popover-border: ${popoverBorder};`,
    `  --veltrix-shadow-sm: ${sh.sm};`,
    `  --veltrix-shadow-md: ${sh.md};`,
    ...macMaterialVars(config, isDark),
  ]
}

export function generateTokensCss(config: VeltrixThemeConfig, isDark: boolean): string {
  return generateTokenHeader(config, isDark)
}

/**
 * Scoped token sets — `generateSkinFlipScope` in `ui/shell/core/VeltrixTheme.ts`, the
 * full `--veltrix-*` family a surface wears while its skin differs from the shell's (one that
 * follows the system mode: common/ShellGlass.ts). (Until 2026-09-29 the shell PIN used the same scope, `generateChromeTokenScope`;
 * the pin is gone, #676, and the lessons below are why the scope is shaped as it is.)
 *
 * Scope = every toplevel of the shell skin, listed in `CHROME_SCOPE_WINDOWS`.
 * `window#veltrix-bar` hosts the bar content AND the floating overlays that are
 * still children of its `Gtk.Overlay` (CC/NC/Prism/system menu/overview/expansion
 * panel); the dock, the Activity Island and the app grid are each their own
 * toplevel. App-mode windows — Settings (`veltrix-settings-window`) and About
 * (`veltrix-about`) — are SEPARATE toplevels, deliberately NOT in the scope, so
 * they keep the system mode like any third-party app. Nothing else has to be
 * mirrored: the icons are symbolic and follow `--veltrix-text`, which this scope
 * already redefines.
 *
 * ⚠️ THIS LIST IS A COUPLING TO WHICH SURFACES EXIST, AND IT HAS BEEN WRONG
 * BEFORE. It said "bar and dock" from the days when the island and the app grid
 * were children of the bar's window. Both later moved out to their own surfaces
 * (island 2026-07-26, app grid 2026-08-09) and neither was added here, so from
 * then until 2026-08-24 a user who pinned the shell to Dark on a Light system —
 * or the reverse — got a bar and a dock that obeyed and an island and an app grid
 * that did not: wrong tokens AND uninverted icons. The doc comment even claimed
 * the app grid was "scoped separately", which was never true.
 *
 * The same move broke `blur_popups` for the island in the same way (see
 * `config/hypr/hyprland.lua`). A surface leaving the bar's window silently leaves
 * everything that was scoped to the bar's window, which is why
 * `scripts/ci/chrome-scope-check.mjs` now compares this list against the
 * namespaces that actually exist.
 *
 * The selector must hit every DESCENDANT directly (`window#veltrix-bar *`), not
 * just the container: GTK4 custom properties don't inherit reliably, and the
 * global `* { --veltrix-* }` block matches every node directly — so a bare
 * `window#veltrix-bar { --veltrix-* }` only overrides the container itself and the
 * children keep the global value (glass flipped but text stayed). An id-qualified
 * universal beats `*` on specificity.
 */
