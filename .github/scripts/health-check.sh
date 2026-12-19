#!/usr/bin/env bash
# Waits until GET <base-url>/health answers 200 (a fresh deployment can take a moment).
#
#   .github/scripts/health-check.sh https://api.example.com
set -euo pipefail

base="${1:?usage: health-check.sh <base-url>}"
base="${base%/}"
case "$base" in http://* | https://*) ;; *) base="https://$base" ;; esac

for attempt in 1 2 3 4 5 6; do
  status="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$base/health" || true)"
  if [ "$status" = 200 ]; then
    echo "Health check passed: $base/health"
    exit 0
  fi
  echo "Attempt $attempt: $base/health answered $status"
  sleep 10
done

echo "::error title=Health check failed::$base/health did not answer 200. Check the container logs in the Lightsail console."
exit 1
