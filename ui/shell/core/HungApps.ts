// Hung-app watchdog — macOS' "not responding", for the apps that can answer.
//
// How: every few seconds, ping each window-owning app's D-Bus name with
// org.freedesktop.DBus.Peer.Ping (GApplication apps own their app-id on the
// session bus and answer Ping from their main loop — so a reply proves the
// event loop is alive, and silence proves it is not). Two consecutive
// timeouts = hung: the Force Quit dialog badges it "Not responding" and a
// notification says so once per episode.
//
// What it cannot see, stated plainly: an app with no bus name (most Qt/X11/
// Electron apps, anything not GApplication-shaped) is UNKNOWN, never flagged
// — a NameHasNoOwner answer marks the class unsupported for the session and
// it is not pinged again. Those apps still appear in Force Quit and can be
// killed there; they just get no badge. The compositor-level xdg ping would
// cover everyone and does not exist yet on either compositor.

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import compositor from "./CompositorState"
import appService from "./AppService"
import { SHELL_ROOT } from "./Paths"

export type PingResult = "ok" | "timeout" | "unsupported"

/** Pure episode tracker (probed headless): hung after 2 straight timeouts,
 *  clear on the first reply, unsupported is terminal for the key. */
export class HungTracker {
    private fails = new Map<string, number>()
    private unsupported = new Set<string>()
    private hung = new Set<string>()

    /** Returns true when this record STARTS a hung episode (notify once). */
    record(key: string, result: PingResult): boolean {
        if (result === "unsupported") {
            this.unsupported.add(key)
            this.fails.delete(key)
            this.hung.delete(key)
            return false
        }
        if (result === "ok") {
            this.fails.delete(key)
            this.hung.delete(key)
            return false
        }
        const n = (this.fails.get(key) ?? 0) + 1
        this.fails.set(key, n)
        if (n >= 2 && !this.hung.has(key)) {
            this.hung.add(key)
            return true
        }
        return false
    }
    isHung(key: string): boolean { return this.hung.has(key) }
    isUnsupported(key: string): boolean { return this.unsupported.has(key) }
    /** Forget keys whose windows are gone, so a relaunched app starts clean. */
    retain(keys: Set<string>): void {
        for (const k of [...this.fails.keys()]) if (!keys.has(k)) this.fails.delete(k)
        for (const k of [...this.hung]) if (!keys.has(k)) this.hung.delete(k)
    }
}

const tracker = new HungTracker()
const listeners = new Set<() => void>()

/** Is this window's app currently hung (by class — the bus name we pinged)? */
export function isWindowHung(win: { class?: string }): boolean {
    return !!win.class && tracker.isHung(win.class)
}
export function onHungChanged(cb: () => void): () => void {
    listeners.add(cb)
    return () => listeners.delete(cb)
}

function notifyHung(name: string): void {
    try {
        const conn = Gio.bus_get_sync(Gio.BusType.SESSION, null)
        const args = new GLib.Variant("(susssasa{sv}i)", [
            "Veltrix", 0, `${SHELL_ROOT}/assets/veltrix/assets/veltrix-symbolic.svg`,
            `${name} is not responding`,
            "Force Quit it from the logo menu if it does not recover. Unsaved work will be lost.",
            [],
            { urgency: new GLib.Variant("y", 2) },
            30_000,
        ])
        conn.call("org.freedesktop.Notifications", "/org/freedesktop/Notifications",
            "org.freedesktop.Notifications", "Notify", args, null,
            Gio.DBusCallFlags.NO_AUTO_START, 5000, null, () => {})
    } catch (e) {
        console.warn("[HungApps] notification failed:", e)
    }
}

const PING_EVERY_MS = 4000
const PING_TIMEOUT_MS = 2500
let started = false

export function startHungWatchdog(): void {
    if (started) return
    started = true
    const tick = () => {
        try {
            // One ping per app class with a window, bus-name-shaped only.
            const byClass = new Map<string, { class: string }>()
            for (const c of compositor.clients) {
                if (c.class && c.class.includes(".") && !tracker.isUnsupported(c.class))
                    byClass.set(c.class, c)
            }
            tracker.retain(new Set(byClass.keys()))
            const conn = Gio.bus_get_sync(Gio.BusType.SESSION, null)
            for (const [cls, win] of byClass) {
                conn.call(cls, "/", "org.freedesktop.DBus.Peer", "Ping", null, null,
                    Gio.DBusCallFlags.NO_AUTO_START, PING_TIMEOUT_MS, null,
                    (_c: any, res: any) => {
                        let result: PingResult = "ok"
                        try { conn.call_finish(res) } catch (e: any) {
                            const msg = String(e?.message ?? e)
                            result = /NoReply|timed out|Timeout/i.test(msg) ? "timeout" : "unsupported"
                        }
                        const wasHung = tracker.isHung(cls)
                        const episode = tracker.record(cls, result)
                        if (episode) notifyHung(appService.appNameForWindow(win))
                        if (wasHung !== tracker.isHung(cls))
                            for (const cb of listeners) { try { cb() } catch { /* listener's problem */ } }
                    })
            }
        } catch (e) {
            console.warn("[HungApps] tick failed:", e)
        }
        return GLib.SOURCE_CONTINUE
    }
    GLib.timeout_add(GLib.PRIORITY_LOW, PING_EVERY_MS, tick)
}
