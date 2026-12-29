import GLib from "gi://GLib"
import {
  normalizeFitMode, normalizeFocal,
  type WallpaperFitMode, type WallpaperFocal,
} from "./wallpaper-scaling"
import { isAnimatedWallpaper } from "./animated-wallpaper"

export { isAnimatedWallpaper }

// Wallpaper resolution shared by the shell, greeter and lockscreen bundles.
//
// The user's wallpaper state lives in ~/.config/veltrix/wallpaper (JSON),
// written by the shell's WallpaperManager. Today there is one global
// wallpaper; the schema reserves an optional `surfaces` block so Settings can
// later assign independent wallpapers per surface without a migration:
//
//   {
//     "path": "/home/user/Pictures/foo.jpg",   // global (desktop) wallpaper
//     "transition": "fade",                     // awww transition (shell-only)
//     "fit": "fill",                            // scaling mode (wallpaper-scaling.ts)
//     "focal": { "x": 0.5, "y": 0.5 },          // fill-mode crop focal point
//     "fitByPath": { "/path": { "fit": "fit", "focal": {…} } },  // per-wallpaper
//     "surfaces": {                             // optional per-surface overrides
//       "lockscreen": { "path": "…" },
//       "greeter":    { "path": "…" }
//     }
//   }
//
// Resolution order for a surface: its override → global path → system
// default. Every step is existence-checked, so a dangling path (deleted
// image, unmounted drive) falls through to the next instead of going blank.
//
// Note the split of painters: the shell and the greeter paint the wallpaper
// with awww in the compositor (see hyprland.lua / hyprland-greeter.lua, both
// with their own fallback to DEFAULT_WALLPAPER), while the lockscreen must
// paint its own copy — the session-lock protocol covers every other surface,
// so awww's output is never visible behind it.
//
// SERIALIZATION CONSTRAINT for whoever implements `surfaces`: hyprland.lua's
// readWallpaperCfg() pattern-matches the FIRST `"path"` key in the raw file, so
// the top-level `path` must stay serialized BEFORE any `surfaces` block.
// WallpaperManager._save()'s merge-write (`{...existing, path, transition}`)
// preserves that order today.

export type WallpaperSurface = "shell" | "greeter" | "lockscreen"

export const DEFAULT_WALLPAPER = "/usr/share/veltrix/wallpaper.jpg"
export const DEFAULT_GREETER_WALLPAPER = "/usr/share/veltrix/wallpaper-greeter.jpg"
export const SYSTEM_WALLPAPERS_DIR = "/usr/share/veltrix/wallpapers"

export interface WallpaperConfig {
  path?: string
  transition?: string
  /** Scaling mode: "fill" (default) | "fit" | "stretch" | "centre" | "tile".
   *  The last mode chosen; a wallpaper with its own `fitByPath` entry wins
   *  over it, so framing a portrait photo as Fit does not reframe every
   *  bundled landscape after it. */
  fit?: string
  /** Fill-mode crop focal point (0..1), companion to `fit`. */
  focal?: Partial<WallpaperFocal>
  /** Per-wallpaper scaling overrides, keyed by absolute path. */
  fitByPath?: Record<string, { fit?: string; focal?: Partial<WallpaperFocal> }>
  /** True when `path` is a moving wallpaper (MP4/WebM/GIF). The shell's
   *  animated surface plays it; every other surface paints `staticFrame`. */
  animated?: boolean
  /** Representative still extracted from an animated wallpaper (cached per
   *  file hash by core/AnimatedWallpaper.ts). This is the contract the
   *  greeter, the lockscreen and the depth-effect segmentation consume —
   *  they never decode video. Serialized AFTER `path` (see header). */
  staticFrame?: string
  /** Moving-wallpaper performance caps (see ui/lib/animated-wallpaper.ts). */
  animatedFps?: number
  animatedMaxHeight?: number
  /** Rotation mode: "off" | "hourly" | "unlock" | "shuffle" (default "off"). */
  rotation?: string
  /** Index of the last wallpaper a sequential rotation played (-1 = none yet). */
  rotationIndex?: number
  surfaces?: Partial<Record<WallpaperSurface, { path?: string }>>
}

export { nextRotationPath } from "./wallpaper-rotation"

