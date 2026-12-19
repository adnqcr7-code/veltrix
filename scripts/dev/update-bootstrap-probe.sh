#!/usr/bin/env bash
# update-bootstrap-probe — harness test for bootstrap.sh --local-file and
# --no-install (the background updater's helper path).
#
# Runs the REAL bootstrap.sh as user `nobody` (via runuser) against a
# scratch HOME, with a fixture bin dir whose pacman/curl/sudo shims exist
# (preflight needs them) but fail loudly if actually invoked — proving
# --local-file never downloads and --no-install never reaches install.sh
# (the fixture tree's install.sh is a stub that exits 99 if run).
# Tests: fresh install via --local-file, bad sha, missing file, no args,
# conflicting hashes, a delta into a registered tree, and a delta with no
# registered tree. Exit 0 = all pass. Needs root (runuser); skipped
# otherwise.
#
# Usage: ./scripts/dev/update-bootstrap-probe.sh
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
BOOTSTRAP="$REPO/bootstrap.sh"
T="$(mktemp -d /tmp/veltrix-bootstrap-probe.XXXXXX)"
chmod 755 "$T"  # mktemp makes 0700; nobody must be able to traverse it
trap 'rm -rf "$T"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

if [ "$(id -u)" != 0 ]; then
    echo "SKIP: needs root (runuser as nobody)"
    echo "update-bootstrap-probe: ALL PASS (skipped, not root)"
    exit 0
fi
command -v runuser >/dev/null 2>&1 || { echo "SKIP: needs runuser"; echo "update-bootstrap-probe: ALL PASS (skipped, no runuser)"; exit 0; }

# ── Fixture HOME + fixture bin (shims that must never be called) ────────────
mkdir -p "$T/home" "$T/bin" "$T/files"
for tool in pacman curl sudo; do
    cat > "$T/bin/$tool" <<SH
#!/bin/bash
echo "SHIM CALLED: $tool \$*" >&2
exit 99
SH
    chmod +x "$T/bin/$tool"
done
chown -R nobody:nogroup "$T/home" "$T/bin"

# run_bootstrap runs the real bootstrap.sh as nobody, with the fixture HOME
# and the shim bin dir first on PATH (real /usr/bin:/bin after it, for
# tar/sha256sum/rsync/python3/df and the rest). The script is COPIED into
# the fixture dir first: this VM's workspace is root-only (0700 dirs), so
# nobody cannot read the repo path directly — the copy is byte-identical,
# so the test is still of the real bootstrap.sh.
cp "$BOOTSTRAP" "$T/bootstrap.sh"
chmod 644 "$T/bootstrap.sh"
chown nobody:nogroup "$T/bootstrap.sh"
run_bootstrap() {
    local rc=0
    # Start from the fixture home: bootstrap's find(1) restores the
    # initial working directory when it finishes, and the probe's own
    # CWD (this VM's root-only workspace) is not traversable by nobody.
    (cd "$T/home" && runuser -u nobody -- env HOME="$T/home" PATH="$T/bin:/usr/bin:/bin" \
        bash "$T/bootstrap.sh" "$@") >"$T/boot.out" 2>"$T/boot.err" || rc=$?
    echo "$rc" > "$T/boot.rc"
}

# ── Fixture trees + tarballs ─────────────────────────────────────────────────
mkdir -p "$T/old/veltrix-1.0" "$T/new/veltrix-1.1"
printf '1.0\n' > "$T/old/veltrix-1.0/VERSION"
printf '1.1\n' > "$T/new/veltrix-1.1/VERSION"
printf 'old content\n' > "$T/old/veltrix-1.0/changed.txt"
printf 'new content\n' > "$T/new/veltrix-1.1/changed.txt"
printf 'gone\n' > "$T/old/veltrix-1.0/removed.txt"
printf 'added\n' > "$T/new/veltrix-1.1/added.txt"
printf '#!/bin/bash\necho "INSTALL.SH RAN" >&2\nexit 99\n' > "$T/old/veltrix-1.0/install.sh"
printf '#!/bin/bash\necho "INSTALL.SH RAN" >&2\nexit 99\n' > "$T/new/veltrix-1.1/install.sh"
chmod +x "$T/old/veltrix-1.0/install.sh" "$T/new/veltrix-1.1/install.sh"
(cd "$T/old" && tar -czf "$T/files/veltrix-1.0.tar.gz" veltrix-1.0)
(cd "$T/new" && tar -czf "$T/files/veltrix-1.1.tar.gz" veltrix-1.1)
FULL_SHA="$(sha256sum "$T/files/veltrix-1.1.tar.gz" | awk '{print $1}')"
chmod 644 "$T/files/"*.tar.gz
chown -R nobody:nogroup "$T/files" "$T/old" "$T/new"

