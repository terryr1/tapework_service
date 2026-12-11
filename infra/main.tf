locals {
  apis = [
    "firestore.googleapis.com", "cloudfunctions.googleapis.com", "cloudbuild.googleapis.com",
    "artifactregistry.googleapis.com", "run.googleapis.com", "eventarc.googleapis.com",
    "pubsub.googleapis.com", "storage.googleapis.com", "secretmanager.googleapis.com",
    "vision.googleapis.com", "apigateway.googleapis.com", "servicemanagement.googleapis.com",
    "servicecontrol.googleapis.com", "iam.googleapis.com", "identitytoolkit.googleapis.com",
    "firebasestorage.googleapis.com", "firebase.googleapis.com", "cloudresourcemanager.googleapis.com",
    "serviceusage.googleapis.com",
  ]

  deployer_roles = [
    "roles/cloudfunctions.admin", "roles/run.admin", "roles/iam.serviceAccountUser",
    "roles/firebase.admin", "roles/apigateway.admin", "roles/servicemanagement.admin",
    "roles/secretmanager.viewer", "roles/artifactregistry.admin", "roles/cloudbuild.builds.editor",
    "roles/eventarc.admin", "roles/serviceusage.serviceUsageConsumer",
  ]
}

resource "google_project" "this" {
  count           = var.create_project ? 1 : 0
  project_id      = var.project_id
  name            = "Tapework"
  org_id          = var.org_id
  billing_account = var.billing_account
  deletion_policy = "PREVENT"
  labels          = { firebase = "enabled" }
}

data "google_project" "this" {
  project_id = var.project_id
  depends_on = [google_project.this]
}

resource "google_project_service" "apis" {
  for_each           = toset(local.apis)
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
  depends_on         = [google_project.this]
}

resource "google_firebase_project" "this" {
  provider   = google-beta
  project    = var.project_id
  depends_on = [google_project_service.apis]
}

resource "google_firebase_apple_app" "ios" {
  provider     = google-beta
  project      = var.project_id
  display_name = "Tapework iOS"
  bundle_id    = var.ios_bundle_id
  depends_on   = [google_firebase_project.this]
}

resource "google_firebase_web_app" "web" {
  provider     = google-beta
  project      = var.project_id
  display_name = var.web_app_name
  depends_on   = [google_firebase_project.this]
}

# The app never touches Firestore directly (see firestore.rules); rules deploy via firebase-tools.
resource "google_firestore_database" "tapework" {
  project                 = var.project_id
  name                    = "tapework"
  location_id             = var.firestore_location
  type                    = "FIRESTORE_NATIVE"
  deletion_policy         = "ABANDON"
  delete_protection_state = "DELETE_PROTECTION_ENABLED"
  depends_on              = [google_project_service.apis]
}

resource "google_storage_bucket" "uploads" {
  project                     = var.project_id
  name                        = var.bucket_name
  location                    = var.bucket_location
  uniform_bucket_level_access = true
  force_destroy               = false
  depends_on                  = [google_project_service.apis]

  dynamic "cors" {
    for_each = length(var.bucket_cors_origins) > 0 ? [1] : []
    content {
      origin          = var.bucket_cors_origins
      method          = ["GET", "HEAD"]
      response_header = ["Content-Type"]
      max_age_seconds = 3600
    }
  }
}

# Public read, same as beta (profile photos).
resource "google_storage_bucket_iam_member" "public_read" {
  bucket = google_storage_bucket.uploads.name
  role   = "roles/storage.objectViewer"
  member = "allUsers"
}

# Secret shells only. Values are added by hand (never in state or git):
#   printf %s "$KEY" | gcloud secrets versions add GEMINI_API_KEY --data-file=- --project <id>
resource "google_secret_manager_secret" "gemini" {
  project   = var.project_id
  secret_id = "GEMINI_API_KEY"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

# Deploy-only service account for GitHub Actions. Create its key by hand (see README).
resource "google_service_account" "deployer" {
  project      = var.project_id
  account_id   = "github-deployer"
  display_name = "GitHub Actions deploys"
  depends_on   = [google_project_service.apis]
}

resource "google_project_iam_member" "deployer" {
  for_each = toset(local.deployer_roles)
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.deployer.email}"
}

# The functions (v1) run as the App Engine default service account. Signed
# URLs (uploads, playback) are signed by that account through the IAM
# signBlob API, which needs Token Creator on itself.
resource "google_service_account_iam_member" "functions_sign_urls" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${var.project_id}@appspot.gserviceaccount.com"
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${var.project_id}@appspot.gserviceaccount.com"
  depends_on         = [google_project_service.apis]
}

# API Gateway. Terraform creates the first version only; scripts/deploy.sh rolls new configs
# on each deploy, so changes to the live config are ignored here.
locals {
  gateway_sa = "${data.google_project.this.number}-compute@developer.gserviceaccount.com"
  openapi    = replace(file("${path.module}/../functions/openapi/tapework-api.yaml"), "{{PROJECT_ID}}", var.project_id)
}

resource "google_api_gateway_api" "api" {
  provider   = google-beta
  project    = var.project_id
  api_id     = var.api_id
  depends_on = [google_project_service.apis]
}

resource "google_api_gateway_api_config" "initial" {
  provider      = google-beta
  project       = var.project_id
  api           = google_api_gateway_api.api.api_id
  api_config_id = "cfg-initial"

  openapi_documents {
    document {
      path     = "tapework-api.yaml"
      contents = base64encode(local.openapi)
    }
  }
  gateway_config {
    backend_config {
      google_service_account = local.gateway_sa
    }
  }
  lifecycle {
    create_before_destroy = true
    # A config can't be edited, only replaced, and the live one is whatever
    # scripts/deploy.sh last made. This first one is kept as it was created
    # (by Terraform or by bootstrap-production.sh), so a changed spec never
    # makes Terraform try to replace it.
    ignore_changes = [openapi_documents, gateway_config]
  }
}

resource "google_api_gateway_gateway" "gateway" {
  provider   = google-beta
  project    = var.project_id
  region     = var.region
  gateway_id = var.gateway_id
  api_config = google_api_gateway_api_config.initial.id

  lifecycle {
    ignore_changes = [api_config]
  }
}
