#!/usr/bin/env bash
# Fixture machine for web-search-probe.ts: fake HOME with Helium as the
# mimeapps/xdg-settings default browser, a Helium profile choosing
# Google, and stub launchers recording argv. Then an empty machine for
# the DuckDuckGo fallback. Touches nothing real.
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$(mktemp -d /tmp/veltrix-web-search-probe.XXXXXX)
trap 'rm -rf "$ROOT"' EXIT

mkdir -p "$ROOT/bin" "$ROOT/schemas" "$ROOT/empty-share" "$ROOT/empty-xdg"
cp config/gsettings/org.veltrix.gschema.xml "$ROOT/schemas/"
glib-compile-schemas "$ROOT/schemas"
for tool in gtk-launch xdg-open; do
  printf '#!/bin/sh\necho "%s $@" >> "$RECORD"\n' "$tool" > "$ROOT/bin/$tool"
  chmod +x "$ROOT/bin/$tool"
done

./scripts/bundle.sh --js scripts/dev/web-search-probe.ts "$ROOT/probe.js"

run() { # $1 = home dir, $2 = mode
  RECORD="$ROOT/record-$2" MODE="$2" \
  HOME="$1" XDG_CONFIG_HOME="$1/.config" XDG_DATA_HOME="$1/.local/share" \
  XDG_DATA_DIRS="$ROOT/empty-share" XDG_CONFIG_DIRS="$ROOT/empty-xdg" \
  GSETTINGS_SCHEMA_DIR="$ROOT/schemas" GSETTINGS_BACKEND=keyfile \
  PATH="$ROOT/bin:/usr/bin:/bin" \
    gjs -m "$ROOT/probe.js"
}

# ── Fixture machine: Helium default, Google in its prefs ────────────────────
H="$ROOT/home"
mkdir -p "$H/.config/helium/Default" "$H/.local/share/applications"
cat > "$H/.local/share/applications/helium.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Helium
Exec=helium %U
MimeType=x-scheme-handler/http;x-scheme-handler/https;text/html;
EOF
cat > "$H/.local/share/applications/brave.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Brave
Exec=brave %U
MimeType=x-scheme-handler/http;x-scheme-handler/https;text/html;
EOF
# GIO hides a desktop entry whose Exec binary is missing, and type lookup
# needs mimeinfo.cache (update-desktop-database's output) — fixture both.
for app in helium brave; do printf '#!/bin/sh\nexit 0\n' > "$ROOT/bin/$app"; chmod +x "$ROOT/bin/$app"; done
cat > "$H/.local/share/applications/mimeinfo.cache" <<'EOF'
[MIME Cache]
x-scheme-handler/http=helium.desktop;brave.desktop;
x-scheme-handler/https=helium.desktop;brave.desktop;
text/html=helium.desktop;brave.desktop;
EOF
cat > "$H/.config/mimeapps.list" <<'EOF'
[Default Applications]
x-scheme-handler/http=helium.desktop
x-scheme-handler/https=helium.desktop
EOF
cat > "$H/.config/helium/Default/Preferences" <<'EOF'
{"default_search_provider_data":{"template_url_data":{"short_name":"Google","url":"https://www.google.com/search?q={searchTerms}"}}}
EOF
printf '#!/bin/sh\necho helium.desktop\n' > "$ROOT/bin/xdg-settings"
chmod +x "$ROOT/bin/xdg-settings"
echo "── fixture: Helium default, Google prefs, overrides"
run "$H" fixture

# ── Empty machine: no browser anywhere → DuckDuckGo via xdg-open ───────────
mkdir -p "$ROOT/empty-home/.config" "$ROOT/empty-home/.local/share"
printf '#!/bin/sh\nexit 1\n' > "$ROOT/bin/xdg-settings"
chmod +x "$ROOT/bin/xdg-settings"
echo "── fallback: no browser detectable"
run "$ROOT/empty-home" fallback
echo "web-search-probe: PASS"