# ── 1. Fresh install via --local-file + --no-install ─────────────────────────
run_bootstrap --local-file "$T/files/veltrix-1.1.tar.gz" "$FULL_SHA" --no-install
[ "$(cat "$T/boot.rc")" = 0 ] || fail "fresh --local-file exited $(cat "$T/boot.rc"): $(cat "$T/boot.err")"
grep -q "SHIM CALLED" "$T/boot.err" && fail "a shim was called (download or sudo happened): $(cat "$T/boot.err")"
grep -q "INSTALL.SH RAN" "$T/boot.err" && fail "install.sh ran despite --no-install"
TREE="$T/home/Downloads/veltrix-install/veltrix-1.1"
[ -f "$TREE/install.sh" ] && [ -f "$TREE/VERSION" ] || fail "tree not placed at $TREE"
[ "$(cat "$TREE/VERSION")" = "1.1" ] || fail "placed tree has the wrong VERSION"
[ ! -f "$T/home/.config/veltrix/.dev" ] || fail ".dev was written despite --no-install"
[ ! -f "$T/home/.config/veltrix/.release" ] || fail ".release was written despite --no-install"
pass "fresh install: --local-file places the tree, --no-install stops before install.sh"

# ── 2. Bad sha fails closed, nothing placed ───────────────────────────────────
rm -rf "$T/home/Downloads"
run_bootstrap --local-file "$T/files/veltrix-1.1.tar.gz" "$(printf '0%.0s' {1..64})" --no-install
[ "$(cat "$T/boot.rc")" != 0 ] || fail "bad-sha run succeeded"
grep -q "SHA-256 MISMATCH" "$T/boot.err" || fail "bad-sha run failed for the wrong reason: $(cat "$T/boot.err")"
[ ! -d "$T/home/Downloads/veltrix-install/veltrix-1.1" ] || fail "bad-sha run placed the tree"
pass "bad sha: SHA-256 mismatch fails closed, nothing placed"

# ── 3. Missing local file fails ───────────────────────────────────────────────
run_bootstrap --local-file "$T/files/nope.tar.gz" "$FULL_SHA" --no-install
[ "$(cat "$T/boot.rc")" != 0 ] || fail "missing-file run succeeded"
grep -q "local file not found" "$T/boot.err" || fail "missing-file run failed for the wrong reason: $(cat "$T/boot.err")"
pass "missing local file fails"

# ── 4. No args fails (usage) ──────────────────────────────────────────────────
run_bootstrap
[ "$(cat "$T/boot.rc")" != 0 ] || fail "no-args run succeeded"
grep -q "no tarball URL" "$T/boot.err" || fail "no-args run failed for the wrong reason: $(cat "$T/boot.err")"
pass "no args fails with usage"

# ── 5. Conflicting hashes fail ────────────────────────────────────────────────
run_bootstrap --local-file "$T/files/veltrix-1.1.tar.gz" "$FULL_SHA" dummy-url "$(printf '1%.0s' {1..64})" --no-install
[ "$(cat "$T/boot.rc")" != 0 ] || fail "conflicting-hash run succeeded"
grep -q "disagrees" "$T/boot.err" || fail "conflicting-hash run failed for the wrong reason: $(cat "$T/boot.err")"
pass "conflicting hashes fail"

