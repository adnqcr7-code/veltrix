// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * System guard — the pure logic half (no gi:// imports, node-runnable).
 *
 * Adnan's order: "add a verifier kinda thing so whats job is any user want to
 * delete any system files we stop and say are u sure u want to delete this
 * its a file system it could brake the system the next time u boot".
 *
 * The failure this exists to prevent (2026-12-28): install.sh had symlinked
 * /usr/share/veltrix/config/hypr/hyprland.lua into ~/Downloads/veltrix-install/
 * and ~/.config/veltrix/.dev pointed the shell at the same tree. Deleting that
 * Downloads folder — an ordinary user folder, by every static rule — broke
 * login (greeter loop) and the shell (bare desktop). So classification is not
 * only "is this path under /usr": it is also REVERSE REFERENCES. If a system
 * symlink, a session marker, the greetd config or a systemd unit points INTO
 * a tree, deleting that tree (or any ancestor of the target, or a file inside
 * the tree the session runs from) is a system-file deletion.
 *
 * This module is deliberately pure: the GJS half (core/systemGuard.ts) scans
 * the real filesystem into ReverseReference[] and supplies the real
 * trash/remove/quarantine operations; the modal surface supplies the
 * presenter. Everything decidable is decided here, so it is unit-tested in
 * node (system-guard.test.mjs) against a simulation of the exact 2026-12-28
 * paths.
 *
 * Honest limit, stated once here and in the report: this guards the surfaces
 * Veltrix controls (Finder, dock trash, Settings, shell file ops). A terminal
 * `rm -rf` never passes through the shell and cannot be intercepted here.
 */

export type GuardAction = "delete" | "trash" | "move" | "rename" | "empty-trash"

/** critical = boot/login breaks · system = installed system file ·
 *  session = the running desktop breaks · cloud = a cloud account's files
 *  (deleting them deletes from the account too, on every device) */
export type Severity = "critical" | "system" | "session" | "cloud"

export interface GuardEnv {
    home: string
    configHome?: string // default `${home}/.config`
    dataHome?: string // default `${home}/.local/share`
}

/**
 * One discovered pointer from the system INTO a path: a symlink under
 * /usr/share/veltrix, a session marker's contents, a path named by the
 * greetd config or a systemd unit's ExecStart. `dependent` is the plain-words
 * sentence the modal shows ("Your login screen needs this file").
 */
export interface ReverseReference {
    source: string
    target: string
    dependent: string
    severity: Severity
    kind: "symlink" | "marker" | "greetd-config" | "systemd-unit"
}

export interface Classification {
    path: string
    protected: boolean
    severity: Severity | null
    /** Plain-words reason, e.g. "It's a system file." — first (most specific) match. */
    reason: string
    /** Plain-words dependents, deduplicated, most severe first. */
    dependents: string[]
    /** Which rule/reference matched, for logs and tests. Null when unprotected. */
    matchedBy: string | null
    /** Set when the path is a cloud mount (~/Cloud/<name> contract) or
     *  inside one. scope "root" = the mount folder itself (or ~/Cloud);
     *  "inside" = within a mount — protected only as a mass delete or in
     *  the Trash (see classifyForAction), never for one ordinary file. */
    cloud?: { account: string | null; mountRoot: string; scope: "root" | "inside" }
}

// ── Path arithmetic (lexical; the GJS half resolves symlinks before calling) ──

/** Expand `~`, resolve `.`/`..` lexically, drop a trailing slash. Never throws. */
export function normalizePath(p: string, home: string): string {
    let s = (p ?? "").trim()
    if (s === "~") s = home
    else if (s.startsWith("~/")) s = home + s.slice(1)
    if (!s.startsWith("/")) s = `${home}/${s}`
    const out: string[] = []
    for (const seg of s.split("/")) {
        if (seg === "" || seg === ".") continue
        if (seg === "..") out.pop()
        else out.push(seg)
    }
    return "/" + out.join("/")
}

