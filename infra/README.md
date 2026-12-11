# Tapework infrastructure (Terraform)

Everything a Tapework environment needs in Google Cloud and Firebase, so it
can be recreated from scratch:

- the project's APIs, the Firebase project, and its iOS and web apps
- the Firestore database `tapework` (nam5, delete protection on)
- the uploads bucket, with public read for profile photos
- the `GEMINI_API_KEY` secret (empty: the value is added by hand)
- the `github-deployer` service account and its roles
- the API Gateway (its first config only)

Not here, because the deploy pipeline handles them on every change
(`scripts/deploy.sh`, GitHub Actions): functions, Firestore rules, hosting,
and new gateway configs. Not here at all: secret values, sign-in providers.

The project itself is only created with `create_project = true` (a brand-new
environment). Beta and production already exist and aren't managed here.

## One-time: the state bucket

Terraform's record of what it manages lives in a private, versioned bucket
in the beta project (it holds no secrets):

```
gcloud storage buckets create gs://tapework-tfstate --project tapework-4d285 \
  --location US --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update gs://tapework-tfstate --versioning
```

## Taking over an environment that exists (beta, production)

```
gcloud auth application-default login
cd infra
terraform init -backend-config=env/beta.backend.hcl
./import.sh beta
terraform plan -var-file=env/beta.tfvars
```

Read the plan. Expect only additions and small in-place changes. If it says
anything will be **replaced** or **destroyed**, don't apply.
Then `terraform apply -var-file=env/beta.tfvars`.

For production use `env/production.backend.hcl`, `./import.sh production` and
`env/production.tfvars`. (Switching environments: `terraform init -reconfigure
-backend-config=...`.)

## A brand-new environment

Copy `env/production.tfvars` and `env/production.backend.hcl` with a new
project ID, bucket and prefix, set `create_project = true`, then:

```
terraform init -backend-config=env/<new>.backend.hcl
terraform apply -var-file=env/<new>.tfvars -var billing_account=XXXXXX-XXXXXX-XXXXXX
```

The outputs give the gateway URL, project number and app IDs, which go into
`functions/src/env.ts` and the app's `services/env.ts`. Then, by hand:

1. Firebase console > Authentication > Sign-in method: turn on Google and Apple.
2. The Gemini key, from AI Studio under the new project (billing on, so
   Google doesn't train on the audio):
   `printf %s "$KEY" | gcloud secrets versions add GEMINI_API_KEY --data-file=- --project <id>`
3. The GitHub deploy key: `scripts/setup-ci.sh <id>` (makes the key and says
   which secret to add it as).
4. Deploy: `scripts/deploy.sh <env>` or the GitHub workflow.
