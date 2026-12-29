// Unit tests for the system guard logic (core/system-guard-logic.ts).
// Run: node ui/shell/core/system-guard.test.mjs   (pure logic, no GTK/GJS)
//
// The centrepiece simulates 2026-12-28 exactly: a Downloads tree that the
// system symlink /usr/share/veltrix/config/hypr/hyprland.lua and the marker
// ~/.config/veltrix/.dev point INTO. Deleting that ordinary-looking folder
// broke login and the shell; the guard must stop it.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
    classify, classifyForAction, confirmSatisfied, guardCopy, MASS_CLOUD_DELETE,
    parseExecPaths, parseTrashInfo, quarantineManifest, quarantinePlan, runGuard,
} from "./system-guard-logic.ts"
import {
    displayLabel, fallbackAccounts, parseCloudStatus, providerLabel, providerLogoFile,
} from "../surfaces/system-guard/cloud.ts"

let passed = 0
const test = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`) }

// ── Simulated machine ────────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "veltrix-guard-"))
const home = path.join(tmp, "home")
const tree = path.join(home, "Downloads", "veltrix-install", "veltrix-2.3.3")
fs.mkdirSync(path.join(tree, "config", "hypr"), { recursive: true })
fs.mkdirSync(path.join(tree, "ui", "shell"), { recursive: true })
fs.writeFileSync(path.join(tree, "config", "hypr", "hyprland.lua"), "-- session config\n")
fs.writeFileSync(path.join(tree, "ui", "shell", "app.ts"), "// shell entry\n")
fs.mkdirSync(path.join(home, ".config", "veltrix"), { recursive: true })
fs.writeFileSync(path.join(home, ".config", "veltrix", ".dev"), tree + "\n")
fs.mkdirSync(path.join(home, "Documents"), { recursive: true })
fs.writeFileSync(path.join(home, "Documents", "notes.txt"), "mine\n")

const env = { home, configHome: path.join(home, ".config"), dataHome: path.join(home, ".local", "share") }
// What core/systemGuard.ts's scan would find on that machine:
const refs = [
    { source: "/usr/share/veltrix/config/hypr/hyprland.lua",
      target: path.join(tree, "config", "hypr", "hyprland.lua"),
      dependent: "Your login screen needs this file to start.",
      severity: "critical", kind: "symlink" },
    { source: path.join(home, ".config", "veltrix", ".dev"),
      target: tree,
      dependent: "Veltrix's bar and dock run from this folder.",
      severity: "session", kind: "marker" },
]

// Fake operations on the real temp fs, recording every call.
function fakeDeps(decision) {
    const calls = { present: [], trash: [], remove: [], quarantine: [] }
    return {
        calls,
        present: decision === null ? null : async req => { calls.present.push(req); return decision },
        trash: async ps => { calls.trash.push(ps) },
        remove: async ps => { calls.remove.push(ps); ps.forEach(p => fs.rmSync(p, { recursive: true, force: true })) },
        quarantine: async (ps, action, items) => {
            calls.quarantine.push(ps)
            const plan = quarantinePlan(ps, env, new Date())
            for (const e of plan.entries) {
                fs.mkdirSync(path.dirname(e.stored), { recursive: true })
                fs.cpSync(e.original, e.stored, { recursive: true })
            }
            fs.mkdirSync(plan.dir, { recursive: true })
            fs.writeFileSync(plan.manifestPath, quarantineManifest(plan, action, items, new Date()))
            return plan.dir
        },
    }
}

await test("protected system files classify protected with plain-words dependents", () => {
    for (const p of [
        "/usr/share/veltrix/config/hypr/hyprland.lua",
        "/usr/bin/veltrix-greeter",
        "/etc/greetd/config.toml",
        "/boot/vmlinuz-linux",
        "/var/lib/greetd",
        "/usr/lib/systemd/system/greetd.service",
        path.join(home, ".config", "veltrix", ".dev"),
        path.join(home, ".config", "veltrix"),
        home,
        "/",
    ]) {
        const c = classify(p, env, refs)
        assert.equal(c.protected, true, p)
        assert.ok(c.dependents.length > 0, p)
        assert.ok(c.reason.length > 0, p)
    }
    const lua = classify("/usr/share/veltrix/config/hypr/hyprland.lua", env, refs)
    assert.match(lua.dependents.join(" "), /login screen/)
    assert.equal(lua.severity, "critical")
})

await test("2026-12-28: deleting the Downloads tree the system points into is blocked", async () => {
    for (const p of [
        path.join(home, "Downloads"),
        path.join(home, "Downloads", "veltrix-install"),
        tree,
        path.join(tree, "ui", "shell", "app.ts"),
        path.join(tree, "config", "hypr", "hyprland.lua"),
    ]) {
        const c = classify(p, env, refs)
        assert.equal(c.protected, true, p)
        assert.match(c.matchedBy, /^reverse-ref:/, p)
    }
    const deps = fakeDeps({ kind: "cancel" })
    const r = await runGuard([path.join(home, "Downloads", "veltrix-install")], "delete", env, refs, deps)
    assert.equal(r.done, false)
    assert.equal(r.outcome, "cancelled")
    assert.equal(deps.calls.present.length, 1, "modal shown")
    assert.equal(deps.calls.remove.length, 0, "nothing deleted")
    assert.ok(fs.existsSync(path.join(tree, "ui", "shell", "app.ts")), "tree intact after cancel")
    const copy = deps.calls.present[0].copy
    assert.match(copy.heading, /Are you sure you want to delete “veltrix-install”\?/)
    assert.match(copy.body, /system file/)
    assert.match(copy.body, /break the system the next time you boot/)
    assert.match(copy.body, /login screen|bar and dock/)
    assert.equal(copy.confirmPhrase, "veltrix-install")
    assert.equal(copy.offerTrash, true)
})

await test("without reverse references the Downloads tree would slip through (why the scan exists)", () => {
    assert.equal(classify(tree, env, []).protected, false)
})

await test("normal user files delete with zero friction — no modal", async () => {
    const notes = path.join(home, "Documents", "notes.txt")
    assert.equal(classify(notes, env, refs).protected, false)
    assert.equal(classify(path.join(home, ".config", "someapp", "settings.json"), env, refs).protected, false)
    assert.equal(classify(path.join(home, "Downloads", "photo.png"), env, refs).protected, false)
    const deps = fakeDeps({ kind: "cancel" })
    const r = await runGuard([notes], "delete", env, refs, deps)
    assert.equal(r.outcome, "proceeded")
    assert.equal(deps.calls.present.length, 0)
    assert.equal(fs.existsSync(notes), false)
})

await test("cancel truly cancels: no delete, no trash, no quarantine", async () => {
    const target = path.join(home, ".config", "veltrix", ".dev")
    const deps = fakeDeps({ kind: "cancel" })
    const r = await runGuard([target], "delete", env, refs, deps)
    assert.equal(r.outcome, "cancelled")
    assert.deepEqual([deps.calls.remove.length, deps.calls.trash.length, deps.calls.quarantine.length], [0, 0, 0])
    assert.ok(fs.existsSync(target))
})

await test("typed confirmation must match the file name exactly", () => {
    assert.equal(confirmSatisfied("veltrix-install", "veltrix-install"), true)
    assert.equal(confirmSatisfied("Veltrix-Install", "veltrix-install"), false)
    assert.equal(confirmSatisfied("", "veltrix-install"), false)
    assert.equal(confirmSatisfied("delete", "veltrix-install"), false)
})

await test("confirmed delete quarantines a backup first, then deletes", async () => {
    const victim = path.join(tree, "config", "hypr", "hyprland.lua")
    const deps = fakeDeps({ kind: "confirm", backup: true })
    const r = await runGuard([victim], "delete", env, refs, deps)
    assert.equal(r.outcome, "confirmed")
    assert.equal(fs.existsSync(victim), false, "deleted after confirm")
    assert.ok(r.quarantineDir && r.quarantineDir.includes("veltrix/quarantine/"), r.quarantineDir)
    const stored = path.join(r.quarantineDir, "files", victim)
    assert.ok(fs.existsSync(stored), "quarantined copy exists at mirrored path")
    assert.equal(fs.readFileSync(stored, "utf8"), "-- session config\n")
    const manifest = JSON.parse(fs.readFileSync(path.join(r.quarantineDir, "manifest.json"), "utf8"))
    assert.equal(manifest.entries[0].original, victim)
    assert.match(manifest.note, /restore/i)
})

await test("backup failure aborts the deletion — nothing touched", async () => {
    const target = path.join(home, ".config", "veltrix", ".dev")
    const deps = fakeDeps({ kind: "confirm", backup: true })
    deps.quarantine = async () => { throw new Error("disk full") }
    const r = await runGuard([target], "delete", env, refs, deps)
    assert.equal(r.outcome, "backup-failed")
    assert.equal(r.done, false)
    assert.equal(deps.calls.remove.length, 0)
    assert.ok(fs.existsSync(target))
})

await test("Move to Trash alternative trashes instead of permanently deleting", async () => {
    const deps = fakeDeps({ kind: "trash" })
    const r = await runGuard([tree], "delete", env, refs, deps)
    assert.equal(r.outcome, "trashed-instead")
    assert.equal(deps.calls.trash.length, 1)
    assert.equal(deps.calls.remove.length, 0)
})

await test("Back Up First quarantines and keeps the original", async () => {
    const deps = fakeDeps({ kind: "backup-only" })
    const r = await runGuard([tree], "delete", env, refs, deps)
    assert.equal(r.outcome, "backed-up-only")
    assert.equal(r.done, false)
    assert.ok(fs.existsSync(path.join(tree, "ui", "shell", "app.ts")), "original kept")
    assert.ok(fs.existsSync(path.join(r.quarantineDir, "files", tree, "ui", "shell", "app.ts")))
})

await test("no modal surface registered = fail closed, never silently delete", async () => {
    const deps = fakeDeps(null)
    const r = await runGuard(["/etc/greetd/config.toml"], "delete", env, refs, deps)
    assert.equal(r.outcome, "blocked-no-presenter")
    assert.equal(deps.calls.remove.length, 0)
})

await test("empty-trash containing a system file warns; ordinary trash does not", async () => {
    const deps = fakeDeps({ kind: "cancel" })
    const r = await runGuard(
        [path.join(home, "Documents", "old.txt"), "/usr/share/veltrix/config/hypr/hyprland.lua"],
        "empty-trash", env, refs, deps)
    assert.equal(r.outcome, "cancelled")
    assert.equal(deps.calls.present.length, 1)
    assert.match(deps.calls.present[0].copy.heading, /empty the Trash/)
    assert.equal(deps.calls.present[0].copy.confirmPhrase, "Empty Trash")
    assert.equal(deps.calls.remove.length, 0, "trash not emptied")

    const deps2 = fakeDeps({ kind: "cancel" })
    const r2 = await runGuard([path.join(home, "Documents", "old.txt")], "empty-trash", env, refs, deps2)
    assert.equal(r2.outcome, "proceeded")
    assert.equal(deps2.calls.present.length, 0)
})

await test("rename/move are gated only — guard never performs them itself", async () => {
    const deps = fakeDeps({ kind: "cancel" })
    const r = await runGuard([tree], "rename", env, refs, deps)
    assert.equal(r.done, false)
    const deps2 = fakeDeps({ kind: "confirm", backup: false })
    const r2 = await runGuard([tree], "rename", env, refs, deps2)
    assert.equal(r2.done, true, "allowed; caller renames")
    assert.deepEqual([deps2.calls.remove.length, deps2.calls.trash.length], [0, 0])
    assert.match(deps2.calls.present[0].copy.heading, /rename/)
})

await test("trashinfo and unit/greetd parsing feed the scan", () => {
    assert.equal(
        parseTrashInfo("[Trash Info]\nPath=/usr/share/veltrix/config/hypr/hyprland.lua\nDeletionDate=2026-12-28T00:00:00\n"),
        "/usr/share/veltrix/config/hypr/hyprland.lua")
    assert.equal(parseTrashInfo("Path=/home/a/My%20File.txt\n"), "/home/a/My File.txt")
    assert.deepEqual(
        parseExecPaths('[Service]\nExecStart=/usr/bin/veltrix-greeter-session\nExecStartPre=-/bin/true\n'),
        ["/usr/bin/veltrix-greeter-session", "/bin/true"])
    assert.deepEqual(
        parseExecPaths('[default_session]\ncommand = "Hyprland --config /etc/greetd/hyprland-greeter.lua"\n'),
        ["/etc/greetd/hyprland-greeter.lua"])
})

await test("modal copy names the file, the dependent, and Adnan's warning", () => {
    const items = [classify("/etc/greetd/config.toml", env, refs)]
    const copy = guardCopy("delete", items)
    assert.match(copy.heading, /“config\.toml”/)
    assert.match(copy.body, /It's a system file\. Deleting it could break the system the next time you boot\./)
    assert.match(copy.body, /login screen/)
    assert.match(copy.body, /\/etc\/greetd\/config\.toml/)
    assert.equal(copy.confirmLabel, "Delete Anyway")
})

// ── Cloud mounts (~/Cloud/<name>, veltrix-cloud contract) ───────────────────
const cloudRoot = path.join(home, "Cloud", "My Drive")
fs.mkdirSync(path.join(cloudRoot, "Docs"), { recursive: true })
for (let i = 0; i < MASS_CLOUD_DELETE + 2; i++)
    fs.writeFileSync(path.join(cloudRoot, "Docs", `f${i}.txt`), "cloud\n")

await test("cloud mount root is protected: trash/delete/rename stop at the modal", async () => {
    const c = classify(cloudRoot, env, refs)
    assert.equal(c.protected, true)
    assert.equal(c.severity, "cloud")
    assert.equal(c.cloud.scope, "root")
    assert.equal(c.cloud.account, "My Drive")
    assert.match(c.dependents.join(" "), /break the .* mount/)
    assert.match(c.dependents.join(" "), /deleted from your cloud account too/)
    // ~/Cloud itself (every mount) and a lookalike sibling are handled right.
    assert.equal(classify(path.join(home, "Cloud"), env, refs).protected, true)
    assert.equal(classify(path.join(home, "Cloudy", "x"), env, refs).protected, false)

    for (const action of ["trash", "delete", "rename"]) {
        const deps = fakeDeps({ kind: "cancel" })
        const r = await runGuard([cloudRoot], action, env, refs, deps)
        assert.equal(r.outcome, "cancelled", action)
        assert.equal(deps.calls.present.length, 1, action)
        assert.deepEqual([deps.calls.remove.length, deps.calls.trash.length], [0, 0], action)
        const copy = deps.calls.present[0].copy
        assert.equal(copy.kind, "cloud", action)
        assert.match(copy.body, /cloud mount, not an ordinary folder/, action)
        assert.match(copy.body, /deleted from .* too, on every device/, action)
        assert.equal(copy.offerTrash, false, "trash is not a safe alternative for cloud")
        assert.equal(copy.offerBackup, false, "no quarantining a whole cloud account")
        assert.equal(copy.confirmPhrase, "My Drive", action)
    }
    assert.ok(fs.existsSync(path.join(cloudRoot, "Docs", "f0.txt")), "mount intact after cancels")
})

await test("one ordinary cloud file is zero-friction; a mass delete is guarded", async () => {
    const one = path.join(cloudRoot, "Docs", "f0.txt")
    assert.equal(classify(one, env, refs).protected, false)
    assert.equal(classify(one, env, refs).cloud.scope, "inside")
    const deps = fakeDeps({ kind: "cancel" })
    const r = await runGuard([one], "trash", env, refs, deps)
    assert.equal(r.outcome, "proceeded")
    assert.equal(deps.calls.present.length, 0)
    assert.equal(deps.calls.trash.length, 1)

    const few = Array.from({ length: MASS_CLOUD_DELETE - 1 }, (_, i) => path.join(cloudRoot, "Docs", `f${i}.txt`))
    assert.ok(classifyForAction(few, "delete", env, refs).every(i => !i.protected), "below threshold proceeds")

    const many = Array.from({ length: MASS_CLOUD_DELETE }, (_, i) => path.join(cloudRoot, "Docs", `f${i}.txt`))
    const items = classifyForAction(many, "delete", env, refs)
    assert.ok(items.every(i => i.protected && i.matchedBy === "cloud-mass-delete"))
    const deps2 = fakeDeps({ kind: "cancel" })
    const r2 = await runGuard(many, "delete", env, refs, deps2)
    assert.equal(r2.outcome, "cancelled")
    assert.equal(deps2.calls.remove.length, 0)
    const copy = deps2.calls.present[0].copy
    assert.match(copy.heading, new RegExp(`${MASS_CLOUD_DELETE} cloud files`))
    assert.match(copy.body, /deletes them from the cloud account too/)
    assert.equal(copy.confirmPhrase, "DELETE")
    // Mass split across two mounts is not one account's mass delete.
    const split = [...many.slice(0, 5), ...many.slice(0, 5).map(p => p.replace("My Drive", "Other"))]
    assert.ok(classifyForAction(split, "delete", env, refs).every(i => !i.protected))
})

await test("emptying Trash containing cloud files warns; ordinary trash does not", async () => {
    const deps = fakeDeps({ kind: "cancel" })
    const r = await runGuard(
        [path.join(home, "Documents", "old.txt"), path.join(cloudRoot, "Docs", "f1.txt")],
        "empty-trash", env, refs, deps)
    assert.equal(r.outcome, "cancelled")
    assert.equal(deps.calls.present.length, 1)
    const copy = deps.calls.present[0].copy
    assert.match(copy.body, /Trash contains files from “My Drive”/)
    assert.match(copy.body, /including from the cloud account itself/)
    assert.equal(copy.confirmPhrase, "Empty Trash")
    assert.equal(deps.calls.remove.length, 0)
})

await test("confirmed cloud delete never quarantines the mount", async () => {
    const deps = fakeDeps({ kind: "confirm", backup: true })
    const r = await runGuard([cloudRoot], "delete", env, refs, deps)
    assert.equal(r.outcome, "confirmed")
    assert.equal(deps.calls.quarantine.length, 0, "whole cloud account not copied to quarantine")
    assert.equal(deps.calls.remove.length, 1)
})

await test("veltrix-cloud status parsing: mounted, offline, logos, junk", () => {
    const accounts = parseCloudStatus(JSON.stringify({ remotes: [
        { name: "My Drive", provider: "google-drive", mounted: true, mount_path: "~/Cloud/My Drive", mount_state: "mounted" },
        { name: "Work", provider: "onedrive", mounted: false, mount_path: "/home/a/Cloud/Work", mount_state: "offline" },
        { name: "Bucket", provider: "s3", mounted: false, state: "offline" },
        { provider: "dropbox" },
        "junk",
    ] }), "/home/a")
    assert.equal(accounts.length, 3)
    assert.equal(accounts[0].mountPath, "/home/a/Cloud/My Drive")
    assert.equal(accounts[0].mounted, true)
    assert.equal(accounts[1].mounted, false)
    assert.equal(providerLabel(accounts[0].provider), "Google Drive")
    assert.equal(providerLabel(accounts[1].provider), "OneDrive")
    assert.equal(displayLabel(accounts[2]), "Bucket")
    // Real provider logos for every shipped provider; none for unknown.
    for (const [id, file] of [["google-drive", "google-drive.svg"], ["drive", "google-drive.svg"],
        ["onedrive", "onedrive.svg"], ["dropbox", "dropbox.svg"], ["box", "box.svg"],
        ["pcloud", "pcloud.svg"], ["mega", "mega.svg"], ["webdav", "webdav.svg"],
        ["s3", "s3.svg"], ["Amazon S3", "s3.svg"]])
        assert.equal(providerLogoFile(id), file, id)
    assert.equal(providerLogoFile("nosuchcloud"), null)
    assert.equal(displayLabel(accounts[0]), "My Drive")
    assert.equal(parseCloudStatus("not json", "/home/a"), null, "unreadable status → fallback scan")
    assert.deepEqual(parseCloudStatus("[]", "/home/a"), [])
    const fb = fallbackAccounts([
        { name: "Empty", path: "/home/a/Cloud/Empty", mounted: false },
        { name: ".hidden", path: "/home/a/Cloud/.hidden", mounted: true },
    ])
    assert.equal(fb.length, 1)
    assert.equal(fb[0].fallback, true)
    assert.equal(fb[0].state, "offline")
})


fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${passed} tests passed`)
