#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
node evals/reading-lens/autoresearch/replay.mjs
