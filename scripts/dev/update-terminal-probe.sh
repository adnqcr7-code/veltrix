#!/usr/bin/env bash
# update-terminal-probe — harness test for bin/veltrix-update's GitHub
# path (A15): exact tarball asset match, bootstrap.sh verification
# (published digest, tamper abort, and the no-digest fallback to the
# bootstrap inside the hash-verified tarball), https-only asset URLs.
#
# Everything is stubbed: a curl shim serves fixture files by URL
# basename and logs its arguments, pacman/systemctl/veltrix-wm/
# veltrix-hook are shims, HOME is a temp dir. Nothing leaves the
# machine and no real install is touched. Exit 0 = all pass.
#
# Usage: ./scripts/dev/update-terminal-probe.sh
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
UPDATE="$REPO/bin/veltrix-update"
T="$(mktemp -d /tmp/veltrix-terminal-probe.XXXXXX)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

# Static gate: every curl in the shipped script goes through the
# https-only wrapper (the commented repo-key example included).
if grep -nE '^[[:space:]]*curl ' "$UPDATE" | grep -v -- "--proto" >/dev/null; then
    fail "a curl invocation bypasses the https-only wrapper: $(grep -nE '^[[:space:]]*curl ' "$UPDATE" | grep -v -- '--proto')"
fi
grep -q "curl --proto '=https' --proto-redir '=https'" "$UPDATE" \
    || fail "https-only curl wrapper missing"
pass "static: curl is https-only everywhere in veltrix-update"

# ── Fixtures ─────────────────────────────────────────────────────────────────
mkdir -p "$T/home/.config/veltrix" "$T/tree" "$T/bin" "$T/files"
printf '1.0\n' > "$T/tree/VERSION"
printf '#!/bin/bash\nexit 0\n' > "$T/tree/install.sh"
printf '%s\n' "$T/tree" > "$T/home/.config/veltrix/.dev"
printf '1.0\n' > "$T/home/.config/veltrix/.release"

# Good bootstrap: records its args, refuses delta (forces full fallback).
cat > "$T/files/bootstrap-good.sh" <<'SH'
#!/bin/bash
echo "BOOTSTRAP-GOOD $*" >> "$BOOT_LOG"
[ "${1:-}" = "--delta" ] && exit 1
exit 0
SH
cat > "$T/files/bootstrap-evil.sh" <<'SH'
#!/bin/bash
echo "BOOTSTRAP-EVIL $*" >> "$BOOT_LOG"
exit 0
SH
# Full tarball carrying the good bootstrap.
mkdir -p "$T/pkg/veltrix-1.1"
cp "$T/files/bootstrap-good.sh" "$T/pkg/veltrix-1.1/bootstrap.sh"
printf '1.1\n' > "$T/pkg/veltrix-1.1/VERSION"
printf '#!/bin/bash\nexit 0\n' > "$T/pkg/veltrix-1.1/install.sh"
(cd "$T/pkg" && tar -czf "$T/files/veltrix-1.1.tar.gz" veltrix-1.1)
printf 'stale\n' > "$T/files/veltrix-9.9.tar.gz"
printf 'delta\n' > "$T/files/veltrix-1.1-delta-from-1.0.tar.gz"
FULL_SHA="$(sha256sum "$T/files/veltrix-1.1.tar.gz" | awk '{print $1}')"
DELTA_SHA="$(sha256sum "$T/files/veltrix-1.1-delta-from-1.0.tar.gz" | awk '{print $1}')"
GOOD_SHA="$(sha256sum "$T/files/bootstrap-good.sh" | awk '{print $1}')"

# curl shim: serve $FIXTURE_FILES/<basename of URL>, honour -o, log args.
# bootstrap.sh is served from $BOOTSTRAP_SERVED (good or evil per case).
cat > "$T/bin/curl" <<'SH'
#!/bin/bash
echo "curl $*" >> "$CURL_LOG"
out="" url=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        -o) out="$2"; shift 2 ;;
        --proto|--proto-redir|--max-time) shift 2 ;;
        -*) shift ;;
        *) url="$1"; shift ;;
    esac
done
case "$url" in
    */releases/latest) src="$API_FILE" ;;
    */bootstrap.sh) src="$BOOTSTRAP_SERVED" ;;
    *) src="$FIXTURE_FILES/$(basename "$url")" ;;
esac
[ -f "$src" ] || exit 22
if [ -n "$out" ]; then cp "$src" "$out"; else cat "$src"; fi
SH
for tool in pacman systemctl veltrix-wm veltrix-hook; do
    printf '#!/bin/bash\nexit 1\n' > "$T/bin/$tool"
done
chmod +x "$T/bin/"*

export HOME="$T/home"
export PATH="$T/bin:/usr/bin:/bin"
export FIXTURE_FILES="$T/files"
export BOOT_LOG="$T/boot.log"
export CURL_LOG="$T/curl.log"
export API_FILE="$T/api.json"
export VELTRIX_OS_RELEASES_API_URL="https://api.example.test/releases/latest"
unset XDG_CONFIG_HOME || true

