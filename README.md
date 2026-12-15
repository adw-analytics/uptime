# Aladwaa uptime check

Every 5 minutes a GitHub Action calls each service in [`services.json`](services.json) (twice,
15 s apart, before a run counts it as failed).

- **First failed run:** an issue **"🔴 <service> is down"** is opened with the `down` label. No alert
  yet: one GitHub runner can lose the route to a server for a run.
- **Next run fails too:** Telegram gets one message and the issue gets the `alerted` label.
- **Answers again:** the issue is closed. If Telegram was alerted it also gets a recovery message with
  the outage length; a one-off failure is closed as "not planned" without any message.

Nothing is sent while a service stays down or stays up. Open `down` issues = what is down now;
closed ones = outage history. Each run's results are in the Actions run summary.

## Setup

Repository secrets (**Settings → Secrets and variables → Actions**):

| Secret | What |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Bot that posts the alerts (can be the web-store alert bot) |
| `TELEGRAM_CHAT_ID` | Chat or group that receives them; the bot must be a member |

Without them the check still runs and opens issues; it only skips Telegram.

## Add or change a service

Add a line to `services.json`:

```json
{ "name": "My service", "url": "https://example.com/health", "json": { "status": "ok" } }
```

- No `text` or `json`: any 2xx answer is up.
- `"text": "ok"`: the body must contain that text.
- `"json": { "key": "value" }`: the body must be JSON with those top-level values.

A service you rename gets a new issue title, so close its old issue by hand.

## Run locally

```
node check.mjs --dry-run
```

Prints the results and touches neither GitHub nor Telegram. `SERVICES_FILE=other.json` checks
another list.

## Why a public repo

Scheduled Actions are free and unlimited in public repos; in a private repo a 5-minute check would
use up the organization's Actions minutes. The repo holds only public addresses, never secrets.
GitHub switches off schedules in public repos after 60 days without a commit, so the workflow
re-enables itself every Monday.
