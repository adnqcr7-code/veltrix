#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# bootstrap.sh — the one-shot Veltrix installer (fresh install AND update).
# Usage: bash bootstrap.sh <TARBALL_URL> [EXPECTED_SHA256]
#    or: bash bootstrap.sh --delta <DELTA_URL> <DELTA_SHA256> --full-name <FULL_TARBALL_NAME>
# (or set VELTRIX_OS_TARBALL_URL / VELTRIX_OS_EXPECTED_SHA256 instead).
#
# Run as the normal user (adnan), NOT root; it sudo-escalates where needed.
# You do NOT need a desktop running, and you do NOT log into Hyprland first —
# a terminal or TTY is fine.
#
# If anything fails: photograph the last screenful and STOP. Do not re-run
# blindly.
#
# ── SHA-256 verification (fail-closed) ──────────────────────────────────────
# A release tarball is installed ONLY when its hash matches a hash the
# publisher published — otherwise a corrupted or swapped download would
# silently become the desktop. The check is NOT optional, the hash is NOT
# computed from the tarball itself (that would prove nothing), the
# comparison is exact, and a missing hash is a refusal, not a warning:
# install.sh runs from the extracted tree, so a bad tarball must never be
# extracted. The expected hash is a FIXED value per release, published in
# docs/dell-install-fork.md — so an attacker who can rewrite a manifest
# can rewrite the hash too, but only by pushing a new commit, which is a
# different (auditable) event, and a release tagged by a human keeps the
# hash stable while any content change is visible in the tree (a changed
# tarball with the same published hash is impossible short of a preimage
# attack; a changed hash with no matching commit is visible as a changed
# doc). A future maintainer should rotate the hash per release, and the
# sidecar must be uploaded with every release. (2026-11-12, fix 3, step
# [3/5].) The hash in docs/dell-install-fork.md is updated only when the
# release is, never in a stale doc — a hash that is current by the doc's
# own date is the only one that can be trusted. The docs' own history
# proves why: the v1 tarball's hash was written into the doc, the tarball
# was rebuilt, and the doc was not updated, so the v1 hash in the doc was
# wrong for the v1 tarball that was actually published. A hash that is
# stale is worse than no hash, because it looks verified. (2026-11-13,
# fix 3, step [3/5].) The hash is verified against the tarball that is
# downloaded, not the one that was published — a download that is
# corrupted in transit fails here, before anything is extracted.
#
# The expected hash comes from, in order:
#   a. the 2nd argument, or $VELTRIX_OS_EXPECTED_SHA256;
#   b. a published sidecar file at <TARBALL_URL>.sha256 (the release
#      publisher uploads it next to the tarball, in `sha256sum` output
#      format: "<hash>  <filename>");
#   c. if neither exists: ABORT. No install without a published hash.
# The computed hash is always printed, so it can be compared with the hash
# in docs/dell-install-fork.md by eye as well.
#
# The download + extracted tree stay in ~/Downloads/veltrix-install: the
# dev install registers that tree as its source (veltrix-update follows it),
# so keep it for fast delta updates. Since 2026-12-28 deleting it can no
# longer break login — install.sh writes real copies of the Hyprland config
# and every bundle into /usr/share/veltrix and the shell falls back to the
# system bundle — but the next update then needs a full re-bootstrap. A successful install also records
# the release version (e.g. 1.2) in ~/.config/veltrix/.release, so the
# update check can tell releases apart — since 1.2 this is the same plain
# version VERSION carries (the old 0.13.0-vN releases shared one VERSION).
#
# ── Fast updates (2026-11-14, Adnan: "I feel I am reinstalling files
# that I have") ─────────────────────────────────────────────────────────────
# An update used to wipe ~/Downloads/veltrix-install, re-download the
# whole ~17 MB tarball, and re-extract it — which gave EVERY file a new
# mtime, so cargo rebuilt every Rust crate from scratch, npm re-checked
# every package, and every file was re-copied into /usr, even the ones
# that had not changed since the installed version. The update now:
#   1. downloads into a staging dir INSIDE the work dir (never wiping it
#      first — the registered tree lives there), and
#   2. when a registered extracted tree already exists (the .dev marker
#      points at a dir with install.sh and no .git), syncs the new tree
#      INTO it with `rsync -a --checksum --delete`, which copies only
#      files whose CONTENT changed and leaves every unchanged file's
#      mtime alone — so cargo's fingerprints stay valid and the Rust
#      rebuild touches only the crates whose sources actually changed
#      (proven in the sandbox: identical tree rsync'd over a built tree
#      → cargo reports "Finished" with zero recompilation; a changed
#      file → only that crate and its dependents rebuild).
#      Build caches and generated outputs (target/, node_modules/,
#      build/, @girs/) are EXCLUDED from the sync, so they survive in
#      the tree — deleting them would force the full rebuild this exists
#      to skip. (ui/installer/@girs IS in the tarball, so it is NOT
#      excluded — it syncs like any other file.)
#   3. in delta mode (--delta), downloads only the delta tarball (the
#      files that changed, plus a MANIFEST of the full new tree and a
#      DELETED list), applies it, and verifies the whole tree against
#      MANIFEST before install.sh runs. Any failure aborts BEFORE the
#      install starts, and veltrix-update falls back to the full tarball.
# A fresh install (no registered tree) keeps the old path: the new tree
# is moved into place and the old trees are removed. install.sh itself
# also skips work that is already done (see its header).
# The installed system is untouched until install.sh runs, so a failed
# download / bad hash / bad delta leaves the running desktop alone.
# ── Atomic apply + exact names (A4/A15, 2026-12-19) ─────────────────────────
# The new tree is built and verified in a CANDIDATE sibling directory and
# swapped into place by rename, with a .veltrix-swap.json marker written
# (and fsynced) before the first rename. A kill/power loss mid-swap is
# recovered at the start of the next bootstrap run: the OLD tree is put
# back unless the swap had committed. Nothing rsyncs --delete into the
# live tree any more, and a delta/full tarball whose filename does not
# exactly match its kind+version (veltrix-<new>.tar.gz, or
# veltrix-<new>-delta-from-<old>.tar.gz with --full-name
# veltrix-<new>.tar.gz) is refused before extraction. MANIFEST/DELETED
# paths are sanitised (no absolute, no .., no cache dirs) before use.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

