import fs from 'node:fs';
import path from 'node:path';
import type { DailyAuditSummary } from './template.ts';

export interface SentEntry {
  sentAt: string;
  rowNumber: number;
  name?: string;
  messageId?: string;
}

export interface BounceEntry {
  detectedAt: string;
  category: string;
  reason: string;
}

export interface OptOutEntry {
  detectedAt: string;
  subject: string;
}

export interface FailedEntry {
  lastAttemptAt: string;
  attempts: number;
  error: string;
}

export interface AutomationState {
  version: 1;
  campaignStartDateIst?: string;
  lastScheduledRunDateIst?: string;
  sent: Record<string, SentEntry>;
  bounced: Record<string, BounceEntry>;
  optedOut: Record<string, OptOutEntry>;
  failed: Record<string, FailedEntry>;
  dailyHistory: DailyAuditSummary[];
}

export interface SheetLeadRow {
  rowNumber: number; // 1-indexed spreadsheet row (header is row 1)
  email: string;
  name?: string;
  status?: string;
  fields: Record<string, string>;
}

export const DEFAULT_STATE_PATH = path.join(process.cwd(), 'automation', 'state.json');
export const DEFAULT_AUDIT_CSV_PATH = path.join(process.cwd(), 'automation', 'audit-log.csv');

export const AUDIT_CSV_HEADER =
  'DateIST,Mode,DailyLimit,Attempted,Sent,Failed,NewBounces,NewOptOuts,SkippedDuplicates,SkippedSuppressed,TotalSentAllTime,RemainingLeads,SheetUpdated,StoppedEarlyReason';

export function createEmptyState(): AutomationState {
  return {
    version: 1,
    sent: {},
    bounced: {},
    optedOut: {},
    failed: {},
    dailyHistory: [],
  };
}

export function loadState(filePath = DEFAULT_STATE_PATH): AutomationState {
  if (!fs.existsSync(filePath)) {
    return createEmptyState();
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) {
    return createEmptyState();
  }
  const parsed = JSON.parse(raw);
  return {
    version: 1,
    campaignStartDateIst:
      typeof parsed?.campaignStartDateIst === 'string' && parsed.campaignStartDateIst.trim()
        ? parsed.campaignStartDateIst.trim()
        : undefined,
    lastScheduledRunDateIst:
      typeof parsed?.lastScheduledRunDateIst === 'string' && parsed.lastScheduledRunDateIst.trim()
        ? parsed.lastScheduledRunDateIst.trim()
        : undefined,
    sent: parsed?.sent && typeof parsed.sent === 'object' ? parsed.sent : {},
    bounced: parsed?.bounced && typeof parsed.bounced === 'object' ? parsed.bounced : {},
    optedOut: parsed?.optedOut && typeof parsed.optedOut === 'object' ? parsed.optedOut : {},
    failed: parsed?.failed && typeof parsed.failed === 'object' ? parsed.failed : {},
    dailyHistory: Array.isArray(parsed?.dailyHistory) ? parsed.dailyHistory : [],
  };
}

export function saveStateAtomic(state: AutomationState, filePath = DEFAULT_STATE_PATH): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function csvEscape(value: string | number | boolean | undefined): string {
  const str = value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function appendAuditCsvRow(
  summary: DailyAuditSummary,
  csvPath = DEFAULT_AUDIT_CSV_PATH
): void {
  const dir = path.dirname(csvPath);
  fs.mkdirSync(dir, { recursive: true });
  const needsHeader = !fs.existsSync(csvPath) || fs.statSync(csvPath).size === 0;
  const row = [
    summary.dateIst,
    summary.mode,
    summary.dailyLimit,
    summary.attempted,
    summary.sent,
    summary.failed,
    summary.newBounces,
    summary.newOptOuts,
    summary.skippedDuplicates,
    summary.skippedSuppressed,
    summary.totalSentAllTime,
    summary.remainingLeads,
    summary.sheetUpdated,
    summary.stoppedEarlyReason || '',
  ]
    .map(csvEscape)
    .join(',');

  const content = needsHeader ? `${AUDIT_CSV_HEADER}\n${row}\n` : `${row}\n`;
  fs.appendFileSync(csvPath, content, 'utf8');
}

const ALREADY_DONE_STATUS_RE = /^(sent|delivered|bounced|opted[\s-]*out|unsubscribed|stop|do\s*not\s*email)$/i;

export interface BatchSelectionResult {
  batch: SheetLeadRow[];
  totalEligible: number;
  skippedDuplicates: number;
  skippedSuppressed: number;
}

export function selectNextDailyBatch(
  rows: SheetLeadRow[],
  state: AutomationState,
  options: { dailyLimit: number; maxRetryAttempts: number }
): BatchSelectionResult {
  const dailyLimit = Math.max(0, Math.floor(options.dailyLimit));
  const maxRetryAttempts = Math.max(1, Math.floor(options.maxRetryAttempts));

  const seenInSheet = new Set<string>();
  const eligible: SheetLeadRow[] = [];
  let skippedDuplicates = 0;
  let skippedSuppressed = 0;

  for (const row of rows) {
    const email = row.email.trim().toLowerCase();
    if (!email || !email.includes('@')) continue;

    if (seenInSheet.has(email)) {
      skippedDuplicates++;
      continue;
    }
    seenInSheet.add(email);

    if (state.sent[email]) {
      skippedDuplicates++;
      continue;
    }

    const statusTrimmed = (row.status || '').trim();
    if (statusTrimmed && ALREADY_DONE_STATUS_RE.test(statusTrimmed)) {
      if (/^sent|delivered$/i.test(statusTrimmed)) skippedDuplicates++;
      else skippedSuppressed++;
      continue;
    }

    if (state.bounced[email] || state.optedOut[email]) {
      skippedSuppressed++;
      continue;
    }

    const failedInfo = state.failed[email];
    if (failedInfo && failedInfo.attempts >= maxRetryAttempts) {
      skippedSuppressed++;
      continue;
    }

    eligible.push({ ...row, email });
  }

  return {
    batch: eligible.slice(0, dailyLimit),
    totalEligible: eligible.length,
    skippedDuplicates,
    skippedSuppressed,
  };
}
