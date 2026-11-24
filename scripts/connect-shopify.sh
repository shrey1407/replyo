#!/usr/bin/env bash
# Connects a bot's account to a Shopify store, so its order tools read orders live (Phase 5).
#
#   bash scripts/connect-shopify.sh demo-store kurta-corner.myshopify.com
#
# Asks for the app's credentials, hidden: a Dev Dashboard app's client ID and secret (every
# app made since 1 Jan 2026), or an older custom app's Admin API access token (shpat_…). They
# go to one `pnpm replyo orders:connect` run through the environment only: never on screen, in
# shell history, in process listings or in a file. Replyo checks them with Shopify, then stores
# them encrypted (D-044). The app needs read_orders and read_customers, and access to customers'
# phone and email (protected customer data).
set -euo pipefail
cd "$(dirname "$0")/.."

handle=${1:-}
shop=${2:-}
if [[ -z $handle || -z $shop ]]; then
  printf 'usage: bash scripts/connect-shopify.sh <bot handle> <shop>.myshopify.com\n' >&2
  exit 2
fi

trap 'stty echo 2>/dev/null || true' EXIT

IFS= read -rs -p "The app's client ID, or an Admin API access token (shpat_…), hidden: " first
printf '\n' >&2
first=${first//[[:space:]]/}
if [[ $first == shpat_* ]]; then
  SHOPIFY_ACCESS_TOKEN=$first exec pnpm replyo orders:connect "$handle" --shopify "$shop"
fi
IFS= read -rs -p "The app's client secret, hidden: " secret
printf '\n' >&2
secret=${secret//[[:space:]]/}
SHOPIFY_CLIENT_ID=$first SHOPIFY_CLIENT_SECRET=$secret \
  exec pnpm replyo orders:connect "$handle" --shopify "$shop"
