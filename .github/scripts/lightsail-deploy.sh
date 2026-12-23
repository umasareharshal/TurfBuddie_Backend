#!/usr/bin/env bash
# Pushes a local Docker image to an AWS Lightsail container service and deploys it.
#
#   .github/scripts/lightsail-deploy.sh <service-name> <local-image>
#
# The settings (environment variables) are NOT in GitHub: they are copied from the service's
# current deployment, which the team edits in the Lightsail console. Only the image, the port
# and the health check are set here. Lightsail switches traffic only when the new container
# passes the health check; a failed deployment leaves the previous one serving.
# Needs: AWS CLI v2 signed in (OIDC role), lightsailctl on PATH, jq. Docs: docs/deploy-aws.md
set -euo pipefail

service="${1:?usage: lightsail-deploy.sh <service-name> <local-image>}"
image="${2:?usage: lightsail-deploy.sh <service-name> <local-image>}"
port=4000
keep_images=10
wait_minutes=25

umask 077
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Never print these JSON files: they hold the service's secrets.
aws lightsail get-container-services --service-name "$service" --output json >"$work/service.json"
state="$(jq -r '.containerServices[0].state' "$work/service.json")"
url="$(jq -r '.containerServices[0].url' "$work/service.json")"
if ! jq -e '.containerServices[0].currentDeployment.containers' "$work/service.json" >/dev/null; then
  echo "::error title=No deployment yet::Lightsail service $service has no active deployment to copy the settings from. Create the first deployment in the Lightsail console with all environment variables (docs/deploy-aws.md, step 2), then re-run this workflow."
  exit 1
fi
case "$state" in
  READY | RUNNING) ;;
  *)
    echo "::error title=Service busy::Lightsail service $service is $state. Wait until it is RUNNING (Lightsail console), then re-run this workflow."
    exit 1
    ;;
esac
# The app container: the one behind the public endpoint, else "app".
container="$(jq -r '.containerServices[0].currentDeployment.publicEndpoint.containerName // "app"' "$work/service.json")"
if ! jq -e --arg c "$container" '.containerServices[0].currentDeployment.containers[$c]' "$work/service.json" >/dev/null; then
  echo "::error title=Container not found::The current deployment of $service has no container named \"$container\". Name the container \"app\" in the Lightsail console."
  exit 1
fi

echo "Pushing $image to $service ..."
push_log="$(aws lightsail push-container-image --service-name "$service" --label app --image "$image" 2>&1)" || {
  echo "$push_log"
  exit 1
}
echo "$push_log"
ref="$(sed -n 's/.*Refer to this image as "\([^"]*\)".*/\1/p' <<<"$push_log" | tail -1)"
if [ -z "$ref" ] || [ "$ref" = None ]; then
  ref="$(aws lightsail get-container-images --service-name "$service" --query 'containerImages[0].image' --output text)"
fi
if [ -z "$ref" ] || [ "$ref" = None ]; then
  echo "::error title=Image not registered::Could not find the pushed image on $service."
  exit 1
fi
echo "Image registered as $ref"

# Same containers and settings as now; only the app container's image, port and PORT change.
jq --arg c "$container" --arg img "$ref" --arg port "$port" '
  .containerServices[0].currentDeployment.containers
  | .[$c].image = $img
  | .[$c].ports = {($port): "HTTP"}
  | .[$c].environment = ((.[$c].environment // {}) + {PORT: $port})
' "$work/service.json" >"$work/containers.json"
jq -n --arg c "$container" --argjson port "$port" '{
  containerName: $c,
  containerPort: $port,
  healthCheck: {
    path: "/health",
    intervalSeconds: 10,
    timeoutSeconds: 5,
    healthyThreshold: 2,
    unhealthyThreshold: 3,
    successCodes: "200"
  }
}' >"$work/endpoint.json"

version="$(aws lightsail create-container-service-deployment --service-name "$service" \
  --containers "file://$work/containers.json" \
  --public-endpoint "file://$work/endpoint.json" \
  --query 'containerService.nextDeployment.version' --output text)"
echo "Deployment $version created; waiting for Lightsail to switch over (up to $wait_minutes minutes) ..."

deadline=$((SECONDS + wait_minutes * 60))
while :; do
  dstate="$(aws lightsail get-container-service-deployments --service-name "$service" \
    --query "deployments[?version==\`$version\`].state | [0]" --output text)"
  case "$dstate" in
    ACTIVE)
      echo "Deployment $version is ACTIVE."
      break
      ;;
    FAILED | INACTIVE)
      echo "::error title=Deployment failed::Lightsail deployment $version of $service is $dstate: the new container did not become healthy. The previous deployment keeps serving. See Lightsail > $service > Logs."
      exit 1
      ;;
  esac
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "::error title=Deployment timed out::Deployment $version of $service is still $dstate after $wait_minutes minutes. Check it in the Lightsail console."
    exit 1
  fi
  sleep 15
done

# Keep the newest images only (a service holds a limited number).
old_images="$(aws lightsail get-container-images --service-name "$service" \
  --query "containerImages[$keep_images:].image" --output text)"
for old in $old_images; do
  if [ "$old" = "$ref" ] || [ "$old" = None ]; then continue; fi
  aws lightsail delete-container-image --service-name "$service" --image "$old" ||
    echo "::warning::Could not delete old image $old"
done

if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "url=${url%/}" >>"$GITHUB_OUTPUT"; fi
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### Deployed to Lightsail"
    echo "- Service: \`$service\` (deployment $version)"
    echo "- Image: \`$ref\`"
    echo "- URL: ${url%/}"
  } >>"$GITHUB_STEP_SUMMARY"
fi