/** Segment-aware: is `p` equal to or inside `root`? (/usrx is not inside /usr) */
export function isWithin(p: string, root: string): boolean {
    if (root === "/") return true
    return p === root || p.startsWith(root + "/")
}

/** Is `p` a proper ancestor of `child`? (deleting p deletes child) */
export function isAncestorOf(p: string, child: string): boolean {
    return p !== child && isWithin(child, p)
}

export function baseName(p: string): string {
    const n = p.replace(/\/+$/, "")
    const i = n.lastIndexOf("/")
    return i >= 0 ? n.slice(i + 1) || "/" : n
}

// ── The protected-path registry ──────────────────────────────────────────────

interface Rule {
    /** prefix: the path and everything under it · exact: only itself ·
     *  name-prefix: children of `path` whose name starts with `prefix` */
    mode: "prefix" | "exact" | "name-prefix"
    path: string
    prefix?: string
    severity: Severity
    reason: string
    dependent: string
    id: string
}

/**
 * Ordered most-specific first: the first match words the modal, every match
 * contributes its dependent. `/usr` alone would cover half of these; the
 * specific rules exist so the modal can say WHAT breaks, not just "system".
 */
export function protectedRules(env: GuardEnv): Rule[] {
    const home = normalizePath(env.home, env.home)
    const config = normalizePath(env.configHome ?? `${home}/.config`, home)
    const data = normalizePath(env.dataHome ?? `${home}/.local/share`, home)
    const veltrixConfig = `${config}/veltrix`
    return [
        // Login / boot — deleting these is the greeter loop.
        { id: "greetd-config", mode: "prefix", path: "/etc/greetd", severity: "critical",
            reason: "It's your login screen's configuration.",
            dependent: "Your login screen needs this file to start." },
        { id: "greetd-state", mode: "name-prefix", path: "/var/lib", prefix: "greetd", severity: "critical",
            reason: "It's login-screen state.",
            dependent: "Your login screen needs this to run." },
        { id: "system-hyprland-lua", mode: "exact", path: "/usr/share/veltrix/config/hypr/hyprland.lua", severity: "critical",
            reason: "It's the desktop session's startup configuration.",
            dependent: "Your login screen and desktop session start from this file." },
        { id: "boot", mode: "prefix", path: "/boot", severity: "critical",
            reason: "It's a boot file.",
            dependent: "Your computer needs this to boot at all." },
        { id: "efi", mode: "prefix", path: "/efi", severity: "critical",
            reason: "It's a boot file.",
            dependent: "Your computer needs this to boot at all." },
        // Veltrix itself.
        { id: "veltrix-share", mode: "prefix", path: "/usr/share/veltrix", severity: "critical",
            reason: "It's part of Veltrix itself.",
            dependent: "Veltrix's bar, dock and login screen run from this folder." },
        { id: "veltrix-kit", mode: "prefix", path: "/usr/share/veltrix-kit", severity: "critical",
            reason: "It's part of Veltrix itself.",
            dependent: "Veltrix's bar, dock and login screen run from this folder." },
        { id: "veltrix-bin", mode: "name-prefix", path: "/usr/bin", prefix: "veltrix", severity: "critical",
            reason: "It's a Veltrix system program.",
            dependent: "Your login screen or desktop session starts this program." },
        { id: "veltrix-lib", mode: "name-prefix", path: "/usr/lib", prefix: "veltrix", severity: "system",
            reason: "It's part of Veltrix itself.",
            dependent: "Veltrix needs this library to run." },
        // systemd units (system ones are also under /usr and /etc; named here
        // so the modal can say what they start, and user units are covered).
        { id: "systemd-system-units", mode: "prefix", path: "/usr/lib/systemd/system", severity: "system",
            reason: "It's a system service definition.",
            dependent: "A system service starts from this file at boot." },
        { id: "systemd-etc-units", mode: "prefix", path: "/etc/systemd", severity: "system",
            reason: "It's a system service definition.",
            dependent: "A system service starts from this file at boot." },
        { id: "systemd-user-veltrix-units", mode: "name-prefix", path: `${config}/systemd/user`, prefix: "veltrix", severity: "session",
            reason: "It's a Veltrix session service definition.",
            dependent: "Part of your desktop session starts from this file." },
        { id: "systemd-user-greetd-units", mode: "name-prefix", path: `${config}/systemd/user`, prefix: "greetd", severity: "critical",
            reason: "It's a login service definition.",
            dependent: "Your login screen needs this file to start." },
        // Session markers in the user's own config — small files, huge blast
        // radius: .dev/.source tell the shell which tree to run from.
        { id: "veltrix-dev-marker", mode: "exact", path: `${veltrixConfig}/.dev`, severity: "session",
            reason: "It's the marker that tells Veltrix where to run from.",
            dependent: "Veltrix's bar and dock start from the folder this marker names." },
        { id: "veltrix-source-marker", mode: "exact", path: `${veltrixConfig}/.source`, severity: "session",
            reason: "It's the marker that tells Veltrix where it was installed from.",
            dependent: "Veltrix updates itself from the folder this marker names." },
        { id: "veltrix-release-marker", mode: "exact", path: `${veltrixConfig}/.release`, severity: "session",
            reason: "It's the marker that records your installed Veltrix version.",
            dependent: "Veltrix's update check reads this marker." },
        { id: "veltrix-config-dir", mode: "exact", path: veltrixConfig, severity: "session",
            reason: "It's Veltrix's configuration folder.",
            dependent: "Your desktop session reads its settings and markers from here." },
        { id: "veltrix-data-dir", mode: "exact", path: `${data}/veltrix`, severity: "session",
            reason: "It's Veltrix's data folder.",
            dependent: "Veltrix keeps its backups and session data here." },
        { id: "home", mode: "exact", path: home, severity: "critical",
            reason: "It's your home folder.",
            dependent: "Everything of yours — and your desktop session — lives here." },
        // The system at large.
        { id: "usr", mode: "prefix", path: "/usr", severity: "system",
            reason: "It's a system file.",
            dependent: "Installed programs and the system itself live here." },
        { id: "etc", mode: "prefix", path: "/etc", severity: "system",
            reason: "It's a system configuration file.",
            dependent: "The system reads its configuration from here at boot." },
        { id: "var-lib-systemd", mode: "prefix", path: "/var/lib/systemd", severity: "system",
            reason: "It's system service state.",
            dependent: "System services keep their state here." },
        { id: "root-fs", mode: "prefix", path: "/root", severity: "system",
            reason: "It's the administrator's home folder.",
            dependent: "System administration tools use this folder." },
        { id: "kernel-fs", mode: "prefix", path: "/sys", severity: "critical",
            reason: "It's a live kernel interface, not a real file.",
            dependent: "The running system exposes itself here." },
        { id: "proc-fs", mode: "prefix", path: "/proc", severity: "critical",
            reason: "It's a live kernel interface, not a real file.",
            dependent: "The running system exposes itself here." },
        { id: "dev-fs", mode: "prefix", path: "/dev", severity: "critical",
            reason: "It's a device file.",
            dependent: "Your hardware is reached through these files." },
        { id: "bin-symlink", mode: "prefix", path: "/bin", severity: "system",
            reason: "It's a system file.",
            dependent: "Installed programs and the system itself live here." },
        { id: "sbin-symlink", mode: "prefix", path: "/sbin", severity: "system",
            reason: "It's a system file.",
            dependent: "Installed programs and the system itself live here." },
        { id: "lib-symlink", mode: "prefix", path: "/lib", severity: "system",
            reason: "It's a system file.",
            dependent: "Installed programs and the system itself live here." },
        { id: "lib64-symlink", mode: "prefix", path: "/lib64", severity: "system",
            reason: "It's a system file.",
            dependent: "Installed programs and the system itself live here." },
        { id: "filesystem-root", mode: "exact", path: "/", severity: "critical",
            reason: "It's the whole filesystem.",
            dependent: "Everything on this computer lives here." },
    ]
}

