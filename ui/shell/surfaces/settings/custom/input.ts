import Gtk from "gi://Gtk?version=4.0"
import { VeltrixButton } from "../../../../lib/veltrix-kit"
import { requestSettings } from "../../../core/SettingsAppClient"
import { t } from "../../../core/i18n"
import { createRow } from "../SettingsHelpers"
import { runSettingsAction } from "../SettingsErrors"
import type { PageCtx, ItemBuilder } from "../PreferencePage"

// Keyboard shortcuts cheat sheet (2026-12-28): the sheet itself lives in
// the Settings process (ui/settings/ShortcutsWindow.ts), which reads the
// running compositor's own config; this row is only the door to it. The
// same sheet opens with F1 or Ctrl+/ while Settings is focused.
export const build = (_ctx: PageCtx) => {
    const openBtn = VeltrixButton({
        label: t("settings.input.keyboard.shortcuts.open"),
        variant: "secondary",
        pill: true,
        valign: Gtk.Align.CENTER,
    })
    openBtn.connect("clicked", () => {
        void runSettingsAction(async () => { await requestSettings(["shortcuts"]) })
    })

    return {
        keyboardShortcuts: (slot) => createRow(slot.title, slot.subtitle, openBtn),
    } satisfies Record<string, ItemBuilder>
}
