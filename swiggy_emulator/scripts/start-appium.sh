#!/usr/bin/env bash
# Start the Appium server the way this project needs it.
#
#   npm run appium        # keep this running in its own terminal
#
# Three things here are load-bearing:
#   ANDROID_HOME  — the uiautomator2 driver refuses to start a session without
#                   it, and it is not inherited from a plain shell here.
#   --allow-insecure=uiautomator2:adb_shell
#                 — enables `mobile: shell`, which tapAndType() needs to inject
#                   keycodes into Jetpack Compose fields. Appium 3 requires the
#                   driver prefix; a bare `adb_shell` is rejected at startup.
#   --base-path   — matches APPIUM_URL in .env.
set -euo pipefail

export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"

[[ -d "$ANDROID_HOME" ]] || { echo "✗ no Android SDK at $ANDROID_HOME (set ANDROID_HOME)"; exit 1; }
command -v appium >/dev/null || { echo "✗ appium is not installed (npm i -g appium)"; exit 1; }

echo "→ ANDROID_HOME=$ANDROID_HOME"
exec appium --base-path /wd/hub --allow-insecure=uiautomator2:adb_shell "$@"
