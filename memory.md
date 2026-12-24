# Project Memory — Email Automator & Daily GitHub Actions Outreach

This file is the permanent single source of truth for decisions, preferences, sender setup, template rules, and project history so nothing is lost across sessions.

---

## 1. User & Company Context
- **Product / Outreach Brand:** GetShortlisted (`https://getshortlisted.in`)
- **Primary Sender Mailbox:** `hello@getshortlisted.in`
- **Mail Provider:** Hostinger Starter Business Email (2FA enabled; uses a **Third-Party App Password** for SMTP/IMAP)
  - Outgoing SMTP: `smtp.hostinger.com`, port `465` (SSL/TLS)
  - Incoming IMAP: `imap.hostinger.com`, port `993` (SSL/TLS)
  - Hostinger Starter plan limit: **1,000 outgoing SMTP emails/day per mailbox** (subject to tighter safety limits during the first 30 days on newly registered domains)
- **Daily Schedule Target:** **4:00 PM IST** every day (`10:30 UTC` → cron `'30 10 * * *'`)
- **List Scale:** 10,000 to 100,000 (1 lakh) leads in a Master Google Sheet
- **Daily Target Volume (Automatic Ramp):**
  - **Week 1 (Days 1–7 from first live run):** **300 emails/day** (`WEEK1_DAILY_LIMIT=300`)
  - **Day 8 onward (automatically switches with no human action):** **490 emails/day** (`AFTER_WEEK1_DAILY_LIMIT=490`, safely below 500)
  - Start date recorded automatically in `automation/state.json` as `campaignStartDateIst` on the first live non-override run (can also be overridden via `CAMPAIGN_START_DATE_IST`).
- **Audit Report:** After every daily run finishes, send a summary audit email to `AUDIT_TO_EMAIL` (defaults to `SMTP_USER` if not set).
- **Zero Legacy Branding Rule:** Never include `cuddles`, `cuddlesfoundation.com`, `Form 10BE`, `Daan Utsav`, `Wish Tree`, `Alex`, `Jordan`, or hardcoded `Nishit` anywhere in code, templates, or tests.

---

