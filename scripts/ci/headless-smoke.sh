#!/bin/bash
# ─────────────────────────────────────────────────────────────────────────────
# headless-smoke.sh — CI boot smoke test for the Veltrix UI.
#
# What this proves on every PR, with no GPU and no display:
#   1. scripts/bundle.sh still produces a shell bundle from PLAIN ARCH PACKAGES
#      (CI's other jobs don't bundle).
#   2. The shipped config/hypr/hyprland.lua still parses and boots Hyprland.
#   3. The shell bundle BOOTS on that Hyprland and stays alive.
#   4. The IPC door responds (`org.veltrix.Shell`; AGS's `io.Astal.ags`
#      compatibility door was closed on 2026-09-23, tech-debt #76).
#   5. Screenshots (grim) are captured for HUMAN review — deliberately NOT a
#      pixel diff (fragile, rejected); a person glances at the artifact.
#
# ⚠️ WHAT IT NO LONGER PROVES (2026-08-18). It used to build the pinned
# Astal/AGS stack from source, which doubled as proof that install.sh's source
# path still worked. That stack is gone — the shell hosts itself (ui/lib/veltrix-kit/platform/host.ts)
# and bundles itself (scripts/bundle.sh) — and the ONE package left,
# libastal-auth, is the lockscreen's PAM wrapper, which this smoke does not
# bundle or boot. So install.sh's from-source fallback is covered by the VM
# sweep now, not here. That is also why the dependency-cache tarball and its
# cache key are gone from ci.yml: there is nothing left to cache.
#
# How "headless" actually works — vkms, not a headless backend: Hyprland cannot
# run with zero DRM devices (aquamarine's GBM allocator needs a node; its
# headless backend alone fails with "no allocator available", and
# HYPRLAND_HEADLESS_ONLY is set by hyprtester but read by nothing — verified
# against Hyprland v0.55.2 AND main). So the CI job loads the kernel's vkms
# (virtual KMS) module on the runner VM and hands /dev/dri to this container;
# mesa renders on it with kms_swrast/llvmpipe (software GL). seatd provides the
# seat session, systemd-udevd lets aquamarine enumerate the device.
#
# Runs INSIDE a privileged archlinux:latest container (docker run, see the
# `smoke` job in ci.yml). Hyprland refuses to run as root, so the boot phase
# runs as an unprivileged `ci` user (`run` subcommand, re-invoked via runuser).
#
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="${OUT:-${GITHUB_WORKSPACE:-$REPO}/smoke-out}"   # uploaded as artifact (always())

log() { echo "[smoke] $*"; }

# Name the failing command in the deps/bundle/boot phases. Under `set -e` a
# failure there (a pacman mirror hiccup, a bundle step) used to exit with
# whatever the command printed and no marker of WHICH step died — the
# 2026-12-13 run #29 smoke failure could not be attributed from its tail.
# phase_run clears this: it has explicit FAIL gates and its own log dump.
set -E
trap 'log "FAIL: command failed (line $LINENO): $BASH_COMMAND"' ERR

# ─────────────────────────────────────────────────────────────────────────────
# Phase: deps — pacman packages, all from official Arch repos (as root)
# ─────────────────────────────────────────────────────────────────────────────
phase_deps() {
    log "pacman deps…"
    # -Syu (never bare -Sy): same partial-upgrade rationale as install.sh.
    # wlr-protocols is for libveltrix-wl, not for a wlr feature: see the PROTOCOLS
    # list in lib/veltrix-wl/build.sh for why the wlr XML has to be scanned too.
    pacman -Syu --needed --noconfirm \
        base-devel git gobject-introspection glib2-devel esbuild \
        gtk3 gtk4 gtk-layer-shell gtk4-layer-shell libpeas-2 pam \
        libpulse networkmanager libnma-gtk4 bluez-libs upower libnotify libsecret \
        pipewire wireplumber libwireplumber \
        nodejs npm gjs python \
        hyprland mesa dbus seatd systemd \
        wayland-protocols hyprland-protocols wlr-protocols \
        grim jq librsvg dconf \
        ttf-jetbrains-mono ttf-nerd-fonts-symbols-mono inter-font noto-fonts-emoji

    ldconfig
}

