// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Cloud accounts — the pure half (no gi:// imports, node-runnable).
 *
 * Backend contract (built in parallel, `bin/veltrix-cloud`):
 *   veltrix-cloud status  → JSON {remotes:[{name, provider, mounted, mount_path, mount_state}]}
 *   veltrix-cloud mount <name>
 * Mounts live at ~/Cloud/<name>. When the CLI is absent, Finder falls back
 * to scanning ~/Cloud/* directories (see fallbackAccounts) — a populated
 * directory opens, an empty one reads as an unmounted placeholder, never
 * as an empty cloud folder.
 *
 * Provider logos are in-repo vector assets (ui/shell/assets/cloud/*.svg),
 * drawn for nominative identification of the service being connected.
 *
 * Lives under system-guard/ because Finder (Locations) and the guard
 * (cloud deletion warnings) share this vocabulary; core/system-guard-logic
 * re-derives the ~/Cloud/<name> shape itself (core never imports surfaces).
 */

export interface CloudAccount {
    name: string
    /** Raw provider id from the backend, e.g. "google-drive". */
    provider: string
    mounted: boolean
    mountPath: string
    /** Backend state word, e.g. "mounted" / "offline" / an error string. */
    state: string
    /** True when this came from the ~/Cloud/* scan, not the CLI. */
    fallback: boolean
}

const PROVIDER_LABELS: Record<string, string> = {
    "google-drive": "Google Drive",
    "google drive": "Google Drive",
    "googledrive": "Google Drive",
    "drive": "Google Drive",
    "onedrive": "OneDrive",
    "dropbox": "Dropbox",
    "nextcloud": "Nextcloud",
    "owncloud": "ownCloud",
    "box": "Box",
    "pcloud": "pCloud",
    "mega": "MEGA",
    "s3": "S3",
    "webdav": "WebDAV",
    "sftp": "SFTP",
}

/** Human provider name for the chip; unknown providers keep their own name. */
export function providerLabel(provider: string): string {
    const key = (provider ?? "").trim().toLowerCase()
    if (PROVIDER_LABELS[key]) return PROVIDER_LABELS[key]
    if (!key) return "Cloud"
    return key.replace(/[-_]+/g, " ").replace(/\b\w/g, c => c.toUpperCase())
}

/** Sidebar label: the account name as connected. */
export function displayLabel(account: CloudAccount): string {
    return account.name
}

const PROVIDER_LOGOS: Record<string, string> = {
    "google-drive": "google-drive.svg",
    "google drive": "google-drive.svg",
    "one drive": "onedrive.svg",
    "googledrive": "google-drive.svg",
    "drive": "google-drive.svg",
    "onedrive": "onedrive.svg",
    "dropbox": "dropbox.svg",
    "box": "box.svg",
    "pcloud": "pcloud.svg",
    "mega": "mega.svg",
    "webdav": "webdav.svg",
    "nextcloud": "webdav.svg",
    "owncloud": "webdav.svg",
    "s3": "s3.svg",
    "amazon s3": "s3.svg",
    "amazon s3 / s3-compatible": "s3.svg",
}

/** Logo asset file (under assets/cloud/) for a provider id or display
 *  name, or null for an unknown provider (caller falls back to a
 *  monogram chip). */
export function providerLogoFile(provider: string): string | null {
    const key = (provider ?? "").trim().toLowerCase()
    return PROVIDER_LOGOS[key] ?? null
}

function expandHome(p: string, home: string): string {
    if (p === "~") return home
    if (p.startsWith("~/")) return home + p.slice(1)
    return p
}

/**
 * Parse `veltrix-cloud status` output. Tolerant of a wrapping object
 * ({accounts: [...]}) and of missing fields; a malformed entry is dropped,
 * never invented. Returns null when the output is not status JSON at all
 * (caller then falls back to the ~/Cloud/* scan).
 */
export function parseCloudStatus(text: string, home: string): CloudAccount[] | null {
    let data: unknown
    try { data = JSON.parse(text) } catch { return null }
    const list = Array.isArray(data)
        ? data
        : ((data as { remotes?: unknown })?.remotes
            ?? (data as { accounts?: unknown })?.accounts)
    if (!Array.isArray(list)) return null
    const out: CloudAccount[] = []
    for (const raw of list) {
        if (!raw || typeof raw !== "object") continue
        const r = raw as Record<string, unknown>
        const name = typeof r.name === "string" ? r.name.trim() : ""
        if (!name) continue
        const provider = typeof r.provider === "string" ? r.provider : ""
        const mounted = r.mounted === true
        const rawPath = typeof r.mount_path === "string" ? r.mount_path : r.mountPath
        const mountPath = typeof rawPath === "string" && rawPath
            ? expandHome(rawPath, home)
            : `${home}/Cloud/${name}`
        const state = typeof r.mount_state === "string" ? r.mount_state
            : typeof r.state === "string" ? r.state : (mounted ? "mounted" : "offline")
        out.push({ name, provider, mounted, mountPath, state, fallback: false })
    }
    return out
}

/**
 * Accounts from scanning ~/Cloud/* when the CLI is absent. `mounted` is
 * decided by the caller (a real Gio mount, or a populated directory — an
 * empty placeholder is an offline mount, not an empty cloud).
 */
export function fallbackAccounts(
    dirs: { name: string; path: string; mounted: boolean }[],
): CloudAccount[] {
    return dirs
        .filter(d => d.name && !d.name.startsWith("."))
        .map(d => ({
            name: d.name,
            // A folder named exactly for a known provider carries its logo
            // even without the CLI; any other name stays generic — never
            // guess a provider the user did not name.
            provider: PROVIDER_LOGOS[d.name.trim().toLowerCase()] ? d.name.trim().toLowerCase() : "",
            mounted: d.mounted,
            mountPath: d.path,
            state: d.mounted ? "mounted" : "offline",
            fallback: true,
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * The cloud mount a path belongs to, by the ~/Cloud/<name> contract:
 * scope "root" = the mount folder itself (or ~/Cloud, every mount),
 * "inside" = a file/folder within a mount. Null outside ~/Cloud.
 */
export function cloudScopeOf(
    path: string, home: string,
): { account: string | null; mountRoot: string; scope: "root" | "inside" } | null {
    const cloudDir = `${home}/Cloud`
    if (path === cloudDir) return { account: null, mountRoot: cloudDir, scope: "root" }
    if (!path.startsWith(cloudDir + "/")) return null
    const rest = path.slice(cloudDir.length + 1)
    const name = rest.split("/")[0]
    if (!name) return null
    const mountRoot = `${cloudDir}/${name}`
    return { account: name, mountRoot, scope: path === mountRoot ? "root" : "inside" }
}
