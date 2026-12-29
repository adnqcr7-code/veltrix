#!/bin/bash
# install-symlink-check — regression probe for the 2026-12-28 greeter loop.
#
#   bash scripts/ci/install-symlink-check.sh
#
# Root cause being locked out: bootstrap.sh extracts a release into
# ~/Downloads/veltrix-install and runs `install.sh --dev` from there. Dev
# mode symlinked /usr/share/veltrix/config/hypr/hyprland.lua into that
# deletable tree and skipped installing the system shell bundle, while
# ~/.config/veltrix/.dev pointed the shell at the same tree. Deleting the
# folder removed the compositor config (correct password → greeter loop)
# and left the shell with a stale marker and no bundle to fall back to.
#
# Two halves:
#   STATIC — install.sh / bootstrap.sh / PKGBUILD can no longer produce
#            that shape (real copies, bundle always, live-symlink opt-in
#            refused from ephemeral trees, integrity assert, no --dev
#            exemption in verification).
#   SANDBOX — Adnan's exact broken state rebuilt in a temp root (broken
#            hyprland.lua symlink + stale .dev + no bundle), then healed
#            the way an upgrade heals it, proving: doctor names every
#            problem with a fix, veltrix-ui falls back to the system
#            bundle, the session preflight names the broken symlink
#            instead of bouncing silently, migrate quarantines the stale
#            marker, and the documented backup rollback restores a
#            doctor-clean tree. Nothing touches real system paths: every
#            script under test is pointed at the fixture via its env seam
#            (VELTRIX_SYS_SHARE / VELTRIX_HYPRLAND_CONFIG / HOME / XDG_*).
#
# Exit code is the gate: any FAIL exits non-zero.

set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d /tmp/veltrix-install-symlink-check.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

failures=0
check() { # $1=name $2=0/1 ok
    if [ "$2" -eq 0 ]; then echo "   ok   $1"; else echo "   FAIL $1"; failures=$((failures + 1)); fi
}
contains() { case "$1" in *"$2"*) return 0 ;; *) return 1 ;; esac; }
not_contains() { case "$1" in *"$2"*) return 1 ;; *) return 0 ;; esac; }

echo "== static: installer can no longer produce the brick shape =="
INSTALL_SH="$(cat "$REPO/install.sh")"
BOOTSTRAP_SH="$(cat "$REPO/bootstrap.sh")"
PKGBUILD="$(cat "$REPO/packaging/veltrix/PKGBUILD")"

# No unconditional symlink of the login config into the source tree: the
# only ln -s for hyprland.lua sits behind the explicit live-config opt-in.
n_ln="$(grep -c 'ln -s .*hyprland\.lua' "$REPO/install.sh" || true)"
[ "$n_ln" = "1" ]; check "install.sh: exactly one hyprland.lua symlink site (the opt-in)" $?
contains "$INSTALL_SH" 'if [ "$DEV_LIVE_CONFIG" = yes ]; then
    sudo ln -s "$REGISTER_TREE/config/hypr/hyprland.lua"'
check "install.sh: that symlink is gated on --dev-live-config" $?
contains "$INSTALL_SH" 'sudo install -Dm644 "$REPO_DIR/config/hypr/hyprland.lua" /usr/share/veltrix/config/hypr/hyprland.lua'
check "install.sh: default is a real config copy" $?
contains "$INSTALL_SH" '--dev-live-config REFUSED: source tree is under Downloads/tmp/removable media'
check "install.sh: live symlink refused from Downloads/tmp/removable" $?
contains "$INSTALL_SH" 'source_is_ephemeral()'
check "install.sh: ephemeral-source detection present" $?

# Shell bundle: built and installed in EVERY mode (the fallback).
not_contains "$INSTALL_SH" 'if [ "$MODE" != "dev" ]; then
    echo "  Bundling shell UI..."'
check "install.sh: shell bundle build not gated on non-dev" $?
not_contains "$INSTALL_SH" 'if [ "$MODE" != "dev" ]; then
    sudo install -Dm755 "$REPO_DIR/ui/shell/build/veltrix"'
