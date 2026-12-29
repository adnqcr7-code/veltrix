# Veltrix Wallpapers

Default high-resolution wallpaper collection for VELTRIX and Greeter.

## Artist & Source
- **Artist**: [Milad Fakurian](https://unsplash.com/@fakurian)
- **Collection**: 3D Abstract Liquid Glass & Caustics Series
- **Platform**: [Unsplash](https://unsplash.com)

## Licensing
All wallpapers in this directory are distributed under the **[Unsplash License](https://unsplash.com/license)**:
- **Free for commercial and non-commercial use**.
- **No permission needed** from or attributing to the photographer or Unsplash.
- **Modification and redistribution permitted** as part of desktop environments and operating system distributions.

## Recolour note
The default (`wallpaper.jpg` / `wallpaper-midnight.jpg`, same file) is the
Milad Fakurian photo hue-remapped to the cyan house accent (2026-11-12,
piecewise hue map, saturation and value untouched): the violet field became
deep blue and the magenta glow became cyan. Hue check after the recolour:
violet+magenta 0.0% of saturated pixels (was 100%), cyan 9.4%, blue 90.6%.
The original magenta version is the same Unsplash photo, recoverable from
the artist's collection above (original md5 `f16a7e149ee7a5e6264a9fd8c9d1db48`).

## Assets
| Filename | Resolution | Description |
|---|---|---|
| `wallpaper.jpg` | 3840 × 2160 UHD | Default Desktop — Veltrix Slit dark (see Slit set below; supersedes Midnight Cyan Velvet as default) |
| `wallpaper-chroma.jpg` | 3840 × 2160 UHD | Desktop — Chroma Spectrum Flow |
| `wallpaper-emerald.jpg` | 3840 × 2160 UHD | Desktop — Emerald & Teal Wave |
| `wallpaper-midnight.jpg` | 3840 × 2160 UHD | Desktop — Midnight Cyan Velvet (same image as the default) |
| `wallpaper-sunset.jpg` | 3840 × 2160 UHD | Desktop — Liquid Gold & Peach Wave |
| `wallpaper-violet.jpg` | 3840 × 2160 UHD | Desktop — Deep Violet Flow |
| `wallpaper-greeter.jpg` | 3840 × 2160 UHD | Greeter / Login — Liquid Glass Torus Arch |
| `wallpaper-mist.jpg` | 2048 × 1152 | Desktop — Misty Mountains (dark ridges in fog, cyan-lit peak) |
| `wallpaper-forest.jpg` | 2048 × 1152 | Desktop — Dark Forest (pines in fog, faint moonlight) |
| `wallpaper-dune.jpg` | 2048 × 1152 | Desktop — White Dune (flowing silk-white abstract waves) |
| `wallpaper-hex.jpg` | 2048 × 1152 | Desktop — Hexagons (obsidian hex pattern, cyan edges) |
| `wallpaper-storm.jpg` | 2048 × 1152 | Desktop — Storm Sea (black clouds, cyan horizon glow) |
| `wallpaper-lake.jpg` | 2048 × 1152 | Desktop — Night Lake (mountain lake, stars, crescent moon) |

## Celebration wallpapers

| Filename | Resolution | Description |
|---|---|---|
| `wallpaper-new-year.jpg` | 3840 × 2160 UHD | New Year celebration (2026-12-31–2027-01-07) — obsidian gradient, electric-cyan horizon glow, sparse gold/white sparkle |

`wallpaper-new-year.jpg` is procedurally generated in-repo (deterministic,
seed 20270101; no third-party photo): it is the New Year celebration theme's
wallpaper (`ui/shell/core/CelebrationTheme.ts`), swapped in only over the
shipped default inside its window and restored away on expiry. It also sits
in the bundled catalogue like any other wallpaper.

## AI-generated wallpapers (2026-11-14)

`wallpaper-mist.jpg`, `wallpaper-forest.jpg`, `wallpaper-dune.jpg`,
`wallpaper-hex.jpg`, `wallpaper-storm.jpg` and `wallpaper-lake.jpg` were
generated for VELTRIX with an image model (no third-party photo, no
Unsplash license — original generations for this project, dark cinematic
minimalism in the house taste). They ship alongside the Unsplash set above
and are picked up by the same install step (`install.sh` copies
`defaults/wallpaper/*.jpg` to `/usr/share/veltrix/wallpapers/`).

## Veltrix "V-blade" set (2026-12-28, design3 — replaces the design2 Slit set)

Dark + light masters generated with an image model for Veltrix from the
approved design concepts (no photo, no Apple wallpaper/UI/icons; original
generations kept in `screenshots-macos/design3/brand/concept-*.webp`),
checked at full size, upscaled to 3840×2160 with fine grain. One huge V
right of centre: solid luminous blue right blade (`#027CFE` → `#0333BB`),
dark navy left blade (`#0A1E40`), white glowing slit + node, soft wave
floor, calm darker left third for windows. The V point ends above the
dock zone and nothing critical sits at the edges (HDMI overscan-safe).
Graphite/ultra/dusk/emerald are colour grades of the dark master;
`wallpaper-greeter.jpg` is the dark master darkened with a centre scrim
so the login clock/avatar/password stay legible. All 3840×2160.

| Filename | Description |
|---|---|
| `wallpaper-navy-silk.jpg` | **The shipped default** (Adnan pick 2026-12-28) — `wallpaper.jpg` is this image
| `wallpaper-veltrix-light.jpg` | Light counterpart (pale blue planes, navy slit) for light mode |
| `wallpaper-veltrix-graphite.jpg` | Near-black navy, low-light |
| `wallpaper-veltrix-ultra.jpg` | Vivid blue→violet |
| `wallpaper-veltrix-dusk.jpg` | Indigo→plum, warm slit |
| `wallpaper-veltrix-emerald.jpg` | Navy→deep teal-green |

The earlier `wallpaper-macos-*.jpg` mesh-gradient set (generic blobs,
muddy graphite/dusk, no brand geometry) was removed in this pass; nothing
referenced those filenames outside this README (the catalogue scans the
directory). The Unsplash/AI sets above stay for users who picked them; a
user-picked wallpaper is never overridden.
