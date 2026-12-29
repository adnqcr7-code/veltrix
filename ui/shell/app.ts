// MUST be first: captures the asset root and moves the process CWD to $HOME
// before anything else can spawn a child or read the CWD.
import { SHELL_ROOT, readShellVersion } from "./core/Paths"
import app from "../lib/veltrix-kit/platform/host"
import { useNoGtkTheme } from "../lib/veltrix-kit/platform/gtk-theme"
import Gdk from "gi://Gdk?version=4.0"
import Gtk from "gi://Gtk?version=4.0"
import Gtk4LayerShell from "gi://Gtk4LayerShell"
import GLib from "gi://GLib"
import Gio from "gi://Gio"
import status, { ISLAND_OVERVIEW, ISLAND_PLAYER, ISLAND_BATTERY, ISLAND_AGENT } from "./core/Status"
import inputYield from "./core/InputYield"
import { selectedPlayer } from "./core/MediaService"
import shellActions from "./core/ShellActions"
import { relativeWorkspace, parseRelativeWorkspace } from "./core/workspace-nav"
import { startNotifClient } from "./core/notifd"
import { currentLocale } from "./core/i18n"
import { applyLocaleDirection } from "../lib/rtl"
import { readFile } from "../lib/veltrix-kit/platform/file"
import { exec, execAsync } from "../lib/process"
import agentConfig from "./core/AgentConfig"
import agentService from "./core/AgentService"
import { initAgentGlow } from "./core/AgentGlow"
import appService, { type AppData } from "./core/AppService"
import { describeConfig, getConfigValue, getAllConfigValues, setConfigValue, setConfigLocations } from "./core/ConfigRegistry"
import { exportConfigService } from "./core/ConfigService"
import { registerConfigEntries } from "./config-entries"
import { exportConsentService } from "./surfaces/consent/ConsentService"
import { registerSystemGuard } from "./surfaces/system-guard/SystemGuardModal"
import FinderWindow from "./surfaces/finder/Finder"
import { exportScreenShareService } from "./surfaces/screenshare/ScreenShareService"
import { startWifiSecretsDialogs } from "./common/WifiSecretsAgent"
import { configLocations } from "./surfaces/settings/configLocations"
import { initReduceMotion } from "./core/ReduceMotion"
import { fireSessionStartedOnce } from "./core/Hooks"
import { bindCursorThemeRefresh, bindCursorRepaintOnEnter } from "./common/CursorRefresh"
import { bindInterfaceIconRefresh } from "./common/IconThemeRefresh"
import compositor, { onHyalo, settings as compositorSettings } from "./core/CompositorState"
import { cycleOrder, isMinimizedClient } from "./core/minimize-state"
import queryUI from "./core/UITree"
import Wallpaper, { TRANSITIONS, ROTATIONS, FITS } from "./core/WallpaperManager"
import workspaceModes, { type WorkspaceMode } from "./core/WorkspaceModes"
import { startDevLogWatch } from "./core/DevLogWatch"
import { startHungWatchdog } from "./core/HungApps"
import { startNightLightSync } from "./core/NightLightSync"
import { startAppearanceHooks } from "./core/AppearanceHooks"
import { startAppearanceSync } from "./core/AppearanceSync"
import { startRegionSync } from "./core/RegionSync"
import { startContentSafetyNudge, reconcileContentSafety } from "./core/ContentSafety"
import { startUpdateCheck } from "./core/UpdateCheck"
import safetyConfig from "./core/SafetyConfig"
import { startPrayerLock } from "./core/PrayerLock"

// @ts-ignore
import type { Monitor } from "gi://Gdk?version=4.0"
// @ts-ignore
import type { Window } from "gi://Gtk?version=4.0"

/**
 * THEME STRATEGY: no GTK theme in this process (tech-debt #107, commandment 11),
 * like the greeter, the lock screen and the installer. Everything our sheets do
 * not draw is drawn by the base layer (`ui/lib/veltrix-kit/styles/_base-layer.scss`), or by
 * nothing. The user's GTK theme is for third-party apps; ThemeManager writes it
 * to gsettings and nowhere else. It must run before the first window is built.
 * ThemeManager applies the persisted dark/light state right after boot;
 * this just seeds the startup default.
 */
try {
  useNoGtkTheme()
  setPreferDark(true)
} catch (e) {
  console.warn("[App] Initialization failed:", e)
}

// Widget Imports
import Dock from "./surfaces/dock/Dock"
import { syncConstants } from "./surfaces/dock/DockPhysics"
import { onDockSettingsChanged, dockSettings } from "./surfaces/dock/state"
import Bar from "./surfaces/bar/Bar"
import AgentPointer, { isAgentPointerActive } from "./surfaces/agent-pointer/AgentPointer"
import DesktopWidgets, { addAssistantWidget } from "./surfaces/desktop-widgets/DesktopWidgets"
import AnimatedWallpaperSurface from "./surfaces/animated-wallpaper/AnimatedWallpaper"
import AnimatedWallpaper from "./core/AnimatedWallpaper"
import { requestSettings } from "./core/SettingsAppClient"
import { settingsMonitorRequest, recoverSettingsDisplayPreviews } from "./core/SettingsMonitorService"
import { takeUserCancel } from "./core/NetworkCancels"
import Theme, { setPreferDark } from "./core/ThemeManager"
import AboutWindow from "./surfaces/about/AboutWindow"
import { setKitAppearance } from "../lib/veltrix-kit"
import { safeDisconnect } from "./core/signals"
import { setWidgetCatalog } from "./core/WidgetCatalog"
// Last on purpose: by the time it evaluates, the registry and the CC grid already have
// (through Settings and the bar), so adding the seam did not reorder the shell's boot.
import { widgetCatalogSource, startWidgetCatalogNotifications } from "./core/WidgetCatalogSource"
import { widgetCatalogRequest, CATALOG_SIGNAL } from "./core/WidgetCatalogWire"
import { startShellGlass, shellGlassState, chromeIsDarkFor } from "./common/ShellGlass"
import { reserveScreenshotPath, discardScreenshotPlaceholder } from "./core/screenshot-path"

// ── The kit's appearance seam ────────────────────────────────────────────────
// `veltrix-kit/slider.ts` paints in Cairo, and Cairo cannot read a CSS token: it
// needs the accent as a real hex string and it needs to know whether the surface
// under it is dark. Only the bundle knows that, and the kit may not import from
// `ui/shell/`, so the shell hands ThemeManager over here — at module scope, which
// runs before main() builds the first widget. A bundle that forgets this gets a
// blue slider on a light track and one warning in the log. See
// `ui/lib/veltrix-kit/appearance.ts`.
setKitAppearance({
  accent:         () => Theme.accentHex,
  // A shell surface answers for itself (common/ShellGlass.ts): a slider, tooltip or menu
  // inside a surface that wears the other skin wears it too, not the mode's.
  surfaceIsDark:  (widget) => Theme.isChromeSurface(widget) ? chromeIsDarkFor(widget) : Theme.isDark,
  onChange:       (cb) => {
    const id = Theme.connect("changed", cb)
    return () => safeDisconnect(Theme, id)
  },
  overlayOpacity: () => Theme.overlayOpacity,
  reduceTransparency: () => Theme.reduceTransparency,
  glassFrost: () => Theme.glassFrost,
  materialEffective: () => Theme.materialEffective,
  materialSpecular: () => Theme.materialSpec.specular,
  materialEdge: () => Theme.materialSpec.edge,
  chromeIsDark:   (widget) => widget ? chromeIsDarkFor(widget) : Theme.chromeIsDark,
})

// The Settings window as Hyprland sees it. Class AND title: the About window shares the
// `veltrix-settings` class on purpose (both carry Settings' registry icon), and the title
// is VeltrixWindow's, set in surfaces/settings/Settings.tsx.
function isSettingsClient(c: { class: string; title: string }): boolean {
  return c.class === "veltrix-settings" && c.title === "Veltrix Settings"
}

// The Hyalo preview's switch to the native (Rust) dock, org.veltrix.dock native-preview:
// start-shell (hyalo/session/start-shell) reads it at login and starts that dock, so this
// shell leaves its own out. Hyalo only; a schema without the key (an older install) is off.
function readNativeDockPreview(): boolean {
  if (!onHyalo() || !GLib.file_test("/usr/bin/veltrix-shell", GLib.FileTest.IS_EXECUTABLE)) return false
  const schema = Gio.SettingsSchemaSource.get_default()?.lookup("org.veltrix.dock", true)
  if (!schema?.has_key("native-preview")) return false
  return new Gio.Settings({ settings_schema: schema }).get_boolean("native-preview")
}

// ── The widget catalogue seam ────────────────────────────────────────────────
// Settings → Widgets reads the widgets as data through this, never by importing
// them: a Settings process that imported widgets/ would run a second copy of every
// service they start (#571). Same module-scope timing as the appearance seam above.
// See core/WidgetCatalog.ts.
setWidgetCatalog(widgetCatalogSource)
shellActions.widgetCatalog = args => widgetCatalogRequest(widgetCatalogSource, args)

// Minimal interface for windows managed by the shell
interface ShellWindow {
  name: string
  gdkmonitor?: Gdk.Monitor
  close(): void
  hide(): void
  present(): void
  editWidgets?(): void
  toggle?(): void
}

// Module-level IPC registry — populated by main(), read by requestHandler.
// requestHandler and main() share this object directly (no globalThis needed for IPC).
// Widget code (Dock, Bar, AppGrid) uses core/ShellActions — a shared typed registry
// populated here after main() runs, avoiding circular imports with app.ts.
// Entries may return a Promise (requestHandler already awaits it — agentPointer
// resolves when the fake cursor lands; the GJS main loop stays free meanwhile).
const ipc: Record<string, ((...args: string[]) => string | void | Promise<string | void>) | undefined> = {}

// True between hideForLock and showAfterLock. dumpState flags.locked reads
// it; the Assistant daemon refuses computer-use while it is set.
let sessionLocked = false

// What the Activity Island COVERS on screen, monitor-relative — capsule plus the
// revealed mode, or null when the island paints nothing. Also populated by main().
//
// This is agent-facing. The Assistant lives inside that island and cannot see it:
// it was resolving controls that sit underneath its own panel and clicking them
// where the user has no way to watch. `dumpState` reports the rect and `yieldInput
// begin` hands it to the pointer helper, so a click can say so instead of landing
// invisibly. OR across monitors is meaningless here (each island is on its own
// monitor), so this reports the FIRST island that is painting something.
type Rect = { x: number, y: number, w: number, h: number }
let islandRect: () => Rect | null = () => null

// Declarative IPC surface — the single source of truth for `veltrix-ipc`.
// `listActions` introspects this table, so adding a command here is ALL it takes
// for scripts and agents to discover it; never grow a parallel switch elsewhere.
// Commands that need main()-time closures (windows, monitors) go through `ipc`.
interface IpcCommand {
  desc: string
  aliases?: string[]
  // May return a Promise — requestHandler awaits it before responding, so a
  // command can read authoritative async state (e.g. `hyprctl clients -j`).
  run: (args: string[], sender?: string) => string | void | Promise<string | void>
}

