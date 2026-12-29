// Minimize, as ONE state the whole shell reads (2026-12-28).
//
// Two compositors, two mechanisms, one meaning — "put away, still running,
// dock brings it back":
//   - Hyalo has a real minimize (#724): the window stays on its workspace,
//     hidden, `minimized`/`minimizedOrder` on the client, genie into its
//     dock thumbnail.
//   - Hyprland has none and drops `xdg_toplevel.set_minimized` without
//     advertising the MINIMIZE capability, so an app's own yellow button
//     can never reach us there. The shell parks the window on its own
//     special workspace `special:veltrix-dock` instead (the dock click and
//     Super+H/Super+M already did this); what was missing was everything
//     AROUND the park — the origin desktop remembered, Mission Control
//     and the window menu knowing about it, and a dock indicator that
//     says "minimized", not just "running".
//
// This module is the pure half: no compositor calls, so the probe can
// drive it headless. HyprlandState/DockItem/Overview act on it.

export const DOCK_HIDDEN_SPECIAL = "veltrix-dock"

export interface MinimizableClient {
    address: string
    workspace: { id: number; name: string }
    minimized?: boolean
    minimizedOrder?: number
    hidden?: boolean
}

/** Parked by the shell on Hyprland (not the user's own scratchpad). */
export const isDockParked = (c: MinimizableClient): boolean =>
    c.workspace.name === `special:${DOCK_HIDDEN_SPECIAL}`

/** Minimized on either compositor: Hyalo's state, or Hyprland's park. */
export const isMinimizedClient = (c: MinimizableClient): boolean =>
    !!c.minimized || isDockParked(c)

// ── Origin memory (Hyprland park) ────────────────────────────────────────
// A parked window must come back to the desktop it left, at the place it
// left — not dumped on whatever desktop is focused when the dock is
// clicked. Hyprland keeps the window's geometry while it is parked, so
// only the workspace has to be remembered here. Keyed by bare address.
const origins = new Map<string, number>()
const bare = (a: string) => a.replace(/^0x/, "").toLowerCase()

/** Remember where a window is about to be parked FROM. A window already
 *  parked keeps its first origin (re-parking must not overwrite it with
 *  the special workspace). */
export function rememberOrigin(c: MinimizableClient): void {
    if (isDockParked(c)) return
    if (c.workspace.id > 0) origins.set(bare(c.address), c.workspace.id)
}

/** The desktop a parked window returns to: its origin, else the focused
 *  one (parked by Super+H in hyprland.lua, which bypasses the shell). */
export function restoreWorkspace(address: string, focusedWorkspaceId: number): number {
    return origins.get(bare(address)) ?? focusedWorkspaceId
}

/** Forget a window's origin once it is back (or gone). */
export function forgetOrigin(address: string): void {
    origins.delete(bare(address))
}

export function originOf(address: string): number | undefined {
    return origins.get(bare(address))
}

// ── Dock indicator ───────────────────────────────────────────────────────
/** What the dock dot says about an app: not running, running with a shown
 *  window, or running with every window minimized (hollow dot). */
export type DockIndicator = "none" | "running" | "minimized"
export function dockIndicator(clients: MinimizableClient[]): DockIndicator {
    if (!clients.length) return "none"
    return clients.every(isMinimizedClient) ? "minimized" : "running"
}

// ── Mission Control ──────────────────────────────────────────────────────
/** The windows a desktop's Mission Control tile grid shows: its shown
 *  windows AND its minimized ones (macOS shows minimized windows there,
 *  dimmed; clicking one restores it). A Hyprland-parked window belongs
 *  to the desktop it was parked from; one parked by keybind with no
 *  remembered origin shows on the focused desktop rather than nowhere. */
export function missionControlClients<T extends MinimizableClient>(
    clients: T[], spaceId: number, focusedWorkspaceId: number,
): T[] {
    return clients.filter(c => {
        if (c.hidden && !isMinimizedClient(c)) return false
        if (isDockParked(c))
            return restoreWorkspace(c.address, focusedWorkspaceId) === spaceId
        return c.workspace.id === spaceId
    })
}

// ── Alt-Tab order ────────────────────────────────────────────────────────
/** The cycle Alt-Tab walks: shown windows first (most recent first is the
 *  caller's order), then minimized ones — included, never skipped, so a
 *  minimized window is reachable by keyboard and focusing it restores it. */
export function cycleOrder<T extends MinimizableClient>(clients: T[]): T[] {
    const shown = clients.filter(c => !isMinimizedClient(c))
    const minimized = clients.filter(isMinimizedClient)
        .sort((a, b) => (b.minimizedOrder ?? 0) - (a.minimizedOrder ?? 0))
    return [...shown, ...minimized]
}