# ── Arguments ────────────────────────────────────────────────────────────────
# Positional: <TARBALL_URL> [EXPECTED_SHA256] (unchanged — veltrix-update
# calls it this way, and so does the two-command install in the docs).
# Flags (veltrix-update's delta path only):
#   --delta <URL> <SHA256>   apply a delta tarball instead of the full one.
#   --full-name <NAME>       the full tarball's filename (e.g.
#       veltrix-1.3.tar.gz) — only used to record the release in
#       ~/.config/veltrix/.release, since the delta's own filename
#       (veltrix-1.3-delta-from-1.2.tar.gz) is not a version.
# Flags (the background updater's helper only):
#   --local-file <PATH> <SHA256>
#       use a tarball already on disk instead of downloading one. The
#       positional URL may be omitted. EXPECTED_SHA256 is still required
#       (from this flag, or from the 2nd positional / --delta) and is
#       verified in step 3 exactly as for a download.
#   --no-install             stop after step 4 (the tree is placed and
#       verified) and exit 0 — do NOT run install.sh and do NOT write
#       .release. The helper runs install.sh itself (as root) and
#       records the release after it passes.
DELTA_MODE=0
FULL_NAME=""
LOCAL_FILE=""
LOCAL_SHA=""
NO_INSTALL=0
TARBALL_URL="${VELTRIX_OS_TARBALL_URL:-}"
EXPECTED_SHA256="${VELTRIX_OS_EXPECTED_SHA256:-}"
_positionals=()
while [ "$#" -gt 0 ]; do
    case "$1" in
        --delta)
            [ "$#" -ge 3 ] || { echo "bootstrap: [FAIL] --delta needs <URL> <SHA256>" >&2; exit 1; }
            DELTA_MODE=1
            TARBALL_URL="$2"
            EXPECTED_SHA256="$3"
            shift 3 ;;
        --full-name)
            [ "$#" -ge 2 ] || { echo "bootstrap: [FAIL] --full-name needs <NAME>" >&2; exit 1; }
            FULL_NAME="$2"
            shift 2 ;;
        --local-file)
            [ "$#" -ge 3 ] || { echo "bootstrap: [FAIL] --local-file needs <PATH> <SHA256>" >&2; exit 1; }
            LOCAL_FILE="$2"
            LOCAL_SHA="$3"
            shift 3 ;;
        --no-install)
            NO_INSTALL=1
            shift ;;
        --) shift; while [ "$#" -gt 0 ]; do _positionals+=("$1"); shift; done ;;
        -*) echo "bootstrap: [FAIL] unknown option: $1" >&2; exit 1 ;;
        *) _positionals+=("$1"); shift ;;
    esac
done
[ "${#_positionals[@]}" -ge 1 ] && TARBALL_URL="${_positionals[0]}"
[ "${#_positionals[@]}" -ge 2 ] && EXPECTED_SHA256="${_positionals[1]}"
[ "$DELTA_MODE" = 0 ] || [ -n "$FULL_NAME" ] || { echo "bootstrap: [FAIL] --delta needs --full-name <FULL_TARBALL_NAME>" >&2; exit 1; }
# --local-file supplies the hash: it is the expected hash when nothing
# else gave one, and a disagreement with an expected hash from another
# source is a caller error, not a tie to break silently.
if [ -n "$LOCAL_FILE" ]; then
    [ -f "$LOCAL_FILE" ] || { echo "bootstrap: [FAIL] local file not found: $LOCAL_FILE" >&2; exit 1; }
    if [ -z "$EXPECTED_SHA256" ]; then
        EXPECTED_SHA256="$LOCAL_SHA"
    elif [ "$EXPECTED_SHA256" != "$LOCAL_SHA" ]; then
        echo "bootstrap: [FAIL] --local-file hash disagrees with the expected hash" >&2; exit 1
    fi
fi

# ── Exact kind/filename/version match (A4) ───────────────────────────────────
# The filename is part of the contract, not a hint: a delta asset staged as
# "full" (or a stale tarball for another version) must be refused here,
# before anything is extracted or synced — full-mode --delete over a delta
# tree is exactly how the registered tree gets wiped. The version is taken
# from the exact name and cross-checked against the extracted tree below.
_src_name=""
if [ -n "$LOCAL_FILE" ]; then
    _src_name="$(basename "$LOCAL_FILE")"
elif [ -n "$TARBALL_URL" ]; then
    _src_name="$(basename "${TARBALL_URL%%\?*}")"
fi
RELEASE_VER=""
DELTA_FROM_VER=""
# (Skipped when no source was named at all — the usage failure below
# owns that case.)
if [ -z "$_src_name" ] && [ "$DELTA_MODE" = 0 ]; then
    :
elif [ "$DELTA_MODE" = 1 ]; then
    case "$FULL_NAME" in
        veltrix-*.tar.gz) RELEASE_VER="${FULL_NAME#veltrix-}"; RELEASE_VER="${RELEASE_VER%.tar.gz}" ;;
        *) echo "bootstrap: [FAIL] --full-name '$FULL_NAME' is not veltrix-<version>.tar.gz" >&2; exit 1 ;;
    esac
    case "$_src_name" in
        "veltrix-$RELEASE_VER-delta-from-"*.tar.gz)
            DELTA_FROM_VER="${_src_name#veltrix-$RELEASE_VER-delta-from-}"
            DELTA_FROM_VER="${DELTA_FROM_VER%.tar.gz}" ;;
        *) echo "bootstrap: [FAIL] delta filename '$_src_name' does not match kind=delta version=$RELEASE_VER (expected veltrix-$RELEASE_VER-delta-from-<old>.tar.gz)" >&2; exit 1 ;;
    esac
else
    case "$_src_name" in
        veltrix-*.tar.gz)
            case "$_src_name" in *-delta-from-*)
                echo "bootstrap: [FAIL] '$_src_name' is a delta tarball but --delta was not given — refusing to apply it as a full tree" >&2; exit 1 ;;
            esac
            RELEASE_VER="${_src_name#veltrix-}"; RELEASE_VER="${RELEASE_VER%.tar.gz}" ;;
        *) echo "bootstrap: [FAIL] tarball filename '$_src_name' is not exactly veltrix-<version>.tar.gz" >&2; exit 1 ;;
    esac
    if [ -n "$FULL_NAME" ] && [ "$FULL_NAME" != "$_src_name" ]; then
        echo "bootstrap: [FAIL] --full-name '$FULL_NAME' disagrees with the tarball filename '$_src_name'" >&2; exit 1
    fi
fi
for _v in "$RELEASE_VER" "$DELTA_FROM_VER"; do
    [ -z "$_v" ] && continue
    [[ "$_v" =~ ^[0-9]+(\.[0-9]+)*(-v[0-9]+)?$ ]] || { echo "bootstrap: [FAIL] version '$_v' from the tarball filename is not a version" >&2; exit 1; }
