#!/usr/bin/env node
// material-probe.mjs — Settings → Appearance → Material, held to its numbers.
//
//   node --experimental-strip-types scripts/dev/material-probe.mjs [--json]
//
// Runs the REAL token engine (ui/lib/veltrix-kit/platform/theme-tokens.ts) and
// the REAL legibility model (glass-legibility.ts) under plain node, with the
// same gi:// stub loader scripts/export-tokens.mjs uses. Proves:
//   · contrast of primary/secondary text per material over pure white (dark
//     skin) and pure black (light skin) — frosted and solid clear 4.5:1,
//     glass/liquid are the shipped look and honestly do not;
//   · glass is byte-for-byte the pre-choice material (floors, frost, mac alphas);
//   · live switch: one config object, material mutated, token vars change —
//     no restart, no second config (what ThemeManager.applyGlass does);
//   · reduce transparency wins over every choice, Liquid included;
//   · auto resolves by wallpaper luminance with hysteresis;
//   · window opacity: solid opaque, frosted floored, liquid/glass untouched.
// --json also prints the spec rows the screenshot specimen renders from, so
// the picture and the product cannot disagree. Exits non-zero on any failure.
import { register } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const kit = join(repo, "ui/lib/veltrix-kit")

register("data:text/javascript," + encodeURIComponent(`
    import { existsSync } from "node:fs"
    import { fileURLToPath } from "node:url"
    export async function resolve(spec, ctx, next) {
        if (spec.startsWith("gi://"))
            return { url: "data:text/javascript,export default {}", shortCircuit: true }
        if (/^\\.\\.?\\//.test(spec) && !/\\.[cm]?[jt]s$/.test(spec) && ctx.parentURL?.startsWith("file:")) {
            const u = new URL(spec + ".ts", ctx.parentURL)
            if (existsSync(fileURLToPath(u))) return { url: u.href, shortCircuit: true }
        }
        return next(spec, ctx)
    }`))

const engine = await import(pathToFileURL(join(kit, "platform/theme-tokens.ts")).href)
const leg = await import(pathToFileURL(join(kit, "platform/glass-legibility.ts")).href)
const { MATERIALS, DEFAULT_CONFIG, withGlass, veltrixVars, resolveAutoMaterial } = engine

let failures = 0
const check = (ok, what) => {
    if (ok) console.log(`ok    ${what}`)
    else { failures++; console.log(`FAIL  ${what}`) }
}
const cfg = (patch) => withGlass({ ...DEFAULT_CONFIG, ...patch })

// ── Contrast: the numbers the choice exists for ──────────────────────────────
console.log("\ncontrast (primary / secondary text):")
const table = {}
for (const material of ["liquid", "glass", "frosted", "solid"]) {
    const c = cfg({ material })
    leg.setGlassFrost(c.glassFrost)
    const row = {}
    for (const role of ["bar", "overlay", "dock"]) {
        const alpha = c[`${role}Opacity`]
        row[role] = {
            alpha,
            darkOverWhite: leg.tierContrast({ r: 1, g: 1, b: 1 }, true, alpha, "primary"),
            darkOverWhiteSecondary: leg.tierContrast({ r: 1, g: 1, b: 1 }, true, alpha, "secondary"),
            lightOverBlack: leg.tierContrast({ r: 0, g: 0, b: 0 }, false, alpha, "primary"),
        }
    }
    table[material] = row
    const f = (v) => v.toFixed(2)
    console.log(`  ${material.padEnd(8)} bar α${row.bar.alpha.toFixed(2)}  white-bg ${f(row.bar.darkOverWhite)}/${f(row.bar.darkOverWhiteSecondary)}:1`
        + `   overlay α${row.overlay.alpha.toFixed(2)}  white-bg ${f(row.overlay.darkOverWhite)}/${f(row.overlay.darkOverWhiteSecondary)}:1`
        + `   light-skin black-bg bar ${f(row.bar.lightOverBlack)}:1`)
}
check(table.frosted.bar.darkOverWhite >= 4.5 && table.frosted.overlay.darkOverWhite >= 4.5,
    "frosted: primary text ≥4.5:1 over pure white (dark skin)")
check(table.frosted.bar.lightOverBlack >= 4.5, "frosted: primary text ≥4.5:1 over pure black (light skin)")
check(table.solid.bar.darkOverWhite >= 7 && table.solid.bar.lightOverBlack >= 7,
    "solid: primary text ≥7:1 over either extreme")
