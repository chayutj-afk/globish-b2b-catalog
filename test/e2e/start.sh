#!/bin/bash
# Local stand-in for production: mock Revenue Hub (JSON file) + fake PEAK (fakepeak.cjs), PEAK_MODE=prod.
# Every suite starts on a fresh server and seed (api.cjs, for one, marks INVs paid that ui.cjs expects open):
#   for t in api ui dealtype dealtype-after crawl fuzz; do test/e2e/start.sh && node test/e2e/$t.cjs; done
# On Postgres the same with start-pg.sh and E2E_DB=pg. One at a time: they share port 3950.
# KEEP=1: start again on the data as it is (dealtype-after.cjs kills the server in the middle of a request).
R="$(cd "$(dirname "$0")" && pwd)"; D=/tmp/sales-desk-e2e; mkdir -p $D /tmp/sales-desk-e2e-shots
pkill -f "dev-server.mjs 3950" 2>/dev/null
[ -n "$KEEP" ] || { node "$R/seed.cjs" $D/db.json && cp "$R/peak-seed.json" $D/peak.json; }
cd "$R/../.."
PEAK_HOOK_RECHECK_MS=30,30 AUTH_SECRET=qa-secret-qa-secret-qa-secret-qa-secret-1234 HUB_MODE=mock HUB_MOCK_FILE=$D/db.json FAKE_PEAK_FILE=$D/peak.json \
PEAK_MODE=prod PEAK_CONNECT_ID=cid PEAK_PASSWORD=pw PEAK_USER_TOKEN=ut PEAK_WEBHOOK_KEY=hookkey123 OWNER_EMAILS=admin@globish.co.th REVENUE_EXPORT_KEY=e2e-revenue-export-key-0123456789 CRON_SECRET=cron123 GCHAT_WEBHOOK_URL='https://chat.googleapis.com/v1/spaces/MAIN/messages?key=k&token=t' GCHAT_FINANCE_WEBHOOK_URL='https://chat.googleapis.com/v1/spaces/FIN/messages?key=k&token=t' \
nohup node --require "$R/fakepeak.cjs" test/dev-server.mjs 3950 > $D/server.log 2>&1 &
for i in $(seq 1 20); do curl -s -o /dev/null localhost:3950/signin.html && break; node -e "setTimeout(()=>{},300)"; done
echo "started on :3950"