# ── 6. Delta into a registered tree ───────────────────────────────────────────
mkdir -p "$T/out"
"$REPO/scripts/build-delta.sh" "$T/files/veltrix-1.0.tar.gz" "$T/files/veltrix-1.1.tar.gz" 1.0 1.1 "$T/out" >/dev/null \
    || fail "build-delta failed"
DELTA="$T/out/veltrix-1.1-delta-from-1.0.tar.gz"
DELTA_SHA="$(sha256sum "$DELTA" | awk '{print $1}')"
chmod 644 "$DELTA" "$DELTA.sha256"
# The registered tree: the old tree, in the work dir, with .dev pointing at it.
mkdir -p "$T/home/Downloads/veltrix-install" "$T/home/.config/veltrix"
cp -a "$T/old/veltrix-1.0" "$T/home/Downloads/veltrix-install/veltrix-1.0"
printf '%s\n' "$T/home/Downloads/veltrix-install/veltrix-1.0" > "$T/home/.config/veltrix/.dev"
chown -R nobody:nogroup "$T/home" "$T/out"
run_bootstrap --delta "$DELTA" "$DELTA_SHA" --local-file "$DELTA" "$DELTA_SHA" \
    --full-name veltrix-1.1.tar.gz --no-install
[ "$(cat "$T/boot.rc")" = 0 ] || fail "delta run exited $(cat "$T/boot.rc"): $(cat "$T/boot.err")"
grep -q "SHIM CALLED" "$T/boot.err" && fail "a shim was called during the delta: $(cat "$T/boot.err")"
grep -q "INSTALL.SH RAN" "$T/boot.err" && fail "install.sh ran during the delta despite --no-install"
REG="$T/home/Downloads/veltrix-install/veltrix-1.0"
[ "$(cat "$REG/changed.txt")" = "new content" ] || fail "delta did not update changed.txt"
[ -f "$REG/added.txt" ] || fail "delta did not add added.txt"
[ ! -f "$REG/removed.txt" ] || fail "delta did not remove removed.txt"
[ "$(cat "$REG/VERSION")" = "1.1" ] || fail "delta did not update VERSION"
pass "delta: applied into the registered tree, --no-install stops before install.sh"

# ── 7. Delta with no registered tree fails ────────────────────────────────────
rm -rf "$T/home/.config/veltrix/.dev" "$T/home/Downloads"
run_bootstrap --delta "$DELTA" "$DELTA_SHA" --local-file "$DELTA" "$DELTA_SHA" \
    --full-name veltrix-1.1.tar.gz --no-install
[ "$(cat "$T/boot.rc")" != 0 ] || fail "delta-without-tree run succeeded"
grep -q "needs a registered extracted tree" "$T/boot.err" || fail "delta-without-tree run failed for the wrong reason: $(cat "$T/boot.err")"
pass "delta with no registered tree fails"


# ── Adversarial / atomicity cases (A4) ───────────────────────────────────────
setup_registered() {
    rm -rf "$T/home/Downloads" "$T/home/.config"
    mkdir -p "$T/home/Downloads/veltrix-install" "$T/home/.config/veltrix"
    cp -a "$T/old/veltrix-1.0" "$T/home/Downloads/veltrix-install/veltrix-1.0"
    printf '%s\n' "$T/home/Downloads/veltrix-install/veltrix-1.0" > "$T/home/.config/veltrix/.dev"
    chown -R nobody:nogroup "$T/home"
    REG="$T/home/Downloads/veltrix-install/veltrix-1.0"
}

# ── 8. Delta tarball presented as full is refused ─────────────────────────────
setup_registered
run_bootstrap --local-file "$DELTA" "$DELTA_SHA" --no-install
[ "$(cat "$T/boot.rc")" != 0 ] || fail "delta-as-full succeeded"
grep -q "is a delta tarball" "$T/boot.err" || fail "delta-as-full wrong reason: $(cat "$T/boot.err")"
[ "$(cat "$REG/changed.txt")" = "old content" ] || fail "delta-as-full touched the tree"
pass "delta-as-full refused, tree untouched"

