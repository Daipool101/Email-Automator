# Simple Step-by-Step Setup Guide (Steps 1 to 6)

Your automation is already configured with your exact schedule:
- **Week 1 (Days 1–7):** **300 emails/day** automatically at **4:00 PM IST**
- **After Week 1 (Day 8 onward):** **490 emails/day** automatically at **4:00 PM IST** (no manual change needed!)
- **After every run:** Sends you a daily **Audit Summary Email** and saves progress permanently so **no one is ever emailed twice**.

*(Note: GitHub Actions scheduled jobs start right around 4:00 PM IST — occasionally a few minutes past depending on GitHub queue load — and 490 emails finish in ~45 minutes with safe spacing and cooldown pauses.)*

---

## Step 1: Create a Private GitHub Repository & Upload This Current Code
1. Open [github.com](https://github.com) → click **+** → **New repository**.
2. Name it `getshortlisted-email-automator` and choose **Private** (keeps your lead list and audit logs private).
3. Push/upload **this exact current code** into that repository (make sure the hidden `.github/workflows/daily-email-automation.yml` file is included).

---

## Step 2: Prepare Your Master Google Sheet
1. In Row 1 of your Google Sheet, add these columns:
   - `Name` | `Email` | `Status` | `Sent Date` | `Error`
2. Paste your 10,000 (or 100,000) leads into `Name` and `Email`.
3. Copy the full Google Sheet URL (`https://docs.google.com/spreadsheets/d/...`).
4. Choose how to share it:
   - **Quickest (Read-only Sheet):** Share → **Anyone with the link can view**. Duplicates are still 100% locked inside `automation/state.json`.
   - **Best (Auto-update Sheet Status):** Create a free Google Service Account in Google Cloud Console (enable **Google Sheets API**, download the JSON key), share the Sheet as **Editor** with the service account email, and paste the JSON into GitHub Secret `GOOGLE_SERVICE_ACCOUNT_JSON`.

---

## Step 3: Add Your Secrets in GitHub
Go to your GitHub repo → **Settings → Secrets and variables → Actions → Secrets tab → New repository secret**.

Add these **6 required secrets**:

| Secret Name | Value |
| :--- | :--- |
| `SMTP_HOST` | `smtp.hostinger.com` |
| `SMTP_PORT` | `465` |
| `SMTP_USER` | `hello@getshortlisted.in` |
| `SMTP_PASS` | *(Your Hostinger Third-Party App Password)* |
| `GOOGLE_SHEET_URL` | *(Full URL of your Google Sheet)* |
| `AUDIT_TO_EMAIL` | *(Email address to receive the daily summary)* |

*(Optional)* Add `GOOGLE_SERVICE_ACCOUNT_JSON` if you want GitHub to write `Sent`, `Bounced`, `Opted Out`, and `Error` back into your Sheet.

Under the **Variables** tab (optional — defaults are already built in!):
- Leave `DAILY_LIMIT` **blank** so the automatic **300/day (Week 1) → 490/day (Day 8+)** schedule runs automatically.
- `FROM_NAME` = `Team GetShortlisted`
- `REPLY_TO` = `hello@getshortlisted.in`

---

## Step 4: Run a Safe Dry-Run Test (0 Real Emails Sent)
1. Go to **Actions → Daily Email Outreach Automation → Run workflow**.
2. Set **`dry_run = true`** and **`daily_limit = 5`**.
3. Click **Run workflow** and check the logs to verify your Google Sheet rows, dynamic `{{Name}}`, subject line, and schedule phase read cleanly.

---

## Step 5: Send 1 Real Test Email
1. Put your own test email as the first unsent row in your Google Sheet.
2. Go to **Actions → Daily Email Outreach Automation → Run workflow**.
3. Set **`dry_run = false`** and **`daily_limit = 1`**.
4. Confirm both your test email (subject, bold text, clickable `Let's Get Your Profile Noticed` link, matching `P.S.` line) AND your **Daily Outreach Summary** audit email arrive properly.
   *(Because `daily_limit = 1` is a manual override, it will NOT start your 7-day Week 1 clock.)*

---

## Step 6: Leave It Running (Zero Daily Work)
Once Step 5 looks good, you don't need to touch anything else!
- On the **first automatic 4:00 PM IST run**, it locks `campaignStartDateIst` into `automation/state.json` and sends **300 emails/day** for **Days 1–7**.
- Starting **Day 8**, it automatically switches to **490 emails/day** every single day at **4:00 PM IST**.
- Check **`automation/audit-log.csv`** anytime inside your GitHub repo to view every day's history, or click **Actions → Disable workflow** to pause.
- Double-check **SPF, DKIM, and DMARC** are turned on in Hostinger DNS for `getshortlisted.in`.