const SEVERITY_RANK: Record<Severity, number> = { session: 1, cloud: 2, system: 3, critical: 4 }

function ruleMatches(rule: Rule, p: string): "self" | "contains" | null {
    if (rule.mode === "prefix") {
        if (isWithin(p, rule.path)) return "self"
        if (isAncestorOf(p, rule.path)) return "contains"
        return null
    }
    if (rule.mode === "exact") {
        if (p === rule.path) return "self"
        if (isAncestorOf(p, rule.path)) return "contains"
        return null
    }
    // name-prefix: children of rule.path named rule.prefix*
    const parent = p.slice(0, p.lastIndexOf("/")) || "/"
    if (parent === rule.path && baseName(p).startsWith(rule.prefix ?? "")) return "self"
    if (p === rule.path || isAncestorOf(p, rule.path)) return "contains"
    return null
}

/**
 * Classify one path. `refs` are the reverse references the GJS half scanned
 * from the live system; pass [] and only the static registry applies (the
 * Downloads-tree case then slips through — that is exactly the bug, which is
 * why the scan exists and why its failure must be loud, not silent).
 */
export function classify(path: string, env: GuardEnv, refs: ReverseReference[] = []): Classification {
    const p = normalizePath(path, env.home)
    const hits: { severity: Severity; reason: string; dependent: string; id: string }[] = []

    for (const rule of protectedRules(env)) {
        const m = ruleMatches(rule, p)
        if (!m) continue
        hits.push({
            severity: rule.severity,
            reason: m === "contains"
                ? `It contains ${baseName(rule.path) === "/" ? "the whole system" : `“${baseName(rule.path)}”`}, which the system needs.`
                : rule.reason,
            dependent: rule.dependent,
            id: rule.id,
        })
    }

    for (const ref of refs) {
        const target = normalizePath(ref.target, env.home)
        // Deleting the target, an ancestor of it (the Downloads folder), or
        // a file inside the tree it points at (ui/shell/app.ts inside the
        // .dev tree) all break whatever follows the pointer.
        if (p === target || isAncestorOf(p, target) || isWithin(p, target)) {
            hits.push({
                severity: ref.severity,
                reason: p === target || isWithin(p, target)
                    ? "The system points straight at this — it only looks like an ordinary file."
                    : `It contains “${baseName(target)}”, which the system points straight at.`,
                dependent: ref.dependent,
                id: `reverse-ref:${ref.kind}:${ref.source}`,
            })
        }
    }

    // Cloud mounts (~/Cloud/<name>, the veltrix-cloud contract). The mount
    // ROOT is protected outright: deleting/trashing/renaming it can break
    // the mount, and everything deleted inside it is deleted from the
    // cloud account too. One ordinary file INSIDE a mount is not guarded
    // here — classifyForAction promotes mass deletes and trashed cloud
    // files, which is where the account-wide damage actually happens.
    const cloud = cloudScopeOf(p, homeOf(env))
    if (cloud?.scope === "root") {
        hits.push({
            severity: "cloud",
            reason: cloud.account
                ? `“${cloud.account}” is a cloud folder mounted at ${cloud.mountRoot}.`
                : "This folder holds your cloud mounts.",
            dependent: cloud.account
                ? `Deleting it could break the “${cloud.account}” mount — and files deleted inside it are deleted from your cloud account too, on every device.`
                : "Deleting it could break every cloud mount inside it — and files deleted inside them are deleted from your cloud accounts too, on every device.",
            id: "cloud-mount-root",
        })
    }

    if (hits.length === 0)
        return { path: p, protected: false, severity: null, reason: "", dependents: [], matchedBy: null, ...(cloud ? { cloud } : {}) }

    // Most specific wording first (registry order / scan order), severity is
    // the worst of all hits, dependents deduplicated worst-first.
    const severity = hits.reduce((a, h) => (SEVERITY_RANK[h.severity] > SEVERITY_RANK[a] ? h.severity : a), hits[0].severity)
    const dependents = [...hits]
        .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])
        .map(h => h.dependent)
        .filter((d, i, all) => all.indexOf(d) === i)
    // Prefer a reverse-reference reason when one matched: "the system points
    // at this" is the sentence that stops the Downloads deletion. Otherwise
    // the first (most specific) registry rule.
    const lead = hits.find(h => h.id.startsWith("reverse-ref:")) ?? hits[0]
    return { path: p, protected: true, severity, reason: lead.reason, dependents, matchedBy: lead.id, ...(cloud ? { cloud } : {}) }
}