# ── 9. --full-name mismatch refused ───────────────────────────────────────────
run_bootstrap --delta "$DELTA" "$DELTA_SHA" --local-file "$DELTA" "$DELTA_SHA" \
    --full-name veltrix-9.9.tar.gz --no-install
[ "$(cat "$T/boot.rc")" != 0 ] || fail "full-name mismatch succeeded"
grep -q "does not match" "$T/boot.err" || fail "full-name mismatch wrong reason: $(cat "$T/boot.err")"
pass "delta full-name mismatch refused"

# ── 10. Delta-from wrong base version refused ─────────────────────────────────
printf '0.9\n' > "$REG/VERSION"; chown nobody:nogroup "$REG/VERSION"
run_bootstrap --delta "$DELTA" "$DELTA_SHA" --local-file "$DELTA" "$DELTA_SHA" \
    --full-name veltrix-1.1.tar.gz --no-install
[ "$(cat "$T/boot.rc")" != 0 ] || fail "delta-from mismatch succeeded"
grep -q "wrong base" "$T/boot.err" || fail "delta-from mismatch wrong reason: $(cat "$T/boot.err")"
[ "$(cat "$REG/changed.txt")" = "old content" ] || fail "delta-from mismatch touched the tree"
pass "delta-from wrong base refused, tree untouched"
setup_registered

# ── 11. MANIFEST/DELETED traversal refused, victim untouched ──────────────────
mkdir -p "$T/evil/veltrix-1.1"
printf 'new content\n' > "$T/evil/veltrix-1.1/changed.txt"
printf '1.1\n' > "$T/evil/veltrix-1.1/VERSION"
printf '#!/bin/bash\nexit 99\n' > "$T/evil/veltrix-1.1/install.sh"; chmod +x "$T/evil/veltrix-1.1/install.sh"
{ sha256sum "$T/evil/veltrix-1.1/changed.txt" | awk '{print $1"  changed.txt"}'
  sha256sum "$T/evil/veltrix-1.1/VERSION" | awk '{print $1"  VERSION"}'
  sha256sum "$T/evil/veltrix-1.1/install.sh" | awk '{print $1"  install.sh"}'
  printf '%064d  ../evil.txt\n' 0
} > "$T/evil/MANIFEST"
printf '../../victim.txt\n' > "$T/evil/DELETED"
printf 'victim-original\n' > "$T/victim.txt"
(cd "$T/evil" && tar -czf "$T/files/veltrix-1.1-delta-from-1.0.tar.gz" MANIFEST DELETED veltrix-1.1)
EVIL_SHA="$(sha256sum "$T/files/veltrix-1.1-delta-from-1.0.tar.gz" | awk '{print $1}')"
chmod 644 "$T/files/veltrix-1.1-delta-from-1.0.tar.gz"
run_bootstrap --delta "$T/files/veltrix-1.1-delta-from-1.0.tar.gz" "$EVIL_SHA" \
    --local-file "$T/files/veltrix-1.1-delta-from-1.0.tar.gz" "$EVIL_SHA" \
    --full-name veltrix-1.1.tar.gz --no-install
[ "$(cat "$T/boot.rc")" != 0 ] || fail "traversal delta succeeded"
[ "$(cat "$T/victim.txt")" = "victim-original" ] || fail "traversal delta deleted/wrote the victim"
[ "$(cat "$REG/changed.txt")" = "old content" ] || fail "traversal delta touched the live tree"
pass "MANIFEST/DELETED traversal refused, victim + tree untouched"

