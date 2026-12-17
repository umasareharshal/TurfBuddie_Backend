#!/usr/bin/env bash
# Builds and deploys the API to Vercel with the pinned Vercel CLI. Used by deploy-staging.yml
# (preview) and release.yml (production). Docs: docs/CI_CD_WORKFLOW.md (Deployment)
#
#   .github/scripts/vercel-deploy.sh preview|production
#
# Needs VERCEL_TOKEN, VERCEL_ORG_ID, VERCEL_PROJECT_ID and VERCEL_CLI_VERSION in the environment.
# Writes the deployment URL to $GITHUB_OUTPUT as `url`.
set -euo pipefail

target="${1:?usage: vercel-deploy.sh preview|production}"
case "$target" in preview | production) ;; *)
  echo "::error::Unknown target '$target' (preview or production)"
  exit 2
  ;;
esac

for name in VERCEL_TOKEN VERCEL_ORG_ID VERCEL_PROJECT_ID VERCEL_CLI_VERSION; do
  if [ -z "${!name:-}" ]; then
    echo "::error title=Missing setting::$name is not set. See docs/CI_CD_WORKFLOW.md (Deployment)."
    exit 1
  fi
done

vercel() { npx --yes "vercel@${VERCEL_CLI_VERSION}" "$@" --token="$VERCEL_TOKEN"; }
prod=()
[ "$target" = production ] && prod=(--prod)

# Project settings and the target environment's variables (written to .vercel/, never uploaded
# as an artifact), then a local build, then upload of the built output only.
vercel pull --yes --environment="$target"
vercel build "${prod[@]}"
url="$(vercel deploy --prebuilt "${prod[@]}")"

echo "Deployed ($target): $url"
echo "url=$url" >> "$GITHUB_OUTPUT"
{
  echo "### Vercel $target deployment"
  echo
  echo "- Commit: \`${GITHUB_SHA:-unknown}\`"
  echo "- Deployment: $url"
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