// Resolve a window argument to a live client. Accepts an exact address (`0x…`,
// what listWindows reports — precise) OR a class/title substring (convenient,
// e.g. "firefox"). The single front door for every window-targeting IPC command
// so they all accept the same flexible argument. Reads the cached client list
// (refreshed on open/close/move events), so it's current without re-shelling.
function resolveWindow(arg?: string): any | null {
  const q = (arg ?? "").trim()
  if (!q) return null
  if (q === "focused") return compositor.focusedClient ?? null
  const clients = (compositor.clients ?? []) as any[]
  const norm = (s?: string) => (s ?? "").toLowerCase()
  if (q.startsWith("0x")) {
    // listWindows reports hyprctl addresses (with "0x"); AstalHyprland.Client.address
    // sometimes lacks the prefix (why _winSel normalizes) — strip it on both sides.
    const bare = (s?: string) => norm(s).replace(/^0x/, "")
    const target = bare(q)
    return clients.find(c => bare(c.address) === target) ?? null
  }
  return clients.find(c => norm(c.class) === norm(q))
    ?? clients.find(c => norm(c.class).includes(norm(q)))
    ?? clients.find(c => norm(c.title).includes(norm(q)))
    ?? null
}

// Resolve a launch argument to an installed app, by id OR by name. `launchApp`
// used to demand an EXACT desktop id, so the obvious `launchApp calculator` came
// back "no installed app with id … — see listApps", and an agent obeys that
// literally: it dumps the whole catalogue (80 apps, 7 KB) to learn one id, and
// that dump then rides in `history` and is resent on every later step of the
// turn. Measured on the bench 2026-07-31: two of thirteen steps, for a name the
// index resolves on its own — `search()` is the same one Prism searches. An
// ambiguous query is answered with the CANDIDATES; a reply that points back at
// the catalogue is what costs the catalogue (the `settingsPage` lesson, #68).
function resolveApp(q: string): { app?: AppData; error?: string } {
  const exactId = appService.hasApp(q) ? appService.getAppData(q) : null
  if (exactId) return { app: exactId }

  const hits = appService.search(q)
  if (hits.length === 0) return { error: `no installed app matching "${q}" — see listApps` }
  const byName = hits.find(a => a.name.toLowerCase() === q.toLowerCase())
  if (byName) return { app: byName }
  if (hits.length === 1) return { app: hits[0] }
  const list = hits.map(a => `${a.id} (${a.name})`).join(", ")
  return { error: `"${q}" matches ${hits.length} apps: ${list} — launch one by id` }
}

// Does a live client belong to the app we just launched? `wmClass` is often null
// in the index (it is parsed from the desktop entry, which frequently omits it —
// Calculator has none), so the id's own tail is the reliable half.
function clientIsApp(cls: string | undefined, app: AppData): boolean {
  const c = (cls ?? "").toLowerCase()
  if (!c) return false
  const wm = (app.wmClass ?? "").toLowerCase()
  if (wm && (c === wm || c.includes(wm))) return true
  const id = app.id.toLowerCase()
  return c === id || c.split(".").pop() === id.split(".").pop()
}

// Wait for the launched app's window and put it in front. A window that maps while
// one of our own layer surfaces holds an EXCLUSIVE keyboard grab does NOT get
// focus — Hyprland refuses outright, the constraint `core/InputYield` exists for —
// and the Assistant island holds that grab the entire time the user is talking to
// it. So an app the Assistant launches comes up unfocused and the very next
// pointer/keyboard verb refuses: on the bench that was a wasted step plus a
// `focus_window` round trip on EVERY "open X and do Y", and only from inside the
// Assistant (an external MCP client, with nothing grabbing, never sees it).
// Costs nothing in the ordinary case: `begin()` is a no-op when no surface is
// grabbing, and there Hyprland has already focused the window itself.
// Waiting also removes a race the caller used to absorb — perception right after
// a launch could find no window at all — so the reply says which of the two
// happened instead of leaving it to be discovered.
async function focusLaunched(target: AppData, before: Set<string>): Promise<string> {
  const bare = (s?: string) => (s ?? "").toLowerCase().replace(/^0x/, "")
  const deadline = GLib.get_monotonic_time() + 5_000_000
  let win: any = null
  while (!win && GLib.get_monotonic_time() < deadline) {
    await new Promise<void>(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => { r(); return GLib.SOURCE_REMOVE }))
    win = ((compositor.clients ?? []) as any[])
      .find(c => !before.has(bare(c.address)) && clientIsApp(c.class, target)) ?? null
  }
  if (!win) return " — no window within 5s (it may still be starting, or be a background app)"

  await inputYield.begin()
  try {
    await compositor.focusWindow(win.address)
    await new Promise<void>(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => { r(); return GLib.SOURCE_REMOVE }))
    const now = compositor.focusedClient as any
    return bare(now?.address) === bare(win.address)
      ? `, window ready and focused: ${win.class}`
      : `, window ready but focus refused by the compositor (still on ${now?.class ?? "nothing"})`
  } finally {
    inputYield.end()
  }
}

