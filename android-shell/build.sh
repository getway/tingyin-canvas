#!/bin/bash
# 手工构建链（无 Gradle）：aapt2 -> javac -> d8 -> zipalign -> apksigner
set -e
source ~/workspace/android-toolchain/env.sh
BT=$ANDROID_HOME/build-tools/34.0.0
JAR=$ANDROID_HOME/platforms/android-34/android.jar
ROOT=~/workspace/android-shell
OUT=${1:-~/workspace/your_files/tingyin-canvas-mobile-xgy-0.3.12.apk}
cd $ROOT
rm -rf build/classes build/gen build/dex && mkdir -p build/classes build/gen build/dex
$BT/aapt2 compile --dir res -o build/res.zip
$BT/aapt2 link -I $JAR --manifest AndroidManifest.xml -A assets \
  --java build/gen --version-code 312 --version-name 0.3.12 \
  --min-sdk-version 24 --target-sdk-version 34 \
  -o build/unsigned.apk build/res.zip
javac -encoding UTF-8 -source 8 -target 8 -cp $JAR -d build/classes \
  build/gen/com/tingyin/canvas/R.java src/com/tingyin/canvas/MainActivity.java
$BT/d8 --lib $JAR --output build/dex $(find build/classes -name '*.class')
cp build/unsigned.apk build/with-dex.apk
(cd build/dex && zip -q ../with-dex.apk classes.dex)
$BT/zipalign -f 4 build/with-dex.apk build/aligned.apk
$BT/apksigner sign --ks build/debug.keystore --ks-pass pass:android \
  --key-pass pass:android --out "$OUT" build/aligned.apk
$BT/apksigner verify "$OUT"
$BT/aapt2 dump badging "$OUT" | head -3
ls -lh "$OUT"