check "install.sh: shell bundle install not gated on non-dev" $?
contains "$INSTALL_SH" 'sudo install -Dm755 "$REPO_DIR/ui/shell/build/veltrix" /usr/share/veltrix/ui/shell/build/'
check "install.sh: system shell bundle installed" $?
contains "$INSTALL_SH" 'Login-path integrity: real hyprland.lua copy'
check "install.sh: post-install login-path integrity assert" $?
contains "$INSTALL_SH" 'bash "$REPO_DIR/scripts/verify-installed-perms.sh"'
not_contains "$INSTALL_SH" 'verify-installed-perms.sh" --dev'
check "install.sh: verification has no --dev bundle exemption" $?
contains "$INSTALL_SH" '[Heal] stale .dev'
check "install.sh: stale .dev healed on update-apply" $?

not_contains "$BOOTSTRAP_SH" 'verify-installed-perms.sh" --dev'
check "bootstrap.sh: verification has no --dev bundle exemption" $?
contains "$BOOTSTRAP_SH" 'veltrix-doctor --install'
check "bootstrap.sh: PASS requires doctor --install clean" $?

contains "$PKGBUILD" 'install -Dm644 config/hypr/hyprland.lua "$pkgdir/usr/share/veltrix/config/hypr/hyprland.lua"'
check "PKGBUILD: hyprland.lua installed as a real file" $?
not_contains "$PKGBUILD" 'cp -r config/hypr'
check "PKGBUILD: no cp -r of the hypr config dir" $?
contains "$PKGBUILD" 'broken symlink(s) in package tree'
check "PKGBUILD: refuses to build with broken symlinks in tree" $?

# Greeter/settings/lock launchers share the fallback pattern (static: their
# system paths are hardcoded, so no sandbox exec — see report gap).
contains "$(cat "$REPO/bin/veltrix-settings")" 'exec /usr/share/veltrix/ui/settings/build/veltrix-settings'
check "veltrix-settings: falls back to system bundle when .dev unusable" $?
not_contains "$(cat "$REPO/bin/veltrix-greeter")" '.dev'
check "veltrix-greeter: system bundle only, never follows .dev" $?
contains "$(cat "$REPO/bin/veltrix-lock")" 'USE_DEV="no"'
check "veltrix-lock: dev only when tree present, else system bundle" $?

echo "== sandbox: Adnan's exact broken state =="
HOME_FIX="$WORK/home"
SYS_FIX="$WORK/usr-share-veltrix"          # stands in for /usr/share/veltrix
DL_TREE="$HOME_FIX/Downloads/veltrix-install/veltrix-2.3.3"
mkdir -p "$HOME_FIX/.config/veltrix" "$SYS_FIX/config/hypr" "$WORK/runtime"
# The deleted Downloads tree: marker + symlink target point into nothing.
printf '%s\n' "$DL_TREE" > "$HOME_FIX/.config/veltrix/.dev"
ln -s "$DL_TREE/config/hypr/hyprland.lua" "$SYS_FIX/config/hypr/hyprland.lua"
# No system shell bundle (dev install skipped it).

run_doctor() {
    HOME="$HOME_FIX" XDG_CONFIG_HOME="$HOME_FIX/.config" \
    VELTRIX_SYS_SHARE="$SYS_FIX" bash "$REPO/bin/veltrix-doctor" --install 2>&1
}
out="$(run_doctor)"; rc=$?
[ "$rc" -ne 0 ]; check "doctor --install exits non-zero on broken state" $?
contains "$out" "BROKEN symlink"; check "doctor names broken hyprland.lua symlink" $?
contains "$out" "bundle missing: $SYS_FIX/ui/shell/build/veltrix"; check "doctor names missing shell bundle" $?
contains "$out" "stale .dev"; check "doctor names stale .dev" $?
contains "$out" "fix:"; check "doctor gives one-line fixes" $?
contains "$out" "broken symlink(s) under $SYS_FIX"; check "doctor sweeps broken symlinks under system tree" $?

