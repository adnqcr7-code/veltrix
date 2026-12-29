import Gtk from "gi://Gtk?version=4.0"
import GLib from "gi://GLib"
import { clearChildren } from "../../../common/dispose"
import { SHELL_ROOT } from "../../../core/Paths"
import { providerLogoFile } from "../../system-guard/cloud"
import { execAsync } from "../../../../lib/process"
import { showVeltrixAlert, VeltrixButton, VeltrixRow, VeltrixEmptyRow } from "../../../../lib/veltrix-kit"
import { listGroup, pageBox, onPageShown } from "../SettingsHelpers"

// ── Cloud accounts (Settings → Accounts) ─────────────────────────────────────
// The page is a face over the `veltrix-cloud` CLI (bin/veltrix-cloud, rclone
// underneath): providers / status / connect / disconnect / mount / unmount,
// JSON in and out. Nothing here talks to a provider directly and no password
// is ever collected in this UI — sign-in happens in the browser with the
// provider (OAuth), or with access keys the backend asks for itself.
//
// Provider rows carry the service's real logo (in-repo vector assets under
// assets/cloud/, nominative identification only).
//
// Strings are literal English for now, like Settings.tsx's MAC_LABELS: the
// i18n catalogues are outside this slice, and inventing keys that no locale
// defines would render the raw key. TODO(i18n): move to settings.accounts.*
// keys in every locale when the catalogues are next touched.

interface Provider {
    id: string
    name: string
    kind: string
    auth: string
    note: string
}

interface Account {
    name: string
    provider: string
    mounted: boolean
    mountPath: string
    state: string
}

// Static catalogue, shown ONLY when the backend cannot be reached (and then
// with Connect disabled and the error on screen) so the page still says what
// Veltrix supports instead of pretending nothing exists. It mirrors the
// backend registry; when the backend answers, its list wins.
const FALLBACK_PROVIDERS: Provider[] = [
    { id: "google-drive", name: "Google Drive", kind: "drive", auth: "oauth", note: "Sign in with Google in your browser." },
    { id: "onedrive", name: "OneDrive", kind: "drive", auth: "oauth", note: "Sign in with Microsoft in your browser." },
    { id: "dropbox", name: "Dropbox", kind: "drive", auth: "oauth", note: "Sign in with Dropbox in your browser." },
    { id: "box", name: "Box", kind: "drive", auth: "oauth", note: "Sign in with Box in your browser." },
    { id: "pcloud", name: "pCloud", kind: "drive", auth: "oauth", note: "Sign in with pCloud in your browser." },
    { id: "mega", name: "MEGA", kind: "drive", auth: "keys", note: "Connects with your MEGA account details, asked for by the setup step — never typed into Veltrix." },
    { id: "webdav", name: "WebDAV", kind: "server", auth: "keys", note: "Any WebDAV server (Nextcloud, ownCloud, a NAS…). The setup step asks for its address and keys." },
    { id: "s3", name: "Amazon S3", kind: "server", auth: "keys", note: "S3-compatible storage. The setup step asks for the endpoint and access keys." },
]

const CLOUD = "veltrix-cloud"
const CONFIG_PATH = `${GLib.get_home_dir()}/.config/veltrix/cloud.json`

// ── ~/.config/veltrix/cloud.json ─────────────────────────────────────────────
// Only the "mount on login" choices are ours; unknown keys are preserved so
// the backend (or a future page) can keep its own state in the same file.

function readCloudConfig(): Record<string, any> {
    try {
        const [ok, bytes] = GLib.file_get_contents(CONFIG_PATH)
        if (!ok) return {}
        const parsed = JSON.parse(new TextDecoder().decode(bytes as Uint8Array))
        return parsed && typeof parsed === "object" ? parsed : {}
    } catch { return {} }
}

function writeCloudConfig(cfg: Record<string, any>) {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(CONFIG_PATH), 0o755)
        GLib.file_set_contents(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n")
    } catch (e) { console.error("[Accounts] write cloud.json:", e) }
}

function mountOnLogin(name: string): boolean {
    const map = readCloudConfig().mountOnLogin
    return !!(map && typeof map === "object" && map[name])
}

