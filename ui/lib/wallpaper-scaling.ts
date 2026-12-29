// Wallpaper scaling geometry — the ONE place that decides how an image of
// one aspect meets a monitor of another. Pure math, no imports: the shell
// (awww arguments + fitted composites), Settings (the preview frame), the
// lockscreen (its own Cairo paint) and the headless probe all drive this
// same code, so the preview crop IS the desktop crop, per monitor.
//
// The bug this replaces (owner, 2026-12-28: an added wallpaper came up
// "discaled" — stretched): nothing in the tree named a scaling mode at all.
// Every `awww img` call omitted `--resize`, so the desktop silently took
// awww's default; the Settings preview was a fixed 320×180 COVER box
// whatever the monitor; and the gallery decoded its thumbnails with
// preserve-aspect OFF, stretching every non-16:9 image to 16:9 before
// painting it. Bundled wallpapers are all 3840×2160, so none of it showed
// until a wallpaper of a different shape was added.
//
// Modes (Settings → Appearance → Wallpaper → Scaling):
//   fill    cover the output, centre/focal crop, aspect preserved (DEFAULT)
//   fit     whole image inside the output, aspect preserved, letterbox over
//           a blurred copy of itself (solid where a blur cannot be made)
//   stretch fill the output exactly, aspect NOT preserved — explicit only
//   centre  native pixel size, centred (cropped if larger, letterboxed
//           over the solid backdrop if smaller)
//   tile    native pixel size, repeated from the top-left
//
// `focal` is the point of the image (0..1 × 0..1) the crop centres on in
// fill mode; dragging the Settings preview moves it. It is clamped so the
// crop window never leaves the image.

export type WallpaperFitMode = "fill" | "fit" | "stretch" | "centre" | "tile"

export const WALLPAPER_FIT_MODES: readonly WallpaperFitMode[] =
    ["fill", "fit", "stretch", "centre", "tile"]

export const DEFAULT_WALLPAPER_FIT: WallpaperFitMode = "fill"

export interface WallpaperFocal { x: number; y: number }
export const CENTRE_FOCAL: WallpaperFocal = { x: 0.5, y: 0.5 }

export function isWallpaperFitMode(v: unknown): v is WallpaperFitMode {
    return typeof v === "string" && (WALLPAPER_FIT_MODES as readonly string[]).includes(v)
}

export function normalizeFitMode(v: unknown): WallpaperFitMode {
    return isWallpaperFitMode(v) ? v : DEFAULT_WALLPAPER_FIT
}

export function normalizeFocal(v: unknown): WallpaperFocal {
    const f = (v ?? {}) as Partial<WallpaperFocal>
    const clamp01 = (n: unknown) =>
        typeof n === "number" && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5
    return { x: clamp01(f.x), y: clamp01(f.y) }
}

/** The awww `--resize` value for a mode. awww has no tile: tile (and the
 *  exact-focal / blurred-backdrop cases) go through a fitted composite
 *  rendered per output — see WallpaperManager — and this is only the
 *  fallback when no composite could be made. */
export function awwwResizeArg(mode: WallpaperFitMode): string {
    switch (mode) {
        case "fill": return "crop"
        case "fit": return "fit"
        case "stretch": return "stretch"
        case "centre": return "no"
        case "tile": return "no"
    }
}

/** Nearest of awww's nine `--crop-gravity` anchors for a focal point. The
 *  exact focal is honoured by the fitted composite; gravity is what the
 *  boot path (hyprland.lua, no compositor-side rendering) and animated
 *  images (which must not be flattened to a still) can express. */
export function cropGravity(focal: WallpaperFocal): string {
    const col = focal.x < 1 / 3 ? "left" : focal.x > 2 / 3 ? "right" : ""
    const row = focal.y < 1 / 3 ? "top" : focal.y > 2 / 3 ? "bottom" : ""
    if (!row && !col) return "center"
    if (!row) return col
    if (!col) return row
    return `${row}-${col}`
}

/** Solid letterbox colour (awww `--fill-color`, RRGGBB): obsidian, the
 *  desktop's own background tone — never awww's pure-black default, which
 *  reads as a hole beside the glass. */
export const WALLPAPER_FILL_COLOR = "09090b"

