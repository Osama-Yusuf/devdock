#!/bin/sh
# Shared by CI and the local harness. The caller owns binary caching.
set -eu
step=$1
cd "$2"
shift 2
case "$step" in
  prepare)
    npm ci --ignore-scripts --include=dev
    npm run build:prep
    ;;
  release)
    cd src-tauri
    exec cargo build --release "$@"
    ;;
  *) exit 2 ;;
esac
