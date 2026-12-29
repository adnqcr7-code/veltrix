#!/bin/bash
# ─────────────────────────────────────────────────────────────────────────────
# install-boot-theme.sh — put the Veltrix Plymouth theme on a target system.
#
# SAFE PATH ONLY. This is product-layer wiring (the boot splash belongs to
# veltrix-system / the installer, never to the desktop package — see
# packaging/veltrix/PKGBUILD's "NO plymouth here" note). It therefore:
#   * requires an explicit --target-root (the installer's /mnt), and refuses
#     the running system unless --allow-running-system is passed on purpose;
#   * does nothing at all when Plymouth is absent from the target;
#   * never edits bootloader entries or mkinitcpio.conf — `splash` on the
#     cmdline is the installer's (lib/bootloader.ts, own entries only) and
#     the mkinitcpio `plymouth` hook is veltrix-system's;
#   * records the previous default theme and rolls back to it on ANY
#     failure, rebuilding the initramfs again so the rollback is real.
# A broken splash must never brick boot: worst case the previous theme (or
# Plymouth's text fallback) shows and the machine boots exactly as before.
#
# Usage:
#   install-boot-theme.sh --target-root /mnt [--dry-run]
#   install-boot-theme.sh --target-root / --allow-running-system
# Test hook: PLYMOUTH_SET_THEME overrides the plymouth-set-default-theme
# command (the headless proof test stubs it against a fake root).
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
THEME_SRC="$SCRIPT_DIR/plymouth/veltrix"
TARGET="" DRY_RUN=0 ALLOW_RUNNING=0
while [ $# -gt 0 ]; do
    case "$1" in
        --target-root) TARGET="${2:-}"; shift 2 ;;
        --dry-run) DRY_RUN=1; shift ;;
        --allow-running-system) ALLOW_RUNNING=1; shift ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done
[ -n "$TARGET" ] || { echo "refusing: --target-root is required (installer path only)" >&2; exit 2; }
if [ "$TARGET" = "/" ] && [ "$ALLOW_RUNNING" != 1 ]; then
    echo "refusing: target is the running system; pass --allow-running-system if that is really intended" >&2
    exit 2
fi
TARGET="${TARGET%/}"; [ -n "$TARGET" ] || TARGET=""

say() { echo "[boot-theme] $*"; }

# 1. The theme we are about to install must be complete, or we touch nothing.
for f in veltrix.plymouth veltrix.script mark.png slit.png dot.png \
         bar-track.png bar-fill.png pill.png bullet.png; do
    [ -s "$THEME_SRC/$f" ] || { say "theme source incomplete: $f missing — nothing changed"; exit 3; }
done

# 2. Plymouth must exist in the target. Absent = inert, exactly like today.
SET_THEME="${PLYMOUTH_SET_THEME:-}"
if [ -z "$SET_THEME" ]; then
    if [ -x "$TARGET/usr/bin/plymouth-set-default-theme" ]; then
        SET_THEME="$TARGET/usr/bin/plymouth-set-default-theme"
    else
        say "plymouth not present in target — skipping, boot unchanged"
        exit 0
    fi
fi

# The mkinitcpio hook is veltrix-system's job; warn, never edit it here.
if [ -f "$TARGET/etc/mkinitcpio.conf" ] && ! grep -q '\bplymouth\b' "$TARGET/etc/mkinitcpio.conf"; then
    say "warning: no plymouth hook in target mkinitcpio.conf — splash will not show until veltrix-system adds it"
fi

# 3. Remember the previous default theme for rollback.
CONF="$TARGET/etc/plymouth/plymouthd.conf"
PREVIOUS=""
[ -f "$CONF" ] && PREVIOUS="$(sed -n 's/^[[:space:]]*Theme=//p' "$CONF" | head -1 | tr -d '[:space:]')"
say "previous default theme: ${PREVIOUS:-<none recorded>}"

DEST="$TARGET/usr/share/plymouth/themes/veltrix"
if [ "$DRY_RUN" = 1 ]; then
    say "dry-run: would copy $THEME_SRC -> $DEST and set default theme to veltrix (-R rebuilds initramfs)"
    exit 0
fi

rollback() {
    say "FAILED: $1 — rolling back"
    if [ -n "$PREVIOUS" ] && [ "$PREVIOUS" != "veltrix" ]; then
        if "$SET_THEME" -R "$PREVIOUS" >/dev/null 2>&1; then
            say "rolled back to previous theme '$PREVIOUS' (initramfs rebuilt)"
        else
            say "rollback command failed; previous theme was '$PREVIOUS' — restore with: plymouth-set-default-theme -R $PREVIOUS"
        fi
    else
        say "no previous theme to restore; Plymouth falls back to its default text splash — boot is unaffected"
    fi
    exit 1
}

# 4. Copy via a staging dir so a half-copied theme is never the live one.
mkdir -p "$(dirname "$DEST")" || rollback "cannot create themes directory"
rm -rf "$DEST.staging"
cp -r "$THEME_SRC" "$DEST.staging" || rollback "theme copy failed"
rm -rf "$DEST.old"
[ -d "$DEST" ] && mv "$DEST" "$DEST.old"
mv "$DEST.staging" "$DEST" || rollback "theme activation failed"

# 5. Set default + rebuild initramfs. Failure here = rollback, not a brick.
"$SET_THEME" -R veltrix || rollback "plymouth-set-default-theme -R veltrix failed"

# 6. Verify it actually landed (the inert-for-four-days lesson: check the
#    machine, not the exit code alone).
NOW=""
[ -f "$CONF" ] && NOW="$(sed -n 's/^[[:space:]]*Theme=//p' "$CONF" | head -1 | tr -d '[:space:]')"
if [ -n "$NOW" ] && [ "$NOW" != "veltrix" ]; then
    rollback "plymouthd.conf still says Theme=$NOW after set"
fi
rm -rf "$DEST.old"
# Record what to go back to, for veltrix-doctor and for humans.
mkdir -p "$TARGET/etc/plymouth"
printf '%s\n' "${PREVIOUS:-}" > "$TARGET/etc/plymouth/veltrix-previous-theme" 2>/dev/null || true
say "Veltrix boot theme installed as default (previous: ${PREVIOUS:-none})"
