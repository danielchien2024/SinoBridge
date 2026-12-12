#!/usr/bin/env bash
# Run from a gcloud workstation or Cloud Shell. No writes unless --apply is explicit.
set -euo pipefail
cd "$(dirname "$0")"
project=${1:?Usage: provision.sh PROJECT_ID [--apply]}
mode=${2:-"--plan"}
[[ $project =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ && $# -le 2 && ( $mode == --plan || $mode == --apply ) ]] || exit 2
region=us-east1
zone=us-east1-b
sa="sinobridge@$project.iam.gserviceaccount.com"
bucket="gs://$project-sinobridge"
gc() {
  if [[ $mode == --apply ]]; then
    gcloud --project="$project" "$@"
  else
    printf '%q ' gcloud --project="$project" "$@"
    printf '\n'
  fi
}

gc services enable compute.googleapis.com iam.googleapis.com oslogin.googleapis.com \
  iap.googleapis.com storage.googleapis.com monitoring.googleapis.com
gc compute networks create sinobridge --subnet-mode=custom
gc compute networks subnets create sinobridge --network=sinobridge --region="$region" \
  --range=10.37.0.0/24 --stack-type=IPV4_IPV6 --ipv6-access-type=EXTERNAL --enable-private-ip-google-access
gc compute firewall-rules create sinobridge-iap --network=sinobridge --direction=INGRESS \
  --source-ranges=35.235.240.0/20 --allow=tcp:22 --target-tags=sinobridge
gc iam service-accounts create sinobridge
gc storage buckets create "$bucket" --location="$region" --default-storage-class=STANDARD \
  --public-access-prevention --uniform-bucket-level-access --soft-delete-duration=0 --lifecycle-file=lifecycle.json
gc storage buckets add-iam-policy-binding "$bucket" --member="serviceAccount:$sa" --role=roles/storage.objectCreator --format=none
gc projects add-iam-policy-binding "$project" --member="serviceAccount:$sa" --role=roles/monitoring.metricWriter --condition=None --format=none
gc compute instances create sinobridge --zone="$zone" --machine-type=e2-micro \
  --image-project=debian-cloud --image-family=debian-13 --boot-disk-type=pd-standard --boot-disk-size=30GB \
  --no-boot-disk-auto-delete --deletion-protection --shielded-secure-boot \
  --network-interface=subnet=sinobridge,stack-type=IPV4_IPV6,ipv6-network-tier=PREMIUM,no-address \
  --metadata=enable-oslogin=TRUE,block-project-ssh-keys=TRUE --tags=sinobridge \
  --service-account="$sa" --scopes=cloud-platform
gc compute instances describe sinobridge --zone="$zone" \
  --format='yaml(machineType,networkInterfaces,disks,serviceAccounts)'
