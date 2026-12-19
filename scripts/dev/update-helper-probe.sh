#!/usr/bin/env bash
# update-helper-probe — harness test for bin/veltrix-update-helper.
#
# Part A (always runs): the helper's validation functions in-process —
# bad versions/hashes/filenames/paths must fail closed, the deps-sha
# computation must match install.sh's, and verify_against_github must
# accept a genuine staged tarball and refuse a tampered one, all against
# a local fake GitHub. Nothing leaves the machine.
#
# Part B (root only, skipped otherwise): the helper CLI end to end as
# root with the nobody user and a fixture home — no staged release,
# tampered tarball, genuine tarball without pins, genuine tarball with
# wrong pins, genuine tarball with right pins but no apps choice,
# genuine tarball with everything present (which must reach bootstrap
# and fail closed there: no pacman on this VM), kind/filename mismatch,
# and a pre-planted status.json symlink. Pins/apps/root-staging/system
# tree all point into the temp dir via the helper's test overrides
# (ignored under pkexec): nothing touches real system paths, and no
# throwaway user is created. The pins value is computed by extracting
# install.sh's marked deps block and running it directly — independent
# of the helper's own function, so a drift between them fails here (A3).
# Exit 0 = all pass (or all non-skipped pass).
#
# Usage: ./scripts/dev/update-helper-probe.sh
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
HELPER="$REPO/bin/veltrix-update-helper"
PY="$(command -v python3)"
T="$(mktemp -d /tmp/veltrix-helper-probe.XXXXXX)"
SERVER_PID=""
trap 'kill "$SERVER_PID" 2>/dev/null || true
      rm -rf "$T"' EXIT
# Test overrides (ignored under pkexec): temp pins/apps/staging/system.
export VELTRIX_UPDATE_ROOT_STAGING="$T/root-staging"
export VELTRIX_UPDATE_PINS_FILE="$T/pins-pacman"
export VELTRIX_UPDATE_APPS_FILE="$T/apps.json"
export VELTRIX_UPDATE_SYSTEM_TREE="$T/no-system-tree"

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

# ── Fixture tree (a minimal 1.1 release: real PKGBUILD + real bootstrap) ─────
mkdir -p "$T/tree/veltrix-1.1/packaging/veltrix" "$T/files"
printf '1.1\n' > "$T/tree/veltrix-1.1/VERSION"
# The REAL install.sh: the deps gate extracts its marked canonical block.
cp "$REPO/install.sh" "$T/tree/veltrix-1.1/install.sh"
chmod +x "$T/tree/veltrix-1.1/install.sh"
cp "$REPO/bootstrap.sh" "$T/tree/veltrix-1.1/bootstrap.sh"
cp "$REPO/packaging/veltrix/PKGBUILD" "$T/tree/veltrix-1.1/packaging/veltrix/PKGBUILD"
(cd "$T/tree" && tar -czf "$T/files/veltrix-1.1.tar.gz" veltrix-1.1)
FULL_SHA="$(sha256sum "$T/files/veltrix-1.1.tar.gz" | awk '{print $1}')"
FULL_SIZE="$(stat -c%s "$T/files/veltrix-1.1.tar.gz")"
printf '%s  veltrix-1.1.tar.gz\n' "$FULL_SHA" > "$T/files/veltrix-1.1.tar.gz.sha256"

# ── Fake GitHub (same shape as the download probe's server) ──────────────────
cat > "$T/server.py" <<'PY'
import http.server, os, sys
FILES = sys.argv[1]
API = sys.argv[2]
PORTFILE = sys.argv[3]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == "/repos/adnqcr7-code/veltrix/releases/latest":
            with open(API, "r", encoding="utf-8") as f:
                body = f.read().replace("{PORT}", str(self.server.server_address[1]))
            data = body.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if self.path.startswith("/releases/download/"):
            name = self.path.rsplit("/", 1)[-1]
            path = os.path.join(FILES, name)
            if os.path.isfile(path):
                with open(path, "rb") as f:
                    data = f.read()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
        self.send_response(404)
        self.end_headers()
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
with open(PORTFILE, "w", encoding="utf-8") as f:
    f.write(str(srv.server_address[1]))
