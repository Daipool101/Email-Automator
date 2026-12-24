export const FROZEN_SUBJECT_TEMPLATE = '{{Name}}, are recruiters finding you on Naukri?';

export const FROZEN_HTML_BODY = `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0; color: #1e293b; line-height: 1.6; font-size: 15px;">
  <p style="margin: 0 0 14px 0;">Hi {{Name}},</p>

  <p style="margin: 0 0 14px 0;"><strong>Quick question:</strong> When was the last time a recruiter reached out to you?</p>

  <p style="margin: 0 0 14px 0;">I'm Akash from <a href="https://getshortlisted.in" target="_blank" rel="noopener noreferrer" style="color: #2563eb; text-decoration: underline;">GetShortlisted.in</a>.</p>

  <p style="margin: 0 0 14px 0;">If it's been a while, your Naukri profile could be one of the reasons.</p>

  <p style="margin: 0 0 14px 0;">That's where we come in.</p>

  <p style="margin: 0 0 14px 0;">At GetShortlisted, we help people improve their Naukri profiles so recruiters can actually find them.</p>

  <p style="margin: 0 0 14px 0;">We've had clients receive calls from <strong>Bain, Amazon, EY, Deloitte</strong>, and more. This isn't a marketing gimmick. These are real experiences from people we've worked with.</p>

  <p style="margin: 0 0 14px 0;">We can't promise you a job, but we can help you get noticed.</p>

  <p style="margin: 0 0 14px 0;">Our job is to open doors. Yours is to walk through them.</p>

  <p style="margin: 0 0 14px 0;">👉 <a href="https://getshortlisted.in/e1" target="_blank" rel="noopener noreferrer" style="color: #2563eb; text-decoration: underline; font-weight: 600;">Let's Get Your Profile Noticed</a></p>

  <p style="margin: 0 0 18px 0;">Plans start at <strong>₹5,999</strong>.</p>

  <p style="margin: 0 0 18px 0;">Cheers,<br /><strong>Team GetShortlisted</strong></p>

  <p style="margin: 0;"><strong>P.S.</strong> We're here to help, not flood your inbox. Reply "stop" to opt out, or simply hit reply if you'd like to discuss your profile.</p>
</div>`;

export const FROZEN_PLAIN_TEXT = `Hi {{Name}},

Quick question: When was the last time a recruiter reached out to you?

I'm Akash from GetShortlisted.in.

If it's been a while, your Naukri profile could be one of the reasons.

That's where we come in.

At GetShortlisted, we help people improve their Naukri profiles so recruiters can actually find them.

We've had clients receive calls from Bain, Amazon, EY, Deloitte, and more. This isn't a marketing gimmick. These are real experiences from people we've worked with.

We can't promise you a job, but we can help you get noticed.

Our job is to open doors. Yours is to walk through them.

👉 Let's Get Your Profile Noticed: https://getshortlisted.in/e1

Plans start at ₹5,999.

Cheers,
Team GetShortlisted

P.S. We're here to help, not flood your inbox. Reply "stop" to opt out, or simply hit reply if you'd like to discuss your profile.`;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderTemplateString(
  template: string,
  variables: Record<string, string | undefined>,
  escapeValues = false
): string {
  const lowerMap = new Map<string, string>();
  for (const [key, val] of Object.entries(variables)) {
    if (typeof val === 'string') {
      lowerMap.set(key.trim().toLowerCase(), val.trim());
    }
  }

  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_full, rawKey: string) => {
    const key = rawKey.trim().toLowerCase();
    const resolved = lowerMap.get(key);
    if (resolved && resolved.length > 0) {
      return escapeValues ? escapeHtml(resolved) : resolved;
    }
    if (key === 'name') {
      return 'there';
    }
    return '';
  });
}

export function renderSubjectLine(
  subjectTemplate: string,
  variables: Record<string, string | undefined>
): string {
  const nameKey = Object.keys(variables).find((k) => k.trim().toLowerCase() === 'name');
  const rawName = nameKey ? variables[nameKey] : undefined;
  const hasName = Boolean(rawName && rawName.trim().length > 0);
  const normalized = hasName
    ? subjectTemplate
    : subjectTemplate.replace(/^\s*\{\{\s*name\s*\}\}\s*,\s*/i, '');
  const rendered = renderTemplateString(normalized, variables, false);
  return !hasName && rendered.length > 0
    ? rendered.charAt(0).toUpperCase() + rendered.slice(1)
    : rendered;
}

export function renderFrozenEmail(recipient: {
  name?: string;
  email: string;
  fields?: Record<string, string>;
}): { subject: string; html: string; text: string } {
  const vars: Record<string, string | undefined> = {
    ...(recipient.fields || {}),
    Name: recipient.name,
    Email: recipient.email,
  };
  return {
    subject: renderSubjectLine(FROZEN_SUBJECT_TEMPLATE, vars),
    html: renderTemplateString(FROZEN_HTML_BODY, vars, true),
    text: renderTemplateString(FROZEN_PLAIN_TEXT, vars, false),
  };
}

export interface DailyAuditSummary {
  dateIst: string;
  runIso: string;
  mode: 'LIVE' | 'DRY_RUN';
  senderEmail: string;
  dailyLimit: number;
  schedulePhase?: string;
  totalSheetRows: number;
  attempted: number;
  sent: number;
  failed: number;
  newBounces: number;
  newOptOuts: number;
  skippedDuplicates: number;
  skippedSuppressed: number;
  totalSentAllTime: number;
  remainingLeads: number;
  sheetUpdated: boolean;
  sheetUpdateNote: string;
  sentFolderNote?: string;
  stoppedEarlyReason?: string;
  sampleErrors: Array<{ email: string; error: string }>;
}