echo "== sandbox: veltrix-ui with nothing to run names the fix =="
run_ui() {
    HOME="$HOME_FIX" XDG_CONFIG_HOME="$HOME_FIX/.config" XDG_RUNTIME_DIR="$WORK/runtime" \
    INVOCATION_ID=probe VELTRIX_SYS_SHARE="$SYS_FIX" bash "$REPO/bin/veltrix-ui" 2>&1
}
out="$(run_ui)"; rc=$?
[ "$rc" -ne 0 ]; check "veltrix-ui exits non-zero when no shell exists" $?
contains "$out" "veltrix-doctor --install"; check "veltrix-ui error names the fix command" $?
contains "$out" "falling back to the system bundle"; check "veltrix-ui logs stale-.dev fallback attempt" $?

echo "== sandbox: upgrade heal (real copies in, Downloads tree still deleted) =="
# Exactly what the fixed install.sh §4 does to these paths, into the fixture
# root: rm the symlink (never write through it), install real copies.
rm -f "$SYS_FIX/config/hypr/hyprland.lua"
install -Dm644 "$REPO/config/hypr/hyprland.lua" "$SYS_FIX/config/hypr/hyprland.lua"
for b in "ui/shell/build/veltrix" "ui/settings/build/veltrix-settings" \
         "ui/greeter/build/veltrix-greeter" "ui/lockscreen/build/veltrix-lock"; do
    mkdir -p "$SYS_FIX/$(dirname "$b")"
    printf '#!/bin/bash\necho SYSTEM-BUNDLE %s\n' "$b" > "$SYS_FIX/$b"
    chmod 755 "$SYS_FIX/$b"
done
mkdir -p "$SYS_FIX/ui/shell"
[ -f "$SYS_FIX/config/hypr/hyprland.lua" ] && [ ! -L "$SYS_FIX/config/hypr/hyprland.lua" ]
check "healed: hyprland.lua is a real file, not a symlink" $?
[ -x "$SYS_FIX/ui/shell/build/veltrix" ]; check "healed: system shell bundle exists + executable" $?

out="$(run_doctor)"; rc=$?
contains "$out" "Hyprland config: $SYS_FIX/config/hypr/hyprland.lua (real copy, ok)"
check "doctor: config ok after heal" $?
contains "$out" "bundle ok: $SYS_FIX/ui/shell/build/veltrix"
check "doctor: shell bundle ok after heal" $?
contains "$out" "stale .dev"
check "doctor: stale .dev still flagged until marker healed" $?

out="$(run_ui)"; rc=$?
[ "$rc" -eq 0 ]; check "veltrix-ui exits 0 via fallback" $?
contains "$(cat "$WORK/runtime/veltrix-ui.log")" "SYSTEM-BUNDLE ui/shell/build/veltrix"
check "veltrix-ui runs system bundle despite stale .dev + deleted Downloads" $?
contains "$out" "falling back to the system bundle"
check "veltrix-ui logs the fallback clearly" $?

echo "== sandbox: migrate quarantines the stale marker =="
mkdir -p "$WORK/migrations" "$WORK/state"
HOME="$HOME_FIX" XDG_CONFIG_HOME="$HOME_FIX/.config" XDG_STATE_HOME="$WORK/state" \
VELTRIX_SYS_SHARE="$SYS_FIX" VELTRIX_MIGRATIONS_DIR="$WORK/migrations" \
    bash "$REPO/bin/veltrix-migrate" > "$WORK/migrate.out" 2>&1; rc=$?
[ "$rc" -eq 0 ]; check "veltrix-migrate exits 0 (never blocks session)" $?
[ ! -f "$HOME_FIX/.config/veltrix/.dev" ]; check "stale .dev moved aside" $?
ls "$HOME_FIX/.config/veltrix/".dev.stale-* >/dev/null 2>&1
check "quarantined marker kept for recovery (.dev.stale-*)" $?
contains "$(cat "$WORK/migrate.out")" "stale .dev quarantined"
check "migrate logs the quarantine" $?

out="$(run_doctor)"; rc=$?
[ "$rc" -eq 0 ]; check "doctor --install clean after full heal" $?
contains "$out" "install integrity: OK"; check "doctor verdict OK" $?

