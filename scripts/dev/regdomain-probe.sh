#!/bin/bash
# regdomain-probe — veltrix-regdomain against fixture roots/tables/stubs.
# No root, no real /etc, no radio: VELTRIX_REGDOMAIN_ROOT prefixes every path
# and stub iw/nmcli record what would have been applied live.
# Run: bash scripts/dev/regdomain-probe.sh   (exit 1 on any failure)
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
HELPER="$PWD/bin/veltrix-regdomain"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()   { printf 'ok   %s\n' "$1"; }
bad()  { printf 'FAIL %s\n' "$1"; FAIL=1; }
want() { # want <label> <expected> <actual>
    if [ "$2" = "$3" ]; then ok "$1 → $3"; else bad "$1: want '$2', got '$3'"; fi
}

# Fixture tables: Toronto is CA,BS (first wins), Berlin DE,… (first wins).
cat > "$TMP/zone1970.tab" <<'EOF'
# fixture
CA,BS	+4339-07923	America/Toronto	Eastern
DE,DK,NO,SE,SJ	+5230+01322	Europe/Berlin	most of Germany
EOF
cat > "$TMP/iso3166.tab" <<'EOF'
CA	Canada
DE	Germany
US	United States
EOF
# Stub iw: `reg get` prints the fixture current domain; `reg set X` records it.
cat > "$TMP/iw" <<EOF
#!/bin/bash
if [ "\$1 \$2" = "reg get" ]; then echo "country \$(cat "$TMP/current" 2>/dev/null || echo 00): DFS-FCC"; exit 0; fi
if [ "\$1 \$2" = "reg set" ]; then echo "\$3" > "$TMP/current"; echo "set \$3" >> "$TMP/iw.log"; exit 0; fi
exit 1
EOF
cat > "$TMP/nmcli" <<EOF
#!/bin/bash
echo "\$*" >> "$TMP/nmcli.log"
EOF
chmod +x "$TMP/iw" "$TMP/nmcli"
export VELTRIX_ZONE1970="$TMP/zone1970.tab" VELTRIX_ISO3166="$TMP/iso3166.tab"
export VELTRIX_IW="$TMP/iw" VELTRIX_NMCLI="$TMP/nmcli"

# ── Detection fixtures (the acceptance cases) ────────────────────────────────
want "Toronto → CA"  "CA timezone:America/Toronto" "$("$HELPER" detect America/Toronto en_US.UTF-8)"
want "Berlin → DE"   "DE timezone:Europe/Berlin"   "$("$HELPER" detect Europe/Berlin en_US.UTF-8)"
want "locale fallback" "DE locale:de_DE.UTF-8"    "$("$HELPER" detect Nowhere/Special de_DE.UTF-8)"
if "$HELPER" detect Nowhere/Special C.UTF-8 >/dev/null; then bad "unknown detect must fail (world default + note, no guess)"; else ok "unknown → no country guessed"; fi

new_root() { local r="$TMP/root$1"; mkdir -p "$r/etc"; printf '%s' "$r"; }

# ── ensure: Toronto root heals persistently + live, idempotently ────────────
R="$(new_root 1)"; echo 00 > "$TMP/current"
OUT="$(VELTRIX_REGDOMAIN_ROOT="$R" VELTRIX_LOCALTIME=America/Toronto LANG=en_US.UTF-8 "$HELPER" ensure)"
want "ensure Toronto" "options cfg80211 ieee80211_regdom=CA" "$(grep '^options' "$R/etc/modprobe.d/veltrix-regdomain.conf")"
want "ensure applied live" "CA" "$(cat "$TMP/current")"
case "$OUT" in *"detected from timezone:America/Toronto"*) ok "ensure says where CA came from";; *) bad "ensure output: $OUT";; esac
# Second run (the update path): same file, re-applied, choice untouched.
VELTRIX_REGDOMAIN_ROOT="$R" VELTRIX_LOCALTIME=Europe/Berlin LANG=de_DE.UTF-8 "$HELPER" ensure >/dev/null
want "ensure idempotent, never re-derives over a choice" "options cfg80211 ieee80211_regdom=CA" "$(grep '^options' "$R/etc/modprobe.d/veltrix-regdomain.conf")"
# check: configured CA == current CA → ok; drift current → mismatch + fix cmd.
VELTRIX_REGDOMAIN_ROOT="$R" "$HELPER" check >/dev/null && ok "check ok when configured == current" || bad "check should pass CA/CA"
echo 00 > "$TMP/current"
CHECK="$(VELTRIX_REGDOMAIN_ROOT="$R" "$HELPER" check)" && bad "check must fail on mismatch" || true
case "$CHECK" in *"MISMATCH"*"sudo veltrix-regdomain set CA"*) ok "check mismatch warns with fix command";; *) bad "check mismatch output: $CHECK";; esac

