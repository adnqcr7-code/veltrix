// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * System guard — the GJS half: scan the live system for reverse references,
 * classify, and gate file operations behind the modal.
 *
 *   Finder / dock / Settings / shell file ops
 *        │  guardDelete(paths, "delete" | "trash" | "move" | "rename")
 *        │  guardEmptyTrash()
 *        ▼
 *   classify (core/system-guard-logic.ts — pure, node-tested)
 *        ├─ nothing protected → proceed, zero friction
 *        └─ protected → modal (surfaces/system-guard/) → Cancel touches
 *           nothing; confirm needs the file's name typed, quarantines a
 *           backup first (default on), and root-owned paths go through
 *           pkexec so the admin prompt is the last gate.
 *
 * Why reverse references: 2026-12-28, deleting ~/Downloads/veltrix-install —
 * an ordinary user folder — broke login and the shell, because
 * /usr/share/veltrix/config/hypr/hyprland.lua was a symlink into it and
 * ~/.config/veltrix/.dev named it as the tree the shell runs from. Static
 * protected roots cannot see that. So before classifying, this module scans:
 *   • symlinks under /usr/share/veltrix{,-kit}, /etc/greetd, ~/.config/veltrix
 *   • session markers ~/.config/veltrix/.dev and .source (their CONTENTS)
 *   • /etc/greetd/config.toml — every absolute path its command names
 *   • systemd units (veltrix and greetd system + user, all of /etc/systemd)
 *     — every absolute path their ExecStart lines name
 * and hands the targets to the classifier. Deleting a target, an ancestor
 * of it, or a file inside it is then a system-file deletion.
 *
 * core/ never touches the UI (commandment 4): the modal surface registers a
 * presenter via registerSystemGuardPresenter(). With no presenter registered
 * a protected operation FAILS CLOSED — blocked, never silently allowed.
 * Coordinator wiring: import { registerSystemGuard } from
 * "./surfaces/system-guard/SystemGuardModal" and call it once in app.ts
 * (beside exportConsentService()).
 *
 * Honest limit: a terminal `rm` never passes through the shell and cannot
 * be intercepted here. This guards the surfaces Veltrix controls.
 */
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import { execAsync } from "../../lib/process"
import {
    classify, classifyAll, normalizePath, parseExecPaths, parseTrashInfo,
    quarantineManifest, quarantinePlan, runGuard,
    type Classification, type GuardAction, type GuardDecision, type GuardEnv,
    type GuardOutcome, type GuardRequest, type ReverseReference, type Severity,
} from "./system-guard-logic"

export type { Classification, GuardAction, GuardDecision, GuardOutcome, GuardRequest, ReverseReference }

export function guardEnv(): GuardEnv {
    return {
        home: GLib.get_home_dir(),
        configHome: GLib.get_user_config_dir(),
        dataHome: GLib.get_user_data_dir(),
    }
}

// ── Reverse-reference scan ───────────────────────────────────────────────────

const SCAN_TTL_MS = 30_000
let scanCache: { at: number; refs: ReverseReference[] } | null = null

export function invalidateSystemGuardScan(): void {
    scanCache = null
}

function dependentForSource(source: string): { dependent: string; severity: Severity } {
    if (source.includes("greetd") || source.endsWith("hyprland.lua"))
        return { dependent: "Your login screen needs this file to start.", severity: "critical" }
    if (source.startsWith("/usr/share/veltrix") || source.startsWith("/usr/bin/veltrix"))
        return { dependent: "Veltrix's bar and dock run from this folder.", severity: "critical" }
    return { dependent: "Part of your desktop session runs from here.", severity: "session" }
}

function readText(path: string): string | null {
    try {
        const [ok, bytes] = GLib.file_get_contents(path)
        return ok ? new TextDecoder().decode(bytes) : null
    } catch {
        return null
    }
}

/** Walk a tree (bounded) recording every symlink and where it points. */
function scanSymlinks(root: string, maxDepth: number, refs: ReverseReference[]): void {
    let budget = 4000
    const walk = (dir: string, depth: number) => {
        if (depth > maxDepth || budget <= 0) return
        let en: ReturnType<Gio.File["enumerate_children"]>
        try {
            en = Gio.File.new_for_path(dir).enumerate_children(
                "standard::name,standard::type,standard::is-symlink,standard::symlink-target",
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
        } catch {
            return // root absent on this install shape — not an error
        }
        let info: ReturnType<typeof en.next_file>
        while ((info = en.next_file(null)) !== null) {
            if (--budget <= 0) break
            const child = `${dir}/${info.get_name()}`
            if (info.get_is_symlink()) {
                const raw = info.get_symlink_target()
                if (raw) {
                    const target = raw.startsWith("/")
                        ? normalizePath(raw, GLib.get_home_dir())
                        : normalizePath(`${dir}/${raw}`, GLib.get_home_dir())
                    refs.push({ source: child, target, kind: "symlink", ...dependentForSource(child) })
                }
            } else if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                walk(child, depth + 1)
            }
        }
        en.close(null)
    }
    walk(root, 0)
}

