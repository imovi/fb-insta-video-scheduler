#!/usr/bin/env bash
#
# Sends the code to the VPS and restarts it.
#
#   ./deploy/push.sh            code, then restart
#   ./deploy/push.sh --deps     the same, plus npm ci (after changing dependencies)
#   ./deploy/push.sh --dry      show what would go, send nothing
#
# Runs from Git Bash on Windows, where rsync does not exist — hence tar over
# ssh rather than the usual one-liner.
#
# Never sends data/ or .env. The queue, the Facebook token and the session
# secret live on the server and are not ours to overwrite from a laptop: doing
# so would replace whatever the server has been doing since the last push.

set -euo pipefail

HOST="${REELS_HOST:-root@187.127.217.44}"
APP="/srv/reels/app"
SERVICE="fb-reels-scheduler"

cd "$(dirname "$0")/.."

deps=false
dry=false
for arg in "$@"; do
  case "$arg" in
    --deps) deps=true ;;
    --dry)  dry=true ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

# Everything the running app needs, and nothing it keeps.
FILES=(server web package.json package-lock.json deploy .env.example README.md)

echo "→ $HOST:$APP"
for f in "${FILES[@]}"; do [ -e "$f" ] && echo "   $f"; done

if $dry; then
  echo "(dry run — nothing sent)"
  exit 0
fi

# Fail before touching the server if the code does not even parse.
echo "→ checking syntax"
for f in server/*.js web/app.js; do node --check "$f"; done

echo "→ sending"
tar czf - "${FILES[@]}" | ssh -o BatchMode=yes "$HOST" "tar xzf - -C $APP"

if $deps; then
  echo "→ npm ci"
  ssh -o BatchMode=yes "$HOST" "cd $APP && chown -R reels:reels . && sudo -u reels HOME=/srv/reels npm ci --omit=dev --no-audit --no-fund" | tail -3
fi

echo "→ restarting"
ssh -o BatchMode=yes "$HOST" "
  chown -R reels:reels $APP
  systemctl restart $SERVICE
  sleep 3
  systemctl is-active $SERVICE
  journalctl -u $SERVICE -n 4 --no-pager -o cat
"

echo "→ reachable?"
curl -s -o /dev/null -m 20 -w "   https://video.habiburrahman.cloud/login.html  HTTP %{http_code}\n" \
  https://video.habiburrahman.cloud/login.html