export function classifyAll(paths: string[], env: GuardEnv, refs: ReverseReference[] = []): Classification[] {
    return paths.map(p => classify(p, env, refs))
}

function homeOf(env: GuardEnv): string {
    return normalizePath(env.home, env.home)
}

/** The ~/Cloud/<name> mount a path belongs to (contract with veltrix-cloud;
 *  surfaces/system-guard/cloud.ts is the same shape for the UI half). */
export function cloudScopeOf(
    path: string, home: string,
): { account: string | null; mountRoot: string; scope: "root" | "inside" } | null {
    const cloudDir = `${home}/Cloud`
    if (path === cloudDir) return { account: null, mountRoot: cloudDir, scope: "root" }
    if (!path.startsWith(cloudDir + "/")) return null
    const name = path.slice(cloudDir.length + 1).split("/")[0]
    if (!name) return null
    const mountRoot = `${cloudDir}/${name}`
    return { account: name, mountRoot, scope: path === mountRoot ? "root" : "inside" }
}

/** Deleting/trashing this many paths from ONE cloud mount at once is a
 *  mass delete: it syncs to the account, so the guard stops it. */
export const MASS_CLOUD_DELETE = 10

/**
 * Classify for a specific action. On top of classify():
 *  • mass delete/trash inside one cloud mount (≥ MASS_CLOUD_DELETE paths)
 *    is protected — it deletes from the cloud account too;
 *  • emptying the Trash when any trashed file originally lived inside a
 *    cloud mount is protected, however few — that is the moment the
 *    cloud copy is destroyed for good.
 * One ordinary cloud file deleted/trashed stays zero-friction.
 */
