#!/usr/bin/env bash
# Install the Zomato app onto the running emulator.
#
#   npm run install-app -- ~/Downloads/zomato.apk
#   npm run install-app -- ~/Downloads/zomato.apkm     # split bundle
#
# Modern Play distributions are split APKs (base + architecture + density),
# shipped as .apkm/.xapk/.apks. Installing only the base gives a black screen
# or an immediate crash, so bundles are unpacked and installed together with
# `install-multiple`.
#
# You must supply the file. This machine's egress could not reach apkpure or
# apkcombo, and apkmirror sits behind Cloudflare — fetching it by hand in a
# real browser was the only thing that worked for the Swiggy APK.
set -euo pipefail

SDK="${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}"
ADB="$SDK/platform-tools/adb"
PKG="com.application.zomato"
FILE="${1:-}"

if [[ -z "$FILE" ]]; then
  cat <<'EOF'
usage: npm run install-app -- <path-to.apk|.apkm|.xapk|.apks>

Get the APK by hand (this network can't reach the mirrors directly):
  apkmirror.com  →  search "Zomato"  →  download the latest
  Prefer an arm64/x86_64 + nodpi build; the emulator here is x86_64.
EOF
  exit 1
fi

[[ -f "$FILE" ]] || { echo "✗ no such file: $FILE"; exit 1; }
"$ADB" get-state >/dev/null 2>&1 || { echo "✗ no device — run: npm run emulator"; exit 1; }

if "$ADB" shell pm list packages | grep -q "$PKG"; then
  echo "! $PKG is already installed"
  echo "  reinstall with:  $ADB uninstall $PKG   (this wipes the login)"
  exit 0
fi

case "$FILE" in
  *.apk)
    echo "→ installing single APK…"
    "$ADB" install -r -g "$FILE"
    ;;
  *.apkm|*.xapk|*.apks|*.zip)
    command -v unzip >/dev/null || { echo "✗ needs unzip"; exit 1; }
    TMP="$(mktemp -d)"
    trap 'rm -rf "$TMP"' EXIT
    echo "→ unpacking bundle…"
    unzip -q "$FILE" -d "$TMP"

    # Pick the base plus only the splits THIS device can use. Installing every
    # ABI/density split at once is rejected, and installing the base alone
    # fails with INSTALL_FAILED_MISSING_SPLIT — so the selection is driven by
    # the device's own ABI list and screen density rather than hardcoded.
    ABIS="$("$ADB" shell getprop ro.product.cpu.abilist | tr -d '\r' | tr ',' ' ')"
    DENSITY="$("$ADB" shell getprop ro.sf.lcd_density | tr -d '\r')"
    case "${DENSITY:-0}" in
      [0-9]*) ;;
      *) DENSITY=0 ;;
    esac
    if   (( DENSITY >= 560 )); then DPI=xxxhdpi
    elif (( DENSITY >= 400 )); then DPI=xxhdpi
    elif (( DENSITY >= 280 )); then DPI=xhdpi
    elif (( DENSITY >= 200 )); then DPI=hdpi
    else                            DPI=mdpi
    fi
    echo "  device abis: $ABIS"
    echo "  device dpi:  ${DENSITY}dpi → $DPI"

    SPLITS=()
    while IFS= read -r apk; do
      name="$(basename "$apk")"
      keep=0
      # The base is always required.
      [[ "$name" == base.apk || "$name" == *"base"* && "$name" != split_config.* ]] && keep=1
      # Split names use underscores where ABIs use hyphens (arm64-v8a →
      # arm64_v8a), so compare on a normalised form.
      for abi in $ABIS; do
        [[ "$name" == *"${abi//-/_}"* ]] && keep=1
      done
      [[ "$name" == *"$DPI"* ]] && keep=1
      # Language splits: take English only.
      [[ "$name" == *"split_config.en"* ]] && keep=1
      (( keep )) && SPLITS+=("$apk")
    done < <(find "$TMP" -name '*.apk' | sort)

    [[ ${#SPLITS[@]} -gt 0 ]] || mapfile -t SPLITS < <(find "$TMP" -name '*.apk')
    [[ ${#SPLITS[@]} -gt 0 ]] || { echo "✗ no .apk inside the bundle"; exit 1; }

    printf '  %s\n' "${SPLITS[@]##*/}"
    echo "→ installing ${#SPLITS[@]} split(s)…"
    "$ADB" install-multiple -r -g "${SPLITS[@]}"
    ;;
  *)
    echo "✗ unsupported file type: $FILE"; exit 1 ;;
esac

echo "✓ installed $PKG"
echo "  next: npm run login"
