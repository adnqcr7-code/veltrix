#!/bin/bash
# session-launcher-probe — the greeter-loop prevention, as fixtures.
#
#   bash scripts/dev/session-launcher-probe.sh
#
# bin/veltrix used to discard both streams and exec uwsm unchecked: a
# session dying seconds after a correct password bounced to a fresh
# greeter with the reason nowhere (2026-12-28). The launchers now route
# output to the journal, preflight what would kill the session anyway,
# and leave a breadcrumb the greeter card shows; veltrix-doctor gained a
# "Last login" section that reads all of it from a TTY.
#
# Everything runs against a fake PATH (stub uwsm/Hyprland/systemd-cat/
# faillock), a fixture HOME and XDG_RUNTIME_DIR, and a breadcrumb path in
# the fixture — no real session, journal, or /var/tmp is touched. PATH is
# a symlink farm of just the coreutils the scripts need, so "uwsm missing"
# means missing even on a machine that has uwsm installed.
#
# Exit code is the gate: any FAIL exits non-zero.

set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d /tmp/veltrix-session-probe.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

failures=0
check() { # $1=name $2=0/1 ok
    if [ "$2" -eq 0 ]; then echo "   ok   $1"; else echo "   FAIL $1"; failures=$((failures + 1)); fi
}
contains() { case "$1" in *"$2"*) return 0 ;; *) return 1 ;; esac; }

# ── Fixture ──────────────────────────────────────────────────────────────────
FARM="$WORK/farm"; STUBS="$WORK/stubs"
mkdir -p "$FARM" "$STUBS"
for tool in cat chmod cut date df find grep head id ls mkdir mv rm sed sleep tail timeout tr basename dirname wc awk; do
    src="$(command -v "$tool" 2>/dev/null)" && ln -s "$src" "$FARM/$tool"
done

# systemd-cat stub: capture "tag: line" to $JOURNAL_CAPTURE.
cat > "$STUBS/systemd-cat" <<'EOF'
#!/bin/bash
tag="?"
while [ $# -gt 0 ]; do case "$1" in -t) tag="$2"; shift 2 ;; *) shift ;; esac; done
while IFS= read -r line; do printf '%s: %s\n' "$tag" "$line" >> "$JOURNAL_CAPTURE"; done
EOF
# uwsm stub: behaviour from UWSM_STUB_MODE (exit-fast|sleep), records argv+AQ.
cat > "$STUBS/uwsm" <<'EOF'
#!/bin/bash
printf 'uwsm argv: %s\n' "$*" >> "$UWSM_CALLS"
printf 'uwsm AQ_DRM_DEVICES=%s\n' "${AQ_DRM_DEVICES-<unset>}" >> "$UWSM_CALLS"
echo "uwsm stub session output"
case "${UWSM_STUB_MODE:-exit-fast}" in
    sleep) sleep "${UWSM_STUB_SLEEP:-2}"; exit "${UWSM_STUB_RC:-0}" ;;
    *) exit "${UWSM_STUB_RC:-3}" ;;
esac
EOF
cat > "$STUBS/start-hyprland" <<'EOF'
#!/bin/bash
exit 0
EOF
cat > "$STUBS/Hyprland" <<'EOF'
#!/bin/bash
if [ "${HYPR_STUB_FAIL:-0}" = 1 ]; then
    echo "Hyprland: error while loading shared libraries: libdisplay-info.so.3: cannot open" >&2
    exit 127
fi
echo "Hyprland 0.56.0 (stub)"
exit 0
EOF
cat > "$STUBS/veltrix-hyalo" <<'EOF'
#!/bin/bash
if [ "${HYALO_STUB_FAIL:-0}" = 1 ]; then
    echo "veltrix-hyalo: error while loading shared libraries: libdisplay-info.so.3: cannot open" >&2
    exit 127
