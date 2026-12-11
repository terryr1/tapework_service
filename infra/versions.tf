terraform {
  required_version = ">= 1.5"

  # State lives in a private, versioned bucket in the beta project, one
  # folder per environment (see README). Chosen at init:
  #   terraform init -backend-config=env/beta.backend.hcl
  backend "gcs" {}

  required_providers {
    google      = { source = "hashicorp/google", version = "~> 6.0" }
    google-beta = { source = "hashicorp/google-beta", version = "~> 6.0" }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

provider "google-beta" {
  project = var.project_id
  region  = var.region
}