## 2. Locked Design & Architecture Decisions
1. **Automation Engine Chosen:** **GitHub Actions** (free tier, runs automatically even when the user's laptop is closed and AI Studio preview is asleep).
   - Scheduled trigger: `30 10 * * *` (4:00 PM IST every day, since IST = UTC+5:30).
   - Manual trigger: `workflow_dispatch` with inputs for `dry_run`, `daily_limit`, and `skip_imap`.
   - Concurrency guard: `group: daily-email-campaign`, `cancel-in-progress: false` so two runs can never overlap or double-send.
2. **Permanent Duplicate Lock (Zero Paid DB Required):**
   - Primary lock: `automation/state.json`, automatically committed back to the GitHub repo after every live run.
   - Deduplicates strictly by **lowercased email address** (never by row number alone).
   - Also respects `Status` column in Google Sheet (`Sent`, `Bounced`, `Opted Out`, `Unsubscribed`).
   - Also keeps an append-only `automation/audit-log.csv` summarizing each day's run.
3. **Google Sheet Integration (Two Modes):**
   - **Mode A — Read-Only Public Sheet (zero Google Cloud setup):** Set Sheet sharing to *"Anyone with the link can view"*. Runner reads CSV via `https://docs.google.com/spreadsheets/d/<ID>/export?format=csv`. Duplicate protection still works 100% via `automation/state.json`.
   - **Mode B — Two-Way Read + Write-Back (recommended):** Create a free Google Service Account, store JSON in `GOOGLE_SERVICE_ACCOUNT_JSON` secret, share the Master Sheet as **Editor** with the service account email. Runner reads rows via Google Sheets API v4 and writes back `Status`, `Sent Date`, and `Error` columns automatically using built-in Node `crypto` RS256 JWT signing (no heavy external Google SDK required).
4. **Pre-Flight IMAP Bounce & Opt-Out Scanner:**
   - Before picking today's batch, scans recent `INBOX` emails on `imap.hostinger.com:993` for:
     - Hard/soft bounces (`mailer-daemon`, `postmaster`, `550`, `user unknown`, etc.)
     - Opt-out replies (`stop`, `unsubscribe`, `opt out`, `remove me`, `do not email`)
   - **Important safeguard:** Strips quoted original email lines (`>`, `On ... wrote:`, `-----Original Message-----`, and our own `P.S. We're here to help...` footer) BEFORE checking for `"stop"` so normal positive replies never get falsely opted out!
5. **Automatic Schedule & Safety Controls:**
   - Automatic ramp (no manual change needed after Week 1): Days 1–7 = **300/day**, Day 8+ = **490/day** (leave `DAILY_LIMIT` blank in GitHub Variables so the automatic schedule runs).
   - Delay between emails: `2500ms–4000ms` randomized jitter (~35–45 min for 490 emails including cooldown pauses).
   - Cooldown pause: `2 minutes` after every `50` sent emails.
   - Circuit breaker: halts run automatically after `10` consecutive SMTP errors (or immediately on auth/quota errors) so quota/leads aren't wasted.
   - Checkpointing: `automation/state.json` is saved in `try/finally` so even if a run stops partway, already-sent emails are never re-sent.
   - **Hostinger Sent Folder Sync:** Because plain SMTP does not save copies to webmail `Sent`, the runner automatically appends a `\Seen` RFC 2822 copy to `INBOX.Sent` via IMAP (`SAVE_TO_SENT=true` by default, optional `IMAP_SENT_FOLDER` override, 1 reconnect retry on idle timeout). Append failures are strictly **non-fatal** and never trigger duplicate sends; results are reported in the daily audit email.
6. **Frozen Email Template (Single Source of Truth in `scripts/template.ts`):**
   - Subject line: `{{Name}}, are recruiters finding you on Naukri?`
     - When `Name` is present (e.g. `Rahul`) → `Rahul, are recruiters finding you on Naukri?`
     - When `Name` is blank → cleanly drops leading `{{Name}}, ` → `Are recruiters finding you on Naukri?`
   - Greeting: `Hi {{Name}},` (falls back to `Hi there,` when blank)
   - Paragraph order: `Quick question:` comes **before** `I'm Akash from GetShortlisted.in.`
   - Hyperlinks:
     - `GetShortlisted.in` → `https://getshortlisted.in`
     - `👉 Let's Get Your Profile Noticed` → `https://getshortlisted.in/e1`
   - `P.S.` line uses the exact same `15px`, `#1e293b`, bold-prefix formatting as `Quick question:`.
7. **Security Rules:**
   - Never commit passwords, app passwords, or service account JSON keys to Git.
   - All secrets live in GitHub Repository Secrets (`SMTP_PASS`, `IMAP_PASS`, `GOOGLE_SERVICE_ACCOUNT_JSON`, etc.).
   - SMTP/IMAP TLS enforces `rejectUnauthorized: true`, `disableFileAccess: true`, `disableUrlAccess: true`.
   - Web UI holds credentials strictly in React memory (never `localStorage`/`sessionStorage`).
   - In GitHub Actions YAML, pass `inputs.*` through `env:` variables (never inline `${{ github.event.inputs.* }}` in `run:` scripts).
   - Preview iframe in web app uses `sandbox=""` isolation.

---

## 3. Environment & File Map
- Web app UI: `src/App.tsx`, `src/components/BounceCleaner.tsx`, `src/services/*`
- Express + Vite server: `server.ts`, `server/mailSecurity.ts`
- Shared frozen template: `scripts/template.ts`
- Automation engine:
  - `scripts/stateStore.ts` (persistent `automation/state.json` & `automation/audit-log.csv`)
  - `scripts/googleSheets.ts` (public CSV reader + optional Google Sheets API v4 RS256 reader/writer)
  - `scripts/imapScanner.ts` (bounce + safe opt-out reply detector over IMAP SSL)
  - `scripts/daily-runner.ts` (main CLI entry point with `--dry-run`, batching, pacing, checkpointing, audit email)
- Persistent Git-tracked data:
  - `automation/state.json`
  - `automation/audit-log.csv`
- Workflow:
  - `.github/workflows/daily-email-automation.yml`
- Docs:
  - `memory.md` (this file)
  - `architecture.md` (system design, data flow, failure modes)
  - `GITHUB_ACTIONS_SETUP.md` (simple step-by-step setup guide)
- Tests:
  - `tests/automator.test.ts` (web app + mail security + mock SMTP)
  - `tests/daily-runner.test.ts` (template, opt-out reply stripping, state dedupe, Sheets updater, full end-to-end daily runner with mock SMTP + audit email)

---

## 4. Open Notes / Next Milestones
- Web app Settings currently has an optional **Gmail API Token** tab next to **Hostinger / Custom SMTP**; user has not yet requested removing it or restoring Firebase Google Sign-In popup.
- Remember to keep `metadata.json` untouched per environment rules.
- For Google Sheet 2-way updates, user creates a Google Service Account once and adds `GOOGLE_SERVICE_ACCOUNT_JSON` to GitHub Secrets (optional — read-only public sheet mode works immediately without it).
