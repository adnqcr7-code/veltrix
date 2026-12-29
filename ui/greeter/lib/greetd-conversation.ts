// The greetd conversation as a pure state machine — no socket, no GTK.
//
// greetd-ipc(7): create_session answers with success (a passwordless account,
// or a stack that needed nothing), an error, or ONE auth_message. Every
// auth_message must be answered with post_auth_message_response before the
// next one arrives, and the conversation ends only at success or error.
// PAM decides how many messages there are and in what order:
//
//   faillock    info "account locked…"  → secret "Password:" → …
//   expired     secret "Password:" → info "…expired…" → secret "New
//               password:" → secret "Retype new password:"
//   OTP         secret "Password:" → visible/secret "One-time code:"
//   fingerprint info "Place your finger…" → success
//
// The client this replaced assumed exactly one secret prompt and cancelled
// the session on anything else — which is how a faillock notice, arriving
// BEFORE the password prompt, made the correct password unsendable and
// locked the person out for real (bug report 2026-12-19, A5).
//
// Pure on purpose, like the installer's manualProblems: a conversation rule
// that needs a socket and a display to evaluate is a rule nobody checks.
// greetd.ts owns the wire and the card owns the asking; this owns WHAT the
// next message means.

/** greetd-ipc(7). Only the members the card acts on are typed. */
export type GreetdResponse =
  | { type: "success" }
  | { type: "error"; error_type: "auth_error" | "error"; description?: string }
  | {
      type: "auth_message"
      auth_message_type: "visible" | "secret" | "info" | "error"
      auth_message?: string
    }

export type ConversationAction =
  /** info/error: show it, answer with a null response, keep going. */
  | { kind: "ack"; messageKind: "info" | "error"; message: string }
  /**
   * visible/secret: an answer is owed. `useTypedPassword` is true for the
   * FIRST secret prompt when the card already holds a typed password — that
   * prompt is the password in every stack this greeter meets, and asking
   * again would make the common login two questions. Every later prompt
   * (a new password, its retype, an OTP) goes to the person.
   */
  | { kind: "prompt"; promptKind: "visible" | "secret"; message: string; useTypedPassword: boolean }
  /** Authenticated. The caller may start_session — including straight from
   *  create_session, which is the passwordless case. */
  | { kind: "success" }
  /** Terminal failure. The caller cancels the session, then surfaces it. */
  | { kind: "error"; isAuthFailure: boolean; message: string }

/**
 * Is this PAM message the faillock notice? pam_faillock says some form of
 * "Account locked due to N failed logins" (wording varies by version and
 * locale — greetd's PAM runs in the system locale, so this matches the
 * English shapes and the module's own name; a localized notice falls back
 * to being shown verbatim, which is the pre-existing behaviour). The card
 * uses this to say "locked after failed attempts — wait ~10 minutes"
 * instead of letting the generic wrong-password error imply the password
 * itself was wrong: a faillock stacked on top of a session bug otherwise
 * masquerades as both (greeter-loop audit, 2026-12-28). Deliberately NOT
 * matched: "password expired", fingerprint hints, OTP prompts.
 */
export function isFaillockMessage(message: string): boolean {
  return /faillock|account (is )?locked|locked due to|too many (failed|unsuccessful)|failed logins/i
    .test(message)
}

/**
 * A ceiling, not a policy: no real PAM stack asks thirty-two questions, and
 * a module looping info messages would otherwise spin this client forever
 * with the card showing "Authenticating…". Past it the conversation is
 * cancelled and said to be broken, which is the honest answer.
 */
export const MAX_AUTH_MESSAGES = 32

export interface GreetdConversation {
  /** Feed one greetd reply; get what to do about it. */
  next(response: GreetdResponse): ConversationAction
}

export function createConversation(typedPassword: string): GreetdConversation {
  let messages = 0
  let typedUsed = false
  return {
    next(response) {
      if (response.type === "success") return { kind: "success" }
      if (response.type === "error") {
        return {
          kind: "error",
          isAuthFailure: response.error_type === "auth_error",
          message: response.description || "greetd error",
        }
      }
      messages++
      if (messages > MAX_AUTH_MESSAGES) {
        return {
          kind: "error",
          isAuthFailure: false,
          message: `greetd sent more than ${MAX_AUTH_MESSAGES} auth messages — conversation aborted`,
        }
      }
      const message = response.auth_message ?? ""
      switch (response.auth_message_type) {
        case "info":
        case "error":
          // ⚠️ NEVER a cancellation. An info/error message is PAM talking,
          // not PAM refusing: faillock's notice precedes the password
          // prompt it is warning about. Acknowledge with null and read on.
          return { kind: "ack", messageKind: response.auth_message_type, message }
        case "visible":
          return { kind: "prompt", promptKind: "visible", message, useTypedPassword: false }
        case "secret": {
          const useTypedPassword = !typedUsed && typedPassword !== ""
          if (useTypedPassword) typedUsed = true
          return { kind: "prompt", promptKind: "secret", message, useTypedPassword }
        }
        default:
          // A message type greetd-ipc(7) does not define. Answering blind
          // could hand a secret to a prompt that echoes it, so refuse.
          return {
            kind: "error",
            isAuthFailure: false,
            message: `unsupported greetd auth message type: ${String(response.auth_message_type)}`,
          }
      }
    },
  }
}