export function classifyForAction(
    paths: string[], action: GuardAction, env: GuardEnv, refs: ReverseReference[] = [],
): Classification[] {
    const items = classifyAll(paths, env, refs)
    const promote = (item: Classification, reason: string, dependent: string, id: string) => {
        if (item.protected) return
        item.protected = true
        item.severity = "cloud"
        item.reason = reason
        item.dependents = [dependent]
        item.matchedBy = id
    }
    if (action === "empty-trash") {
        for (const item of items) {
            if (item.cloud?.scope !== "inside") continue
            const acct = item.cloud.account ?? "cloud"
            promote(item,
                `This file came from your “${acct}” cloud folder.`,
                `Emptying the Trash deletes it for good — including from your “${acct}” cloud account, on every device.`,
                "cloud-trash")
        }
    } else if (action === "delete" || action === "trash") {
        const perMount = new Map<string, Classification[]>()
        for (const item of items) {
            if (item.cloud?.scope !== "inside") continue
            const list = perMount.get(item.cloud.mountRoot) ?? []
            list.push(item)
            perMount.set(item.cloud.mountRoot, list)
        }
        for (const list of perMount.values()) {
            if (list.length < MASS_CLOUD_DELETE) continue
            const acct = list[0].cloud!.account ?? "cloud"
            for (const item of list)
                promote(item,
                    `You're ${action === "trash" ? "moving" : "deleting"} ${list.length} files from “${acct}” at once.`,
                    `They will also be deleted from your “${acct}” cloud account — on every device signed in to it.`,
                    "cloud-mass-delete")
        }
    }
    return items
}

// ── Modal copy ───────────────────────────────────────────────────────────────