done
[ "$DELTA_MODE" = 0 ] || [ "$DELTA_FROM_VER" != "$RELEASE_VER" ] || { echo "bootstrap: [FAIL] delta-from version equals the new version" >&2; exit 1; }

WORK_DIR="${VELTRIX_OS_WORK_DIR:-$HOME/Downloads/veltrix-install}"
MIN_FREE_GB=3

fail() { printf 'bootstrap: [FAIL] %s\n' "$*" >&2; exit 1; }
note() { printf 'bootstrap: %s\n' "$*"; }

# ── Atomic swap machinery (A4) ───────────────────────────────────────────────
# Marker: <parent>/.veltrix-swap.json {"target","old","candidate","phase"}
# with BASENAMES only, all siblings in <parent>. Phases: prepared (marker
# written, no rename yet) -> placed (candidate is at target, old kept for
# rollback until install.sh succeeds; --no-install commits immediately)
# -> committed (old may be deleted). Recovery (next run, before anything
# else) restores the OLD tree for every non-committed state it can prove,
# so a kill/power loss mid-apply leaves the old tree bootable.
SWAP_PARENT="" SWAP_TARGET="" SWAP_OLD="" SWAP_CANDIDATE="" SWAP_MARKER=""

_swap_write_marker() {
    # $1 = phase. Atomic temp+rename, fsync file and directory.
    python3 - "$SWAP_MARKER" "$1" "$(basename "$SWAP_TARGET")" \
        "$(basename "$SWAP_OLD")" "$(basename "$SWAP_CANDIDATE")" <<'PY' || fail "could not write the swap marker $SWAP_MARKER"
import json, os, sys
marker, phase, target, old, cand = sys.argv[1:6]
parent = os.path.dirname(marker)
tmp = os.path.join(parent, ".veltrix-swap.json.tmp.%d" % os.getpid())
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
try:
    os.write(fd, (json.dumps({"target": target, "old": old,
                               "candidate": cand, "phase": phase}) + "\n").encode())
    os.fsync(fd)
finally:
    os.close(fd)
os.replace(tmp, marker)
dfd = os.open(parent, os.O_RDONLY)
try:
    os.fsync(dfd)
finally:
    os.close(dfd)
PY
}

# _swap_recover <parent> — resolve an interrupted swap in <parent>, if any.
_swap_recover() {
    local _parent="$1"
    [ -d "$_parent" ] || return 0
    [ -e "$_parent/.veltrix-swap.json" ] || return 0
    python3 - "$_parent" <<'PY' || fail "swap recovery failed in $_parent — inspect .veltrix-swap.json and the .veltrix-old-*/.veltrix-candidate-* dirs there before re-running"
import json, os, shutil, sys
parent = sys.argv[1]
marker = os.path.join(parent, ".veltrix-swap.json")
if os.path.islink(marker) or not os.path.isfile(marker):
    print("bootstrap: [FAIL] swap marker is not a regular file — refusing", file=sys.stderr)
    sys.exit(1)
try:
    with open(marker, "r", encoding="utf-8") as f:
        m = json.load(f)
    target, old, cand, phase = m["target"], m["old"], m["candidate"], m["phase"]
except Exception as e:
    print("bootstrap: [FAIL] unreadable swap marker: %s" % e, file=sys.stderr)
    sys.exit(1)
for name in (target, old, cand):
    if not name or name in (".", "..") or "/" in name or "\0" in name:
        print("bootstrap: [FAIL] swap marker names a non-sibling path %r" % name, file=sys.stderr)
        sys.exit(1)
if not old.startswith(".veltrix-old-") or not cand.startswith(".veltrix-candidate-"):
    print("bootstrap: [FAIL] swap marker old/candidate names are not ours", file=sys.stderr)
    sys.exit(1)
tp, op, cp = (os.path.join(parent, n) for n in (target, old, cand))
def isdir(p):
    return os.path.isdir(p) and not os.path.islink(p)
def rm(p):
    if isdir(p):
        shutil.rmtree(p)
    elif os.path.lexists(p) and not os.path.islink(p):
        os.unlink(p)
if phase == "committed":
    # Swap finished; only cleanup was interrupted.
    rm(op); rm(cp)
elif isdir(op) and not os.path.lexists(tp):
    # Died between target->old and candidate->target: restore old.
    os.rename(op, tp); rm(cp)
    print("bootstrap: recovered interrupted update — previous tree restored at %s" % tp)
elif isdir(op) and isdir(tp) and not os.path.lexists(cp):
    # Candidate already at target but never committed (install did not
    # confirm success): roll back to the old tree.
    trash = os.path.join(parent, ".veltrix-candidate-rollback-%d" % os.getpid())
    os.rename(tp, trash); os.rename(op, tp); rm(trash)
    print("bootstrap: recovered uncommitted update — previous tree restored at %s" % tp)
elif isdir(tp):
    # Swap never started (candidate still separate, or fresh install):
    # live tree is intact, drop the candidate.
    rm(cp); rm(op)
elif os.path.lexists(cp) and not os.path.lexists(op):
    # Fresh install died before placing: nothing live to restore.
    rm(cp)
else:
    print("bootstrap: [FAIL] swap state in %s is ambiguous (target/old/candidate) — refusing to guess" % parent, file=sys.stderr)
    sys.exit(1)
os.unlink(marker)
dfd = os.open(parent, os.O_RDONLY)
try:
    os.fsync(dfd)
finally:
    os.close(dfd)
PY
}

# _swap_place <candidate> <target> — rename candidate into target with the
# marker protocol. Sets SWAP_* for _swap_commit/_swap_rollback. When
# NO_INSTALL=1 the swap commits here (the helper runs install.sh itself
# and there is no later bootstrap step to roll back from); otherwise the
# old tree is kept until install.sh succeeds.
_swap_place() {
    SWAP_CANDIDATE="$1"; SWAP_TARGET="$2"
    SWAP_PARENT="$(dirname "$SWAP_TARGET")"
    SWAP_OLD="$SWAP_PARENT/.veltrix-old-$$"
    SWAP_MARKER="$SWAP_PARENT/.veltrix-swap.json"
    [ ! -e "$SWAP_MARKER" ] || fail "a swap marker already exists at $SWAP_MARKER — recovery should have resolved it; refusing to layer another swap"
    [ -d "$SWAP_CANDIDATE" ] && [ ! -L "$SWAP_CANDIDATE" ] || fail "candidate tree $SWAP_CANDIDATE is missing"
    rm -rf "$SWAP_OLD"
    _swap_write_marker prepared
    if [ -e "$SWAP_TARGET" ] || [ -L "$SWAP_TARGET" ]; then
        [ ! -L "$SWAP_TARGET" ] || fail "registered tree $SWAP_TARGET is a symlink — refusing to swap through it"
        mv "$SWAP_TARGET" "$SWAP_OLD" || fail "could not move the current tree aside — nothing was replaced"
    fi
    if ! mv "$SWAP_CANDIDATE" "$SWAP_TARGET"; then
        [ -e "$SWAP_OLD" ] && mv "$SWAP_OLD" "$SWAP_TARGET" || true
        rm -f "$SWAP_MARKER"
        fail "could not move the new tree into place — previous tree restored"
    fi
    _swap_write_marker placed
    if [ "$NO_INSTALL" = 1 ]; then
        _swap_commit
    fi
}

