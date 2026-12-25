# System Architecture — Email Automator & Daily GitHub Actions Pipeline

This document describes the complete technical architecture of both:
1. **The Automated Daily Outreach Pipeline** (GitHub Actions — runs unattended at 4:00 PM IST every day)
2. **The Interactive Web Workbench** (React + Express — for testing templates, verifying SMTP credentials, manual runs, and inbox bounce cleaning)

---

## 1. High-Level Daily Automation Flow

```text
  [GitHub Actions Cron: 10:30 UTC / 4:00 PM IST Daily]
        (or Manual "Run workflow" with dry_run / daily_limit)
                            │
                            ▼
         ┌──────────────────────────────────────┐
         │  Concurrency Guard                   │
         │  group: daily-email-campaign         │
         │  cancel-in-progress: false           │
         └──────────────────┬───────────────────┘
                            ▼
         ┌──────────────────────────────────────┐
         │  1. Load Persistent State            │
         │     automation/state.json            │
         │     (sent, bounced, optedOut,        │
         │      failed, dailyHistory)           │
         └──────────────────┬───────────────────┘
                            ▼
         ┌──────────────────────────────────────┐
         │  2. Pre-Flight IMAP Scan (Optional)  │
         │     imap.hostinger.com:993 (SSL)     │
         │     • Detect bounce DSNs             │
         │     • Strip quotes & footer, detect  │
         │       "stop" / "unsubscribe" replies │
         │     • Add to state.bounced/optedOut  │
         └──────────────────┬───────────────────┘
                            ▼
         ┌──────────────────────────────────────┐
         │  3. Fetch Master Google Sheet        │
         │     • Mode A: Public CSV export      │
         │     • Mode B: Sheets API v4 (RS256   │
         │       JWT via Service Account JSON)  │
         └──────────────────┬───────────────────┘
                            ▼
         ┌──────────────────────────────────────┐
         │  4. Deduplicate & Select Batch       │
         │     Skip if:                         │
         │     • Duplicate email in sheet       │
         │     • Present in state.sent          │
         │     • Present in state.bounced       │
         │     • Present in state.optedOut      │
         │     • Failed attempts >= 3           │
         │     • Sheet Status already marked    │
         │       Sent / Bounced / Opted Out     │
         │     Take next N (DAILY_LIMIT)        │
         └──────────────────┬───────────────────┘
                            ▼
         ┌──────────────────────────────────────┐
         │  5. Paced SMTP Sending Loop          │
         │     smtp.hostinger.com:465 (SSL)     │
         │     • Frozen template + {{Name}}     │
         │     • 2.5–4.0s jitter between sends  │
         │     • 2-min cooldown every 50 emails │
         │     • Circuit breaker on 10 streak   │
         │       failures or auth/quota error   │
         │     • Record every result in memory  │
         │       & flush state in finally{}     │
         │     • Save read copy via IMAP APPEND │
         │       to INBOX.Sent (non-fatal)      │
         └──────────────────┬───────────────────┘
                            ▼
         ┌──────────────────────────────────────┐
         │  6. Update Master Google Sheet       │
         │     (Only if Service Account JSON    │
         │      is configured; batchUpdate)     │
         │     Writes: Status, Sent Date, Error │
         └──────────────────┬───────────────────┘
                            ▼
         ┌──────────────────────────────────────┐
         │  7. Send Daily Audit Summary Email   │
         │     to AUDIT_TO_EMAIL                │
         │     • Sent / Failed / Bounced /      │
         │       Opt-outs / Remaining / ETA     │
         └──────────────────┬───────────────────┘
                            ▼
         ┌──────────────────────────────────────┐
         │  8. Persist State Back to GitHub     │
         │     Commit automation/state.json &   │
         │     automation/audit-log.csv         │
         │     with "[skip ci]" message         │
         └──────────────────────────────────────┘
```

---

## 2. Why This Design Handles 10,000 – 100,000 Leads Safely