# ─────────────────────────────────────────────────────────────────────────────
# Phase: bundle — SCSS + scripts/bundle.sh of the COMMITTED tree (as root)
# ─────────────────────────────────────────────────────────────────────────────
phase_bundle() {
    # The desktop's settings schemas (#573), where the package puts them. Without
    # them every settings store falls back to memory and says so in the log,
    # which step 7b below turns into a failure.
    install -Dm644 -t /usr/share/glib-2.0/schemas "$REPO"/config/gsettings/*.gschema.xml
    glib-compile-schemas --strict /usr/share/glib-2.0/schemas
    log "gsettings schemas OK"

    # libveltrix-wl first. The shell TOLERATES it missing (VisibleRegion.ts imports
    # it lazily and falls back to full surfaces), so this is not about booting —
    # it is so the smoke exercises the real path, and so a broken build.sh fails
    # CI here instead of silently degrading every user's session.
    log "libveltrix-wl…"
    local wl_build="$REPO/build/veltrix-wl"
    "$REPO/lib/veltrix-wl/build.sh" "$wl_build" >/dev/null
    install -Dm755 "$wl_build/libveltrix-wl.so.0.0.0" /usr/lib/libveltrix-wl.so.0.0.0
    ln -sf libveltrix-wl.so.0.0.0 /usr/lib/libveltrix-wl.so.0
    ln -sf libveltrix-wl.so.0     /usr/lib/libveltrix-wl.so
    install -Dm644 "$wl_build/VeltrixWl-1.0.typelib" \
        /usr/lib/girepository-1.0/VeltrixWl-1.0.typelib
    ldconfig
    log "libveltrix-wl OK"

    # libveltrix-auth. NOT for this boot — the shell never loads it, the
    # LOCKSCREEN does, and the lockscreen is not part of the smoke. It is here
    # because until 2026-08-23 it was the ONLY C library in the repo that no CI
    # job compiled, and it is the one that authenticates: a C error or a broken
    # build.sh reached people at `install.sh` time instead of failing here.
    #
    # The signal list is the second half of the gate. GJS resolves a signal name
    # at `connect()` time, so a renamed or dropped signal is not a compile error
    # anywhere — it is an exception thrown the first time someone locks their
    # screen, on a surface no automated boot visits. These eight are the ones
    # ui/lockscreen/widget/LockCard.ts connects to.
    log "libveltrix-auth…"
    local auth_build="$REPO/build/veltrix-auth"
    "$REPO/lib/veltrix-auth/build.sh" "$auth_build" >/dev/null
    local sig
    for sig in success fail auth-prompt-hidden auth-prompt-visible \
               auth-info auth-error password-expired account-denied; do
        if ! grep -q "glib:signal name=\"$sig\"" "$auth_build/VeltrixAuth-1.0.gir"; then
            log "FATAL: libveltrix-auth exposes no \"$sig\" signal — the lockscreen connects to it."
            return 1
        fi
    done
    log "libveltrix-auth OK (8 signals)"

    "$REPO/lib/veltrix-host/build.sh" "$REPO/build/veltrix-host"
    python "$REPO/scripts/ci/native-host-check.py" "$REPO/build/veltrix-host"
    for host in "$REPO"/build/veltrix-host/veltrix-*; do
        install -Dm755 "$host" "/usr/lib/veltrix/${host##*/}"
    done
    cd "$REPO/ui/shell"
    log "npm install…"
    npm install
    log "sass…"
    # The kit's sheet first: the shell loads it at runtime from the source tree
    # (ui/lib/veltrix-kit/kit.css, next to VELTRIX_SHELL_ROOT) — tech-debt #108 phase 2.
    npx sass --no-charset ../lib/veltrix-kit/styles/kit.scss ../lib/veltrix-kit/kit.css && sed -i '/@charset/d' ../lib/veltrix-kit/kit.css
    npx sass --no-charset style.scss style.css && sed -i '/@charset/d' style.css
    log "bundle…"
    mkdir -p build
    # The kit is loaded at runtime (#108 phase 3), from the checkout here — the
    # same modules a release installs at /usr/share/veltrix-kit/js.
    node "$REPO/scripts/bundle.mjs" kit "$REPO/ui/lib/veltrix-kit/build/js"
    "$REPO/scripts/bundle.sh" app.ts build/veltrix --native-host=veltrix-shell --kit-external="$REPO/ui/lib/veltrix-kit/build/js"
    npx sass --no-charset ../settings/style.scss ../settings/style.css
    ( cd ../settings; mkdir -p build; "$REPO/scripts/bundle.sh" app.ts build/veltrix-settings --native-host=veltrix-settings --kit-external="$REPO/ui/lib/veltrix-kit/build/js" )
    log "bundle OK: $(du -h build/veltrix | cut -f1)"
}

