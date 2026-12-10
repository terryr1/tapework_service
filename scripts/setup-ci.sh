#!/usr/bin/env bash
# Makes the service account GitHub Actions deploys with, in one project,
# and a key for it. Run it yourself, once per environment:
#
#   scripts/setup-ci.sh tapework-4d285   # beta
#   scripts/setup-ci.sh tapework-prod    # production (bootstrap does this)
#
# The account can deploy (functions, rules, hosting, the gateway) but has no
# access to the app's data or files.
set -euo pipefail

PROJECT_ID="${1:-}"
if [[ -z "$PROJECT_ID" ]]; then
  echo "Usage: scripts/setup-ci.sh <project-id>" >&2
  exit 2
fi
SA="github-deployer@$PROJECT_ID.iam.gserviceaccount.com"

gcloud iam service-accounts describe "$SA" --project "$PROJECT_ID" >/dev/null 2>&1 \
  || gcloud iam service-accounts create github-deployer --project "$PROJECT_ID" --display-name "GitHub Actions deploys"

for role in roles/cloudfunctions.admin roles/run.admin roles/iam.serviceAccountUser \
    roles/firebase.admin roles/apigateway.admin roles/servicemanagement.admin \
    roles/secretmanager.viewer roles/artifactregistry.admin roles/cloudbuild.builds.editor \
    roles/eventarc.admin roles/serviceusage.serviceUsageConsumer; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$SA" \
    --role "$role" --condition None >/dev/null
done

KEY="$HOME/Desktop/github-deployer-$PROJECT_ID.json"
if [[ ! -f "$KEY" ]]; then
  gcloud iam service-accounts keys create "$KEY" --iam-account "$SA" --project "$PROJECT_ID"
fi

cat <<EOF

Key saved to $KEY
Add it to GitHub (repo terryr1/tapework_service > Settings > Secrets and
variables > Actions > New repository secret):
  name:  $( [[ "$PROJECT_ID" == "tapework-4d285" ]] && echo GCP_SA_KEY_BETA || echo GCP_SA_KEY_PRODUCTION )
  value: the whole contents of the file
Then delete the file. It's a password for deploying: never commit it.
EOF