const IPC_COMMANDS: Record<string, IpcCommand> = {
  toggleCC: {
    desc: "Toggle the Control Center overlay (`toggleCC keyboard` = opened from a key bind: focus lands on its first control, ring shown)",
    aliases: ["toggleControlCenter"],
    run: args => status.toggleCC(args[0] === "keyboard"),
  },
  toggleNC: {
    desc: "Toggle the Notification Center overlay (`toggleNC keyboard` = opened from a key bind, as toggleCC)",
    aliases: ["toggleNotificationCenter"],
    run: args => status.toggleNC(args[0] === "keyboard"),
  },
  focusBar: {
    desc: "Walk the bar's items with the keyboard (Super+Ctrl+B): ←/→ move, Enter/Space/↓ open, Esc leaves",
    run: () => { status.bar_keyboard = !status.bar_keyboard },
  },
  focusDock: {
    desc: "Walk the dock's icons with the keyboard (Super+Ctrl+D): arrows move, Enter/Space open, ↑/Menu the app menu, Esc leaves",
    run: () => { status.dock_keyboard = !status.dock_keyboard },
  },
  togglePrism: {
    desc: "Toggle search (apps and recent files)",
    aliases: ["toggleSearch"],
    run: () => status.togglePrism(),
  },
  toggleAppGrid: { desc: "Toggle the fullscreen app grid", run: () => ipc.toggleAppGrid?.() },
  openSettings: {
    desc: "Open/raise the Settings window (a normal window — it closes via its own close button, not by re-invoking)",
    aliases: ["toggleSettings"],
    run: () => ipc.openSettings?.(),
  },
  settingsPage: {
    desc: "Open the Settings window on a specific page (e.g. `settingsPage bluetooth`)",
    run: args => ipc.openSettingsPage?.(args[0] ?? ""),
  },
  settingsMonitor: {
    desc: "Settings' display confirmation and rollback control plane",
    run: (args, sender) => settingsMonitorRequest(args, sender ?? ""),
  },
  takeNetworkCancel: {
    desc: "Consume the network secret agent's cancelled outcome by connection UUID",
    run: args => String(takeUserCancel(args[0] ?? "")),
  },
  settingsWallpaper: {
    desc: "Settings' wallpaper control plane: set, transition, rotation, preview, fit, focal or caps",
    run: async args => {
      const [verb, value, transition] = args
      if (verb === "set" && args.length === 3 && TRANSITIONS.includes(transition as any)) {
        if (!GLib.file_test(value, GLib.FileTest.IS_REGULAR)) throw Error("Wallpaper file is unavailable")
        await Wallpaper.setWallpaper(value, transition as any, true)
      } else if ((verb === "transition" || verb === "preview") && args.length === 2 && TRANSITIONS.includes(value as any)) {
        if (verb === "preview") await Wallpaper.previewTransition(value as any, true)
        else await Wallpaper.setTransition(value as any)
      } else if (verb === "rotation" && args.length === 2 && ROTATIONS.includes(value as any)) {
        await Wallpaper.setRotation(value as any)
      } else if (verb === "fit" && args.length === 2 && FITS.includes(value as any)) {
        await Wallpaper.setFitMode(value as any)
      } else if (verb === "focal" && args.length === 3
          && Number.isFinite(Number(value)) && Number.isFinite(Number(transition))) {
        await Wallpaper.setFocal({ x: Number(value), y: Number(transition) })
      } else if (verb === "caps" && args.length === 3) {
        await Wallpaper.setCaps({ fps: Number(value), maxHeight: Number(transition) })
      } else throw Error("Invalid wallpaper request")
      return "ok"
    },
  },
  addDesktopWidget: {
    desc: "Create and add a desktop widget: args clock|calendar|battery|cpu_memory|weather|notes|text, S|M|L, then a plain message up to 160 characters for text only",
    run: args => agentConfig.allowConfigWrite
      ? addAssistantWidget(args)
      : "config writes are disabled — enable them in Settings → AI",
  },
  widgetCatalog: {
    desc: "Read the versioned widget catalogue or change placement: widgetCatalog [list | bar <id> <true|false> | cc <id> <true|false> | mode <id> <always|active> | editBarOrder]",
    run: args => shellActions.widgetCatalog?.(args),
  },
  settingsApp: {
    desc: "Open the Settings window on one app's own page, by desktop id (e.g. `settingsApp firefox`) — what the window menu's \"App Settings…\" does",
    run: args => ipc.openAppSettings?.(args[0] ?? ""),
  },
  toggleOverview: { desc: "Toggle the workspaces overview", run: () => ipc.toggleOverview?.() },
  openFinder: { desc: "Open Files (Finder), optionally at a folder path or file:// URI: openFinder [path]", run: args => ipc.openFinder?.(args[0]) },
  setWallpaper: {
    desc: "Set the desktop wallpaper (`setWallpaper <path> [transition]`). Transition defaults to random if omitted.",
    aliases: ["set-wallpaper"],
    run: (args: string[]) => {
      const path = args[0]
      if (!path) return "error: missing wallpaper path"
      const transition = args[1] as any
      Wallpaper.setWallpaper(path, transition || undefined)
      return "ok"
    },
  },
  togglePlayer: {
    desc: "Toggle the media player island (the bar capsule's expanded player). Needs an MPRIS player on the bus — verify via dumpState `overlays.island`",
    run: () => selectedPlayer() ? void status.toggleIsland(ISLAND_PLAYER) : "no media player on the bus",
  },
  toggleAgent: {
    desc: "Toggle the built-in Assistant island (the conversational agent). Opens the empty state if no provider is configured (Settings → AI)",
    run: () => void status.toggleIsland(ISLAND_AGENT),
  },
  agentNewConversation: {
    // DELIBERATELY OUT OF THE ASSISTANT'S OWN REACH: this name is in the daemon's
    // HIDDEN_ACTIONS, so it never enters run_action's index and run_action cannot
    // resolve it. The Assistant must not be able to discard its own context — a
    // reset mid-turn would break the tool_call/tool_result pairing it is standing
    // on, and "start over" is the user's call, not a move in a turn. Every other
    // caller keeps it: a terminal (`veltrix-ipc`) and an MCP client, which is the
    // point — an eval harness driving the bench is exactly who needs it.
    desc: "End the Assistant's conversation and begin an empty one — drops BOTH halves (the transcript the user reads and the model's history), in memory and on disk. The programmatic twin of the island's \"New conversation\" button, and the only way to reach a fresh conversation without restarting the shell: deleting the state files under a live shell does nothing, because the shell holds the conversation in memory and rewrites them at the next turn end. Refuses while a turn is in flight — read `dumpState` `ai.assistant` and retry once `busy` is false.",
    // No alias on purpose: a second name would look covered by the daemon's
    // denylist without being it — aliases are a FIELD in listActions, never a key,
    // so they never enter run_action's index and the denylist never sees them.
    run: () => {
      if (agentService.busy)
        return "a turn is in flight — nothing was discarded; wait for dumpState ai.assistant.busy to go false and call again"
      const turns = agentService.transcript.length
      agentService.reset()
      return turns ? `conversation ended — ${turns} turns dropped` : "conversation was already empty"
    },
  },
  setIsland: {
    desc: "Set the Activity Island to an EXACT state — `setIsland closed` (alias `\"\"`) collapses it to the bar capsule, `setIsland agent|overview|player|battery` opens that mode. Unlike the toggle* commands this is not ambiguous when you cannot see the current state, so it is the one to use programmatically; read the state back from dumpState `overlays.island` / `overlays.islandBounds`. The Assistant runs INSIDE this island: closing it does not end the turn or lose the conversation (the transcript is persisted and redrawn on reopen), so closing it to uncover a control you need to click is safe.",
    run: args => {
      const raw = (args[0] ?? "").trim().toLowerCase()
      const mode = (raw === "closed" || raw === "close" || raw === "none") ? "" : raw
      const known = ["", ISLAND_OVERVIEW, ISLAND_PLAYER, ISLAND_BATTERY, ISLAND_AGENT]
      if (!known.includes(mode))
        return `unknown island mode "${raw}" — one of: closed, ${known.filter(Boolean).join(", ")}`
      if (mode === ISLAND_PLAYER && !selectedPlayer()) return "no media player on the bus"
      status.island_mode = mode
      return mode === "" ? "island closed" : `island set to ${mode}`
    },
  },
  toggleDesktopWidgets: {
    desc: "Toggle desktop widget editing on the active display",
    run: () => shellActions.editDesktopWidgets?.(),
  },
  toggleAbout: {
    desc: "Toggle the About window (system info card, window `veltrix-about`) — the deterministic hook " +
      "for the system-menu item. Pair with `queryUI .about-spec-val@about` or dumpState `overlays.about` to verify.",
    run: () => status.toggleAbout(),
  },
  toggleBarOverlay: {
    desc: "Toggle the bar overlay (bar promoted above fullscreen surfaces)",
    run: () => ipc.toggleBarOverlay?.(),
  },
  openWindowMenu: {
    desc: "Open the focused window's options menu (the AppTitle capsule menu) without a " +
      "synthetic click — a deterministic interaction hook. Pair with `queryUI .veltrix-menu-label` to read its rows.",
    run: () => {
      if (!shellActions.openWindowMenu) return "window menu unavailable (no app-title bar)"
      shellActions.openWindowMenu()
      return "ok"
    },
  },
  disableComputerControl: {
    desc: "Kill switch: revoke agent computer-control instantly (same as clicking the bar indicator or Super+Shift+Esc). Leaves perception untouched.",
    run: () => {
      agentConfig.setAllowComputerControl(false)
      agentService.cancel()
      return "computer-control disabled"
    },
  },
  notifyComputerAction: {
    desc: "Signal that a computer-use action just fired (called by veltrix-act/type/click). Lights the bar's AI-control indicator's 'active' state for a few seconds, then it decays back to 'armed'. Fire-and-forget; no effect unless control is granted.",
    run: () => {
      agentConfig.pulseComputerAction()
      return "ok"
    },
  },
  agentPointer: {
    desc: "PURELY VISUAL — drives the fake AI-cursor overlay that mirrors computer-use pointer actions; it never injects input (veltrix-input does that underneath). Grammar: `agentPointer click|rightclick|move|scroll <gx> <gy> [from <bx> <by>] [label <words…>]` or `agentPointer drag <gx> <gy> <gx2> <gy2> [from <bx> <by>] [label <words…>]` (blue cursor + action-label pill) (global logical px; the request resolves when the cursor LANDS on the target), then `agentPointer confirm` (the real action fired → click ripple, or for `move` just the linger: a hover presses nothing, so it must not ripple) or `agentPointer cancel` (aborted → fade out, no ripple). Called by veltrix-click; action kinds obey the allowComputerControl gate.",
    run: args => ipc.agentPointer?.(...args),
  },
  yieldInput: {
    desc: "PLUMBING for the computer-use helpers, which call it themselves — there is no reason to invoke it directly. `yieldInput begin` makes every shell surface holding an EXCLUSIVE keyboard grab (the Assistant island, Prism, the app grid) drop it and go click-through, and only answers once the compositor has APPLIED the release; `yieldInput end` hands it back. Without it Hyprland refuses to move window focus at all while we grab, and routes synthetic clicks to our own surface — see core/InputYield. Self-heals if a helper dies mid-action. `begin` answers with JSON `{yielded, islandBounds}` so the caller can tell whether its target sits under the Activity Island.",
    run: async args => {
      const verb = (args[0] ?? "").trim().toLowerCase()
      if (verb === "begin") {
        // Read the rect BEFORE yielding — the yield makes the island click-through
        // but does not move or hide it, so this is what still covers the screen.
        // Returned here rather than via a second request: the helper is already
        // paying for this round trip, and a click needs the answer at exactly this
        // moment (the panel can be revealed or collapsed between two actions).
        const r = islandRect()
        await inputYield.begin()
        return JSON.stringify({ yielded: true, islandBounds: r })
      }
      if (verb === "end") { inputYield.end(); return "restored" }
      return "usage: yieldInput <begin|end>"
    },
  },
  // ── Window & workspace management ────────────────────────────────────────
  // The shell controlling its OWN compositor (Hyprland IS Veltrix), so —
  // like launchApp — these are UNGATED: a window-manager op (focus/move/close a
  // window, switch workspace) is not "reaching into a third-party app". The
  // computer-use gate (allowComputerControl) stays on the things that DO reach
  // in: synthetic keyboard/pointer and AT-SPI actions. Every window-targeting
  // command takes a window via resolveWindow (address from listWindows, or a
  // class/title substring). They delegate to HyprlandState (the only hyprctl door).
  listWindows: {
    desc: "List open windows as JSON [{address, class, title, workspace, at, size, floating, fullscreen, pinned, grouped, focused}] — authoritative compositor state. Use `address` as the target for the window actions below (or pass a class substring). Pair with listWorkspaces.",
    run: async () => {
      // AstalHyprland's focusedClient.address can lack the "0x" prefix that
      // `hyprctl clients -j` reports — compare bare, like resolveWindow does.
      const bare = (s?: string) => (s ?? "").toLowerCase().replace(/^0x/, "")
      const focused = bare((compositor.focusedClient as any)?.address)
      const arr = await compositor.readWindows()
      return JSON.stringify(
        arr.map((c: any) => ({
          address: c.address,
          class: c.class,
          title: c.title,
          workspace: c.workspace ? { id: c.workspace.id, name: c.workspace.name } : null,
          at: c.at,
          size: c.size,
          floating: !!c.floating,
          fullscreen: !!c.fullscreen,
          pinned: !!c.pinned,
          grouped: Array.isArray(c.grouped) ? c.grouped.length > 0 : false,
          focused: bare(c.address) === focused && focused !== "",
        })),
        null,
        2,
      )
    },
  },
  listWorkspaces: {
    desc: "List workspaces as JSON [{id, name, monitor, windows, active, special}] — `active` is the focused one. Use `id` as the target for focusWorkspace / moveWindowToWorkspace.",
    run: async () => {
      const focusedId = compositor.focusedWorkspaceId
      const arr = await compositor.readWorkspaces()
      return JSON.stringify(
        arr.map((w: any) => ({
          id: w.id,
          name: w.name,
          monitor: w.monitor,
          windows: w.windows,
          active: w.id === focusedId,
          special: String(w.name ?? "").startsWith("special:"),
        })),
        null,
        2,
      )
    },
  },
  reloadCompositor: {
    desc: "Make the compositor re-read its config, applying edits to the user's file (Hyprland: hyprland-user.lua; Hyalo: ~/.config/veltrix/hyalo.toml) — keybinds, window rules. Ungated, like the other compositor ops: it re-runs the config the user already has. Call it after editing that file, then verify with dumpState.",
    aliases: ["reloadHyprland"],
    run: () => {
      compositor.reloadConfig()
      return `${compositor.kind} config reloaded`
    },
  },
  focusWorkspace: {
    desc: "Switch workspace. Absolute id (`focusWorkspace 3`, see listWorkspaces), relative (`+1`/`-1` = next/prev incl. empty), or a Hyprland workspace string (`previous`, `e+1`, `name:foo`).",
    run: args => {
      const a = (args[0] ?? "").trim()
      if (!a) return "usage: focusWorkspace <id | +1 | -1 | previous | name:foo>"
      if (/^\d+$/.test(a)) {
        const id = parseInt(a, 10)
        compositor.focusWorkspace(id)
        return `switched to workspace ${id}`
      }
      // Relative +N/-N steps numerically through the fixed five desktops,
      // empty ones included, clamped at the ends (core/workspace-nav.ts).
      // The compositors' e±1 steps only among EXISTING workspaces, which
      // trapped a fresh session on Desktop 1 (owner, 2026-12-28).
      const step = parseRelativeWorkspace(a)
      if (step !== null) {
        const id = relativeWorkspace(compositor.focusedWorkspaceId || 1, step)
        compositor.focusWorkspace(id)
        return `switched to workspace ${id}`
      }
      compositor.focusWorkspaceArg(a)
      return `switched workspace (${a})`
    },
  },
  getWorkspaceMode: {
    desc: "Get effective mode of a workspace: `getWorkspaceMode <id>` (returns 'floating' or 'tiling').",
    run: args => {
      const a = (args[0] ?? "").trim()
      if (!a) return "usage: getWorkspaceMode <id>"
      const id = parseInt(a, 10)
      if (isNaN(id) || id < 1 || id > 5) return `invalid workspace id: "${a}" (must be 1..5)`
      return workspaceModes.getEffectiveMode(id)
    },
  },
  setWorkspaceMode: {
    desc: "Set mode of a workspace: `setWorkspaceMode <id> <floating|tiling|default>`. Reorganizes existing windows on that workspace.",
    run: async args => {
      const a = (args[0] ?? "").trim()
      const m = (args[1] ?? "").toLowerCase().trim()
      if (!a || !m) return "usage: setWorkspaceMode <id> <floating|tiling|default>"
      const id = parseInt(a, 10)
      if (isNaN(id) || id < 1 || id > 5) return `invalid workspace id: "${a}" (must be 1..5)`
      if (m !== "floating" && m !== "tiling" && m !== "default") return `invalid mode: "${args[1]}" (must be 'floating', 'tiling' or 'default')`
      await workspaceModes.setWorkspaceMode(id, m as WorkspaceMode | "default")
      return `workspace ${id} mode set to ${m}`
    },
  },
  toggleWorkspaceMode: {
    desc: "Toggle mode of a workspace between floating and tiling: `toggleWorkspaceMode [id]` (defaults to focused workspace). Reorganizes existing windows.",
    run: async args => {
      let id: number
      if (args[0]) {
        id = parseInt(args[0].trim(), 10)
        if (isNaN(id) || id < 1 || id > 5) return `invalid workspace id: "${args[0]}" (must be 1..5)`
      } else {
        id = compositor.focusedWorkspaceId
        if (id < 1 || id > 5) return `cannot toggle workspace mode on special or invalid workspace ${id}`
      }
      const next = await workspaceModes.toggleWorkspaceMode(id)
      return `workspace ${id} mode toggled to ${next}`
    },
  },
  focusDirection: {
    desc: "Move keyboard focus in a direction: `focusDirection left|right|up|down` (l/r/u/d also accepted). Only moves focus — benign.",
    run: args => {
      const map: Record<string, "left" | "right" | "up" | "down"> = {
        l: "left", left: "left", r: "right", right: "right",
        u: "up", up: "up", d: "down", down: "down",
      }
      const dir = map[(args[0] ?? "").toLowerCase().trim()]
      if (!dir) return "usage: focusDirection <left|right|up|down>"
      compositor.focusDirection(dir)
      return `moved focus ${dir}`
    },
  },
  focusWindow: {
    desc: "Focus/raise a window by address (from listWindows) or class/title (`focusWindow firefox`). Also the precondition for the synthetic keyboard (type_text/press_key require the target to be the focused window). VERIFIES the move and says so — it does not report success for a focus the compositor refused.",
    run: async args => {
      const w = resolveWindow(args[0])
      if (!w) return `no window matching "${args[0] ?? ""}" — see listWindows`
      // Yield first, or this is a no-op: Hyprland refuses to move window focus
      // while one of our layer surfaces holds an EXCLUSIVE grab, which the
      // Assistant island always does while the user is typing at it. That is what
      // made every "focused X" here a lie the model then acted on (core/InputYield).
      await inputYield.begin()
      try {
        await compositor.focusWindow(w.address)
        // Settle: the dispatch is a subprocess and the answer arrives by event.
        await new Promise<void>(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => { r(); return GLib.SOURCE_REMOVE }))
        const bare = (s?: string) => (s ?? "").toLowerCase().replace(/^0x/, "")
        const now = compositor.focusedClient as any
        if (bare(now?.address) !== bare(w.address))
          return `focus refused by the compositor — still on ${now?.class ?? "nothing"}; asked for ${w.class}: ${w.title}`
        return `focused ${w.class}: ${w.title}`
      } finally {
        inputYield.end()
      }
    },
  },
  minimizeWindow: {
    desc: "Minimize a window by address (from listWindows) or class/title — Hyalo's real minimize, Hyprland's park on special:veltrix-dock. The dock (or focusWindow) brings it back to the desktop it left. No argument minimizes the focused window.",
    run: async args => {
      const w = args[0] ? resolveWindow(args[0]) : compositor.focusedClient
      if (!w) return args[0] ? `no window matching "${args[0]}" — see listWindows` : "no focused window to minimize"
      await compositor.minimizeWindow(w.address)
      return `minimized ${w.class}: ${w.title}`
    },
  },
  cycleWindows: {
    desc: "Alt-Tab: focus the next (or `prev`) window on the focused desktop, minimized windows included — focusing one restores it. The Hyprland keybinds call this; Hyalo cycles in the compositor.",
    run: async args => {
      const forward = (args[0] ?? "next").toLowerCase() !== "prev"
      const ws = compositor.focusedWorkspaceId
      const here = (compositor.clients ?? []).filter((c: any) =>
        c.workspace?.id === ws || isMinimizedClient(c))
      const order = cycleOrder(here as any[])
      if (!order.length) return "no windows to cycle"
      const bare = (x?: string) => (x ?? "").toLowerCase().replace(/^0x/, "")
      const pos = order.findIndex((c: any) => bare(c.address) === bare(compositor.focusedClient?.address))
      const next = pos < 0 ? order[0]
        : order[(pos + (forward ? 1 : order.length - 1)) % order.length]
      await compositor.focusWindow(next.address)
      return `focused ${next.class}: ${next.title}`
    },
  },
  closeWindow: {
    desc: "Close a window by address (from listWindows) or class/title (`closeWindow 0x..`). Asks the window to close (may prompt to save) — not a kill. Gated by Settings → AI.",
    run: args => {
      // The ONE gated member of the window/workspace cluster. The rest stay
      // ungated because they are reversible (focus, move, float, layout) — this
      // one can destroy unsaved work, and "the model misread a sentence" is a
      // realistic way to trigger it. The prompt tells the assistant to ask before
      // anything destructive, but a rule in a prompt is a suggestion, not a lock.
      if (!agentConfig.allowWindowClose)
        return "closing windows is disabled — enable it in Settings → AI"
      const w = resolveWindow(args[0])
      if (!w) return `no window matching "${args[0] ?? ""}" — see listWindows`
      compositor.closeWindow(w.address)
      return `closed ${w.class}`
    },
  },
  moveWindowToWorkspace: {
    desc: "Move a window to a workspace (`moveWindowToWorkspace <window> <workspaceId>`). Window by address/class; workspace by id (see listWorkspaces).",
    run: args => {
      const w = resolveWindow(args[0])
      if (!w) return `no window matching "${args[0] ?? ""}" — see listWindows`
      const step = parseRelativeWorkspace(args[1] ?? "")
      const id = step !== null
        ? relativeWorkspace((w.workspace?.id as number) || compositor.focusedWorkspaceId || 1, step)
        : parseInt(args[1] ?? "", 10)
      if (isNaN(id)) return "usage: moveWindowToWorkspace <window> <workspaceId|+1|-1>"
      compositor.sendToWorkspace(w.address, id)
      return `moved ${w.class} → workspace ${id}`
    },
  },
  toggleFloat: {
    desc: "Toggle floating/tiled on a window (`toggleFloat <window>`).",
    run: args => {
      const w = resolveWindow(args[0])
      if (!w) return `no window matching "${args[0] ?? ""}" — see listWindows`
      compositor.floatWindow(w.address)
      return `toggled float on ${w.class}`
    },
  },
  toggleFullscreen: {
    desc: "Toggle fullscreen on a window (`toggleFullscreen <window>`).",
    run: args => {
      const w = resolveWindow(args[0])
      if (!w) return `no window matching "${args[0] ?? ""}" — see listWindows`
      compositor.toggleFullscreen(w.address)
      return `toggled fullscreen on ${w.class}`
    },
  },
  centerWindow: {
    desc: "Center a floating window on screen (`centerWindow <window>`; no-op for tiled windows).",
    run: args => {
      const w = resolveWindow(args[0])
      if (!w) return `no window matching "${args[0] ?? ""}" — see listWindows`
      compositor.centerWindow(w.address)
      return `centered ${w.class}`
    },
  },
  togglePin: {
    desc: "Toggle pin (visible on every workspace; floating windows only) on a window (`togglePin <window>`).",
    run: args => {
      const w = resolveWindow(args[0])
      if (!w) return `no window matching "${args[0] ?? ""}" — see listWindows`
      compositor.togglePin(w.address)
      return `toggled pin on ${w.class}`
    },
  },
  togglePseudo: {
    desc: "Toggle pseudo-tiling on a window (`togglePseudo <window>`). NB: pseudo state is not readable, so you can't verify it afterwards.",
    run: args => {
      const w = resolveWindow(args[0])
      if (!w) return `no window matching "${args[0] ?? ""}" — see listWindows`
      compositor.togglePseudo(w.address)
      return `toggled pseudo on ${w.class}`
    },
  },
  toggleGroup: {
    desc: "Toggle a tab-group on a window — creates a lone group or dissolves the whole group (`toggleGroup [window]`; omit the window to act on the focused one).",
    run: args => {
      if (!compositor.caps.groups) return `tab groups are not available on ${compositor.kind}`
      if (!args[0]) {
        compositor.toggleGroup()
        return "toggled group on the focused window"
      }
      const w = resolveWindow(args[0])
      if (!w) return `no window matching "${args[0]}" — see listWindows`
      compositor.toggleGroup(w.address)
      return `toggled group on ${w.class}`
    },
  },
  moveWindowOutOfGroup: {
    desc: "Pull a window out of its tab-group (`moveWindowOutOfGroup <window>`).",
    run: args => {
      if (!compositor.caps.groups) return `tab groups are not available on ${compositor.kind}`
      const w = resolveWindow(args[0])
      if (!w) return `no window matching "${args[0] ?? ""}" — see listWindows`
      compositor.moveOutOfGroup(w.address)
      return `pulled ${w.class} out of its group`
    },
  },
  sendWindowToSpecial: {
    desc: "Send a window to a special (scratchpad) workspace (`sendWindowToSpecial [name] [window]`; name defaults to 'magic', window defaults to the focused one).",
    run: args => {
      const name = (args[0] || "magic").replace(/^special:/, "")
      const w = args[1] ? resolveWindow(args[1]) : null
      if (args[1] && !w) return `no window matching "${args[1]}" — see listWindows`
      compositor.sendToSpecial(name, w?.address)
      return `sent ${w ? w.class : "the focused window"} → special:${name}`
    },
  },
  setLayout: {
    desc: "Set the tiling layout: `setLayout dwindle` or `setLayout master` (Hyprland only; Hyalo tiles with dwindle).",
    run: args => {
      if (!compositor.caps.layouts) return `${compositor.kind} has one tiling layout (dwindle)`
      const l = (args[0] ?? "").trim()
      if (l !== "dwindle" && l !== "master") return "usage: setLayout <dwindle|master>"
      compositor.setLayout(l)
      return `layout → ${l}`
    },
  },
  hideForLock: { desc: "Hide bar+dock while the lockscreen is up", run: () => ipc.lockScreen?.() },
  showAfterLock: { desc: "Restore bar+dock after unlock", run: () => ipc.unlockScreen?.() },
  describeConfig: {
    desc: "Describe every agent-facing setting as JSON: type, constraints, current value, writability, and the Settings page it lives on",
    run: () => JSON.stringify(describeConfig(), null, 2),
  },
  getConfig: {
    desc: "Read a setting (`getConfig dock.iconSize`) or all of them (`getConfig`) as JSON",
    run: args => {
      if (!args[0]) return JSON.stringify(getAllConfigValues(), null, 2)
      const r = getConfigValue(args[0])
      return r.ok ? JSON.stringify({ key: args[0], value: r.value }) : r.error ?? "error"
    },
  },
  setConfig: {
    desc: "Change a setting (`setConfig appearance.accent blue`) — validated against describeConfig; gated by Settings → AI",
    run: args => {
      if (!args[0] || args[1] === undefined) return "usage: setConfig <key> <value>"
      if (!agentConfig.allowConfigWrite)
        return "config writes are disabled — enable them in Settings → AI"
      return setConfigValue(args[0], args.slice(1).join(" "))
    },
  },
  screenshot: {
    desc: "Capture the focused monitor to a PNG and return its path (`screenshot [name.png]`) — agent visual verification; gated by Settings → AI. The file always lands in ~/Pictures/Screenshots: pass a plain .png name (or nothing, for a timestamped one); paths outside that directory, existing files and symlinks are refused, never overwritten.",
    run: async args => {
      if (!agentConfig.allowScreenshot)
        return "screenshots are disabled — enable them in Settings → AI"
      // A14: the consent is to SEE the screen, not to write any file the
      // user can write. The agent's path is confined to the screenshots
      // directory and reserved empty before grim/Hyalo is asked — see
      // core/screenshot-path.ts. A refusal is the error returned.
      let path: string
      try { path = reserveScreenshotPath(args[0]) }
      catch (e: any) { return `screenshot failed: ${e?.message ?? e}` }
      try {
        await compositor.screenshot(path)
        return path
      } catch (e) {
        discardScreenshotPlaceholder(path)
        console.error("[IPC] screenshot failed:", e)
        return `screenshot failed: ${e}`
      }
    },
  },
  listApps: {
    desc: "List installed apps as JSON [{id, name, wmClass}] — the launchable set, the same index the dock and app grid use. Pair with launchApp.",
    run: () =>
      JSON.stringify(
        appService.getAllApps().map(a => ({ id: a.id, name: a.name, wmClass: a.wmClass })),
        null, 2,
      ),
  },
  launchApp: {
    desc: "Launch an installed app by NAME or id (`launchApp kitty`, `launchApp org.gnome.Nautilus`) — origin-aware (flatpak run / gtk-launch), exactly the dock-click path (uwsm-scoped, CWD=$HOME). A name that matches several apps comes back with the candidates, so listApps is only for browsing. Waits for the window and focuses it, then says so: the next perception or pointer call can go straight at it.",
    run: async args => {
      const q = (args[0] ?? "").trim()
      if (!q) return "usage: launchApp <name-or-id> (e.g. `launchApp kitty`; see listApps)"
      const { app: target, error } = resolveApp(q)
      if (!target) return error!
      appService.recordLaunch(target.id)
      const cmd = appService.getLaunchCommand(target.id)
      const before = new Set(
        ((compositor.clients ?? []) as any[]).map(c => (c.address ?? "").toLowerCase().replace(/^0x/, "")),
      )
      // Same launch path as a dock click (DockItem.tsx): uwsm-scoped, cd $HOME so
      // children don't inherit the shell's CWD. Fire-and-forget.
      execAsync(appService.getLaunchArgv(target.id))
        .catch(e => console.error(`[IPC] launchApp ${cmd}:`, e))
      return `launched ${target.id}${await focusLaunched(target, before)}`
    },
  },
  listActions: {
    desc: "Describe every IPC command as JSON (machine-readable: this output)",
    run: () => {
      const out: Record<string, { desc: string; aliases?: string[] }> = {}
      for (const [name, { desc, aliases }] of Object.entries(IPC_COMMANDS))
        out[name] = aliases ? { desc, aliases } : { desc }
      return JSON.stringify(out, null, 2)
    },
  },
  dumpState: {
    desc: "Dump live shell state as JSON (version, theme, locale, monitors incl. resolution/refresh/scale, overlays, effective Hyprland config)",
    run: () => {
      const display = Gdk.Display.get_default()
      return JSON.stringify(
        {
          shell: {
            version: readShellVersion(),
            locale: currentLocale(),
            darkMode: Theme.isDark,
            // A COUNT was all this reported until now, which meant the one
            // question anybody actually asks about their display — "what
            // resolution am I running?" — had no answer anywhere on the agent
            // surface. Reading veltrix-monitor.lua does not answer it either: that
            // file records the user's PICK, which is normally `mode = "preferred"`.
            // AstalHyprland's monitor objects carry the effective geometry the
            // compositor is really driving, and HyprlandState already caches them
            // for the Display page, so this is the authoritative answer for free.
            // Kept as `monitors` (an array now): every consumer of the old number
            // wanted "how many", and .length still gives it.
            monitors: compositor.monitors.map((m: any) => ({
              name: m.name,
              description: m.description || m.model || "",
              width: m.width,
              height: m.height,
              refreshRate: Math.round((m.refreshRate ?? 0) * 100) / 100,
              scale: m.scale,
              x: m.x,
              y: m.y,
              transform: m.transform,
              focused: m.focused,
            })),
            monitorCount: display ? display.get_monitors().get_n_items() : 0,
          },
          compositor: compositor.kind,
          // EFFECTIVE compositor layout (the user's own config file included) —
          // what the system actually runs, not our shipped defaults; null where this
          // compositor has no such number (Hyalo draws no rounding yet, #684).
          compositorLayout: compositorSettings.effectiveLayout(),
          ai: {
            allowConfigWrite: agentConfig.allowConfigWrite,
            allowScreenshot: agentConfig.allowScreenshot,
            allowWindowClose: agentConfig.allowWindowClose,
            allowMcp: agentConfig.allowMcp,
            allowComputerUse: agentConfig.allowComputerUse,
            allowComputerControl: agentConfig.allowComputerControl,
            // The built-in Assistant's LIVE conversation, not a gate. Added for
            // agentNewConversation, whose refusal has to name something a caller
            // can actually poll — a refusal that names no next step is the defect
            // this surface keeps re-learning. Costs the Assistant nothing: it
            // cannot call dumpState (HIDDEN_ACTIONS), only outside clients can.
            assistant: {
              configured: agentService.configured(),
              busy: agentService.busy,
              state: agentService.state,
              turns: agentService.transcript.length,
            },
          },
          overlays: {
            controlCenter: status.cc_open,
            // The bar's keyboard walk (Super+Ctrl+B): true = the bar holds the keys.
            barKeyboard: status.bar_keyboard,
            dockKeyboard: status.dock_keyboard,
            notificationCenter: status.nc_open,
            prism: status.prism_open,
            appGrid: status.app_grid_open,
            systemMenu: status.system_menu_open,
            overview: status.island_mode === ISLAND_OVERVIEW,   // back-compat key
            island: status.island_mode,
            // Where the island physically sits, so an agent driving another app can
            // tell that a control it resolved is hidden behind the Assistant's own
            // panel — and close it (`setIsland closed`) instead of clicking where
            // the user cannot see. null = the island is painting nothing there.
            islandBounds: islandRect(),
            // Which monitor the open panel belongs to (A12); "" = unknown.
            panelMonitor: status.panel_monitor,
            // Read off the compositor, not Status: the Settings window is a normal
            // client, and once it lives in its own process (#571) nothing it does can
            // reach the shell's Status. A hidden Settings window is unmapped, so it is
            // not a client — same answer notify::visible used to give.
            settings: compositor.clients.some(isSettingsClient),
            about: status.about_open,
          },
          // Each surface's glass: its slider (floor) and its skin (common/ShellGlass.ts).
          glass: shellGlassState(),
          flags: {
            ccEditMode: status.cc_edit_mode,
            recording: status.recording,
            barExpandedId: status.bar_expanded_id,
            barOverflowOpen: status.bar_overflow_open,
            ccDetailId: status.cc_detail_id,
            agentPointer: isAgentPointerActive(),
            // Computer-use refuses while locked (daemon lockedRefusal);
            // set by hideForLock/showAfterLock below.
            locked: sessionLocked,
          },
          // WHO HOLDS THE KEYBOARD. The compositor will not tell you: `hyprctl
          // activewindow` reports the focused WINDOW (which stays put while a layer
          // surface holds the keys), `hyprctl layers` does not expose keyboard
          // interactivity at all, and Hyprland's log carries no focus lines (checked:
          // 55 MB, zero matches). But OUR side knows — GDK marks a toplevel active
          // when the compositor sends it wl_keyboard.enter — so ask the windows.
          //
          // `active` true on a shell surface means the keyboard is going THERE, not
          // to the user's window. `focusWidget` is what would receive a keypress
          // inside it, which is how you catch a surface holding the keyboard for a
          // panel that is no longer open.
          keyboardFocus: (() => {
            const out: Record<string, unknown> = {}
            try {
              for (const w of (app.get_windows() ?? [])) {
                const name = (w as any).name || "(unnamed)"
                let focusWidget: string | null = null
                try {
                  const f = (w as any).get_focus?.()
                  if (f) {
                    const cls = (f.cssClasses ?? []).join(".")
                    focusWidget = `${f.constructor?.$gtype?.name ?? "widget"}${cls ? "." + cls : ""}`
                  }
                } catch (_) {}
                // `is-active` is a PROPERTY on Gtk.Window, not a method — read it as
                // one (with get_property as a fallback) or GJS throws.
                let active = false
                try { active = !!(w as any).is_active } catch (_) {}
                if (!active) { try { active = !!(w as any).get_property?.("is-active") } catch (_) {} }
                out[name] = {
                  active,
                  visible: !!(w as any).visible,
                  focusable: !!(w as any).focusable,
                  focusWidget,
                }
              }
            } catch (e) {
              out["error"] = String(e)
            }
            return out
          })(),
        },
        null,
        2,
      )
    },
  },
  queryUI: {
    // The first clause is all an agent sees in veltrix-agent's action index, so it
    // has to say WHOSE windows these are: query_app reads other apps through
    // AT-SPI and cannot see Veltrix at all, and an agent that doesn't know this
    // tries the accessibility tree on its own Settings window and finds nothing.
    desc: "Read Veltrix's OWN windows as JSON — bar, dock, Control Center, Assistant island, Settings — read-only, and the only way to see them: query_app cannot. " +
      "Optional selector: `.cssClass`, `#id`, `Type`, or `selector@window` " +
      "(e.g. `queryUI .bar-app-name`, `queryUI .veltrix-menu-row@bar`)",
    run: async args => {
      const local = queryUI(args[0]) as any
      const remote = await requestSettings(["queryUI", args[0] ?? ""], false).catch(() => null)
      if (!remote) return JSON.stringify(local, null, 2)
      const settings = JSON.parse(remote)
      const nodes = [...(local.nodes ?? []), ...(settings.nodes ?? [])].slice(0, 500)
      return JSON.stringify({ ...local, count: nodes.length, nodes }, null, 2)
    },
  },
}