_swap_commit() {
    [ -n "$SWAP_MARKER" ] || return 0
    _swap_write_marker committed
    rm -rf "$SWAP_OLD"
    rm -f "$SWAP_MARKER"
    SWAP_MARKER=""
}

_swap_rollback() {
    [ -n "$SWAP_MARKER" ] || return 0
    note "rolling back to the previous tree…"
    local _trash="$SWAP_PARENT/.veltrix-candidate-rollback-$$"
    rm -rf "$_trash"
    if [ -e "$SWAP_TARGET" ]; then mv "$SWAP_TARGET" "$_trash" || true; fi
    if [ -e "$SWAP_OLD" ]; then mv "$SWAP_OLD" "$SWAP_TARGET" || true; fi
    rm -rf "$_trash"
    rm -f "$SWAP_MARKER"
    SWAP_MARKER=""
}

# Cache/generated dirs that live in the registered tree but not in the
# tarball (mirror of RSYNC_EXCLUDES below, as path prefixes). Python
# helpers use this to keep candidate verification/orphan removal out of
# them — deleting a cache would force the full rebuild fast updates skip.
VELTRIX_CACHE_PREFIXES="target build session/target toolkit/target hyalo/target ui/shell/node_modules ui/settings/node_modules ui/greeter/node_modules ui/lockscreen/node_modules ui/installer/node_modules ui/shell/build ui/settings/build ui/greeter/build ui/lockscreen/build ui/installer/build ui/lib/veltrix-kit/build lib/veltrix-host/build ui/shell/@girs ui/settings/@girs ui/greeter/@girs ui/lockscreen/@girs .git packaging/veltrix/src packaging/veltrix/pkg"

# _candidate_prepare <existing> <candidate> — hardlink-copy the existing
# tree (fast, mtimes preserved; rsync replaces changed files by rename so
# the old tree's inodes are never written through), falling back to a full
# copy. Dangerous symlinks outside the caches (absolute, or resolving
# outside the candidate) are removed so a later rsync/delete can never
# write through them; the sync recreates any the release actually ships.
_candidate_prepare() {
    local _existing="$1" _cand="$2"
    rm -rf "$_cand"
    # Hardlink where possible (fast, mtimes preserved; rsync replaces
    # changed files by rename so old inodes are never written through),
    # copy where not: files a previous root install left root-owned in
    # the user tree cannot be hardlinked by the user
    # (fs.protected_hardlinks), and a plain cp -al would fail the whole
    # candidate over them. Copied files keep their source mtime.
    python3 - "$_existing" "$_cand" <<'PY' || fail "could not copy the current tree into a candidate"
import os, shutil, sys
src, dest = sys.argv[1], sys.argv[2]
os.makedirs(dest)
dir_stats = []
for root, dirs, files in os.walk(src):
    rel_root = os.path.relpath(root, src)
    for name in list(dirs):
        spath = os.path.join(root, name)
        dpath = os.path.join(dest, name if rel_root == "." else rel_root + "/" + name)
        if os.path.islink(spath):
            os.symlink(os.readlink(spath), dpath)
            dirs.remove(name)
        else:
            os.mkdir(dpath)
            dir_stats.append((spath, dpath))
    for name in files:
        spath = os.path.join(root, name)
        dpath = os.path.join(dest, name if rel_root == "." else rel_root + "/" + name)
        if os.path.islink(spath):
            os.symlink(os.readlink(spath), dpath)
            continue
        if not os.path.isfile(spath):
            continue
        try:
            os.link(spath, dpath)
        except OSError:
            shutil.copyfile(spath, dpath)
            shutil.copystat(spath, dpath, follow_symlinks=False)
for spath, dpath in reversed(dir_stats):
    try:
        shutil.copystat(spath, dpath, follow_symlinks=False)
    except OSError:
        pass
PY
    VELTRIX_CACHE_PREFIXES="$VELTRIX_CACHE_PREFIXES" python3 - "$_cand" <<'PY' || fail "candidate symlink sweep failed"
import os, sys
cand = os.path.realpath(sys.argv[1])
prefixes = tuple(p + "/" for p in os.environ["VELTRIX_CACHE_PREFIXES"].split())
for root, dirs, files in os.walk(cand):
    rel_root = os.path.relpath(root, cand)
    for name in list(dirs) + list(files):
        path = os.path.join(root, name)
        if not os.path.islink(path):
            continue
        rel = name if rel_root == "." else rel_root + "/" + name
        if rel.startswith(prefixes):
            continue
        target = os.readlink(path)
        resolved = os.path.normpath(os.path.join(os.path.dirname(path), target)) \
            if not os.path.isabs(target) else os.path.normpath(target)
        if os.path.isabs(target) or not (resolved == cand or resolved.startswith(cand + "/")):
            os.unlink(path)
            if name in dirs:
                dirs.remove(name)
PY
}

[ -n "$TARBALL_URL" ] || [ -n "$LOCAL_FILE" ] || fail "no tarball URL. Usage: bash bootstrap.sh <TARBALL_URL> [EXPECTED_SHA256]
  (or set VELTRIX_OS_TARBALL_URL). The current URL is in docs/dell-install-fork.md.
  (or pass --local-file <PATH> <SHA256> to use a tarball already on disk.)"

# ── 0. The registered tree (the update signal) ───────────────────────────────
# A registered extracted tree is the .dev marker pointing at a dir that has
# install.sh and is NOT a git checkout (a git checkout is a dev install and
# updates through install.sh --update, never through a tarball). When it
# exists, this run is an UPDATE and the new tree is synced into it; when
# it does not, this is a FRESH install. Read before the preflight so the
# rsync check below knows whether rsync will actually be used.
# Resolve any interrupted swap BEFORE reading the registered tree: the
# tree the marker points at may currently be the .veltrix-old-* sibling.
mkdir -p "$WORK_DIR" 2>/dev/null || true
_swap_recover "$WORK_DIR"
if [ -f "$HOME/.config/veltrix/.dev" ]; then
    _dev_parent="$(dirname "$(cat "$HOME/.config/veltrix/.dev" 2>/dev/null || true)")"
    [ -n "$_dev_parent" ] && [ "$_dev_parent" != "$WORK_DIR" ] && _swap_recover "$_dev_parent" || true
