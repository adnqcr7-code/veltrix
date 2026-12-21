#!/usr/bin/env node
/*
 * soname-deps-check — a shipped binary must never link a library its package
 * does not declare, and every directly-linked library must be declared in
 * soname form ('libfoo.so') so makepkg stamps the ABI version into .PKGINFO.
 *
 * Why: libdisplay-info 0.3->0.4 (Arch, 2026-12-20) removed .so.3 under an
 * installed veltrix-hyalo whose depends named the bare package, satisfied by
 * 0.4. The binary died in the loader, the session bounced silently. With
 * 'libdisplay-info.so' in depends, .PKGINFO carries
 * `depend = libdisplay-info.so=3-64` and pacman holds the breaking upgrade
 * until a rebuild exists.
 *
 * Usage (Arch container, packages built, deps installed):
 *   node scripts/ci/soname-deps-check.mjs <pkg.tar>...
 *   node scripts/ci/soname-deps-check.mjs --self-test   # fixture control
 *
 * For each package: parse .PKGINFO depends, walk ELF files, read DT_NEEDED
 * via readelf, resolve each soname's owner via pacman -Qo, and require the
 * owner inside the declared dependency closure (pactree if present, else
 * declared names only). Direct links additionally require a soname-form
 * depend line. dlopen'd libraries DT_NEEDED cannot see are asserted from
 * DLOPEN_MAP — for veltrix-hyalo only, the package whose Smithay stack
 * dlopens them (asserting them against kit/installer, which ship no
 * compositor, made the gate unpassable). Typelib imports are asserted
 * from TYPELIB_MAP for the desktop package, whose shell imports them.
 * Sibling packages (veltrix etc.) are not installed when this runs, so
 * closure-through-a-sibling proves nothing: every package must declare
 * its own binaries' libraries directly.
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ALLOW = new Set([
  "libc.so.6", "libm.so.6", "libdl.so.2", "libpthread.so.0", "librt.so.1",
  "libgcc_s.so.1", "libstdc++.so.6", "ld-linux-x86-64.so.2",
  "libveltrix-wl.so.0", "libveltrix-auth.so.0",
])
// dlopen'd at runtime (crate in comment): DT_NEEDED is blind to these.
const DLOPEN_MAP = {
  "libEGL.so.1": "libglvnd",          // khronos_api/libloading via smithay
  "libxkbcommon.so.0": "libxkbcommon", // xkbcommon-dl
  "libwayland-client.so.0": "wayland",
  "libfontconfig.so.1": "fontconfig",
}
// gi:// typelib -> owning package, asserted against the desktop package
// (the shell that imports them). Gtk4SessionLock ships with the declared
// gtk4-layer-shell package (verified by hyalo-lock-probe.js).
const TYPELIB_MAP = {
  Gtk4SessionLock: { pkg: "gtk4-layer-shell" }, // ships the typelib (hyalo-lock-probe.js)
  Gtk4LayerShell: { pkg: "gtk4-layer-shell" },
  NM: { pkg: "networkmanager" },
  NMA4: { pkg: "libnma-gtk4" },
  Secret: { pkg: "libsecret" },
  UPowerGlib: { pkg: "upower" },
}

function sh(cmd, args) {
  try { return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }
  catch (e) { return (e.stdout || "") + "" }
}
function parsePkginfo(text) {
  const depends = []
  let pkgname = ""
  for (const line of text.split("\n")) {
    const m = line.match(/^depend = (.+)$/)
    if (m) depends.push(m[1].trim())
    const n = line.match(/^pkgname = (.+)$/)
    if (n) pkgname = n[1].trim()
  }
  return { depends, pkgname }
}
function closure(declared) {
  const names = new Set(declared.map(d => d.split(/[<>=]/)[0]))
  for (const name of [...names]) {
    const out = sh("pactree", ["-l", name])
    for (const line of out.split("\n")) if (line.trim()) names.add(line.trim())
  }
  return names
}
function ownerOf(soname) {
  for (const dir of ["/usr/lib", "/usr/lib64"]) {
    const out = sh("pacman", ["-Qo", `${dir}/${soname}`])
    const m = out.match(/is owned by (\S+) /)
    if (m) return m[1]
  }
  return null
}
function neededSonames(file) {
  const out = sh("readelf", ["-d", file])
  return [...out.matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/g)].map(m => m[1])
}
function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) yield* walk(p)
    else if (e.isFile()) yield p
  }
}
function isElf(file) {
  try {
    const fd = readFileSync(file)
    return fd.length > 4 && fd[0] === 0x7f && fd[1] === 0x45 && fd[2] === 0x4c && fd[3] === 0x46
  } catch { return false }
}

export function checkPackage(pkginfoText, neededByFile, ownerFn, closureFn) {
  const failures = []
  const { depends: declared, pkgname } = parsePkginfo(pkginfoText)
  const declaredNames = new Set(declared.map(d => d.split(/[<>=]/)[0]))
  const sonameForm = new Set(declared.filter(d => d.includes(".so")).map(d => d.split("=")[0]))
  const closed = closureFn(declared)
  for (const [file, sonames] of Object.entries(neededByFile)) {
    for (const soname of sonames) {
      if (ALLOW.has(soname)) continue
      const owner = ownerFn(soname)
      if (!owner) { failures.push(`${file}: ${soname} has no owning package installed`); continue }
      if (!closed.has(owner))
        failures.push(`${file}: links ${soname} (owned by ${owner}) not in declared dependency closure`)
      const base = soname.replace(/\.so\..*$/, ".so")
      if (!sonameForm.has(base) && !sonameForm.has(soname))
        failures.push(`${file}: links ${soname} but depends has no soname form '${base}' (makepkg cannot stamp the ABI)`)
    }
  }
  if (pkgname === "veltrix-hyalo") {
    for (const [soname, pkg] of Object.entries(DLOPEN_MAP)) {
      if (!closed.has(pkg) && !declaredNames.has(pkg))
        failures.push(`dlopen ${soname}: provider ${pkg} not in declared dependency closure`)
    }
  }
  if (pkgname === "veltrix") {
    for (const [typelib, { pkg }] of Object.entries(TYPELIB_MAP)) {
      if (!closed.has(pkg) && !declaredNames.has(pkg))
        failures.push(`typelib ${typelib}: provider ${pkg} not in declared dependency closure`)
    }
  }
  return failures
}

function selfTest() {
  const pkginfo = "pkgname = demo\ndepend = libinput\ndepend = libinput.so=10-64\n"
  const needed = { "usr/bin/demo": ["libc.so.6", "libinput.so.10", "libdisplay-info.so.3"] }
  const owners = { "libinput.so.10": "libinput", "libdisplay-info.so.3": "libdisplay-info" }
  const fails = checkPackage(pkginfo, needed, s => owners[s] || null,
    d => new Set(d.map(x => x.split(/[<>=]/)[0])))
  const caught = fails.some(f => f.includes("libdisplay-info"))
  const clean = checkPackage(
    "pkgname = demo\ndepend = libinput\ndepend = libinput.so=10-64\ndepend = libdisplay-info\ndepend = libdisplay-info.so=3-64\n",
    needed, s => owners[s] || null, d => new Set(d.map(x => x.split(/[<>=]/)[0])))
  // dlopen map binds only the hyalo package; typelib map only the desktop.
  const hyaloMissingDlopen = checkPackage(
    "pkgname = veltrix-hyalo\ndepend = libinput\ndepend = libinput.so=10-64\n",
    {}, s => owners[s] || null, d => new Set(d.map(x => x.split(/[<>=]/)[0])))
  const desktopMissingTypelib = checkPackage(
    "pkgname = veltrix\ndepend = gtk4-layer-shell\n",
    {}, s => owners[s] || null, d => new Set(d.map(x => x.split(/[<>=]/)[0])))
  const scopedOk = hyaloMissingDlopen.some(f => f.includes("dlopen")) &&
    desktopMissingTypelib.some(f => f.includes("typelib")) &&
    !clean.some(f => f.includes("dlopen") || f.includes("typelib"))
  if (!caught || clean.length || !scopedOk) {
    console.error("soname-deps-check self-test FAILED", { fails, clean, hyaloMissingDlopen, desktopMissingTypelib })
    process.exit(1)
  }
  console.log("soname-deps-check self-test ok (missing soname dep caught, declared set clean)")
}

if (process.argv.includes("--self-test")) { selfTest(); process.exit(0) }

const pkgs = process.argv.slice(2)
if (!pkgs.length) { console.error("usage: soname-deps-check.mjs <pkg.tar>... | --self-test"); process.exit(2) }
let failed = false
for (const pkg of pkgs) {
  const dir = mkdtempSync(join(tmpdir(), "soname-check-"))
  try {
    try {
      execFileSync("bsdtar", ["-xf", pkg, "-C", dir], { stdio: ["ignore", "pipe", "pipe"] })
    } catch (e) {
      console.error(`[soname] ${pkg}: cannot extract package (${e.message})`); failed = true; continue
    }
    let pkginfo
    try {
      pkginfo = readFileSync(join(dir, ".PKGINFO"), "utf8")
    } catch {
      console.error(`[soname] ${pkg}: no .PKGINFO in package`); failed = true; continue
    }
    const needed = {}
    for (const file of walk(dir)) {
      if (statSync(file).size > 64 * 1024 * 1024) continue
      if (isElf(file)) needed[file.slice(dir.length + 1)] = neededSonames(file)
    }
    const failures = checkPackage(pkginfo, needed, ownerOf, closure)
    for (const f of failures) { console.error(`[soname] ${pkg}: ${f}`); failed = true }
    if (!failures.length) console.log(`[soname] ${pkg}: ok (${Object.keys(needed).length} ELF files)`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
process.exit(failed ? 1 : 0)