srv.serve_forever()
PY
"$PY" - "$FULL_SHA" "$FULL_SIZE" "$T/api.json" <<'PY'
import json, sys
full_sha, full_size, out = sys.argv[1], sys.argv[2], sys.argv[3]
with open(out, "w", encoding="utf-8") as f:
    json.dump({"tag_name": "v1.1", "assets": [
        {"name": "veltrix-1.1.tar.gz", "size": int(full_size),
         "digest": "sha256:" + full_sha,
         "browser_download_url": "http://127.0.0.1:{PORT}/releases/download/v1.1/veltrix-1.1.tar.gz"}]}, f)
PY
"$PY" "$T/server.py" "$T/files" "$T/api.json" "$T/port" &
SERVER_PID=$!
for _ in $(seq 1 50); do [ -f "$T/port" ] && break; sleep 0.1; done
[ -f "$T/port" ] || fail "fake GitHub did not start"
PORT="$(cat "$T/port")"
export VELTRIX_UPDATE_API_URL="http://127.0.0.1:$PORT/repos/adnqcr7-code/veltrix/releases/latest"
export VELTRIX_UPDATE_DOWNLOAD_BASE="http://127.0.0.1:$PORT/releases/download"

# ── Part A: in-process validation ────────────────────────────────────────────
cat > "$T/helper_test.py" <<'PY'
import json, os, shutil, sys, tarfile
from importlib.machinery import SourceFileLoader
H = SourceFileLoader("helper", sys.argv[1]).load_module()
T, files, full_sha, full_size, REPO = sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5]), sys.argv[6]
fails = []
def check(name, cond):
    print(("ok: " if cond else "FAIL: ") + name)
    if not cond:
        fails.append(name)

# Version comparison twins (same cases as the downloader probe).
check("is_newer 1.1 > 1.0", H.is_newer("1.1", "1.0"))
check("is_newer 1.0 !> 1.0", not H.is_newer("1.0", "1.0"))
check("is_newer 1.2 > 0.13.0-v7", H.is_newer("1.2", "0.13.0-v7"))
check("is_newer 0.13.0-v5 > 0.13.0-v4", H.is_newer("0.13.0-v5", "0.13.0-v4"))
check("valid_version rejects injection", not H.valid_version("1.0; rm -rf /"))
check("valid_version rejects a path", not H.valid_version("../../etc/passwd"))
check("valid_version accepts 0.13.0-v7", H.valid_version("0.13.0-v7"))

# A fake caller (no passwd entry needed: build the object directly).
caller = H.Caller.__new__(H.Caller)
caller.uid, caller.name, caller.home, caller.gid = 1000, "fake", os.path.join(T, "home"), 1000
os.makedirs(os.path.join(caller.home, ".config/veltrix"), exist_ok=True)
os.makedirs(caller.staged_dir, exist_ok=True)

def staged(release, tarball_bytes=None, tarball_name="veltrix-1.1.tar.gz"):
    for old in os.listdir(caller.staged_dir):
        os.remove(os.path.join(caller.staged_dir, old))
    if tarball_bytes is not None:
        with open(os.path.join(caller.staged_dir, tarball_name), "wb") as f:
            f.write(tarball_bytes)
    with open(os.path.join(caller.staged_dir, "release.json"), "w") as f:
        json.dump(release, f)

good = {"version": "1.1", "kind": "full", "filename": "veltrix-1.1.tar.gz",
        "sha256": full_sha, "size": full_size}
with open(os.path.join(files, "veltrix-1.1.tar.gz"), "rb") as f:
    good_bytes = f.read()

def expect_reject(name, release, tarball_bytes=good_bytes):
    staged(release, tarball_bytes)
    try:
        H.read_staged_release(caller)
        check(name, False)
    except H.HelperError:
        check(name, True)