| Challenge | How the Architecture Solves It |
| :--- | :--- |
| **Never email the same person twice** | Deduplicates by lowercased email inside `automation/state.json` AND checks the Sheet's `Status` column. Even if rows are re-sorted, edited, or re-uploaded, nobody in `state.sent` can ever be sent twice. |
| **Crash or timeout mid-batch** | `try/finally` always flushes `state.json` and updates the sheet for every email already processed. The next run automatically resumes with only unsent addresses. |
| **Overlapping runs** | GitHub Actions `concurrency` prevents two runs from executing at the same time. |
| **False opt-outs from our own footer** | Our email contains `Reply "stop" to opt out`. `stripQuotedReplyText()` removes quoted lines (`>`), `On ... wrote:` blocks, `-----Original Message-----`, and our footer text before matching opt-out keywords. |
| **Bad addresses wasting quota** | Hard bounces enter `state.bounced` permanently. Transient delivery errors track `attempts` and stop retrying after 3 failures. |
| **Domain warm-up / spam risk** | `DAILY_LIMIT` defaults to `50` and is raised via a GitHub Variable (no code changes needed) up to `500/day`. Random 2.5–4.0s jitter + 2-minute pause every 50 sends mimics natural human traffic. |
| **100k row scale** | `state.json` for 100,000 sent entries is ~12–15 MB — well within GitHub repository limits. Google Sheets supports up to 10 million cells (~500k–1M rows with 5–10 columns). |
| **Zero hosting bill** | GitHub Actions provides 2,000 free minutes/month on private repos (unlimited on public repos — **keep the repo private** so your audit logs and lead emails stay private!). A 500-email run takes ~35–45 minutes/day (~1,200 min/month — fits inside the free tier!). |

---

## 3. Data Schema

### `automation/state.json`
```json
{
  "version": 1,
  "sent": {
    "user@example.com": {
      "sentAt": "2026-12-23T10:35:12.000Z",
      "rowNumber": 2,
      "name": "Priya",
      "messageId": "<id@getshortlisted.in>"
    }
  },
  "bounced": {
    "dead@example.com": {
      "detectedAt": "2026-12-23T10:30:05.000Z",
      "category": "Invalid Address",
      "reason": "550 5.1.1 User unknown"
    }
  },
  "optedOut": {
    "nope@example.com": {
      "detectedAt": "2026-12-23T10:30:06.000Z",
      "subject": "Re: are recruiters finding you on Naukri?"
    }
  },
  "failed": {
    "temp@example.com": {
      "lastAttemptAt": "2026-12-23T10:36:00.000Z",
      "attempts": 1,
      "error": "450 Try again later"
    }
  },
  "dailyHistory": []
}
```

### `automation/audit-log.csv`
Append-only daily CSV log:
`Date,Mode,DailyLimit,Attempted,Sent,Failed,NewBounces,NewOptOuts,SkippedDuplicates,SkippedSuppressed,RemainingLeads,SheetUpdated,StoppedEarlyReason`

---

## 4. Security Boundaries

1. **Secrets Management:**
   - All credentials (`SMTP_PASS`, `IMAP_PASS`, `GOOGLE_SERVICE_ACCOUNT_JSON`) are read strictly from `process.env` / GitHub Repository Secrets.
   - Never printed in logs, audit emails, or committed to Git.
   - **Important:** Always make the GitHub repository **Private** (because `automation/state.json` stores sent email addresses).
2. **Host & Input Validation:**
   - `server/mailSecurity.ts` blocks loopback/private/metadata IPs, enforces port allowlists (`465`/`587` SMTP, `993` IMAP), validates emails, strips CR/LF from headers, and restricts `/api/fetch-sheet` strictly to `https://docs.google.com/spreadsheets/d/...`.
   - `scripts/daily-runner.ts` enforces `tls: { rejectUnauthorized: true }`, `disableFileAccess: true`, and `disableUrlAccess: true` on `nodemailer`.
3. **GitHub Actions Expression Safety:**
   - Manual `workflow_dispatch` inputs are passed via `env:` mappings instead of inline `${{ ... }}` interpolation inside shell scripts, preventing command injection.