export interface GuardCopy {
    heading: string
    /** Adnan's sentence, then the reason, then what depends on it. */
    body: string
    confirmLabel: string
    /** What the user must type to enable the destructive button. */
    confirmPhrase: string
    /** Offer "Move to Trash" as the recoverable alternative (delete only;
     *  never for cloud — trashing a cloud file still deletes it from the
     *  account once it syncs, so it is not the safe alternative it looks). */
    offerTrash: boolean
    /** Offer the quarantine backup. Never for cloud-only: quarantining a
     *  mount root would copy the whole cloud account to local disk. */
    offerBackup: boolean
    /** What kind of danger this is, for the modal's styling/copy. */
    kind: "system" | "cloud" | "mixed"
}

const ACTION_VERB: Record<GuardAction, string> = {
    delete: "delete", trash: "move to the Trash", move: "move", rename: "rename", "empty-trash": "empty the Trash",
}
const CONFIRM_LABEL: Record<GuardAction, string> = {
    delete: "Delete Anyway", trash: "Move to Trash Anyway", move: "Move Anyway",
    rename: "Rename Anyway", "empty-trash": "Empty Trash Anyway",
}

export function guardCopy(action: GuardAction, items: Classification[]): GuardCopy {
    const prot = items.filter(i => i.protected)
    const shown = prot.length > 0 ? prot : items
    const single = shown.length === 1
    const name = single ? baseName(shown[0].path) : ""
    const heading = action === "empty-trash"
        ? "Are you sure you want to empty the Trash?"
        : single
            ? `Are you sure you want to ${ACTION_VERB[action]} “${name}”?`
            : `Are you sure you want to ${ACTION_VERB[action]} these ${shown.length} system files?`

    const cloudItems = shown.filter(i => i.cloud)
    const kind = cloudItems.length === 0 ? "system"
        : cloudItems.length === shown.length ? "cloud" : "mixed"

    const lines: string[] = []
    if (kind !== "cloud") {
        if (action === "empty-trash")
            lines.push("The Trash contains a system file. Emptying it deletes that file for good — and deleting it could break the system the next time you boot.")
        else
            lines.push(`${single ? "It's a system file." : "These are system files."} ${action === "rename" || action === "move" ? "Moving it" : "Deleting it"} could break the system the next time you boot.`)
    }
    if (kind !== "system") {
        // Plain cloud warning: this is not a local folder, deleting here
        // deletes from the account everywhere / can break the mount.
        const accounts = [...new Set(cloudItems.map(i => i.cloud!.account).filter(Boolean))]
        const acct = accounts.length === 1 ? `“${accounts[0]}”` : "your cloud account"
        if (action === "empty-trash")
            lines.push(`The Trash contains files from ${acct}. Emptying it deletes them for good — including from the cloud account itself, on every device.`)
        else if (cloudItems.some(i => i.cloud!.scope === "root"))
            lines.push(`This is a cloud mount, not an ordinary folder. ${action === "rename" || action === "move" ? "Moving or renaming it" : "Deleting it"} could break the mount — and anything deleted inside it is deleted from ${acct} too, on every device.`)
        else
            lines.push(`These files live in ${acct}. Deleting them here deletes them from the cloud account too — on every device signed in to it.`)
    }
    for (const item of shown.slice(0, 4)) {
        const why = [item.reason, ...item.dependents.slice(0, 2)].filter(Boolean).join(" ")
        if (why) lines.push(why)
        lines.push(item.path)
    }
    if (shown.length > 4) lines.push(`…and ${shown.length - 4} more ${kind === "cloud" ? "cloud files" : "system files"}.`)

    return {
        heading: kind === "cloud" && !single && action !== "empty-trash"
            ? `Are you sure you want to ${ACTION_VERB[action]} these ${shown.length} cloud files?`
            : heading,
        body: lines.join("\n"),
        confirmLabel: CONFIRM_LABEL[action],
        // Deliberate step: type the file's own name. One file → its name;
        // several → DELETE; empty-trash → the words on the button.
        confirmPhrase: action === "empty-trash" ? "Empty Trash" : single ? name : "DELETE",
        offerTrash: action === "delete" && kind === "system",
        offerBackup: kind !== "cloud",
        kind,
    }
}

