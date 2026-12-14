#!/usr/bin/env node
/*
 * pure-module.mjs — load one of the shell's PURE core modules in node.
 *
 * Several core modules are deliberately import-free (prism-actions,
 * FocusTimer's state machine, clipboard-pins, update-sources) so their
 * logic can be fixture-tested without a desktop. They are still
 * TypeScript, so a check bundles the one file with esbuild — installed if
 * present, a pinned npx otherwise, the hypr-lua-check.mjs pattern — and
 * imports the result. A module that grows a `gi://` import fails here
 * loudly, which is the point: purity is the contract these checks rely on.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

export const ROOT = resolve(new URL("../..", import.meta.url).pathname)

const which = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0
const ESBUILD = which("esbuild") ? ["esbuild"] : ["npx", "--yes", "esbuild@0.28.2"]

/** Bundle `relPath` (repo-relative) and return its module namespace. */
export async function loadPure(relPath) {
    const out = join(mkdtempSync(join(tmpdir(), "veltrix-pure-")), "module.mjs")
    try {
        execFileSync(ESBUILD[0], [
            ...ESBUILD.slice(1),
            join(ROOT, relPath),
            "--bundle",
            "--platform=node",
            "--format=esm",
            "--log-level=warning",
            `--outfile=${out}`,
        ], { stdio: "pipe" })
    } catch (e) {
        console.error(`pure-module: could not build ${relPath}\n`, e.stderr?.toString() ?? e)
        process.exit(1)
    }
    return import(out)
}

/** Tiny assertion kit shared by the pure checks: count, report, exit. */
export function checker(name) {
    let passed = 0
    const failures = []
    return {
        check(ok, message) {
            if (ok) { passed++; console.log(`ok - ${message}`) }
            else { failures.push(message); console.error(`FAIL - ${message}`) }
        },
        eq(actual, expected, message) {
            const a = JSON.stringify(actual)
            const e = JSON.stringify(expected)
            this.check(a === e, a === e ? message : `${message} (got ${a}, want ${e})`)
        },
        done() {
            if (failures.length > 0) {
                console.error(`${name}: ${failures.length} failure(s), ${passed} passed`)
                process.exit(1)
            }
            console.log(`${name}: all ${passed} checks passed`)
        },
    }
}
