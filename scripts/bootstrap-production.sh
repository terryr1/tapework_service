#!/usr/bin/env bash
# One-time setup of the production environment, copying how beta is set up.
# Run it yourself, in your own Terminal (it needs your Google sign-in):
#
#   cd ~/Documents/tapework/tapework_service
#   scripts/bootstrap-production.sh tapework-prod
#
# (Project IDs are global: if tapework-prod is taken, pick another, e.g.
# tapework-prod-1, and use it everywhere this mentions tapework-prod.)
#
# Safe to run again: each step skips what already exists.
#
# What it can't do (the Firebase console has no command for these), printed
# again at the end:
#   - turn on Google and Apple sign-in (Authentication > Sign-in method)
#   - add the Gemini key to Secret Manager
set -euo pipefail

PROJECT_ID="${1:-}"
if [[ -z "$PROJECT_ID" ]]; then
  echo "Usage: scripts/bootstrap-production.sh <project-id>" >&2
  exit 2
fi
BETA=tapework-4d285
BUCKET="${BUCKET:-tapework-prod-uploads}"
DATABASE=tapework
REGION=us-central1
FIREBASE="npx --yes firebase-tools@latest"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

step() { printf "\n== %s\n" "$*"; }

step "Signed in to gcloud and Firebase"
gcloud auth list --filter=status:ACTIVE --format='value(account)' | head -1 | grep -q . \
  || gcloud auth login
$FIREBASE login --no-localhost >/dev/null 2>&1 || $FIREBASE login

step "Project $PROJECT_ID"
if ! gcloud projects describe "$PROJECT_ID" >/dev/null 2>&1; then
  $FIREBASE projects:create "$PROJECT_ID" --display-name "Tapework"
else
  echo "exists"
fi
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format 'value(projectNumber)')"

step "Billing (Cloud Functions need the Blaze plan), from beta's billing account"
BILLING="$(gcloud billing projects describe "$BETA" --format 'value(billingAccountName)')"
if [[ "$(gcloud billing projects describe "$PROJECT_ID" --format 'value(billingEnabled)')" != "True" ]]; then
  gcloud billing projects link "$PROJECT_ID" --billing-account "${BILLING##*/}"
else
  echo "already on"
fi

step "APIs"
gcloud services enable --project "$PROJECT_ID" \
  firestore.googleapis.com cloudfunctions.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com run.googleapis.com eventarc.googleapis.com \
  pubsub.googleapis.com storage.googleapis.com secretmanager.googleapis.com \
  vision.googleapis.com apigateway.googleapis.com servicemanagement.googleapis.com \
  servicecontrol.googleapis.com iam.googleapis.com identitytoolkit.googleapis.com \
  firebasestorage.googleapis.com

step "Firestore database '$DATABASE' (nam5, like beta)"
if ! $FIREBASE firestore:databases:get "$DATABASE" --project "$PROJECT_ID" >/dev/null 2>&1; then
  $FIREBASE firestore:databases:create "$DATABASE" --location nam5 --project "$PROJECT_ID"
else
  echo "exists"
fi

step "Storage bucket gs://$BUCKET (public profile photos, like beta)"
if ! gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://$BUCKET" --project "$PROJECT_ID" --location US --uniform-bucket-level-access
fi
# Same public access and CORS as beta's bucket
if gcloud storage buckets get-iam-policy gs://tapework-uploads --format json | grep -q allUsers; then
  gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --member allUsers --role roles/storage.objectViewer >/dev/null
fi
# (Beta has none; gcloud prints "null" for that)
CORS="$(mktemp).json"
gcloud storage buckets describe gs://tapework-uploads --format 'json(cors_config)' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=(JSON.parse(s||"null")||{}).cors_config;console.log(JSON.stringify(c||[]))})' > "$CORS"
if [[ "$(cat "$CORS")" != "[]" ]]; then
  gcloud storage buckets update "gs://$BUCKET" --cors-file "$CORS"