// alias → canonical command name, derived once from the table above.
const IPC_ALIASES: Record<string, string> = {}
for (const [name, { aliases }] of Object.entries(IPC_COMMANDS))
  for (const alias of aliases ?? []) IPC_ALIASES[alias] = name

// ─── The one dispatcher, and its door ───────────────────────────────────────
//
// `veltrix-ipc <cmd>` is a D-Bus method call, `Request(as) → s` on
// `org.veltrix.Shell` at `/org/veltrix/Shell`. You can make the same call with no
// client at all:
//
//   busctl --user call org.veltrix.Shell /org/veltrix/Shell \
//          org.veltrix.Shell Request as 1 dumpState
//
// It started life as AGS's `ags request`, a call on `io.Astal.ags`. The shell
// served that name too, as a compatibility door, from the day the AGS host went
// (2026-08-18) until the owner closed it (2026-09-23, tech-debt #76); a one-time
// migration rewrote `ags request` in users' own `hyprland-user.lua`
// (migrations/2026-09-23-ags-request-to-veltrix-ipc.sh). The application id was
// the other half and was settled earlier: with the host ours, the id is ours
// (`org.veltrix.desktop`), and Settings names itself on top of it (ui/lib/veltrix-kit/platform/app-id.ts).

/** Runs one IPC command and hands the response to `res`. May answer async. */
function dispatchRequest(argv: string[], res: (out: string) => void, sender?: string): void {
  if (!argv || argv.length === 0) return res("ok")
  const cmd = argv[0].replace("()", "")
  const entry = IPC_COMMANDS[cmd] ?? IPC_COMMANDS[IPC_ALIASES[cmd]]
  if (!entry) {
    console.warn(`[Handler] Unknown command: ${cmd}`)
    return res("unknown command — try `veltrix-ipc listActions`")
  }
  const out = entry.run(argv.slice(1), sender)
  // A command may legitimately return nothing (it acted, there is no payload);
  // the wire always carries a string, so normalise rather than widen `res`.
  const text = (v: unknown): string => (typeof v === "string" ? v : "ok")
  // Async commands (listWindows reads `hyprctl clients -j`) respond once the
  // Promise settles; sync commands respond immediately.
  if (out instanceof Promise) {
    out.then(v => res(text(v))).catch(e => res(`error: ${e}`))
    return
  }
  res(text(out))
}