function scanUnits(dir: string, onlyVeltrix: boolean, refs: ReverseReference[]): void {
    let en: ReturnType<Gio.File["enumerate_children"]>
    try {
        en = Gio.File.new_for_path(dir).enumerate_children(
            "standard::name", Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
    } catch {
        return
    }
    let info: ReturnType<typeof en.next_file>
    while ((info = en.next_file(null)) !== null) {
        const name = info.get_name()
        if (!name.endsWith(".service")) continue
        if (onlyVeltrix && !name.startsWith("veltrix") && !name.startsWith("greetd")) continue
        const path = `${dir}/${name}`
        const text = readText(path)
        if (!text) continue
        const login = name.startsWith("greetd") || name.includes("greeter")
        for (const target of parseExecPaths(text)) {
            refs.push({
                source: path, target, kind: "systemd-unit",
                dependent: login
                    ? "Your login screen needs this file to start."
                    : "Part of your desktop session starts from this file.",
                severity: login ? "critical" : "session",
            })
        }
    }
    en.close(null)
}

/** Every pointer from the system into a path, scanned live (30 s cache). */
export function scanReverseReferences(force = false): ReverseReference[] {
    const now = Date.now()
    if (!force && scanCache && now - scanCache.at < SCAN_TTL_MS) return scanCache.refs
    const env = guardEnv()
    const refs: ReverseReference[] = []
    try {
        scanSymlinks("/usr/share/veltrix", 4, refs)
        scanSymlinks("/usr/share/veltrix-kit", 3, refs)
        scanSymlinks("/etc/greetd", 2, refs)
        scanSymlinks(`${env.configHome}/veltrix`, 2, refs)

        // Session markers: the CONTENTS name the tree. This is the exact
        // pointer that made ~/Downloads load-bearing on 2026-12-28.
        for (const marker of [".dev", ".source"]) {
            const path = `${env.configHome}/veltrix/${marker}`
            const tree = readText(path)?.trim()
            if (tree && tree.startsWith("/")) {
                refs.push({
                    source: path, target: normalizePath(tree, env.home), kind: "marker",
                    dependent: marker === ".dev"
                        ? "Veltrix's bar and dock run from this folder."
                        : "Veltrix updates itself from this folder.",
                    severity: "session",
                })
            }
        }

        const greetd = readText("/etc/greetd/config.toml")
        if (greetd) {
            for (const target of parseExecPaths(greetd)) {
                refs.push({
                    source: "/etc/greetd/config.toml", target, kind: "greetd-config",
                    dependent: "Your login screen needs this file to start.",
                    severity: "critical",
                })
            }
        }

        scanUnits("/usr/lib/systemd/system", true, refs)
        scanUnits("/etc/systemd/system", false, refs)
        scanUnits(`${env.configHome}/systemd/user`, true, refs)
    } catch (e) {
        // Loud, not silent: without refs the Downloads case slips through.
        console.error("[system-guard] reverse-reference scan failed:", e)
    }
    scanCache = { at: now, refs }
    return refs
}

// ── Classification (sync; for context menus, greying, pre-checks) ───────────

export function classifyPath(path: string): Classification {
    return classify(path, guardEnv(), scanReverseReferences())
}

export function classifyPaths(paths: string[]): Classification[] {
    return classifyAll(paths, guardEnv(), scanReverseReferences())
}

// ── Real operations ──────────────────────────────────────────────────────────

function trashPaths(paths: string[]): Promise<void> {
    for (const p of paths) Gio.File.new_for_path(p).trash(null)
    return Promise.resolve()
}

function deleteRecursive(file: Gio.File): void {
    const info = file.query_info("standard::type", Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
        const en = file.enumerate_children("standard::name", Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
        let child: ReturnType<typeof en.next_file>
        while ((child = en.next_file(null)) !== null)
            deleteRecursive(file.get_child(child.get_name()))
        en.close(null)
    }
    file.delete(null)
}

const ROOT_OWNED_ROOTS = ["/usr", "/etc", "/boot", "/efi", "/var", "/root", "/bin", "/sbin", "/lib", "/lib64"]

/**
 * Permanent delete. Root-owned paths go through pkexec (argv, no shell) so
 * the polkit admin prompt is the final gate — the same pattern AppUninstall
 * uses. User paths delete directly; a permission failure there also falls
 * back to one pkexec batch rather than leaving a half-deleted tree.
 */
async function removePaths(paths: string[]): Promise<void> {
    const rootOwned = paths.filter(p => ROOT_OWNED_ROOTS.some(r => p === r || p.startsWith(r + "/")))
    const userOwned = paths.filter(p => !rootOwned.includes(p))
    const needsAdmin = [...rootOwned]
    for (const p of userOwned) {
        try {
            deleteRecursive(Gio.File.new_for_path(p))
        } catch {
            needsAdmin.push(p)
        }
    }
    if (needsAdmin.length > 0)
        await execAsync(["pkexec", "rm", "-rf", "--", ...needsAdmin], { timeoutMs: 120_000 })
}

function copyRecursive(src: Gio.File, dst: Gio.File): void {
    const info = src.query_info(
        "standard::type,standard::is-symlink,standard::symlink-target",
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
    const parent = dst.get_parent()
    if (parent) GLib.mkdir_with_parents(parent.get_path()!, 0o755)
    if (info.get_is_symlink()) {
        dst.make_symbolic_link(info.get_symlink_target()!, null)
        return
    }
    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
        GLib.mkdir_with_parents(dst.get_path()!, 0o755)
        const en = src.enumerate_children("standard::name", Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
        let child: ReturnType<typeof en.next_file>
        while ((child = en.next_file(null)) !== null)
            copyRecursive(src.get_child(child.get_name()), dst.get_child(child.get_name()))
        en.close(null)
        return
    }
    src.copy(dst, Gio.FileCopyFlags.NONE, null, null)
}

/**
 * Back up paths into ~/.local/share/veltrix/quarantine/<timestamp>/ (full
 * original path mirrored under files/, manifest.json + RESTORE.txt beside
 * it) BEFORE a confirmed delete, so a broken boot can be undone from a TTY:
 * copy the file back to its original path and reboot. Throws on failure —
 * runGuard then aborts the deletion rather than proceeding unbacked.
 */
function quarantinePaths(
    sources: Map<string, string>, // original path -> file to copy from
    action: GuardAction, items: Classification[],
): Promise<string> {
    const env = guardEnv()
    const now = new Date()
    const plan = quarantinePlan([...sources.keys()], env, now)
    GLib.mkdir_with_parents(plan.dir, 0o755)
    for (const entry of plan.entries)
        copyRecursive(Gio.File.new_for_path(sources.get(entry.original)!), Gio.File.new_for_path(entry.stored))
    GLib.file_set_contents(plan.manifestPath, quarantineManifest(plan, action, items, now))
    GLib.file_set_contents(`${plan.dir}/RESTORE.txt`,
        "System-guard backup. To restore a file, copy it back to its original\n" +
        "path (see manifest.json), with sudo if the original is system-owned,\n" +
        "then reboot. This works from a TTY if the desktop will not start.\n")
    return Promise.resolve(plan.dir)
}

// ── Presenter registry + public API ──────────────────────────────────────────

let presenter: ((req: GuardRequest) => Promise<GuardDecision>) | null = null

/** Called once by surfaces/system-guard at shell start. */
export function registerSystemGuardPresenter(
    fn: (req: GuardRequest) => Promise<GuardDecision>,
): void {
    presenter = fn
}

/**
 * Gate a delete/trash/move/rename. The one call every Veltrix surface makes
 * instead of deleting directly:
 *
 *   const r = await guardDelete([path], "trash")   // Finder ⌘⌫
 *   if (r.done) refresh()
 *
 * delete/trash: the guard performs the operation (modal first if protected).
 * move/rename: gate only — r.done means "allowed", caller performs it.
 * Cancelled/blocked: r.done is false and nothing was touched.
 */
export function guardDelete(paths: string[], action: GuardAction = "delete"): Promise<GuardOutcome> {
    return runGuard(paths, action, guardEnv(), scanReverseReferences(), {
        present: presenter,
        trash: trashPaths,
        remove: removePaths,
        quarantine: (ps, act, items) =>
            quarantinePaths(new Map(ps.map(p => [p, p])), act, items),
    })
}

/**
 * Gate emptying the Trash: if any trashed item ORIGINALLY lived at a
 * protected path (its .trashinfo Path=), the modal stops the empty and a
 * confirmed empty quarantines the trashed copies first. Otherwise it
 * empties with no added friction. Dock call site: replace
 * `execAsync("gio trash --empty")` with `guardEmptyTrash()`.
 */
export function guardEmptyTrash(): Promise<GuardOutcome> {
    const env = guardEnv()
    const trashDir = `${env.dataHome}/Trash`
    const originals: string[] = []
    const trashedCopy = new Map<string, string>() // original -> Trash/files/<name>
    try {
        const en = Gio.File.new_for_path(`${trashDir}/info`).enumerate_children(
            "standard::name", Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
        let info: ReturnType<typeof en.next_file>
        while ((info = en.next_file(null)) !== null) {
            const name = info.get_name()
            if (!name.endsWith(".trashinfo")) continue
            const original = parseTrashInfo(readText(`${trashDir}/info/${name}`) ?? "")
            if (!original) continue
            originals.push(original)
            trashedCopy.set(original, `${trashDir}/files/${name.slice(0, -".trashinfo".length)}`)
        }
        en.close(null)
    } catch {
        // No trash dir yet = empty trash; fall through and let gio no-op.
    }
    return runGuard(originals, "empty-trash", env, scanReverseReferences(), {
        present: presenter,
        trash: trashPaths,
        remove: () => execAsync(["gio", "trash", "--empty"], { timeoutMs: 60_000 }).then(() => undefined),
        quarantine: (ps, act, items) =>
            quarantinePaths(new Map(ps.map(p => [p, trashedCopy.get(p) ?? p])), act, items),
    })
}