staged(good, good_bytes)
check("read_staged_release accepts a good release", H.read_staged_release(caller)["version"] == "1.1")
expect_reject("rejects a bad version string", dict(good, version="1.1; evil"))
expect_reject("rejects a non-GitHub filename", dict(good, filename="evil.tar.gz"))
expect_reject("rejects a path traversal filename", dict(good, filename="../../etc/passwd"))
expect_reject("rejects a bad sha256", dict(good, sha256="xyz"))
expect_reject("rejects a bad kind", dict(good, kind="weird"))
expect_reject("rejects a size mismatch", dict(good, size=full_size + 1))
staged(good, None)
try:
    H.read_staged_release(caller)
    check("rejects a missing tarball", False)
except H.HelperError:
    check("rejects a missing tarball", True)

# Deps sha: the snippet must read the real PKGBUILD and produce a sha.
tree = os.path.join(T, "tree", "veltrix-1.1")
sha = H.deps_sha_of_tree(tree)
check("deps_sha_of_tree returns a sha256", bool(H.SHA256_RE.match(sha)))
# check_deps: matching pins pass, wrong pins and missing pins go terminal.
os.environ["VELTRIX_UPDATE_PINS_FILE"] = os.path.join(T, "pins")
H.PINS_FILE = os.environ["VELTRIX_UPDATE_PINS_FILE"]
with open(H.PINS_FILE, "w") as f:
    f.write(sha + "\n")
os.environ["VELTRIX_UPDATE_SYSTEM_TREE"] = os.path.join(T, "no-such-tree")
caller2 = H.Caller.__new__(H.Caller)
caller2.uid, caller2.name, caller2.home, caller2.gid = 1000, "fake", os.path.join(T, "home"), 1000
try:
    H.check_deps(caller2, dict(good, kind="full"), os.path.join(T, "tree"))
    check("check_deps passes with matching pins", True)
except H.HelperError as e:
    check("check_deps passes with matching pins", False)
    print("  error:", e)
with open(H.PINS_FILE, "w") as f:
    f.write("0" * 64 + "\n")
try:
    H.check_deps(caller2, dict(good, kind="full"), os.path.join(T, "tree"))
    check("check_deps with wrong pins goes terminal", False)
except H.NeedsInteractive:
    check("check_deps with wrong pins goes terminal", True)
os.remove(H.PINS_FILE)
try:
    H.check_deps(caller2, dict(good, kind="full"), os.path.join(T, "tree"))
    check("check_deps with missing pins goes terminal", False)
except H.NeedsInteractive:
    check("check_deps with missing pins goes terminal", True)

# verify_against_github: genuine passes, tampered and wrong-version refuse.
staged(good, good_bytes)
try:
    tag = H.verify_against_github(dict(good, path=os.path.join(caller.staged_dir, "veltrix-1.1.tar.gz")))
    check("verify_against_github accepts the genuine tarball (tag %s)" % tag, tag == "v1.1")
except H.HelperError as e:
    check("verify_against_github accepts the genuine tarball", False)
    print("  error:", e)
staged(good, b"tampered bytes, not a tarball")
try:
    H.verify_against_github(dict(good, path=os.path.join(caller.staged_dir, "veltrix-1.1.tar.gz")))
    check("verify_against_github refuses a tampered tarball", False)
except H.HelperError as e:
    check("verify_against_github refuses a tampered tarball", "MISMATCH" in str(e))
staged(dict(good, version="9.9"), good_bytes)
try:
    H.verify_against_github(dict(good, version="9.9", path=os.path.join(caller.staged_dir, "veltrix-1.1.tar.gz")))
    check("verify_against_github refuses a version GitHub does not have", False)
except H.HelperError:
    check("verify_against_github refuses a version GitHub does not have", True)