fi
echo "veltrix-hyalo 0.0.0-stub"
exit 0
EOF
cat > "$STUBS/faillock" <<'EOF'
#!/bin/bash
echo "$2:"
echo "When                Type  Source                                           Valid"
echo "2026-12-28 14:00:00 TTY   /dev/tty3                                        V"
echo "2026-12-28 14:01:00 TTY   /dev/tty3                                        V"
echo "2026-12-28 14:02:00 TTY   /dev/tty3                                        V"
EOF
chmod +x "$STUBS"/*

# A fresh fixture HOME/runtime/breadcrumb/journal per case.
setup_case() {
    CASE="$WORK/case-$1"
    mkdir -p "$CASE/home/.config/veltrix" "$CASE/home/.config/uwsm" "$CASE/runtime" "$CASE/var-tmp"
    : > "$CASE/journal"; : > "$CASE/uwsm-calls"
    printf 'hl.config({})\n' > "$CASE/hyprland.lua"
}
run_launcher() { # $1=launcher; env knobs passed through the environment
    env -i \
        PATH="${CASE_PATH:-$STUBS:$FARM}" \
        HOME="$CASE/home" USER=probeuser \
        ${XDG_RUNTIME_DIR_SET:-XDG_RUNTIME_DIR="$CASE/runtime"} \
        JOURNAL_CAPTURE="$CASE/journal" UWSM_CALLS="$CASE/uwsm-calls" \
        VELTRIX_SESSION_FAILURE_FILE="$CASE/var-tmp/last-session-failure" \
        VELTRIX_HYPRLAND_CONFIG="${VELTRIX_HYPRLAND_CONFIG:-$CASE/hyprland.lua}" \
        VELTRIX_SESSION_FAILURE_WINDOW_S="${VELTRIX_SESSION_FAILURE_WINDOW_S:-15}" \
        UWSM_STUB_MODE="${UWSM_STUB_MODE:-exit-fast}" \
        UWSM_STUB_RC="${UWSM_STUB_RC:-3}" \
        UWSM_STUB_SLEEP="${UWSM_STUB_SLEEP:-2}" \
        HYPR_STUB_FAIL="${HYPR_STUB_FAIL:-0}" \
        HYALO_STUB_FAIL="${HYALO_STUB_FAIL:-0}" \
        AQ_DRM_DEVICES="${AQ_DRM_DEVICES-}" \
        /bin/bash "$REPO/bin/$1" > "$CASE/stdout" 2> "$CASE/stderr"
    echo $?
}
breadcrumb() { cat "$CASE/var-tmp/last-session-failure" 2>/dev/null; }
journal() { cat "$CASE/journal" 2>/dev/null; }
load_log() { cat "$CASE/runtime/veltrix-session-load-error.log" 2>/dev/null; }
reset_knobs() {
    CASE_PATH=""; XDG_RUNTIME_DIR_SET=""; VELTRIX_HYPRLAND_CONFIG=""
    VELTRIX_SESSION_FAILURE_WINDOW_S=""; UWSM_STUB_MODE=""; UWSM_STUB_RC=""
    UWSM_STUB_SLEEP=""; HYPR_STUB_FAIL=""; HYALO_STUB_FAIL=""; AQ_DRM_DEVICES=""
}

# ── Static: no session launcher discards its streams ─────────────────────────
for f in bin/veltrix bin/veltrix-hyalo-session; do
    if grep -Eq '^[[:space:]]*exec 1>/dev/null' "$REPO/$f"; then
        check "$f does not discard session output" 1
    else
        check "$f does not discard session output" 0
    fi
done

# ── Preflight failures name themselves and leave the breadcrumb ──────────────
reset_knobs; setup_case missing-uwsm
mkdir -p "$CASE/stubs"; cp "$STUBS/systemd-cat" "$STUBS/start-hyprland" "$STUBS/Hyprland" "$CASE/stubs/"
CASE_PATH="$CASE/stubs:$FARM"
rc="$(run_launcher veltrix)"
check "missing uwsm: launcher exits non-zero" "$([ "$rc" -ne 0 ]; echo $?)"
contains "$(load_log)" "uwsm not found"; check "missing uwsm: load-error log names it" $?
contains "$(breadcrumb)" "reason=preflight:"; check "missing uwsm: breadcrumb written" $?
contains "$(breadcrumb)" "uwsm not found"; check "missing uwsm: breadcrumb names it" $?
contains "$(journal)" "veltrix-session:"; check "missing uwsm: reason reached the journal" $?

reset_knobs; setup_case hyprland-loader; HYPR_STUB_FAIL=1
rc="$(run_launcher veltrix)"
check "Hyprland loader death: exits non-zero" "$([ "$rc" -ne 0 ]; echo $?)"
contains "$(load_log)" "Hyprland cannot load"; check "Hyprland loader death: named in load-error log" $?
contains "$(load_log)" "libdisplay-info.so.3"; check "Hyprland loader death: loader line kept" $?
contains "$(breadcrumb)" "Hyprland cannot load"; check "Hyprland loader death: breadcrumb names it" $?

reset_knobs; setup_case missing-config; VELTRIX_HYPRLAND_CONFIG="$CASE/nope.lua"
rc="$(run_launcher veltrix)"
check "missing config: exits non-zero" "$([ "$rc" -ne 0 ]; echo $?)"
contains "$(breadcrumb)" "Hyprland config missing"; check "missing config: breadcrumb names it" $?

reset_knobs; setup_case home-not-dir
rm -rf "$CASE/home"; : > "$CASE/home"   # a file, not a dir: fails even as root
rc="$(run_launcher veltrix)"
check "HOME not a writable directory: exits non-zero" "$([ "$rc" -ne 0 ]; echo $?)"
contains "$(breadcrumb)" "HOME"; check "HOME not a writable directory: breadcrumb names it" $?

reset_knobs; setup_case no-runtime; XDG_RUNTIME_DIR_SET="XDG_RUNTIME_DIR="
rc="$(run_launcher veltrix)"
check "XDG_RUNTIME_DIR unset: exits non-zero" "$([ "$rc" -ne 0 ]; echo $?)"
contains "$(breadcrumb)" "XDG_RUNTIME_DIR"; check "XDG_RUNTIME_DIR unset: breadcrumb names it" $?

# ── Stale AQ_DRM_DEVICES is dropped with a warning, session still starts ─────
reset_knobs; setup_case aq-stale
: > "$CASE/card9"
AQ_DRM_DEVICES="/dev/dri/card-gone:$CASE/card9" UWSM_STUB_MODE=sleep UWSM_STUB_SLEEP=0 UWSM_STUB_RC=0 VELTRIX_SESSION_FAILURE_WINDOW_S=1
rc="$(run_launcher veltrix)"
check "stale AQ node: session still starts (rc 0)" "$([ "$rc" -eq 0 ]; echo $?)"
contains "$(journal)" "dropping stale AQ_DRM_DEVICES node /dev/dri/card-gone"
check "stale AQ node: warning logged" $?
contains "$(cat "$CASE/uwsm-calls")" "AQ_DRM_DEVICES=$CASE/card9"
check "stale AQ node: only the live node reaches uwsm" $?

reset_knobs; setup_case aq-all-stale
AQ_DRM_DEVICES="/dev/dri/card-gone" UWSM_STUB_MODE=sleep UWSM_STUB_SLEEP=0 UWSM_STUB_RC=0 VELTRIX_SESSION_FAILURE_WINDOW_S=1
rc="$(run_launcher veltrix)"
contains "$(cat "$CASE/uwsm-calls")" "AQ_DRM_DEVICES=<unset>"
check "all AQ nodes stale: variable unset for uwsm" $?

# A stale node in the uwsm env file (sourced after the launcher, so the
# launcher cannot clean it) is at least named in the journal.
reset_knobs; setup_case aq-env-file
printf 'export AQ_DRM_DEVICES=/dev/dri/card-gone\n' > "$CASE/home/.config/uwsm/env-hyprland"
UWSM_STUB_MODE=sleep UWSM_STUB_SLEEP=0 UWSM_STUB_RC=0 VELTRIX_SESSION_FAILURE_WINDOW_S=1
rc="$(run_launcher veltrix)"
contains "$(journal)" "env-hyprland"
check "stale AQ node in uwsm env file: file named in journal" $?

# ── Fast death: breadcrumb + journal + exit code preserved ───────────────────
reset_knobs; setup_case fast-death; UWSM_STUB_RC=3
rc="$(run_launcher veltrix)"
check "fast death: wrapper exits with the session's code" "$([ "$rc" -eq 3 ]; echo $?)"
contains "$(breadcrumb)" "exit_code=3"; check "fast death: breadcrumb carries exit code" $?
contains "$(breadcrumb)" "session=veltrix"; check "fast death: breadcrumb names the session" $?
contains "$(breadcrumb)" "reason=session exited after"; check "fast death: breadcrumb reason is readable" $?
contains "$(journal)" "uwsm stub session output"; check "fast death: session output reached the journal (not swallowed)" $?
contains "$(load_log)" "session exited after"; check "fast death: load-error log has the reason for doctor" $?
# Breadcrumb is world-readable so the greeter user can show it.
perm="$(stat -c %a "$CASE/var-tmp/last-session-failure" 2>/dev/null)"
check "fast death: breadcrumb is 0644" "$([ "$perm" = 644 ]; echo $?)"

# ── A session that survives the window clears the note ───────────────────────
reset_knobs; setup_case good-session
printf 'version=1\nsession=veltrix\nstarted=1\nduration_s=2\nexit_code=1\nreason=old failure\n' \
    > "$CASE/var-tmp/last-session-failure"
UWSM_STUB_MODE=sleep UWSM_STUB_SLEEP=2 UWSM_STUB_RC=0 VELTRIX_SESSION_FAILURE_WINDOW_S=1
rc="$(run_launcher veltrix)"
check "good session: rc 0" "$([ "$rc" -eq 0 ]; echo $?)"
check "good session: old breadcrumb cleared" "$([ ! -e "$CASE/var-tmp/last-session-failure" ]; echo $?)"

# A late non-zero exit (crash after real use, not a login bounce) writes none.
reset_knobs; setup_case late-crash
UWSM_STUB_MODE=sleep UWSM_STUB_SLEEP=2 UWSM_STUB_RC=5 VELTRIX_SESSION_FAILURE_WINDOW_S=1
rc="$(run_launcher veltrix)"
check "late crash: rc preserved" "$([ "$rc" -eq 5 ]; echo $?)"
check "late crash: no breadcrumb (not a login failure)" "$([ ! -e "$CASE/var-tmp/last-session-failure" ]; echo $?)"

# ── Hyalo launcher: same contract ────────────────────────────────────────────
reset_knobs; setup_case hyalo-loader; HYALO_STUB_FAIL=1
rc="$(run_launcher veltrix-hyalo-session)"
check "hyalo loader death: exits non-zero" "$([ "$rc" -ne 0 ]; echo $?)"
contains "$(breadcrumb)" "session=veltrix-hyalo"; check "hyalo loader death: breadcrumb names the session" $?
contains "$(breadcrumb)" "libdisplay-info.so.3"; check "hyalo loader death: breadcrumb keeps the loader line" $?

reset_knobs; setup_case hyalo-fast-death; UWSM_STUB_RC=4
rc="$(run_launcher veltrix-hyalo-session)"
check "hyalo fast death: rc preserved" "$([ "$rc" -eq 4 ]; echo $?)"
contains "$(breadcrumb)" "exit_code=4"; check "hyalo fast death: breadcrumb written" $?
contains "$(journal)" "uwsm stub session output"; check "hyalo fast death: output reached the journal" $?

# ── veltrix-doctor "Last login" against a fixture with planted faults ────────
reset_knobs; setup_case doctor-faults
printf 'version=1\nsession=veltrix\nuser=probeuser\nstarted=9999999999\nduration_s=2\nexit_code=3\nreason=session exited after 2s with code 3\n' \
    > "$CASE/var-tmp/last-session-failure"
printf 'uwsm not found in PATH\n' > "$CASE/runtime/veltrix-session-load-error.log"
printf 'export AQ_DRM_DEVICES=/dev/dri/card-gone\nif [ ; then\n' > "$CASE/home/.config/uwsm/env-hyprland"
doctor_out="$(env -i PATH="$STUBS:$FARM" HOME="$CASE/home" USER=probeuser \
    XDG_RUNTIME_DIR="$CASE/runtime" \
    VELTRIX_SESSION_FAILURE_FILE="$CASE/var-tmp/last-session-failure" \
    VELTRIX_DOCTOR_OWNER="not-the-owner" \
    /bin/bash "$REPO/bin/veltrix-doctor" 2>/dev/null)"
contains "$doctor_out" "## Last login"; check "doctor: Last login section present" $?
contains "$doctor_out" "session exited after 2s with code 3"; check "doctor: breadcrumb shown" $?
contains "$doctor_out" "uwsm not found in PATH"; check "doctor: session load-error log shown" $?
contains "$doctor_out" "faillock (not-the-owner): 3 recorded failure(s)"; check "doctor: faillock state shown" $?
contains "$doctor_out" "SYNTAX ERROR"; check "doctor: uwsm env syntax error flagged" $?
contains "$doctor_out" "AQ_DRM_DEVICES node /dev/dri/card-gone"; check "doctor: stale AQ node flagged" $?
contains "$doctor_out" "not owned by not-the-owner"; check "doctor: foreign-owned config files flagged" $?
contains "$doctor_out" "disk headroom:"; check "doctor: disk headroom shown" $?

reset_knobs; setup_case doctor-clean
doctor_out="$(env -i PATH="$STUBS:$FARM" HOME="$CASE/home" USER="$(id -un)" \
    XDG_RUNTIME_DIR="$CASE/runtime" \
    VELTRIX_SESSION_FAILURE_FILE="$CASE/var-tmp/last-session-failure" \
    /bin/bash "$REPO/bin/veltrix-doctor" 2>/dev/null)"
contains "$doctor_out" "last session failure: none recorded"; check "doctor clean: no failure recorded" $?
contains "$doctor_out" "uwsm env: $CASE/home/.config/uwsm/env absent"; check "doctor clean: absent env files said plainly" $?

echo
if [ "$failures" -eq 0 ]; then
    echo "ALL SESSION-LAUNCHER CHECKS PASS"
else
    echo "$failures FAILURE(S)"
    exit 1
fi
