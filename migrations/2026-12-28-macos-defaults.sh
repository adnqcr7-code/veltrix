# 2026-12-28 — macOS-copy defaults: AI brain + traffic-light button layout.
# AI: brain-provider default was "" (Assistant off, "it doesn't work"); the new
# default is the keyless Kilo free route. An account that stored "" keeps
# reading "" over the new default, so reset exactly that stored-empty value
# (and its backend/endpoint siblings). A provider the user chose stays.
# Buttons: old factory 'appmenu:minimize,maximize,close' (right side) stored
# as a user value would beat the new macOS left-side system default; reset
# exactly that string. Anything else was chosen and stays.
command -v gsettings >/dev/null 2>&1 || { warn "gsettings is missing"; return 1; }
if [ "${GSETTINGS_BACKEND:-dconf}" = dconf ]; then
    gdbus call --session --dest ca.desrt.dconf --object-path /ca/desrt/dconf/Writer/user \
        --method org.freedesktop.DBus.Peer.Ping >/dev/null 2>&1 \
        || { warn "dconf not reachable — macOS defaults not migrated yet"; return 1; }
fi
stored() { gjs -c "const Gio = imports.gi.Gio; const v = new Gio.Settings({ schema_id: '$1' }).get_user_value('$2'); print(v ? v.unpack() : '__none__')"; }
if gsettings list-keys org.veltrix.ai 2>/dev/null | grep -x brain-provider >/dev/null; then
    if [ "$(stored org.veltrix.ai brain-provider)" = "" ]; then
        gsettings reset org.veltrix.ai brain-provider
        gsettings reset org.veltrix.ai brain-backend 2>/dev/null || true
        gsettings reset org.veltrix.ai brain-endpoint 2>/dev/null || true
        log "ai: empty brain-provider reset to the free Kilo default"
    fi
fi
if gsettings list-keys org.gnome.desktop.wm.preferences 2>/dev/null | grep -x button-layout >/dev/null; then
    if [ "$(stored org.gnome.desktop.wm.preferences button-layout)" = "appmenu:minimize,maximize,close" ]; then
        gsettings reset org.gnome.desktop.wm.preferences button-layout
        log "button-layout: old right-side factory value reset to macOS left-side default"
    fi
fi
return 0
