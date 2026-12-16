#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_MAIN="$ROOT_DIR/app/src/main"
BUILD_DIR="$ROOT_DIR/build"
GEN_DIR="$BUILD_DIR/gen"
RES_DIR="$BUILD_DIR/res_compiled"
CLASSES_DIR="$BUILD_DIR/classes"
DEX_DIR="$BUILD_DIR/dex"
APK_OUT="$BUILD_DIR/ghost-cube-bridge-debug.apk"
KEYSTORE="$ROOT_DIR/.debug.keystore"

# Locate JDK (prefer JAVA_HOME, fallback to Android Studio bundled JRE)
if [[ -n "${JAVA_HOME:-}" && -x "$JAVA_HOME/bin/javac" ]]; then
  JDK_HOME="$JAVA_HOME"
elif [[ -x "/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac" ]]; then
  JDK_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
elif [[ -x "/Applications/Android Studio.app/Contents/jre/Contents/Home/bin/javac" ]]; then
  JDK_HOME="/Applications/Android Studio.app/Contents/jre/Contents/Home"
else
  echo "Error: Could not locate JDK (set JAVA_HOME or install Android Studio)." >&2
  exit 1
fi

# Locate Android SDK
SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
if [[ ! -d "$SDK_DIR" ]]; then
  echo "Error: Android SDK not found at $SDK_DIR (set ANDROID_HOME)." >&2
  exit 1
fi

# Pick newest installed platform & build-tools (e.g. android-33 / 33.0.0)
PLATFORM_JAR="$(ls -1 "$SDK_DIR"/platforms/android-*/android.jar 2>/dev/null | sort -V | tail -n 1)"
BUILD_TOOLS_DIR="$(ls -1d "$SDK_DIR"/build-tools/* 2>/dev/null | sort -V | tail -n 1)"
if [[ -z "$PLATFORM_JAR" || -z "$BUILD_TOOLS_DIR" ]]; then
  echo "Error: Missing Android platform or build-tools in $SDK_DIR." >&2
  exit 1
fi

export JAVA_HOME="$JDK_HOME"
export PATH="$JDK_HOME/bin:$PATH"

AAPT2="$BUILD_TOOLS_DIR/aapt2"
D8="$BUILD_TOOLS_DIR/d8"
ZIPALIGN="$BUILD_TOOLS_DIR/zipalign"
APKSIGNER="$BUILD_TOOLS_DIR/apksigner"

echo "[build-apk] JDK:         $JDK_HOME"
echo "[build-apk] Platform:    $PLATFORM_JAR"
echo "[build-apk] Build-tools: $BUILD_TOOLS_DIR"

rm -rf "$BUILD_DIR"
mkdir -p "$GEN_DIR" "$RES_DIR" "$CLASSES_DIR" "$DEX_DIR"

# 1. Compile Android XML resources (strip any stray macOS .DS_Store files first)
find "$APP_MAIN/res" -name ".DS_Store" -delete 2>/dev/null || true
"$AAPT2" compile --dir "$APP_MAIN/res" -o "$RES_DIR/resources.zip"

# 2. Link resources + assets + manifest -> R.java + base APK
ASSETS_ARGS=()
if [[ -d "$APP_MAIN/assets" ]]; then
  find "$APP_MAIN/assets" -name ".DS_Store" -delete 2>/dev/null || true
  ASSETS_ARGS=(-A "$APP_MAIN/assets")
fi
"$AAPT2" link \
  -I "$PLATFORM_JAR" \
  --manifest "$APP_MAIN/AndroidManifest.xml" \
  --java "$GEN_DIR" \
  --min-sdk-version 26 \
  --target-sdk-version 33 \
  "${ASSETS_ARGS[@]}" \
  -o "$BUILD_DIR/base.apk" \
  "$RES_DIR/resources.zip"

# 3. Compile Java 11 sources (with release 11 / target 11 for d8)
JAVA_FILES=()
while IFS= read -r f; do
  JAVA_FILES+=("$f")
done < <(find "$GEN_DIR" "$APP_MAIN/java" -name "*.java" | sort)

"$JDK_HOME/bin/javac" \
  -source 11 -target 11 \
  -encoding UTF-8 \
  -classpath "$PLATFORM_JAR" \
  -d "$CLASSES_DIR" \
  "${JAVA_FILES[@]}"

# 4. Dex compiled classes
CLASS_FILES=()
while IFS= read -r f; do
  CLASS_FILES+=("$f")
done < <(find "$CLASSES_DIR" -name "*.class" | sort)

"$D8" \
  --min-api 26 \
  --lib "$PLATFORM_JAR" \
  --output "$DEX_DIR" \
  "${CLASS_FILES[@]}"

# 5. Package classes.dex into APK
cp "$BUILD_DIR/base.apk" "$BUILD_DIR/unaligned.apk"
(cd "$DEX_DIR" && zip -q -u "$BUILD_DIR/unaligned.apk" classes*.dex)

# 6. Zipalign
"$ZIPALIGN" -f 4 "$BUILD_DIR/unaligned.apk" "$BUILD_DIR/aligned.apk"

# 7. Sign with a reusable local debug keystore (keeps app UID & WebView cookies stable across installs)
if [[ ! -f "$KEYSTORE" ]]; then
  "$JDK_HOME/bin/keytool" -genkeypair \
    -keystore "$KEYSTORE" \
    -storepass android \
    -keypass android \
    -alias androiddebugkey \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -dname "CN=GhostCubeBridge,O=GhostCube,C=US" >/dev/null 2>&1
fi

"$APKSIGNER" sign \
  --ks "$KEYSTORE" \
  --ks-pass pass:android \
  --key-pass pass:android \
  --ks-key-alias androiddebugkey \
  --out "$APK_OUT" \
  "$BUILD_DIR/aligned.apk"

"$APKSIGNER" verify "$APK_OUT"
ls -lh "$APK_OUT"
echo "[build-apk] Built: $APK_OUT"