function setMountOnLogin(name: string, on: boolean) {
    const cfg = readCloudConfig()
    const map = cfg.mountOnLogin && typeof cfg.mountOnLogin === "object" ? cfg.mountOnLogin : {}
    if (on) map[name] = true
    else delete map[name]
    cfg.mountOnLogin = map
    writeCloudConfig(cfg)
    // The systemd template unit is the actual mount-at-login mechanism.
    execAsync(["systemctl", "--user", on ? "enable" : "disable", `veltrix-cloud@${name}.service`],
        { timeoutMs: 30_000 }).catch(e => console.error("[Accounts] mount-on-login unit:", e))
}

// ── Backend ──────────────────────────────────────────────────────────────────

async function cloudJson<T>(args: string[]): Promise<T> {
    const out = await execAsync([CLOUD, ...args], { timeoutMs: 30_000 })
    return JSON.parse(out) as T
}

function providerLabel(providers: Provider[], account: Account): string {
    const hit = providers.find(p => p.id === account.provider || p.name === account.provider)
    return hit ? hit.name : account.provider
}

// Status pill text/class from the backend's state, with `mounted` winning:
// a mounted account is mounted whatever word the backend picked.
function statusOf(a: Account): { label: string; cls: string } {
    const s = (a.state || "").toLowerCase()
    if (a.mounted || s === "mounted") return { label: "Mounted", cls: "is-mounted" }
    if (s === "error" || s === "failed") return { label: "Error", cls: "is-error" }
    if (s === "offline" || s === "unreachable") return { label: "Offline", cls: "is-offline" }
    return { label: "Connected", cls: "is-connected" }
}

function windowOf(w: Gtk.Widget): Gtk.Window | null {
    const root = w.get_root()
    return root instanceof Gtk.Window ? (root as unknown as Gtk.Window) : null
}

// Provider logo tile: the service's real mark (assets/cloud/*.svg, white
// rounded tile baked into the asset so Accounts and Finder match exactly).
// Unknown providers fall back to a monogram chip.
function chipFor(provider: string, name: string): Gtk.Widget {
    const file = providerLogoFile(provider) ?? providerLogoFile(name)
    if (file) {
        const img = new Gtk.Image({
            css_classes: ["accounts-logo"],
            pixel_size: 40,
            valign: Gtk.Align.CENTER,
            halign: Gtk.Align.CENTER,
        })
        img.set_from_file(`${SHELL_ROOT}/assets/cloud/${file}`)
        return img
    }
    const letter = (name.replace(/[^A-Za-z0-9]/g, "").charAt(0) || "?").toUpperCase()
    return new Gtk.Label({
        label: letter,
        css_classes: ["accounts-chip"],
        valign: Gtk.Align.CENTER,
        halign: Gtk.Align.CENTER,
    })
}