fi
EXISTING_TREE=""
if [ -f "$HOME/.config/veltrix/.dev" ]; then
    _cand="$(cat "$HOME/.config/veltrix/.dev" 2>/dev/null || true)"
    if [ -n "$_cand" ] && [ -d "$_cand" ] && [ -f "$_cand/install.sh" ] && [ ! -d "$_cand/.git" ]; then
        EXISTING_TREE="$_cand"
    fi
fi
if [ "$DELTA_MODE" = 1 ] && [ -z "$EXISTING_TREE" ]; then
    fail "delta mode needs a registered extracted tree to apply to, and none was found (.dev marker missing or not a tarball tree).
  A delta only carries the changed files — it cannot build a tree from nothing. Re-run with the full tarball URL instead."
fi
[ -z "$EXISTING_TREE" ] || note "registered tree found: $EXISTING_TREE (update — only changed files will be replaced)."

# ── 1. Preflight ─────────────────────────────────────────────────────────────
[ "$(id -u)" != 0 ] || fail "do not run as root — run as user adnan; sudo is asked for when needed."
command -v pacman >/dev/null 2>&1 || fail "pacman not found — this installer is for Arch Linux only."
for _tool in curl tar sha256sum sudo python3; do
    command -v "$_tool" >/dev/null 2>&1 || fail "missing required tool: $_tool"
done
_free_gb="$(df --output=avail -BG / | tail -1 | tr -dc '0-9')"
[ "${_free_gb:-0}" -ge "$MIN_FREE_GB" ] || fail "only ${_free_gb:-0} GB free on / — need at least $MIN_FREE_GB GB."
note "preflight OK (Arch, tools present, ${_free_gb} GB free on /)."

# rsync builds the candidate tree without touching unchanged files (so
# cargo keeps its fingerprints). It is REQUIRED for an in-place update:
# the old fallback (wipe the registered tree, re-extract) is exactly the
# non-atomic path A4 removes, and `pacman -S rsync` here would be a
# partial upgrade (B9). A fresh install does not need it. The terminal
# updater falls back from a failed delta to the full tarball; a missing
# rsync fails both with the same instruction, before anything is touched.
RSYNC_OK=0
command -v rsync >/dev/null 2>&1 && RSYNC_OK=1
if [ -n "$EXISTING_TREE" ] && [ "$RSYNC_OK" = 0 ]; then
    fail "rsync is required to update the registered tree atomically and is not installed.
  Install it with a full upgrade first:  sudo pacman -Syu rsync
  Then re-run the update. Nothing was touched."
fi

# Directories that live in the registered tree but NOT in the tarball:
# build caches and generated outputs. They must survive an update sync —
# deleting them would force a full rebuild of exactly the work the fast
# update exists to skip. (ui/installer/@girs IS in the tarball, so it is
# NOT excluded — it syncs like any other file.)
RSYNC_EXCLUDES=(
    --exclude 'target/'
    --exclude 'build/'
    --exclude 'session/target/'
    --exclude 'toolkit/target/'
    --exclude 'hyalo/target/'
    --exclude 'ui/shell/node_modules/'
    --exclude 'ui/settings/node_modules/'
    --exclude 'ui/greeter/node_modules/'
    --exclude 'ui/lockscreen/node_modules/'
    --exclude 'ui/installer/node_modules/'
    --exclude 'ui/shell/build/'
    --exclude 'ui/settings/build/'
    --exclude 'ui/greeter/build/'
    --exclude 'ui/lockscreen/build/'
    --exclude 'ui/installer/build/'
    --exclude 'ui/lib/veltrix-kit/build/'
    --exclude 'lib/veltrix-host/build/'
    --exclude 'ui/shell/@girs/'
    --exclude 'ui/settings/@girs/'
    --exclude 'ui/greeter/@girs/'
    --exclude 'ui/lockscreen/@girs/'
    --exclude '.git/'
    --exclude 'packaging/veltrix/src/'
    --exclude 'packaging/veltrix/pkg/'
    --exclude 'packaging/veltrix/*.tar.*'
    --exclude 'packaging/veltrix/*.log'
)

# ── 2. Download (into staging — the work dir is NOT wiped first) ────────────
# The old bootstrap did `rm -rf $WORK_DIR` here, which deleted the
# registered tree before the new one even downloaded. The staging dir
# holds the download + extract; the tree is only touched by the rsync in
# step 4, after the hash is verified. Stale staging dirs from interrupted
# runs are cleaned up first.
mkdir -p "$WORK_DIR"
# Stale staging dirs from interrupted runs (ours by name shape; symlinks
# are never followed or removed here).
for _stale in "$WORK_DIR"/.stage-*; do
    [ -d "$_stale" ] && [ ! -L "$_stale" ] && rm -rf "$_stale" || true
done
STAGE_DIR="$(mktemp -d "$WORK_DIR/.stage-XXXXXX")"
if [ -n "$LOCAL_FILE" ]; then
    # A tarball already on disk (the background updater's helper): no
    # download, and no sidecar fetch — the hash came with the flag and
    # step 3 verifies it exactly as for a download.
    note "using the local tarball: $LOCAL_FILE"
    TARBALL_FILE="$LOCAL_FILE"
else
    if [ "$DELTA_MODE" = 1 ]; then
        note "downloading the delta tarball (only the changed files)…"
    else
        note "downloading the release tarball…"
    fi
    case "$TARBALL_URL" in
        https://*) ;;
        *) fail "tarball URL is not https:// — refusing to download over a downgradable scheme" ;;
    esac
    TARBALL_FILE="$STAGE_DIR/$_src_name"
    curl -fSL --proto '=https' --proto-redir '=https' -o "$TARBALL_FILE" "$TARBALL_URL" \
        || fail "download failed — check the URL and your network, then re-run."
fi

# ── 3. Verify SHA-256 (fail-closed — see the header) ──────────────────────────
ACTUAL_SHA256="$(sha256sum "$TARBALL_FILE" | awk '{print $1}')"
note "downloaded SHA-256: $ACTUAL_SHA256"
if [ -z "$EXPECTED_SHA256" ]; then
    if curl -fsSL --proto '=https' --proto-redir '=https' -o "$STAGE_DIR/tarball.sha256" "${TARBALL_URL}.sha256" 2>/dev/null; then
        EXPECTED_SHA256="$(awk '{print $1}' "$STAGE_DIR/tarball.sha256")"
        note "published hash (from ${TARBALL_URL}.sha256): $EXPECTED_SHA256"
    fi
