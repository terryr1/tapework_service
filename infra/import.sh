#!/usr/bin/env bash
# Hands what already exists in a project to Terraform, so the first apply
# doesn't try to create it again. Run once per environment, after init:
#
#   cd infra
#   terraform init -backend-config=env/beta.backend.hcl
#   ./import.sh beta
#   terraform plan -var-file=env/beta.tfvars      # review before any apply
#
# Anything that doesn't exist yet is skipped (the apply creates it). Safe to
# run again: already-imported resources are skipped too.
set -uo pipefail

ENV_NAME="${1:-}"
if [[ "$ENV_NAME" != "beta" && "$ENV_NAME" != "production" ]]; then
  echo "Usage: ./import.sh beta|production" >&2
  exit 2
fi
cd "$(dirname "$0")"
VARS="-var-file=env/$ENV_NAME.tfvars"

if ! command -v terraform >/dev/null 2>&1; then
  echo "Terraform isn't installed. On a Mac:" >&2
  echo "  brew tap hashicorp/tap && brew install hashicorp/tap/terraform" >&2
  exit 1
fi
if [[ ! -d .terraform ]]; then
  echo "Run terraform init first: terraform init -backend-config=env/$ENV_NAME.backend.hcl" >&2
  exit 1
fi

# The values in the tfvars file
val() { sed -nE "s/^$1 *= *\"([^\"]*)\".*/\1/p" "env/$ENV_NAME.tfvars"; }
P="$(val project_id)"
BUCKET="$(val bucket_name)"
GATEWAY="$(val gateway_id)"; GATEWAY="${GATEWAY:-tapework-gateway}"
API="$(val api_id)"; API="${API:-tapework-api}"
WEB_NAME="$(val web_app_name)"; WEB_NAME="${WEB_NAME:-Tapework web}"
REGION=us-central1

# The Firebase app IDs
FIREBASE="npx --yes firebase-tools@latest"
app_id() { # platform, bundle id or display name
  $FIREBASE apps:list "$1" --project "$P" --json 2>/dev/null | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      const apps=(JSON.parse(s||"{}").result)||[];
      const a=apps.find(a=>a.bundleId===process.argv[1]||a.displayName===process.argv[1])||(apps.length===1?apps[0]:null);
      if(a) console.log(a.appId);
    })' "$2"
}
IOS_APP="$(app_id IOS com.tapework)"
WEB_APP="$(app_id WEB "$WEB_NAME")"

already() { terraform state show "$1" >/dev/null 2>&1; }
import() { # address, id
  if already "$1"; then echo "already managed: $1"; return; fi
  if terraform import -input=false $VARS "$1" "$2" >/tmp/tf-import.log 2>&1; then
    echo "imported: $1"
  # Only Google's own "it doesn't exist" answers count as missing
  elif grep -qiE "cannot import non-existent remote object|Error 404|notFound|NOT_FOUND" /tmp/tf-import.log; then
    echo "not there yet (apply creates it): $1"
  else
    echo "FAILED: $1"; sed 's/^/    /' /tmp/tf-import.log | tail -5
  fi
}

import google_firebase_project.this "projects/$P"
[[ -n "$IOS_APP" ]] && import google_firebase_apple_app.ios "projects/$P/iosApps/$IOS_APP"
[[ -n "$WEB_APP" ]] && import google_firebase_web_app.web "projects/$P/webApps/$WEB_APP"
import google_firestore_database.tapework "projects/$P/databases/tapework"
import google_storage_bucket.uploads "$P/$BUCKET"
import google_secret_manager_secret.gemini "projects/$P/secrets/GEMINI_API_KEY"
import google_service_account.deployer "projects/$P/serviceAccounts/github-deployer@$P.iam.gserviceaccount.com"
import google_api_gateway_api.api "projects/$P/locations/global/apis/$API"
import google_api_gateway_gateway.gateway "projects/$P/locations/$REGION/gateways/$GATEWAY"
# The gateway's first config (bootstrap-production.sh names it the same).
# Beta has none by that name, so the apply makes one there; it's never
# switched to (deploy.sh controls which config is live).
import google_api_gateway_api_config.initial "projects/$P/locations/global/apis/$API/configs/cfg-initial"
# Not imported (adding them is harmless, so the apply just does it):
# - enabled APIs, IAM role bindings and the bucket's public read

echo
echo "Now: terraform plan $VARS"
echo "Read it before applying. Expect only additions and small in-place"
echo "changes (labels, display names). Anything marked 'must be replaced'"
echo "or 'destroy' means stop and ask."
