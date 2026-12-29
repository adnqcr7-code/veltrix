// wallpaper-scaling-probe — Fill/Fit/Stretch/Centre/Tile geometry must
// never distort (except Stretch, chosen explicitly), on any monitor.
//
//   ./scripts/bundle.sh --js scripts/dev/wallpaper-scaling-probe.ts /tmp/wp-probe.js \
//     && gjs -m /tmp/wp-probe.js
//   (or bundle with esbuild and run under node — the module is pure)
//
// Portrait (phone photo), ultrawide and square images against a 16:9 TV
// and a portrait second monitor: scaleX must equal scaleY for every mode
// but stretch, Fill's crop must have the OUTPUT's aspect and stay inside
// the image at any focal point, Fit must contain the whole image, Centre
// must be native size, Tile must cover with whole native tiles.

import {
    wallpaperGeometry, awwwResizeArg, cropGravity, needsFittedComposite,
    normalizeFitMode, normalizeFocal, WALLPAPER_FIT_MODES,
    type WallpaperFitMode,
} from "../../ui/lib/wallpaper-scaling"

let failures = 0
function check(cond: boolean, label: string) {
    if (!cond) { failures++; console.log(`FAIL ${label}`) }
}
const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps

const IMAGES: [string, number, number][] = [
    ["portrait 1080x1920", 1080, 1920],
    ["ultrawide 3440x1440", 3440, 1440],
    ["square 2000x2000", 2000, 2000],
    ["navy-silk 3840x2160", 3840, 2160],
    ["small 320x240", 320, 240],
]
const OUTPUTS: [string, number, number][] = [
    ["TV 1920x1080", 1920, 1080],
    ["portrait 1080x1920", 1080, 1920],
    ["ultrawide 3440x1440", 3440, 1440],
]
const FOCALS = [{ x: 0.5, y: 0.5 }, { x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0.2, y: 0.85 }]

for (const [iname, iw, ih] of IMAGES)
    for (const [oname, ow, oh] of OUTPUTS)
        for (const mode of WALLPAPER_FIT_MODES)
            for (const focal of FOCALS) {
                const g = wallpaperGeometry(mode, iw, ih, ow, oh, focal)
                const at = `${iname} on ${oname} ${mode} focal(${focal.x},${focal.y})`
                if (mode !== "stretch")
                    check(near(g.scaleX, g.scaleY, 1e-9), `${at}: scaleX ${g.scaleX} != scaleY ${g.scaleY} (distortion)`)
                check(g.crop.x >= -1e-9 && g.crop.y >= -1e-9
                    && g.crop.x + g.crop.w <= iw + 1e-6 && g.crop.y + g.crop.h <= ih + 1e-6,
                    `${at}: crop escapes image ${JSON.stringify(g.crop)}`)
                if (mode === "fill") {
                    check(near(g.crop.w / g.crop.h, ow / oh, 1e-9), `${at}: crop aspect != output aspect`)
                    check(g.drawW >= ow - 1e-6 && g.drawH >= oh - 1e-6, `${at}: fill does not cover`)
                    check(g.offsetX <= 1e-9 && g.offsetY <= 1e-9
                        && g.offsetX + g.drawW >= ow - 1e-6 && g.offsetY + g.drawH >= oh - 1e-6,
                        `${at}: fill leaves a gap`)
                    check(g.backdrop === "none", `${at}: fill backdrop`)
                }
                if (mode === "fit") {
                    check(g.drawW <= ow + 1e-6 && g.drawH <= oh + 1e-6, `${at}: fit overflows`)
                    check(near(g.drawW, ow, 1e-6) || near(g.drawH, oh, 1e-6), `${at}: fit touches no edge`)
                    check(g.crop.w === iw && g.crop.h === ih, `${at}: fit crops`)
                    check(g.backdrop === "blur", `${at}: fit backdrop`)
                }
                if (mode === "stretch")
                    check(g.drawW === ow && g.drawH === oh, `${at}: stretch not exact`)
                if (mode === "centre") {
                    check(g.scaleX === 1 && g.drawW === iw && g.drawH === ih, `${at}: centre not native`)
                    check(near(g.offsetX, (ow - iw) / 2) && near(g.offsetY, (oh - ih) / 2), `${at}: centre offset`)
                }
                if (mode === "tile") {
                    check(g.scaleX === 1 && g.drawW === iw, `${at}: tile not native`)
                    check(g.tilesX * iw >= ow && g.tilesY * ih >= oh, `${at}: tile does not cover`)
                    check((g.tilesX - 1) * iw < ow && (g.tilesY - 1) * ih < oh, `${at}: tile over-tiles`)
                }
            }

