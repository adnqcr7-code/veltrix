// The session-failure breadcrumb, as a pure parser — no GLib, no GTK.
//
// When a session dies within seconds of a correct password, greetd puts a
// fresh greeter up and the bounce used to be silent (2026-12-28). The
// session launchers (bin/veltrix, bin/veltrix-hyalo-session) now leave a
// world-readable note at /var/tmp/veltrix/last-session-failure — the
// appearance-mirror precedent, because the greeter user cannot read the
// person's home — and the login card shows it above the session selector.
// The next session that survives its first seconds deletes the note, so
// what is on screen is always the LAST failure, never history.
//
// Format (key=value lines, written by the launchers):
//   version=1
//   session=veltrix | veltrix-hyalo
//   user=<name>
//   started=<epoch seconds>
//   duration_s=<seconds the session lived>
//   exit_code=<code>
//   reason=<one line>
//
// Pure on purpose, like greetd-conversation.ts: the parsing rules (stale
// notes, malformed lines, a reason containing '=') are exactly the kind
// that break silently on a login screen nobody can debug interactively.

export interface SessionFailure {
  session: string
  user: string
  startedEpoch: number
  durationS: number
  exitCode: number
  reason: string
}

/** A failure older than this is not news on the login screen; the
 *  launchers clear the note on the next good start, so a note this old
 *  means nobody has logged in since — showing it still beats silence,
 *  but a week-old reason presented as current sends the person hunting
 *  a bug that may already be fixed. */
export const SESSION_FAILURE_MAX_AGE_S = 7 * 24 * 60 * 60

/**
 * Parse a breadcrumb. Returns null for anything that is not a current,
 * well-formed failure note: empty/garbage text, a missing reason, or a
 * note older than SESSION_FAILURE_MAX_AGE_S (or dated in the future by
 * more than a clock-skew minute — a wrong clock must not pin a stale
 * failure to the login screen forever).
 */
export function parseSessionFailure(text: string, nowEpoch: number): SessionFailure | null {
  const fields = new Map<string, string>()
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    // First value wins: the launchers write each key once, and a reason
    // is the last line, so a duplicated key is corruption, not an update.
    const key = line.slice(0, eq).trim()
    if (!fields.has(key)) fields.set(key, line.slice(eq + 1).trim())
  }
  const reason = fields.get("reason") ?? ""
  if (!reason) return null
  const startedEpoch = Number(fields.get("started"))
  if (!Number.isFinite(startedEpoch) || startedEpoch <= 0) return null
  const age = nowEpoch - startedEpoch
  if (age > SESSION_FAILURE_MAX_AGE_S || age < -60) return null
  const durationS = Number(fields.get("duration_s"))
  const exitCode = Number(fields.get("exit_code"))
  return {
    session: fields.get("session") || "veltrix",
    user: fields.get("user") || "",
    startedEpoch,
    durationS: Number.isFinite(durationS) && durationS >= 0 ? durationS : 0,
    exitCode: Number.isFinite(exitCode) ? exitCode : 1,
    reason,
  }
}
