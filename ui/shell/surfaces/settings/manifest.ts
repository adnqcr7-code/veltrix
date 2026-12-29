// Pure data manifest of settings pages, groups and declared items.
// ⚠️ NO imports from "gi://", and all type imports must use `import type`.
// This allows CI to directly import this file via node --experimental-strip-types.

import type { IconName } from "../../core/Icons"

export type ItemDecl =
    | string                                   // clave registrada → settingRow(clave)
    | { key: string; note?: string; visibleWhen?: WhenDecl; sensitiveWhen?: WhenDecl }
    | { custom: string; i18n: string; key?: string; note?: string; visibleWhen?: WhenDecl; sensitiveWhen?: WhenDecl }
    | { decoration: string; note?: string; visibleWhen?: WhenDecl; sensitiveWhen?: WhenDecl }
    | { disclosure: string; note?: string; items: readonly ItemDecl[] }

export interface WhenDecl {
    key: string
    in: readonly string[]
}

export type FooterWhenDecl = WhenDecl

export interface GroupDecl {
    /** A compact headed section. The header remains searchable and keyboard accessible. */
    foldIcon?: IconName
    i18n?: string
    note?: string
    footer?: string
    footerWhen?: WhenDecl
    items?: readonly ItemDecl[]      // exclusivo con `custom`
    custom?: string                  // el CUERPO del grupo lo construye un builder (Power)
    reaches?: readonly string[]      // claves de ajuste que el grupo `custom` dibuja en una SUBPÁGINA
                                     // («Configurar»): cuentan como declaradas aquí, se ubican en esta
                                     // página y entran en la búsqueda, que no recorre subpáginas
}

export type PageKind = "preference" | "browser" | "info"

export interface PageDecl {
    id: string
    kind: PageKind
    label: string                 // clave i18n del título
    icon?: IconName               // el NOMBRE estándar, no el icono: el manifiesto sigue sin `gi://`
    groupStart?: boolean          // divisor de la barra lateral
    parent?: string               // subpágina: no va en la barra lateral
    subtitle?: string             // subpágina: la segunda línea de la fila con que su padre la lista
    builder?: string              // browser/info: nombre del constructor
    reason?: string               // browser/info: POR QUÉ no es declarable. Obligatorio.
    note?: string
    header?: { custom: string; note?: string }   // widget antes del primer grupo (Region)
    groups?: readonly GroupDecl[] // preference
}

