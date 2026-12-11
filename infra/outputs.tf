output "project_id" { value = var.project_id }
output "project_number" { value = data.google_project.this.number }
output "bucket" { value = google_storage_bucket.uploads.name }
output "gateway_url" { value = "https://${google_api_gateway_gateway.gateway.default_hostname}" }
output "gateway_service_account" { value = local.gateway_sa }
output "deployer_service_account" { value = google_service_account.deployer.email }
output "ios_app_id" { value = google_firebase_apple_app.ios.app_id }
output "web_app_id" { value = google_firebase_web_app.web.app_id }
