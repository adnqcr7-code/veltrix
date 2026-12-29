# 2026-12-28 — Files is our Finder, traffic lights on the left.
#
# The Dell bug photo: Files opened as Nautilus — green theme folders, purple
# selection, close X top-right — because every route still pointed there
# (dock xdg-open, Super+E, Trash, the inode/directory default veltrix-setup
# seeded before Finder existed). The routes are fixed in code; this migration
# repairs the per-user values code cannot reach:
#   1. inode/directory default: repoint only none/kitty/nautilus (the values
#      we seeded or the kitty auto-claim) to veltrix-finder.desktop. Another
#      file manager chosen by the user stays.
#   2. button-layout: a stored value with close on the RIGHT (the old factory
#      'appmenu:minimize,maximize,close' family) is reset so the system
#      default 'close,minimize,maximize:' (traffic lights left) applies.
#      Close already on the left = chosen, untouched.
#   3. ~/.config/gtk-{4,3}.0/settings.ini: seed from defaults when absent
#      (setup used to nest this inside the gtk.css check, so an existing
#      gtk.css silently kept the right-side X). Existing files untouched.
# Idempotent; a fresh account (no stored values) is a no-op beyond seeding
# settings.ini, which setup would do anyway.

# 1. Default file manager.
if command -v xdg-mime >/dev/null 2>&1; then
    _fm="$(xdg-mime query default inode/directory 2>/dev/null || true)"
    case "$_fm" in
        ""|kitty-open.desktop|org.gnome.Nautilus.desktop)
            if xdg-mime default veltrix-finder.desktop inode/directory 2>/dev/null; then
                log "files: inode/directory default ${_fm:-none} -> veltrix-finder.desktop (Files is Finder)"
            else
                warn "files: could not set inode/directory default — retry next session"
                return 1
            fi
            ;;
    esac
    unset _fm
fi

# 2. Traffic lights left.
if command -v gsettings >/dev/null 2>&1 \
    && gsettings list-keys org.gnome.desktop.wm.preferences 2>/dev/null | grep -x button-layout >/dev/null; then
    if [ "${GSETTINGS_BACKEND:-dconf}" = dconf ]; then
        gdbus call --session --dest ca.desrt.dconf --object-path /ca/desrt/dconf/Writer/user \
            --method org.freedesktop.DBus.Peer.Ping >/dev/null 2>&1 \
            || { warn "dconf not reachable — button-layout not migrated yet"; return 1; }
    fi
    _stored="$(gjs -c "const Gio = imports.gi.Gio; const v = new Gio.Settings({ schema_id: 'org.gnome.desktop.wm.preferences' }).get_user_value('button-layout'); print(v ? v.unpack() : '__none__')" 2>/dev/null || echo __none__)"
    case "$_stored" in
        __none__|close,*|*minimize,close,*|*:*close*)
            # No stored value (system default already left), or close is in
            # the left half / a custom right-close the user may have chosen
            # with other buttons — only the exact old factory family below
            # is reset; anything else stays.
            if [ "$_stored" = "appmenu:minimize,maximize,close" ] \
                || [ "$_stored" = ":minimize,maximize,close" ] \
                || [ "$_stored" = "appmenu:close" ]; then
                gsettings reset org.gnome.desktop.wm.preferences button-layout
                log "files: button-layout '$_stored' reset to traffic lights left"
            fi
            ;;
    esac
    unset _stored
fi

# 3. GTK decoration layout seed (traffic lights left for GTK CSD apps).
for _gv in gtk-4.0 gtk-3.0; do
    _dst="${XDG_CONFIG_HOME:-$HOME/.config}/$_gv/settings.ini"
    _src="/usr/share/veltrix/defaults/$_gv/settings.ini"
    if [ ! -f "$_dst" ] && [ -f "$_src" ]; then
        mkdir -p "$(dirname "$_dst")" && cp "$_src" "$_dst" \
            && log "files: seeded $_dst (gtk-decoration-layout=close,minimize,maximize:)"
    fi
done
unset _gv _dst _src
return 0
