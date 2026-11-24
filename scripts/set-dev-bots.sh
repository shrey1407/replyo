#!/usr/bin/env bash
# Saves your two dev Telegram bot tokens to .env, for talking to Replyo from your phone.
#
#   bash scripts/set-dev-bots.sh
#
# Tokens are typed hidden: they never appear on screen, in shell history, in process
# listings or anywhere but .env (git-ignored, kept out of Docker images, readable only by you).
# The first bot becomes Demo Store's, the second Demo Clinic's. Then run
# `docker compose up -d --wait` so the seed connects them.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

trap 'stty echo 2>/dev/null || true' EXIT

TOKEN_PATTERN='^[0-9]{5,16}:[A-Za-z0-9_-]{30,64}$'

ask_token() {
  local label=$1 token tries=0
  while ((tries < 3)); do
    IFS= read -rs -p "Paste the token of $label's bot (hidden), then press Enter: " token
    printf '\n' >&2
    token=${token//[[:space:]]/}
    if [[ $token =~ $TOKEN_PATTERN ]]; then
      REPLY=$token
      return 0
    fi
    printf "That doesn't look like a token from @BotFather (<digits>:<letters>). Try again.\n" >&2
    tries=$((tries + 1))
  done
  printf 'Nothing saved.\n' >&2
  exit 1
}

ask_token 'Demo Store'
store=$REPLY
ask_token 'Demo Clinic'
clinic=$REPLY
if [[ ${store%%:*} == "${clinic%%:*}" ]]; then
  printf 'Both tokens belong to the same bot; each business needs its own. Nothing saved.\n' >&2
  exit 1
fi

# Keep everything else in .env; replace only these two settings.
tmp=$(mktemp .env.XXXXXX)
if [[ -f .env ]]; then
  grep -v -E '^(DEV_TELEGRAM_BOT_TOKENS|TELEGRAM_API_BASE_URL)=' .env >"$tmp" || true
else
  printf '# Local settings for Replyo (git-ignored). See .env.example for the rest.\n' >"$tmp"
fi
printf 'DEV_TELEGRAM_BOT_TOKENS=%s,%s\nTELEGRAM_API_BASE_URL=https://api.telegram.org\n' \
  "$store" "$clinic" >>"$tmp"
mv "$tmp" .env
chmod 600 .env

# Bot IDs (the part before the colon) are public; the rest of the token is the secret.
printf 'Saved to .env: Demo Store -> bot %s, Demo Clinic -> bot %s, using real Telegram.\n' \
  "${store%%:*}" "${clinic%%:*}"
