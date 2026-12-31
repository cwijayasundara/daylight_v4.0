#!/usr/bin/env bash
# One-time keyless GCP setup for Cloud Run deploys from GitHub Actions
# (Workload Identity Federation; no service-account keys are ever created).
# Usage: gcp/setup.sh --project P --region R --repo owner/app
set -euo pipefail

project="" region="" repo=""
while [ $# -gt 0 ]; do
  case "$1" in
    --project) project="${2:-}"; shift 2;;
    --region) region="${2:-}"; shift 2;;
    --repo) repo="${2:-}"; shift 2;;
    *) echo "unknown argument: $1" >&2; exit 2;;
  esac
done
if [ -z "$project" ] || [ -z "$region" ] || [ -z "$repo" ]; then
  echo "usage: gcp/setup.sh --project P --region R --repo owner/app" >&2
  exit 2
fi

ar_repo="daylight"
sa_name="daylight-deploy"
sa="$sa_name@$project.iam.gserviceaccount.com"
pool="github" # shared by every app in the project
# One provider per repo: each provider's attribute-condition names its own repo.
# Provider ids: 4-32 chars of [a-z0-9-], starting with a letter.
provider="gh-$(printf '%s' "${repo#*/}" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-')"
provider="${provider:0:32}"
while [ "${provider%-}" != "$provider" ]; do provider="${provider%-}"; done
if [ "${#provider}" -lt 4 ]; then
  echo "cannot derive a Workload Identity provider id from repo $repo" >&2
  exit 2
fi

echo "Enabling APIs"
gcloud services enable run.googleapis.com artifactregistry.googleapis.com iam.googleapis.com iamcredentials.googleapis.com --project "$project"

echo "Artifact Registry repo $ar_repo"
if ! gcloud artifacts repositories describe "$ar_repo" --location "$region" --project "$project" >/dev/null 2>&1; then
  gcloud artifacts repositories create "$ar_repo" --repository-format=docker --location "$region" --project "$project"
fi

echo "Deploy service account $sa"
if ! gcloud iam service-accounts describe "$sa" --project "$project" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$sa_name" --display-name "Daylight deploy" --project "$project"
fi
for role in roles/run.admin roles/artifactregistry.writer roles/iam.serviceAccountUser; do
  gcloud projects add-iam-policy-binding "$project" --member "serviceAccount:$sa" --role "$role" --condition=None >/dev/null
done

echo "Workload Identity pool and provider"
if ! gcloud iam workload-identity-pools describe "$pool" --location global --project "$project" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools create "$pool" --location global --display-name "GitHub" --project "$project"
fi
if ! gcloud iam workload-identity-pools providers describe "$provider" --workload-identity-pool "$pool" --location global --project "$project" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools providers create-oidc "$provider" \
    --workload-identity-pool "$pool" --location global --project "$project" \
    --issuer-uri "https://token.actions.githubusercontent.com" \
    --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
    "--attribute-condition=assertion.repository=='$repo' && assertion.ref=='refs/heads/main'"
fi

pool_name="$(gcloud iam workload-identity-pools describe "$pool" --location global --project "$project" --format='value(name)')"
provider_name="$(gcloud iam workload-identity-pools providers describe "$provider" --workload-identity-pool "$pool" --location global --project "$project" --format='value(name)')"

gcloud iam service-accounts add-iam-policy-binding "$sa" \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/$pool_name/attribute.repository/$repo" \
  --project "$project" >/dev/null

echo "Setting repo variables on $repo"
gh variable set GCP_PROJECT --body "$project" --repo "$repo"
gh variable set GCP_REGION --body "$region" --repo "$repo"
gh variable set GCP_WIF_PROVIDER --body "$provider_name" --repo "$repo"
gh variable set GCP_DEPLOY_SA --body "$sa" --repo "$repo"
gh variable set GCP_AR_REPO --body "$ar_repo" --repo "$repo"
echo "Done."
