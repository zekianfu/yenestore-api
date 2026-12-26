#!/bin/sh
# Starts the API. AletCloud app hosting has no release step, so migrations run here: every deploy
# migrates before the new version takes traffic.
#   RUN_MIGRATIONS=false   skip migrations (when they are run separately)
set -e
if [ "${RUN_MIGRATIONS:-true}" = "true" ]; then
  node dist/scripts/migrate.js
fi
exec node --enable-source-maps dist/src/index.js