make_api() {
    # $1 = bootstrap digest (may be empty), $2 = tarball URL override
    python3 - "$API_FILE" "$FULL_SHA" "$DELTA_SHA" "$1" "${2:-}" <<'PY'
import json, sys
out, full_sha, delta_sha, boot_digest, tarball_url = sys.argv[1:6]
base = "https://example.test/releases/download/v1.1"
assets = [
    # Stale + delta assets FIRST: first-match would pick these.
    {"name": "veltrix-9.9.tar.gz", "digest": "sha256:" + "0" * 64,
     "browser_download_url": base + "/veltrix-9.9.tar.gz"},
    {"name": "veltrix-1.1-delta-from-1.0.tar.gz",
     "digest": "sha256:" + delta_sha,
     "browser_download_url": base + "/veltrix-1.1-delta-from-1.0.tar.gz"},
    {"name": "veltrix-1.1.tar.gz", "digest": "sha256:" + full_sha,
     "browser_download_url": tarball_url or base + "/veltrix-1.1.tar.gz"},
    {"name": "bootstrap.sh",
     "browser_download_url": base + "/bootstrap.sh"},
]
if boot_digest:
    assets[-1]["digest"] = "sha256:" + boot_digest
with open(out, "w", encoding="utf-8") as f:
    json.dump({"tag_name": "v1.1", "assets": assets}, f)
PY
}

run_update() {
    : > "$BOOT_LOG"; : > "$CURL_LOG"
    printf '1.0\n' > "$T/home/.config/veltrix/.release"
    local rc=0
    bash "$UPDATE" >"$T/update.out" 2>"$T/update.err" || rc=$?
    echo "$rc" > "$T/update.rc"
}

# ── 1. Exact asset + verified bootstrap (delta fails, full exact) ────────────
export BOOTSTRAP_SERVED="$T/files/bootstrap-good.sh"
make_api "$GOOD_SHA"
run_update
[ "$(cat "$T/update.rc")" = 0 ] || fail "case1 exited $(cat "$T/update.rc"): $(cat "$T/update.err")"
grep -q "BOOTSTRAP-GOOD https://example.test/releases/download/v1.1/veltrix-1.1.tar.gz $FULL_SHA" "$BOOT_LOG" \
    || fail "case1 did not run bootstrap with the exact tarball: $(cat "$BOOT_LOG")"
grep -q "veltrix-9.9" "$BOOT_LOG" && fail "case1 used the stale tarball"
[ "$(cat "$T/home/.config/veltrix/.release")" = "1.1" ] || fail "case1 .release not 1.1"
pass "exact tarball asset chosen, bootstrap verified by digest"

# ── 2. Tampered bootstrap (digest mismatch) aborts, never executes ───────────
export BOOTSTRAP_SERVED="$T/files/bootstrap-evil.sh"
make_api "$GOOD_SHA"
run_update
[ "$(cat "$T/update.rc")" != 0 ] || fail "case2 tampered bootstrap succeeded"
grep -q "MISMATCH for bootstrap.sh" "$T/update.err" || fail "case2 wrong reason: $(cat "$T/update.err")"
[ ! -s "$BOOT_LOG" ] || fail "case2 executed a bootstrap: $(cat "$BOOT_LOG")"
[ "$(cat "$T/home/.config/veltrix/.release")" = "1.0" ] || fail "case2 touched .release"
pass "tampered bootstrap refused, nothing executed"

# ── 3. No bootstrap digest: bootstrap from the verified tarball ──────────────
export BOOTSTRAP_SERVED="$T/files/bootstrap-evil.sh"
make_api ""
run_update
[ "$(cat "$T/update.rc")" = 0 ] || fail "case3 exited $(cat "$T/update.rc"): $(cat "$T/update.err")"
grep -q "BOOTSTRAP-GOOD" "$BOOT_LOG" || fail "case3 did not run the tarball bootstrap: $(cat "$BOOT_LOG")"
grep -q "BOOTSTRAP-EVIL" "$BOOT_LOG" && fail "case3 ran the unverified asset bootstrap"
grep -q -- "--local-file" "$BOOT_LOG" || fail "case3 full fallback did not reuse the local tarball: $(cat "$BOOT_LOG")"
# The bootstrap.sh ASSET must not even be downloaded in this mode.
grep -q "example.test/releases/download/v1.1/bootstrap.sh" "$CURL_LOG" \
    && fail "case3 downloaded the unverified bootstrap asset"
pass "no bootstrap digest: verified-tarball bootstrap used, asset never fetched"

# ── 4. http asset URL refused ─────────────────────────────────────────────────
export BOOTSTRAP_SERVED="$T/files/bootstrap-good.sh"
make_api "$GOOD_SHA" "http://evil.test/veltrix-1.1.tar.gz"
run_update
[ "$(cat "$T/update.rc")" != 0 ] || fail "case4 http asset URL succeeded"
grep -q "is not https" "$T/update.err" || fail "case4 wrong reason: $(cat "$T/update.err")"
[ ! -s "$BOOT_LOG" ] || fail "case4 executed a bootstrap"
pass "http asset URL refused"

echo "update-terminal-probe: ALL PASS"
