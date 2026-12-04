#!/bin/sh
# Runs the reading lens evals three times per note and model, then uploads the
# run to evals.engineroom.sh when EVALS_UPLOAD_TOKEN is set (an Engine Room
# admin token with the evals:upload ability). Extra arguments go to promptfoo,
# e.g. ./run.sh --filter-pattern Roles
set -eu
cd "$(dirname "$0")"
PROMPTFOO="promptfoo@0.125.1" # the version evals.engineroom.sh runs
EVALS_HOST="evals.engineroom.sh"
export PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1
if [ -n "${EVALS_UPLOAD_TOKEN:-}" ]; then
  export PROMPTFOO_REMOTE_API_BASE_URL="https://promptfoo:${EVALS_UPLOAD_TOKEN}@${EVALS_HOST}"
  export PROMPTFOO_REMOTE_APP_BASE_URL="https://${EVALS_HOST}"
  set -- --share "$@"
else
  echo "EVALS_UPLOAD_TOKEN is not set: running without uploading." >&2
fi
exec npx --yes "$PROMPTFOO" eval -c promptfooconfig.yaml --repeat 3 -j 2 --no-cache "$@"