const VELTRIX_BUS_NAME = "org.veltrix.Shell"
const VELTRIX_BUS_PATH = "/org/veltrix/Shell"
const VELTRIX_BUS_IFACE = `
<node>
  <interface name="org.veltrix.Shell">
    <signal name="WidgetCatalogChanged"/>
    <method name="Request">
      <arg type="as" name="argv" direction="in"/>
      <arg type="s" name="response" direction="out"/>
    </method>
  </interface>
</node>`

/**
 * Publish `org.veltrix.Shell`. Fail-soft on purpose: a shell that cannot take the
 * name must still boot and still answer on the deprecated one below, because
 * until the migration is finished that older name is the one a user's own
 * keybind file may still be calling.
 */
function exportShellBusName(): void {
  // GJS dispatches `<Method>Async(params, invocation)` as an async method and
  // waits for us to answer the invocation ourselves — which is what lets
  // `listWindows` finish its subprocess before the caller is told anything.
  const impl = {
    RequestAsync([argv]: [string[]], invocation: any) {
      try {
        dispatchRequest(argv ?? [], out =>
          invocation.return_value(new GLib.Variant("(s)", [out ?? "ok"])), invocation.get_sender())
      } catch (e) {
        // A throwing command must not leave the caller blocked until its D-Bus
        // timeout. Answered as a STRING, same shape as the async catch above, so
        // both doors fail identically.
        invocation.return_value(new GLib.Variant("(s)", [`error: ${e}`]))
      }
    },
  }

  try {
    const exported = Gio.DBusExportedObject.wrapJSObject(VELTRIX_BUS_IFACE, impl)
    Gio.bus_own_name(
      Gio.BusType.SESSION,
      VELTRIX_BUS_NAME,
      // The native dock (Hyalo preview, #959) may have claimed it first; it allows replacement.
      Gio.BusNameOwnerFlags.REPLACE,
      (conn: Gio.DBusConnection) => {
        try {
          exported.export(conn, VELTRIX_BUS_PATH)
          startWidgetCatalogNotifications(() => exported.emit_signal(CATALOG_SIGNAL, null))
        } catch (e) {
          console.error(`[IPC] could not export ${VELTRIX_BUS_PATH}:`, e)
        }
      },
      () => console.log(`[IPC] serving ${VELTRIX_BUS_NAME}`),
      () => console.warn(`[IPC] lost ${VELTRIX_BUS_NAME} — another shell owns it?`),
    )
  } catch (e) {
    console.error("[IPC] could not claim the bus name:", e)
  }
}