# extract_staged: layout validation (full needs install.sh + VERSION).
extract = os.path.join(T, "extract")
shutil.rmtree(extract, ignore_errors=True)
staged(good, good_bytes)
try:
    top = H.extract_staged(caller, dict(good, path=os.path.join(caller.staged_dir, "veltrix-1.1.tar.gz")), extract)
    check("extract_staged accepts the genuine full tarball", os.path.isfile(os.path.join(top, "install.sh")))
except H.HelperError as e:
    check("extract_staged accepts the genuine full tarball", False)
    print("  error:", e)
# A tarball whose top dir is not veltrix-<version> is refused.
bad_tree = os.path.join(T, "badtree")
os.makedirs(bad_tree, exist_ok=True)
with tarfile.open(os.path.join(T, "bad.tar.gz"), "w:gz") as tf:
    import io
    data = b"x"
    info = tarfile.TarInfo("evil-1.1/install.sh")
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))
bad = dict(good, filename="veltrix-1.1.tar.gz")
staged(bad, open(os.path.join(T, "bad.tar.gz"), "rb").read())
try:
    H.extract_staged(caller, dict(bad, path=os.path.join(caller.staged_dir, "veltrix-1.1.tar.gz")), os.path.join(T, "extract2"))
    check("extract_staged refuses a wrong top dir", False)
except H.HelperError:
    check("extract_staged refuses a wrong top dir", True)

# A4: kind/filename/version must match exactly.
expect_reject("rejects kind=full with a delta filename",
              dict(good, filename="veltrix-1.1-delta-from-1.0.tar.gz"))
expect_reject("rejects kind=delta with a full filename",
              dict(good, kind="delta"))
staged(dict(good, kind="delta",
            filename="veltrix-1.1-delta-from-0.9.tar.gz"), good_bytes,
       tarball_name="veltrix-1.1-delta-from-0.9.tar.gz")
try:
    H.read_staged_release(caller, current="1.0")
    check("rejects delta-from a different installed version", False)
except H.HelperError:
    check("rejects delta-from a different installed version", True)

# A3: deps sha equality, helper vs install.sh's own block run directly
# on the REAL tree (independent extraction here in the probe).
import subprocess
block = []
inside = False
for line in open(os.path.join(REPO, "install.sh"), encoding="utf-8"):
    if line.strip() == "# VELTRIX-DEPS-SHA-BEGIN":
        inside = True
    if inside:
        block.append(line)
    if line.strip() == "# VELTRIX-DEPS-SHA-END":
        break
proc = subprocess.run(["bash", "-c", "".join(block) + "\nprintf '%s' \"$DEPS_LIST_SHA\""],
                      env=dict(os.environ, REPO_DIR=REPO),
                      capture_output=True, text=True, timeout=60)
check("install.sh deps block runs standalone", proc.returncode == 0)
check("helper deps sha == install.sh deps sha on the real tree",
      proc.stdout.strip() == H.deps_sha_of_tree(REPO))
check("fixture tree deps sha == real tree deps sha",
      H.deps_sha_of_tree(tree) == H.deps_sha_of_tree(REPO))

# A1: pre-planted symlinks at status.json / apply.log / .release must
# never be written through by root.
victim = os.path.join(T, "victim.txt")
with open(victim, "w") as f:
    f.write("victim-original\n")
os.makedirs(caller.update_dir, exist_ok=True)
for name in ("status.json", "apply.log"):
    path = os.path.join(caller.update_dir, name)
    if os.path.lexists(path):
        os.unlink(path)
    os.symlink(victim, path)
H.write_status(caller, "failed", reason="probe")
check("status.json symlink replaced, victim untouched",
      not os.path.islink(os.path.join(caller.update_dir, "status.json"))
      and open(victim).read() == "victim-original\n")
H.log_line(caller, "probe log line")
check("apply.log symlink not written through",
      open(victim).read() == "victim-original\n")
os.makedirs(caller.config_dir, exist_ok=True)
rel_link = os.path.join(caller.config_dir, ".release")
if os.path.lexists(rel_link):
    os.unlink(rel_link)