// `homeDir` is for callers running as a DIFFERENT user than the one whose
// wallpaper they want (the greeter runs as the `greeter` system user). In-
// session callers (shell, lockscreen) omit it and get their own config dir.
export function readWallpaperConfig(homeDir?: string): WallpaperConfig {
  const file = homeDir
    ? `${homeDir}/.config/veltrix/wallpaper`
    : `${GLib.get_user_config_dir()}/veltrix/wallpaper`
  try {
    const [ok, data] = GLib.file_get_contents(file)
    if (!ok) return {}
    return JSON.parse(new TextDecoder().decode(data as Uint8Array)) as WallpaperConfig
  } catch {
    return {}
  }
}

function usable(path: string | undefined | null): path is string {
  return !!path && GLib.file_test(path, GLib.FileTest.EXISTS)
}

/** Absolute path of the STILL image a surface should paint, or null if
 *  nothing usable exists on disk (not even the system default).
 *
 *  An animated wallpaper resolves to its extracted `staticFrame` on EVERY
 *  surface, shell included: the moving picture is owned by the shell's
 *  animated layer-shell surface, while awww (the underlay), the greeter, the
 *  lockscreen, depth-effect segmentation and every thumbnail consumer paint
 *  stills. Returning the video path here would hand an MP4 to gdk-pixbuf. */
export function resolveWallpaper(surface: WallpaperSurface, homeDir?: string): string | null {
  const cfg = readWallpaperConfig(homeDir)
  const override = cfg.surfaces?.[surface]?.path
  if (usable(override) && !isAnimatedWallpaper(override)) return override
  if (surface === "greeter" && usable(DEFAULT_GREETER_WALLPAPER)) return DEFAULT_GREETER_WALLPAPER
  if (cfg.animated || isAnimatedWallpaper(cfg.path)) {
    if (usable(cfg.staticFrame)) return cfg.staticFrame
    // Animated but its frame is gone (cache cleared): fall through to the
    // default still rather than painting a video file as an image. The
    // shell re-extracts the frame on next start (AnimatedWallpaper.prepare).
  } else if (usable(cfg.path)) return cfg.path
  if (usable(DEFAULT_WALLPAPER)) return DEFAULT_WALLPAPER
  return null
}

/**
 * Returns a list of all bundled/system wallpaper paths available offline.
 */
export function getBundledWallpapers(): string[] {
  const dirs: string[] = []

  // In dev mode, check repo's defaults/wallpaper first
  const devMarker = `${GLib.get_home_dir()}/.config/veltrix/.dev`
  try {
    const [devOk, devBytes] = GLib.file_get_contents(devMarker)
    if (devOk) {
      const repoDir = new TextDecoder().decode(devBytes).trim()
      dirs.push(`${repoDir}/defaults/wallpaper`)
    }
  } catch {}

  dirs.push(SYSTEM_WALLPAPERS_DIR)

  const results: string[] = []
  const seen = new Set<string>()

  for (const dir of dirs) {
    if (!GLib.file_test(dir, GLib.FileTest.IS_DIR)) continue
    try {
      const d = GLib.Dir.open(dir, 0)
      let name: string | null
      while ((name = d.read_name()) !== null) {
        if (name.endsWith(".jpg") || name.endsWith(".png") || name.endsWith(".webp") || name.endsWith(".avif")) {
          // Filter out symlinks/duplicates by filename
          if (!seen.has(name)) {
            seen.add(name)
            results.push(`${dir}/${name}`)
          }
        }
      }
      d.close()
    } catch {}
  }

  // Ensure default canonical wallpaper is always present if directory reading was empty
  if (results.length === 0 && usable(DEFAULT_WALLPAPER)) {
    results.push(DEFAULT_WALLPAPER)
  }

  return results.sort((a, b) => {
    const aName = a.split("/").pop() || ""
    const bName = b.split("/").pop() || ""
    if (aName === "wallpaper.jpg") return -1
    if (bName === "wallpaper.jpg") return 1
    return aName.localeCompare(bName)
  })
}

/** The scaling that applies to `path`: its per-wallpaper override, else the
 *  last-chosen global mode, else Fill/centre. Every painter (desktop via
 *  WallpaperManager, Settings preview, lockscreen) resolves through here so
 *  they cannot disagree about how the same image is framed. */
export function resolveWallpaperScaling(
  path: string | null | undefined,
  homeDir?: string,
): { fit: WallpaperFitMode; focal: WallpaperFocal } {
  const cfg = readWallpaperConfig(homeDir)
  const own = path ? cfg.fitByPath?.[path] : undefined
  return {
    fit: normalizeFitMode(own?.fit ?? cfg.fit),
    focal: normalizeFocal(own?.focal ?? cfg.focal),
  }
}
