#!/usr/bin/env sh
# Talk to WorkBuddy through the local OpenAI-compatible gateway.
#
#   dsh-workbuddy serve --port 8787 --api-key local-secret
#   sh examples/gateway-curl.sh
#
# Or, with the gateway enabled inside DSH (see examples/cordis.patch.yml),
# just start `dsh web` and use the same URLs.

BASE="${WORKBUDDY_GATEWAY:-http://127.0.0.1:8787}/v1"
KEY="${WORKBUDDY_GATEWAY_KEY:-local-secret}"

echo "== models =="
curl -sS "$BASE/models" -H "Authorization: Bearer $KEY" | head -c 1200
echo
echo

echo "== chat (non-streaming, China build default route) =="
curl -sS "$BASE/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "glm-5.3",
    "messages": [{"role": "user", "content": "用一句话介绍你自己"}]
  }'
echo
echo

echo "== chat (streaming, international build via model prefix) =="
curl -sS -N "$BASE/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "workbuddy-ai/gpt-5.5",
    "stream": true,
    "messages": [{"role": "user", "content": "Say hi in one sentence."}]
  }'
echo
