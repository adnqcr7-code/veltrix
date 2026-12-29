import Gtk from "gi://Gtk?version=4.0"
import GLib from "gi://GLib"
import Gdk from "gi://Gdk?version=4.0"
import app from "../../lib/veltrix-kit/platform/host"
import { getSessions } from "../lib/sessions"
import { getUsers, type User } from "../../lib/users"
import { greeterPrefs, savePrefs } from "../lib/greeter-prefs"
import { makeAvatar } from "../../lib/avatar"
import { greetdLogin, AuthError } from "../lib/greetd"
import { isFaillockMessage } from "../lib/greetd-conversation"
import { parseSessionFailure } from "../lib/session-failure"
import { withGlassCapsule } from "../../lib/veltrix-kit/platform/glass-capsule"
import { buildAuthCard } from "../../lib/auth-card"
import { VeltrixDropDown } from "../../lib/veltrix-kit/scrolled"
import { t, onLocaleChange } from "../lib/i18n"
import { makePasswordPill } from "./PasswordPill"
import { splitAuthCard } from "../../lib/lock-layout-apply"

export default function LoginCard() {
  const sessions = getSessions()
  const users = getUsers()
  const fallback: User = { username: "user", displayName: "User", avatarPath: null, homeDir: "" }
  // Preselect the last user who logged in from this greeter. Match against the
  // `users` array (not a fresh getUsers() call): the switcher chips compare by
  // object identity.
  let activeUser: User = users.find(u => u.username === greeterPrefs.lastUser) ?? users[0] ?? fallback

  let sessionIdx = Math.max(0, sessions.findIndex(s => s.id === "veltrix"))
  let isAuthenticating = false

  // Avatar, name, password field, primary button and the failure message are the
  // lockscreen's too (ui/lib/auth-card.ts). What is greeter-only is below: the
  // session selector, the multi-user switcher, and greetd.
  const card = buildAuthCard({
    user: activeUser,
    t,
    primary: { label: t("login"), spinner: true },
    margins: { username: 12, entry: 20, button: 10 },
    onSubmit: () => { submit() },
  })

  // Concept identity stack: avatar, name, muted "Welcome back", then the
  // pill. Inserted between the shared card's username and its entry —
  // presentation only, re-strung on locale change below.
  const welcomeLabel = new Gtk.Label({
    label: t("welcomeBack"),
    halign: Gtk.Align.CENTER,
    margin_top: 5,
    css_classes: ["greeter-welcome"],
  })
  const usernameLabel = card.widget.get_first_child()?.get_next_sibling()
  if (usernameLabel) card.widget.insert_child_after(welcomeLabel, usernameLabel)

  // Concept composition: wide pill + arrow disc (visual reparent only —
  // see PasswordPill.ts; submit/auth paths are untouched).
  makePasswordPill(card)

  // ── The rest of the conversation ────────────────────────────────────────
  // PAM may say more than "Password:" — faillock's notice before the
  // prompt, "password expired" and a new-password pair after it, an OTP.
  // Those words and questions land here, under the error capsule and above
  // the session selector: a wrapped label for what PAM said or asks, a
  // plain (echoing) entry for a VISIBLE prompt — the password field is a
  // Gtk.PasswordEntry and cannot echo, and a one-time code the person
  // cannot read back is a typo they cannot catch — and a way out. A later
  // SECRET prompt reuses the password field itself. Hidden until PAM
  // actually speaks, so the ordinary login is unchanged.
  // Every widget here carries an existing greeter class (commandment 11):
  // the label is .greeter-error's neutral-on-glass, the entry and button
  // are the card's own field and primary, on the same painted capsules.
  const pamLabel = new Gtk.Label({
    label: "",
    wrap: true,
    halign: Gtk.Align.CENTER,
    width_request: 400,
    css_classes: ["greeter-error"],
  })
  const pamLabelCapsule = withGlassCapsule(pamLabel)
  pamLabelCapsule.halign = Gtk.Align.CENTER
  const visibleEntry = new Gtk.Entry({
    halign: Gtk.Align.CENTER,
    width_request: 400,
    css_classes: ["greeter-password"],
  })
  const visibleEntryCapsule = withGlassCapsule(visibleEntry, "subtle", true)
  visibleEntryCapsule.halign = Gtk.Align.CENTER
  visibleEntryCapsule.visible = false
  const cancelButton = new Gtk.Button({
    label: t("cancel"),
    halign: Gtk.Align.CENTER,
    css_classes: ["greeter-login-btn"],
  })
  const cancelCapsule = withGlassCapsule(cancelButton, "subtle", false)
  cancelCapsule.halign = Gtk.Align.CENTER
  cancelCapsule.visible = false
  const promptBox = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 10,
    halign: Gtk.Align.CENTER,
    margin_top: 14,
    visible: false,
  })
  promptBox.append(pamLabelCapsule)
  promptBox.append(visibleEntryCapsule)
  promptBox.append(cancelCapsule)
  card.append(promptBox)

  // ── Last session failure ─────────────────────────────────────────────────
  // A session that died seconds after a correct password leaves a
  // world-readable note at /var/tmp/veltrix/last-session-failure (the
  // launchers write it; the next good start deletes it — see
  // lib/session-failure.ts). Show it above the selector so a bounce is a
  // readable sentence, not a silent fresh greeter. Existing greeter
  // classes only (commandment 11), same as the PAM label above.
  const failureLabel = new Gtk.Label({
    label: "",
    wrap: true,
    halign: Gtk.Align.CENTER,
    width_request: 400,
    css_classes: ["greeter-error"],
  })
  const failureCapsule = withGlassCapsule(failureLabel)
  failureCapsule.halign = Gtk.Align.CENTER
  failureCapsule.margin_top = 14
  failureCapsule.visible = false
  const refreshFailureNote = () => {
    try {
      const [ok, data] = GLib.file_get_contents("/var/tmp/veltrix/last-session-failure")
      const failure = ok
        ? parseSessionFailure(new TextDecoder().decode(data as Uint8Array), Math.floor(Date.now() / 1000))
        : null
      if (failure) {
        failureLabel.label = t("sessionFailed")
          .replace("{seconds}", String(failure.durationS))
          .replace("{reason}", failure.reason)
        failureCapsule.visible = true
        return
      }
    } catch { /* no note, or unreadable: the ordinary login screen */ }
    failureCapsule.visible = false
  }
  refreshFailureNote()
  card.append(failureCapsule)

  // Session selector — `VeltrixDropDown` (kit): the native widget, so the popover
  // is still a real Wayland popup that auto-positions, but the list inside it is
  // the shell's — see LocaleBar.ts and style.scss.
  // Display names only — `sessionIdx` still indexes `sessions` and the exec
  // string greetd receives is untouched. Plain Veltrix is the default (the
  // findIndex above); the Hyalo session is labelled a preview so nobody
  // picks the new compositor by accident from a bare name.
  const sessionLabel = (s: { id: string; name: string }) =>
    s.id === "veltrix" ? "Veltrix"
    : /hyalo/i.test(s.id) || /hyalo/i.test(s.name) ? "Hyalo (preview)"
    : s.name
  const sessionModel = new Gtk.StringList({ strings: sessions.map(sessionLabel) })
  // Compact centered pill (natural width) — a set-once control, kept visually
  // subordinate to the password field (decided 2026-07-02; prior art: GDM/SDDM
  // hide it in a corner, others have none). That subordination is exactly why
  // the trigger does NOT take the kit's input look, only its popup.
  const sessionDrp = VeltrixDropDown({
    model: sessionModel,
    halign: Gtk.Align.CENTER,
    margin_top: 10,
    css_classes: ["greeter-session-dropdown"],
  })
  sessionDrp.selected = sessionIdx
  sessionDrp.connect("notify::selected", () => { sessionIdx = sessionDrp.selected })
  // The session selector is a control, and every other control on these two
  // screens sits on glass — including the locale bar's dropdowns, which are the
  // same widget. Bare, it was unreadable on a light wallpaper.
  //
  // BELOW the error capsule, not above it: the message is about the password, so
  // it belongs directly under the field and button it refers to — the way the
  // lockscreen (which has no session selector) already reads. Slotting the
  // selector in between pushed the failure two rows down, under a control it has
  // nothing to do with. Reserving the slot is what keeps the layout still; WHERE
  // it sits was always free.
  card.append(withGlassCapsule(sessionDrp))

  // ── Auth logic ────────────────────────────────────────────────────────────
  const setLoading = (loading: boolean) => {
    isAuthenticating = loading
    card.setLoading(loading)
    // The dropdown is the one control the shared card does not know about.
    sessionDrp.sensitive = !loading
    card.setPrimaryLabel(loading ? t("authenticating") : t("login"))
  }

  const setActiveUser = (u: User) => {
    if (u === activeUser) return
    activeUser = u
    card.setUser(u)
    card.resetPassword()
    card.clearError()
    promptBox.visible = false
    card.passwordEntry.grab_focus()
  }

  // ── Mid-conversation prompts ────────────────────────────────────────────
  // One outstanding question at a time — greetd's protocol is lock-step, so
  // a second prompt cannot arrive before this one is answered.
  let pendingPrompt: {
    kind: "visible" | "secret"
    resolve: (answer: string | null) => void
  } | null = null

  const settlePrompt = (answer: string | null) => {
    const pending = pendingPrompt
    if (!pending) return
    pendingPrompt = null
    cancelCapsule.visible = false
    visibleEntryCapsule.visible = false
    visibleEntry.set_text("")
    card.resetPassword()
    // Back to waiting on greetd. `isAuthenticating` never dropped, so a
    // second submit cannot start a second login over this one.
    setLoading(true)
    pending.resolve(answer)
  }

  const askPrompt = (kind: "visible" | "secret", message: string): Promise<string | null> =>
    new Promise(resolve => {
      pendingPrompt = { kind, resolve }
      pamLabel.label = message
      promptBox.visible = true
      visibleEntryCapsule.visible = kind === "visible"
      cancelCapsule.visible = true
      visibleEntry.set_text("")
      card.resetPassword()
      // The field and the primary button are the answer's controls; the
      // session selector is not — the session was chosen when this login
      // started. setLoading(false) would re-enable it, so order matters.
      card.setLoading(false)
      sessionDrp.sensitive = false
      card.setPrimaryLabel(t("continue"))
      if (kind === "visible") visibleEntry.grab_focus()
      else card.passwordEntry.grab_focus()
    })

  /** PAM talking, not asking: faillock's notice, an expiry warning. It
   *  stays on screen through the prompt that follows it — and through a
   *  failure, where it is usually the reason ("account locked…") the
   *  generic capsule cannot say. */
  // Set when PAM's talk this attempt is the faillock notice: the failure
  // that follows is a lockout, not a wrong password, and the card must
  // say so (a faillock stacked on a session bug otherwise reads as both).
  let faillockSeen = false
  const showPamMessage = (_kind: "info" | "error", message: string) => {
    if (isFaillockMessage(message)) {
      faillockSeen = true
      pamLabel.label = t("accountLocked")
    } else {
      pamLabel.label = message
    }
    promptBox.visible = true
  }

  const submit = () => {
    if (pendingPrompt) {
      settlePrompt(
        pendingPrompt.kind === "visible"
          ? visibleEntry.get_text()
          : card.passwordEntry.get_text(),
      )
      return
    }
    void doLogin()
  }
  visibleEntry.connect("activate", submit)
  cancelButton.connect("clicked", () => settlePrompt(null))
  // On the entries, not the card column: the layout composition splits
  // the column into movable pieces and the column leaves the tree.
  // (One controller per widget — a controller has exactly one owner.)
  for (const entry of [card.passwordEntry, visibleEntry]) {
    const escapeKeys = new Gtk.EventControllerKey()
    escapeKeys.connect("key-pressed", (_c: any, keyval: number) => {
      if (pendingPrompt && keyval === Gdk.KEY_Escape) {
        settlePrompt(null)
        return true
      }
      return false
    })
    entry.add_controller(escapeKeys)
  }

  const doLogin = async () => {
    if (isAuthenticating) return
    // An empty field still attempts: a passwordless account succeeds from
    // create_session without any prompt, and an account that does want a
    // password simply asks — the secret prompt then lands back on this
    // field through askPrompt. Refusing here made passwordless login
    // unreachable and fingerprint-first stacks unstartable.
    const password = card.passwordEntry.get_text()

    const session = sessions[sessionIdx]
    if (!session) { card.showError(t("noSession")); return }

    setLoading(true)
    card.clearError()
    promptBox.visible = false
    faillockSeen = false

    try {
      // greetdLogin (lib/greetd.ts) speaks greetd directly — the AstalGreet call it
      // replaced swallowed auth errors and made a wrong password quit the greeter
      // (TTY flash, no feedback). Only reaches quit() on a real session start.
      await greetdLogin(activeUser.username, password, session.exec, {
        onMessage: showPamMessage,
        prompt: askPrompt,
      })
      savePrefs({ lastUser: activeUser.username })
      app.quit()
    } catch (e: any) {
      const cancelled = e instanceof AuthError && e.cancelled
      if (!cancelled) {
        const msg = String(e?.message ?? e)
        console.error("[Greeter] login error:", msg)
        const isAuth = e instanceof AuthError && e.isAuthFailure
        card.showError(faillockSeen ? t("accountLocked")
          : isAuth ? t("wrongPassword") : t("loginError"))
      } else {
        card.clearError()
        promptBox.visible = false
      }
      // Re-enable BEFORE grabbing focus: grab_focus() on a still-insensitive
      // entry silently fails ("GtkText did not receive a focus-out event"
      // warning) and left the field unfocused after every failed attempt —
      // the next keystrokes went nowhere until the user clicked the field.
      setLoading(false)
      // `resetPassword`, not `set_text("")`: the latter fires `notify::text`,
      // which is what clears the message when you start typing — so it would
      // erase the error we just showed (ui/lib/auth-card.ts).
      card.resetPassword()
      card.passwordEntry.grab_focus()
    }
  }

  // Multi-user switcher — only when more than one human user exists. Selecting a
  // chip swaps the active login target (avatar, name, password). One must stay
  // selected, so a chip can't be toggled off.
  if (users.length > 1) {
    const switcher = new Gtk.Box({
      orientation: Gtk.Orientation.HORIZONTAL,
      spacing: 10,
      halign: Gtk.Align.CENTER,
      margin_top: 18,
      css_classes: ["greeter-user-switcher"],
    })
    const chips: Gtk.ToggleButton[] = []
    for (const u of users) {
      const chipAvatar = makeAvatar(36, ["greeter-chip-avatar"])
      chipAvatar.setSource(u.avatarPath)
      const chip = new Gtk.ToggleButton({
        child: chipAvatar.widget,
        active: u === activeUser,
        tooltip_text: u.displayName,
        css_classes: ["greeter-user-chip"],
      })
      chip.connect("toggled", () => {
        if (!chip.active) { if (u === activeUser) chip.active = true; return }
        // Update activeUser BEFORE deactivating the previous chip: its
        // handler fires synchronously and re-activates itself whenever it
        // still thinks it's the active user (the guard above) — which left
        // the accent border on the OLD chip until a second click.
        setActiveUser(u)
        for (const c of chips) if (c !== chip) c.active = false
      })
      chips.push(chip)
      switcher.append(chip)
    }
    card.append(switcher)
  }

  onLocaleChange(() => {
    refreshFailureNote()
    card.passwordEntry.placeholder_text = t("password")
    welcomeLabel.label = t("welcomeBack")
    cancelButton.label = t("cancel")
    if (pendingPrompt) card.setPrimaryLabel(t("continue"))
    else if (!isAuthenticating) card.setPrimaryLabel(t("login"))
  })

  return { split: splitAuthCard(card.widget), column: card.widget, entry: card.passwordEntry }
}
