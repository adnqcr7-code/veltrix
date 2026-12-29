// FocusService — the live half of the focus timer.
//
// `core/FocusTimer.ts` is the pure state machine; this module is its
// effects: the 1-second GLib tick, the Do Not Disturb bit, persistence
// across a shell reload, and the finish notification. It is shell-only
// (the focus widget and the island import it; Settings never does — a
// second process ticking the same session would double-restore DND).
//
// The DND contract, end to end:
//   start   remember DND as it was, turn DND on
//   pause   DND stays on (the session is still yours, just frozen)
//   finish  restore the remembered value FIRST, then notify at CRITICAL
//           urgency — so the finish banner is never silenced by the
//           session's own DND, nor by a DND that was already on before it
//   cancel  restore the remembered value, no notification
//   reload  the persisted snapshot resumes the countdown; if the end
//           passed while the shell was down, finish (restore + notify)
//           happens at startup instead of being silently dropped
//
// If the user flips DND by hand mid-session, that wins until the session
// ends, when the remembered value is restored — the timer owns the bit
// for its lifetime, which is what "DND until expiry" means.

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import { defineSettings } from "./configFile"
import { FocusTimer, formatCountdown, type FocusPhase } from "./FocusTimer"
import { dontDisturb, setDontDisturb } from "./NotifService"
import { SHELL_ROOT } from "./Paths"
import { t } from "./i18n"

interface FocusSettings {
    focusPhase: string        // "idle" | "running" | "paused"
    focusEndsAt: number       // ms epoch, running only
    focusRemainingMs: number  // paused only
    focusDurationMin: number
    focusPriorDnd: boolean
}

const config = defineSettings<FocusSettings>("notifications", {
    focusPhase: "idle",
    focusEndsAt: 0,
    focusRemainingMs: 0,
    focusDurationMin: 0,
    focusPriorDnd: false,
}, {
    focusPhase: v => v === "idle" || v === "running" || v === "paused",
})

const timer = new FocusTimer()
const listeners = new Set<() => void>()
let tickSource: number | null = null

function emit() {
    for (const cb of [...listeners]) {
        try { cb() } catch (e) { console.error("[Focus] listener error:", e) }
    }
}

function persist() {
    const s = timer.snapshot()
    config.update({
        focusPhase: s.phase,
        focusEndsAt: s.endsAt,
        focusRemainingMs: s.remainingMs,
        focusDurationMin: Math.round(s.durationMs / 60_000),
        focusPriorDnd: s.priorDnd,
    })
}

function ensureTick() {
    if (tickSource !== null || timer.phase !== "running") return
    tickSource = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
        if (timer.phase !== "running") { tickSource = null; return GLib.SOURCE_REMOVE }
        if (timer.tick(Date.now()) === "finished") {
            tickSource = null
            finish()
            return GLib.SOURCE_REMOVE
        }
        emit()   // countdown labels (widget detail, island) re-read
        return GLib.SOURCE_CONTINUE
    })
}

function stopTick() {
    if (tickSource !== null) { GLib.source_remove(tickSource); tickSource = null }
}

/** The finish notification. CRITICAL urgency (byte 2) is what cuts through
 *  DND in the banner layer; sent over the shell's own bus connection, the
 *  ContentSafety/UpdateCheck pattern, never notify-send. */
function notifyFinished(durationMin: number) {
    try {
        const conn = Gio.bus_get_sync(Gio.BusType.SESSION, null)
        const args = new GLib.Variant("(susssasa{sv}i)", [
            "Veltrix", 0, `${SHELL_ROOT}/assets/veltrix/assets/veltrix-symbolic.svg`,
            t("focus.timer.done.title"),
            t("focus.timer.done.body").replace("%s", String(durationMin)),
            [],
            { urgency: new GLib.Variant("y", 2) },
            30_000,
        ])
        conn.call("org.freedesktop.Notifications", "/org/freedesktop/Notifications",
            "org.freedesktop.Notifications", "Notify", args, null,
            Gio.DBusCallFlags.NO_AUTO_START, 5000, null, () => {})
    } catch (e) {
        console.error("[Focus] finish notification failed:", e)
    }
}

function finish() {
    const durationMin = Math.round(timer.durationMs / 60_000)
    setDontDisturb(timer.priorDnd)
    persist()
    emit()
    notifyFinished(durationMin)
}

// Resume whatever a previous shell process left behind. Runs at import:
// the widget and the island both import this module at shell start, so a
// session survives Super+Shift+R and a crash alike.
{
    const phase = config.get("focusPhase") as FocusPhase
    if (phase !== "idle") {
        const result = timer.restore({
            phase,
            durationMs: config.get("focusDurationMin") * 60_000,
            endsAt: config.get("focusEndsAt"),
            remainingMs: config.get("focusRemainingMs"),
            priorDnd: config.get("focusPriorDnd"),
        }, Date.now())
        if (result === "finished") {
            // Defer one turn: the notification client may not be listening
            // yet in the first moments of boot.
            const completed = Math.round(timer.durationMs / 60_000)
            setDontDisturb(timer.priorDnd)
            persist()
            GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => { notifyFinished(completed); return GLib.SOURCE_REMOVE })
        } else {
            setDontDisturb(true)
            ensureTick()
        }
    }
}

export const focusService = {
    get phase(): FocusPhase { return timer.phase },
    get active(): boolean { return timer.active },
    get durationMin(): number { return Math.round(timer.durationMs / 60_000) },
    remainingMs(): number { return timer.remainingMs(Date.now()) },
    countdown(): string { return formatCountdown(timer.remainingMs(Date.now())) },

    start(durationMin: number): void {
        if (!timer.start(durationMin * 60_000, Date.now(), dontDisturb())) return
        setDontDisturb(true)
        persist()
        ensureTick()
        emit()
    },
    extend(): void {
        if (!timer.extend(Date.now())) return
        persist()
        emit()
    },
    pause(): void {
        if (!timer.pause(Date.now())) return
        stopTick()
        persist()
        emit()
    },
    resume(): void {
        if (!timer.resume(Date.now())) return
        setDontDisturb(true)
        persist()
        ensureTick()
        emit()
    },
    cancel(): void {
        const prior = timer.cancel()
        if (prior === null) return
        stopTick()
        setDontDisturb(prior)
        persist()
        emit()
    },
    /** Fires on every transition and every second while running. */
    subscribe(cb: () => void): () => void {
        listeners.add(cb)
        return () => { listeners.delete(cb) }
    },
}

export default focusService