os.symlink(victim, rel_link)
H._atomic_write_user_file(caller, [".config", "veltrix"], ".release", b"1.1\n")
check(".release symlink replaced, victim untouched",
      not os.path.islink(rel_link)
      and open(victim).read() == "victim-original\n")

# A1: tarball members escaping the extract dir are refused.
import io
def make_tar(path, members):
    with tarfile.open(path, "w:gz") as tf:
        for name, data, link in members:
            info = tarfile.TarInfo(name)
            if link is not None:
                info.type = tarfile.SYMTYPE
                info.linkname = link
                tf.addfile(info)
            else:
                info.size = len(data)
                tf.addfile(info, io.BytesIO(data))
base_members = [("veltrix-1.1/install.sh", b"#!/bin/bash\n", None),
                ("veltrix-1.1/VERSION", b"1.1\n", None),
                ("veltrix-1.1/bootstrap.sh", b"#!/bin/bash\n", None)]
make_tar(os.path.join(T, "escape.tar.gz"),
         base_members + [("veltrix-1.1/evil", None, "/etc/passwd")])
staged(good, open(os.path.join(T, "escape.tar.gz"), "rb").read())
try:
    H.extract_staged(caller, dict(good, path=os.path.join(caller.staged_dir, "veltrix-1.1.tar.gz")), os.path.join(T, "extract-escape"))
    check("extract refuses absolute symlink member", False)
except H.HelperError:
    check("extract refuses absolute symlink member", True)
make_tar(os.path.join(T, "traversal.tar.gz"),
         base_members + [("../evil.txt", b"x", None)])
staged(good, open(os.path.join(T, "traversal.tar.gz"), "rb").read())
try:
    H.extract_staged(caller, dict(good, path=os.path.join(caller.staged_dir, "veltrix-1.1.tar.gz")), os.path.join(T, "extract-traversal"))
    check("extract refuses .. traversal member", False)
except H.HelperError:
    check("extract refuses .. traversal member", True)

# A1: root staging is 0700 and a symlinked base is refused.
staging = H._ensure_root_staging()
check("root staging apply dir is 0700",
      (os.stat(staging).st_mode & 0o777) == 0o700)
shutil.rmtree(staging, ignore_errors=True)
link_base = os.path.join(T, "staging-link")
os.symlink(T, link_base)
os.environ["VELTRIX_UPDATE_ROOT_STAGING"] = link_base
try:
    H._ensure_root_staging()
    check("symlinked root staging base refused", False)
except H.HelperError:
    check("symlinked root staging base refused", True)
os.environ["VELTRIX_UPDATE_ROOT_STAGING"] = os.path.join(T, "root-staging")

# Delta candidate construction in root staging (A1/A4): registered tree
# copy is symlink-safe, delta applies, MANIFEST proves the result.
reg = os.path.join(T, "regtree")
os.makedirs(os.path.join(reg, "sub"), exist_ok=True)
for rel, data in [("VERSION", "1.0\n"), ("install.sh", "#!/bin/bash\n"),
                  ("bootstrap.sh", "#!/bin/bash\n"), ("keep.txt", "keep\n"),
                  ("changed.txt", "old\n"), ("removed.txt", "gone\n"),
                  ("sub/file.txt", "sub\n")]:
    with open(os.path.join(reg, rel), "w") as f:
        f.write(data)
os.symlink("/etc/passwd", os.path.join(reg, "evil-link"))
delta_top = os.path.join(T, "delta-extract", "veltrix-1.1")
os.makedirs(delta_top, exist_ok=True)
new_files = {"VERSION": "1.1\n", "install.sh": "#!/bin/bash\n",
             "bootstrap.sh": "#!/bin/bash\n", "keep.txt": "keep\n",
             "changed.txt": "new\n", "added.txt": "added\n",
             "sub/file.txt": "sub\n"}
for rel in ("VERSION", "changed.txt", "added.txt"):
    with open(os.path.join(delta_top, rel), "w") as f:
        f.write(new_files[rel])
