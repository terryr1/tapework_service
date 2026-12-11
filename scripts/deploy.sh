#!/usr/bin/env bash
# Deploys the backend to one environment: functions, Firestore rules, the
# legal pages, and the API gateway's routes.
#
#   scripts/deploy.sh beta          every change goes here first
#   scripts/deploy.sh production    when beta looks right
#
# Options:
#   --skip-gateway   functions only (the gateway takes a few minutes, and
#                    only needs updating when openapi/tapework-api.yaml changes)
#   --gateway-only   just the gateway's routes
#
# Needs: firebase-tools (npx), gcloud, and being signed in to both with an
# account (or the CI service account) that can deploy to the project.
set -euo pipefail

ENV_NAME="${1:-}"
SKIP_GATEWAY=0
GATEWAY_ONLY=0
for arg in "${@:2}"; do
  case "$arg" in
    --skip-gateway) SKIP_GATEWAY=1 ;;
    --gateway-only) GATEWAY_ONLY=1 ;;
    *) echo "Unknown option $arg" >&2; exit 2 ;;
  esac
done
if [[ "$ENV_NAME" != "beta" && "$ENV_NAME" != "production" ]]; then
  echo "Usage: scripts/deploy.sh beta|production [--skip-gateway|--gateway-only]" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# The project behind the alias (.firebaserc)
PROJECT_ID="$(node -e "console.log(JSON.parse(require('fs').readFileSync('.firebaserc', 'utf8')).projects['$ENV_NAME'])")"
echo "Deploying $ENV_NAME ($PROJECT_ID)"

# Same values the functions use (functions/src/env.ts)
read -r GATEWAY_SA GATEWAY < <(cd functions && npx --yes tsx -e "
  const { PROJECTS } = require('./src/env.ts');
  const c = PROJECTS['$PROJECT_ID'];
  if (!c) { console.error('No config for $PROJECT_ID in functions/src/env.ts'); process.exit(1); }
  if (c.gatewayServiceAccount.startsWith('PROJECT_NUMBER')) { console.error('Fill in gatewayServiceAccount for $PROJECT_ID in functions/src/env.ts'); process.exit(1); }
  console.log(c.gatewayServiceAccount, c.gateway);
")

if [[ "$GATEWAY_ONLY" == "0" ]]; then
  (cd functions && npm ci --no-audit --no-fund && npm run build)

  npx --yes firebase-tools@latest deploy \
    --only functions,firestore,hosting \
    --project "$ENV_NAME" --force --non-interactive
fi

if [[ "$SKIP_GATEWAY" == "1" ]]; then
  echo "Skipped the gateway"
  exit 0
fi

# The gateway's routes, pointed at this project's functions
# (A temp folder, because mktemp's template rules differ on macOS and Linux)
SPEC_DIR="$(mktemp -d)"
SPEC="$SPEC_DIR/tapework-api.yaml"
sed "s/{{PROJECT_ID}}/$PROJECT_ID/g" functions/openapi/tapework-api.yaml > "$SPEC"

# The gateway the app talks to, named in functions/src/env.ts
if ! gcloud api-gateway gateways describe "$GATEWAY" --location us-central1 --project "$PROJECT_ID" >/dev/null 2>&1; then
  echo "No gateway $GATEWAY in $PROJECT_ID: run scripts/bootstrap-production.sh first" >&2
  exit 1
fi
# The API the gateway serves (a gateway can only switch configs within its
# own API). Beta's is called get-upload-url, from when it had one route;
# production's is tapework-api.
API="$(gcloud api-gateway gateways describe "$GATEWAY" --location us-central1 --project "$PROJECT_ID" \
  --format 'value(apiConfig)' | sed -E 's#.*/apis/([^/]+)/configs/.*#\1#')"
echo "Gateway $GATEWAY serves API $API"

# Configs can't be edited, so each deploy makes a new one, then points the
# gateway at it. Old ones are cleaned up, keeping the last few to roll back to.
CONFIG="cfg-$(date -u +%Y%m%d-%H%M%S)"
gcloud api-gateway api-configs create "$CONFIG" \
  --api "$API" --openapi-spec "$SPEC" \
  --backend-auth-service-account "$GATEWAY_SA" \
  --project "$PROJECT_ID"
gcloud api-gateway gateways update "$GATEWAY" \
  --api "$API" --api-config "$CONFIG" \
  --location us-central1 --project "$PROJECT_ID"

# Only this script's own configs (cfg-<date>-<time>, so sorting by name is by
# age), keeping the newest 5; configs made by hand are never touched. The
# API doesn't support sorting, so it's done here. A failed cleanup doesn't
# fail the deploy: the new config is already live.
for old in $(gcloud api-gateway api-configs list --api "$API" --project "$PROJECT_ID" \
    --format 'value(name.basename())' | grep '^cfg-' | sort -r | tail -n +6); do
  [[ "$old" == "$CONFIG" ]] && continue
  gcloud api-gateway api-configs delete "$old" --api "$API" --project "$PROJECT_ID" --quiet || true
done || true

rm -rf "$SPEC_DIR"
echo "Deployed $ENV_NAME"