// Headline numbers (printed for the report): portrait on the 16:9 TV.
const p = wallpaperGeometry("fill", 1080, 1920, 1920, 1080)
console.log(`portrait 1080x1920 fill on 1920x1080: scale=${p.scaleX.toFixed(4)} (x=y) `
    + `crop=${Math.round(p.crop.w)}x${Math.round(p.crop.h)}@${Math.round(p.crop.x)},${Math.round(p.crop.y)} `
    + `drawn=${Math.round(p.drawW)}x${Math.round(p.drawH)} offset=${Math.round(p.offsetX)},${Math.round(p.offsetY)}`)
const u = wallpaperGeometry("fill", 3440, 1440, 1920, 1080)
console.log(`ultrawide 3440x1440 fill on 1920x1080: scale=${u.scaleX.toFixed(4)} crop=${Math.round(u.crop.w)}x${Math.round(u.crop.h)}@${Math.round(u.crop.x)},${Math.round(u.crop.y)}`)
const sq = wallpaperGeometry("fit", 2000, 2000, 1920, 1080)
console.log(`square 2000x2000 fit on 1920x1080: scale=${sq.scaleX.toFixed(4)} drawn=${Math.round(sq.drawW)}x${Math.round(sq.drawH)} offset=${Math.round(sq.offsetX)},${Math.round(sq.offsetY)} backdrop=${sq.backdrop}`)
const f2 = wallpaperGeometry("fill", 1080, 1920, 1080, 1920)
console.log(`portrait on portrait monitor: scale=${f2.scaleX} crop=${f2.crop.w}x${f2.crop.h} (whole image, no crop)`)

// Focal extremes clamp inside the image; centre focal is the centre crop.
const top = wallpaperGeometry("fill", 1080, 1920, 1920, 1080, { x: 0.5, y: 0 })
const bottom = wallpaperGeometry("fill", 1080, 1920, 1920, 1080, { x: 0.5, y: 1 })
check(top.crop.y === 0, "focal top crops from y=0")
check(near(bottom.crop.y + bottom.crop.h, 1920), "focal bottom crops to image end")
check(near(p.crop.y, (1920 - p.crop.h) / 2), "centre focal is centre crop")

// awww mapping + composite decisions + normalization.
check(awwwResizeArg("fill") === "crop" && awwwResizeArg("fit") === "fit"
    && awwwResizeArg("stretch") === "stretch" && awwwResizeArg("centre") === "no"
    && awwwResizeArg("tile") === "no", "awww resize mapping")
check(cropGravity({ x: 0.5, y: 0.5 }) === "center" && cropGravity({ x: 0, y: 0 }) === "top-left"
    && cropGravity({ x: 1, y: 0.5 }) === "right", "crop gravity")
check(needsFittedComposite("tile", { x: 0.5, y: 0.5 })
    && needsFittedComposite("fit", { x: 0.5, y: 0.5 })
    && needsFittedComposite("fill", { x: 0.5, y: 0.2 })
    && !needsFittedComposite("fill", { x: 0.5, y: 0.5 })
    && !needsFittedComposite("stretch", { x: 0, y: 0 })
    && !needsFittedComposite("centre", { x: 0, y: 0 }), "composite decisions")
check(normalizeFitMode("bogus") === "fill" && normalizeFitMode(undefined) === "fill"
    && normalizeFitMode("tile") === "tile", "mode normalization defaults to fill")
check(normalizeFocal({ x: 2, y: -1 }).x === 1 && normalizeFocal(null).y === 0.5, "focal clamp")

// Navy Silk on the TV is unchanged: exact 16:9, scale 0.5, whole image.
const navy = wallpaperGeometry("fill", 3840, 2160, 1920, 1080)
check(navy.scaleX === 0.5 && navy.crop.w === 3840 && navy.crop.h === 2160
    && navy.offsetX === 0 && navy.offsetY === 0, "Navy Silk default unchanged")

console.log(failures === 0
    ? `wallpaper-scaling-probe: OK (${IMAGES.length * OUTPUTS.length * WALLPAPER_FIT_MODES.length * FOCALS.length} geometry cases)`
    : `wallpaper-scaling-probe: ${failures} FAILURE(S)`)
if (failures > 0) throw new Error(`${failures} failures`)