# ─────────────────────────────────────────────────────────────────────────────
# Phase: boot — run Hyprland + shell as the unprivileged `ci` user
# ─────────────────────────────────────────────────────────────────────────────
phase_boot() {
    id ci &>/dev/null || useradd -m -s /bin/bash ci
    # The boot phase only WRITES to /tmp — but it must read the whole repo,
    # and the workspace arrives owned by another uid.
    chmod -R a+rX "$REPO"

    export XDG_RUNTIME_DIR=/run/smoke
    mkdir -p "$XDG_RUNTIME_DIR" && chown ci "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"

    # A system bus keeps libnm/bluez/upower clients from erroring at connect
    # (the services themselves are absent; the shell must tolerate that — a
    # desktop without BT/battery is a supported install).
    dbus-uuidgen --ensure
    mkdir -p /run/dbus && dbus-daemon --system --fork

    # aquamarine discovers DRM devices through libudev — run udevd and replay
    # device events so the vkms node handed in by the runner is enumerable.
    /usr/lib/systemd/systemd-udevd --daemon
    udevadm trigger --action=add || true
    udevadm settle || true

    # Seat session: aquamarine's DRM backend needs libseat; seatd is the
    # daemonless-friendly provider. `ci` must be in its group to connect.
    seatd -g seat >/tmp/seatd.log 2>&1 &
    usermod -aG seat,video ci
    sleep 1

    mkdir -p "$OUT" /tmp/smoke && chown ci /tmp/smoke "$OUT"

    # Everything below runs unprivileged, with a private session bus.
    # Wrapped, not bare: a bare failure here is what the ERR trap reports as
    # "command failed (line N): runuser …", which names the wrapper, not the
    # gate inside that actually failed (CI #31's only [smoke] FAIL line).
    # phase_run names its own gate in its failure dump.
    if ! runuser -u ci -- env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" REPO="$REPO" OUT="$OUT" \
        dbus-run-session -- bash "$REPO/scripts/ci/headless-smoke.sh" run; then
        log "FAIL: boot phase (phase_run) exited non-zero — see its gate dump above"
        return 1
    fi
}

