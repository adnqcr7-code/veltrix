// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * System guard modal — the macOS-style alert that stops a system-file
 * deletion. Own window, not showVeltrixAlert: that helper's entry Enter
 * triggers the suggested response, and here Enter must mean Cancel. One
 * accidental click or Enter must NEVER delete the file:
 *
 *   • Cancel is the default — Enter, Esc and window-close all cancel.
 *   • The destructive button starts disabled and only enables when the
 *     user types the file's exact name (the deliberate extra step).
 *   • Safe alternatives sit beside it: Move to Trash (recoverable) and
 *     Back Up First (quarantine copy, original kept).
 *   • "Back up to quarantine first" defaults ON for a confirmed delete.
 *
 * Registration (coordinator, app.ts beside exportConsentService()):
 *   import { registerSystemGuard } from "./surfaces/system-guard/SystemGuardModal"
 *   registerSystemGuard()
 * Styles: coordinator adds `@use 'styles/system-guard';` to ui/shell/style.scss.
 */
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import {
    confirmSatisfied,
    type GuardDecision, type GuardRequest,
} from "../../core/system-guard-logic"
import { registerSystemGuardPresenter } from "../../core/systemGuard"
import { veltrixLogoIcon } from "../../../lib/veltrix-kit/platform/icons"

/** Requests queue: two guarded deletions never stack two modals. */
let queue: Promise<unknown> = Promise.resolve()

export function presentSystemGuard(req: GuardRequest): Promise<GuardDecision> {
    const run = queue.then(() => showModal(req))
    queue = run.catch(() => undefined)
    return run
}

/** Wire the modal as core/systemGuard's presenter. Call once at shell start. */
export function registerSystemGuard(): void {
    registerSystemGuardPresenter(presentSystemGuard)
}

/** Alert identity, macOS-style: the app mark on its light plate (the V is
 *  two fixed colours — navy vanishes on dark glass, so the plate is a
 *  presentation fix, never a recolour), with a small amber warning badge
 *  overlapping the corner. Falls back to the plate alone if the asset tree
 *  is missing — a missing logo must never block the guard. */
function guardIcon(): Gtk.Widget {
    const overlay = new Gtk.Overlay({ halign: Gtk.Align.CENTER, css_classes: ["system-guard-icon"] })
    const plate = new Gtk.Box({ halign: Gtk.Align.CENTER, css_classes: ["system-guard-plate"] })
    const logo = veltrixLogoIcon()
    if (logo) plate.append(new Gtk.Image({ gicon: logo, pixel_size: 38 }))
    overlay.set_child(plate)
    const badge = new Gtk.Label({
        label: "!",
        halign: Gtk.Align.END,
        valign: Gtk.Align.END,
        css_classes: ["system-guard-badge"],
    })
    overlay.add_overlay(badge)
    return overlay
}

function showModal(req: GuardRequest): Promise<GuardDecision> {
    return new Promise(resolve => {
        const { copy } = req
        let settled = false
        const settle = (decision: GuardDecision) => {
            if (settled) return
            settled = true
            resolve(decision)
            win.destroy()
        }

        const win = new Gtk.Window({
            modal: true,
            resizable: false,
            decorated: false,
            default_width: 420,
            title: copy.heading,
            // Cloud danger gets its own tint (styles/_system-guard.scss);
            // the copy itself already says plainly that deleting here
            // deletes from the cloud account too / could break the mount.
            css_classes: copy.kind === "system"
                ? ["veltrix-system-guard"]
                : ["veltrix-system-guard", "cloud"],
        })

        const root = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            css_classes: ["system-guard-root"],
        })

        const icon = guardIcon()
        icon.margin_top = 28
        root.append(icon)

        root.append(new Gtk.Label({
            label: copy.heading,
            wrap: true,
            justify: Gtk.Justification.CENTER,
            css_classes: ["system-guard-heading"],
            margin_top: 18,
            margin_start: 32,
            margin_end: 32,
        }))

        // Body: Adnan's sentence first, then why, then what depends on it.
        // The path lines in the copy render in the same label; the modal
        // keeps one centred block like a macOS alert.
        root.append(new Gtk.Label({
            label: copy.body,
            wrap: true,
            justify: Gtk.Justification.CENTER,
            css_classes: ["system-guard-body"],
            margin_top: 10,
            margin_start: 32,
            margin_end: 32,
        }))

        // Type-to-confirm: the deliberate step. Enter here still cancels
        // (capture-phase key controller below) — typing is not confirming.
        const entry = new Gtk.Entry({
            placeholder_text: copy.confirmPhrase,
            css_classes: ["system-guard-entry"],
            margin_top: 12,
            margin_start: 32,
            margin_end: 32,
        })
        root.append(new Gtk.Label({
            label: `Type “${copy.confirmPhrase}” to enable ${copy.confirmLabel.replace(" Anyway", "")}.`,
            wrap: true,
            justify: Gtk.Justification.CENTER,
            css_classes: ["system-guard-hint"],
            margin_top: 18,
            margin_start: 32,
            margin_end: 32,
        }))
        root.append(entry)

        // No quarantine offer for cloud-only: "backing up" a mount root
        // would copy the whole cloud account to local disk.
        const backup = new Gtk.CheckButton({
            label: "Back up to quarantine first (recommended)",
            active: copy.offerBackup,
            css_classes: ["system-guard-backup"],
            margin_top: 14,
            margin_start: 32,
            margin_end: 32,
            halign: Gtk.Align.CENTER,
        })
        if (copy.offerBackup) root.append(backup)

        // Stacked full-width buttons with hairlines — the macOS alert shape
        // when there are more than two choices. Cancel last, bold, default.
        const buttons = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            css_classes: ["system-guard-buttons"],
            margin_top: 24,
        })
        const addButton = (label: string, classes: string[], onClick: () => void) => {
            const b = new Gtk.Button({ label, css_classes: ["system-guard-btn", ...classes] })
            b.connect("clicked", onClick)
            buttons.append(b)
            return b
        }

        const confirmBtn = addButton(copy.confirmLabel, ["destructive"], () =>
            settle({ kind: "confirm", backup: backup.active }))
        confirmBtn.sensitive = false
        entry.connect("changed", () => {
            confirmBtn.sensitive = confirmSatisfied(entry.text, copy.confirmPhrase)
        })

        // offerTrash is false for cloud: trashing a cloud file still
        // deletes it from the account once it syncs.
        if (copy.offerTrash)
            addButton("Move to Trash Instead", [], () => settle({ kind: "trash" }))
        if (copy.offerBackup)
            addButton("Back Up First", [], () => settle({ kind: "backup-only" }))
        const cancelBtn = addButton("Cancel", ["default"], () => settle({ kind: "cancel" }))
        root.append(buttons)

        // Enter / Esc = Cancel, captured before the entry or any focused
        // button can turn Enter into a confirmation.
        const keys = new Gtk.EventControllerKey()
        keys.propagation_phase = Gtk.PropagationPhase.CAPTURE
        keys.connect("key-pressed", (_c, keyval) => {
            if (keyval === Gdk.KEY_Escape || keyval === Gdk.KEY_Return || keyval === Gdk.KEY_KP_Enter) {
                settle({ kind: "cancel" })
                return true
            }
            return false
        })
        win.add_controller(keys)
        win.connect("close-request", () => {
            settle({ kind: "cancel" })
            return true
        })

        win.set_child(root)
        win.present()
        // Focus the entry so typing is immediate; Cancel stays the default
        // action (Enter/Esc) and the bold button.
        entry.grab_focus()
        void cancelBtn
    })
}
