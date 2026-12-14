#!/usr/bin/env bash
# Called ONLY by the private smoke-session harnesses. It kills its own Settings,
# never the shell, and checks the actual app through the exported Request door.
set -euo pipefail
[ "${VELTRIX_SETTINGS_CHECK_ISOLATED:-}" = 1 ] || { echo 'Refusing a Settings crash walk outside the smoke session' >&2; exit 1; }
ipc=$1; out=$2
mkdir -p "$out"
get_pid() {
    gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
        --method org.freedesktop.DBus.GetConnectionUnixProcessID "$1" | sed -n 's/.*uint32 \([0-9]*\).*/\1/p'
}
# Every assertion below names itself and dumps the process/IPC state it saw.
# Bare `[ … ]` under `set -e` (the old shape) exits 1 printing nothing, which
# is how CI #32's settings-process gate failed with the Settings UI tree
# sitting in the artifact and no line saying which check died.
diag() {
    echo '─── settings-process diagnostics ───' >&2
    local name pid
    for name in org.veltrix.Shell org.veltrix.Settings; do
        pid=$(get_pid "$name" 2>/dev/null || true)
        echo "$name owner pid: ${pid:-<none>}" >&2
        if [ -n "$pid" ] && [ -d "/proc/$pid" ]; then
            echo "  exe:  $(readlink "/proc/$pid/exe" 2>/dev/null || echo '<unreadable>')" >&2
            echo "  comm: $(cat "/proc/$pid/comm" 2>/dev/null || echo '<unreadable>')" >&2
            echo "  cmdline: $(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)" >&2
        fi
    done
    echo 'pgrep -a -f veltrix:' >&2
    pgrep -a -f veltrix >&2 || echo '  <none>' >&2
    echo 'ps (veltrix/gjs):' >&2
    ps -eo pid=,comm=,args= | grep -E 'veltrix|gjs' | grep -v grep >&2 || echo '  <none>' >&2
}
fail() { echo "FAIL: $*" >&2; diag; exit 1; }
expect_ok() {
    local reply
    reply=$("$ipc" "$@" 2>&1) || fail "veltrix-ipc $* exited non-zero: $reply"
    [ "$reply" = ok ] || fail "veltrix-ipc $* replied '$reply', want 'ok'"
}
wait_page() {
    for i in $(seq 60); do
        "$ipc" queryUI "$1" > "$out/settings-ui.json" \
            || fail "veltrix-ipc queryUI $1 exited non-zero"
        if python -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("count",0)>0 else 1)' "$out/settings-ui.json"; then return; fi
        sleep 0.2
    done
    echo "Settings did not map $1; last queryUI reply:" >&2
    cat "$out/settings-ui.json" >&2
    fail "Settings did not map $1"
}
expect_ok settingsPage appearance
wait_page .appearance-page@settings
first=$(get_pid org.veltrix.Settings); shell=$(get_pid org.veltrix.Shell)
[ -n "$first" ] || fail 'org.veltrix.Settings has no owner pid after appearance mapped'
[ -n "$shell" ] || fail 'org.veltrix.Shell has no owner pid'
[ "$first" != "$shell" ] || fail "Settings and shell share pid $first — not separate processes"
for item in "$shell:veltrix-shell" "$first:veltrix-settings"; do
    pid=${item%%:*}; name=${item#*:}
    exe=$(basename "$(readlink "/proc/$pid/exe")")
    [ "$exe" = "$name" ] || fail "pid $pid exe is '$exe', want '$name'"
    # The kernel truncates comm to 15 chars (TASK_COMM_LEN is 16 incl. the
    # NUL), and "veltrix-settings" is 16 — its comm is "veltrix-setting",
    # never the full name. Asserting comm == name (the old check) therefore
    # failed deterministically on every run that got this far: CI #32 died
    # here with the appearance page already mapped. The exe check above
    # still pins the full identity; comm asserts the kernel-visible name.
    comm=$(cat "/proc/$pid/comm")
    [ "$comm" = "${name:0:15}" ] || fail "pid $pid comm is '$comm', want '${name:0:15}' (kernel-truncated '$name')"
done
echo 'PASS shell and Settings use their own native executables'
expect_ok settingsPage widgets
wait_page .widgets-page@settings
[ "$first" = "$(get_pid org.veltrix.Settings)" ] \
    || fail "Settings pid changed on page switch ($first -> $(get_pid org.veltrix.Settings 2>/dev/null || echo none))"
echo 'PASS Settings reuses one process and queryUI crosses the boundary'
kill -KILL "$first"
for i in $(seq 30); do
    if ! get_pid org.veltrix.Settings >/dev/null 2>&1; then break; fi
    sleep 0.1
done
"$ipc" dumpState >/dev/null || fail 'veltrix-ipc dumpState failed after Settings was killed'
[ "$shell" = "$(get_pid org.veltrix.Shell)" ] \
    || fail "shell pid changed after Settings crash ($shell -> $(get_pid org.veltrix.Shell 2>/dev/null || echo none))"
echo 'PASS Settings crash leaves the same shell alive'
expect_ok settingsPage widgets
wait_page .widgets-page@settings
second=$(get_pid org.veltrix.Settings)
[ -n "$second" ] || fail 'org.veltrix.Settings has no owner pid after reopen'
[ "$first" != "$second" ] || fail "Settings reopened with the same pid $first"
echo 'PASS Settings reopens and renders the remote widget catalogue'
kill -TERM "$second"
for i in $(seq 30); do
    if ! get_pid org.veltrix.Settings >/dev/null 2>&1; then break; fi
    sleep 0.1
done
if get_pid org.veltrix.Settings >/dev/null 2>&1; then fail 'Settings did not exit'; fi
echo SETTINGS_PROCESS_OK
