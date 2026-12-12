# Operations guide

## Environments
- **Production** — Render service `edu-ai`, branch `main`, manual deploys. Real data, real keys.
- **Staging** — `deploy/render.staging.yaml`. Branch `staging`, auto-deploys, its own empty database, fake data (`ALLOW_SEED=true`).
  Flow: push to `staging` → test there → open a PR into `main` → merge → deploy production.
  Never copy production secrets (WhatsApp token, Backblaze key, DATA_ENCRYPTION_KEY) into staging.

## Watching production
- Admin → **System Health**: uptime, response times (p50/p95/p99), server errors in the last 5 minutes, memory, database size.
- Admin → **Activity Log & Backups**: who changed what, audit-chain check, backup and restore-test status.
- Point a free uptime monitor (UptimeRobot, Better Stack) at `https://<your-site>/api/ready`. It returns 200 only when the database answers.
- Set `ALERT_EMAIL` (+ `SMTP_*`) to be emailed on error bursts, backup failures and crashes (max one email per 30 minutes).
- Logs: slow (>1.5 s) and failed requests are written as JSON lines with the request id the user sees in an error message.

## Incidents
1. Open Render logs, search the request id from the user's error.
2. Check System Health and Activity Log & Backups.
3. If data is damaged: admin backup tools → restore point; verify with the restore test first.

## Before every deploy
CI (tests + `npm audit`) must be green. After deploy, `/api/ready` must return `"db":"up"`.
