#!/usr/bin/env bash
# Boot the AVD the bot drives, and wait until it is actually usable.
#
#   npm run emulator                 # default AVD (see AVD below)
#   AVD=Medium_Phone npm run emulator
#
# Headless by default. That is not just for servers: the API-36+ images are
# unstable under the Guest ANGLE renderer and crash with a window open, so
# swiftshader + -no-window is the configuration that survives long runs.
# Set SHOW=1 to watch it while calibrating selectors.
set -euo pipefail

SDK="${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}"
EMULATOR="$SDK/emulator/emulator"
ADB="$SDK/platform-tools/adb"

# A Play-Store (non-rooted) image by default: Appium needs no root, and root
# is a prime suspect for the attestation failures that killed the Swiggy app
# route. Do not "upgrade" this to the rooted AVD without a reason.
AVD="${AVD:-Pixel_9a}"

[[ -x "$EMULATOR" ]] || { echo "✗ no emulator at $EMULATOR (set ANDROID_SDK_ROOT)"; exit 1; }

# 2GB is not enough. At that size Android's low-memory killer kills the
# UiAutomator2 server mid-run ("instrumentation process is not running"),
# because dumping a long restaurant menu allocates a large XML tree. 4GB is
# what stopped it. Raise the AVD in place rather than silently limping.
CONFIG="$HOME/.android/avd/${AVD}.avd/config.ini"
if [[ -f "$CONFIG" ]]; then
  RAM="$(grep -oP '^hw\.ramSize=\K\d+' "$CONFIG" || echo 0)"
  if (( RAM < 4096 )); then
    echo "→ raising $AVD RAM ${RAM}MB → 4096MB (2GB starves UiAutomator2)"
    sed -i 's/^hw\.ramSize=.*/hw.ramSize=4096/' "$CONFIG"
  fi
fi

if "$ADB" devices | grep -q "emulator-.*device$"; then
  echo "✓ an emulator is already running:"
  "$ADB" devices | grep "emulator-"
  exit 0
fi

echo "→ booting $AVD…"
GPU_ARGS=(-gpu swiftshader_indirect -no-window)
[[ "${SHOW:-0}" == "1" ]] && GPU_ARGS=(-gpu swiftshader_indirect)

"$EMULATOR" -avd "$AVD" \
  "${GPU_ARGS[@]}" \
  -no-audio -no-boot-anim -no-snapshot \
  >/tmp/zomato-emulator.log 2>&1 &

echo "→ waiting for the device…"
"$ADB" wait-for-device

# wait-for-device returns as soon as adb connects, which is long before the
# UI exists. sys.boot_completed is the real signal.
echo -n "→ waiting for boot to complete"
for _ in $(seq 1 120); do
  if [[ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == "1" ]]; then
    echo
    echo "✓ booted:"
    "$ADB" devices | grep "emulator-"
    echo "  next: npm run appium"
    exit 0
  fi
  echo -n "."
  sleep 2
done

echo
echo "✗ timed out waiting for boot; see /tmp/zomato-emulator.log"
exit 1
