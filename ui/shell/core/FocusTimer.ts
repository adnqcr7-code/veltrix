// FocusTimer — the focus-session state machine, pure.
//
// A focus session is a countdown plus one promise: Do Not Disturb is on
// while it runs, and whatever DND was BEFORE the session is what it goes
// back to when the session ends — finished, cancelled, or the shell
// restarted mid-session. That promise is the whole reason this is a state
// machine with an injectable clock instead of a setTimeout in a widget:
// `scripts/ci/focus-timer-check.mjs` drives it with a fake clock and
// proves the restore in every exit path.
//
// This file imports nothing. The live wiring — GLib timers, the DND bit,
// the finish notification, persistence — is `core/FocusService.ts`, which
// owns one of these and translates its transitions into effects. The
// machine itself only answers: what state, how long left, and "did it
// just finish?" exactly once.

export type FocusPhase = "idle" | "running" | "paused"

export interface FocusSnapshot {
    phase: FocusPhase
    /** Total session length, for the finish message ("25-minute session"). */
    durationMs: number
    /** Wall-clock end while running (ms epoch); 0 otherwise. Persisted, so
     *  a shell reload mid-session resumes the same countdown. */
    endsAt: number
    /** Frozen remainder while paused; 0 otherwise. */
    remainingMs: number
    /** DND as it was before the session started — the value to restore. */
    priorDnd: boolean
}

const IDLE: FocusSnapshot = { phase: "idle", durationMs: 0, endsAt: 0, remainingMs: 0, priorDnd: false }

export class FocusTimer {
    private state: FocusSnapshot = { ...IDLE }

    get phase(): FocusPhase { return this.state.phase }
    get durationMs(): number { return this.state.durationMs }
    get priorDnd(): boolean { return this.state.priorDnd }
    get active(): boolean { return this.state.phase !== "idle" }

    snapshot(): FocusSnapshot { return { ...this.state } }

    /** Rebuild from a persisted snapshot (shell restart). A running session
     *  whose end already passed while the shell was down comes back idle
     *  and reports "finished" via the return value, so the caller can
     *  restore DND and still tell the user — a session that ends silently
     *  because the shell reloaded is a broken promise. */
    restore(snap: FocusSnapshot, now: number): "finished" | null {
        if (snap.phase === "running" && snap.endsAt <= now) {
            this.state = { ...IDLE, priorDnd: snap.priorDnd, durationMs: snap.durationMs }
            return "finished"
        }
        this.state = snap.phase === "idle" ? { ...IDLE } : { ...snap }
        return null
    }

    /** Start a session. Refuses a non-positive duration; starting while a
     *  session is active replaces it but KEEPS the original priorDnd —
     *  the restore target is still "before any of this". */
    start(durationMs: number, now: number, priorDnd: boolean): boolean {
        if (!(durationMs > 0)) return false
        this.state = {
            phase: "running",
            durationMs,
            endsAt: now + durationMs,
            remainingMs: 0,
            priorDnd: this.active ? this.state.priorDnd : priorDnd,
        }
        return true
    }

    extend(now: number): boolean {
        if (!this.active || this.remainingMs(now) <= 0 || this.durationMs > 175 * 60_000) return false
        const extra = 5 * 60_000
        this.state.durationMs += extra
        if (this.phase === "paused") this.state.remainingMs += extra
        else this.state.endsAt += extra
        return true
    }

    pause(now: number): boolean {
        if (this.state.phase !== "running") return false
        const left = this.state.endsAt - now
        if (left <= 0) return false   // already over; tick() owns the finish
        this.state = { ...this.state, phase: "paused", endsAt: 0, remainingMs: left }
        return true
    }

    resume(now: number): boolean {
        if (this.state.phase !== "paused") return false
        this.state = { ...this.state, phase: "running", endsAt: now + this.state.remainingMs, remainingMs: 0 }
        return true
    }

    /** End without finishing. Returns the priorDnd to restore, or null when
     *  there was nothing to cancel. */
    cancel(): boolean | null {
        if (!this.active) return null
        const prior = this.state.priorDnd
        this.state = { ...IDLE }
        return prior
    }

    /** Advance time. Returns "finished" exactly once, on the tick that
     *  crosses the end; the machine is idle afterwards and priorDnd /
     *  durationMs stay readable for the caller's restore + message. */
    tick(now: number): "finished" | null {
        if (this.state.phase !== "running" || now < this.state.endsAt) return null
        this.state = { ...IDLE, priorDnd: this.state.priorDnd, durationMs: this.state.durationMs }
        return "finished"
    }

    remainingMs(now: number): number {
        if (this.state.phase === "running") return Math.max(0, this.state.endsAt - now)
        if (this.state.phase === "paused") return this.state.remainingMs
        return 0
    }
}

/** "24:59", "1:04:09" — ceil to the second, so a fresh 25:00 session reads
 *  25:00 and only reaches 0:00 when it is actually over. */
export function formatCountdown(ms: number): string {
    const total = Math.max(0, Math.ceil(ms / 1000))
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = total % 60
    const mm = h > 0 ? String(m).padStart(2, "0") : String(m)
    return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`
}

export const FOCUS_PRESETS_MIN = [25, 50, 90] as const
