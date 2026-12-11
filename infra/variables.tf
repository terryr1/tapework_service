variable "project_id" {
  type        = string
  description = "Google Cloud / Firebase project ID (global, e.g. tapework-prod)."
}

variable "region" {
  type    = string
  default = "us-central1"
}

variable "firestore_location" {
  type    = string
  default = "nam5"
}

variable "bucket_name" {
  type        = string
  description = "Uploads bucket (globally unique), e.g. tapework-prod-uploads."
}

variable "bucket_location" {
  type    = string
  default = "US"
}

variable "bucket_cors_origins" {
  type        = list(string)
  default     = []
  description = "Origins allowed to read the bucket from a browser. Empty means no CORS (matches beta)."
}

variable "create_project" {
  type        = bool
  default     = false
  description = "Create the project too. Needs billing_account and (optionally) org_id."
}

variable "billing_account" {
  type        = string
  default     = null
  description = "Billing account ID (XXXXXX-XXXXXX-XXXXXX). Cloud Functions need billing on."
}

variable "org_id" {
  type    = string
  default = null
}

variable "ios_bundle_id" {
  type    = string
  default = "com.tapework"
}

variable "gateway_id" {
  type    = string
  default = "tapework-gateway"
}

variable "api_id" {
  type    = string
  default = "tapework-api"
}

variable "web_app_name" {
  type        = string
  default     = "Tapework web"
  description = "Display name of the Firebase web app (beta's predates this and is called tapework)."
}