check(table.glass.bar.darkOverWhite < 4.5,
    "glass over white is honestly below 4.5:1 — that is the bug frosted/auto exist for")

// ── Glass is the shipped material, unchanged ─────────────────────────────────
check(DEFAULT_CONFIG.material === "glass" && DEFAULT_CONFIG.materialEffective === "glass",
    "default material is glass")
check(MATERIALS.glass.floors.bar === 0.32 && MATERIALS.glass.floors.overlay === 0.36
    && MATERIALS.glass.floors.dock === 0.24 && MATERIALS.glass.frost === 0.04
    && MATERIALS.glass.macAlpha.panel === 0.72 && MATERIALS.glass.macAlpha.menubar === 0.58,
    "glass row = pre-choice floors/frost/mac alphas")
check(MATERIALS.liquid.specular > MATERIALS.glass.specular
    && MATERIALS.liquid.edge.width > MATERIALS.glass.edge.width
    && MATERIALS.liquid.refraction > 1 && MATERIALS.liquid.sheen > 0,
    "liquid: specular, edge reach, refraction and sheen all above glass")

// ── Live switch: one config, mutated, tokens move ────────────────────────────
{
    const c = cfg({ material: "glass" })
    const before = veltrixVars(c, true).join("\n")
    const panelBefore = before.match(/--mac-material-panel: ([^;]+);/)[1]
    c.material = "frosted"; withGlass(c)
    const after = veltrixVars(c, true).join("\n")
    const panelAfter = after.match(/--mac-material-panel: ([^;]+);/)[1]
    check(c.materialEffective === "frosted" && c.barOpacity === 0.72 && panelBefore !== panelAfter,
        `live switch glass→frosted on one config: bar α0.32→${c.barOpacity}, panel ${panelBefore} → ${panelAfter}`)
    c.material = "liquid"; withGlass(c)
    const liquid = veltrixVars(c, true).join("\n")
    check(/--mac-liquid-sheen: linear-gradient\(to bottom, rgba\(210, 232, 255, 0\.200\)/.test(liquid),
        "live switch →liquid: sheen gradient carries real alpha")
    check(/--mac-liquid-sheen: linear-gradient\(to bottom, rgba\(210, 232, 255, 0\.000\)/.test(after),
        "frosted: sheen is a gradient of nothing")
}

// ── Reduce transparency wins ─────────────────────────────────────────────────
for (const material of ["liquid", "glass", "frosted", "solid", "auto"]) {
    const c = cfg({ material, reduceTransparency: true, wallpaperLuminance: 0.9 })
    check(c.materialEffective === "solid" && c.barOpacity === 1 && c.windowOpacity === 1,
        `reduce transparency + ${material} → solid`)
}

// ── Auto: luminance + hysteresis ─────────────────────────────────────────────
check(cfg({ material: "auto", wallpaperLuminance: 0.95 }).materialEffective === "frosted",
    "auto over a white wallpaper (lum 0.95) → frosted")
check(cfg({ material: "auto", wallpaperLuminance: 0.05 }).materialEffective === "glass",
    "auto over a dark wallpaper (lum 0.05) → glass")
check(resolveAutoMaterial(0.35, "frosted") === "frosted" && resolveAutoMaterial(0.35, "glass") === "glass",
    "auto between thresholds keeps the current material (hysteresis)")
check(cfg({ material: "auto", materialEffective: "frosted", wallpaperLuminance: null }).materialEffective === "frosted",
    "auto with no sample (an app) keeps the served effective material")

// ── Window opacity ───────────────────────────────────────────────────────────
check(cfg({ material: "solid", windowBackground: "translucent" }).windowOpacity === 1,
    "solid windows are opaque whatever the window choice")
check(cfg({ material: "frosted", windowBackground: "translucent" }).windowOpacity === 0.92,
    "frosted floors window opacity at 0.92")
check(cfg({ material: "liquid", windowBackground: "translucent" }).windowOpacity === 0.78
    && cfg({ material: "glass", windowBackground: "translucent" }).windowOpacity === 0.78,
    "liquid/glass leave the window choice untouched")

console.log(failures ? `\n${failures} FAILURE(S)` : "\nmaterial-probe: all ok")
if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ materials: MATERIALS, contrast: table }, null, 1))
}
process.exit(failures ? 1 : 0)