echo "== sandbox: valid dev tree still wins; marker kept when no bundle =="
DEV_TREE="$WORK/clone"
mkdir -p "$DEV_TREE/ui/shell" "$DEV_TREE/scripts"
touch "$DEV_TREE/ui/shell/app.ts"
printf '#!/bin/bash\necho DEV-RUN\n' > "$DEV_TREE/scripts/run.sh"; chmod +x "$DEV_TREE/scripts/run.sh"
printf '#!/bin/bash\nexit 0\n' > "$DEV_TREE/scripts/gen-widget-index.mjs"
printf '%s\n' "$DEV_TREE" > "$HOME_FIX/.config/veltrix/.dev"
out="$(run_ui)"; rc=$?
contains "$(cat "$WORK/runtime/veltrix-ui.log")" "DEV-RUN"; check "veltrix-ui runs dev tree when .dev is valid" $?

# Stale marker + NO system bundle: migrate must keep the marker (only shell).
rm -rf "$SYS_FIX/ui/shell/build"
printf '%s\n' "$DL_TREE" > "$HOME_FIX/.config/veltrix/.dev"
HOME="$HOME_FIX" XDG_CONFIG_HOME="$HOME_FIX/.config" XDG_STATE_HOME="$WORK/state" \
VELTRIX_SYS_SHARE="$SYS_FIX" VELTRIX_MIGRATIONS_DIR="$WORK/migrations" \
    bash "$REPO/bin/veltrix-migrate" > "$WORK/migrate2.out" 2>&1
[ -f "$HOME_FIX/.config/veltrix/.dev" ]; check "migrate keeps stale .dev when no system bundle exists" $?
# Restore bundle for the session-preflight cases.
mkdir -p "$SYS_FIX/ui/shell/build"
printf '#!/bin/bash\necho SYSTEM-BUNDLE\n' > "$SYS_FIX/ui/shell/build/veltrix"; chmod 755 "$SYS_FIX/ui/shell/build/veltrix"

echo "== sandbox: session preflight (bin/veltrix) =="
STUBS="$WORK/stubs"; mkdir -p "$STUBS"
for tool in uwsm start-hyprland; do
    printf '#!/bin/bash\necho STUB-%s "$@"\nexit 0\n' "$tool" > "$STUBS/$tool"; chmod +x "$STUBS/$tool"
done
printf '#!/bin/bash\n[ "$1" = "--version" ] && echo "Hyprland stub"\nexit 0\n' > "$STUBS/Hyprland"; chmod +x "$STUBS/Hyprland"
# systemd-cat stub: pass journal-bound output through to stdout for asserts.
printf '#!/bin/bash\ncat\n' > "$STUBS/systemd-cat"; chmod +x "$STUBS/systemd-cat"
run_session() { # $1=hypr config path
    HOME="$HOME_FIX" XDG_CONFIG_HOME="$HOME_FIX/.config" XDG_RUNTIME_DIR="$WORK/runtime" \
    PATH="$STUBS:/usr/bin:/bin" VELTRIX_SYS_SHARE="$SYS_FIX" \
    VELTRIX_HYPRLAND_CONFIG="$1" \
    VELTRIX_SESSION_FAILURE_FILE="$WORK/breadcrumb" \
    bash "$REPO/bin/veltrix" 2>&1
}
# Broken-symlink config: refuse with the reason named + breadcrumb left.
ln -sf "$DL_TREE/config/hypr/hyprland.lua" "$WORK/hypr-broken.lua"
rm -f "$WORK/breadcrumb"
out="$(run_session "$WORK/hypr-broken.lua")"; rc=$?
[ "$rc" -ne 0 ]; check "preflight refuses broken-symlink config" $?
contains "$out" "broken symlink"; check "preflight names the broken symlink + target" $?
contains "$out" "veltrix-doctor --install"; check "preflight names the fix" $?
[ -f "$WORK/breadcrumb" ] && contains "$(cat "$WORK/breadcrumb")" "broken symlink"
check "breadcrumb carries the reason for the greeter card" $?

