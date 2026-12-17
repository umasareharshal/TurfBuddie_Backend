#!/usr/bin/env bash
# Waits until GET <base-url>/health answers 200 (a fresh deployment can take a few seconds).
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
  if [ "$status" = 401 ] || [ "$status" = 403 ]; then
    echo "::error title=Deployment protected::$base answered $status. Vercel Deployment Protection (Vercel Authentication) blocks preview URLs: turn it off for this project or the staging webhooks and cron jobs cannot reach it. See docs/deploy-vercel.md."
    exit 1
  fi
  sleep 10
done

echo "::error title=Health check failed::$base/health did not answer 200. Check the function logs in Vercel."
exit 1
