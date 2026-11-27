#!/usr/bin/env bash
# Turns on real AI replies: saves your OpenAI or OpenRouter API key to .env and switches
# LLM_PROVIDER to openai (OpenRouter speaks the same API).
#
#   bash scripts/set-llm-key.sh
#
# The key is typed hidden: it never appears on screen, in shell history, in process listings
# or anywhere but .env (git-ignored, kept out of Docker images, readable only by you).
# An OpenRouter key (sk-or-…) also points Replyo at OpenRouter, with Claude Haiku 5.5 for the
# answers (cheap: $0.10 / $0.50 per million tokens) and OpenAI's embedding model for search
# (Anthropic has none). An OpenAI key (sk-…) uses OpenAI directly with the default models.
# Then run `docker compose up -d --wait` so the containers pick it up. Set a spending limit on
# the key first (OpenAI: a monthly limit; OpenRouter: a credit limit on the key).
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

trap 'stty echo 2>/dev/null || true' EXIT

IFS= read -rs -p "Paste your OpenAI or OpenRouter API key (hidden), then press Enter: " key
printf '\n' >&2
key=${key//[[:space:]]/}
if [[ ! $key =~ ^sk-[A-Za-z0-9_-]{20,}$ ]]; then
  printf "That doesn't look like an OpenAI (sk-…) or OpenRouter (sk-or-…) key. Nothing saved.\n" >&2
  exit 1
fi

# Keep everything else in .env; replace only the AI settings.
settings='LLM_PROVIDER|LLM_API_KEY|LLM_BASE_URL|LLM_MODEL_ANSWER|LLM_MODEL_UNDERSTAND|LLM_REASONING_EFFORT|EMBEDDING_MODEL'
tmp=$(mktemp .env.XXXXXX)
if [[ -f .env ]]; then
  grep -v -E "^(${settings})=" .env >"$tmp" || true
else
  printf '# Local settings for Replyo (git-ignored). See .env.example for the rest.\n' >"$tmp"
fi
printf 'LLM_PROVIDER=openai\nLLM_API_KEY=%s\n' "$key" >>"$tmp"
if [[ $key == sk-or-* ]]; then
  provider=OpenRouter
  {
    printf 'LLM_BASE_URL=https://openrouter.ai/api/v1\n'
    printf 'LLM_MODEL_ANSWER=anthropic/claude-haiku-5.5\n'
    printf 'LLM_MODEL_UNDERSTAND=anthropic/claude-haiku-5.5\n'
    # No extended thinking: short, cheap answers.
    printf 'LLM_REASONING_EFFORT=none\n'
    printf 'EMBEDDING_MODEL=openai/text-embedding-3-small\n'
  } >>"$tmp"
else
  provider=OpenAI
fi
mv "$tmp" .env
chmod 600 .env

printf 'Saved to .env: %s, key ending ...%s.\n' "$provider" "${key: -4}"
printf 'Now run: docker compose up -d --wait\n'
