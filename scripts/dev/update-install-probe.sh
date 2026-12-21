#!/usr/bin/env bash
# update-install-probe — harness test for install.sh's atomic tree
# replacement + backup machinery (A4) and marker writes (A1).
#
# Extracts the real functions from install.sh (fix_tree_perms through
# recover_incomplete_install) and runs them against temp trees with a
# stub sudo that just execs. No real /usr path is touched: backup and
# recovery take tree/dest-root arguments for exactly this probe.
# Exit 0 = all pass.
#
# Usage: ./scripts/dev/update-install-probe.sh
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
T="$(mktemp -d /tmp/veltrix-install-probe.XXXXXX)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

# Fixture backups are runner-owned; install.sh only touches root-owned
# ones (red-team). Fake the ownership stat so the probe exercises the
# real prune/recover paths unprivileged (CI runs it without sudo).
sudo() {
    if [ "${1:-}" = stat ]; then echo 0; return 0; fi
    "$@"
}
export VELTRIX_BACKUP_ROOT="$T/backups"
mkdir -p "$VELTRIX_BACKUP_ROOT"
# Extract the real function block from install.sh.
sed -n '/^# Normalize a just-copied system tree/,/^# Create the build cache/p' \
    "$REPO/install.sh" | sed '$d' > "$T/functions.sh"
grep -q '^sync_tree()' "$T/functions.sh" || fail "could not extract sync_tree from install.sh"
grep -q '^make_install_backup()' "$T/functions.sh" || fail "could not extract make_install_backup"
# shellcheck disable=SC1091
source "$T/functions.sh"

# ── 1. sync_tree swaps atomically, orphans gone, no leftovers ────────────────
mkdir -p "$T/src/sub" "$T/dest/sub"
printf 'new\n' > "$T/src/file.txt"
printf 'new-sub\n' > "$T/src/sub/file.txt"
printf 'old\n' > "$T/dest/file.txt"
printf 'orphan\n' > "$T/dest/orphan.txt"
sync_tree "$T/src" "$T/dest" || fail "sync_tree failed"
[ "$(cat "$T/dest/file.txt")" = "new" ] || fail "sync_tree did not land new content"
[ "$(cat "$T/dest/sub/file.txt")" = "new-sub" ] || fail "sync_tree did not land sub content"
[ ! -e "$T/dest/orphan.txt" ] || fail "sync_tree left an orphan"
ls -d "$T"/dest.veltrix-* >/dev/null 2>&1 && fail "sync_tree left staging/old siblings" || true
pass "sync_tree: atomic swap, orphans removed, no leftovers"

# ── 2. Interrupted swap recovery restores the old tree ───────────────────────
mkdir -p "$T/dest2.veltrix-old-123"
printf 'old-tree\n' > "$T/dest2.veltrix-old-123/file.txt"
_recover_swapped_tree "$T/dest2" || fail "_recover_swapped_tree failed"
[ "$(cat "$T/dest2/file.txt")" = "old-tree" ] || fail "recovery did not restore the old tree"
pass "interrupted swap: old tree restored"

# ── 3. write_marker_file never writes through a symlink ──────────────────────
mkdir -p "$T/config"
printf 'victim-original\n' > "$T/victim.txt"
ln -s "$T/victim.txt" "$T/config/.dev"
write_marker_file "$T/config/.dev" "/some/tree" || fail "write_marker_file failed"
[ "$(cat "$T/victim.txt")" = "victim-original" ] || fail "marker write went through the symlink"
[ ! -L "$T/config/.dev" ] && [ "$(cat "$T/config/.dev")" = "/some/tree" ] \
    || fail "marker not replaced with a regular file"
pass "marker write replaces symlink, victim untouched"

# ── 4. Backup: success marks incomplete; failure is reported ─────────────────
mkdir -p "$T/share/veltrix" "$T/share/veltrix-kit"
printf 'desktop\n' > "$T/share/veltrix/VERSION"
printf 'kit\n' > "$T/share/veltrix-kit/kit.css"
make_install_backup "$T/share/veltrix" "$T/share/veltrix-kit" \
    || fail "make_install_backup failed on good trees"
[ "$_backup_made" = yes ] || fail "backup not marked made"
[ -f "$_backup_dir/.incomplete" ] || fail "backup has no .incomplete marker"
[ "$(cat "$_backup_dir/veltrix/VERSION")" = "desktop" ] || fail "backup content wrong"
CASE4_BACKUP="$_backup_dir"
pass "backup snapshots trees with .incomplete marker"
# A symlinked tree must fail the backup (caller aborts the install).
ln -s "$T/share/veltrix" "$T/share/linktree"
if make_install_backup "$T/share/linktree" 2>/dev/null; then
    fail "backup through a symlink succeeded"
fi
pass "backup failure is reported (install aborts on it)"

# ── 5. Prune keeps two newest, never deletes through symlinks ────────────────
for n in 1 2 3 4; do
    mkdir -p "$VELTRIX_BACKUP_ROOT/veltrix-backup-2026010$n-000000-aaaa"
    touch -d "2026-01-0$n" "$VELTRIX_BACKUP_ROOT/veltrix-backup-2026010$n-000000-aaaa"
done
ln -s "$T/victim.txt" "$VELTRIX_BACKUP_ROOT/veltrix-backup-20260105-000000-link"
prune_old_backups
remaining="$(ls -d "$VELTRIX_BACKUP_ROOT"/veltrix-backup-* | wc -l)"
# Two newest real backups + the symlink (left alone) may remain; the
# backup from case 4 also counts, so assert the oldest fixture is gone
# and the symlink/victim survive.
[ ! -e "$VELTRIX_BACKUP_ROOT/veltrix-backup-20260101-000000-aaaa" ] \
    || fail "prune kept the oldest backup"
[ -L "$VELTRIX_BACKUP_ROOT/veltrix-backup-20260105-000000-link" ] \
    || fail "prune deleted through a symlink"
[ "$(cat "$T/victim.txt")" = "victim-original" ] || fail "prune touched the victim"
pass "prune keeps newest backups, symlink untouched (remaining=$remaining)"

# ── 6. Incomplete-install recovery restores the previous trees ───────────────
mkdir -p "$T/share2/veltrix"
printf 'partial-new\n' > "$T/share2/veltrix/VERSION"
# $_backup_dir from case 4 still carries .incomplete (unless pruned —
# it was the newest, so it survived).
_backup_dir="$CASE4_BACKUP"
[ -f "$_backup_dir/.incomplete" ] || fail "case-4 backup was pruned unexpectedly"
recover_incomplete_install "$T/share2" || fail "recover_incomplete_install failed"
[ "$(cat "$T/share2/veltrix/VERSION")" = "desktop" ] \
    || fail "recovery did not restore the previous tree"
[ ! -f "$_backup_dir/.incomplete" ] || fail "recovery left the .incomplete marker"
pass "incomplete install recovered from backup"

# ── 7. Call-site ordering: prune only after success ──────────────────────────
setup_line="$(grep -n '^bash /usr/bin/veltrix-setup' "$REPO/install.sh" | head -1 | cut -d: -f1)"
prune_line="$(grep -n '^prune_old_backups ||' "$REPO/install.sh" | head -1 | cut -d: -f1)"
[ -n "$setup_line" ] && [ -n "$prune_line" ] && [ "$prune_line" -gt "$setup_line" ] \
    || fail "prune_old_backups is not after the successful setup step"
grep -q 'make_install_backup ||' "$REPO/install.sh" \
    || fail "backup failure does not abort at the call site"
pass "prune runs only after success; backup failure aborts"

echo "update-install-probe: ALL PASS"