# ─────────────────────────────────────────────────────────────────────────────
# Subcommand: run — the actual boot + checks (executed as `ci`)
# ─────────────────────────────────────────────────────────────────────────────
phase_run() {
    trap - ERR    # explicit FAIL gates + the finish dump below name failures here
    # Hyprland must take aquamarine's DRM backend on vkms, never the nested
    # Wayland one: aquamarine tries the Wayland backend first when
    # WAYLAND_DISPLAY is in the environment, and wl_display_connect then
    # fails (or worse, connects to some other compositor). The container
    # should not carry these, but a leaked display var from the runner or a
    # future workflow edit must not silently change which backend boots —
    # the same env -u hygiene the dev probes use. WAYLAND_DISPLAY is set
    # below, after Hyprland names its own socket.
    unset WAYLAND_DISPLAY DISPLAY HYPRLAND_INSTANCE_SIGNATURE
    # seatd is the seat provider phase_boot started; say so explicitly
    # (hyalo-smoke does) instead of relying on libseat autodetect finding
    # no logind in the container and guessing right.
    export LIBSEAT_BACKEND=seatd
    export LIBGL_ALWAYS_SOFTWARE=1       # mesa llvmpipe on the vkms node
    # Software GBM, llvmpipe Gallium — and deliberately NOT
    # MESA_LOADER_DRIVER_OVERRIDE=kms_swrast (pinned 2026-12-13 on a guess):
    # forcing the kms_swrast DRI driver onto aquamarine's GBM device makes
    # gbm_bo_create(SCANOUT) return NULL (kms_swrast has no PRIME export for
    # scanout) and Hyprland aborts in renderer init — CI #30's core dump,
    # right after the GBM/EGL init lines. GBM_ALWAYS_SOFTWARE is mesa's own
    # switch for a GBM device with no render node (vkms has none), and
    # AQ_NO_MODIFIERS keeps aquamarine off dmabuf modifiers llvmpipe/vkms
    # cannot scan out. Hyalo's smoke boots this same vkms with plain
    # LIBGL_ALWAYS_SOFTWARE; this is that recipe plus the GBM half Hyprland
    # needs.
    export GBM_ALWAYS_SOFTWARE=1
    export GALLIUM_DRIVER=llvmpipe
    export AQ_NO_MODIFIERS=1
    export __EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/50_mesa.json
    export LANG=C.UTF-8
    mkdir -p "$HOME/.cache"              # Hyprland's crash-report dir lives under it

    # NOT local: the EXIT trap below outlives this function on the success
    # path (locals are gone by then, and set -u would abort the trap).
    hypr_log=/tmp/smoke/hyprland-stdout.log
    shell_log=/tmp/smoke/shell.log
    hypr_pid=""
    shell_pid=""
    # The gate currently running, printed by finish() on failure. Several
    # steps below are bare commands under `set -e` with the ERR trap cleared
    # (an IPC call, a hyprctl query): without this, one of those dying is a
    # silent exit 1 and the only FAIL line is the outer wrapper's (CI #31).
    gate="startup"

    # Always ship the logs + screenshots as artifacts, pass or fail.
    finish() {
        local rc=$?
        [ -n "$shell_pid" ] && kill "$shell_pid" 2>/dev/null || true
        [ -n "$hypr_pid" ]  && kill "$hypr_pid"  2>/dev/null || true
        # Hyprland switches its detailed log to disk early ("Disabling stdout
        # logs!") — that file has the real backend errors; ship it too.
        cp -f "$XDG_RUNTIME_DIR"/hypr/*/hyprland*.log /tmp/smoke/ 2>/dev/null || true
        # Hyprland's own crash report (backtrace + config state): CI #30's
        # abort named hyprlandCrashReport3781.txt in stdout but the file
        # itself never reached the artifact, so the assert that fired was
        # unreadable. Ship it, and print it below on failure.
        cp -f "$HOME"/.cache/hyprland/hyprlandCrashReport*.txt /tmp/smoke/ 2>/dev/null || true
        # *.txt/*.err too: the text-budget, config-probe, JS-error and
        # CRITICAL gates write their evidence there, and grim's stderr to
        # grim.err — none of it reached the artifact in CI #31, so the
        # failing gate could not be identified from what shipped.
        cp -f /tmp/smoke/*.png /tmp/smoke/*.log /tmp/smoke/*.json /tmp/smoke/*.txt /tmp/smoke/*.err /tmp/smoke/hyprlandCrashReport*.txt "$OUT"/ 2>/dev/null || true
        if [ $rc -ne 0 ]; then
            log "FAIL: gate '$gate' (exit $rc)"
            # The env that decides aquamarine's backend/renderer, and the
            # DRM nodes it had to choose from: a boot death here is usually
            # one of these, and none of them is visible in the logs below.
            echo "─── compositor env ─────────────────────────────────"
            env | grep -E '^(AQ_|WAYLAND_DISPLAY|DISPLAY|XDG_|LIBSEAT|MESA_|__EGL|LIBGL|GBM_|GALLIUM_|HYPRLAND_)' | sort || true
            echo "─── /dev/dri ───────────────────────────────────────"; ls -la /dev/dri 2>/dev/null || true
            echo "─── seatd.log (tail) ───────────────────────────────"; tail -n 20 /tmp/seatd.log 2>/dev/null || true
            echo "─── shell.log (tail) ───────────────────────────────"; tail -n 80 "$shell_log" 2>/dev/null || true
            echo "─── hyprland stdout (tail) ─────────────────────────"; tail -n 40 "$hypr_log" 2>/dev/null || true
            echo "─── hyprland disk log (tail) ───────────────────────"; tail -n 60 /tmp/smoke/hyprland.log 2>/dev/null || true
            for crash in /tmp/smoke/hyprlandCrashReport*.txt; do
                [ -e "$crash" ] || continue
                echo "─── $crash ───"; head -n 80 "$crash"
            done
        fi
        return $rc
    }
    trap finish EXIT

    # Pin aquamarine to the vkms node ONLY. The Azure runner also exposes a
    # hyperv_drm card; with two GPUs aquamarine takes the multi-GPU path, whose
    # CDRMRenderer needs a real EGL DRM device and has no software fallback
    # ("initMgpu: no renderer" every frame). One device = single-GPU path.
    local c
    for c in /sys/class/drm/card*; do
        if [[ "$(readlink -f "$c")" == *vkms* ]]; then
            export AQ_DRM_DEVICES="/dev/dri/$(basename "$c")"
            break
        fi
    done
    log "AQ_DRM_DEVICES=${AQ_DRM_DEVICES:-<unset — vkms not found, using all>}"
    log "env: LIBSEAT_BACKEND=$LIBSEAT_BACKEND GBM_ALWAYS_SOFTWARE=$GBM_ALWAYS_SOFTWARE GALLIUM_DRIVER=$GALLIUM_DRIVER AQ_NO_MODIFIERS=$AQ_NO_MODIFIERS WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-<unset>}"
    log "versions: $(Hyprland --version 2>/dev/null | head -1); aquamarine $(pacman -Q aquamarine 2>/dev/null | awk '{print $2}'); mesa $(pacman -Q mesa 2>/dev/null | awk '{print $2}')"

    # ── 1. Hyprland, with the SHIPPED config (that's part of the test) ────────
    gate="hyprland-boot"
    log "booting Hyprland (headless)…"
    Hyprland -c "$REPO/config/hypr/hyprland.lua" >"$hypr_log" 2>&1 &
    hypr_pid=$!

    local sig="" i
    for i in $(seq 1 30); do
        sig="$(ls "$XDG_RUNTIME_DIR/hypr" 2>/dev/null | head -1 || true)"
        [ -n "$sig" ] && [ -S "$XDG_RUNTIME_DIR/hypr/$sig/.socket.sock" ] && break
        kill -0 "$hypr_pid" 2>/dev/null || { log "FAIL: Hyprland died during boot"; exit 1; }
        sleep 1
    done
    [ -n "$sig" ] || { log "FAIL: Hyprland socket never appeared"; exit 1; }
    export HYPRLAND_INSTANCE_SIGNATURE="$sig"
    log "Hyprland up (instance $sig)"

    # ── 2. Ensure a virtual output exists ─────────────────────────────────────
    gate="monitors"
    if [ "$(hyprctl monitors -j | jq 'length')" = "0" ]; then
        hyprctl output create headless SMOKE-1
        sleep 1
    fi
    hyprctl monitors -j > /tmp/smoke/monitors.json
    [ "$(jq 'length' /tmp/smoke/monitors.json)" != "0" ] || { log "FAIL: no output after 'output create headless'"; exit 1; }
    log "monitors: $(jq -r '.[].name' /tmp/smoke/monitors.json | tr '\n' ' ')"
    # One output only. vkms exposes TWO connectors (Virtual-1, Virtual-2) on
    # the one card AQ_DRM_DEVICES pins, and aquamarine cannot create a
    # renderer for the second under software GBM — CI #31's hyprland.log is
    # a repeating "CDRMRenderer(drm): Can't create renderer, no matching
    # devices found / initMgpu: no renderer / Failed to update renderer
    # state for Virtual-2" loop, and no screenshot reached the artifact
    # (grim composites every output, including the renderer-less one).
    # The shipped config has already booted with both; disabling the extras
    # now is smoke-environment shaping, like the AQ_DRM_DEVICES pin, not a
    # config change. Lua form: `hyprctl keyword` is rejected by the Lua
    # parser (dev-workflow trap 1c). Best-effort + verified: if a disable
    # does not take, grim below still targets the first output explicitly.
    first_monitor="$(jq -r '.[0].name' /tmp/smoke/monitors.json)"
    local extra
    for extra in $(jq -r '.[1:][].name' /tmp/smoke/monitors.json); do
        log "disabling extra output $extra (software GBM renders one vkms connector)"
        hyprctl eval "hl.monitor({ output = '$extra', disabled = true })" >/dev/null 2>&1 || true
    done
    sleep 1
    hyprctl monitors -j > /tmp/smoke/monitors.json
    log "monitors now: $(jq -r '.[].name' /tmp/smoke/monitors.json | tr '\n' ' ')"

    # Hyprland names its Wayland socket itself; discover it instead of guessing.
    local wl
    wl="$(basename "$(ls "$XDG_RUNTIME_DIR"/wayland-* 2>/dev/null | grep -v '\.lock$' | head -1)")"
    [ -n "$wl" ] || { log "FAIL: no Wayland socket in XDG_RUNTIME_DIR"; exit 1; }
    export WAYLAND_DISPLAY="$wl"

    gate="shell-boot"
    # ── 3. The shell bundle, exactly as production runs it ────────────────────
    log "booting veltrix bundle…"
    export GDK_BACKEND=wayland
    export VELTRIX_SETTINGS_ROOT="$REPO/ui/settings" VELTRIX_SETTINGS_EXECUTABLE="$REPO/ui/settings/build/veltrix-settings"
    export VELTRIX_SHELL_ROOT="$REPO/ui/shell"
    cd "$REPO/ui/shell"
    ./build/veltrix >"$shell_log" 2>&1 &
    shell_pid=$!

    gate="ipc"
    # ── 4. Gate: stays alive + IPC answers ────────────────────────────────────
    # Compiled from THIS tree rather than assumed on PATH: the smoke builds from
    # source, and a binary an earlier install left on the box would let a broken
    # client pass.
    cc -O2 "$REPO/bin/veltrix-ipc.c" $(pkg-config --cflags --libs gio-2.0) -o /tmp/smoke/veltrix-ipc \
        || { log "FAIL: veltrix-ipc.c does not compile"; exit 1; }

    local ok=""
    for i in $(seq 1 40); do
        kill -0 "$shell_pid" 2>/dev/null || { log "FAIL: shell process died"; exit 1; }
        if /tmp/smoke/veltrix-ipc listActions >/tmp/smoke/listActions.json 2>/dev/null; then ok=1; break; fi
        sleep 1
    done
    [ -n "$ok" ] || { log "FAIL: shell never answered 'veltrix-ipc listActions'"; exit 1; }
    jq -e . /tmp/smoke/listActions.json >/dev/null || { log "FAIL: listActions is not valid JSON"; exit 1; }

    /tmp/smoke/veltrix-ipc dumpState >/tmp/smoke/dumpState.json \
        || { log "FAIL: veltrix-ipc dumpState"; exit 1; }
    jq -e '.shell.version' /tmp/smoke/dumpState.json >/dev/null || { log "FAIL: dumpState has no .shell.version"; exit 1; }
    log "IPC OK — shell version $(jq -r '.shell.version' /tmp/smoke/dumpState.json)"

    # Pin the name itself, with gdbus naming the destination. (`veltrix-ipc` used to
    # fall back to AGS's name, so this was the only check that the shell published
    # its own; the fallback is gone, and the pin stays as the direct statement.) (gdbus, not busctl: glib2 is
    # already a hard dependency here, systemd's CLI is not guaranteed in a minimal
    # container.)
    gdbus call --session --dest org.veltrix.Shell --object-path /org/veltrix/Shell \
        --method org.veltrix.Shell.Request '["listActions"]' >/dev/null 2>&1 \
        || { log "FAIL: shell never published org.veltrix.Shell"; exit 1; }

    log "IPC OK — org.veltrix.Shell answers"
    gate="settings-process"
    if ! VELTRIX_SETTINGS_CHECK_ISOLATED=1 "$REPO/scripts/ci/settings-process-check.sh" /tmp/smoke/veltrix-ipc /tmp/smoke; then
        log "FAIL: settings process check (see PASS lines above for how far it got)"
        exit 1
    fi


    gate="grim"
    # ── 5. Screenshots for human review (NOT a gate beyond grim succeeding) ───
    sleep 4                                   # let the first frames render
    if ! grim -o "$first_monitor" /tmp/smoke/desktop.png 2>/tmp/smoke/grim.err; then
        sleep 3
        grim -o "$first_monitor" /tmp/smoke/desktop.png 2>>/tmp/smoke/grim.err || {
            log "FAIL: grim could not capture desktop.png: $(cat /tmp/smoke/grim.err)"
            exit 1
        }
    fi
    log "captured desktop.png"
    # Control Center open — best-effort: a CC regression shouldn't mask the
    # boot gate, but the picture is valuable to reviewers.
    if /tmp/smoke/veltrix-ipc toggleControlCenter >/dev/null 2>&1; then
        sleep 2
        grim -o "$first_monitor" /tmp/smoke/control-center.png || true
        log "captured control-center.png"
    fi

    gate="text-budget"
    # ── 6. Do the shipped locales still FIT? ─────────────────────────────────
    # scripts/dev/text-budget.js measures every string of THREE fixed-width boxes in
    # all 12 locales — the Settings sidebar, the CC's 2×1 tile title and the CC's
    # status pill — against each box's real budget, with the shipped font pinned. It
    # runs HERE rather than in its own job for one reason: it needs a GDK display and
    # the `inter-font` package, and this is the only job that has both. It exits 2 (not
    # 1) if the font is missing, so a container that stops shipping Inter reports
    # that instead of silently measuring a substitute and passing.
    #
    # ⚠️ It reads ui/shell/style.css, which step 1 of this script has already built —
    # the CC slots are scoped to the bar's window, so an unbuilt sheet would measure
    # unstyled labels and pass on numbers nobody ships.
    if VELTRIX_REPO=/repo gjs -m /repo/scripts/dev/text-budget.js >/tmp/smoke/text-budget.txt 2>&1; then
        log "text budget OK — $(grep -c '^   scale' /tmp/smoke/text-budget.txt) scale rows checked"
    else
        rc=$?
        log "FAIL: text budget (exit $rc)"
        cat /tmp/smoke/text-budget.txt
        exit 1
    fi

    gate="config-store"
    # ── 6b. The config store's invariants, exercised ─────────────────────────
    # `scripts/dev/define-config-probe.ts` asserts what `defineSettings` promises and
    # what a reader cannot see by looking: that a subscriber to one key is NOT woken
    # by another, that writing an identical value neither notifies nor touches the
    # file (checked by mtime), and that the two migrated modules kept their public
    # API. It runs HERE for the same reason the text budget does — this is the job
    # that has a gjs with a display.
    #
    # ⚠️ It is wired in rather than left as a file someone might remember to run: a
    # committed instrument nothing executes is one that rots, and this whole issue
    # is about invariants that hold silently until they do not.
    #
    # Through its launcher: the probe writes settings, and the launcher is what
    # gives it a scratch config dir and the keyfile GSettings backend.
    if /repo/scripts/dev/define-config-probe.sh /tmp/smoke/dcp > /tmp/smoke/define-config.txt 2>&1; then
        log "config store OK — $(grep -c '^  PASS' /tmp/smoke/define-config.txt) assertions"
    else
        log "FAIL: config store probe"
        tail -25 /tmp/smoke/define-config.txt
        exit 1
    fi

    gate="js-errors"
    # ── 7. JS errors are a hard failure (boot must be clean) ──────────────────
    if grep -nE "JS ERROR|Unhandled promise rejection" "$shell_log" > /tmp/smoke/js-errors.txt; then
        log "FAIL: JS errors during boot:"
        cat /tmp/smoke/js-errors.txt
        exit 1
    fi

    gate="toolkit-criticals"
    # ── 7a. A toolkit CRITICAL is a hard failure too ──────────────────────────
    # GTK/GDK/GSK/GLib/GJS CRITICALs are failed assertions: our code handed the
    # toolkit something invalid, and the toolkit skipped the call and carried on.
    # Nothing breaks visibly at the moment it happens — which is how 2821 texture
    # CRITICALs a day (dropdown chevrons broken since #636) went unread until
    # 2026-09-27. The whole summary is printed either way, so a WARNING that is
    # new here is at least on the page. Only an absent accessibility bus is
    # exempt: that is the container, not the shell.
    "$REPO/bin/veltrix-doctor" --log "$shell_log" > /tmp/smoke/log-summary.txt || true
    cat /tmp/smoke/log-summary.txt
    if grep -nE "(Gtk|Gdk|Gsk|GLib|GLib-GObject|GLib-GIO|Gjs|Pango)-CRITICAL" "$shell_log" \
        | grep -v "Unable to connect to the accessibility bus" > /tmp/smoke/toolkit-criticals.txt; then
        log "FAIL: toolkit CRITICALs during boot:"
        cat /tmp/smoke/toolkit-criticals.txt
        exit 1
    fi

    gate="settings-schema"
    # ── 7b. Every settings store agrees with its installed schema ─────────────
    # `defineSettings` never throws on a missing schema, a missing key or a default
    # that differs from the code — the desktop has to start — so it only logs.
    # This is where that log line stops being ignorable.
    if grep -n "\[defineSettings\]" "$shell_log" > /tmp/smoke/settings-schema.txt; then
        log "FAIL: settings stores disagree with their schemas:"
        cat /tmp/smoke/settings-schema.txt
        exit 1
    fi

    log "SMOKE PASSED"
}

case "${1:-all}" in
    run) phase_run ;;
    all) phase_deps; phase_bundle; phase_boot ;;
    *)   echo "usage: $0 [all|run]" >&2; exit 2 ;;
esac