import hashlib as _hl
with open(os.path.join(T, "delta-extract", "MANIFEST"), "w") as f:
    for rel in sorted(new_files):
        f.write("%s  %s\n" % (_hl.sha256(new_files[rel].encode()).hexdigest(), rel))
with open(os.path.join(T, "delta-extract", "DELETED"), "w") as f:
    f.write("removed.txt\n")
cand = H._build_delta_candidate(reg, os.path.join(T, "delta-extract"),
                                delta_top, os.path.join(T, "root-cand"))
check("delta candidate has new content",
      open(os.path.join(cand, "changed.txt")).read() == "new\n"
      and open(os.path.join(cand, "VERSION")).read() == "1.1\n")
check("delta candidate dropped DELETED + kept unchanged",
      not os.path.exists(os.path.join(cand, "removed.txt"))
      and open(os.path.join(cand, "keep.txt")).read() == "keep\n")
check("delta candidate did not copy escaping symlink",
      not os.path.lexists(os.path.join(cand, "evil-link")))
# Tampered MANIFEST must fail candidate construction.
with open(os.path.join(T, "delta-extract", "MANIFEST"), "a") as f:
    f.write("%s  ghost.txt\n" % ("0" * 64))
try:
    H._build_delta_candidate(reg, os.path.join(T, "delta-extract"),
                             delta_top, os.path.join(T, "root-cand2"))
    check("tampered delta MANIFEST refused in candidate", False)
except H.HelperError:
    check("tampered delta MANIFEST refused in candidate", True)

print("helper in-process: %d failure(s)" % len(fails))
sys.exit(1 if fails else 0)
PY
"$PY" "$T/helper_test.py" "$HELPER" "$T" "$T/files" "$FULL_SHA" "$FULL_SIZE" "$REPO" || fail "in-process validation failed"
pass "Part A: validation, staged-release, deps, GitHub verification, layout"

# ── Part B: CLI end to end (root only) ────────────────────────────────────────
if [ "$(id -u)" != 0 ]; then
    echo "SKIP: Part B needs root (helper CLI + runuser as nobody)"
    echo "update-helper-probe: ALL PASS (Part B skipped, not root)"
    exit 0
fi
command -v runuser >/dev/null 2>&1 || { echo "SKIP: Part B needs runuser"; echo "update-helper-probe: ALL PASS (Part B skipped, no runuser)"; exit 0; }
chmod 755 "$T"  # nobody must traverse the fixture dir

UHOME="$T/userhome"
REG="$UHOME/Downloads/veltrix-install/veltrix-1.0"
mkdir -p "$UHOME/.config/veltrix" "$UHOME/.local/share/veltrix-update/staged" "$REG"
printf '1.0\n' > "$UHOME/.config/veltrix/.release"
printf '1.0\n' > "$REG/VERSION"
printf '#!/bin/bash\nexit 0\n' > "$REG/install.sh"
printf '%s\n' "$REG" > "$UHOME/.config/veltrix/.dev"
chown -R nobody:nogroup "$UHOME"
export VELTRIX_UPDATE_TEST_UID="$(id -u nobody)"
export VELTRIX_UPDATE_TEST_HOME="$UHOME"

run_helper() { "$PY" "$HELPER" apply 2>"$T/helper.err"; echo "$?" > "$T/helper.rc"; cat "$T/helper.err"; }
helper_status() { "$PY" -c "import json; print(json.load(open('$UHOME/.local/share/veltrix-update/status.json'))['state'])" 2>/dev/null || echo "no-status"; }

stage_good() {
    cp "$T/files/veltrix-1.1.tar.gz" "$UHOME/.local/share/veltrix-update/staged/veltrix-1.1.tar.gz"
    cat > "$UHOME/.local/share/veltrix-update/staged/release.json" <<JSON
{"version": "1.1", "kind": "full", "filename": "veltrix-1.1.tar.gz", "sha256": "$FULL_SHA", "size": $FULL_SIZE, "downloaded_at": "2026-11-15T00:00:00Z"}
JSON
    chmod 644 "$UHOME/.local/share/veltrix-update/staged/veltrix-1.1.tar.gz" "$UHOME/.local/share/veltrix-update/staged/release.json"
    chown -R nobody:nogroup "$UHOME/.local/share/veltrix-update"
}
clear_staged() { rm -f "$UHOME/.local/share/veltrix-update/staged/"*; }