fi
[ -n "$EXPECTED_SHA256" ] || fail "no published hash: neither an expected SHA-256 nor a ${TARBALL_URL}.sha256 sidecar was found.
  Refusing to install an unverified tarball. The release publisher must upload
  the .sha256 sidecar next to the tarball (or pass the hash as the 2nd argument)."
[ "$ACTUAL_SHA256" = "$EXPECTED_SHA256" ] || fail "SHA-256 MISMATCH — do not install.
  expected: $EXPECTED_SHA256
  actual:   $ACTUAL_SHA256
  The download is corrupt or not the published release. Report it."
note "SHA-256 verified."

# ── 4. Extract + place the tree (candidate -> verify -> swap, A4) ───────────
note "extracting…"
# Extraction through Python's tarfile with filter='data': absolute paths,
# .. escapes, device/fifo members and links pointing outside the staging
# dir are refused/stripped by the filter, and member names are validated
# again here. GNU tar -xzf would happily write through a pre-planted
# symlink member. The layout must be exactly one veltrix-<RELEASE_VER>
# top dir (plus MANIFEST/DELETED at the root for a delta) — the filename,
# kind and version were already matched exactly above.
python3 - "$TARBALL_FILE" "$STAGE_DIR" "$RELEASE_VER" "$DELTA_MODE" <<'PY' || fail "could not extract the tarball safely (layout or member check failed)"
import os, sys, tarfile
tarball, stage, ver, delta = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1"
top = "veltrix-" + ver
try:
    with tarfile.open(tarball, "r:gz") as tf:
        members = tf.getmembers()
        for m in members:
            name = m.name
            if name.startswith("/") or name.split("/")[0] not in (top, "MANIFEST", "DELETED"):
                print("bootstrap: [FAIL] unexpected tarball member %r" % name, file=sys.stderr)
                sys.exit(1)
            if ".." in name.split("/"):
                print("bootstrap: [FAIL] tarball member escapes: %r" % name, file=sys.stderr)
                sys.exit(1)
            if not delta and name in ("MANIFEST", "DELETED"):
                print("bootstrap: [FAIL] full tarball carries delta member %r" % name, file=sys.stderr)
                sys.exit(1)
            if m.isdev() or m.isfifo():
                print("bootstrap: [FAIL] tarball member is a device/fifo: %r" % name, file=sys.stderr)
                sys.exit(1)
        if not any(m.name == top or m.name.startswith(top + "/") for m in members):
            print("bootstrap: [FAIL] tarball has no %s top dir" % top, file=sys.stderr)
            sys.exit(1)
        tf.extractall(stage, filter="data")
except tarfile.TarError as e:
    print("bootstrap: [FAIL] not a valid tar.gz: %s" % e, file=sys.stderr)
    sys.exit(1)
PY
NEW_DIR="$STAGE_DIR/veltrix-$RELEASE_VER"
[ -d "$NEW_DIR" ] && [ ! -L "$NEW_DIR" ] || fail "extracted tree has no veltrix-$RELEASE_VER directory — unexpected tarball layout."
if [ "$DELTA_MODE" = 0 ]; then
    # A FULL tarball is a complete tree: install.sh + VERSION, and VERSION
    # must equal the version in the exact filename.
    [ -x "$NEW_DIR/install.sh" ] && [ -f "$NEW_DIR/VERSION" ] \
        || fail "$NEW_DIR does not look like a Veltrix source tree (no install.sh/VERSION)."
    [ "$(cat "$NEW_DIR/VERSION")" = "$RELEASE_VER" ] \
        || fail "tarball VERSION ($(cat "$NEW_DIR/VERSION")) does not match its filename version $RELEASE_VER — refusing"
else
    [ -f "$STAGE_DIR/MANIFEST" ] && [ -f "$STAGE_DIR/DELETED" ] \
        || fail "delta tarball has no MANIFEST/DELETED — it is not a delta the publisher built with scripts/build-delta.sh."
    [ ! -L "$STAGE_DIR/MANIFEST" ] && [ ! -L "$STAGE_DIR/DELETED" ] \
        || fail "delta MANIFEST/DELETED is a symlink — refusing"
    # The delta must be FOR the tree that is actually registered.
    [ "$(cat "$EXISTING_TREE/VERSION" 2>/dev/null || true)" = "$DELTA_FROM_VER" ] \
        || fail "delta is from $DELTA_FROM_VER but the registered tree is $(cat "$EXISTING_TREE/VERSION" 2>/dev/null || echo unknown) — refusing to apply it to the wrong base"
fi