/** The typed confirmation must match exactly (case-sensitive: names are). */
export function confirmSatisfied(typed: string, phrase: string): boolean {
    return typed.trim() === phrase && phrase.length > 0
}

// ── Quarantine (backup before any confirmed delete) ──────────────────────────

export interface QuarantinePlan {
    /** ~/.local/share/veltrix/quarantine/<timestamp>/ */
    dir: string
    manifestPath: string
    entries: { original: string; stored: string }[]
}

/**
 * Where a confirmed deletion's backup goes: the original absolute path
 * mirrored under quarantine/<timestamp>/files/, plus manifest.json naming
 * every original, why it was protected, and how to put it back. Restore is
 * a copy back to `original` (documented in the manifest itself, so it works
 * from a TTY with no shell running — which is when it will be needed).
 */
export function quarantinePlan(paths: string[], env: GuardEnv, now: Date): QuarantinePlan {
    const data = normalizePath(env.dataHome ?? `${env.home}/.local/share`, env.home)
    const stamp = now.toISOString().replace(/[:.]/g, "-")
    const dir = `${data}/veltrix/quarantine/${stamp}`
    return {
        dir,
        manifestPath: `${dir}/manifest.json`,
        entries: paths.map(p => {
            const original = normalizePath(p, env.home)
            return { original, stored: `${dir}/files${original}` }
        }),
    }
}

export function quarantineManifest(
    plan: QuarantinePlan, action: GuardAction, items: Classification[], now: Date,
): string {
    return JSON.stringify({
        created: now.toISOString(),
        action,
        note: "System-guard backup taken before a confirmed deletion. To restore a file, copy it back to its original path (sudo cp -a if the original is system-owned), then reboot. Example: cp -a files/usr/share/veltrix/config/hypr/hyprland.lua /usr/share/veltrix/config/hypr/hyprland.lua",
        entries: plan.entries.map(e => {
            const item = items.find(i => i.path === e.original)
            return {
                original: e.original,
                stored: e.stored,
                reason: item?.reason ?? "",
                dependents: item?.dependents ?? [],
            }
        }),
    }, null, 2) + "\n"
}

// ── Parsing helpers for the GJS scan ─────────────────────────────────────────

/** Original path from a freedesktop .trashinfo file (Path= is URL-encoded). */
export function parseTrashInfo(text: string): string | null {
    for (const line of text.split("\n")) {
        if (!line.startsWith("Path=")) continue
        const raw = line.slice("Path=".length).trim()
        try { return decodeURIComponent(raw) } catch { return raw }
    }
    return null
}

/**
 * Absolute paths a config/unit names as something it runs: systemd
 * ExecStart=/ExecStartPre= and greetd's `command = "..."`. First token of
 * the command, plus any later absolute-path argument (greetd's command names
 * the greeter config as an argument, and that file is login-critical).
 */
