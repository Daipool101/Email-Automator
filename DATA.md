# DATA & Automation Setup Guide (Steps 1 to 6)

Same quick reference as `GITHUB_ACTIONS_SETUP.md`:

- **Week 1 (Days 1–7):** **300 emails/day** automatically at **4:00 PM IST**
- **Day 8 onward:** **490 emails/day** automatically at **4:00 PM IST** (no manual change needed)
- **Duplicate lock:** `automation/state.json` (permanent, lowercased email address)
- **Daily audit history:** `automation/audit-log.csv` + daily summary email to `AUDIT_TO_EMAIL`

## Step 1 — Create Private GitHub Repo & Push Current Code
Create a **Private** repo on GitHub and push this current codebase (including `.github/workflows/daily-email-automation.yml`).

## Step 2 — Prepare Your Master Google Sheet
Headers in Row 1: `Name` | `Email` | `Status` | `Sent Date` | `Error`.
- Read-only quick setup: Share → *"Anyone with the link can view"*.
- Auto-update setup (optional): Enable Google Sheets API, create a Service Account JSON key, share the Sheet as **Editor** with its `client_email`, and add it to secret `GOOGLE_SERVICE_ACCOUNT_JSON`.

## Step 3 — Add GitHub Secrets (`Settings → Secrets and variables → Actions → Secrets`)
- `SMTP_HOST` = `smtp.hostinger.com`
- `SMTP_PORT` = `465`
- `SMTP_USER` = `hello@getshortlisted.in`
- `SMTP_PASS` = *(your Hostinger third-party app password)*
- `GOOGLE_SHEET_URL` = *(your full Google Sheet URL)*
- `AUDIT_TO_EMAIL` = *(email that receives the daily summary)*

Leave `DAILY_LIMIT` **blank** in Variables so the automatic `300 → 490` ramp activates automatically.

## Step 4 — Dry-Run Test (0 Emails Sent)
GitHub → **Actions → Daily Email Outreach Automation → Run workflow** → `dry_run = true`, `daily_limit = 5`.

## Step 5 — Live 1-Email Test
Same screen → `dry_run = false`, `daily_limit = 1`. Verify both the outreach email and the audit summary email. (Manual overrides do not consume your Week 1 clock.)

## Step 6 — Hands-Off Daily Run
Every day at **4:00 PM IST**, GitHub automatically runs:
- **Days 1–7:** **300/day**
- **Day 8+:** **490/day**
- Pre-flight IMAP bounce & quote-safe `"stop"` opt-out scan
- Permanent deduplication + daily audit email + updated `automation/state.json` and `automation/audit-log.csv`.