# _verify_candidate_delta <candidate> — sanitise MANIFEST/DELETED, apply
# DELETED + orphan removal INSIDE the candidate, verify every MANIFEST
# file's hash (compiled-CSS exceptions below) and the exact file set
# outside the caches. Any failure leaves the live tree untouched.
_verify_candidate_delta() {
    VELTRIX_CACHE_PREFIXES="$VELTRIX_CACHE_PREFIXES" python3 - "$1" "$STAGE_DIR/MANIFEST" "$STAGE_DIR/DELETED" <<'PY'
import hashlib, os, re, sys
cand, manifest_path, deleted_path = sys.argv[1:4]
prefixes = tuple(p + "/" for p in os.environ["VELTRIX_CACHE_PREFIXES"].split())
# Compiled CSS install.sh §3 regenerates from verified SCSS on every
# install; the tree's bytes are the local sass output, not the release
# builder's, so they are exempt from hash/set verification (see the
# pre-A4 note this replaces; installer style.css stays verified).
CSS_SKIP = {"ui/lib/veltrix-kit/kit.css", "ui/lib/veltrix-kit/kit.css.map",
            "ui/shell/style.css", "ui/shell/style.css.map",
            "ui/settings/style.css", "ui/settings/style.css.map"}
def fail(msg):
    print("bootstrap: [FAIL] %s" % msg, file=sys.stderr)
    sys.exit(1)
def safe_rel(rel):
    if (not rel or rel.startswith("/") or "\\" in rel or "\0" in rel
            or ".." in rel.split("/") or "." in rel.split("/")
            or rel.startswith(prefixes) or rel in
            tuple(p.rstrip("/") for p in prefixes)):
        fail("unsafe path in delta metadata: %r" % rel)
    return rel
manifest = {}
with open(manifest_path, "r", encoding="utf-8") as f:
    for line in f:
        line = line.rstrip("\n")
        if not line:
            continue
        digest, rel = line[:64], line[66:]
        if len(line) < 67 or line[64:66] != "  " or not re.fullmatch(r"[0-9a-f]{64}", digest):
            fail("malformed MANIFEST line: %r" % line[:80])
        manifest[safe_rel(rel)] = digest
if "VERSION" not in manifest or "install.sh" not in manifest:
    fail("delta MANIFEST does not describe a complete tree (no VERSION/install.sh)")
deleted = []
with open(deleted_path, "r", encoding="utf-8") as f:
    for line in f:
        rel = line.rstrip("\n")
        if rel:
            deleted.append(safe_rel(rel))
for rel in deleted:
    path = os.path.join(cand, rel)
    if os.path.islink(path) or os.path.isfile(path):
        os.unlink(path)
    elif os.path.isdir(path):
        fail("DELETED names a directory: %r" % rel)
# Orphans: files outside the caches that the new release does not ship.
for root, dirs, files in os.walk(cand):
    rel_root = os.path.relpath(root, cand)
    dirs[:] = [d for d in dirs
               if not ((d if rel_root == "." else rel_root + "/" + d) + "/").startswith(prefixes)
               and not os.path.islink(os.path.join(root, d))]
    for name in files:
        rel = name if rel_root == "." else rel_root + "/" + name
        if rel.startswith(prefixes) or rel in manifest:
            continue
        os.unlink(os.path.join(root, name))
# Verify hashes + exact set (outside caches, CSS exempt).
seen = set()
for root, dirs, files in os.walk(cand):
    rel_root = os.path.relpath(root, cand)
    dirs[:] = [d for d in dirs
               if not ((d if rel_root == "." else rel_root + "/" + d) + "/").startswith(prefixes)]
    for name in files:
        rel = name if rel_root == "." else rel_root + "/" + name
        if rel.startswith(prefixes):
            continue
        seen.add(rel)
for rel, digest in manifest.items():
    if rel in CSS_SKIP:
        continue
    path = os.path.join(cand, rel)
    if os.path.islink(path) or not os.path.isfile(path):
        fail("candidate is missing MANIFEST file %r" % rel)
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    if h.hexdigest() != digest:
        fail("candidate file %r does not match MANIFEST" % rel)
extra = seen - set(manifest) - CSS_SKIP
if extra:
    fail("candidate has files the release does not ship: %s" % ", ".join(sorted(extra)[:5]))
PY
}

# _verify_candidate_full <candidate> <new_dir> — candidate must equal the
# extracted release tree outside the caches (file set, hashes, symlink
# targets). The candidate was rsynced from new_dir, so this proves the
# sync landed whole before the swap.
_verify_candidate_full() {
    VELTRIX_CACHE_PREFIXES="$VELTRIX_CACHE_PREFIXES" python3 - "$1" "$2" <<'PY'
import hashlib, os, sys
cand, new = sys.argv[1], sys.argv[2]
prefixes = tuple(p + "/" for p in os.environ["VELTRIX_CACHE_PREFIXES"].split())
def fail(msg):
    print("bootstrap: [FAIL] %s" % msg, file=sys.stderr)
    sys.exit(1)
def collect(base):
    files, links = {}, {}
    for root, dirs, names in os.walk(base):
        rel_root = os.path.relpath(root, base)
        keep = []
        for d in dirs:
            rel = d if rel_root == "." else rel_root + "/" + d
            if (rel + "/").startswith(prefixes):
                continue
            if os.path.islink(os.path.join(root, d)):
                links[rel] = os.readlink(os.path.join(root, d))
                continue
            keep.append(d)
        dirs[:] = keep
        for name in names:
            rel = name if rel_root == "." else rel_root + "/" + name
            if rel.startswith(prefixes):
                continue
            path = os.path.join(root, name)
            if os.path.islink(path):
                links[rel] = os.readlink(path)
            elif os.path.isfile(path):
                h = hashlib.sha256()
                with open(path, "rb") as f:
                    for chunk in iter(lambda: f.read(1 << 20), b""):
                        h.update(chunk)
                files[rel] = h.hexdigest()
    return files, links
cf, cl = collect(cand)
nf, nl = collect(new)
if cf != nf:
    only_c = sorted(set(cf) - set(nf))[:5]
    only_n = sorted(set(nf) - set(cf))[:5]
    diff = sorted(k for k in cf.keys() & nf.keys() if cf[k] != nf[k])[:5]
    fail("candidate does not match the release tree (extra=%s missing=%s differ=%s)"
         % (only_c, only_n, diff))
if cl != nl:
    fail("candidate symlinks do not match the release tree")
PY
}

if [ "$DELTA_MODE" = 1 ]; then
    # ── Delta: candidate = copy of registered tree + delta, verified ────────
    # The delta carries MANIFEST (full new tree) + DELETED at its root and
    # the changed files under veltrix-<new>/. Everything lands in the
    # candidate; the live tree is swapped only after verification, and
    # kept for rollback until install.sh succeeds. The tree keeps its
    # path (and old dir name); the version lives in .release.
    # 4a. Every file the delta DOES carry must match MANIFEST (checked by
    # _verify_candidate_delta after the sync, on the candidate).
    _parent="$(dirname "$EXISTING_TREE")"
    CANDIDATE="$_parent/.veltrix-candidate-$$"
    _candidate_prepare "$EXISTING_TREE" "$CANDIDATE"
    # --no-owner/--no-group/--no-times: see the pre-A4 delta note — the
    # tree is the user's dev source, unchanged files keep their mtimes
    # (cargo fingerprints), changed files rebuild by content anyway.
    if ! rsync -a --checksum --no-owner --no-group --no-times "${RSYNC_EXCLUDES[@]}" "$NEW_DIR/" "$CANDIDATE/"; then
        rm -rf "$CANDIDATE"
        fail "delta sync into the candidate failed — live tree untouched. Re-run the update (it falls back to the full tarball)."
    fi
    if ! _verify_candidate_delta "$CANDIDATE"; then
        rm -rf "$CANDIDATE"
        fail "delta candidate failed MANIFEST verification — live tree untouched. Re-run the update (it falls back to the full tarball)."
    fi
    SRC_DIR="$EXISTING_TREE"
    _swap_place "$CANDIDATE" "$SRC_DIR"
    rm -rf "$STAGE_DIR"
    note "delta applied and verified — source tree: $SRC_DIR (version $(cat "$SRC_DIR/VERSION"))"