export const manifest = [
    // ── Connectivity ────────────────────────────────────────────────────────
    {
        id: "network",
        kind: "browser",
        label: "settings.network.title",
        icon: "nd-preferences-system-network",
        builder: "network",
        reason: "Object browser for physical network interfaces, Wi-Fi access points, and VPN connections.",
    },
    {
        id: "bluetooth",
        kind: "browser",
        label: "settings.bluetooth.title",
        icon: "nd-bluetooth-active",
        builder: "bluetooth",
        reason: "Object browser for dynamic Bluetooth adapter state and device discovery/pairing lifecycles.",
    },
    // ── Look, shell & behaviour ─────────────────────────────────────────────
    {
        id: "appearance",
        kind: "preference",
        label: "settings.appearance.title",
        icon: "nd-preferences-desktop-theme",
        groupStart: true,
        groups: [
            {
                i18n: "settings.appearance.group.base-style",
                items: [
                    "appearance.darkMode",
                    {
                        key: "appearance.material",
                        note: "Liquid Glass / Glass / Frosted / Solid / Auto (owner, 2026-12-28). Live on every surface; frosted is the readable one over a white wallpaper, auto picks by wallpaper brightness. Reduce transparency (Accessibility) wins over the choice and forces solid — the row greys out while it is on, and the desc says so.",
                        sensitiveWhen: { key: "accessibility.reduceTransparency", in: ["false"] },
                    },

                    "appearance.celebrationThemes",
                ],
            },
            {
                i18n: "settings.appearance.group.lock-editor",
                foldIcon: "nd-system-lock-screen",
                items: [
                    { decoration: "lockEditor", note: "Lock Screen Customize editor (custom/lock-editor.ts): draggable live preview of the real lock composition, per-element size/style/colour, presets + reset. Labels are the panel's own; config in ~/.config/veltrix/lock-layout.json + greeter mirror." },
                ],
            },
            {
                i18n: "settings.appearance.group.lock-depth",
                foldIcon: "nd-preferences-system-time",
                items: [
                    { decoration: "lockDepth", note: "Lock Screen depth effect panel (custom/lock-depth.ts): live preview, toggle, clock style/colour/size, offline edge detection. Labels are the panel's own; config in ~/.config/veltrix/lock-depth.json." },
                ],
            },
            {
                i18n: "settings.appearance.group.wallpaper",
                foldIcon: "nd-video-display",
                items: [
                    { custom: "wallpaperPicker", i18n: "settings.appearance.image" },
                    { decoration: "wallpaperPreview" },
                    {
                        decoration: "wallpaperGallery",
                        note: "Bundled wallpapers gallery. Only rendered if getBundledWallpapers() returns items; when empty, row is hidden (visible = false). Wallpaper.connect('changed') subscription is unconditional outside this check.",
                    },
                    "wallpaper.fit",
                    "wallpaper.transition",
                    "wallpaper.rotation",
                    "wallpaper.movingFps",
                    "wallpaper.movingResolution",
                ],
            },
            {
                i18n: "settings.appearance.group.windows",
                foldIcon: "nd-view-grid",
                items: [
                    {
                        key: "appearance.windowBackground",
                        note: "Windows are NOT part of the interface's glass (owner, 2026-09-30). One choice (owner, 2026-10-18): opaque (default), tinted, translucent — each one opacity and one blur (WINDOW_BACKGROUNDS), drawn by the compositor (toolkit/PHASE1.md D6). It replaced the transparency and blur switches: a window that lets anything through is always blurred. Solid while reduce transparency is on.",
                        sensitiveWhen: { key: "accessibility.reduceTransparency", in: ["false"] },
                    },
                    {
                        key: "appearance.windowControls",
                        note: "The side of the window controls the compositor draws over our windows' headers (#708 point 5, owner 2026-10-03): right by default (the Linux/Windows convention), left as an option. Only where the compositor draws them (Hyalo, `caps.windowControls`).",
                    },
                ],
            },
            {
                i18n: "settings.appearance.group.night-light",
                foldIcon: "nd-night-light",
                items: [
                    {
                        key: "nightlight.enabled",
                        sensitiveWhen: { key: "nightlight.scheduleEnabled", in: ["false"] },
                    },
                    "nightlight.temperature",
                    "nightlight.scheduleEnabled",
                    {
                        decoration: "nightScheduleTimes",
                        visibleWhen: { key: "nightlight.scheduleEnabled", in: ["true"] },
                    },
                ],
            },
            {
                i18n: "settings.appearance.group.resources",
                foldIcon: "nd-preferences-desktop-theme",
                items: [
                    "appearance.gtkTheme",
                    "appearance.iconTheme",
                    "appearance.interfaceIconTheme",
                    "appearance.cursorTheme",
                ],
            },
            {
                i18n: "settings.appearance.group.fonts",
                foldIcon: "nd-input-keyboard",
                items: [
                    { custom: "interfaceFont", i18n: "settings.appearance.interface-font" },
                    { custom: "monoFont", i18n: "settings.appearance.mono-font" },
                ],
            },
        ],
    },
    {
        // iPad Mode (Adnan, 2026-11-12): the whole screen becomes an
        // iPad-style home screen. OFF by default; the macOS desktop is the
        // default and stays exactly as it is. A live switch — no logout.
        id: "interface",
        kind: "preference",
        label: "settings.interface.title",
        icon: "nd-view-grid",
        groups: [
            {
                i18n: "settings.interface.group.mode",
                items: [
                    "interface.ipadMode",
                ],
            },
        ],
    },
    {
        id: "display",
        kind: "browser",
        label: "settings.display.title",
        icon: "nd-video-display",
        builder: "display",
        reason: "Object browser for dynamically connected physical monitors, layouts, and mode enumeration.",
    },
    {
        id: "audio",
        kind: "browser",
        label: "settings.audio.title",
        icon: "nd-audio-speakers",
        builder: "audio",
        reason: "Object browser for dynamic PipeWire audio endpoints and per-application volume streams.",
    },
    {
        id: "bar",
        kind: "preference",
        label: "settings.bar.title",
        icon: "nd-bar",
        groups: [
            // One list of what the bar holds, right to left (custom/bar.ts, 2026-09-27): checks, "Always / When active", the window title
            // and the system menu's icon all in the same row format — then the apps' icons.
            // The order itself is edited in the bar (Status.bar_edit_mode), not here.
            // `reaches`: the clock's Configure subpage (custom/clock.ts). A subpage is not
            // indexed, so a search for "date format" lands here, on the row that opens it.
            {
                i18n: "settings.bar.group.items", custom: "barItems",
                reaches: ["region.timeFormat", "region.dateFormat", "region.showSeconds", "region.hijriOffset"],
            },
            { i18n: "settings.bar.group.apps", custom: "barApps" },
        ],
    },
    {
        id: "dock",
        kind: "preference",
        label: "settings.dock.title",
        icon: "nd-dock",
        groups: [
            {
                i18n: "settings.dock.group.position",
                items: [
                    "dock.position",
                ],
            },
            {
                i18n: "settings.dock.group.geometry",
                items: [
                    "dock.iconSize",
                ],
            },
            {
                i18n: "settings.dock.group.effects",
                items: [
                    "dock.magnification",
                    { key: "dock.maxIconSize", sensitiveWhen: { key: "dock.magnification", in: ["true"] } },
                ],
            },
            {
                i18n: "settings.dock.group.behavior",
                items: [
                    "dock.indicators",
                    "dock.autoHide",
                    { key: "dock.hideDelay", sensitiveWhen: { key: "dock.autoHide", in: ["true"] } },
                ],
            },
        ],
    },
    {
        id: "desktop",
        kind: "preference",
        label: "settings.desktop.title",
        icon: "nd-window-floating",
        groups: [
            {
                i18n: "settings.desktop.group.default",
                items: [
                    "workspaces.defaultMode",
                ],
            },
            {
                i18n: "settings.desktop.group.workspaces",
                items: [
                    "workspaces.workspace1Mode",
                    "workspaces.workspace2Mode",
                    "workspaces.workspace3Mode",
                    "workspaces.workspace4Mode",
                    "workspaces.workspace5Mode",
                ],
            },
        ],
    },
    {
        id: "widgets",
        kind: "browser",
        label: "settings.widgets.title",
        icon: "nd-preferences-system",
        builder: "widgets",
        reason: "Object browser for dynamic widget registry placement (bar vs control center) and subpage settings.",
    },
    {
        id: "notifications",
        kind: "preference",
        label: "settings.notif.title",
        icon: "nd-preferences-system-notifications",
        groups: [
            {
                i18n: "",
                note: "Headerless group, first on the page: this is the same bit the Control Center's focus tile flips. Popup behaviour follows below.",
                items: [
                    "notifications.doNotDisturb",
                ],
            },
            {
                i18n: "settings.notif.group.popups",
                items: [
                    "notifications.popupTimeout",
                ],
            },
        ],
    },
    {
        id: "safety",
        kind: "preference",
        label: "settings.safety.title",
        icon: "nd-system-shield",
        groups: [
            {
                i18n: "settings.safety.group.protection",
                footer: "settings.safety.limits",
                items: [
                    {
                        custom: "safetyToggle",
                        i18n: "settings.safety.block",
                        key: "safety.contentFilter",
                        note: "Custom toggle, not settingRow: turning it OFF opens the reflective interstitial (verse + a real 60-second pause) instead of applying at once, and the switch is vetoed until the user confirms. The row's footer shows the live state of both layers (DNS + hosts). See custom/safety.ts.",
                    },
                ],
            },
            {
                // Device safety (v1.2): a read-only firewall probe (ufw /
                // firewalld — nothing is installed or changed from here) and
                // the VPN note as the group footer: a VPN routes DNS away
                // from CleanBrowsing, so the DNS layer above stops applying
                // while one is connected (the hosts layer still applies),
                // and a VPN provider sees all traffic, so only the vetted
                // providers in Settings → Network are trustworthy.
                i18n: "settings.safety.group.device",
                footer: "settings.safety.vpn.footer",
                items: [
                    {
                        custom: "firewallStatus",
                        i18n: "settings.safety.firewall",
                        note: "Custom row, not settingRow: read-only status of the system firewall (ufw status / firewall-cmd --state), re-read on every visit. Reports honestly when no firewall is installed instead of claiming protection. See custom/safety.ts.",
                    },
                ],
            },
            {
                // Anonymity (v1.0): one single-select group, Off / VPN / Tor.
                // The whole group body is built by custom/anonymity.ts
                // (power's performanceProfiles shape): the mode is derived
                // from live state (Tor on → Tor, a VPN up → VPN, neither →
                // Off), never stored. Tor mode is the strong mode — all
                // traffic through Tor behind a kill-switch — and turning it
                // OFF needs the admin password, so the limits footer below
                // the group is rendered by the builder itself (a group-level
                // custom's footer is not rendered by PreferencePage).
                i18n: "settings.safety.group.anonymity",
                custom: "anonymityModes",
                note: "Custom group, not settingRow: three modes (Off / VPN / Tor) as single-select VeltrixRows with the kit's VeltrixSelectionCheck, a live state line re-read on every visit, a 'Check my anonymity' leak-test button and an 'Install Tor' button shown only while tor is missing. VPN reuses Settings → Network's VPN support (Net.vpnUp/vpnDown); Tor is bin/veltrix-anonymity via core/Anonymity.ts. See custom/anonymity.ts.",
            },
        ],
    },
    {
        id: "halal-audio",
        kind: "preference",
        label: "settings.halalAudio.title",
        icon: "nd-audio-volume-high",
        groups: [
            {
                i18n: "settings.halalAudio.group.filter",
                items: [
                    {
                        custom: "halalAudioToggle",
                        i18n: "settings.halalAudio.enable",
                        key: "halalAudio.enabled",
                        note: "Custom toggle, not settingRow: the filter is DEFAULT ON (Adnan, 2026-11-12) and turning it OFF opens the shared halal interstitial (An-Nur 24:30 + a real 60-second pause, same friction as Content Safety — see surfaces/settings/halal-interstitial.ts) instead of applying at once, and the switch is vetoed until the user confirms. See custom/halal-audio.ts.",
                    },
                ],
            },
            {
                i18n: "settings.halalAudio.group.process",
                footer: "settings.halalAudio.limits",
                items: [
                    {
                        custom: "halalAudioProcess",
                        i18n: "settings.halalAudio.play",
                        sensitiveWhen: { key: "halalAudio.enabled", in: ["true"] },
                        note: "Custom action, not settingRow: opens a file chooser and plays the one file the user picks through the VoiceOnly Fast vocal filter (bin/veltrix-halal-audio play — wordscan first unless whitelisted, 'This is haram' warning on a flagged song, play only on the user's explicit choice). Insensitive while the master switch is off. The row's footer shows the vocal engine (always VoiceOnly Fast — Demucs is a later best-quality mode, never the default), the word-list size, how many songs are already checked, and the last run's summary, plus ghost buttons: 'Save filtered copy…' (the v1 export tool — warns, never mutes), 'Install word scanner' (download-models, the only network step, explicit), and 'Clear checked list' (deletes the local whitelist; visible only when it is non-empty). See custom/halal-audio.ts.",
                    },
                ],
            },
        ],
    },
    {
        id: "accessibility",
        kind: "preference",
        label: "settings.accessibility.title",
        icon: "nd-preferences-desktop-accessibility",
        groups: [
            {
                i18n: "settings.accessibility.group.vision",
                items: [
                    "accessibility.textScale",
                    "accessibility.cursorSize",
                    "accessibility.reduceTransparency",
                ],
            },
            {
                i18n: "settings.accessibility.group.motion",
                items: [
                    "accessibility.reduceMotion",
                ],
            },
        ],
    },
    {
        id: "apps",
        kind: "browser",
        label: "settings.apps.section",
        icon: "nd-view-grid",
        builder: "apps",
        reason: "App Manager hub: one-tap shortcuts to the most-used apps, then the subpages (installed apps with uninstall, default apps, icon associations, autostart).",
    },
    // ── System & devices ────────────────────────────────────────────────────
    {
        id: "input",
        kind: "preference",
        label: "settings.input.title",
        icon: "nd-input-keyboard",
        groupStart: true,
        groups: [
            {
                i18n: "settings.input.mouse.group",
                items: [
                    "input.mouse.speed",
                    "input.mouse.accel",
                    "input.mouse.natural",
                ],
            },
            {
                i18n: "settings.input.touchpad.group",
                items: [
                    "input.touchpad.natural",
                    "input.touchpad.tap",
                ],
            },
            {
                i18n: "settings.input.keyboard.group",
                items: [
                    "input.keyboard.layout",
                    "input.keyboard.numlock",
                    "input.keyboard.repeatDelay",
                    "input.keyboard.repeatRate",
                    { custom: "keyboardShortcuts", i18n: "settings.input.keyboard.shortcuts" },
                ],
            },
        ],
    },
    {
        id: "power",
        kind: "preference",
        label: "settings.power.title",
        icon: "nd-battery",
        groups: [
            {
                i18n: "settings.power.group.profile",
                // The profile group is an entire custom group: selection_mode = SINGLE,
                // rows use VeltrixRow directly and are NOT indexed in search, and updates
                // follow onPageShown with a syncing flag to avoid spurious daemon writes.
                note: "The profile group is an entire custom group: selection_mode = SINGLE, rows use VeltrixRow directly and are NOT indexed in search, and updates follow onPageShown with a syncing flag to avoid spurious daemon writes.",
                custom: "performanceProfiles",
            },
            {
                i18n: "settings.power.group.idle",
                footer: "settings.power.lock-note",
                items: [
                    "power.screenOff",
                    "power.lock",
                    "power.autoSleep",
                    // The timeout only applies while auto-sleep is on: greyed
                    // out with it off, so the row never reads as a live
                    // countdown to a suspend that will not happen.
                    { key: "power.suspend", sensitiveWhen: { key: "power.autoSleep", in: ["true"] } },
                ],
            },
        ],
    },
    {
        id: "region",
        kind: "preference",
        label: "settings.region.title",
        icon: "nd-preferences-system-time",
        groups: [
            // Language, region and formats. Everything about how the clock reads (24/12
            // hours, the date, seconds) is Top bar → Clock → Configure (owner, 2026-09-29).
            {
                i18n: "settings.region.tz.group",
                items: [
                    { custom: "timezoneActive", i18n: "settings.region.tz.active" },
                    { custom: "timezoneChange", i18n: "settings.region.tz.change" },
                ],
            },
            {
                i18n: "settings.region.locale.group",
                // ⚠️ This group holds TWO DIFFERENT SCOPES, which is why its title is neutral
                // ("Language & formats") and each row states its own reach in the subtitle:
                // Language writes /etc/locale.conf (system-wide), Regional format writes
                // ~/.config/environment.d/veltrix-locale.conf (THIS user only, re-read by the
                // systemd user manager at each login). A group title that named either scope
                // would be a lie about the other row.
                //
                // 🔑 "System-wide" deliberately does NOT promise the login screen. The greeter
                // has its OWN language picker (ui/greeter/widget/LocaleBar.ts -> greeter-prefs.json),
                // and detectLocale() in ui/greeter/lib/i18n.ts reads that FIRST.
                note: "This group holds TWO DIFFERENT SCOPES: Language writes /etc/locale.conf (system-wide), Regional format writes ~/.config/environment.d/veltrix-locale.conf (user only). Greeter has its own picker; /etc/locale.conf is only its fallback.",
                items: [
                    { custom: "systemLanguage", i18n: "settings.region.locale.lang" },
                    { custom: "regionalFormat", i18n: "settings.region.locale.regional" },
                ],
            },
        ],
    },
    {
        id: "users",
        kind: "browser",
        label: "settings.users.title",
        icon: "nd-avatar-default",
        builder: "users",
        reason: "Object browser for system user accounts via AccountsService D-Bus and administration actions.",
    },
    {
        id: "accounts",
        kind: "browser",
        // No settings.accounts.* i18n keys yet (catalogues outside this
        // slice): Settings.tsx's MAC_LABELS carries the English "Accounts",
        // and the page's strings are literal English — see pages/Accounts.tsx.
        label: "settings.accounts.title",
        icon: "nd-weather-cloudy",
        builder: "accounts",
        reason: "Object browser for cloud storage accounts (Google Drive, OneDrive, Dropbox, …) via the veltrix-cloud CLI: connect, mount, unmount, disconnect.",
    },
    {
        id: "ai",
        kind: "preference",
        label: "settings.ai.title",
        icon: "nd-ai",
        groups: [
            {
                i18n: "settings.ai.brain.group",
                footer: "settings.ai.brain.group.scope",
                note: "Assistant — the main AI provider (Kilo free default; own-key vendors, custom, local Ollama, off). Order of groups follows risk escalation (desktop, files, other apps). Footers name the audience/scope.",
                items: [
                    {
                        custom: "brainMode",
                        i18n: "settings.ai.brain.mode",
                        note: "Local/Cloud toggle + always-visible badge (Cloud · Kilo · model / Local · Ollama · model) + privacy line + installed Ollama models or install/pull help. Same component as the Assistant header (common/BrainSwitch.ts), same store — synced both places, choice persists. Cloud restores the last cloud provider, not Kilo.",
                    },
                    "ai.brainProvider",
                    {
                        custom: "brainModel",
                        i18n: "settings.ai.brain.model",
                        key: "ai.brainModel",
                        note: "Model row: free text + an optional catalog fetched from the provider. The entry stays the source of truth; dropdown fills it. Index 0 is a placeholder that rests on choose-model.",
                    },
                    {
                        custom: "brainEndpoint",
                        i18n: "settings.ai.brain.endpoint",
                        note: "Connection row: pinned endpoint (custom editable), keyring key, effort, test connection, privacy line.",
                    },
                ],
            },
            {
                i18n: "settings.ai.group.signal",
                footer: "settings.ai.group.signal.scope",
                note: "While it works — the signal, not a permission. Reaches outside the shell (Hyprland decoration:glow).",
                items: [
                    "ai.assistantGlow",
                    "ai.historyEnabled",
                ],
            },
            {
                i18n: "settings.ai.group.access",
                footer: "settings.ai.group.access.scope",
                items: [
                    "ai.allowConfigWrite",
                    "ai.allowScreenshot",
                    "ai.allowWindowClose",
                ],
            },
            {
                i18n: "settings.ai.group.files",
                footer: "settings.ai.group.files.scope",
                note: "Daemon-local (bin/veltrix-agent), not an IPC action: external MCP clients bring their own file tools.",
                items: [
                    "ai.allowFileRead",
                    "ai.allowFileWrite",
                ],
            },
            {
                i18n: "settings.ai.group.other-apps",
                footer: "settings.ai.group.other-apps.scope",
                note: "Other apps — the computer-use layer (reaches OUTSIDE the shell).",
                items: [
                    "ai.allowComputerUse",
                    "ai.allowComputerControl",
                ],
            },
            {
                i18n: "settings.ai.group.mcp",
                footer: "settings.ai.group.mcp.scope",
                items: [
                    "ai.allowMcp",
                    { custom: "mcpConnectPath", i18n: "settings.ai.connect-agent" },
                ],
            },
            {
                i18n: "settings.ai.group.surface",
                items: [
                    { custom: "exposedSettings", i18n: "settings.ai.exposed-settings" },
                    {
                        custom: "stateRead",
                        i18n: "settings.ai.state-read",
                        note: "The value is 'always', and it has to be said. Read-only fact about the agent surface.",
                    },
                ],
            },
        ],
    },
    {
        id: "about",
        kind: "info",
        label: "settings.about.title",
        icon: "nd-dialog-information",
        builder: "about",
        reason: "System diagnostics and hardware information display with live updates trigger.",
    },
    // ── Subpáginas de Aplicaciones ───────────────────────────────────────────
    // No están en la barra lateral: `Apps.tsx` las empuja con `nav.pushSubpage`, y
    // ahora las LISTA desde aquí — id, título y subtítulo salen de esta declaración,
    // así que dejan de estar escritos dos veces. Su contenido sigue SIN indexarse en
    // la búsqueda a propósito (se reconstruyen en cada visita); lo que se indexa son
    // las tres filas del hub, que es donde una búsqueda de «autostart» aterriza.
    {
        id: "apps/default",
        kind: "browser",
        parent: "apps",
        label: "settings.defaultapps.title",
        subtitle: "settings.defaultapps.subtitle",
        builder: "defaultApps",
        reason: "Object browser for the installed applications that can claim each default handler.",
    },
    {
        id: "apps/icons",
        kind: "browser",
        parent: "apps",
        label: "settings.apps.title",
        subtitle: "settings.apps.subtitle",
        builder: "appIcons",
        reason: "Object browser for every installed application, each drilling into its own page (icon override, permissions, uninstall).",
    },
    {
        id: "apps/autostart",
        kind: "browser",
        parent: "apps",
        label: "settings.autostart.title",
        subtitle: "settings.autostart.subtitle",
        builder: "autostart",
        reason: "Object browser for the user's autostart entries, which are files on disk rather than settings.",
    },
] as const satisfies readonly PageDecl[]

export default manifest