export function parseExecPaths(text: string): string[] {
    const out: string[] = []
    for (const line of text.split("\n")) {
        const t = line.trim()
        let cmd: string | null = null
        const unit = t.match(/^Exec(?:Start|StartPre|StartPost|Stop|Reload)\s*=\s*[-+!:@]*\s*(.+)$/)
        if (unit) cmd = unit[1]
        const greetd = t.match(/^command\s*=\s*"([^"]+)"/)
        if (greetd) cmd = greetd[1]
        if (!cmd) continue
        for (const tok of cmd.split(/\s+/)) {
            const clean = tok.replace(/^["']|["']$/g, "")
            if (clean.startsWith("/") && clean.length > 1) out.push(clean)
        }
    }
    return [...new Set(out)]
}

// ── The guard flow (presenter + operations injected) ─────────────────────────

export interface GuardRequest {
    action: GuardAction
    items: Classification[] // every requested path, classified
    protectedItems: Classification[]
    copy: GuardCopy
}

export type GuardDecision =
    | { kind: "cancel" }
    | { kind: "backup-only" } // quarantine a copy, keep the original, done
    | { kind: "trash" } // recoverable alternative to permanent delete
    | { kind: "confirm"; backup: boolean }

export interface GuardDeps {
    /** Show the modal. Absent/null = no surface registered: fail closed. */
    present?: ((req: GuardRequest) => Promise<GuardDecision>) | null
    trash: (paths: string[]) => Promise<void>
    remove: (paths: string[]) => Promise<void>
    /** Copy paths into quarantine; resolves to the quarantine dir. */
    quarantine: (paths: string[], action: GuardAction, items: Classification[]) => Promise<string>
}

export interface GuardOutcome {
    /** The requested operation happened (or, for move/rename, is allowed). */
    done: boolean
    outcome:
        | "proceeded" // nothing protected; no modal, no friction
        | "confirmed" // modal shown, user typed the name and confirmed
        | "trashed-instead" // user picked the recoverable alternative
        | "backed-up-only" // user picked Back Up First; original kept
        | "cancelled" // user cancelled — nothing was touched
        | "blocked-no-presenter" // protected, but no modal surface: fail closed
        | "backup-failed" // quarantine failed; deletion aborted, nothing touched
    items: Classification[]
    quarantineDir?: string
}

/**
 * Gate one file operation. Unprotected paths proceed with zero friction.
 * Protected paths stop at the modal; Cancel (the default, Enter, Esc, window
 * close) touches nothing. A confirmed delete quarantines first when backup
 * is on (the modal defaults it on) and aborts if the backup fails.
 *
 * For move/rename the guard only gates: `done: true` means "allowed, go
 * ahead" and the caller performs the rename/move itself. For delete/trash/
 * empty-trash the guard performs the operation through deps.
 */
export async function runGuard(
    paths: string[], action: GuardAction, env: GuardEnv,
    refs: ReverseReference[], deps: GuardDeps,
): Promise<GuardOutcome> {
    const items = classifyForAction(paths, action, env, refs)
    const protectedItems = items.filter(i => i.protected)
    // Quarantine copies local files; a cloud mount root must never be
    // "backed up" by copying the whole account (and the modal does not
    // offer it for cloud-only — this is the belt to that braces).
    const quarantinable = protectedItems.filter(i => !i.cloud)
    const perform = async (how: "remove" | "trash") => {
        if (action === "move" || action === "rename") return // gate only
        if (how === "trash") await deps.trash(paths)
        else await deps.remove(paths)
    }

    if (protectedItems.length === 0) {
        await perform(action === "trash" ? "trash" : "remove")
        return { done: true, outcome: "proceeded", items }
    }

    if (!deps.present)
        return { done: false, outcome: "blocked-no-presenter", items }

    const decision = await deps.present({
        action, items, protectedItems, copy: guardCopy(action, items),
    })

    switch (decision.kind) {
        case "cancel":
            return { done: false, outcome: "cancelled", items }
        case "backup-only": {
            if (quarantinable.length === 0)
                return { done: false, outcome: "backed-up-only", items }
            const dir = await deps.quarantine(quarantinable.map(i => i.path), action, items)
            return { done: false, outcome: "backed-up-only", items, quarantineDir: dir }
        }
        case "trash":
            // The Trash IS the backup: recoverable, so no quarantine copy.
            await deps.trash(paths)
            return { done: true, outcome: "trashed-instead", items }
        case "confirm": {
            let dir: string | undefined
            if (decision.backup && quarantinable.length > 0) {
                try {
                    dir = await deps.quarantine(quarantinable.map(i => i.path), action, items)
                } catch {
                    return { done: false, outcome: "backup-failed", items }
                }
            }
            await perform(action === "trash" ? "trash" : "remove")
            return { done: true, outcome: "confirmed", items, quarantineDir: dir }
        }
    }
}
