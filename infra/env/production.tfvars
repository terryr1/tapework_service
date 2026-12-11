project_id  = "tapework-prod"
bucket_name = "tapework-prod-uploads"

# tapework-prod was made by scripts/bootstrap-production.sh, so it isn't
# created (or managed) here. For a brand-new environment set this to true
# and pass -var billing_account=XXXXXX-XXXXXX-XXXXXX.
create_project = false
