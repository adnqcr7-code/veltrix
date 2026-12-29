// greetd-conversation-probe — the A5 greetd conversations, as pure functions.
//
//   ./scripts/bundle.sh --js scripts/dev/greetd-conversation-probe.ts /tmp/greetd-conversation.js \
//     && gjs -m /tmp/greetd-conversation.js
//
// `ui/greeter/lib/greetd-conversation.ts` decides what each greetd reply
// MEANS; greetd.ts owns the wire and the card owns the asking. The client
// this replaced assumed exactly one secret prompt and cancelled on anything
// else — so a faillock info notice, arriving BEFORE the password prompt,
// made the correct password unsendable. These are the conversations PAM
// actually produces, fed reply by reply: faillock, passwordless, OTP
// (visible), and an expired password. The socket half stays with
// fake-greetd.py + greetd-probe.ts (run by hand; it needs a live socket),
// because the rules that broke live in this state machine, not the framing.
//
// ⚠️ The THROW is what makes this exit non-zero (see memory-probe.ts): a
// probe with no main loop that only prints FAIL exits 0, which is a gate
// that can only pass. The CI control turns the info ack back into a
// terminal error and requires this to notice.

import {
  createConversation,
  isFaillockMessage,
  MAX_AUTH_MESSAGES,
  type ConversationAction,
  type GreetdResponse,
} from "../../ui/greeter/lib/greetd-conversation"
import { parseSessionFailure } from "../../ui/greeter/lib/session-failure"

