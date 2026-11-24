#!/usr/bin/env bash
# Turns on real AI replies: saves your OpenAI API key to .env and switches LLM_PROVIDER to
# openai.
#
#   bash scripts/set-llm-key.sh
#
# The key is typed hidden: it never appears on screen, in shell history, in process listings
# or anywhere but .env (git-ignored, kept out of Docker images, readable only by you).
# Then run `docker compose up -d --wait` so the worker picks it up. Set a monthly spend limit
# in your OpenAI account first.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

trap 'stty echo 2>/dev/null || true' EXIT

IFS= read -rs -p "Paste your OpenAI API key (hidden), then press Enter: " key
printf '\n' >&2
key=${key//[[:space:]]/}
if [[ ! $key =~ ^sk-[A-Za-z0-9_-]{20,}$ ]]; then
  printf "That doesn't look like an OpenAI API key (it starts with sk-). Nothing saved.\n" >&2
  exit 1
fi

# Keep everything else in .env; replace only these two settings.
tmp=$(mktemp .env.XXXXXX)
if [[ -f .env ]]; then
  grep -v -E '^(LLM_PROVIDER|LLM_API_KEY)=' .env >"$tmp" || true
else
  printf '# Local settings for Replyo (git-ignored). See .env.example for the rest.\n' >"$tmp"
fi
printf 'LLM_PROVIDER=openai\nLLM_API_KEY=%s\n' "$key" >>"$tmp"
mv "$tmp" .env
chmod 600 .env

printf 'Saved to .env: LLM_PROVIDER=openai, key ending ...%s.\n' "${key: -4}"
