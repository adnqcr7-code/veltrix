#!/bin/bash
# cloud-check — hermetic proof of bin/veltrix-cloud against a FAKE rclone.
#
# The CI/dev host has no rclone (and no cloud account to sign into), so this
# puts a stub `rclone` on PATH that simulates config create/delete,
# listremotes, obscure and mount (a symlink to a backing folder, held by a
# sleeping process — the shape veltrix-cloud's direct-background fallback
# manages). It proves the CLI contract, token redaction, config perms,
# mount/unmount/disconnect/doctor logic. iCloud is absent by owner
# decision (2026-12-28) and the absence is asserted below.
# It does NOT prove real rclone, FUSE, OAuth or the systemd unit at runtime;
# the unit file is checked as text only.
set -uo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/home" "$TMP/run"
export HOME="$TMP/home" XDG_RUNTIME_DIR="$TMP/run" XDG_CONFIG_HOME="$TMP/home/.config"
export VELTRIX_CLOUD_NO_SYSTEMD=1 VELTRIX_CLOUD_MOUNT_TIMEOUT=5
export PATH="$TMP/bin:/usr/bin:/bin"

cat > "$TMP/bin/rclone" <<'EOF'
#!/usr/bin/env python3
import configparser, os, sys, time
cfg = os.environ.get("RCLONE_CONFIG") or os.path.join(
    os.environ.get("XDG_CONFIG_HOME", os.path.expanduser("~/.config")), "rclone", "rclone.conf")
args = sys.argv[1:]
def load():
    p = configparser.ConfigParser(interpolation=None)
    if os.path.isfile(cfg): p.read(cfg)
    return p
def save(p):
    os.makedirs(os.path.dirname(cfg), exist_ok=True)
    with open(cfg, "w") as f: p.write(f)
if args[:1] == ["version"]:
    print("rclone v0.0.0-fake")
elif args[:1] == ["listremotes"]:
    p = load()
    for s in p.sections(): print("%s: %s" % (s, p.get(s, "type", fallback="?")))
elif args[:2] == ["config", "create"]:
    name, backend, opts = args[2], args[3], args[4:]
    p = load(); p[name] = {"type": backend, "token": "FAKE-TOKEN-SECRET"}
    for o in opts:
        k, _, v = o.partition("="); p[name][k] = v
    save(p)
    backing = os.path.join(os.path.expanduser("~"), ".fake-remote", name)
    os.makedirs(backing, exist_ok=True)
    open(os.path.join(backing, "hello.txt"), "w").write("from " + name)
    # Real rclone prints the new remote INCLUDING its token — the leak
    # veltrix-cloud must swallow.
    print('{"%s": {"type": "%s", "token": "FAKE-TOKEN-SECRET"}}' % (name, backend))
elif args[:2] == ["config", "delete"]:
    p = load(); p.remove_section(args[2]); save(p)
elif args[:1] == ["obscure"]:
    import base64; print("obscured-" + base64.b64encode(args[1].encode()).decode())
elif args[:1] == ["mount"]:
    name, path = args[1].rstrip(":"), args[2]
    assert "--vfs-cache-mode" in args and "writes" in args
    backing = os.path.join(os.path.expanduser("~"), ".fake-remote", name)
    if os.path.isdir(path) and not os.path.islink(path): os.rmdir(path)
    os.symlink(backing, path)
    while True: time.sleep(60)
else:
    print("fake rclone: unknown", args, file=sys.stderr); sys.exit(1)
EOF
chmod +x "$TMP/bin/rclone"
CLOUD="$REPO/bin/veltrix-cloud"
FAIL=0
check() { # check <label> <python-expr-on-$OUT-as-json or shell test result>
    if [ "$2" = "0" ]; then echo "ok   $1"; else echo "FAIL $1"; FAIL=1; fi
}
jget() { python3 -c "import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1"; }

OUT="$("$CLOUD" providers)"; echo "$OUT" | jget "[p['id'] for p in d]" | grep -q "google-drive.*onedrive.*dropbox.*box.*pcloud.*mega.*webdav.*s3"
check "providers lists all eight rclone providers" $?
echo "$OUT" | grep -qi icloud && check "no iCloud provider anywhere (owner decision)" 1 || check "no iCloud provider anywhere (owner decision)" 0
"$CLOUD" connect icloud-web >/dev/null 2>&1; [ $? -eq 2 ]
check "connecting a removed provider is refused" $?