let failures = 0
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "   ok  " : "   FAIL"} ${name}${ok || !detail ? "" : " — " + detail}`)
  if (!ok) failures++
}

const info = (auth_message: string): GreetdResponse =>
  ({ type: "auth_message", auth_message_type: "info", auth_message })
const secret = (auth_message: string): GreetdResponse =>
  ({ type: "auth_message", auth_message_type: "secret", auth_message })
const visible = (auth_message: string): GreetdResponse =>
  ({ type: "auth_message", auth_message_type: "visible", auth_message })
const success: GreetdResponse = { type: "success" }

/** Feed a whole conversation; return every action it produced. */
function run(typedPassword: string, replies: GreetdResponse[]): ConversationAction[] {
  const conversation = createConversation(typedPassword)
  return replies.map(r => conversation.next(r))
}
const kinds = (actions: ConversationAction[]) => actions.map(a => a.kind).join(",")
const promptFlags = (actions: ConversationAction[]) =>
  actions.filter(a => a.kind === "prompt").map(a => a.kind === "prompt" && a.useTypedPassword)

// faillock: the info notice comes first and must be ACKED (answered with a
// null response), never treated as a refusal — then the typed password is
// still the answer to the secret prompt that follows.
{
  const actions = run("correct-horse", [
    info("Account locked due to 3 failed logins"),
    secret("Password:"),
    success,
  ])
  check("faillock: info is acked, password prompt follows, then success",
    kinds(actions) === "ack,prompt,success", kinds(actions))
  check("faillock: the ack carries PAM's message for the card to show",
    actions[0].kind === "ack" && actions[0].messageKind === "info"
      && actions[0].message.includes("locked"))
  check("faillock: the typed password answers the secret prompt",
    JSON.stringify(promptFlags(actions)) === "[true]")
}

// Passwordless: create_session itself answers success; nothing is asked.
{
  const actions = run("", [success])
  check("passwordless: success straight from create_session",
    kinds(actions) === "success", kinds(actions))
}

// OTP, visible: the typed password answers the first secret prompt; the
// one-time code is a NEW question for the person, never the password again.
{
  const actions = run("correct-horse", [
    secret("Password:"),
    visible("One-time code:"),
    success,
  ])
  check("OTP: password prompt, visible code prompt, success",
    kinds(actions) === "prompt,prompt,success", kinds(actions))
  check("OTP: only the first prompt reuses the typed password",
    JSON.stringify(promptFlags(actions)) === "[true,false]")
  check("OTP: the code prompt is visible, so the card may echo it",
    actions[1].kind === "prompt" && actions[1].promptKind === "visible")
}

// Expired password: secret → info → new secret → retype secret. Neither
// new-password prompt may be answered with the old typed password.
{
  const actions = run("correct-horse", [
    secret("Password:"),
    info("Your password has expired"),
    secret("New password:"),
    secret("Retype new password:"),
    success,
  ])
  check("expired: prompt, ack, two new-password prompts, success",
    kinds(actions) === "prompt,ack,prompt,prompt,success", kinds(actions))
  check("expired: the old password is used once and never as the new one",
    JSON.stringify(promptFlags(actions)) === "[true,false,false]")
}

// The terminal replies keep their meanings: an auth_error is a wrong
// password, a plain error is plumbing, and a message type greetd-ipc(7)
// does not define is refused rather than answered blind.
{
  const auth = run("wrong", [
    secret("Password:"),
    { type: "error", error_type: "auth_error", description: "authentication failed" },
  ])
  check("auth_error is an auth failure",
    auth[1].kind === "error" && auth[1].isAuthFailure === true)
  const plumbing = run("correct-horse", [
    { type: "error", error_type: "error", description: "no such user" },
  ])
  check("a plain error is not an auth failure",
    plumbing[0].kind === "error" && plumbing[0].isAuthFailure === false)
  const unknown = run("correct-horse", [
    { type: "auth_message", auth_message_type: "carrier-pigeon" } as unknown as GreetdResponse,
  ])
  check("an undefined auth message type is refused, not answered",
    unknown[0].kind === "error" && unknown[0].isAuthFailure === false)
}

// A stack looping info messages must not spin the card forever.
{
  const actions = run("correct-horse",
    Array.from({ length: MAX_AUTH_MESSAGES + 1 }, () => info("still talking")))
  const last = actions[actions.length - 1]
  check("info messages past the ceiling abort the conversation",
    last.kind === "error" && last.isAuthFailure === false, kinds(actions))
}


// Faillock wording (greeter-loop audit, 2026-12-28): the card shows
// "locked after failed attempts — wait ~10 minutes" for the faillock
// notice instead of the generic wrong-password error, so a lockout
// stacked on a session bug never masquerades as either. The classifier
// must catch pam_faillock's shapes and nothing else PAM says.
{
  check("faillock wording: pam_faillock's notice is classified",
    isFaillockMessage("Account locked due to 3 failed logins"))
  check("faillock wording: bare locked-account form is classified",
    isFaillockMessage("account is locked"))
  check("faillock wording: expiry is not a lockout",
    !isFaillockMessage("Your password has expired"))
  check("faillock wording: fingerprint hint is not a lockout",
    !isFaillockMessage("Place your finger on the reader"))
  check("faillock wording: the password prompt is not a lockout",
    !isFaillockMessage("Password:"))
}

// The session-failure breadcrumb the launchers leave for the card
// (lib/session-failure.ts): a fresh, well-formed note parses; stale,
// future-dated, and malformed notes show nothing rather than a wrong
// reason on the login screen.
{
  const now = 1_800_000_000
  const note = [
    "version=1", "session=veltrix", "user=adnan", `started=${now - 60}`,
    "duration_s=2", "exit_code=3",
    "reason=session exited after 2s with code 3 — journalctl -t veltrix-session -b",
  ].join("\n")
  const parsed = parseSessionFailure(note, now)
  check("breadcrumb: fresh note parses with its fields",
    parsed !== null && parsed.session === "veltrix" && parsed.durationS === 2
      && parsed.exitCode === 3 && parsed.reason.includes("code 3"))
  check("breadcrumb: reason keeps its '=' characters",
    parseSessionFailure(note.replace("code 3 —", "code=3 —"), now)?.reason.includes("code=3") === true)
  check("breadcrumb: a week-old note is not shown",
    parseSessionFailure(note.replace(String(now - 60), String(now - 8 * 24 * 3600)), now) === null)
  check("breadcrumb: a future-dated note is not shown",
    parseSessionFailure(note.replace(String(now - 60), String(now + 3600)), now) === null)
  check("breadcrumb: garbage shows nothing",
    parseSessionFailure("not a breadcrumb\n", now) === null)
  check("breadcrumb: a note with no reason shows nothing",
    parseSessionFailure(`started=${now}\nduration_s=1\n`, now) === null)
  check("breadcrumb: empty file shows nothing",
    parseSessionFailure("", now) === null)
}

console.log(failures === 0 ? "\nALL INVARIANTS HOLD" : `\n${failures} FAILURE(S)`)
if (failures !== 0) throw new Error(`${failures} greetd conversation check(s) failed`)
