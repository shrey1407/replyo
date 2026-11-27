#!/usr/bin/env bash
# Billing with your own Razorpay test account (Phase 6, D-110): saves its test-mode key ID, key
# secret and webhook secret to .env, and points the api and worker at Razorpay instead of the fake.
#
#   bash scripts/set-razorpay-keys.sh
#
# Test mode only: a live key (rzp_live_…) is refused here and by the api. The secrets are typed
# hidden: they never appear on screen, in shell history, in process listings or anywhere but
# .env (git-ignored, kept out of Docker images, readable only by you).
#
# Where to find them (Razorpay Dashboard, Test Mode switched on):
#   * Account & Settings → API Keys → Generate Test Key: the key ID and the key secret.
#   * Account & Settings → Webhooks → Add New Webhook: choose your own webhook secret (letters,
#     digits and _ . + / = - only), the URL https://<your tunnel>/webhooks/razorpay, and the
#     subscription.* and payment.failed events. Without a public URL, "Check again" on the
#     Billing page asks Razorpay instead.
# Then run `docker compose up -d --wait` so the api and worker pick them up.
#
# To go back to the local fake: delete the four RAZORPAY_ lines from .env.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

trap 'stty echo 2>/dev/null || true' EXIT

# The values go into .env as they are, unquoted, where Docker and Node read $, #, quotes and
# the like differently: only these characters are taken.
SAFE='^[A-Za-z0-9_.+/=-]+$'

IFS= read -r -p "Razorpay test key ID (rzp_test_…, shown): " key_id
key_id=${key_id//[[:space:]]/}
if [[ $key_id == rzp_live_* ]]; then
  printf "That's a live key. Replyo is a demo and only ever uses test mode. Nothing saved.\n" >&2
  exit 1
fi
if [[ ! $key_id =~ ^rzp_test_[A-Za-z0-9]{6,40}$ ]]; then
  printf "That doesn't look like a Razorpay test key ID (rzp_test_…). Nothing saved.\n" >&2
  exit 1
fi

IFS= read -rs -p "Key secret (hidden), then press Enter: " key_secret
printf '\n' >&2
key_secret=${key_secret//[[:space:]]/}
if [[ ${#key_secret} -lt 10 ]]; then
  printf "That key secret looks too short. Nothing saved.\n" >&2
  exit 1
fi
if [[ ! $key_secret =~ $SAFE ]]; then
  printf "That key secret has characters other than letters, digits and _ . + / = -. Nothing saved.\n" >&2
  exit 1
fi

IFS= read -rs -p "Webhook secret you chose in Razorpay (hidden), then press Enter: " webhook_secret
printf '\n' >&2
webhook_secret=${webhook_secret//[[:space:]]/}
if [[ ${#webhook_secret} -lt 12 ]]; then
  printf "The webhook secret needs 12 characters or more. Nothing saved.\n" >&2
  exit 1
fi
if [[ ! $webhook_secret =~ $SAFE ]]; then
  printf "Use only letters, digits and _ . + / = - in the webhook secret (change it in Razorpay too). Nothing saved.\n" >&2
  exit 1
fi

# Keep everything else in .env; replace only these settings.
tmp=$(mktemp .env.XXXXXX)
if [[ -f .env ]]; then
  grep -v -E '^(RAZORPAY_KEY_ID|RAZORPAY_KEY_SECRET|RAZORPAY_WEBHOOK_SECRET|RAZORPAY_API_BASE_URL)=' .env >"$tmp" || true
else
  printf '# Local settings for Replyo (git-ignored). See .env.example for the rest.\n' >"$tmp"
fi
printf 'RAZORPAY_KEY_ID=%s\nRAZORPAY_KEY_SECRET=%s\nRAZORPAY_WEBHOOK_SECRET=%s\nRAZORPAY_API_BASE_URL=https://api.razorpay.com\n' \
  "$key_id" "$key_secret" "$webhook_secret" >>"$tmp"
mv "$tmp" .env
chmod 600 .env

printf 'Saved to .env: Razorpay test key %s, its secret and the webhook secret.\n' "$key_id"
