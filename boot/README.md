# Veltrix boot animation (Plymouth theme)

Design3 boot pass, 2026-12-28, from `design-reference/boot-animation-storyboard.webp`:
black → glowing blue dot → V slit of light → full V mark settles with soft
glow → thin progress bar. No text during boot. Shutdown/reboot reverses it.
LUKS/password prompt is the greeter glass pill.

## Layer rule (read first)

The boot splash is **product branding, not desktop** — `packaging/veltrix/PKGBUILD`
deliberately has no `plymouth` dependency, and `install.sh` must never repaint
an existing Arch user's boot (see the PKGBUILD note and
`.claude/skills/veltrix/references/dev-workflow.md`, "The boot splash left this
repo entirely"). So this directory is the theme **payload** for the product
layer (`veltrix-system` in veltrix-repo / nidara-iso) plus a safe installer
helper. Nothing here is wired into the desktop package or `install.sh`.
`splash` on the kernel cmdline is already added by the installer
(`ui/installer/lib/bootloader.ts`, Veltrix's own entries only); the mkinitcpio
`plymouth` hook is veltrix-system's.

## Files

- `plymouth/veltrix/` — the theme: `veltrix.plymouth`, `veltrix.script`,
  PNG assets (mark in original brand colours; glow/edge/slit-light are
  presentation only, per brand-spec rule zero).
- `generate-assets.py` — regenerates every PNG from the brand-tight SVG.
- `install-boot-theme.sh` — safe-path installer: explicit `--target-root`
  required, refuses the running system without `--allow-running-system`,
  inert when Plymouth is absent, records the previous theme and rolls back
  to it (with initramfs rebuild) on any failure. Never edits bootloader
  entries or mkinitcpio.conf.
- `preview.py` — headless frame/preview renderer, same timeline constants
  as the script (test enforces lockstep).
- `tests/test-boot-theme.py` — 39 headless checks: script callbacks, no boot
  text, honest progress, assets, simulated frames, installer success +
  fallback rollback + refusals, doctor section.

## Behaviour guarantees

- Animation never delays boot: it is sprite opacity over time; Plymouth
  quits when systemd tells it to, mid-animation or not.
- Progress is honest: the fill is exactly `SetBootProgressFunction`'s
  reported value. No fake creep; empty track = nothing reported yet.
- A broken/missing theme cannot brick boot: Plymouth falls back to its
  text splash, and the installer rolls back to the previous theme.
- Greeter handoff: quit fade + the greeter's existing
  `plymouth quit --retain-splash` and wallpaper fade.

## Doctor

`veltrix-doctor` gained a read-only "Boot splash (Plymouth)" section:
default theme, theme-file completeness, rollback target, mkinitcpio hook,
`splash` on the cmdline. "Not installed" is reported as normal for
desktop-only installs.