# Pins via install.sh's own marked block, run directly (A3 independence).
pins_via_install_sh() {
    REPO_DIR="$T/tree/veltrix-1.1" bash -c '
        source <(sed -n "/VELTRIX-DEPS-SHA-BEGIN/,/VELTRIX-DEPS-SHA-END/p" "$1")
        printf "%s" "$DEPS_LIST_SHA"' _ "$REPO/install.sh"
}

# ── B1. No staged release → exit 1 ────────────────────────────────────────────
clear_staged
OUT="$(run_helper)"; RC="$(cat "$T/helper.rc")"
[ "$RC" = 1 ] || fail "B1 expected exit 1, got $RC: $OUT"
echo "$OUT" | grep -q "no staged release" || fail "B1 wrong reason: $OUT"
pass "B1: no staged release → exit 1"

# ── B2. Tampered tarball → exit 1, hash mismatch, nothing touched ─────────────
stage_good
"$PY" - "$UHOME/.local/share/veltrix-update/staged/veltrix-1.1.tar.gz" <<'PY'
import sys
p = sys.argv[1]
with open(p, "r+b") as f:
    f.seek(100)
    b = f.read(1)
    f.seek(100)
    f.write(bytes([b[0] ^ 0xFF]))
PY
OUT="$(run_helper)"; RC="$(cat "$T/helper.rc")"
[ "$RC" = 1 ] || fail "B2 expected exit 1, got $RC: $OUT"
echo "$OUT" | grep -q "MISMATCH" || fail "B2 wrong reason: $OUT"
[ "$(helper_status)" = "failed" ] || fail "B2 status is not failed: $(helper_status)"
[ "$(cat "$UHOME/.config/veltrix/.release")" = "1.0" ] || fail "B2 touched .release"
pass "B2: tampered tarball → exit 1, SHA-256 mismatch, nothing touched"

# ── B3. Genuine tarball, no pins file → exit 2 (needs-interactive) ────────────
stage_good
printf '{}\n' > "$VELTRIX_UPDATE_APPS_FILE"
rm -f "$VELTRIX_UPDATE_PINS_FILE"
OUT="$(run_helper)"; RC="$(cat "$T/helper.rc")"
[ "$RC" = 2 ] || fail "B3 expected exit 2, got $RC: $OUT"
echo "$OUT" | grep -q "pins" || fail "B3 wrong reason: $OUT"
[ "$(helper_status)" = "needs-interactive" ] || fail "B3 status is not needs-interactive: $(helper_status)"
pass "B3: genuine tarball, no pins file → exit 2 needs-interactive"

# ── B4. Wrong pins → exit 2 ───────────────────────────────────────────────────
printf '%s\n' "$(printf '0%.0s' {1..64})" > "$VELTRIX_UPDATE_PINS_FILE"
OUT="$(run_helper)"; RC="$(cat "$T/helper.rc")"
[ "$RC" = 2 ] || fail "B4 expected exit 2, got $RC: $OUT"
echo "$OUT" | grep -q "system packages" || fail "B4 wrong reason: $OUT"
pass "B4: wrong pins → exit 2 needs-interactive"

# ── B5. Right pins (via install.sh), no apps choice → exit 2 ─────────────────
DEPS_SHA="$(pins_via_install_sh)"
[ -n "$DEPS_SHA" ] || fail "B5 could not compute the deps sha via install.sh"
printf '%s\n' "$DEPS_SHA" > "$VELTRIX_UPDATE_PINS_FILE"
rm -f "$VELTRIX_UPDATE_APPS_FILE"
OUT="$(run_helper)"; RC="$(cat "$T/helper.rc")"
[ "$RC" = 2 ] || fail "B5 expected exit 2, got $RC: $OUT"
echo "$OUT" | grep -q "apps choice" || fail "B5 wrong reason: $OUT"
pass "B5: right pins (install.sh method), no apps choice → exit 2"