elif [ -n "$EXISTING_TREE" ]; then
    # ── Full tarball into a candidate, verified, then swapped ───────────────
    # --checksum copies only changed files (unchanged mtimes survive for
    # cargo/npm); --delete prunes dropped files IN THE CANDIDATE. Caches
    # are carried over by the candidate copy and excluded from the sync.
    _parent="$(dirname "$EXISTING_TREE")"
    CANDIDATE="$_parent/.veltrix-candidate-$$"
    _candidate_prepare "$EXISTING_TREE" "$CANDIDATE"
    if ! rsync -a --checksum --delete --no-owner --no-group --no-times "${RSYNC_EXCLUDES[@]}" "$NEW_DIR/" "$CANDIDATE/"; then
        rm -rf "$CANDIDATE"
        fail "tree sync into the candidate failed — live tree untouched. Re-run the update."
    fi
    if ! _verify_candidate_full "$CANDIDATE" "$NEW_DIR"; then
        rm -rf "$CANDIDATE"
        fail "candidate does not match the verified tarball — live tree untouched."
    fi
    SRC_DIR="$EXISTING_TREE"
    _swap_place "$CANDIDATE" "$SRC_DIR"
    rm -rf "$STAGE_DIR"
    note "tree updated atomically (only changed files replaced) — source tree: $SRC_DIR (version $(cat "$SRC_DIR/VERSION"))"
else
    # ── Fresh install: candidate is the extracted tree, swapped in ──────────
    # Other veltrix-* trees in the work dir are removed only AFTER the new
    # tree is placed (and, when install.sh will run, only after it
    # succeeds — _swap_rollback needs the old tree intact).
    CANDIDATE="$WORK_DIR/.veltrix-candidate-$$"
    rm -rf "$CANDIDATE"
    mv "$NEW_DIR" "$CANDIDATE" || fail "could not stage the new tree in $WORK_DIR"
    SRC_DIR="$WORK_DIR/veltrix-$RELEASE_VER"
    _swap_place "$CANDIDATE" "$SRC_DIR"
    rm -rf "$STAGE_DIR"
    if [ "$NO_INSTALL" = 1 ]; then
        for _old_tree in "$WORK_DIR"/veltrix-*; do
            [ "$_old_tree" = "$SRC_DIR" ] && continue
            [ -d "$_old_tree" ] && [ ! -L "$_old_tree" ] && rm -rf "$_old_tree" || true
        done
    fi
    note "source tree: $SRC_DIR (version $(cat "$SRC_DIR/VERSION"))"
fi

# --no-install (the background updater's helper): the tree is placed and
# verified, and that is all this run does. install.sh runs separately
# (as root, from the helper), which also records the release — so a
# --no-install run must NOT write .release here.
if [ "$NO_INSTALL" = 1 ]; then
    note "tree ready at $SRC_DIR — stopping before install.sh (--no-install)."
    exit 0
fi
note "running ./install.sh --dev — on an update this skips what is already built (unchanged Rust crates, current packages, the venv); a fresh install takes a while (system upgrade, then Rust compiles). Do not reboot mid-install."
if ! (cd "$SRC_DIR" && ./install.sh --dev); then
    # install.sh failed: the system still runs the old release, so the
    # registered tree goes back to the old tree too (A4 rollback). The
    # old tree was kept beside the swap for exactly this.
    _swap_rollback
    fail "install.sh failed — previous tree restored at $SRC_DIR. Photograph the output above and report it; do not re-run blindly."
fi
# install.sh succeeded: commit the swap (drop the old tree + marker) and
# clear any other stale trees in the work dir.
_swap_commit
for _old_tree in "$WORK_DIR"/veltrix-*; do
    [ "$_old_tree" = "$SRC_DIR" ] && continue
    [ -d "$_old_tree" ] && [ ! -L "$_old_tree" ] && rm -rf "$_old_tree" || true
done
# No second veltrix-setup pass here: install.sh §5 already runs it
# unconditionally, on the just-installed files, so running it again is a
# pure duplicate. Set VELTRIX_OS_SETUP_SECOND_PASS=1 to restore it.
if [ "${VELTRIX_OS_SETUP_SECOND_PASS:-0}" = 1 ]; then
    note "running veltrix-setup (second pass, VELTRIX_OS_SETUP_SECOND_PASS=1)…"
    veltrix-setup
fi

# ── 5. Verify + summary ──────────────────────────────────────────────────────
note "verifying installed file permissions…"
# No --dev exemption: every install ships the system shell bundle now, and
# doctor --install asserts the login path (real config copy, bundles, no
# broken symlinks, no stale .dev) before we call this a PASS.
if bash "$SRC_DIR/scripts/verify-installed-perms.sh" \
    && { [ ! -x /usr/bin/veltrix-doctor ] || /usr/bin/veltrix-doctor --install; }; then
    # Record the installed release (e.g. 1.2) so the update check can
    # tell releases apart. Since 1.2 this is the same plain version
    # VERSION carries (the old 0.13.0-vN releases shared one VERSION,
    # 0.13.0); the marker is kept as the tag the install came from.
    # The tarball filename carries it (veltrix-<ver>.tar.gz); a GitHub
    # download URL's tag segment is the fallback. In delta mode the
    # delta's own filename is not a version, so --full-name supplies it.
    # Written only on a PASS — a failed install must not claim a release
    # it did not install. A branch-based install (install.sh --dev /
    # --update) clears this marker.
    # RELEASE_VER came from the exact tarball filename and was matched
    # against the tree's VERSION above, so it is the version installed.
    # Written atomically (temp + rename, never through a symlink) and
    # only on a PASS — a failed install must not claim a release it did
    # not install. A branch-based install clears this marker.
    mkdir -p "$HOME/.config/veltrix" 2>/dev/null || true
    _release_tmp="$(mktemp "$HOME/.config/veltrix/.release.XXXXXX" 2>/dev/null || true)"
    if [ -n "$_release_tmp" ] && printf '%s\n' "$RELEASE_VER" > "$_release_tmp" \
        && mv -f "$_release_tmp" "$HOME/.config/veltrix/.release"; then
        :
    else
        [ -n "$_release_tmp" ] && rm -f "$_release_tmp" || true
        echo "bootstrap: [WARN] could not record the installed release — the update check will compare against VERSION instead." >&2
    fi
    echo ""
    echo "bootstrap: PASS — VELTRIX installed and verified."
    echo "  Source (keep this folder — updates follow it; deleting it no longer breaks login): $SRC_DIR"
    echo "  Next: log out, pick the 'Veltrix' session at the login screen, log in as adnan."
    echo "  Then run the validations in docs/dell-validation-phase1.md."
    exit 0
else
    echo ""
    echo "bootstrap: FAIL — the permission verification failed (see [FAIL] lines above)."
    echo "  Do NOT log into the Veltrix session yet — photograph this screen and report it."
    echo "  The install tree is at: $SRC_DIR"
    exit 1
fi