export function buildDailyAuditEmail(summary: DailyAuditSummary): {
  subject: string;
  html: string;
  text: string;
} {
  const etaDays =
    summary.dailyLimit > 0 ? Math.ceil(summary.remainingLeads / summary.dailyLimit) : 0;
  const modeBadge = summary.mode === 'DRY_RUN' ? '[DRY RUN] ' : '';
  const statusTag = summary.stoppedEarlyReason ? 'STOPPED EARLY' : 'DONE';
  const subject = `${modeBadge}Daily Email Audit (${summary.dateIst}): ${summary.sent}/${summary.dailyLimit} Sent — ${statusTag}`;

  const errorRowsHtml =
    summary.sampleErrors.length === 0
      ? ''
      : `<h3 style="margin: 20px 0 8px 0; font-size: 14px; color: #991b1b;">Sample Errors (${summary.sampleErrors.length} shown)</h3>
         <ul style="margin: 0; padding-left: 18px; font-size: 13px; color: #334155;">
           ${summary.sampleErrors
             .map(
               (e) =>
                 `<li style="margin-bottom: 4px;"><strong>${escapeHtml(e.email)}</strong>: ${escapeHtml(
                   e.error
                 )}</li>`
             )
             .join('')}
         </ul>`;

  const stopNoticeHtml = summary.stoppedEarlyReason
    ? `<p style="margin: 0 0 16px 0; padding: 10px 12px; background: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; color: #991b1b; font-size: 13px;"><strong>Stopped early:</strong> ${escapeHtml(
        summary.stoppedEarlyReason
      )}</p>`
    : '';

  const html = `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0; color: #1e293b; line-height: 1.5; font-size: 14px;">
  <h2 style="margin: 0 0 6px 0; font-size: 18px; color: #0f172a;">${escapeHtml(modeBadge)}Daily Outreach Summary</h2>
  <p style="margin: 0 0 16px 0; color: #64748b; font-size: 13px;">Date: ${escapeHtml(
    summary.dateIst
  )} (IST) &middot; Sender: ${escapeHtml(summary.senderEmail)}</p>
  ${stopNoticeHtml}
  <table style="width: 100%; border-collapse: collapse; font-size: 13px; border: 1px solid #e2e8f0;">
    <tbody>
      <tr><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">Schedule phase</td><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; text-align: right;">${escapeHtml(summary.schedulePhase || `Daily limit: ${summary.dailyLimit}`)}</td></tr>
      <tr><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">Sent today</td><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-weight: 600; text-align: right;">${summary.sent} / ${summary.dailyLimit}</td></tr>
      <tr><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">Failed today</td><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-weight: 600; text-align: right; color: ${summary.failed > 0 ? '#b91c1c' : '#0f172a'};">${summary.failed}</td></tr>
      <tr><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">New bounces detected (IMAP)</td><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-weight: 600; text-align: right;">${summary.newBounces}</td></tr>
      <tr><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">New "stop" opt-outs detected</td><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-weight: 600; text-align: right;">${summary.newOptOuts}</td></tr>
      <tr><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">Skipped duplicates</td><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; text-align: right;">${summary.skippedDuplicates}</td></tr>
      <tr><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">Skipped suppressed (bounced/opted out/max retries)</td><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; text-align: right;">${summary.skippedSuppressed}</td></tr>
      <tr><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">Total sent all-time</td><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-weight: 600; text-align: right;">${summary.totalSentAllTime}</td></tr>
      <tr><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">Remaining unsent leads</td><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-weight: 600; text-align: right;">${summary.remainingLeads} (~${etaDays} day(s) left)</td></tr>
      <tr><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">Master Sheet update</td><td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; text-align: right;">${escapeHtml(summary.sheetUpdateNote)}</td></tr>
      <tr><td style="padding: 8px 12px; color: #475569;">Hostinger Sent folder</td><td style="padding: 8px 12px; text-align: right;">${escapeHtml(summary.sentFolderNote || '—')}</td></tr>
    </tbody>
  </table>
  ${errorRowsHtml}
  <p style="margin: 18px 0 0 0; font-size: 12px; color: #64748b;">Sent automatically by your GitHub Actions daily email runner.</p>
</div>`;

  const textLines = [
    `${modeBadge}Daily Outreach Summary (${summary.dateIst} IST)`,
    `Sender: ${summary.senderEmail}`,
    `Schedule phase: ${summary.schedulePhase || `Daily limit: ${summary.dailyLimit}`}`,
    summary.stoppedEarlyReason ? `Stopped early: ${summary.stoppedEarlyReason}` : '',
    `Sent today: ${summary.sent} / ${summary.dailyLimit}`,
    `Failed today: ${summary.failed}`,
    `New bounces detected: ${summary.newBounces}`,
    `New opt-outs detected: ${summary.newOptOuts}`,
    `Skipped duplicates: ${summary.skippedDuplicates}`,
    `Skipped suppressed: ${summary.skippedSuppressed}`,
    `Total sent all-time: ${summary.totalSentAllTime}`,
    `Remaining unsent leads: ${summary.remainingLeads} (~${etaDays} day(s) left)`,
    `Master Sheet update: ${summary.sheetUpdateNote}`,
    summary.sentFolderNote ? `Hostinger Sent folder: ${summary.sentFolderNote}` : '',
    ...summary.sampleErrors.map((e) => `Error: ${e.email} -> ${e.error}`),
  ].filter(Boolean);

  return { subject, html, text: textLines.join('\n') };
}
