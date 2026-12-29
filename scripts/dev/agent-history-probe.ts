// agent-history-probe — Assistant conversation History, proven headless.
//
//   ./scripts/bundle.sh --js scripts/dev/agent-history-probe.ts /tmp/agent-history-probe.js
//   gjs -m /tmp/agent-history-probe.js            # unit: store + daemon restore
//   XDG_STATE_HOME=$(mktemp -d) xvfb-run gjs -m /tmp/agent-history-probe.js shot <out.png>
//
// Unit mode drives core/AgentHistory.ts against a temp dir (save / load /
// search / rename / delete / clear / corrupt-quarantine / perms / atomicity)
// and the REAL bin/veltrix-agent restore door (context in → session.json out).
// Shot mode seeds labelled [seed] conversations, opens the shipped
// AgentIsland with its history sidebar up, and snapshots it.

import GLib from "gi://GLib"
import Gio from "gi://Gio"
import {
    ConversationStore, autoTitle, relativeGroup, searchRecords, validateRecord,
    type ConversationRecord,
} from "../../ui/shell/core/AgentHistory"

const mode = ARGV[0] || "unit"
let failures = 0
const check = (name: string, ok: boolean, detail = "") => {
    print(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`)
    if (!ok) failures++
}

const DAY = 86_400_000
function seedRecord(id: string, title: string, updatedAt: number, provider: string, model: string,
                    user: string, assistant: string): ConversationRecord {
    return {
        version: 1, id, title, createdAt: updatedAt - 60_000, updatedAt, provider, model,
        transcript: [
            { role: "user", text: user, tools: [] },
            { role: "assistant", text: assistant, tools: [
                { id: "t1", name: "list_windows", summary: "Listed open windows", ok: true, resultSummary: "3 windows" },
            ] },
        ],
        modelHistory: [
            { role: "user", text: user },
            { role: "assistant", text: assistant, toolUses: [] },
        ],
    }
}

function unit() {
    const dir = GLib.dir_make_tmp("veltrix-history-probe-XXXXXX")
    const storeDir = `${dir}/conversations`
    const store = new ConversationStore(storeDir)
    const now = Date.now()

    // autoTitle / relativeGroup (pure)
    check("autoTitle first line", autoTitle("Fix my wifi please\nmore detail") === "Fix my wifi please")
    check("autoTitle truncates at word", autoTitle("word ".repeat(30)).endsWith("…"))
    check("autoTitle never empty", autoTitle("   \n ") === "New conversation")
    check("relativeGroup today", relativeGroup(now, now) === "today")
    check("relativeGroup yesterday", relativeGroup(now - DAY, now) === "yesterday")
    check("relativeGroup week", relativeGroup(now - 3 * DAY, now) === "week")
    check("relativeGroup older", relativeGroup(now - 90 * DAY, now) === "older")
    check("validateRecord rejects junk", validateRecord({ version: 99 }) === null && validateRecord("x") === null)

    // save + load + perms + atomicity
    const a = seedRecord("aaa-1", "Wifi keeps dropping", now, "kilo", "", "Why does wifi drop?", "Your adapter roams between bands.")
    const b = seedRecord("bbb-2", "Dark mode schedule", now - DAY, "ollama", "llama3.1", "Dark mode at sunset?", "Done — sunset to sunrise.")
    const c = seedRecord("ccc-3", "Screenshot shortcut", now - 40 * DAY, "anthropic", "claude-sonnet", "How do I screenshot?", "Super+Shift+S.")
    check("save a/b/c", store.save(a) && store.save(b) && store.save(c))
    store.setCurrentId("aaa-1")
    const loaded = store.loadAll()
    check("loadAll newest first", loaded.records.map(r => r.id).join(",") === "aaa-1,bbb-2,ccc-3")
    check("loadAll no quarantine", loaded.quarantined.length === 0)
    check("current pointer", store.currentId() === "aaa-1")
    const modeOf = (p: string) => Gio.File.new_for_path(p)
        .query_info("unix::mode", Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32("unix::mode") & 0o777
    check("conversation file 0600", modeOf(`${storeDir}/aaa-1.json`) === 0o600, modeOf(`${storeDir}/aaa-1.json`).toString(8))
    check("conversations dir 0700", modeOf(storeDir) === 0o700, modeOf(storeDir).toString(8))
    check("pointer 0600", modeOf(`${storeDir}/current`) === 0o600)
    const names = Gio.File.new_for_path(storeDir).enumerate_children("standard::name", Gio.FileQueryInfoFlags.NONE, null)
    const leftovers: string[] = []
    let info: Gio.FileInfo | null
    while ((info = names.next_file(null)) !== null)
        if (!/^[a-z0-9-]+\.json$/.test(info.get_name()) && info.get_name() !== "current") leftovers.push(info.get_name())
    check("atomic writes leave no temp files", leftovers.length === 0, leftovers.join(","))

    // resume context round-trips byte-for-byte through the record
    const resumed = loaded.records.find(r => r.id === "bbb-2")!
    check("resume context preserved", JSON.stringify(resumed.modelHistory) === JSON.stringify(b.modelHistory)
        && resumed.transcript[1].tools[0].summary === "Listed open windows")

    // search: title, content, tool summary, multi-term AND
    check("search title", searchRecords(loaded.records, "wifi").map(r => r.id).join() === "aaa-1")
    check("search content", searchRecords(loaded.records, "sunset").map(r => r.id).join() === "bbb-2")
    check("search tool summary", searchRecords(loaded.records, "listed windows").length === 3)
    check("search AND terms", searchRecords(loaded.records, "wifi sunset").length === 0)
    check("search empty = all", searchRecords(loaded.records, "  ").length === 3)

    // rename = save with new title; persists across a fresh store (restart)
    const renamed = { ...a, title: "Wifi roaming fix" }
    check("rename save", store.save(renamed))
    const store2 = new ConversationStore(storeDir)
    check("rename survives restart", store2.loadAll().records.find(r => r.id === "aaa-1")?.title === "Wifi roaming fix")

    // corrupt file: quarantined, others load, never throws
    GLib.file_set_contents(`${storeDir}/ddd-4.json`, "{not json!!")
    GLib.file_set_contents(`${storeDir}/eee-5.json`, JSON.stringify({ version: 1, id: "eee-5", transcript: "nope" }))
    const afterCorrupt = store2.loadAll()
    check("corrupt quarantined, good load", afterCorrupt.records.length === 3 && afterCorrupt.quarantined.length === 2,
        `records=${afterCorrupt.records.length} quarantined=${afterCorrupt.quarantined.length}`)
    check("quarantine keeps bytes aside", afterCorrupt.quarantined.every(p => GLib.file_test(p, GLib.FileTest.EXISTS)))

    // delete single: file really gone; deleting current clears pointer
    store2.remove("aaa-1")
    check("delete unlinks file", !GLib.file_test(`${storeDir}/aaa-1.json`, GLib.FileTest.EXISTS))
    check("delete current clears pointer", store2.currentId() === null)
    check("delete leaves others", store2.loadAll().records.length === 2)

    // clear all
    store2.setCurrentId("bbb-2")
    store2.clearAll()
    check("clearAll empties shelf", store2.loadAll().records.length === 0 && store2.currentId() === null)

    daemonRestore(dir)
}

function daemonRestore(dir: string) {
    // The real daemon, isolated state: {t:"restore"} must land the saved
    // model context in session.json (what the next turn / next boot reads).
    const repo = GLib.getenv("VELTRIX_REPO") || GLib.get_current_dir()
    const stateHome = `${dir}/state`
    GLib.mkdir_with_parents(stateHome, 0o700)
    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
    })
    launcher.setenv("XDG_STATE_HOME", stateHome, true)
    launcher.setenv("HOME", dir, true)
    let proc: Gio.Subprocess
    try {
        proc = launcher.spawnv(["gjs", "-m", `${repo}/bin/veltrix-agent`])
    } catch (e) {
        check("daemon restore spawn", false, String(e))
        finish()
        return
    }
    const history = [
        { role: "user", text: "remember the lighthouse" },
        { role: "assistant", text: "The lighthouse keeper story.", toolUses: [] },
        { role: "bogus", text: "must be dropped" },
    ]
    const stdin = new Gio.DataOutputStream({ base_stream: proc.get_stdin_pipe()! })
    stdin.put_string(JSON.stringify({ t: "restore", history }) + "\n", null)
    stdin.flush(null)
    // Poll for session.json (daemon writes it inside the restore handler).
    const sessionFile = `${stateHome}/veltrix/agent/session.json`
    let tries = 0
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
        tries++
        if (GLib.file_test(sessionFile, GLib.FileTest.EXISTS)) {
            const [ok, bytes] = GLib.file_get_contents(sessionFile)
            const data = ok ? JSON.parse(new TextDecoder().decode(bytes)) : null
            check("daemon restore persists context",
                Array.isArray(data?.history) && data.history.length === 2
                && data.history[0].text === "remember the lighthouse",
                JSON.stringify(data?.history?.length))
            const m = Gio.File.new_for_path(sessionFile)
                .query_info("unix::mode", Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32("unix::mode") & 0o777
            check("daemon session.json 0600", m === 0o600, m.toString(8))
            try { proc.force_exit() } catch {}
            finish()
            return GLib.SOURCE_REMOVE
        }
        if (tries > 50) {
            check("daemon restore persists context", false, "session.json never appeared")
            try { proc.force_exit() } catch {}
            finish()
            return GLib.SOURCE_REMOVE
        }
        return GLib.SOURCE_CONTINUE
    })
}

function finish() {
    print(failures ? `agent-history-probe: ${failures} FAILURE(S)` : "agent-history-probe: all checks passed")
    imports.system.exit(failures ? 1 : 0)
}

async function shot(outPng: string) {
    // Seed BEFORE AgentService is imported (it loads the shelf at module
    // evaluation): labelled [seed] chats across the relative-date groups.
    const stateHome = GLib.getenv("XDG_STATE_HOME")
    if (!stateHome) { print("shot needs XDG_STATE_HOME set to a temp dir"); imports.system.exit(2) }
    const store = new ConversationStore(`${stateHome}/veltrix/agent/conversations`)
    const now = Date.now()
    const seeds = [
        seedRecord("seed-today", "[seed] Why does my wifi keep dropping?", now - 5 * 60_000, "kilo", "",
            "Why does my wifi keep dropping?", "Your adapter is roaming between the 2.4 and 5 GHz bands. Pinning it to 5 GHz should stop the drops."),
        seedRecord("seed-yesterday", "[seed] Dark mode at sunset", now - DAY - 3_600_000, "ollama", "llama3.1",
            "Turn on dark mode at sunset", "Done — dark from sunset to sunrise, every day."),
        seedRecord("seed-week", "[seed] Tidy my downloads folder", now - 3 * DAY, "kilo", "",
            "Tidy my downloads folder", "Sorted 42 files into Images, Documents and Archives."),
        seedRecord("seed-month", "[seed] Screenshot shortcut", now - 12 * DAY, "anthropic", "claude-sonnet-4-5",
            "How do I take a screenshot?", "Super+Shift+S captures a region; Super+Print takes the whole screen."),
        seedRecord("seed-older", "[seed] Make the dock smaller", now - 60 * DAY, "kilo", "",
            "Make the dock smaller", "Dock icon size is now 40px. Say the word if you want it smaller still."),
    ]
    for (const s of seeds) store.save(s)
    store.setCurrentId("seed-today")
    print(`seeded ${seeds.length} [seed] conversations under ${stateHome}`)

    await import("./gtk-init")
    const Gtk = (await import("gi://Gtk?version=4.0")).default
    const Gdk = (await import("gi://Gdk?version=4.0")).default
    const AgentIsland = (await import("../../ui/shell/surfaces/island/AgentIsland")).default
    const { SHELL_ROOT } = await import("../../ui/shell/core/Paths")

    const display = Gdk.Display.get_default()!
    for (const css of [`${SHELL_ROOT}/../lib/veltrix-kit/kit.css`, GLib.getenv("VELTRIX_PROBE_CSS") || `${SHELL_ROOT}/style.css`]) {
        try {
            const provider = new Gtk.CssProvider()
            provider.load_from_path(css)
            Gtk.StyleContext.add_provider_for_display(display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        } catch (e) { print(`css ${css}: ${e}`) }
    }
    const bgCss = new Gtk.CssProvider()
    // Backdrop only: the shipped sheets carry the (dark) token set; a probe
    // token override here once painted light ink on dark glass.
    bgCss.load_from_string(`.probe-bg { background: #101014; padding: 24px; }`)
    Gtk.StyleContext.add_provider_for_display(display, bgCss, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION + 1)

    const win = new Gtk.Window({ title: "Assistant — History [seed]", default_width: 780, default_height: 820 })
    win.add_css_class("veltrix-bar-window")
    const bg = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, hexpand: true, vexpand: true })
    bg.add_css_class("probe-bg")
    const island = AgentIsland() as any
    bg.append(island)
    win.set_child(bg)
    win.present()
    island.openHistory()
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 900, () => {
        try {
            const paintable = Gtk.WidgetPaintable.new(win)
            const snapshot = Gtk.Snapshot.new()
            paintable.snapshot(snapshot, win.get_width(), win.get_height())
            const node = snapshot.to_node()
            const renderer = win.get_native()?.get_renderer()
            if (node && renderer) {
                renderer.render_texture(node, null).save_to_png(outPng)
                print(`wrote ${outPng}`)
            } else print("snapshot failed: no node/renderer")
        } catch (e) { print(`snapshot failed: ${e}`) }
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { imports.system.exit(0); return GLib.SOURCE_REMOVE })
        return GLib.SOURCE_REMOVE
    })
}

if (mode === "shot") {
    shot(ARGV[1] || "/tmp/agent-history.png").catch(e => { print(`shot failed: ${e?.stack || e}`); imports.system.exit(1) })
    const loop = GLib.MainLoop.new(null, false)
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30000, () => { loop.quit(); return GLib.SOURCE_REMOVE })
    loop.run()
} else {
    unit()
    const loop = GLib.MainLoop.new(null, false)
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30000, () => { loop.quit(); return GLib.SOURCE_REMOVE })
    loop.run()
}