function statusPill(a: Account): Gtk.Widget {
    const { label, cls } = statusOf(a)
    return new Gtk.Label({
        label,
        css_classes: ["accounts-status", cls],
        valign: Gtk.Align.CENTER,
    })
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function AccountsPage() {
    const page = pageBox("accounts-page")

    let providers: Provider[] = FALLBACK_PROVIDERS
    let accounts: Account[] = []
    let backendError: string | null = null
    let loaded = false
    let refreshing = false
    const busy = new Set<string>()          // account names with an action running
    let connecting: string | null = null    // provider id mid-connect

    const connectedGroup = listGroup(
        "Connected accounts",
        "A mounted account appears as a folder in Finder and in every app. Unmounting or disconnecting never deletes anything in the cloud.",
    )
    page.append(connectedGroup.box)

    const addGroup = listGroup(
        "Add an account",
        "Sign-in happens in your browser, with the provider. Veltrix never sees or stores your password.",
    )
    page.append(addGroup.box)

    const errorAlert = (from: Gtk.Widget, heading: string, e: unknown) => {
        const detail = String((e as any)?.message ?? e).trim()
        showVeltrixAlert({
            parent: windowOf(from),
            heading,
            body: detail || "The cloud helper did not say why. Try again, or run `veltrix-cloud status` in a terminal to see more.",
            responses: [{ id: "ok", label: "OK", suggested: true }],
            onResponse: () => {},
        })
    }

    // ── Actions ──────────────────────────────────────────────────────────────

    const runAccountAction = async (from: Gtk.Widget, a: Account, verb: "mount" | "unmount" | "disconnect") => {
        busy.add(a.name)
        rebuild()
        try {
            await execAsync([CLOUD, verb, a.name], { timeoutMs: 120_000 })
            if (verb === "disconnect") setMountOnLogin(a.name, false)
        } catch (e) {
            errorAlert(from, verb === "mount" ? `Could not mount “${a.name}”`
                : verb === "unmount" ? `Could not unmount “${a.name}”`
                : `Could not disconnect “${a.name}”`, e)
        } finally {
            busy.delete(a.name)
            await refresh()
        }
    }

    const confirmDisconnect = (from: Gtk.Widget, a: Account) => {
        showVeltrixAlert({
            parent: windowOf(from),
            heading: `Disconnect “${a.name}”?`,
            body: `Veltrix will forget this ${providerLabel(providers, a)} account and unmount its folder. Your files stay in the cloud, untouched — you can connect again any time.`,
            responses: [
                { id: "cancel", label: "Cancel" },
                { id: "disconnect", label: "Disconnect", destructive: true },
            ],
            onResponse: (id) => { if (id === "disconnect") void runAccountAction(from, a, "disconnect") },
        })
    }

    // A fresh, unused account name for a provider: its id, then id-2, id-3…
    // (the same service can be connected more than once).
    const freshName = (p: Provider): string => {
        const base = p.id.replace(/[^a-z0-9-]/gi, "-").toLowerCase() || "cloud"
        const taken = new Set(accounts.map(a => a.name))
        if (!taken.has(base)) return base
        for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`
    }

    const startConnect = async (from: Gtk.Widget, p: Provider) => {
        const name = freshName(p)
        connecting = p.id
        rebuild()
        try {
            // OAuth sign-in in the browser can take a while; five minutes is
            // generous without leaving the page spinning forever.
            await execAsync([CLOUD, "connect", p.id, name], { timeoutMs: 300_000 })
        } catch (e) {
            errorAlert(from, `Could not connect ${p.name}`, e)
        } finally {
            connecting = null
            await refresh()
        }
    }

    const confirmConnect = (from: Gtk.Widget, p: Provider) => {
        const name = freshName(p)
        const steps = p.auth === "keys"
            ? `1. A setup step will ask for the details this service needs (server address and access keys).\n2. Those go into rclone's config on this computer — Veltrix itself never sees them.\n3. Come back here when it finishes.\n\nThe account will be added as “${name}”.`
            : `1. Your browser will open ${p.name}'s sign-in page.\n2. Sign in there — your password goes to ${p.name}, never to Veltrix.\n3. When the browser says you can close it, come back here.\n\nThe account will be added as “${name}”.`
        showVeltrixAlert({
            parent: windowOf(from),
            heading: `Connect ${p.name}`,
            body: steps,
            responses: [
                { id: "cancel", label: "Cancel" },
                { id: "connect", label: "Connect", suggested: true },
            ],
            onResponse: (id) => { if (id === "connect") void startConnect(from, p) },
        })
    }

    // ── Rows ─────────────────────────────────────────────────────────────────

    const accountRow = (a: Account): Gtk.ListBoxRow => {
        const isBusy = busy.has(a.name)
        const trailing = new Gtk.Box({ spacing: 8, valign: Gtk.Align.CENTER })
        trailing.append(statusPill(a))

        const mountBtn = VeltrixButton({
            label: isBusy ? "Working…" : a.mounted ? "Unmount" : "Mount",
            variant: a.mounted ? "secondary" : "primary",
            size: "compact", pill: true, sensitive: !isBusy,
        })
        mountBtn.connect("clicked", () => void runAccountAction(mountBtn, a, a.mounted ? "unmount" : "mount"))
        trailing.append(mountBtn)

        const disconnectBtn = VeltrixButton({
            label: "Disconnect", variant: "ghost", size: "compact", pill: true, sensitive: !isBusy,
        })
        disconnectBtn.connect("clicked", () => confirmDisconnect(disconnectBtn, a))
        trailing.append(disconnectBtn)

        // Mount-on-login lives in the row footer: it belongs to this account,
        // but must not compete with Mount/Disconnect in the trailing slot.
        const footer = new Gtk.Box({ spacing: 10, valign: Gtk.Align.CENTER })
        footer.margin_start = 56   // chip (40) + row spacing (16): aligns with the title
        const loginLabel = new Gtk.Label({
            label: "Mount on login",
            css_classes: ["veltrix-row-subtitle"],
            valign: Gtk.Align.CENTER,
        })
        const loginSwitch = new Gtk.Switch({ active: mountOnLogin(a.name), valign: Gtk.Align.CENTER })
        loginSwitch.update_property([Gtk.AccessibleProperty.LABEL], [`Mount ${a.name} on login`])
        loginSwitch.connect("state-set", (_: any, state: boolean) => {
            setMountOnLogin(a.name, state)
            return false
        })
        footer.append(loginLabel)
        footer.append(loginSwitch)

        const subtitle = a.mounted && a.mountPath
            ? `${providerLabel(providers, a)} · ${a.mountPath}`
            : providerLabel(providers, a)
        return VeltrixRow(a.name, subtitle, trailing, [], undefined, chipFor(a.provider, providerLabel(providers, a)), footer)
    }

    const providerRow = (p: Provider): Gtk.ListBoxRow => {
        const isConnecting = connecting === p.id
        const btn = VeltrixButton({
            label: isConnecting ? "Connecting…" : "Connect",
            variant: "primary",
            size: "compact", pill: true,
            // Without the backend there is nothing to connect WITH.
            sensitive: !backendError && !isConnecting && connecting === null,
        })
        btn.connect("clicked", () => confirmConnect(btn, p))
        return VeltrixRow(p.name, p.note, btn, [], undefined, chipFor(p.id, p.name))
    }

    const rebuild = () => {
        clearChildren(connectedGroup.listBox)
        if (!loaded) {
            connectedGroup.listBox.append(VeltrixEmptyRow("Checking for cloud accounts…"))
        } else if (backendError) {
            const retry = VeltrixButton({ label: "Try again", variant: "secondary", size: "compact", pill: true })
            retry.connect("clicked", () => void refresh())
            connectedGroup.listBox.append(VeltrixRow(
                "Cloud accounts unavailable",
                `The veltrix-cloud helper could not be reached, so connected accounts cannot be shown. (${backendError})`,
                retry,
            ))
        } else if (accounts.length === 0) {
            connectedGroup.listBox.append(VeltrixEmptyRow("No cloud accounts connected yet"))
        } else {
            for (const a of accounts) connectedGroup.listBox.append(accountRow(a))
        }

        clearChildren(addGroup.listBox)
        for (const p of providers) addGroup.listBox.append(providerRow(p))
    }

    // ── Refresh ──────────────────────────────────────────────────────────────
    // Re-asked on every visit (accounts can be connected/mounted from a
    // terminal while Settings sits cached) and after every action.

    const refresh = async () => {
        if (refreshing) return
        refreshing = true
        try {
            const [prov, status] = await Promise.all([
                cloudJson<Provider[]>(["providers"]),
                cloudJson<any>(["status"]),
            ])
            if (Array.isArray(prov) && prov.length > 0) providers = prov
            const remotes = Array.isArray(status) ? status : (status?.remotes ?? [])
            accounts = remotes.map((r: any) => ({
                name: r.name, provider: r.provider ?? r.type ?? "",
                mounted: r.mounted === true,
                mountPath: r.mount_path ?? r.mountPath ?? "",
                state: r.mount_state ?? r.state ?? "",
            }))
            backendError = null
        } catch (e) {
            // Honest failure: keep the static catalogue visible (Connect
            // disabled) and say plainly that the helper is unreachable,
            // rather than showing an empty page that looks like "no
            // accounts exist".
            backendError = String((e as any)?.message ?? e).trim().split("\n")[0] || "veltrix-cloud not found"
            if (providers.length === 0) providers = FALLBACK_PROVIDERS
        } finally {
            loaded = true
            refreshing = false
            rebuild()
        }
    }

    rebuild()
    onPageShown(() => void refresh())
    void refresh()

    return page
}
