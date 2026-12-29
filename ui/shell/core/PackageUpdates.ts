// PackageUpdates — run the read-only counters, cache the answer.
//
// The parsers and the safety contract live in core/update-sources.ts;
// this module is only the runner, shared by the shell (UpdateCheck
// enriches its release notification) and Settings → About (the count
// row). It must stay importable from BOTH processes: no notifd, no
// Status, nothing shell-only (settings-closure-check enforces it).
//
// Every argv below is hard-coded and query-only. There is deliberately
// no parameter that could turn a count into an install: no -Sy (the
// system sync db is never touched — checkupdates syncs a temp copy,
// pacman -Qu reads what is already there), no sudo, no helper flags
// beyond -Qua. A tool that is not installed is an omitted source, and
// the whole count can be turned off (Settings → About), in which case
// nothing runs at all.

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import { spawn } from "../../lib/process"
import { defineSettings } from "./configFile"
import {
    parseCheckupdates, parsePacmanQu, parseAurQua, parseFlatpakUpdates,
    summarize, type PackageUpdateCounts,
} from "./update-sources"

const config = defineSettings<{ packageUpdatesEnabled: boolean }>("notifications", {
    packageUpdatesEnabled: true,
})

export function packageUpdatesEnabled(): boolean {
    return config.get("packageUpdatesEnabled")
}
export function setPackageUpdatesEnabled(on: boolean): void {
    config.set("packageUpdatesEnabled", on)
}
export function watchPackageUpdatesEnabled(cb: () => void): () => void {
    return config.subscribe("packageUpdatesEnabled", cb)
}

// checkupdates syncs a temp database over the network; on a slow mirror
// that is tens of seconds. The cap keeps a hung mirror from holding the
// About row (or the shell's daily check) hostage.
const TIMEOUT_MS = 90_000

interface Capture { stdout: string; exitCode: number }

function capture(argv: string[]): Promise<Capture | null> {
    return new Promise(resolve => {
        let proc: Gio.Subprocess
        try {
            proc = spawn(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE)
        } catch {
            resolve(null)   // not installed — an omitted source
            return
        }
        // The timer takes itself out of play when it fires: removing a dead
        // source id is a GLib-CRITICAL ("Source ID … was not found", the
        // #3–#5 family) — which is exactly the timeout path, where the
        // communicate callback runs after SOURCE_REMOVE already happened.
        let timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TIMEOUT_MS, () => {
            timer = 0
            try { proc.force_exit() } catch { /* already gone */ }
            return GLib.SOURCE_REMOVE
        })
        proc.communicate_utf8_async(null, null, (_s: any, res: any) => {
            if (timer) { GLib.source_remove(timer); timer = 0 }
            try {
                const [, stdout] = proc.communicate_utf8_finish(res)
                resolve({ stdout: stdout ?? "", exitCode: proc.get_exit_status() })
            } catch {
                resolve(null)
            }
        })
    })
}

async function pacmanCount(): Promise<number | null> {
    if (GLib.find_program_in_path("checkupdates")) {
        const r = await capture(["checkupdates"])
        const n = r ? parseCheckupdates(r.stdout, r.exitCode) : null
        if (n !== null) return n
        // checkupdates could not answer (offline temp sync): fall back to
        // what the local sync db already knows rather than reporting
        // nothing — stale-but-real beats absent.
    }
    if (!GLib.find_program_in_path("pacman")) return null
    const r = await capture(["pacman", "-Qu"])
    return r ? parsePacmanQu(r.stdout, r.exitCode) : null
}

async function aurCount(): Promise<number | null> {
    const helper = ["yay", "paru"].find(h => GLib.find_program_in_path(h))
    if (!helper) return null
    const r = await capture([helper, "-Qua"])
    return r ? parseAurQua(r.stdout, r.exitCode) : null
}

async function flatpakCount(): Promise<number | null> {
    if (!GLib.find_program_in_path("flatpak")) return null
    const r = await capture(["flatpak", "remote-ls", "--updates", "--columns=application"])
    return r ? parseFlatpakUpdates(r.stdout, r.exitCode) : null
}

let cached: { at: number; counts: PackageUpdateCounts } | null = null
let inFlight: Promise<PackageUpdateCounts> | null = null

/** The last counts this process computed, or null. About paints these
 *  instantly and refreshes behind them. */
export function lastPackageCounts(): PackageUpdateCounts | null {
    return cached?.counts ?? null
}

/** Count pending updates across pacman/AUR/Flatpak. Concurrent callers
 *  share one run; a result younger than `maxAgeMs` is reused. When the
 *  user has counting turned off, resolves to "nothing answered" without
 *  running anything. */
export function countPackageUpdates(maxAgeMs = 10 * 60_000): Promise<PackageUpdateCounts> {
    if (!packageUpdatesEnabled())
        return Promise.resolve(summarize({ pacman: null, aur: null, flatpak: null }))
    if (cached && Date.now() - cached.at < maxAgeMs) return Promise.resolve(cached.counts)
    if (inFlight) return inFlight
    inFlight = (async () => {
        const [pacman, aur, flatpak] = await Promise.all([pacmanCount(), aurCount(), flatpakCount()])
        const counts = summarize({ pacman, aur, flatpak })
        cached = { at: Date.now(), counts }
        inFlight = null
        return counts
    })()
    return inFlight
}
