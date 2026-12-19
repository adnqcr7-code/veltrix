#!/usr/bin/env node
/*
 * version-consistency-check — one version, stated once, everywhere else equal.
 *
 * `VERSION` at the repo root is the single source of truth for the release
 * version. Two other files restate it, and both restatements have bitten:
 *
 *   - `packaging/veltrix/PKGBUILD`'s `pkgver` — its `source=` fetches
 *     `archive/refs/tags/v$pkgver.tar.gz`, so a stale pkgver builds the WRONG
 *     release's tree, and pacman sees no upgrade when pkgver does not move.
 *     The PKGBUILD header claimed "CI enforces the match" while no such check
 *     existed: pkgver sat at 1.0 through the published 2.2 release.
 *   - `CHANGELOG.md`'s newest released heading — the human-readable record of
 *     what the current version is. It also carried TWO `## [Unreleased]`
 *     sections and still called the project by its upstream name.
 *
 * So this check requires, exactly:
 *   1. VERSION is a plain dotted version (`2.2`, `1.10` — the scheme since
 *      1.2; pkgver may not contain `-`, so the old `-vN` suffix cannot come
 *      back through here).
 *   2. PKGBUILD `pkgver` equals VERSION, and `source=` still derives its
 *      archive URL from `$pkgver` (a hardcoded tag would drift silently).
 *   3. CHANGELOG.md has exactly one `## [Unreleased]`, first; its newest
 *      released heading equals VERSION; and its intro names Veltrix.
 *   4. `epoch`, if the PKGBUILD ever sets one, is a positive integer. (None
 *      is set today: 2.2 is newer than every pkgver ever shipped, so pacman
 *      needs no epoch. An epoch becomes necessary only if the scheme resets
 *      to a lower number than a shipped pkgver — see the PKGBUILD comment.)
 *
 * Releasing is therefore one commit that bumps VERSION + pkgver + the
 * changelog heading together, and this check fails until all three agree.
 *
 *   node scripts/ci/version-consistency-check.mjs [root]   # exit 1 on drift
 *
 * The optional root exists so the check can be run against a mutated copy
 * (the control that proves it can fail); CI runs it with no argument.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

const root = process.argv[2] ?? "."
const read = (p) => readFileSync(join(root, p), "utf8")
const errors = []
const fail = (msg) => errors.push(msg)

const version = read("VERSION").trim()
if (!/^[0-9]+(\.[0-9]+)+$/.test(version))
    fail(`VERSION is "${version}", not a plain dotted version (e.g. 2.2)`)

const pkgbuild = read("packaging/veltrix/PKGBUILD")
const pkgver = pkgbuild.match(/^pkgver=(\S+)$/m)?.[1]
if (!pkgver) fail("packaging/veltrix/PKGBUILD: no pkgver= line found")
else if (pkgver !== version)
    fail(`PKGBUILD pkgver=${pkgver} but VERSION=${version} — bump them together ` +
         `(source= fetches the v$pkgver archive, so a stale pkgver builds the wrong tree)`)
if (!/^source=\(.*\$pkgver/m.test(pkgbuild))
    fail("PKGBUILD source= does not derive its URL from $pkgver — a hardcoded tag drifts silently")
const epoch = pkgbuild.match(/^epoch=(\S+)$/m)?.[1]
if (epoch !== undefined && !/^[1-9][0-9]*$/.test(epoch))
    fail(`PKGBUILD epoch=${epoch} is not a positive integer`)

const changelog = read("CHANGELOG.md")
const headings = [...changelog.matchAll(/^## \[([^\]]+)\]/gm)].map((m) => m[1])
const unreleased = headings.filter((h) => h === "Unreleased").length
if (unreleased !== 1)
    fail(`CHANGELOG.md has ${unreleased} "## [Unreleased]" sections, expected exactly 1`)
else if (headings[0] !== "Unreleased")
    fail(`CHANGELOG.md's first heading is [${headings[0]}], expected [Unreleased]`)
const newestRelease = headings.find((h) => h !== "Unreleased")
if (!newestRelease)
    fail("CHANGELOG.md has no released heading to compare with VERSION")
else if (newestRelease !== version)
    fail(`CHANGELOG.md newest released heading is [${newestRelease}] but VERSION=${version} — ` +
         `bump them together in the release commit`)
const intro = changelog.split(/^## /m)[0]
if (!/\bVeltrix\b/.test(intro))
    fail("CHANGELOG.md intro does not name Veltrix (upstream-name drift)")

if (errors.length > 0) {
    console.error("version-consistency-check failed:")
    for (const e of errors) console.error(`  FAIL  ${e}`)
    process.exit(1)
}
console.log(`version-consistency-check: VERSION = pkgver = CHANGELOG [${version}]` +
            `${epoch ? `, epoch=${epoch}` : ", no epoch"}, one [Unreleased] — all agree.`)