# ── 12. Candidate verification failure leaves the live tree untouched ─────────
# Tamper the genuine delta MANIFEST hash for an unchanged file: the
# candidate must fail verification and the live tree stay at 1.0.
mkdir -p "$T/tamper"
tar -xzf "$DELTA" -C "$T/tamper"
sed -i 's/^[0-9a-f]\{64\}  VERSION/0000000000000000000000000000000000000000000000000000000000000000  VERSION/' "$T/tamper/MANIFEST"
(cd "$T/tamper" && tar -czf "$T/files/tampered-delta.tar.gz" MANIFEST DELETED veltrix-1.1)
cp "$T/files/tampered-delta.tar.gz" "$T/files/veltrix-1.1-delta-from-1.0.tar.gz"
TAMPER_SHA="$(sha256sum "$T/files/veltrix-1.1-delta-from-1.0.tar.gz" | awk '{print $1}')"
chmod 644 "$T/files/veltrix-1.1-delta-from-1.0.tar.gz"
run_bootstrap --delta "$T/files/veltrix-1.1-delta-from-1.0.tar.gz" "$TAMPER_SHA" \
    --local-file "$T/files/veltrix-1.1-delta-from-1.0.tar.gz" "$TAMPER_SHA" \
    --full-name veltrix-1.1.tar.gz --no-install
[ "$(cat "$T/boot.rc")" != 0 ] || fail "tampered-manifest delta succeeded"
[ "$(cat "$REG/VERSION")" = "1.0" ] && [ "$(cat "$REG/changed.txt")" = "old content" ] \
    || fail "candidate failure mutated the live tree"
pass "candidate verification failure leaves live tree untouched"

# ── 13. Interrupted swap recovery (kill mid-apply) ────────────────────────────
# State A: died between target->old and candidate->target.
setup_registered
PARENT="$T/home/Downloads/veltrix-install"
mv "$REG" "$PARENT/.veltrix-old-999"
mkdir -p "$PARENT/.veltrix-candidate-999"; printf 'junk\n' > "$PARENT/.veltrix-candidate-999/VERSION"
printf '{"target":"veltrix-1.0","old":".veltrix-old-999","candidate":".veltrix-candidate-999","phase":"prepared"}\n' \
    > "$PARENT/.veltrix-swap.json"
chown -R nobody:nogroup "$T/home"
run_bootstrap --delta "$DELTA" "$DELTA_SHA" --local-file "$DELTA" "$DELTA_SHA" \
    --full-name veltrix-1.1.tar.gz --no-install
[ "$(cat "$T/boot.rc")" = 0 ] || fail "recovery A + delta exited $(cat "$T/boot.rc"): $(cat "$T/boot.err")"
[ "$(cat "$REG/VERSION")" = "1.1" ] && [ "$(cat "$REG/changed.txt")" = "new content" ] \
    || fail "recovery A did not restore-then-apply"
[ ! -e "$PARENT/.veltrix-swap.json" ] || fail "recovery A left the marker"
pass "interrupted swap (prepared) recovered, delta then applied"
# State B: candidate placed but never committed (install never confirmed).
setup_registered
mv "$REG" "$PARENT/.veltrix-old-999"
mkdir -p "$REG"; printf '9.9\n' > "$REG/VERSION"; printf '#!/bin/bash\nexit 0\n' > "$REG/install.sh"
printf '{"target":"veltrix-1.0","old":".veltrix-old-999","candidate":".veltrix-candidate-999","phase":"placed"}\n' \
    > "$PARENT/.veltrix-swap.json"
chown -R nobody:nogroup "$T/home"
run_bootstrap --delta "$DELTA" "$DELTA_SHA" --local-file "$DELTA" "$DELTA_SHA" \
    --full-name veltrix-1.1.tar.gz --no-install
[ "$(cat "$T/boot.rc")" = 0 ] || fail "recovery B + delta exited $(cat "$T/boot.rc"): $(cat "$T/boot.err")"
[ "$(cat "$REG/VERSION")" = "1.1" ] || fail "recovery B did not roll back then apply"
pass "uncommitted placed swap rolled back, delta then applied"

# ── 14. Full update: atomic swap, cache preserved, orphans gone ───────────────
setup_registered
mkdir -p "$REG/target" "$REG/ui/shell/node_modules"
printf 'cache-bytes\n' > "$REG/target/cache.bin"
printf 'orphan\n' > "$REG/orphan.txt"
chown -R nobody:nogroup "$T/home"
run_bootstrap --local-file "$T/files/veltrix-1.1.tar.gz" "$FULL_SHA" --no-install
[ "$(cat "$T/boot.rc")" = 0 ] || fail "full update exited $(cat "$T/boot.rc"): $(cat "$T/boot.err")"
[ "$(cat "$REG/VERSION")" = "1.1" ] && [ "$(cat "$REG/changed.txt")" = "new content" ] \
    || fail "full update did not land"
