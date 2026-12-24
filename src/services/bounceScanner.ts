import Papa from 'papaparse';
import type { RawBounceEmailMessage } from './smtpClient.ts';

export interface BounceRecord {
  email: string;
  reason: string;
  category: string;
  date: string;
  subject: string;
}

const EMAIL_EXTRACT_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const IGNORED_SYSTEM_LOCAL_PARTS = new Set([
  'mailer-daemon',
  'postmaster',
  'noreply',
  'no-reply',
  'bounce',
  'bounces',
  'daemon',
]);

export function categorizeBounceReason(text: string): string {
  const lower = text.toLowerCase();
  if (/user unknown|does not exist|no such user|address not found|550 5\.1\.1|recipient rejected|invalid recipient/.test(lower)) {
    return 'Invalid Address';
  }
  if (/mailbox full|quota exceeded|over quota|552|452/.test(lower)) {
    return 'Mailbox Full';
  }
  if (/dmarc|spf|dkim|spam|blacklist|blocklist|reputation|unsolicited/.test(lower)) {
    return 'Security / Spam Filter';
  }
  if (/blocked|denied|policy|rejected|forbidden|550/.test(lower)) {
    return 'Message Blocked';
  }
  if (/domain not found|no mx|host not found|could not resolve/.test(lower)) {
    return 'Domain Not Found';
  }
  if (/temporarily deferred|try again later|rate limit|421|450|451/.test(lower)) {
    return 'Temporary Failure';
  }
  return 'Delivery Failed';
}

export function extractBouncedEmails(text: string, ownEmail?: string): string[] {
  const ownLower = ownEmail ? ownEmail.trim().toLowerCase() : '';
  const matches = text.match(EMAIL_EXTRACT_RE) || [];
  const found = new Set<string>();

  for (const raw of matches) {
    const email = raw.trim().toLowerCase().replace(/[.,;:!?)]+$/, '');
    const [local] = email.split('@');
    if (!local || IGNORED_SYSTEM_LOCAL_PARTS.has(local)) continue;
    if (ownLower && email === ownLower) continue;
    if (/\.(png|jpg|jpeg|gif|pdf|css|js)$/i.test(email)) continue;
    found.add(email);
  }

  return Array.from(found);
}

export function parseBounceMessages(
  messages: RawBounceEmailMessage[],
  ownEmail?: string
): BounceRecord[] {
  const byEmail = new Map<string, BounceRecord>();

  for (const msg of messages) {
    const combined = `${msg.subject}\n${msg.text}`;
    const emails = extractBouncedEmails(combined, ownEmail);
    const category = categorizeBounceReason(combined);
    const reasonLine =
      msg.text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) =>
          /550|552|554|450|451|452|not found|unknown|full|blocked|rejected|denied|dmarc|spf/i.test(
            line
          )
        ) || msg.subject || category;

    for (const email of emails) {
      if (!byEmail.has(email)) {
        byEmail.set(email, {
          email,
          category,
          reason: reasonLine.slice(0, 180),
          date: msg.date,
          subject: msg.subject,
        });
      }
    }
  }

  return Array.from(byEmail.values());
}

export async function scanGmailBounces(
  accessToken: string,
  ownEmail?: string,
  daysBack = 30,
  maxResults = 100
): Promise<BounceRecord[]> {
  const query = encodeURIComponent(
    `(from:mailer-daemon OR from:postmaster OR "Delivery Status Notification" OR "Undeliverable") newer_than:${daysBack}d`
  );
  const listRes = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=${maxResults}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!listRes.ok) {
    throw new Error(`Gmail API HTTP ${listRes.status}: failed to list bounce messages.`);
  }
  const listData = await listRes.json();
  const ids: Array<{ id: string }> = listData.messages || [];

  const rawMessages: RawBounceEmailMessage[] = [];
  for (const item of ids.slice(0, maxResults)) {
    const msgRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${item.id}?format=full`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!msgRes.ok) continue;
    const msg = await msgRes.json();
    const headers: Array<{ name: string; value: string }> = msg.payload?.headers || [];
    const from = headers.find((h) => h.name.toLowerCase() === 'from')?.value || '';
    const subject = headers.find((h) => h.name.toLowerCase() === 'subject')?.value || '';
    const date =
      headers.find((h) => h.name.toLowerCase() === 'date')?.value || new Date().toISOString();
    const snippet = msg.snippet || '';
    rawMessages.push({ id: item.id, from, subject, date, text: snippet });
  }

  return parseBounceMessages(rawMessages, ownEmail);
}

export function exportBouncePoolCsv(records: BounceRecord[]): string {
  return Papa.unparse(
    records.map((r) => ({
      Email: r.email,
      Category: r.category,
      Reason: r.reason,
      Date: r.date,
      Subject: r.subject,
    }))
  );
}

export function cleanMasterCsvWithBounces(
  csvText: string,
  blockedEmails: Iterable<string>
): { cleanedCsv: string; totalRows: number; removedCount: number; keptCount: number } {
  const blocked = new Set(Array.from(blockedEmails, (e) => e.trim().toLowerCase()));
  const parsed = Papa.parse<Record<string, string>>(csvText, {
    header: true,
    skipEmptyLines: true,
  });
  const fields = parsed.meta.fields || [];
  const emailCol =
    fields.find((f) => /^email$/i.test(f.trim())) ||
    fields.find((f) => /e-?mail/i.test(f)) ||
    fields[0];

  const kept: Array<Record<string, string>> = [];
  let removedCount = 0;

  for (const row of parsed.data) {
    const raw = String(emailCol ? row[emailCol] ?? '' : '');
    const match = raw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    const normalized = match ? match[0].toLowerCase() : raw.trim().toLowerCase();
    if (normalized && blocked.has(normalized)) {
      removedCount++;
      continue;
    }
    kept.push(row);
  }

  return {
    cleanedCsv: Papa.unparse(kept, { columns: fields }),
    totalRows: parsed.data.length,
    removedCount,
    keptCount: kept.length,
  };
}
