#!/bin/sh
# Rebuild the bundled macOS WebKit window with Apple's Command Line Tools.
set -eu
sh "$(dirname "$0")/../../workbench-core/src/native/build-web-darwin.sh"
cd "$(dirname "$0")/../src/native"
xcrun clang -Os -fobjc-arc -arch arm64 -arch x86_64 -mmacosx-version-min=14.0 \
  -framework Cocoa -framework WebKit project-workbench.m -o qask-project-darwin
