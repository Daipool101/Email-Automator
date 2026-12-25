import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import nodemailer from 'nodemailer';
import {
  ALLOWED_SMTP_PORTS,
  isValidEmail,
  resolveAndValidateMailHost,
  sanitizeHeaderValue,
  validatePort,
} from '../server/mailSecurity.ts';
import {
  fetchSheetLeads,
  type SheetReadResult,
  type SheetRowUpdate,
  writeLeadUpdatesToSheet,
} from './googleSheets.ts';
import {
  ImapSentAppender,
  type MailboxScanResult,
  scanMailboxForSuppressions,
  type SentFolderAppenderLike,
} from './imapScanner.ts';
import {
  appendAuditCsvRow,
  type AutomationState,
  DEFAULT_AUDIT_CSV_PATH,
  DEFAULT_STATE_PATH,
  loadState,
  saveStateAtomic,
  selectNextDailyBatch,
} from './stateStore.ts';
import {
  buildDailyAuditEmail,
  type DailyAuditSummary,
  renderFrozenEmail,
} from './template.ts';

export interface MailSenderLike {
  sendMail(mail: {
    from: string;
    to: string;
    replyTo?: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<{ messageId?: string }>;
  verify?(): Promise<unknown>;
  close?(): void;
}

export interface DailyRunnerConfig {
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
  fromName: string;
  replyTo?: string;
  auditToEmail: string;
  googleSheetUrl: string;
  googleSheetTab?: string;
  googleServiceAccountJson?: string;
  imapEnabled: boolean;
  imapHost: string;
  imapPort: number;
  imapUser: string;
  imapPass: string;
  imapDaysBack: number;
  saveToSent?: boolean;
  imapSentFolder?: string;
  dailyLimit: number;
  explicitDailyLimitOverride: boolean;
  week1DailyLimit: number;
  afterWeek1DailyLimit: number;
  warmupDays: number;
  campaignStartDateIst?: string;
  minDelayMs: number;
  maxDelayMs: number;
  batchPauseEvery: number;
  batchPauseMs: number;
  maxFailureStreak: number;
  maxRetryAttempts: number;
  dryRun: boolean;
  skipIfAlreadyRanTodayIst?: boolean;
  statePath: string;
  auditCsvPath: string;
}

export interface DailyRunnerDeps {
  createTransporter?: (config: DailyRunnerConfig) => Promise<MailSenderLike>;
  createSentAppender?: (config: DailyRunnerConfig) => SentFolderAppenderLike;
  fetchSheet?: (args: {
    sheetUrl: string;
    tabName?: string;
    serviceAccountJson?: string;
  }) => Promise<SheetReadResult>;
  writeSheetUpdates?: (args: {
    spreadsheetId: string;
    tabName: string;
    serviceAccountJson: string;
    headers: string[];
    updates: SheetRowUpdate[];
  }) => Promise<number>;
  scanMailbox?: (config: {
    host: string;
    port: number;
    user: string;
    pass: string;
    daysBack?: number;
    sentFolder?: string;
  }) => Promise<MailboxScanResult>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: (msg: string) => void;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return /^(true|1|yes|y)$/i.test(value.trim());
}

function parsePositiveInt(value: string | undefined, fallback: number, min = 0): number {
  if (value === undefined || value.trim() === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.floor(num));
}

export function parseEmailList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const part of raw.split(/[,;\s]+/)) {
    const cleaned = part.trim().toLowerCase();
    if (cleaned && isValidEmail(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      valid.push(cleaned);
    }
  }
  return valid;
}

export function formatIstDate(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function resolveScheduledDailyLimit(params: {
  todayIst: string;
  startDateIst?: string;
  warmupDays: number;
  week1DailyLimit: number;
  afterWeek1DailyLimit: number;
  explicitDailyLimitOverride?: boolean;
  overrideLimit?: number;
}): { effectiveLimit: number; schedulePhase: string; effectiveStartDateIst: string; dayNumber: number } {
  const effectiveStartDateIst = params.startDateIst || params.todayIst;
  const startMs = Date.parse(`${effectiveStartDateIst}T00:00:00Z`);
  const todayMs = Date.parse(`${params.todayIst}T00:00:00Z`);
  const diffDays =
    Number.isFinite(startMs) && Number.isFinite(todayMs)
      ? Math.max(0, Math.floor((todayMs - startMs) / 86400000))
      : 0;
  const dayNumber = diffDays + 1;

  if (params.explicitDailyLimitOverride && params.overrideLimit && params.overrideLimit > 0) {
    return {
      effectiveLimit: params.overrideLimit,
      schedulePhase: `Manual override (${params.overrideLimit}/day)`,
      effectiveStartDateIst,
      dayNumber,
    };
  }

  if (dayNumber <= params.warmupDays) {
    return {
      effectiveLimit: params.week1DailyLimit,
      schedulePhase: `Week 1 (Day ${dayNumber} of ${params.warmupDays} — ${params.week1DailyLimit}/day)`,
      effectiveStartDateIst,
      dayNumber,
    };
  }

  return {
    effectiveLimit: params.afterWeek1DailyLimit,
    schedulePhase: `Full Volume (Day ${dayNumber} — ${params.afterWeek1DailyLimit}/day)`,
    effectiveStartDateIst,
    dayNumber,
  };
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DailyRunnerConfig {
  const smtpUser = (env.SMTP_USER || '').trim();
  const smtpPass = env.SMTP_PASS || '';
  const dryRun = parseBool(env.DRY_RUN, false) || process.argv.includes('--dry-run');
  const explicitDailyRaw = env.DAILY_LIMIT?.trim();
  const explicitDailyLimitOverride = Boolean(explicitDailyRaw && Number(explicitDailyRaw) > 0);
  const week1DailyLimit = parsePositiveInt(env.WEEK1_DAILY_LIMIT, 300, 1);
  const afterWeek1DailyLimit = parsePositiveInt(env.AFTER_WEEK1_DAILY_LIMIT, 490, 1);
  const warmupDays = parsePositiveInt(env.WARMUP_DAYS, 7, 1);
  const campaignStartDateIst = env.CAMPAIGN_START_DATE_IST?.trim() || undefined;

  return {
    smtpHost: (env.SMTP_HOST || 'smtp.hostinger.com').trim(),
    smtpPort: parsePositiveInt(env.SMTP_PORT, 465, 1),
    smtpUser,
    smtpPass,
    fromName: sanitizeHeaderValue(env.FROM_NAME || 'Team GetShortlisted', 120),
    replyTo: env.REPLY_TO?.trim() || smtpUser || undefined,
    auditToEmail: (env.AUDIT_TO_EMAIL || smtpUser).trim(),
    googleSheetUrl: (env.GOOGLE_SHEET_URL || '').trim(),
    googleSheetTab: env.GOOGLE_SHEET_TAB?.trim() || undefined,
    googleServiceAccountJson: env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() || undefined,
    imapEnabled: parseBool(env.IMAP_ENABLED, true),
    imapHost: (env.IMAP_HOST || 'imap.hostinger.com').trim(),
    imapPort: parsePositiveInt(env.IMAP_PORT, 993, 1),
    imapUser: (env.IMAP_USER || smtpUser).trim(),
    imapPass: env.IMAP_PASS || smtpPass,
    imapDaysBack: parsePositiveInt(env.IMAP_DAYS_BACK, 14, 1),
    saveToSent: parseBool(env.SAVE_TO_SENT, true),
    imapSentFolder: env.IMAP_SENT_FOLDER?.trim() || undefined,
    dailyLimit: explicitDailyLimitOverride
      ? parsePositiveInt(explicitDailyRaw, week1DailyLimit, 1)
      : week1DailyLimit,
    explicitDailyLimitOverride,
    week1DailyLimit,
    afterWeek1DailyLimit,
    warmupDays,
    campaignStartDateIst,
    minDelayMs: parsePositiveInt(env.MIN_DELAY_MS, 2500, 0),
    maxDelayMs: parsePositiveInt(env.MAX_DELAY_MS, 4000, 0),
    batchPauseEvery: parsePositiveInt(env.BATCH_PAUSE_EVERY, 50, 1),
    batchPauseMs: parsePositiveInt(env.BATCH_PAUSE_MS, 120000, 0),
    maxFailureStreak: parsePositiveInt(env.MAX_FAILURE_STREAK, 10, 1),
    maxRetryAttempts: parsePositiveInt(env.MAX_RETRY_ATTEMPTS, 3, 1),
    dryRun,
    skipIfAlreadyRanTodayIst: parseBool(env.SKIP_IF_ALREADY_RAN_TODAY, false),
    statePath: env.STATE_PATH || DEFAULT_STATE_PATH,
    auditCsvPath: env.AUDIT_CSV_PATH || DEFAULT_AUDIT_CSV_PATH,
  };
}

async function defaultCreateTransporter(config: DailyRunnerConfig): Promise<MailSenderLike> {
  const port = validatePort(config.smtpPort, ALLOWED_SMTP_PORTS, 'SMTP');
  const validatedHost = await resolveAndValidateMailHost(config.smtpHost);
  const secure = port === 465;

  return nodemailer.createTransport({
    host: validatedHost.address,
    port,
    secure,
    requireTLS: !secure,
    auth: {
      user: config.smtpUser,
      pass: config.smtpPass,
    },
    tls: {
      servername: validatedHost.hostname,
      rejectUnauthorized: true,
    },
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 25000,
    greetingTimeout: 25000,
    socketTimeout: 40000,
  } as any);
}

export async function runDailyAutomation(
  config: DailyRunnerConfig,
  deps: DailyRunnerDeps = {}
): Promise<{ summary: DailyAuditSummary; state: AutomationState }> {
  const log = deps.log || ((msg: string) => console.log(`[daily-runner] ${msg}`));
  const sleep = deps.sleep || ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || (() => new Date());
  const fetchSheet = deps.fetchSheet || fetchSheetLeads;
  const writeSheet = deps.writeSheetUpdates || writeLeadUpdatesToSheet;
  const scanMailbox = deps.scanMailbox || scanMailboxForSuppressions;
  const createTransporter = deps.createTransporter || defaultCreateTransporter;

  const rawMimeTransporter = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: 'windows',
  });

  async function buildRawSentMime(mail: {
    from: string;
    to: string;
    replyTo?: string;
    subject: string;
    text: string;
    html: string;
    messageId?: string;
    date: Date;
  }): Promise<Buffer> {
    const info = await rawMimeTransporter.sendMail(mail);
    return Buffer.isBuffer(info.message)
      ? info.message
      : Buffer.from(String(info.message || ''), 'utf8');
  }

  const createSentAppender =
    deps.createSentAppender ||
    ((cfg: DailyRunnerConfig) =>
      new ImapSentAppender({
        host: cfg.imapHost,
        port: cfg.imapPort,
        user: cfg.imapUser,
        pass: cfg.imapPass,
        preferredFolder: cfg.imapSentFolder,
      }));

  if (!config.googleSheetUrl) {
    throw new Error('GOOGLE_SHEET_URL is required.');
  }
  if (!config.dryRun) {
    if (!isValidEmail(config.smtpUser)) {
      throw new Error('SMTP_USER must be a valid email address.');
    }
    if (!config.smtpPass) {
      throw new Error('SMTP_PASS is required for live sending.');
    }
  }

  const runTime = now();
  const dateIst = formatIstDate(runTime);
  const state = loadState(config.statePath);
  const schedule = resolveScheduledDailyLimit({
    todayIst: dateIst,
    startDateIst: config.campaignStartDateIst || state.campaignStartDateIst,
    warmupDays: config.warmupDays,
    week1DailyLimit: config.week1DailyLimit,
    afterWeek1DailyLimit: config.afterWeek1DailyLimit,
    explicitDailyLimitOverride: config.explicitDailyLimitOverride,
    overrideLimit: config.dailyLimit,
  });
  const effectiveDailyLimit = schedule.effectiveLimit;

  // Safe backup-cron guard: if today's scheduled/full daily batch already completed, exit in seconds
  if (
    config.skipIfAlreadyRanTodayIst &&
    !config.dryRun &&
    !config.explicitDailyLimitOverride &&
    state.lastScheduledRunDateIst === dateIst
  ) {
    log(`Scheduled batch already completed for ${dateIst} (IST) — skipping duplicate backup trigger.`);
    return {
      summary: {
        dateIst,
        runIso: runTime.toISOString(),
        mode: 'LIVE',
        senderEmail: config.smtpUser || '(skipped)',
        dailyLimit: effectiveDailyLimit,
        schedulePhase: `${schedule.schedulePhase} (Already ran today — skipped)`,
        totalSheetRows: 0,
        attempted: 0,
        sent: 0,
        failed: 0,
        newBounces: 0,
        newOptOuts: 0,
        skippedDuplicates: 0,
        skippedSuppressed: 0,
        totalSentAllTime: Object.keys(state.sent).length,
        remainingLeads: 0,
        sheetUpdated: false,
        sheetUpdateNote: 'Skipped — daily batch already completed today',
        sentFolderNote: 'Skipped — daily batch already completed today',
        sampleErrors: [],
      },
      state,
    };
  }

  // Record the campaign start date on the first live non-override run
  if (!config.dryRun && !config.explicitDailyLimitOverride && !state.campaignStartDateIst) {
    state.campaignStartDateIst = config.campaignStartDateIst || dateIst;
  }

  const sheetUpdates: SheetRowUpdate[] = [];
  let newBounces = 0;
  let newOptOuts = 0;
  let sentCount = 0;
  let failedCount = 0;
  let attemptedCount = 0;
  let stoppedEarlyReason: string | undefined;
  const sampleErrors: Array<{ email: string; error: string }> = [];

  log(
    `Starting ${config.dryRun ? 'DRY RUN' : 'LIVE'} outreach for ${dateIst} | ${schedule.schedulePhase}`
  );

  // 1. Pre-flight IMAP bounce & quote-safe opt-out scan
  if (config.imapEnabled && config.imapUser && config.imapPass) {
    try {
      log(`Scanning IMAP inbox (${config.imapHost}:${config.imapPort}, last ${config.imapDaysBack}d)...`);
      const scanResult = await scanMailbox({
        host: config.imapHost,
        port: config.imapPort,
        user: config.imapUser,
        pass: config.imapPass,
        daysBack: config.imapDaysBack,
        sentFolder: config.imapSentFolder,
      });

      for (const b of scanResult.bounces) {
        if (!state.bounced[b.email]) {
          state.bounced[b.email] = {
            detectedAt: b.detectedAt,
            category: b.category,
            reason: b.reason,
          };
          newBounces++;
        }
      }
      for (const o of scanResult.optOuts) {
        if (!state.optedOut[o.email]) {
          state.optedOut[o.email] = {
            detectedAt: o.detectedAt,
            subject: o.subject,
          };
          newOptOuts++;
        }
      }
      let recoveredCount = 0;
      for (const r of scanResult.recoveredSent || []) {
        if (!state.sent[r.email]) {
          state.sent[r.email] = {
            sentAt: r.sentAt,
            rowNumber: 0,
            messageId: r.messageId,
          };
          delete state.failed[r.email];
          recoveredCount++;
        }
      }
      log(
        `IMAP scan complete (${scanResult.scannedMessages} messages): ${newBounces} new bounce(s), ${newOptOuts} new opt-out(s)${
          recoveredCount > 0 ? `, ${recoveredCount} already-sent lead(s) recovered from Sent folder` : ''
        }.`
      );
    } catch (err: any) {
      log(`IMAP scan skipped due to error: ${err?.message || 'unknown error'}`);
    }
  } else {
    log('IMAP pre-flight scan disabled or missing credentials.');
  }

  // 2. Read Master Google Sheet
  const sheet = await fetchSheet({
    sheetUrl: config.googleSheetUrl,
    tabName: config.googleSheetTab,
    serviceAccountJson: config.googleServiceAccountJson,
  });
  log(`Loaded ${sheet.rows.length} row(s) from Google Sheet (${sheet.mode}).`);

  // Queue Sheet status updates for newly discovered bounces/opt-outs
  if (sheet.mode === 'service_account' && (newBounces > 0 || newOptOuts > 0)) {
    for (const row of sheet.rows) {
      if (state.bounced[row.email] && !/^bounced$/i.test(row.status || '')) {
        sheetUpdates.push({
          rowNumber: row.rowNumber,
          status: 'Bounced',
          error: state.bounced[row.email].reason,
        });
      } else if (state.optedOut[row.email] && !/^opted\s*out$/i.test(row.status || '')) {
        sheetUpdates.push({
          rowNumber: row.rowNumber,
          status: 'Opted Out',
          error: 'Replied stop/unsubscribe',
        });
      }
    }
  }

  // 3. Deduplicate & pick today's unsent batch
  const selection = selectNextDailyBatch(sheet.rows, state, {
    dailyLimit: effectiveDailyLimit,
    maxRetryAttempts: config.maxRetryAttempts,
  });
  log(
    `Selected ${selection.batch.length} lead(s) to process (${selection.totalEligible} eligible, ${selection.skippedDuplicates} duplicates skipped, ${selection.skippedSuppressed} suppressed).`
  );

  // 4. Send emails safely with pacing, cooldown, and circuit breaker
  let transporter: MailSenderLike | null = null;
  let sentAppender: SentFolderAppenderLike | null = null;
  let savedToSentCount = 0;
  let savedToSentFailed = 0;
  let resolvedSentFolder = config.imapSentFolder || 'INBOX.Sent';
  const shouldSaveToSent = Boolean(
    !config.dryRun && config.saveToSent !== false && config.imapUser && config.imapPass
  );
  const safeFromName = sanitizeHeaderValue(config.fromName, 120).replace(/"/g, "'");
  const fromHeader = safeFromName ? `"${safeFromName}" <${config.smtpUser}>` : config.smtpUser;
  const replyTo = config.replyTo && isValidEmail(config.replyTo) ? config.replyTo : undefined;
  const auditRecipients = parseEmailList(config.auditToEmail);

  try {
    if (!config.dryRun && (selection.batch.length > 0 || auditRecipients.length > 0)) {
      transporter = await createTransporter(config);
      if (transporter.verify) {
        await transporter.verify();
        log(`SMTP connection verified for ${config.smtpUser}.`);
      }
    }
    if (shouldSaveToSent && selection.batch.length > 0) {
      sentAppender = createSentAppender(config);
    }

    let failureStreak = 0;

    for (let i = 0; i < selection.batch.length; i++) {
      const lead = selection.batch[i];
      attemptedCount++;
      const rendered = renderFrozenEmail(lead);

      if (config.dryRun) {
        sentCount++;
        log(`[DRY RUN] Would send #${i + 1} to ${lead.email} | Subject: "${rendered.subject}"`);
        continue;
      }

      try {
        const sentDate = now();
        const mailPayload = {
          from: fromHeader,
          to: lead.email,
          replyTo,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
        };
        const info = await transporter!.sendMail(mailPayload);

        const sentAt = sentDate.toISOString();
        state.sent[lead.email] = {
          sentAt,
          rowNumber: lead.rowNumber,
          name: lead.name,
          messageId: info.messageId || undefined,
        };
        delete state.failed[lead.email];
        sentCount++;
        failureStreak = 0;

        // Save copy into Hostinger's Sent folder via IMAP (non-fatal: never re-sends on append error)
        if (sentAppender) {
          try {
            const rawMime = await buildRawSentMime({
              ...mailPayload,
              messageId: info.messageId || undefined,
              date: sentDate,
            });
            resolvedSentFolder = await sentAppender.append(rawMime, sentDate);
            savedToSentCount++;
          } catch (appendErr: any) {
            savedToSentFailed++;
            log(
              `Warning: sent to ${lead.email}, but could not save copy to Sent folder: ${
                appendErr?.message || 'IMAP append failed'
              }`
            );
          }
        }

        sheetUpdates.push({
          rowNumber: lead.rowNumber,
          status: 'Sent',
          sentDate: sentAt,
          error: '',
        });

        if (sentCount % 25 === 0 || sentCount === selection.batch.length) {
          if (!config.dryRun) {
            saveStateAtomic(state, config.statePath);
          }
          log(`Progress: ${sentCount}/${selection.batch.length} sent.`);
        }
      } catch (err: any) {
        failedCount++;
        failureStreak++;
        const errMsg = sanitizeHeaderValue(err?.message || 'SMTP delivery error', 240);
        const prevAttempts = state.failed[lead.email]?.attempts || 0;
        state.failed[lead.email] = {
          lastAttemptAt: now().toISOString(),
          attempts: prevAttempts + 1,
          error: errMsg,
        };
        sheetUpdates.push({
          rowNumber: lead.rowNumber,
          status: 'Failed',
          error: errMsg,
        });
        if (sampleErrors.length < 15) {
          sampleErrors.push({ email: lead.email, error: errMsg });
        }
        log(`Failed sending to ${lead.email}: ${errMsg}`);

        const isFatalAuthOrQuota =
          /535|auth|invalid login|quota|daily limit|rate limit|421|too many messages/i.test(errMsg);
        if (isFatalAuthOrQuota) {
          stoppedEarlyReason = `Fatal SMTP auth/quota error: ${errMsg}`;
          break;
        }
        if (failureStreak >= config.maxFailureStreak) {
          stoppedEarlyReason = `Circuit breaker triggered after ${failureStreak} consecutive failures (last: ${errMsg}).`;
          break;
        }
      }

      // Pace sending between messages
      if (i < selection.batch.length - 1) {
        if (sentCount > 0 && sentCount % config.batchPauseEvery === 0) {
          // Close the idle IMAP socket before sleeping so Hostinger never times it out mid-cooldown
          if (sentAppender) {
            await sentAppender.close();
          }
          log(`Cooldown pause after ${sentCount} emails (${config.batchPauseMs}ms)...`);
          if (config.batchPauseMs > 0) await sleep(config.batchPauseMs);
        } else {
          const min = Math.min(config.minDelayMs, config.maxDelayMs);
          const max = Math.max(config.minDelayMs, config.maxDelayMs);
          const jitter = min + Math.floor(Math.random() * (max - min + 1));
          if (jitter > 0) await sleep(jitter);
        }
      }
    }
  } finally {
    if (sentAppender) {
      await sentAppender.close();
    }
    // Always persist state on live runs (even if stopped midway or crashed)
    if (!config.dryRun) {
      saveStateAtomic(state, config.statePath);
      log(`Saved checkpoint state (${Object.keys(state.sent).length} total sent all-time).`);
    }
  }

  // 5. Write statuses back to Master Google Sheet (if Service Account configured)
  let sheetUpdated = false;
  let sheetUpdateNote = 'Read-only public sheet (duplicates locked in automation/state.json)';
  if (!config.dryRun && config.googleServiceAccountJson && sheetUpdates.length > 0) {
    try {
      const updatedCount = await writeSheet({
        spreadsheetId: sheet.spreadsheetId,
        tabName: sheet.tabName,
        serviceAccountJson: config.googleServiceAccountJson,
        headers: sheet.headers,
        updates: sheetUpdates,
      });
      sheetUpdated = true;
      sheetUpdateNote = `Updated ${updatedCount} row(s) in Google Sheet`;
      log(sheetUpdateNote);
    } catch (err: any) {
      sheetUpdateNote = `Sheet update failed: ${sanitizeHeaderValue(err?.message || 'unknown', 140)}`;
      log(sheetUpdateNote);
    }
  } else if (config.dryRun) {
    sheetUpdateNote = config.googleServiceAccountJson
      ? 'Skipped (dry run — would update sheet live)'
      : 'Skipped (dry run, read-only public sheet)';
  }

  const sentFolderNote = config.dryRun
    ? 'Skipped (dry run)'
    : config.saveToSent === false
    ? 'Disabled (SAVE_TO_SENT=false)'
    : sentCount === 0
    ? 'No new emails sent'
    : savedToSentFailed > 0
    ? `Saved ${savedToSentCount}/${sentCount} to ${resolvedSentFolder} (${savedToSentFailed} copy warnings)`
    : `Saved ${savedToSentCount}/${sentCount} to ${resolvedSentFolder}`;

  const remainingLeads = Math.max(0, selection.totalEligible - sentCount);
  const summary: DailyAuditSummary = {
    dateIst,
    runIso: runTime.toISOString(),
    mode: config.dryRun ? 'DRY_RUN' : 'LIVE',
    senderEmail: config.smtpUser || '(dry-run)',
    dailyLimit: effectiveDailyLimit,
    schedulePhase: schedule.schedulePhase,
    totalSheetRows: sheet.rows.length,
    attempted: attemptedCount,
    sent: sentCount,
    failed: failedCount,
    newBounces,
    newOptOuts,
    skippedDuplicates: selection.skippedDuplicates,
    skippedSuppressed: selection.skippedSuppressed,
    totalSentAllTime: Object.keys(state.sent).length,
    remainingLeads,
    sheetUpdated,
    sheetUpdateNote,
    sentFolderNote,
    stoppedEarlyReason,
    sampleErrors,
  };

  if (!config.dryRun) {
    if (
      !config.explicitDailyLimitOverride &&
      !stoppedEarlyReason &&
      (sentCount > 0 || selection.totalEligible === 0)
    ) {
      state.lastScheduledRunDateIst = dateIst;
    }
    state.dailyHistory.push(summary);
    // Keep last 365 daily audit summaries in JSON
    if (state.dailyHistory.length > 365) {
      state.dailyHistory = state.dailyHistory.slice(-365);
    }
    saveStateAtomic(state, config.statePath);
    appendAuditCsvRow(summary, config.auditCsvPath);
  }

  // 6. Send Daily Audit Summary Email
  const auditEmail = buildDailyAuditEmail(summary);
  if (config.dryRun) {
    log(`[DRY RUN] Audit summary subject: "${auditEmail.subject}"`);
  } else if (transporter && auditRecipients.length > 0) {
    try {
      const toHeader = auditRecipients.join(', ');
      await transporter.sendMail({
        from: fromHeader,
        to: toHeader,
        subject: auditEmail.subject,
        text: auditEmail.text,
        html: auditEmail.html,
      });
      log(`Sent daily audit summary to ${toHeader}.`);
    } catch (err: any) {
      log(`Failed to send audit summary email: ${err?.message || 'unknown error'}`);
    }
  }

  if (transporter?.close) {
    transporter.close();
  }

  return { summary, state };
}

// Run only when invoked directly via CLI (never when imported by tests)
const isDirectRun =
  typeof process !== 'undefined' &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const cfg = loadConfigFromEnv();
  runDailyAutomation(cfg)
    .then(({ summary }) => {
      console.log(
        `[daily-runner] Completed ${summary.mode}: ${summary.sent} sent, ${summary.failed} failed, ${summary.remainingLeads} remaining.`
      );
      if (summary.stoppedEarlyReason) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error('[daily-runner] Fatal error:', err?.message || err);
      process.exitCode = 1;
    });
}
