#!/usr/bin/env bash
# Reads the values a deploy needs from Bitwarden Secrets Manager on the deploy host, by key name,
# so no workflow holds a token or a secret (atto/170; the pattern of memory-mcp's bws-env.sh).
#
#   bash scripts/with-deploy-values.sh --check             # print "<KEY>: set|not set", nothing else
#   bash scripts/with-deploy-values.sh -- command [args]   # run the command with the values
#
# The token comes from BWS_ACCESS_TOKEN, or the host's own ~/.bws_token. It reaches bws by
# environment only and is not passed on to the command. Fails closed: a key that is missing, empty,
# present twice or spread over lines stops the run before the command, naming the key and never a
# value. Under GitHub Actions each value is first registered with ::add-mask::.
# Exit: the command's own status; 1 a value could not be read; 2 a malformed call.
set -euo pipefail

# KEY, or KEY=VARIABLE where the command reads another name (wrangler reads the CLOUDFLARE_ ones).
# The ATTO_ keys without "=" are the placeholders in wrangler.jsonc.
SPECS=(
  ATTO_D1_DATABASE_ID
  ATTO_ACCESS_TEAM_DOMAIN
  ATTO_ACCESS_AUD
  ATTO_INGEST_CLIENT_ID
  ATTO_INGEST_OWNER_SUBJECT
  ATTO_TRIGGER_CLIENT_ID
  ATTO_CLOUDFLARE_API_TOKEN=CLOUDFLARE_API_TOKEN
  ATTO_CLOUDFLARE_ACCOUNT_ID=CLOUDFLARE_ACCOUNT_ID
)

export PATH="${PATH}:${HOME}/.local/bin"

die() { echo "with-deploy-values: $*" >&2; exit 1; }
usage() { echo "usage: $0 --check | -- command [args...]" >&2; exit 2; }

check_only=0
case "${1:-}" in
  --check) [ "$#" -eq 1 ] || usage; check_only=1 ;;
  --) [ "$#" -ge 2 ] || usage; shift ;;
  *) usage ;;
esac

command -v bws > /dev/null || die "bws is not installed"
command -v jq > /dev/null || die "jq is not installed"

if [ -z "${BWS_ACCESS_TOKEN:-}" ] && [ -r "${HOME}/.bws_token" ]; then
  # A dotenv file (BWS_ACCESS_TOKEN=...): load it, never read its contents as the token.
  # shellcheck source=/dev/null
  BWS_ACCESS_TOKEN=$(. "${HOME}/.bws_token" > /dev/null 2>&1 && printf '%s' "${BWS_ACCESS_TOKEN:-}") || BWS_ACCESS_TOKEN=""
fi
[ -n "${BWS_ACCESS_TOKEN:-}" ] || die "BWS_ACCESS_TOKEN is not set and ~/.bws_token has none"

listing=$(BWS_ACCESS_TOKEN="$BWS_ACCESS_TOKEN" bws secret list -o json 2> /dev/null) || die "bws secret list failed"
jq -e 'type == "array"' <<< "$listing" > /dev/null 2>&1 || die "bws did not return a JSON array of secrets"

exports=()
absent=0
for spec in "${SPECS[@]}"; do
  key="${spec%%=*}"
  variable="${spec#*=}"
  value=$(jq -r --arg k "$key" '[.[] | select(.key == $k) | .value] | if length == 1 then .[0] // "" else "" end' <<< "$listing")
  if [[ "$value" =~ [^[:space:]] && "$value" != *$'\n'* ]]; then
    [ "$check_only" -eq 0 ] || echo "$key: set"
    exports+=("${variable}=${value}")
  else
    echo "$key: not set"
    absent=1
  fi
done
unset listing value
[ "$absent" -eq 0 ] || die "a value is missing, empty, present twice or spans lines in Secrets Manager"
[ "$check_only" -eq 0 ] || exit 0

if [ "${GITHUB_ACTIONS:-}" = true ]; then
  for entry in "${exports[@]}"; do echo "::add-mask::${entry#*=}"; done
fi

exec env -u BWS_ACCESS_TOKEN "${exports[@]}" "$@"