4. **Google Service Account Auth:**
   - Built directly on Node's built-in `crypto.createSign('RSA-SHA256')` with minimal scope (`https://www.googleapis.com/auth/spreadsheets`) — zero unnecessary third-party Google SDK attack surface.

---

## 5. GitHub Secrets & Variables Contract

### Required Secrets (Settings → Secrets and variables → Actions → Secrets)
| Secret | Example | Purpose |
| :--- | :--- | :--- |
| `SMTP_HOST` | `smtp.hostinger.com` | Outgoing mail server |
| `SMTP_PORT` | `465` | SSL port (`465` or `587`) |
| `SMTP_USER` | `hello@getshortlisted.in` | Sender mailbox |
| `SMTP_PASS` | *(Hostinger Third-Party App Password)* | SMTP auth password |
| `GOOGLE_SHEET_URL` | `https://docs.google.com/spreadsheets/d/...` | Master lead sheet |
| `AUDIT_TO_EMAIL` | `you@yourdomain.com, cto@yourdomain.com` | Receives daily summary email (supports comma-separated list) |

### Optional Secrets
| Secret | Purpose |
| :--- | :--- |
| `IMAP_HOST` / `IMAP_PORT` / `IMAP_USER` / `IMAP_PASS` | Defaults to `imap.hostinger.com:993` + `SMTP_USER`/`SMTP_PASS` |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Enables automatic write-back of `Status`, `Sent Date`, `Error` to Google Sheet |

### Optional Repository Variables (Settings → Secrets and variables → Actions → Variables)
| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `WEEK1_DAILY_LIMIT` | `300` | Emails/day for Days 1–7 (automatically tracked via `campaignStartDateIst`) |
| `AFTER_WEEK1_DAILY_LIMIT` | `490` | Emails/day automatically from Day 8 onward (stays safely under 500) |
| `WARMUP_DAYS` | `7` | Length of Week 1 ramp in days |
| `CAMPAIGN_START_DATE_IST` | *(auto)* | Optional override (`YYYY-MM-DD`) for Day 1 date |
| `DAILY_LIMIT` | *(blank)* | Leave blank to use automatic `300 → 490` schedule; set a number to force a fixed cap |
| `FROM_NAME` | `Team GetShortlisted` | Display name in recipient inbox |
| `REPLY_TO` | `hello@getshortlisted.in` | Reply-To address |
| `GOOGLE_SHEET_TAB` | *(first tab)* | Tab name if sheet has multiple tabs |
| `IMAP_ENABLED` | `true` | Set `false` to skip pre-flight bounce/opt-out scan |
| `IMAP_DAYS_BACK` | `14` | Lookback window for bounces and `"stop"` replies |
| `SAVE_TO_SENT` | `true` | Save a `\Seen` copy of each sent email to Hostinger's Sent folder via IMAP |
| `IMAP_SENT_FOLDER` | *(auto)* | Optional folder override (auto-detects `\Sent` / `INBOX.Sent`) |
| `MIN_DELAY_MS` | `2500` | Min pause between emails (ms) |
| `MAX_DELAY_MS` | `4000` | Max pause between emails (ms) |
| `BATCH_PAUSE_EVERY` | `50` | Trigger cooldown after this many sends |
| `BATCH_PAUSE_MS` | `120000` | Cooldown length in ms (default 2 min) |
| `MAX_FAILURE_STREAK` | `10` | Stop run if this many fail in a row |
| `MAX_RETRY_ATTEMPTS` | `3` | Skip permanently failed emails after N tries |
| `DRY_RUN` | `false` | Set `true` to simulate without sending |

---

## 6. Web Workbench Components (Manual Use / Testing)
- `src/App.tsx`: Template preview (sandboxed iframe), test send, CSV/Sheet loader, manual batch runner, Hostinger preset, Bounce Cleaner tab.
- `server.ts` + `server/mailSecurity.ts`: Hardened Express proxy for SMTP verify/send, IMAP bounce scanning, and public Google Sheet fetching.
- `scripts/template.ts`: Shared frozen GetShortlisted template & `renderSubjectLine` imported by both `src/App.tsx` and `scripts/daily-runner.ts`.