app.start({
  // The Wayland app-id of every regular window this process opens — except the
  // ones that name themselves (Settings, About). Under AGS this line was
  // overwritten with AGS's own id; see ui/lib/veltrix-kit/platform/host.ts.
  applicationId: "org.veltrix.desktop",
  applicationName: "VELTRIX",
  processName: "veltrix-shell",
  logDomain: "veltrix",
  main() {
    // First: the process-wide text direction, from the locale the shell
    // resolved at module load (detectLanguage). Every widget created after
    // this inherits it; the kit's START/END alignments and the `:dir(rtl)`
    // CSS overrides do the mirroring from there. See ui/lib/rtl.ts.
    applyLocaleDirection(currentLocale())
    // A shell restart during a display confirmation restores the previous mode.
    try { recoverSettingsDisplayPreviews() } catch (e) { console.error("[SettingsDisplay] Recovery:", String(e)) }
    // Connect to the independent session daemon even without a bell widget.
    // Reconnected history is mirrored silently; only live arrivals get banners.
    startNotifClient()
    // Development mode only: a CRITICAL in this shell's log becomes a critical
    // notification (the client above has to exist first). See core/DevLogWatch.ts.
    startDevLogWatch()
    // Hung-app watchdog: D-Bus Peer.Ping per window-owning app; badges the
    // Force Quit dialog and notifies once per episode. See core/HungApps.ts.
    startHungWatchdog()

    // hyprsunset and the schedule, from org.veltrix.night-light — here and nowhere else,
    // so a change from any process applies once. See core/NightLightSync.ts.
    startNightLightSync()

    // The accent / dark-mode user hooks, fired from the change itself so a change
    // made by any process fires them exactly once. See core/AppearanceHooks.ts.
    startAppearanceHooks()
    // …and what an appearance change does to the rest of the desktop (settings.ini, the
    // cursor in Hyprland and Xcursor, the portal-gtk restart, the greeter's mirror), once,
    // whoever wrote the key. See core/AppearanceSync.ts.
    startAppearanceSync()
    // The greeter's copy of the clock format. See core/RegionSync.ts.
    startRegionSync()

    // Content Safety's once-a-day re-enable reminder, while the protection is
    // off. Shell-owned (Settings exits on close, so it cannot own a daily
    // reminder). See core/ContentSafety.ts for the no-nag contract.
    startContentSafetyNudge(safetyConfig)

    // Content Safety reconcile (M2, fix pass): the bit defaults ON, but a
    // fresh install (or an out-of-band change) can leave the bit saying ON
    // while the system is unprotected. At startup the helper's status is
    // re-read; if they disagree, one notification offers one-tap "Apply
    // protection". Nothing is applied at login — the tap applies it.
    reconcileContentSafety(safetyConfig)

    // The update check: on boot (30 s in) and at most once a day after,
    // a newer GitHub release posts one persistent notification whose
    // "Update now" action opens a terminal running veltrix-update.
    // Silent when offline/rate-limited, quiet when up to date.
    // See core/UpdateCheck.ts for the no-nag contract.
    startUpdateCheck()

    // Prayer lock: at each prayer time a full-screen overlay names the
    // prayer and locks for 60 s, then unlocks automatically. The scheduler
    // only spawns the lock process (core/PrayerLock.ts); the lock itself —
    // its timer, its watchdog — lives in bin/veltrix-prayer-lock, which
    // calls setsid() at start, so a shell crash cannot strand the user.
    startPrayerLock()

    // (No DnD seeding here. The flag persists on its own — GSettings, via
    // core/NotifConfig.ts; the block that used to force it true at every main() —
    // which is every UI RELOAD, not just login — was removed 2026-08-16.)

    // Reduce motion: apply the current value to Hyprland (a separate process that
    // knows nothing about dconf) and keep watching. The shell-side readers are
    // pull-based (ScaleRevealer, DockPhysics) and need no init.
    initReduceMotion()

    // Agent-facing config surface (describeConfig/getConfig/setConfig)
    registerConfigEntries()
    // …and WHERE each of those settings is seen, derived from the Settings page
    // manifest. Injected here rather than imported by core/, which must not
    // import surfaces/ (the same reason `registerConfigEntries` lives outside it).
    setConfigLocations(configLocations())
    // …and the same registry for other processes: org.veltrix.Config1 (core/ConfigService.ts),
    // which the native Settings of toolkit phase 1 is a client of.
    exportConfigService()

    // The IPC door. Registered here rather than at module scope so the
    // commands it dispatches are wired first.
    exportShellBusName()
    // The XDG portal's consent prompts (camera, microphone, location…), drawn here
    // on behalf of bin/veltrix-portal. NOT an IPC command — see the file.
    exportConsentService()
    registerSystemGuard()  // system-file delete guard modal (2026-12-28)
    // What a call may share of the screen, asked on behalf of xdg-desktop-portal-wlr
    // (bin/veltrix-share-chooser). NOT an IPC command either — see the file.
    exportScreenShareService()
    // NetworkManager's secret agent + libnma's Wi-Fi dialogs, for the session.
    // Nothing may put a password on nmcli's command line — see core/NetworkAgent.ts.
    startWifiSecretsDialogs()

    // "The Assistant is working in this window" — the inner glow follows
    // agentService.busy. Also clears a glow left on by a shell that died mid-turn.
    initAgentGlow()

    // A new cursor theme/size never reaches the cursor already on screen — Hyprland
    // reloads the theme but never re-issues the shape. See common/CursorRefresh.ts.
    bindCursorThemeRefresh(Theme)
    // Same for a new interface icon theme: nothing re-asks a widget for its icon.
    // See common/IconThemeRefresh.ts.
    bindInterfaceIconRefresh()

    // Note: the veltrix-bar/dock blur layer rules live in hyprland.lua
    // (hl.layer_rule). They used to be re-applied here via `hyprctl keyword`,
    // which the Lua parser rejects ("Use eval.") — so those calls were dead
    // duplicates and have been removed.

    const windows = new Set<ShellWindow>()

    const initWinGlobal = (ctor: any, mon: Gdk.Monitor, array: any[]) => {
      try {
        const win = ctor(mon)
        windows.add(win)
        if (array) array.push(win)
      } catch (err) { console.error(`[UI] Failed to init ${ctor.name}:`, err) }
    }

    const nativeDockPreview = readNativeDockPreview()

    // ── Which monitor a panel belongs to (A12) ─────────────────────────────
    // Status stamps `panel_monitor` when a panel opens (core/Status.ts);
    // this is the resolver it asks. A panel: the monitor under the pointer
    // when the pointer is over one of OUR surfaces — that is the click that
    // opened it, and with follow-mouse off the focused monitor may be the
    // other screen — else the focused monitor, the convention the dock
    // walk and screenshot already use. A banner: the focused monitor
    // first, where the user is working; the pointer only as a fallback.
    // "" (unknown) leaves every bar answering, the single-monitor answer.
    const pointerMonitor = (): string => {
      try {
        const display = Gdk.Display.get_default()
        const [surface] = display?.get_default_seat()?.get_pointer()
          ?.get_surface_at_position() ?? []
        if (!display || !surface) return ""
        let ours = false
        windows.forEach(w => {
          if ((w as any).get_surface?.() === surface) ours = true
        })
        if (!ours) return ""
        return display.get_monitor_at_surface(surface)?.get_connector() ?? ""
      } catch { return "" }
    }
    status.panelMonitorResolver = purpose => {
      // The compositor's monitor name and GDK's connector are the same
      // DRM name today; if they ever diverge, stamping the compositor's
      // would name a monitor no bar owns and every panel would silently
      // never open. A name no live GDK monitor carries resolves to ""
      // (every bar answers) instead.
      let focused = compositor.focusedMonitor?.name ?? ""
      if (focused) {
        try {
          const mons: any = Gdk.Display.get_default()?.get_monitors()
          let known = false
          for (let i = 0; mons && i < mons.get_n_items(); i++)
            if (mons.get_item(i)?.get_connector() === focused) known = true
          if (!known) focused = ""
        } catch { focused = "" }
      }
      return purpose === "banner"
        ? (focused || pointerMonitor())
        : (pointerMonitor() || focused)
    }

    // One UI bundle per monitor, so hotplug can build for a monitor that
    // arrives and tear down the one that leaves (A12: before this, the
    // monitors were enumerated once at login; an unplugged monitor's bar
    // and dock stayed in `windows` forever, shadowing islandRect and
    // answering panel opens on a screen that no longer exists).
    const uiByMonitor = new Map<Gdk.Monitor, () => void>()
    const uiBuildAttempts = new Map<Gdk.Monitor, number>()

    const createUI = (monitor: Gdk.Monitor, idx: number) => {
      if (uiByMonitor.has(monitor)) return
      let disposed = false
      let rebuildTimer: number | null = null
      let offDockSettings: (() => void) | null = null
      let geometryId = 0
      let scaleId = 0
      // Registered before building, so a throw mid-build still leaves a
      // teardown that removes whatever did get built.
      uiByMonitor.set(monitor, () => {
        if (disposed) return
        disposed = true
        if (rebuildTimer) { GLib.source_remove(rebuildTimer); rebuildTimer = null }
        offDockSettings?.()
        if (geometryId) { try { monitor.disconnect(geometryId) } catch { /* gone */ } }
        if (scaleId) { try { monitor.disconnect(scaleId) } catch { /* gone */ } }
        // A panel open on the monitor that just left closes with it: its
        // bar is about to be disposed, grab and all, and leaving the state
        // open would strand it on a screen that is not there. Panels on
        // other monitors are untouched.
        const connector = monitor.get_connector() ?? ""
        if (connector && status.panel_monitor === connector) {
          status.closeOverlays()
          status.island_mode = ""
          status.bar_expanded_id = ""
          status.bar_overflow_open = false
          status.bar_edit_mode = false
          status.panel_monitor = ""
        }
        const mine: any[] = []
        windows.forEach(w => { if ((w as any).gdkmonitor === monitor) mine.push(w) })
        for (const w of mine) {
          windows.delete(w)
          try { w.close() } catch { /* already closed */ }
          // close() alone leaks the window and everything subscribed under
          // it — the dock rebuild below measured this (2026-09-29).
          try { w.run_dispose() } catch { /* already disposed */ }
        }
      })
      try {
        // The dock stays clickable through the bar's grab while the app grid is
        // open (the grid lives on the bar's surface, #708 point 3). Resolved LAZILY:
        // the dock window is rebuilt on a position or auto-hide change
        // (scheduleDockRebuild below), so a captured reference would point at a
        // closed surface.
        const barWin = Bar(monitor, () => {
          const docks: Gtk.Window[] = []
          windows.forEach(w => {
            if (w.name === "veltrix-dock" && (w as any).gdkmonitor === monitor) docks.push(w as any)
          })
          return docks
        })
        // A cursor theme/size change that fired while the pointer was over a
        // third-party app (or the desktop at login) leaves a repaint pending —
        // the next enter into the bar or the dock is what can run it. See
        // common/CursorRefresh.ts. The dock is rebuilt on position/auto-hide
        // changes, so the rebuilt window gets its own controller below.
        ;(barWin as any).gdkmonitor = monitor
        // Registered as built, not after all three: if Dock/AgentPointer
        // throws, the teardown above finds windows by gdkmonitor in this
        // set, and a bar built but unregistered would leak past unplug.
        windows.add(barWin)
        bindCursorRepaintOnEnter(barWin as any)
        // The Hyalo preview can run the native dock instead (org.veltrix.dock native-preview,
        // read at login by start-shell, which starts it): then this shell draws none.
        const dockWin = nativeDockPreview ? null : Dock(monitor)
        if (dockWin) { (dockWin as any).gdkmonitor ??= monitor; windows.add(dockWin) }
        if (dockWin) bindCursorRepaintOnEnter(dockWin as any)
        // Fake AI cursor (created UNMAPPED — zero cost until an action plays)
        // Moving wallpaper: BACKGROUND layer per monitor, created BEFORE
        // the desktop widgets so it stacks under their cards (same layer:
        // creation order is stacking order) and over awww's static underlay.
        try {
          const animatedWin = AnimatedWallpaperSurface(monitor)
          ;(animatedWin as any).gdkmonitor ??= monitor
          windows.add(animatedWin as any)
        } catch (e) { console.error("[AnimatedWallpaper] failed to build:", e) }
        // Desktop widgets: BACKGROUND layer per monitor (widgets lane).
        try {
          const desktopWidgetsWin = DesktopWidgets(monitor)
          ;(desktopWidgetsWin as any).gdkmonitor ??= monitor
          windows.add(desktopWidgetsWin as any)
        } catch (e) { console.error("[DesktopWidgets] failed to build:", e) }
        const pointerWin = AgentPointer(monitor)
        ;(pointerWin as any).gdkmonitor ??= monitor
        windows.add(pointerWin as any);

        // Dock rebuild on settings or pinned list change
        const scheduleDockRebuild = () => {
          if (nativeDockPreview || disposed) return
          if (rebuildTimer) GLib.source_remove(rebuildTimer)
          rebuildTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            rebuildTimer = null
            try {
              syncConstants()
              // Collect old dock windows BEFORE creating the new one.
              const oldDocks: any[] = []
              windows.forEach(w => {
                if (w.name === "veltrix-dock" && (w as any).gdkmonitor === monitor) {
                  oldDocks.push(w)
                }
              })
              // Create new dock first so its exclusive zone is established before
              // the old window closes — prevents the gap where Hyprland briefly
              // sees no exclusive zone and expands windows into the dock area.
              const newDock = Dock(monitor)
              bindCursorRepaintOnEnter(newDock as any)
              windows.add(newDock)
              // Now it is safe to close the old dock.
              // ⚠️ close() alone does NOT destroy it: in GTK4 it only drops GTK's own
              // reference, and "destroy" is emitted at dispose — which never comes,
              // because the dock's own subscriptions (HyprlandState, Theme, the adaptive
              // glass…) hold the window, and they are released only ON "destroy".
              // Measured 2026-09-29: every rebuild left the old dock unmapped but alive,
              // still listening, and still registered as a glass surface. run_dispose()
              // is what gtk_widget_destroy() did in GTK3: it runs the teardown now.
              for (const w of oldDocks) {
                windows.delete(w)
                w.close()
                w.run_dispose()
              }
            } catch (e) { console.error("[DockRebuild] Dock rebuild failed:", e) }
            return GLib.SOURCE_REMOVE
          })
        }
        // Only rebuild when layer-shell anchors/mode actually change.
        // All other settings (iconSize, magnification, etc.) are applied
        // in-place by Dock.tsx's internal onDockSettingsChanged listener.
        let _prevPos = dockSettings.position
        let _prevAutoHide = dockSettings.autoHide
        offDockSettings = onDockSettingsChanged((s) => {
          if (s.position !== _prevPos || s.autoHide !== _prevAutoHide) {
            _prevPos = s.position
            _prevAutoHide = s.autoHide
            scheduleDockRebuild()
          }
        })

        // Display scale / resolution change: the axis captures monMain/WIN_W/WIN_H
        // from the monitor geometry at build time, so a runtime scale change leaves
        // them stale and the dock's centering + input-region math breaks ("goes
        // crazy"). The monitor's logical geometry changes on any scale/mode change,
        // so rebuild with fresh geometry. (Debounced by scheduleDockRebuild.)
        try { geometryId = monitor.connect("notify::geometry", scheduleDockRebuild); scaleId = monitor.connect("notify::scale-factor", scheduleDockRebuild) }
        catch (e) { console.error("[UI] monitor geometry watch failed:", e) }
        uiBuildAttempts.delete(monitor)

      } catch (e) {
        console.error(`[UI] Error:`, e)
        // A half-built monitor must not stay registered as built: the
        // entry would make every later syncMonitors skip it, leaving
        // that screen bar-less until replug. Tear the partial build
        // down, drop the entry, and retry bounded — syncMonitors only
        // runs at boot and on items-changed, so without this timer a
        // transient throw leaves the screen bar-less; the cap keeps a
        // deterministic throw from looping.
        const teardown = uiByMonitor.get(monitor)
        uiByMonitor.delete(monitor)
        try { teardown?.() } catch { /* partial build already gone */ }
        const attempts = (uiBuildAttempts.get(monitor) ?? 0) + 1
        uiBuildAttempts.set(monitor, attempts)
        if (attempts <= 3) {
          GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
            const mons: any = Gdk.Display.get_default()?.get_monitors()
            let live = false
            for (let i = 0; mons && i < mons.get_n_items(); i++)
              if (mons.get_item(i) === monitor) live = true
            if (live) createUI(monitor, idx)
            return GLib.SOURCE_REMOVE
          })
        }
      }
    }

    try {
      const display = Gdk.Display.get_default()
      if (display) {
        const monitors: any = display.get_monitors()
        const syncMonitors = () => {
          const live = new Set<Gdk.Monitor>()
          const n = monitors.get_n_items()
          for (let i = 0; i < n; i++) {
            const mon = monitors.get_item(i) as Gdk.Monitor
            live.add(mon)
            createUI(mon, i)
          }
          // Whatever we built for a monitor the display no longer lists
          // is torn down now, not left in `windows` to shadow the live
          // bars (islandRect) or answer the next panel open.
          for (const [mon, dispose] of [...uiByMonitor]) {
            if (!live.has(mon)) {
              uiByMonitor.delete(mon)
              try { dispose() } catch (e) { console.error("[UI] monitor teardown failed:", e) }
            }
          }
        }
        syncMonitors()
        // Hotplug: a monitor plugged in after login gets its bar/dock/
        // pointer; one unplugged loses them (A12). The list model is the
        // display's own, so this fires for both compositors alike.
        monitors.connect("items-changed", syncMonitors)
      }
    } catch (e) { console.error(`[UI] Error:`, e) }

    //  Toggles Logic
    // Plain Status, like every other overlay; dumpState reads the same property.
    const toggleAppGrid = () => { status.app_grid_open = !status.app_grid_open }
    // Every surface's glass is registered by now (Bar.tsx): it follows the theme from here.
    startShellGlass()
    // Same idiom for the island's covered rect (see islandRect's declaration).
    islandRect = () => {
      // The panel monitor's bar first (A12): with a bar per monitor, the
      // first occupied rect in set order may be another screen's island.
      let fallback: Rect | null = null
      let chosen: Rect | null = null
      windows.forEach(w => {
        if (chosen || w.name !== "veltrix-bar") return
        try {
          const r = (w as any).occupiedRect?.() ?? null
          if (!r) return
          fallback ??= r
          if (!status.panel_monitor || (r as any).monitor === status.panel_monitor)
            chosen = r
        } catch (e) { console.error(e) }
      })
      return chosen ?? fallback
    }
    // Settings is a separate application; a crash cannot take down shell surfaces.
    // These are invoked fire-and-forget (dock, app grid, system menu, iPad mode,
    // IPC) and nothing awaits them — so they must NEVER reject. A failed launch
    // logs a warning instead of an unhandled promise rejection. Seen live
    // 2026-11-15: two taps on a Settings that died at startup (the 16-char
    // process name) left two "Unhandled promise rejection" warnings in the
    // shell log, one per tap, next to the two CRITICALs.
    const openSettings = async () => {
        try { await requestSettings(["open"]) }
        catch (e) { console.warn("[openSettings]", e) }
    }
    const openSettingsPage = async (id: string): Promise<string> => {
        try { return (await requestSettings(["page", id])) ?? "error: Settings unavailable" }
        catch (e) { console.warn("[openSettingsPage]", e); return "error: Settings unavailable" }
    }
    const openAppSettings = async (id: string): Promise<string> => {
        try { return (await requestSettings(["app", id])) ?? "error: Settings unavailable" }
        catch (e) { console.warn("[openAppSettings]", e); return "error: Settings unavailable" }
    }
    const toggleOverview = () => {
      status.toggleOverview()
    }
    const toggleBarOverlay = () => {
      // Over a fullscreen window: the bar AND the dock come up together (#679 #15), and go
      // together. Activation requires a fullscreen window; deactivation is always allowed.
      // The dock follows the bar's state, so the two never end up one up and one down.
      let next: boolean | null = null
      windows.forEach(w => {
        if (w.name === "veltrix-bar") {
          const isActive = (w as any).isBarOverlayActive?.() ?? false
          const isFullscreen = (w as any).isBarFullscreenMode?.() ?? false
          if (!isActive && !isFullscreen) return
          next = !isActive
          ;(w as any).setBarOverlayMode?.(next)
        }
      })
      if (next === null) return
      windows.forEach(w => { if (w.name === "veltrix-dock") (w as any).setOverFullscreen?.(next) })
    }
    // About window — lazy, created only when first toggled, destroyed on close
    status.connect("notify::about-open", () => {
      if (status.about_open) try { AboutWindow() } catch (e) { console.error("[About] failed:", e) }
    })
    const lockScreen = () => {
      sessionLocked = true
      AnimatedWallpaper.setLocked(true) // moving wallpaper pauses under the lock
      // Never act on the lockscreen: halt any Assistant turn in flight.
      if (agentService.busy) agentService.cancel()
      windows.forEach(w => {
        // Why hide at all, when ext-session-lock-v1 already hides every layer?
        // Because the protocol only covers the steady state. Hyprland's
        // renderAllClientsForWorkspace returns BEFORE drawing any layer once the
        // lock client has confirmed (`clientLocked()`), and only layers carrying
        // the `above_lock` rule come back above the lock surface — Veltrix sets
        // that rule nowhere, so nothing of ours can outrank the lockscreen.
        // Input matches: with the session locked the pointer hit-test skips
        // every layer without `above_lock 2`, and keyboard focus is forced onto
        // the lock surface. (Verified against Hyprland 0.56 sources 2026-08-07:
        // Renderer.cpp renderAllClientsForWorkspace/renderLockscreen/renderLayer,
        // ViewHitTester.cpp layerSurfaceAt, InputManager.cpp.)
        //
        // What IS ours to cover are the two gaps around that steady state:
        //   1. bin/veltrix-lock calls hideForLock BEFORE launching the bundle.
        //      Until the lock surface is committed on every monitor the session
        //      still renders whole — bar, dock and island included.
        //   2. The OVERLAY fallback (Gtk4SessionLock unsupported), where the
        //      lockscreen is just another OVERLAY layer competing with ours.
        // On Hyalo neither gap exists: from the lock request nothing of the session
        // can be reached, and an output keeps showing the session, bar and dock
        // included, until its lock surface has drawn — then cuts straight to it
        // (hyalo/compositor/src/lock.rs). Hiding them first only made the desktop
        // change under the user's eyes for the ~1 s the lockscreen takes to start.
        if (!onHyalo() && (w.name === "veltrix-bar" || w.name === "veltrix-dock")) {
          try { w.hide() } catch (e) {}
        }
        // The agent pointer paints on OVERLAY (above the lockscreen fallback) —
        // vanish it instantly, symmetric with hiding the rest of the shell skin.
        if (w.name === "veltrix-agent-pointer") {
          try { (w as any).agentPointerCancel?.(true) } catch (e) {}
        }
      })
    }
    const unlockScreen = () => {
      sessionLocked = false
      AnimatedWallpaper.setLocked(false)
      // A rotation set to "on each unlock" advances here — before the Hyalo
      // early return, because the wallpaper still changes on Hyalo unlocks
      // even though nothing was hidden.
      Wallpaper.rotateOnUnlock()
      if (onHyalo()) return // nothing was hidden (lockScreen)
      windows.forEach(w => {
        if (w.name === "veltrix-bar" || w.name === "veltrix-dock") {
          try { w.present() } catch (e) {}
        }
      })
    }

    // Fake AI cursor choreography (PURELY VISUAL — veltrix-input injects the real
    // input; see surfaces/agent-pointer/). Action kinds route to the overlay on
    // the monitor containing the target point and return a Promise that resolves
    // when the cursor LANDS; confirm/cancel broadcast (ungated — they only ever
    // finish an animation that the gate already allowed to start).
    const agentPointer = (...args: string[]): string | Promise<string | void> => {
      const kind = (args[0] ?? "").trim()
      const pointers: any[] = []
      windows.forEach(w => { if (w.name === "veltrix-agent-pointer") pointers.push(w) })
      if (pointers.length === 0) return "agent-pointer overlay unavailable"
      if (kind === "confirm" || kind === "cancel") {
        pointers.forEach(p => {
          try { kind === "confirm" ? p.agentPointerConfirm() : p.agentPointerCancel() }
          catch (e) { console.error("[AgentPointer] IPC:", e) }
        })
        return "ok"
      }
      if (!["click", "rightclick", "move", "scroll", "drag"].includes(kind))
        return "usage: agentPointer click|rightclick|move|scroll <gx> <gy> [from <bx> <by>] | drag <gx> <gy> <gx2> <gy2> [from <bx> <by>] | confirm | cancel"
      // Defense in depth: the visual mirrors gated computer-control actions, so
      // action kinds obey the same gate (veltrix-click checks it too).
      if (!agentConfig.allowComputerControl)
        return "computer-control is disabled — the agent-pointer visual only plays for gated actions"
      const rest = args.slice(1)
      const li = rest.indexOf("label")
      const label = li >= 0 ? rest.slice(li + 1).join(" ").slice(0, 42) : ""
      const head = li >= 0 ? rest.slice(0, li) : rest
      const fi = head.indexOf("from")
      const coords = (fi >= 0 ? head.slice(0, fi) : head).map(Number)
      const fromPair = (fi >= 0 ? head.slice(fi + 1, fi + 3) : []).map(Number)
      const [gx, gy, gx2, gy2] = coords
      if (!isFinite(gx) || !isFinite(gy)) return "agentPointer: numeric <gx> <gy> required"
      if (kind === "drag" && (!isFinite(gx2) || !isFinite(gy2)))
        return "agentPointer drag: numeric <gx2> <gy2> required"
      const [fbx, fby] = fromPair
      const target = pointers.find(p => {
        try {
          const g = p.gdkmonitor?.get_geometry?.()
          return g && gx >= g.x && gx < g.x + g.width && gy >= g.y && gy < g.y + g.height
        } catch { return false }
      }) ?? pointers[0]
      return target.agentPointerRun(kind, gx, gy, gx2, gy2,
        isFinite(fbx) ? fbx : undefined, isFinite(fby) ? fby : undefined,
        label || undefined)
    }

    // Register IPC handlers (used by requestHandler)
    ipc.toggleAppGrid = toggleAppGrid
    ipc.agentPointer = agentPointer
    ipc.openSettings = openSettings
    ipc.openAppSettings = openAppSettings
    ipc.openSettingsPage = openSettingsPage
    ipc.toggleOverview = toggleOverview
    ipc.openFinder = (path?: string) => { FinderWindow(path) }
    ipc.toggleBarOverlay = toggleBarOverlay
    ipc.lockScreen = lockScreen
    ipc.unlockScreen = unlockScreen

    // Typed shared registry used by Dock, DockItem, Bar, AppGrid widgets
    shellActions.toggleAppGrid = toggleAppGrid
    shellActions.editDesktopWidgets = () => {
      const connector = pointerMonitor() || compositor.focusedMonitor?.name
      const editors = [...windows].filter(w => w.editWidgets)
      const target = editors.find(w => w.gdkmonitor?.get_connector() === connector) ?? editors[0]
      target?.editWidgets?.()
    }
    shellActions.openSettings = openSettings
    shellActions.openSettingsPage = openSettingsPage
    shellActions.openAppSettings = openAppSettings
    shellActions.toggleOverview = toggleOverview
    shellActions.openFinder = (path?: string) => { FinderWindow(path) }
    shellActions.toggleBarOverlay = toggleBarOverlay
    shellActions.lockScreen = lockScreen
    shellActions.unlockScreen = unlockScreen
    shellActions.getWorkspaceMode = (id: number) => workspaceModes.getEffectiveMode(id)
    shellActions.setWorkspaceMode = (id: number, mode: WorkspaceMode | "default") => workspaceModes.setWorkspaceMode(id, mode)
    shellActions.toggleWorkspaceMode = (id?: number) => workspaceModes.toggleWorkspaceMode(id)

    // User hooks (~/.config/veltrix/hooks/<event>.d/) — see bin/veltrix-hook.
    // Last in main() on purpose: `session-started` should mean the desktop is
    // there, not that we are halfway through building it. It fires once per
    // LOGIN, not once per process — a UI reload re-enters main() and the stamp
    // in the runtime dir is what tells the two apart.
    fireSessionStartedOnce()

  },
})