[ ! -e "$REG/removed.txt" ] && [ ! -e "$REG/orphan.txt" ] || fail "full update left removed/orphan files"
[ "$(cat "$REG/target/cache.bin")" = "cache-bytes" ] || fail "full update lost the build cache"
[ ! -e "$PARENT/.veltrix-swap.json" ] || fail "full update left the swap marker"
ls -d "$PARENT"/.veltrix-old-* >/dev/null 2>&1 && fail "full update left the old tree behind" || true
pass "full update swaps atomically, cache preserved, orphans gone"

# ── 15. Tarball symlink escape refused ────────────────────────────────────────
mkdir -p "$T/esc/veltrix-1.1"
printf '1.1\n' > "$T/esc/veltrix-1.1/VERSION"
printf '#!/bin/bash\nexit 99\n' > "$T/esc/veltrix-1.1/install.sh"; chmod +x "$T/esc/veltrix-1.1/install.sh"
ln -s /etc/passwd "$T/esc/veltrix-1.1/evil"
(cd "$T/esc" && tar -czf "$T/files/escape-full.tar.gz" veltrix-1.1)
cp "$T/files/escape-full.tar.gz" "$T/files/veltrix-1.1.tar.gz"
ESC_SHA="$(sha256sum "$T/files/veltrix-1.1.tar.gz" | awk '{print $1}')"
chmod 644 "$T/files/veltrix-1.1.tar.gz"
setup_registered
run_bootstrap --local-file "$T/files/veltrix-1.1.tar.gz" "$ESC_SHA" --no-install
[ "$(cat "$T/boot.rc")" != 0 ] || fail "symlink-escape tarball succeeded"
[ "$(cat "$REG/VERSION")" = "1.0" ] || fail "symlink-escape touched the live tree"
pass "tarball symlink escape refused, tree untouched"


# ── 16. install.sh failure rolls the tree back ────────────────────────────────
# Rebuild the genuine full tarball (case 15 overwrote it) and run the
# whole bootstrap (no --no-install) with pacman/sudo shims that succeed;
# the fixture install.sh exits 99, so the swap must roll back to 1.0.
(cd "$T/new" && tar -czf "$T/files/veltrix-1.1.tar.gz" veltrix-1.1)
FULL_SHA="$(sha256sum "$T/files/veltrix-1.1.tar.gz" | awk '{print $1}')"
chmod 644 "$T/files/veltrix-1.1.tar.gz"
mkdir -p "$T/bin2"
for tool in pacman sudo; do printf '#!/bin/bash\nexit 0\n' > "$T/bin2/$tool"; done
printf '#!/bin/bash\necho "SHIM CALLED: curl" >&2\nexit 99\n' > "$T/bin2/curl"
chmod +x "$T/bin2/"*
chown -R nobody:nogroup "$T/bin2"
setup_registered
rc=0
(cd "$T/home" && runuser -u nobody -- env HOME="$T/home" PATH="$T/bin2:/usr/bin:/bin" \
    bash "$T/bootstrap.sh" --local-file "$T/files/veltrix-1.1.tar.gz" "$FULL_SHA") \
    >"$T/boot.out" 2>"$T/boot.err" || rc=$?
[ "$rc" != 0 ] || fail "install-failure bootstrap succeeded"
grep -q "previous tree restored" "$T/boot.err" || fail "no rollback message: $(cat "$T/boot.err")"
[ "$(cat "$REG/VERSION")" = "1.0" ] && [ "$(cat "$REG/changed.txt")" = "old content" ] \
    || fail "install failure did not roll back the tree"
[ ! -e "$PARENT/.veltrix-swap.json" ] || fail "rollback left the swap marker"
pass "install.sh failure rolls back to the previous tree"

echo "update-bootstrap-probe: ALL PASS"