export interface WallpaperGeometry {
    mode: WallpaperFitMode
    /** Output-space scale applied to the image. Equal on both axes for
     *  every mode except stretch — that equality IS "no distortion". */
    scaleX: number
    scaleY: number
    /** Size the (single) image is drawn at, in output pixels. For tile
     *  this is one tile. */
    drawW: number
    drawH: number
    /** Top-left of the drawn image in output pixels (negative when the
     *  image overflows and is cropped). Tile: always 0,0. */
    offsetX: number
    offsetY: number
    /** The visible window of the SOURCE image, in source pixels. For fit /
     *  centre-smaller / tile this is the whole image; for fill it is the
     *  focal crop the preview must show. */
    crop: { x: number; y: number; w: number; h: number }
    /** What shows where the image does not cover the output. */
    backdrop: "none" | "blur" | "solid"
    /** Tile grid (tile mode only; 1×1 otherwise). */
    tilesX: number
    tilesY: number
}

/**
 * Geometry for painting an `imgW×imgH` image onto an `outW×outH` output.
 * Called once PER OUTPUT with that output's own size — a 16:9 TV and a
 * portrait second monitor each get their own crop of the same image, and
 * neither is distorted. Degenerate sizes fall back to a 1×1 identity so a
 * caller mid-hotplug paints something sane instead of NaNs.
 */
export function wallpaperGeometry(
    mode: WallpaperFitMode,
    imgW: number, imgH: number,
    outW: number, outH: number,
    focal: WallpaperFocal = CENTRE_FOCAL,
): WallpaperGeometry {
    const iw = Math.max(1, imgW), ih = Math.max(1, imgH)
    const ow = Math.max(1, outW), oh = Math.max(1, outH)
    const f = normalizeFocal(focal)
    const whole = { x: 0, y: 0, w: iw, h: ih }

    switch (mode) {
        case "stretch": {
            const scaleX = ow / iw, scaleY = oh / ih
            return { mode, scaleX, scaleY, drawW: ow, drawH: oh, offsetX: 0, offsetY: 0,
                     crop: whole, backdrop: "none", tilesX: 1, tilesY: 1 }
        }
        case "fit": {
            const s = Math.min(ow / iw, oh / ih)
            const drawW = iw * s, drawH = ih * s
            return { mode, scaleX: s, scaleY: s, drawW, drawH,
                     offsetX: (ow - drawW) / 2, offsetY: (oh - drawH) / 2,
                     crop: whole, backdrop: "blur", tilesX: 1, tilesY: 1 }
        }
        case "centre": {
            const offsetX = (ow - iw) / 2, offsetY = (oh - ih) / 2
            // Larger than the output: the visible source window is the
            // centred output-sized piece. Smaller: whole image, letterbox.
            const crop = {
                x: Math.max(0, -offsetX), y: Math.max(0, -offsetY),
                w: Math.min(iw, ow), h: Math.min(ih, oh),
            }
            return { mode, scaleX: 1, scaleY: 1, drawW: iw, drawH: ih, offsetX, offsetY,
                     crop, backdrop: iw >= ow && ih >= oh ? "none" : "solid",
                     tilesX: 1, tilesY: 1 }
        }
        case "tile": {
            return { mode, scaleX: 1, scaleY: 1, drawW: iw, drawH: ih, offsetX: 0, offsetY: 0,
                     crop: whole, backdrop: "none",
                     tilesX: Math.ceil(ow / iw), tilesY: Math.ceil(oh / ih) }
        }
        case "fill":
        default: {
            const s = Math.max(ow / iw, oh / ih)
            const drawW = iw * s, drawH = ih * s
            // Crop window in source pixels, centred on the focal point and
            // clamped inside the image; offsets derive from it so the
            // painted image and the reported crop can never disagree.
            const cropW = Math.min(iw, ow / s), cropH = Math.min(ih, oh / s)
            const cropX = Math.min(iw - cropW, Math.max(0, f.x * iw - cropW / 2))
            const cropY = Math.min(ih - cropH, Math.max(0, f.y * ih - cropH / 2))
            return { mode: "fill", scaleX: s, scaleY: s, drawW, drawH,
                     offsetX: -cropX * s, offsetY: -cropY * s,
                     crop: { x: cropX, y: cropY, w: cropW, h: cropH },
                     backdrop: "none", tilesX: 1, tilesY: 1 }
        }
    }
}

/** Does this mode/focal need a per-output fitted composite to be exact on
 *  the desktop (awww cannot express it), as opposed to a native awww mode?
 *  Animated images are exempt at the call site: flattening a GIF to a
 *  still to honour a focal point would trade motion for framing. */
export function needsFittedComposite(mode: WallpaperFitMode, focal: WallpaperFocal): boolean {
    if (mode === "tile" || mode === "fit") return true   // tile grid / blurred backdrop
    if (mode === "fill") {
        const f = normalizeFocal(focal)
        return Math.abs(f.x - 0.5) > 0.001 || Math.abs(f.y - 0.5) > 0.001
    }
    return false
}