OUT="$("$CLOUD" connect google-drive gdrive)"; echo "$OUT" | grep -q '"ok": true'
check "connect google-drive ok" $?
echo "$OUT" | grep -q "FAKE-TOKEN" && check "connect output leaks no token" 1 || check "connect output leaks no token" 0
[ "$(stat -c %a "$XDG_CONFIG_HOME/rclone/rclone.conf")" = "600" ]
check "rclone config is mode 600" $?

OUT="$("$CLOUD" list)"; echo "$OUT" | jget "d['remotes'][0]['mounted']" | grep -qx False
check "list: gdrive present, unmounted" $?
echo "$OUT" | jget "d['remotes'][0]['mount_path']" | grep -q "Cloud/gdrive$"
check "list: mount_path is ~/Cloud/gdrive" $?

OUT="$("$CLOUD" mount gdrive)"; echo "$OUT" | grep -q '"mounted": true'
check "mount gdrive (direct fallback)" $?
[ "$(cat "$HOME/Cloud/gdrive/hello.txt")" = "from gdrive" ]
check "mounted folder shows remote files" $?
OUT="$("$CLOUD" status)"; echo "$OUT" | jget "d['remotes'][0]['mount_state']" | grep -qx mounted
check "status: mount_state=mounted" $?

chmod 644 "$XDG_CONFIG_HOME/rclone/rclone.conf"
OUT="$("$CLOUD" doctor)"; [ "$(stat -c %a "$XDG_CONFIG_HOME/rclone/rclone.conf")" = "600" ]
check "doctor fixes config perms back to 600" $?
"$CLOUD" doctor --plain | grep -q "gdrive: mounted and readable"
check "doctor --plain speaks plain words" $?

OUT="$(VELTRIX_CLOUD_PASSWORD='hunter2-secret' "$CLOUD" connect webdav dav --url https://dav.example.com --user adnan)"
echo "$OUT" | grep -q '"ok": true'; check "connect webdav via env password" $?
grep -q "hunter2-secret" "$XDG_CONFIG_HOME/rclone/rclone.conf" \
    && check "webdav password not stored in plain text" 1 \
    || check "webdav password not stored in plain text" 0

OUT="$(VELTRIX_CLOUD_SECRET_ACCESS_KEY='s3-secret-value' "$CLOUD" connect s3 bucket --access-key-id AKIAEXAMPLE --region ca-central-1)"
echo "$OUT" | grep -q '"ok": true' && ! echo "$OUT" | grep -q "s3-secret"
check "connect s3 via env secret, secret not echoed" $?

"$CLOUD" connect google-drive '../evil' >/dev/null 2>&1; [ $? -eq 2 ]
check "path-traversal account name refused" $?
"$CLOUD" mount nosuch >/dev/null 2>&1; [ $? -ne 0 ]
check "mounting an unknown account fails" $?

OUT="$("$CLOUD" mount-all)"; echo "$OUT" | jget "len(d['results'])" | grep -qx 3
check "mount-all mounts every account" $?

OUT="$("$CLOUD" disconnect gdrive)"; echo "$OUT" | grep -q '"disconnected": true'
check "disconnect gdrive" $?
OUT="$("$CLOUD" list)"; echo "$OUT" | jget "[r['name'] for r in d['remotes']]" | grep -qv gdrive
check "disconnected account gone from list" $?
[ -d "$HOME/Cloud/gdrive" ] && [ ! -L "$HOME/Cloud/gdrive" ]
check "mount folder restored as plain folder after disconnect" $?
"$CLOUD" unmount dav >/dev/null; "$CLOUD" unmount bucket >/dev/null

# Unit file: the contract veltrix-cloud mount relies on, as text.
U="$REPO/bin/veltrix-cloud@.service"
grep -q "ExecStart=/usr/bin/rclone mount %i: %h/Cloud/%i --vfs-cache-mode writes" "$U" \
    && grep -q "ExecStop=-/usr/bin/fusermount3 -u %h/Cloud/%i" "$U" \
    && grep -q "Restart=on-failure" "$U" \
    && grep -q "After=network-online.target" "$U"
check "systemd template: mount cmd, clean unmount, restart, network order" $?

[ $FAIL -eq 0 ] && echo "cloud-check: ALL OK (fake rclone; real rclone/FUSE/OAuth untested here)" \
                || echo "cloud-check: FAILURES above"
exit $FAIL