# ── B6. Everything present → reaches bootstrap, fails closed (no pacman) ──────
printf '{}\n' > "$VELTRIX_UPDATE_APPS_FILE"
OUT="$(run_helper)"; RC="$(cat "$T/helper.rc")"
[ "$RC" = 1 ] || fail "B6 expected exit 1, got $RC: $OUT"
echo "$OUT" | grep -q "bootstrap" || fail "B6 wrong reason: $OUT"
[ "$(helper_status)" = "failed" ] || fail "B6 status is not failed: $(helper_status)"
[ "$(cat "$UHOME/.config/veltrix/.release")" = "1.0" ] || fail "B6 touched .release"
[ "$(cat "$REG/VERSION")" = "1.0" ] || fail "B6 touched the registered tree"
# Root staging cleaned up after the failed apply.
[ -z "$(ls -A "$VELTRIX_UPDATE_ROOT_STAGING" 2>/dev/null)" ] || fail "B6 left root staging behind"
pass "B6: everything present → reaches bootstrap, fails closed, staging cleaned"

# ── B7. Direct run without PKEXEC_UID and without the test override → exit 1 ──
unset VELTRIX_UPDATE_TEST_UID VELTRIX_UPDATE_TEST_HOME
if "$PY" "$HELPER" apply >/dev/null 2>"$T/no-uid.err"; then fail "B7 succeeded without a caller"; fi
grep -q "PKEXEC_UID" "$T/no-uid.err" || fail "B7 wrong reason: $(cat "$T/no-uid.err")"
pass "B7: no PKEXEC_UID and no test override → refuses"
export VELTRIX_UPDATE_TEST_UID="$(id -u nobody)"
export VELTRIX_UPDATE_TEST_HOME="$UHOME"

# ── B8. Kind/filename mismatch → exit 1 before anything else ─────────────────
cp "$T/files/veltrix-1.1.tar.gz" "$UHOME/.local/share/veltrix-update/staged/veltrix-1.1-delta-from-1.0.tar.gz"
cat > "$UHOME/.local/share/veltrix-update/staged/release.json" <<JSON
{"version": "1.1", "kind": "full", "filename": "veltrix-1.1-delta-from-1.0.tar.gz", "sha256": "$FULL_SHA", "size": $FULL_SIZE}
JSON
chown -R nobody:nogroup "$UHOME/.local/share/veltrix-update"
OUT="$(run_helper)"; RC="$(cat "$T/helper.rc")"
[ "$RC" = 1 ] || fail "B8 expected exit 1, got $RC: $OUT"
echo "$OUT" | grep -q "kind=full" || fail "B8 wrong reason: $OUT"
[ "$(cat "$REG/VERSION")" = "1.0" ] || fail "B8 touched the registered tree"
pass "B8: kind=full with delta filename → refused, tree untouched"

# ── B9. Pre-planted status.json symlink → victim untouched ───────────────────
printf 'victim-original\n' > "$T/victim.txt"
rm -f "$UHOME/.local/share/veltrix-update/status.json"
ln -s "$T/victim.txt" "$UHOME/.local/share/veltrix-update/status.json"
clear_staged
OUT="$(run_helper)"; RC="$(cat "$T/helper.rc")"
[ "$RC" = 1 ] || fail "B9 expected exit 1, got $RC: $OUT"
[ "$(cat "$T/victim.txt")" = "victim-original" ] || fail "B9 wrote through the status.json symlink"
[ ! -L "$UHOME/.local/share/veltrix-update/status.json" ] || fail "B9 left the symlink in place"
pass "B9: status.json symlink replaced, victim untouched"

echo "update-helper-probe: ALL PASS"