# Healed config + stale .dev + system bundle: session starts, warning logged.
printf '%s\n' "$DL_TREE" > "$HOME_FIX/.config/veltrix/.dev"
out="$(run_session "$SYS_FIX/config/hypr/hyprland.lua")"; rc=$?
[ "$rc" -eq 0 ]; check "session starts after heal despite stale .dev" $?
contains "$out" "STUB-uwsm"; check "session reaches uwsm" $?
contains "$out" "stale .dev"; check "preflight warns about stale .dev (fallback)" $?

# Healed config + stale .dev + NO bundle: still starts (bare compositor
# beats refused login), warning names the missing shell.
rm -rf "$SYS_FIX/ui/shell/build"
out="$(run_session "$SYS_FIX/config/hypr/hyprland.lua")"; rc=$?
[ "$rc" -eq 0 ]; check "session still starts with no shell (fixable from terminal)" $?
contains "$out" "no system shell bundle"; check "preflight warns shell is missing" $?
mkdir -p "$SYS_FIX/ui/shell/build"
printf '#!/bin/bash\necho SYSTEM-BUNDLE\n' > "$SYS_FIX/ui/shell/build/veltrix"; chmod 755 "$SYS_FIX/ui/shell/build/veltrix"

echo "== sandbox: doctor flags a resolving symlink into Downloads =="
mkdir -p "$DL_TREE/config/hypr"
cp "$REPO/config/hypr/hyprland.lua" "$DL_TREE/config/hypr/hyprland.lua"
rm -f "$SYS_FIX/config/hypr/hyprland.lua"
ln -s "$DL_TREE/config/hypr/hyprland.lua" "$SYS_FIX/config/hypr/hyprland.lua"
printf '%s\n' "$DL_TREE" > "$HOME_FIX/.config/veltrix/.dev"
mkdir -p "$DL_TREE/ui/shell"; touch "$DL_TREE/ui/shell/app.ts"
out="$(run_doctor)"; rc=$?
[ "$rc" -ne 0 ]; check "doctor flags Downloads symlink even while it resolves" $?
contains "$out" "symlinks into a deletable tree"; check "doctor explains the deletable-tree risk" $?
contains "$out" "note: .dev points into a deletable tree"; check "doctor notes .dev in Downloads" $?

echo "== sandbox: documented rollback restores a doctor-clean tree =="
# install.sh snapshots /usr/share/veltrix{,-kit} to
# \$VELTRIX_BACKUP_ROOT/veltrix-backup-<ts>/ before §4 and prints the path;
# rollback = cp -a the snapshot back. Simulate that exact procedure.
rm -f "$SYS_FIX/config/hypr/hyprland.lua"
install -Dm644 "$REPO/config/hypr/hyprland.lua" "$SYS_FIX/config/hypr/hyprland.lua"
rm -f "$HOME_FIX/.config/veltrix/.dev"
BACKUP="$WORK/veltrix-backup-fixture"
cp -a "$SYS_FIX" "$BACKUP"
# Break it again (bad install), then roll back.
rm -rf "$SYS_FIX/ui" "$SYS_FIX/config"
ln -s "$DL_TREE/config/hypr/hyprland.lua" "$WORK/evil.lua"
mkdir -p "$SYS_FIX/config/hypr"; mv "$WORK/evil.lua" "$SYS_FIX/config/hypr/hyprland.lua"
rm -rf "$SYS_FIX"; cp -a "$BACKUP" "$SYS_FIX"
out="$(run_doctor)"; rc=$?
[ "$rc" -eq 0 ]; check "rollback snapshot restores doctor-clean install" $?
[ -f "$SYS_FIX/config/hypr/hyprland.lua" ] && [ ! -L "$SYS_FIX/config/hypr/hyprland.lua" ]
check "rolled-back config is a real file" $?

echo
if [ "$failures" -gt 0 ]; then
    echo "install-symlink-check: FAIL — $failures check(s) failed"
    exit 1
fi
echo "install-symlink-check: PASS — deleted Downloads tree can no longer brick login"
exit 0