# ── ensure: Berlin, and unknown (writes nothing, prompts) ───────────────────
R="$(new_root 2)"
VELTRIX_REGDOMAIN_ROOT="$R" VELTRIX_LOCALTIME=Europe/Berlin LANG=C.UTF-8 "$HELPER" ensure >/dev/null
want "ensure Berlin" "options cfg80211 ieee80211_regdom=DE" "$(grep '^options' "$R/etc/modprobe.d/veltrix-regdomain.conf")"
R="$(new_root 3)"
OUT="$(VELTRIX_REGDOMAIN_ROOT="$R" VELTRIX_LOCALTIME=Nowhere/Special LANG=C.UTF-8 "$HELPER" ensure)"
[ ! -e "$R/etc/modprobe.d/veltrix-regdomain.conf" ] && ok "unknown ensure writes nothing (world default)" || bad "unknown ensure wrote a guessed country"
case "$OUT" in *"Settings → Network → Wi-Fi region"*) ok "unknown ensure prompts to Settings";; *) bad "unknown ensure output: $OUT";; esac

# ── set: validates, persists, iwd mirror, legacy adoption, remove ───────────
R="$(new_root 4)"; mkdir -p "$R/etc/iwd"
printf '[General]\nEnableNetworkConfiguration=true\n\n[Network]\nNameResolvingService=systemd\n' > "$R/etc/iwd/main.conf"
VELTRIX_REGDOMAIN_ROOT="$R" "$HELPER" set de >/dev/null
want "set de → DE persisted" "options cfg80211 ieee80211_regdom=DE" "$(grep '^options' "$R/etc/modprobe.d/veltrix-regdomain.conf")"
want "iwd Country mirrored" "Country=DE" "$(grep '^Country=' "$R/etc/iwd/main.conf")"
grep -q 'NameResolvingService=systemd' "$R/etc/iwd/main.conf" && ok "iwd other lines preserved" || bad "iwd main.conf clobbered"
VELTRIX_REGDOMAIN_ROOT="$R" "$HELPER" set CA >/dev/null
want "set again replaces iwd Country once" "1" "$(grep -c '^Country=' "$R/etc/iwd/main.conf")"
if VELTRIX_REGDOMAIN_ROOT="$R" "$HELPER" set 'CA; rm -rf /' >/dev/null 2>&1; then bad "set must refuse injection"; else ok "set refuses malformed code"; fi
if VELTRIX_REGDOMAIN_ROOT="$R" "$HELPER" set ZZ >/dev/null 2>&1; then bad "set must refuse unknown country"; else ok "set refuses unknown country ZZ"; fi
VELTRIX_REGDOMAIN_ROOT="$R" "$HELPER" remove >/dev/null
[ ! -e "$R/etc/modprobe.d/veltrix-regdomain.conf" ] && ! grep -q '^Country=' "$R/etc/iwd/main.conf" \
    && ok "remove rolls back modprobe + iwd" || bad "remove left config behind"

# Legacy hand-written regdom.conf (Adnan's manual fix) is honoured + adopted.
R="$(new_root 5)"; mkdir -p "$R/etc/modprobe.d"
printf 'options cfg80211 ieee80211_regdom=CA\n' > "$R/etc/modprobe.d/regdom.conf"
want "legacy configured read" "CA" "$(VELTRIX_REGDOMAIN_ROOT="$R" "$HELPER" configured)"
VELTRIX_REGDOMAIN_ROOT="$R" VELTRIX_LOCALTIME=Europe/Berlin LANG=de_DE.UTF-8 "$HELPER" ensure >/dev/null
want "legacy adopted, not overridden by tz" "options cfg80211 ieee80211_regdom=CA" "$(grep '^options' "$R/etc/modprobe.d/veltrix-regdomain.conf")"

# Post-install integrity assert shape: configured must equal what was set.
want "configured after ensure" "CA" "$(VELTRIX_REGDOMAIN_ROOT="$R" "$HELPER" configured)"

[ "$FAIL" = 0 ] && echo "regdomain-probe: all ok" || echo "regdomain-probe: FAILURES"
exit "$FAIL"