fi
rm -f "$CORS"

step "Firebase apps (iOS com.tapework, and web for sign-in)"
if ! $FIREBASE apps:list IOS --project "$PROJECT_ID" | grep -q com.tapework; then
  $FIREBASE apps:create IOS "Tapework iOS" --bundle-id com.tapework --project "$PROJECT_ID"
fi
if ! $FIREBASE apps:list WEB --project "$PROJECT_ID" | grep -q "Tapework web"; then
  $FIREBASE apps:create WEB "Tapework web" --project "$PROJECT_ID"
fi
IOS_APP="$($FIREBASE apps:list IOS --project "$PROJECT_ID" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result[0].appId))')"
WEB_APP="$($FIREBASE apps:list WEB --project "$PROJECT_ID" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result.find(a=>a.displayName==="Tapework web").appId))')"
OUT="$ROOT/../production-setup"
mkdir -p "$OUT"
$FIREBASE apps:sdkconfig IOS "$IOS_APP" --project "$PROJECT_ID" --out "$OUT/GoogleService-Info.plist" >/dev/null
$FIREBASE apps:sdkconfig WEB "$WEB_APP" --project "$PROJECT_ID" > "$OUT/web-config.txt"

step "Service account for GitHub Actions deploys (no data access)"
SA="github-deployer@$PROJECT_ID.iam.gserviceaccount.com"
"$ROOT/scripts/setup-ci.sh" "$PROJECT_ID"

step "API gateway (first version, pointed at the functions once they deploy)"
GATEWAY_SA="$PROJECT_NUMBER-compute@developer.gserviceaccount.com"
gcloud api-gateway apis describe tapework-api --project "$PROJECT_ID" >/dev/null 2>&1 \
  || gcloud api-gateway apis create tapework-api --project "$PROJECT_ID"
if ! gcloud api-gateway gateways describe tapework-gateway --location "$REGION" --project "$PROJECT_ID" >/dev/null 2>&1; then
  SPEC="$(mktemp).yaml"
  sed "s/{{PROJECT_ID}}/$PROJECT_ID/g" functions/openapi/tapework-api.yaml > "$SPEC"
  gcloud api-gateway api-configs create cfg-initial --api tapework-api --openapi-spec "$SPEC" \
    --backend-auth-service-account "$GATEWAY_SA" --project "$PROJECT_ID"
  gcloud api-gateway gateways create tapework-gateway --api tapework-api --api-config cfg-initial \
    --location "$REGION" --project "$PROJECT_ID"
  rm -f "$SPEC"
fi
GATEWAY_URL="https://$(gcloud api-gateway gateways describe tapework-gateway --location "$REGION" --project "$PROJECT_ID" --format 'value(defaultHostname)')"

cat > "$OUT/values.txt" <<EOF
PROJECT_ID=$PROJECT_ID
PROJECT_NUMBER=$PROJECT_NUMBER
BUCKET=$BUCKET
GATEWAY_URL=$GATEWAY_URL
GATEWAY_SERVICE_ACCOUNT=$GATEWAY_SA
DEPLOYER_SERVICE_ACCOUNT=$SA
EOF

cat <<EOF

Done. The values for the code are in $OUT (nothing secret):
  values.txt                 project, gateway and bucket
  web-config.txt             Firebase web config for the app
  GoogleService-Info.plist   for the production iOS build

Three things left, in the browser:
  1. Sign-in: https://console.firebase.google.com/project/$PROJECT_ID/authentication/providers
     Turn on Google and Apple (same as beta).
  2. Gemini key: https://console.cloud.google.com/security/secret-manager?project=$PROJECT_ID
     Create secret GEMINI_API_KEY (a key from AI Studio made under $PROJECT_ID).
  3. GitHub: add the key on your Desktop as the GCP_SA_KEY_PRODUCTION secret
     (see the note just above), then delete the file.
Then tell the assistant: it fills in the code and runs the first deploy.
EOF
