#!/usr/bin/env node
/*
 * focus-timer-check — fixtures for core/FocusTimer.ts with a fake clock.
 *
 * The promise under test is the DND restore: however a session ends —
 * finish, cancel, pause-then-cancel, shell restart past the end — the
 * prior DND value is the one handed back, and "finished" fires once.
 */
import { loadPure, checker } from "./pure-module.mjs"

const { FocusTimer, formatCountdown, FOCUS_PRESETS_MIN } = await loadPure("ui/shell/core/FocusTimer.ts")
const c = checker("focus-timer-check")
const MIN = 60_000
const T0 = 1_700_000_000_000

// Start → tick → finish exactly once, prior DND preserved for restore.
{
    const t = new FocusTimer()
    c.check(t.start(25 * MIN, T0, false), "start accepted")
    c.eq(t.phase, "running", "running after start")
    c.eq(t.remainingMs(T0 + 5 * MIN), 20 * MIN, "remaining counts down")
    c.eq(t.tick(T0 + 24 * MIN), null, "not finished early")
    c.eq(t.tick(T0 + 25 * MIN), "finished", "finishes at the end")
    c.eq(t.tick(T0 + 26 * MIN), null, "finished fires exactly once")
    c.eq(t.phase, "idle", "idle after finish")
    c.eq(t.priorDnd, false, "prior DND (off) readable after finish")
    c.eq(t.durationMs, 25 * MIN, "duration readable after finish")
}

// Prior DND on: restore target stays on.
{
    const t = new FocusTimer()
    t.start(50 * MIN, T0, true)
    c.eq(t.cancel(), true, "cancel hands back prior DND on")
    c.eq(t.cancel(), null, "second cancel is a no-op")
}

// Pause freezes; resume re-anchors; pause past the end refuses.
{
    const t = new FocusTimer()
    t.start(25 * MIN, T0, false)
    c.check(t.pause(T0 + 10 * MIN), "pause accepted")
    c.eq(t.remainingMs(T0 + 99 * MIN), 15 * MIN, "paused remainder is frozen")
    c.eq(t.tick(T0 + 99 * MIN), null, "paused never finishes")
    c.check(t.resume(T0 + 100 * MIN), "resume accepted")
    c.eq(t.tick(T0 + 115 * MIN), "finished", "resumed session finishes on the new anchor")

    const u = new FocusTimer()
    u.start(MIN, T0, false)
    c.eq(u.pause(T0 + 2 * MIN), false, "pause after the end refuses (tick owns it)")
}

// Replacing a session keeps the ORIGINAL prior DND.
{
    const t = new FocusTimer()
    t.start(25 * MIN, T0, false)
    t.start(50 * MIN, T0 + MIN, true)   // DND is on now — because of us
    c.eq(t.priorDnd, false, "restart keeps the pre-session DND")
    c.eq(t.remainingMs(T0 + MIN), 50 * MIN, "restart uses the new duration")
}

// Restore across a shell restart: mid-session, and past the end.
{
    const t = new FocusTimer()
    t.start(25 * MIN, T0, false)
    const snap = t.snapshot()
    const back = new FocusTimer()
    c.eq(back.restore(snap, T0 + 10 * MIN), null, "restore mid-session is quiet")
    c.eq(back.remainingMs(T0 + 10 * MIN), 15 * MIN, "restored countdown continues")

    const late = new FocusTimer()
    c.eq(late.restore(snap, T0 + 30 * MIN), "finished", "restore past the end reports finished")
    c.eq(late.priorDnd, false, "late restore still hands back prior DND")

    const paused = new FocusTimer()
    paused.restore({ phase: "paused", durationMs: 25 * MIN, endsAt: 0, remainingMs: 5 * MIN, priorDnd: true }, T0)
    c.eq(paused.remainingMs(T0), 5 * MIN, "paused snapshot restores frozen")
}

// Refusals + formatting.
{
    const t = new FocusTimer()
    c.eq(t.start(0, T0, false), false, "zero duration refused")
    c.eq(t.start(-5, T0, false), false, "negative duration refused")
    c.eq(formatCountdown(25 * MIN), "25:00", "fresh session reads its full length")
    c.eq(formatCountdown(24 * MIN + 59_500), "25:00", "ceil: 24:59.5 still reads 25:00")
    c.eq(formatCountdown(59_000), "0:59", "under a minute")
    c.eq(formatCountdown(90 * MIN), "1:30:00", "over an hour")
    c.eq(formatCountdown(0), "0:00", "zero")
    c.eq([...FOCUS_PRESETS_MIN], [25, 50, 90], "presets are 25/50/90")
}


{
    const timer = new FocusTimer()
    c.eq(timer.extend(T0), false, "cannot extend idle")
    timer.start(170 * MIN, T0, false)
    c.check(timer.extend(T0), "extend running")
    timer.pause(T0 + MIN)
    c.check(timer.extend(T0 + MIN), "extend paused")
    c.eq(timer.remainingMs(T0 + 5 * MIN), 179 * MIN, "paused extension survives")
    c.eq(timer.extend(T0 + MIN), false, "three hour cap")
    c.eq(timer.cancel(), false, "original DND preserved")
}

c.done()
