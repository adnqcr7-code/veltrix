import Gtk from "gi://Gtk?version=4.0"
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import { execAsync } from "../../../lib/process"
import status from "../../core/Status"
import compositor from "../../core/CompositorState"
import appService from "../../core/AppService"
import { uiIcon } from "../../core/Icons"
import shellActions from "../../core/ShellActions"
import SquircleContainer from "../../common/SquircleContainer"
import { RADIUS, rowInsetFor } from "../../../lib/veltrix-kit/platform/tokens"
import { t } from "../../core/i18n"
import { subscriptionBag } from "../../common/dispose"
import { isWindowHung } from "../../core/HungApps"

// System menu dropdown (About / Settings / Lock / Suspend / Logout / Restart / Shutdown)
// with an inline confirmation page for destructive actions.
//
// Page switching uses a single-child swap (not Gtk.Stack) — a hidden 0×0 Stack
// child triggers a pixman "Invalid rectangle" warning, the same issue fixed in
// the Settings window (commit 2dc6f52).
export function SystemMenuOverlay(connector = "") {
  // ── Shared confirm state ───────────────────────────────────────────────
  let pendingCmd: (() => void) | null = null

  // Single host whose child is swapped between the menu and the confirm page.
  const pageHost = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
  const showPage = (child: Gtk.Widget) => {
    const cur = pageHost.get_first_child()
    if (cur === child) return
    if (cur) pageHost.remove(cur)
    pageHost.append(child)
  }

  // ── Normal menu page ───────────────────────────────────────────────────
  const menuBox = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 2,
    // The halo from the GLASS, all four sides: the row's hover fill spans this box, so
    // this margin IS the gap between the hover and the card's edge. Default `n` (3.2):
    // this card is a squircle, which barely intrudes into its own corner, so it wants 6
    // where the bar's circular `perfect: true` panel wants 14 at the same radius.
    // ⚠️ Twice user-caught here. The first fix read `expansionInner`'s constructor
    // (12) and wrote 12 — but Bar.tsx REWRITES that margin on every open, and the
    // number that ships is measured from the widget rect, so this menu still sat
    // 10 from the glass against its siblings' 12. Use the token, not a literal
    // copied from another file's constructor.
    margin_top: rowInsetFor(RADIUS.sm), margin_bottom: rowInsetFor(RADIUS.sm),
    margin_start: rowInsetFor(RADIUS.sm), margin_end: rowInsetFor(RADIUS.sm),
    width_request: 260,
  })

  // macOS menu row: plain text, optional right-aligned shortcut hint, no
  // leading icon. The hint is a REAL binding or it is not shown.
  const makeRow = (_ico: Gio.FileIcon, txt: string, _danger: boolean, cmd: () => void, hintText?: string) => {
    const lbl = new Gtk.Label({ label: txt, halign: Gtk.Align.START, hexpand: true,
      css_classes: ["veltrix-menu-label"] })
    const b = new Gtk.Box({ spacing: 24 })
    b.append(lbl)
    if (hintText) b.append(new Gtk.Label({ label: hintText, halign: Gtk.Align.END,
      css_classes: ["bar-menu-hint"], valign: Gtk.Align.CENTER }))
    const btn = new Gtk.Button({ child: b, css_classes: ["veltrix-menu-row"], hexpand: true })
    btn.connect("clicked", cmd)
    return btn
  }

  const sep = () => new Gtk.Separator({ css_classes: ["veltrix-menu-sep"], margin_top: 4, margin_bottom: 4 })

  const showConfirm = (ico: Gio.FileIcon, question: string, actionLabel: string, danger: boolean, cmd: () => void) => {
    pendingCmd = cmd
    confirmIcon.gicon = ico
    confirmQuestion.label = question
    confirmActionBtn.label = actionLabel
    if (danger) confirmActionBtn.add_css_class("danger-action")
    else confirmActionBtn.remove_css_class("danger-action")
    showPage(confirmBox)
  }

  // ── Single-action guard per menu opening ───────────────────────────────
  // Protects against accidental double-clicks or chattering mouse switches
  // triggering conflicting actions while the menu is closing (e.g. double-click
  // on Suspend sending an immediate wakeup interrupt to the kernel).
  let actionDispatched = false

  const closeAndRun = (cmd: string[]) => {
    if (actionDispatched) return
    actionDispatched = true
    pageHost.sensitive = false
    status.system_menu_open = false
    execAsync(cmd).catch(console.error)
  }

  const dispatchAction = (action: () => void) => {
    if (actionDispatched) return
    actionDispatched = true
    pageHost.sensitive = false
    status.system_menu_open = false
    action()
  }

  // The macOS logo-menu order (2026-12-28): About, Settings, Force Quit,
  // then Sleep / Restart / Shut Down, then Lock / Log Out last.
  menuBox.append(makeRow(uiIcon("nd-dialog-information"), t("bar.system-menu.about"), false, () => {
    dispatchAction(() => status.toggleAbout())
  }))
  menuBox.append(sep())
  menuBox.append(makeRow(uiIcon("nd-preferences-desktop"), t("bar.system-menu.settings"), false, () => {
    dispatchAction(() => shellActions.openSettings?.())
  }))
  menuBox.append(makeRow(uiIcon("nd-view-grid"), t("widget.gallery.edit-desktop"), false, () => {
    dispatchAction(() => shellActions.editDesktopWidgets?.())
  }))
  // Force Quit — macOS' dialog, not just the focused window: every running
  // app listed, hung ones badged "Not responding" (core/HungApps), select
  // one, Force Quit SIGKILLs it (`caps.kill`: both compositors have a real
  // kill path; never a polite close). The list is rebuilt on every open —
  // the menu is built once, windows come and go.
  if (compositor.caps.kill) {
    menuBox.append(makeRow(uiIcon("nd-window-close"), t("bar.system-menu.force-quit"), true, () => {
      showPage(buildForceQuitPage())
    }))
  }
  menuBox.append(sep())
  menuBox.append(makeRow(uiIcon("nd-system-suspend"), t("bar.system-menu.suspend"), false, () =>
    closeAndRun(["systemctl", "suspend"])
  ))
  menuBox.append(makeRow(uiIcon("nd-system-reboot"), t("bar.system-menu.restart"), false, () =>
    showConfirm(uiIcon("nd-system-reboot"), t("bar.system-menu.confirm.restart"), t("bar.system-menu.confirm.action.restart"), false,
      () => closeAndRun(["systemctl", "reboot"]))
  ))
  menuBox.append(makeRow(uiIcon("nd-system-shutdown"), t("bar.system-menu.shutdown"), true, () =>
    showConfirm(uiIcon("nd-system-shutdown"), t("bar.system-menu.confirm.shutdown"), t("bar.system-menu.confirm.action.shutdown"), true,
      () => closeAndRun(["systemctl", "poweroff"]))
  ))
  menuBox.append(sep())
  menuBox.append(makeRow(uiIcon("nd-system-lock-screen"), t("bar.system-menu.lock"), false, () => {
    dispatchAction(() => { execAsync(["veltrix-lock"]).catch(console.error) })
  }, "Super+L"))
  menuBox.append(makeRow(uiIcon("nd-system-log-out"), t("bar.system-menu.logout"), true, () =>
    showConfirm(uiIcon("nd-system-log-out"), t("bar.system-menu.confirm.logout"), t("bar.system-menu.confirm.action.logout"), true,
      () => closeAndRun(["uwsm", "stop"]))
  ))

  // ── Force Quit page ───────────────────────────────────────────────────
  const buildForceQuitPage = (): Gtk.Widget => {
    const box = new Gtk.Box({
      orientation: Gtk.Orientation.VERTICAL, spacing: 2,
      margin_top: rowInsetFor(RADIUS.sm), margin_bottom: rowInsetFor(RADIUS.sm),
      margin_start: rowInsetFor(RADIUS.sm), margin_end: rowInsetFor(RADIUS.sm),
      width_request: 300,
    })
    box.append(new Gtk.Label({
      label: t("bar.system-menu.force-quit").replace(/…$/, ""),
      halign: Gtk.Align.START, css_classes: ["veltrix-menu-label"],
      margin_start: 10, margin_bottom: 4,
    }))
    // One row per app (class+pid), its first window the kill target —
    // killWindow SIGKILLs the owning process, so one address is enough.
    const apps = new Map<string, { address: string; name: string; hung: boolean; windows: number }>()
    for (const c of compositor.clients) {
      if (!c.class) continue
      const key = `${c.class}:${c.pid}`
      const hit = apps.get(key)
      if (hit) { hit.windows++; hit.hung = hit.hung || isWindowHung(c) }
      else apps.set(key, { address: c.address, name: appService.appNameForWindow(c), hung: isWindowHung(c), windows: 1 })
    }
    const list = [...apps.values()].sort((a, b) =>
      Number(b.hung) - Number(a.hung) || a.name.localeCompare(b.name))
    let selected: { address: string; name: string } | null =
      list.find(a => a.hung) ?? list[0] ?? null
    const rowBtns: Gtk.Button[] = []
    const killBtn = new Gtk.Button({
      label: t("bar.system-menu.confirm.action.force-quit"),
      css_classes: ["veltrix-menu-row", "danger-action"], hexpand: true,
      sensitive: !!selected,
    })
    const paintSelection = () => {
      rowBtns.forEach((b, i) => {
        if (list[i] === selected) b.add_css_class("selected")
        else b.remove_css_class("selected")
      })
      killBtn.sensitive = !!selected
    }
    if (!list.length) {
      box.append(new Gtk.Label({ label: "No running apps", halign: Gtk.Align.START,
        css_classes: ["veltrix-menu-label"], margin_start: 10 }))
    }
    for (const app of list) {
      const row = new Gtk.Box({ spacing: 8 })
      row.append(new Gtk.Label({ label: app.name, halign: Gtk.Align.START, hexpand: true,
        css_classes: ["veltrix-menu-label"], ellipsize: 3 /* END */ }))
      if (app.windows > 1)
        row.append(new Gtk.Label({ label: `${app.windows}`, css_classes: ["bar-menu-hint"] }))
      if (app.hung)
        row.append(new Gtk.Label({ label: "Not responding", css_classes: ["force-quit-hung"] }))
      const btn = new Gtk.Button({ child: row, css_classes: ["veltrix-menu-row"], hexpand: true })
      btn.connect("clicked", () => { selected = app; paintSelection() })
      btn.connect("activate", () => { selected = app; paintSelection() })
      rowBtns.push(btn)
      box.append(btn)
    }
    box.append(sep())
    const btnRow = new Gtk.Box({ spacing: 8, homogeneous: true })
    const cancelBtn = new Gtk.Button({ label: t("bar.system-menu.confirm.cancel"),
      css_classes: ["veltrix-menu-row"], hexpand: true })
    cancelBtn.connect("clicked", () => showPage(menuBox))
    killBtn.connect("clicked", () => {
      const target = selected
      if (!target) return
      dispatchAction(() => { compositor.killWindow(target.address) })
    })
    btnRow.append(cancelBtn)
    btnRow.append(killBtn)
    box.append(btnRow)
    paintSelection()
    return box
  }

  // ── Confirmation page ──────────────────────────────────────────────────
  const confirmIcon = new Gtk.Image({ pixel_size: 28, halign: Gtk.Align.CENTER, css_classes: ["nd-icon"] })
  const confirmQuestion = new Gtk.Label({
    halign: Gtk.Align.CENTER,
    justify: Gtk.Justification.CENTER,
    css_classes: ["veltrix-menu-label"],
    wrap: true,
    max_width_chars: 20,
  })

  const confirmCancelBtn = new Gtk.Button({ label: t("bar.system-menu.confirm.cancel"), css_classes: ["veltrix-menu-row", "veltrix-confirm-secondary"], hexpand: true })
  confirmCancelBtn.connect("clicked", () => {
    pendingCmd = null
    showPage(menuBox)
  })

  const confirmActionBtn = new Gtk.Button({ label: "", css_classes: ["veltrix-menu-row", "veltrix-confirm-primary"], hexpand: true })
  confirmActionBtn.connect("clicked", () => {
    // ⚠️ This button must NOT arm `actionDispatched`. Every command it runs goes
    // through closeAndRun/dispatchAction, and both of those START by returning
    // when the flag is already set — so arming it here made the button disarm
    // the very action it was trying to fire. Shipped that way in v0.8.0 (#227):
    // log out, restart and shut down all did nothing, and because closeAndRun is
    // also what closes the menu, the card stayed open and dead. Suspend and Lock
    // were unaffected, which is the tell — they never pass through this page.
    // The flag has exactly two writers, closeAndRun and dispatchAction; keep it
    // that way.
    //
    // This button still needs a guard of its own against a double click, and
    // taking the command OUT of pendingCmd before running it IS that guard: a
    // second click finds nothing left to run.
    const cmd = pendingCmd
    pendingCmd = null
    cmd?.()
    showPage(menuBox)
  })

  const confirmBtnRow = new Gtk.Box({ spacing: 8, homogeneous: true, margin_top: 4 })
  confirmBtnRow.append(confirmCancelBtn)
  confirmBtnRow.append(confirmActionBtn)

  const confirmBox = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 12,
    // Horizontal matches menuBox: the confirm page swaps INTO the same card, so its
    // content sits on the same axis as the menu rows it replaces. Vertical is
    // symmetric — the 16/14 this used to be was a 2px optical nudge nobody wrote
    // down, and the token sweep turned it into 16/12, a nudge nobody chose. (14 from the
    // glass: 16 from the box until #762, whose glass was painted 2 px inside it.)
    margin_top: 14, margin_bottom: 14,
    margin_start: rowInsetFor(RADIUS.sm), margin_end: rowInsetFor(RADIUS.sm),
    width_request: 210,
  })
  confirmBox.append(confirmIcon)
  confirmBox.append(confirmQuestion)
  confirmBox.append(confirmBtnRow)

  // Reset to menu page and restore sensitivity when closed / reopened.
  // Only the panel monitor's menu answers (A12); the bag drops the
  // subscription when this bar's window is destroyed (unplug).
  const onOpenChanged = () => {
    if (!status.isPanelMonitor(connector)) return
    if (status.system_menu_open) {
      actionDispatched = false
      pageHost.sensitive = true
    } else {
      GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
        showPage(menuBox)
        pendingCmd = null
        actionDispatched = false
        pageHost.sensitive = true
        return GLib.SOURCE_REMOVE
      })
    }
  }

  showPage(menuBox)

  const squircleWrapper = SquircleContainer({
    child: pageHost,
    radius: RADIUS.sm,   // 10px macOS menu corner
    gloss: true,
    useShellOpacity: true,
    borderColor: { r: 1, g: 1, b: 1, a: 0.05 },
    css_classes: ["veltrix-menu"],
  })

  // Position (top/left margins, dock dodge) is owned by Bar.tsx — see
  // syncPanelMargins, same as CC/NC.
  const outerBox = new Gtk.Box({
    valign: Gtk.Align.START,
    halign: Gtk.Align.START,
  })
  outerBox.append(squircleWrapper)
  subscriptionBag(outerBox).connect(status, "notify::system-menu-open", onOpenChanged)
  return outerBox
}

export default SystemMenuOverlay
