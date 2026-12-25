import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import nodemailer from 'nodemailer';
import {
  buildDailyAuditEmail,
  renderFrozenEmail,
  renderSubjectLine,
} from '../scripts/template.ts';
import {
  createEmptyState,
  loadState,
  saveStateAtomic,
  selectNextDailyBatch,
  type SheetLeadRow,
} from '../scripts/stateStore.ts';
import {
  buildSheetUpdateRanges,
  columnIndexToLetter,
  parseCsvToLeads,
} from '../scripts/googleSheets.ts';
import {
  attachImapErrorHandlers,
  isBounceMessage,
  isOptOutReply,
  isOutreachSubject,
  resolveSentFolderName,
  stripQuotedReplyText,
} from '../scripts/imapScanner.ts';
import {
  type DailyRunnerConfig,
  formatIstDate,
  parseEmailList,
  resolveScheduledDailyLimit,
  runDailyAutomation,
} from '../scripts/daily-runner.ts';

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'email-auto-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function startMockSmtpServer() {
  const messages: Array<{ rcpt: string[]; data: string }> = [];
  const server = net.createServer((socket) => {
    socket.write('220 mock.local ESMTP Ready\r\n');
    let inData = false;
    let buffer = '';
    let dataBuffer = '';
    let rcpt: string[] = [];

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\r\n')) {
        const idx = buffer.indexOf('\r\n');
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        if (inData) {
          if (line === '.') {
            inData = false;
            messages.push({ rcpt: [...rcpt], data: dataBuffer });
            rcpt = [];
            dataBuffer = '';
            socket.write('250 2.0.0 OK queued\r\n');
          } else {
            dataBuffer += line + '\r\n';
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-mock.local\r\n250 OK\r\n');
        } else if (upper.startsWith('MAIL FROM')) {
          rcpt = [];
          socket.write('250 OK\r\n');
        } else if (upper.startsWith('RCPT TO')) {
          const m = line.match(/<([^>]+)>/);
          if (m) rcpt.push(m[1]);
          socket.write('250 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });

  return new Promise<{
    port: number;
    messages: typeof messages;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        messages,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

test('Template: frozen GetShortlisted email renders Name, fallback, hyperlink, matching P.S., and HTML-escapes values', () => {
  const withName = renderFrozenEmail({ name: 'Priya', email: 'priya@example.com' });
  assert.equal(withName.subject, 'Priya, are recruiters finding you on Naukri?');
  assert.match(withName.html, /Hi Priya,/);
  assert.match(withName.html, /<strong>Quick question:<\/strong>/);
  assert.match(withName.html, /href="https:\/\/getshortlisted\.in\/e1"/);
  assert.match(withName.html, /<p style="margin: 0;"><strong>P\.S\.<\/strong> We're here to help/);

  const quickIdx = withName.html.indexOf('Quick question:');
  const akashIdx = withName.html.indexOf("I'm Akash from");
  assert.ok(quickIdx > 0 && akashIdx > quickIdx, 'Quick question must precede intro line');

  const noName = renderFrozenEmail({ email: 'anon@example.com' });
  assert.equal(noName.subject, 'Are recruiters finding you on Naukri?');
  assert.match(noName.html, /Hi there,/);

  const xssAttempt = renderFrozenEmail({ name: '<script>alert(1)</script>', email: 'x@example.com' });
  assert.doesNotMatch(xssAttempt.html, /<script>/);
  assert.match(xssAttempt.html, /&lt;script&gt;/);

  assert.equal(renderSubjectLine('Following up, {{Name}}', { Name: '' }), 'Following up, there');
});

test('IMAP opt-out detection: strips quoted footer cleanly and never false-positives on normal replies', () => {
  const positiveReply = `Yes, I'm interested! Can we talk tomorrow at 5 PM?

On Wed, Dec 23, 2026 at 4:00 PM Team GetShortlisted <hello@getshortlisted.in> wrote:
> Hi Priya,
> P.S. We're here to help, not flood your inbox. Reply "stop" to opt out, or simply hit reply if you'd like to discuss your profile.`;

  assert.equal(isOptOutReply('Re: Priya, are recruiters finding you on Naukri?', positiveReply), false);

  const unquotedFooter = `Sounds great, please share pricing details.
P.S. We're here to help, not flood your inbox. Reply "stop" to opt out.`;
  assert.equal(isOptOutReply('Re: Naukri profile', unquotedFooter), false);
  assert.equal(stripQuotedReplyText(unquotedFooter), 'Sounds great, please share pricing details.');

  assert.equal(isOptOutReply('Re: Naukri profile', 'stop'), true);
  assert.equal(isOptOutReply('Re: Naukri profile', 'STOP.\n\n> quoted'), true);
  assert.equal(isOptOutReply('Re: Naukri profile', 'Please unsubscribe me from this list.'), true);
  assert.equal(isOptOutReply('Re: Naukri profile', 'Opt out please'), true);
  assert.equal(isOptOutReply('Stop', ''), true);

  assert.equal(isBounceMessage('mailer-daemon@googlemail.com', 'Delivery Status Notification'), true);
  assert.equal(isBounceMessage('priya@gmail.com', 'Interested in profile review'), false);
});

test('Google Sheets helper: column letters, CSV parsing, and auto-created Status/Sent Date/Error ranges', () => {
  assert.equal(columnIndexToLetter(0), 'A');
  assert.equal(columnIndexToLetter(25), 'Z');
  assert.equal(columnIndexToLetter(26), 'AA');
  assert.equal(columnIndexToLetter(27), 'AB');

  const csv = 'Name,Email,Company\nAsha,asha@example.com,Zeta\nInvalid,bad-row,Nope\nVikram,"Vikram <VIKRAM@Example.org>",Beta';
  const parsed = parseCsvToLeads(csv);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].rowNumber, 2);
  assert.equal(parsed.rows[0].email, 'asha@example.com');
  assert.equal(parsed.rows[1].rowNumber, 4);
  assert.equal(parsed.rows[1].email, 'vikram@example.org');

  const upd = buildSheetUpdateRanges('Sheet1', ['Name', 'Email'], [
    { rowNumber: 2, status: 'Sent', sentDate: '2026-12-23T10:30:00Z', error: '' },
  ]);
  assert.equal(upd.headerChanged, true);
  assert.deepEqual(upd.updatedHeaders, ['Name', 'Email', 'Status', 'Sent Date', 'Error']);
  assert.equal(upd.data[0].range, "'Sheet1'!A1:E1");
  assert.equal(upd.data[1].range, "'Sheet1'!C2");
  assert.deepEqual(upd.data[1].values, [['Sent']]);
  assert.equal(upd.data[2].range, "'Sheet1'!D2");
  assert.equal(upd.data[3].range, "'Sheet1'!E2");
});

test('State store: atomic persistence and strict duplicate/bounce/opt-out/retry filtering', async () => {
  await withTempDir((dir) => {
    const statePath = path.join(dir, 'state.json');
    const state = createEmptyState();
    state.sent['already@example.com'] = { sentAt: '2026-12-22T10:30:00Z', rowNumber: 2 };
    state.bounced['dead@example.com'] = {
      detectedAt: '2026-12-22T10:30:00Z',
      category: 'Invalid Address',
      reason: '550 unknown',
    };
    state.optedOut['stop@example.com'] = { detectedAt: '2026-12-22T10:30:00Z', subject: 'stop' };
    state.failed['flaky@example.com'] = {
      lastAttemptAt: '2026-12-22T10:30:00Z',
      attempts: 3,
      error: '450 timeout',
    };

    saveStateAtomic(state, statePath);
    const reloaded = loadState(statePath);

    const rows: SheetLeadRow[] = [
      { rowNumber: 2, email: 'already@example.com', name: 'A', fields: {} },
      { rowNumber: 3, email: 'sheetdone@example.com', name: 'B', status: 'Sent', fields: {} },
      { rowNumber: 4, email: 'dead@example.com', name: 'C', fields: {} },
      { rowNumber: 5, email: 'stop@example.com', name: 'D', fields: {} },
      { rowNumber: 6, email: 'flaky@example.com', name: 'E', fields: {} },
      { rowNumber: 7, email: 'fresh1@example.com', name: 'F1', fields: {} },
      { rowNumber: 8, email: 'FRESH1@example.com', name: 'F1-dup', fields: {} },
      { rowNumber: 9, email: 'fresh2@example.com', name: 'F2', fields: {} },
    ];

    const res = selectNextDailyBatch(rows, reloaded, { dailyLimit: 5, maxRetryAttempts: 3 });
    assert.deepEqual(
      res.batch.map((r) => r.email),
      ['fresh1@example.com', 'fresh2@example.com']
    );
    assert.equal(res.skippedDuplicates, 3); // already, sheetdone, dup fresh1
    assert.equal(res.skippedSuppressed, 3); // dead, stop, flaky
  });
});

test('IST date formatting converts UTC timestamp accurately', () => {
  assert.equal(formatIstDate(new Date('2026-12-23T10:30:00Z')), '2026-12-23'); // 4:00 PM IST
  assert.equal(formatIstDate(new Date('2026-12-23T19:00:00Z')), '2026-12-24'); // 12:30 AM IST next day
});

test('End-to-end: Daily runner sends paced batch, prevents duplicates across Run 1 & Run 2, updates Sheet, and sends audit email', async () => {
  await withTempDir(async (dir) => {
    const smtp = await startMockSmtpServer();
    const statePath = path.join(dir, 'state.json');
    const auditCsvPath = path.join(dir, 'audit-log.csv');
    const sheetUpdatesLog: Array<{ rowNumber: number; status: string }> = [];

    const mockSheetRows: SheetLeadRow[] = [
      { rowNumber: 2, email: 'sheet-sent@example.com', name: 'Done', status: 'Sent', fields: {} },
      { rowNumber: 3, email: 'bounced-now@example.com', name: 'Bad', fields: {} },
      { rowNumber: 4, email: 'opted-now@example.com', name: 'Stop', fields: {} },
      { rowNumber: 5, email: 'lead1@example.com', name: 'Aarav', fields: {} },
      { rowNumber: 6, email: 'lead1@example.com', name: 'Aarav Dup', fields: {} },
      { rowNumber: 7, email: 'lead2@example.com', name: 'Bhavna', fields: {} },
      { rowNumber: 8, email: 'lead3@example.com', name: 'Chetan', fields: {} },
      { rowNumber: 9, email: 'lead4@example.com', name: 'Divya', fields: {} },
    ];

    const baseConfig: DailyRunnerConfig = {
      smtpHost: '127.0.0.1',
      smtpPort: smtp.port,
      smtpUser: 'hello@getshortlisted.in',
      smtpPass: 'secret-test',
      fromName: 'Team GetShortlisted',
      replyTo: 'hello@getshortlisted.in',
      auditToEmail: 'founder@getshortlisted.in',
      googleSheetUrl: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit',
      googleServiceAccountJson: '{"client_email":"bot@test.iam.gserviceaccount.com","private_key":"fake"}',
      imapEnabled: true,
      imapHost: 'imap.hostinger.com',
      imapPort: 993,
      imapUser: 'hello@getshortlisted.in',
      imapPass: 'secret-test',
      imapDaysBack: 14,
      dailyLimit: 3,
      explicitDailyLimitOverride: true,
      week1DailyLimit: 300,
      afterWeek1DailyLimit: 490,
      warmupDays: 7,
      minDelayMs: 0,
      maxDelayMs: 0,
      batchPauseEvery: 50,
      batchPauseMs: 0,
      maxFailureStreak: 5,
      maxRetryAttempts: 3,
      dryRun: false,
      statePath,
      auditCsvPath,
    };

    const makeDeps = () => ({
      createTransporter: async () =>
        nodemailer.createTransport({
          host: '127.0.0.1',
          port: smtp.port,
          secure: false,
          ignoreTLS: true,
          disableFileAccess: true,
          disableUrlAccess: true,
        }),
      fetchSheet: async () => ({
        spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWx',
        tabName: 'Sheet1',
        headers: ['Name', 'Email', 'Status'],
        rows: mockSheetRows,
        mode: 'service_account' as const,
      }),
      writeSheetUpdates: async (args: { updates: Array<{ rowNumber: number; status: string }> }) => {
        for (const u of args.updates) sheetUpdatesLog.push({ rowNumber: u.rowNumber, status: u.status });
        return args.updates.length;
      },
      scanMailbox: async () => ({
        scannedMessages: 12,
        bounces: [
          {
            email: 'bounced-now@example.com',
            category: 'Invalid Address',
            reason: '550 unknown',
            detectedAt: '2026-12-23T10:00:00Z',
          },
        ],
        optOuts: [
          {
            email: 'opted-now@example.com',
            subject: 'Re: Naukri',
            detectedAt: '2026-12-23T10:05:00Z',
          },
        ],
      }),
      sleep: async () => {},
      now: () => new Date('2026-12-23T10:30:00Z'),
      log: () => {},
    });

    try {
      // Run 1: sends 3 fresh leads + 1 audit email = 4 SMTP messages total
      const run1 = await runDailyAutomation(baseConfig, makeDeps());
      assert.equal(run1.summary.sent, 3);
      assert.equal(run1.summary.remainingLeads, 1);
      assert.equal(run1.summary.newBounces, 1);
      assert.equal(run1.summary.newOptOuts, 1);
      assert.equal(run1.summary.sheetUpdated, true);
      assert.equal(smtp.messages.length, 4);

      const recipientsRun1 = smtp.messages.map((m) => m.rcpt[0]);
      assert.deepEqual(recipientsRun1, [
        'lead1@example.com',
        'lead2@example.com',
        'lead3@example.com',
        'founder@getshortlisted.in',
      ]);
      assert.match(smtp.messages[0].data, /Aarav, are recruiters finding you on Naukri\?/);
      assert.match(smtp.messages[3].data, /Daily Outreach Summary \(2026-12-23 IST\)/);
      assert.match(smtp.messages[3].data, /Sent today: 3 \/ 3/);
      assert.match(smtp.messages[3].data, /Updated 5 row\(s\) in Google Sheet/);

      // Sheet updates must include Bounced, Opted Out, and 3 Sent rows
      assert.ok(sheetUpdatesLog.some((u) => u.rowNumber === 3 && u.status === 'Bounced'));
      assert.ok(sheetUpdatesLog.some((u) => u.rowNumber === 4 && u.status === 'Opted Out'));
      assert.equal(sheetUpdatesLog.filter((u) => u.status === 'Sent').length, 3);

      // Run 2 on exact same sheet: MUST send ONLY lead4 + 1 audit email (zero duplicates!)
      smtp.messages.length = 0;
      const run2 = await runDailyAutomation(baseConfig, makeDeps());
      assert.equal(run2.summary.sent, 1);
      assert.equal(run2.summary.remainingLeads, 0);
      assert.equal(run2.summary.totalSentAllTime, 4);
      assert.deepEqual(
        smtp.messages.map((m) => m.rcpt[0]),
        ['lead4@example.com', 'founder@getshortlisted.in']
      );

      // Dry-run check: sends 0 emails
      smtp.messages.length = 0;
      const dryRun = await runDailyAutomation({ ...baseConfig, dryRun: true }, makeDeps());
      assert.equal(dryRun.summary.mode, 'DRY_RUN');
      assert.equal(dryRun.summary.sent, 0);
      assert.equal(smtp.messages.length, 0);

      // Audit CSV contains header + 2 live runs (no dry run row)
      const csvLines = fs.readFileSync(auditCsvPath, 'utf8').trim().split('\n');
      assert.equal(csvLines.length, 3);
    } finally {
      await smtp.close();
    }
  });
});

test('Circuit breaker stops immediately after consecutive SMTP failures and preserves checkpoint', async () => {
  await withTempDir(async (dir) => {
    const statePath = path.join(dir, 'state.json');
    const auditCsvPath = path.join(dir, 'audit-log.csv');
    let callCount = 0;

    const { summary } = await runDailyAutomation(
      {
        smtpHost: '127.0.0.1',
        smtpPort: 465,
        smtpUser: 'hello@getshortlisted.in',
        smtpPass: 'pass',
        fromName: 'Team GetShortlisted',
        auditToEmail: 'founder@getshortlisted.in',
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit',
        imapEnabled: false,
        imapHost: 'imap.hostinger.com',
        imapPort: 993,
        imapUser: 'hello@getshortlisted.in',
        imapPass: 'pass',
        imapDaysBack: 14,
        dailyLimit: 10,
        explicitDailyLimitOverride: true,
        week1DailyLimit: 300,
        afterWeek1DailyLimit: 490,
        warmupDays: 7,
        minDelayMs: 0,
        maxDelayMs: 0,
        batchPauseEvery: 50,
        batchPauseMs: 0,
        maxFailureStreak: 2,
        maxRetryAttempts: 3,
        dryRun: false,
        statePath,
        auditCsvPath,
      },
      {
        createTransporter: async () => ({
          async sendMail(mail) {
            if (mail.to === 'founder@getshortlisted.in') return { messageId: 'audit' };
            callCount++;
            if (callCount === 1) return { messageId: 'ok-1' };
            throw new Error('451 Temporary local problem');
          },
        }),
        fetchSheet: async () => ({
          spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWx',
          tabName: 'Sheet1',
          headers: ['Name', 'Email'],
          rows: [
            { rowNumber: 2, email: 'ok@example.com', name: 'One', fields: {} },
            { rowNumber: 3, email: 'f1@example.com', name: 'Two', fields: {} },
            { rowNumber: 4, email: 'f2@example.com', name: 'Three', fields: {} },
            { rowNumber: 5, email: 'never@example.com', name: 'Four', fields: {} },
          ],
          mode: 'public_csv',
        }),
        sleep: async () => {},
        log: () => {},
      }
    );

    assert.equal(summary.sent, 1);
    assert.equal(summary.failed, 2);
    assert.match(summary.stoppedEarlyReason || '', /Circuit breaker/);

    const saved = loadState(statePath);
    assert.ok(saved.sent['ok@example.com']);
    assert.equal(saved.failed['f1@example.com']?.attempts, 1);
    assert.equal(saved.failed['f2@example.com']?.attempts, 1);
    assert.equal(saved.sent['never@example.com'], undefined);

    const auditEmail = buildDailyAuditEmail(summary);
    assert.match(auditEmail.subject, /STOPPED EARLY/);
  });
});

test('Automatic ramp schedule: Week 1 (Days 1-7) = 300/day, Day 8+ = 490/day, manual override respected', () => {
  const day1 = resolveScheduledDailyLimit({
    todayIst: '2026-12-23',
    startDateIst: undefined,
    warmupDays: 7,
    week1DailyLimit: 300,
    afterWeek1DailyLimit: 490,
  });
  assert.equal(day1.dayNumber, 1);
  assert.equal(day1.effectiveLimit, 300);
  assert.equal(day1.effectiveStartDateIst, '2026-12-23');
  assert.match(day1.schedulePhase, /Week 1 \(Day 1 of 7 — 300\/day\)/);

  const day7 = resolveScheduledDailyLimit({
    todayIst: '2026-12-29',
    startDateIst: '2026-12-23',
    warmupDays: 7,
    week1DailyLimit: 300,
    afterWeek1DailyLimit: 490,
  });
  assert.equal(day7.dayNumber, 7);
  assert.equal(day7.effectiveLimit, 300);
  assert.match(day7.schedulePhase, /Week 1 \(Day 7 of 7 — 300\/day\)/);

  const day8 = resolveScheduledDailyLimit({
    todayIst: '2026-12-30',
    startDateIst: '2026-12-23',
    warmupDays: 7,
    week1DailyLimit: 300,
    afterWeek1DailyLimit: 490,
  });
  assert.equal(day8.dayNumber, 8);
  assert.equal(day8.effectiveLimit, 490);
  assert.match(day8.schedulePhase, /Full Volume \(Day 8 — 490\/day\)/);

  const override = resolveScheduledDailyLimit({
    todayIst: '2026-12-23',
    startDateIst: '2026-12-23',
    warmupDays: 7,
    week1DailyLimit: 300,
    afterWeek1DailyLimit: 490,
    explicitDailyLimitOverride: true,
    overrideLimit: 1,
  });
  assert.equal(override.effectiveLimit, 1);
  assert.match(override.schedulePhase, /Manual override/);
});

test('Sent folder resolution prefers explicit match, \\Sent specialUse, then INBOX.Sent fallback', () => {
  assert.equal(
    resolveSentFolderName([
      { path: 'INBOX' },
      { path: 'INBOX.Sent', specialUse: '\\Sent' },
      { path: 'Sent' },
    ]),
    'INBOX.Sent'
  );

  assert.equal(
    resolveSentFolderName([
      { path: 'INBOX' },
      { path: 'CustomSent', specialUse: '\\Sent' },
      { path: 'INBOX.Sent' },
    ]),
    'CustomSent'
  );

  assert.equal(
    resolveSentFolderName(
      [
        { path: 'INBOX' },
        { path: 'INBOX.Sent', specialUse: '\\Sent' },
        { path: 'Archive.Sent' },
      ],
      'archive.sent'
    ),
    'Archive.Sent'
  );

  assert.equal(
    resolveSentFolderName([{ path: 'INBOX' }, { path: 'Sent Messages' }]),
    'Sent Messages'
  );

  assert.equal(resolveSentFolderName([{ path: 'INBOX' }]), 'INBOX.Sent');
});

test('Sent folder IMAP sync: appends RFC 2822 copy for every live send, skips on dry-run & saveToSent=false, and is non-fatal on failure', async () => {
  await withTempDir(async (dir) => {
    const statePath = path.join(dir, 'state.json');
    const auditCsvPath = path.join(dir, 'audit-log.csv');
    const appendedMessages: Array<{ raw: string; date?: Date }> = [];
    let appenderClosed = 0;

    const baseConfig: DailyRunnerConfig = {
      smtpHost: '127.0.0.1',
      smtpPort: 465,
      smtpUser: 'hello@getshortlisted.in',
      smtpPass: 'pass',
      fromName: 'Team GetShortlisted',
      replyTo: 'hello@getshortlisted.in',
      auditToEmail: 'founder@getshortlisted.in',
      googleSheetUrl: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit',
      imapEnabled: false,
      imapHost: 'imap.hostinger.com',
      imapPort: 993,
      imapUser: 'hello@getshortlisted.in',
      imapPass: 'pass',
      imapDaysBack: 14,
      saveToSent: true,
      dailyLimit: 5,
      explicitDailyLimitOverride: true,
      week1DailyLimit: 300,
      afterWeek1DailyLimit: 490,
      warmupDays: 7,
      minDelayMs: 0,
      maxDelayMs: 0,
      batchPauseEvery: 50,
      batchPauseMs: 0,
      maxFailureStreak: 5,
      maxRetryAttempts: 3,
      dryRun: false,
      statePath,
      auditCsvPath,
    };

    const makeSheet = (emails: Array<{ rowNumber: number; email: string; name: string }>) => ({
      spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWx',
      tabName: 'Sheet1',
      headers: ['Name', 'Email'],
      rows: emails.map((e) => ({ ...e, fields: {} })),
      mode: 'public_csv' as const,
    });

    // 1. Live send saves copies to INBOX.Sent & closes appender cleanly
    let sentCounter = 0;
    const okRun = await runDailyAutomation(baseConfig, {
      createTransporter: async () => ({
        async sendMail(mail) {
          if (mail.to === 'founder@getshortlisted.in') return { messageId: '<audit@test>' };
          sentCounter++;
          return { messageId: `<msg-${sentCounter}@getshortlisted.in>` };
        },
      }),
      createSentAppender: () => ({
        async append(rawMime, date) {
          appendedMessages.push({ raw: rawMime.toString('utf8'), date });
          return 'INBOX.Sent';
        },
        async close() {
          appenderClosed++;
        },
      }),
      fetchSheet: async () =>
        makeSheet([
          { rowNumber: 2, email: 's1@example.com', name: 'Priya' },
          { rowNumber: 3, email: 's2@example.com', name: 'Rahul' },
        ]),
      sleep: async () => {},
      now: () => new Date('2026-12-24T10:30:00Z'),
      log: () => {},
    });

    assert.equal(okRun.summary.sent, 2);
    assert.equal(appendedMessages.length, 2);
    assert.equal(appenderClosed, 1);
    assert.match(appendedMessages[0].raw, /Message-ID:\s*<msg-1@getshortlisted\.in>/i);
    assert.match(appendedMessages[0].raw, /To:\s*s1@example\.com/i);
    assert.match(appendedMessages[0].raw, /Priya, are recruiters finding you on Naukri\?/);
    assert.equal(okRun.summary.sentFolderNote, 'Saved 2/2 to INBOX.Sent');
    assert.match(buildDailyAuditEmail(okRun.summary).text, /Saved 2\/2 to INBOX\.Sent/);

    // 2. Non-fatal IMAP append failure must NOT mark email failed or trigger re-send
    const warnLogs: string[] = [];
    let failedRunAppenderClosed = 0;
    const warnRun = await runDailyAutomation(baseConfig, {
      createTransporter: async () => ({
        async sendMail() {
          return { messageId: '<msg-3@getshortlisted.in>' };
        },
      }),
      createSentAppender: () => ({
        async append() {
          throw new Error('IMAP append temporarily unavailable');
        },
        async close() {
          failedRunAppenderClosed++;
        },
      }),
      fetchSheet: async () =>
        makeSheet([{ rowNumber: 4, email: 's3@example.com', name: 'Meera' }]),
      sleep: async () => {},
      log: (m) => warnLogs.push(m),
    });

    assert.equal(warnRun.summary.sent, 1);
    assert.equal(warnRun.summary.failed, 0);
    assert.equal(failedRunAppenderClosed, 1);
    assert.ok(loadState(statePath).sent['s3@example.com'], 's3 must stay locked as sent');
    assert.match(warnRun.summary.sentFolderNote || '', /Saved 0\/1 to INBOX\.Sent \(1 copy warnings\)/);
    assert.ok(warnLogs.some((l) => /could not save copy to Sent folder/i.test(l)));

    // 3. saveToSent=false and dryRun=true must never open Sent appender
    let unexpectedOpen = 0;
    const disabledRun = await runDailyAutomation(
      { ...baseConfig, saveToSent: false },
      {
        createTransporter: async () => ({
          async sendMail() {
            return { messageId: '<msg-4@getshortlisted.in>' };
          },
        }),
        createSentAppender: () => {
          unexpectedOpen++;
          throw new Error('should not be called');
        },
        fetchSheet: async () =>
          makeSheet([{ rowNumber: 5, email: 's4@example.com', name: 'Karan' }]),
        sleep: async () => {},
        log: () => {},
      }
    );
    assert.equal(unexpectedOpen, 0);
    assert.equal(disabledRun.summary.sent, 1);
    assert.equal(disabledRun.summary.sentFolderNote, 'Disabled (SAVE_TO_SENT=false)');

    const dryRun = await runDailyAutomation(
      { ...baseConfig, dryRun: true },
      {
        createSentAppender: () => {
          unexpectedOpen++;
          throw new Error('should not be called');
        },
        fetchSheet: async () =>
          makeSheet([{ rowNumber: 6, email: 's5@example.com', name: 'Zoya' }]),
        sleep: async () => {},
        log: () => {},
      }
    );
    assert.equal(unexpectedOpen, 0);
    assert.equal(dryRun.summary.sentFolderNote, 'Skipped (dry run)');
  });
});

test('Backup cron guard: skips duplicate scheduled run on same IST day, runs again next day, ignores manual override', async () => {
  await withTempDir(async (dir) => {
    const statePath = path.join(dir, 'state.json');
    const auditCsvPath = path.join(dir, 'audit-log.csv');
    let sheetFetchCount = 0;
    let smtpSendCount = 0;

    const baseConfig: DailyRunnerConfig = {
      smtpHost: '127.0.0.1',
      smtpPort: 465,
      smtpUser: 'hello@getshortlisted.in',
      smtpPass: 'pass',
      fromName: 'Team GetShortlisted',
      auditToEmail: 'founder@getshortlisted.in',
      googleSheetUrl: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit',
      imapEnabled: false,
      imapHost: 'imap.hostinger.com',
      imapPort: 993,
      imapUser: 'hello@getshortlisted.in',
      imapPass: 'pass',
      imapDaysBack: 14,
      saveToSent: false,
      dailyLimit: 300,
      explicitDailyLimitOverride: false,
      week1DailyLimit: 300,
      afterWeek1DailyLimit: 490,
      warmupDays: 7,
      minDelayMs: 0,
      maxDelayMs: 0,
      batchPauseEvery: 50,
      batchPauseMs: 0,
      maxFailureStreak: 5,
      maxRetryAttempts: 3,
      dryRun: false,
      skipIfAlreadyRanTodayIst: true,
      statePath,
      auditCsvPath,
    };

    const depsFor = (iso: string) => ({
      createTransporter: async () => ({
        async sendMail() {
          smtpSendCount++;
          return { messageId: `<m-${smtpSendCount}@test>` };
        },
      }),
      fetchSheet: async () => {
        sheetFetchCount++;
        return {
          spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWx',
          tabName: 'Sheet1',
          headers: ['Name', 'Email'],
          rows: [
            { rowNumber: 2, email: 'd1@example.com', name: 'Asha', fields: {} },
            { rowNumber: 3, email: 'd2@example.com', name: 'Bala', fields: {} },
          ],
          mode: 'public_csv' as const,
        };
      },
      sleep: async () => {},
      now: () => new Date(iso),
      log: () => {},
    });

    // 1. Primary manual override does NOT lock lastScheduledRunDateIst
    await runDailyAutomation(
      { ...baseConfig, explicitDailyLimitOverride: true, dailyLimit: 1 },
      depsFor('2026-12-25T09:00:00Z')
    );
    assert.equal(loadState(statePath).lastScheduledRunDateIst, undefined);

    // 2. Primary scheduled run on Dec 25 sends remaining lead & records lastScheduledRunDateIst
    const primary = await runDailyAutomation(baseConfig, depsFor('2026-12-25T10:23:00Z'));
    assert.equal(primary.summary.sent, 1);
    assert.equal(loadState(statePath).lastScheduledRunDateIst, '2026-12-25');
    assert.equal(loadState(statePath).campaignStartDateIst, '2026-12-25');
    const fetchesAfterPrimary = sheetFetchCount;
    const sendsAfterPrimary = smtpSendCount;

    // 3. Backup scheduled run later the same IST day exits immediately with 0 I/O and 0 emails
    const backup = await runDailyAutomation(baseConfig, depsFor('2026-12-25T11:37:00Z'));
    assert.equal(backup.summary.sent, 0);
    assert.equal(sheetFetchCount, fetchesAfterPrimary);
    assert.equal(smtpSendCount, sendsAfterPrimary);
    assert.match(backup.summary.sheetUpdateNote, /already completed today/i);

    // 4. Next IST day scheduled run executes normally
    await runDailyAutomation(baseConfig, depsFor('2026-12-26T10:23:00Z'));
    assert.equal(loadState(statePath).lastScheduledRunDateIst, '2026-12-26');
    assert.equal(sheetFetchCount, fetchesAfterPrimary + 1);
  });
});

test('Multi-recipient AUDIT_TO_EMAIL: parses comma-separated emails, deduplicates, ignores invalid entries, and delivers to all', async () => {
  assert.deepEqual(
    parseEmailList(' founder@example.com, CTO@Example.com ; founder@example.com, bad-addr, ops@example.org '),
    ['founder@example.com', 'cto@example.com', 'ops@example.org']
  );
  assert.deepEqual(parseEmailList(''), []);

  await withTempDir(async (dir) => {
    const sentTo: string[] = [];
    await runDailyAutomation(
      {
        smtpHost: '127.0.0.1',
        smtpPort: 465,
        smtpUser: 'hello@getshortlisted.in',
        smtpPass: 'pass',
        fromName: 'Team GetShortlisted',
        auditToEmail: 'owner@example.com, lead2@example.com',
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit',
        imapEnabled: false,
        imapHost: 'imap.hostinger.com',
        imapPort: 993,
        imapUser: 'hello@getshortlisted.in',
        imapPass: 'pass',
        imapDaysBack: 14,
        saveToSent: false,
        dailyLimit: 5,
        explicitDailyLimitOverride: true,
        week1DailyLimit: 300,
        afterWeek1DailyLimit: 490,
        warmupDays: 7,
        minDelayMs: 0,
        maxDelayMs: 0,
        batchPauseEvery: 50,
        batchPauseMs: 0,
        maxFailureStreak: 5,
        maxRetryAttempts: 3,
        dryRun: false,
        statePath: path.join(dir, 'state.json'),
        auditCsvPath: path.join(dir, 'audit-log.csv'),
      },
      {
        createTransporter: async () => ({
          async sendMail(mail) {
            sentTo.push(mail.to);
            return { messageId: `<id-${sentTo.length}@test>` };
          },
        }),
        fetchSheet: async () => ({
          spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWx',
          tabName: 'Sheet1',
          headers: ['Name', 'Email'],
          rows: [{ rowNumber: 2, email: 'prospect@example.com', name: 'Priya', fields: {} }],
          mode: 'public_csv',
        }),
        sleep: async () => {},
        log: () => {},
      }
    );

    assert.deepEqual(sentTo, ['prospect@example.com', 'owner@example.com, lead2@example.com']);
  });
});

test('IMAP crash protection: handles socket timeout error events safely, closes Sent socket before cooldown, and recovers Sent recipients', async () => {
  // 1. EventEmitter emitting 'error' (ETIMEOUT) must NOT crash when handler is attached
  const mockImap = new EventEmitter();
  let disconnects = 0;
  attachImapErrorHandlers(mockImap, () => disconnects++);
  mockImap.emit('error', Object.assign(new Error('Socket timeout'), { code: 'ETIMEOUT' }));
  mockImap.emit('close');
  assert.equal(disconnects, 2);

  // 2. isOutreachSubject matches outreach emails only (never Daily Email Audit)
  assert.equal(isOutreachSubject('Priya, are recruiters finding you on Naukri?'), true);
  assert.equal(isOutreachSubject('Are recruiters finding you on Naukri?'), true);
  assert.equal(isOutreachSubject('Daily Email Audit (2026-12-25): 300/300 Sent — DONE'), false);
  assert.equal(isOutreachSubject('Hi there'), false);

  // 3. Cooldown pause closes Sent appender BEFORE sleeping, and recoveredSent prevents duplicates
  await withTempDir(async (dir) => {
    const timeline: string[] = [];
    const sentEmails: string[] = [];
    const statePath = path.join(dir, 'state.json');

    const res = await runDailyAutomation(
      {
        smtpHost: '127.0.0.1',
        smtpPort: 465,
        smtpUser: 'hello@getshortlisted.in',
        smtpPass: 'pass',
        fromName: 'Team GetShortlisted',
        auditToEmail: 'owner@example.com',
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit',
        imapEnabled: true,
        imapHost: 'imap.hostinger.com',
        imapPort: 993,
        imapUser: 'hello@getshortlisted.in',
        imapPass: 'pass',
        imapDaysBack: 14,
        saveToSent: true,
        dailyLimit: 10,
        explicitDailyLimitOverride: true,
        week1DailyLimit: 300,
        afterWeek1DailyLimit: 490,
        warmupDays: 7,
        minDelayMs: 0,
        maxDelayMs: 0,
        batchPauseEvery: 2,
        batchPauseMs: 5,
        maxFailureStreak: 5,
        maxRetryAttempts: 3,
        dryRun: false,
        statePath,
        auditCsvPath: path.join(dir, 'audit-log.csv'),
      },
      {
        createTransporter: async () => ({
          async sendMail(mail) {
            if (mail.to !== 'owner@example.com') sentEmails.push(mail.to);
            return { messageId: `<id-${sentEmails.length}@test>` };
          },
        }),
        createSentAppender: () => ({
          async append() {
            timeline.push('append');
            return 'INBOX.Sent';
          },
          async close() {
            timeline.push('close');
          },
        }),
        scanMailbox: async () => ({
          scannedMessages: 7,
          bounces: [],
          optOuts: [],
          recoveredSent: [
            {
              email: 'already-sent-before-crash@example.com',
              sentAt: '2026-12-25T12:25:00Z',
              messageId: '<prev@getshortlisted.in>',
            },
          ],
        }),
        fetchSheet: async () => ({
          spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWx',
          tabName: 'Sheet1',
          headers: ['Name', 'Email'],
          rows: [
            { rowNumber: 2, email: 'already-sent-before-crash@example.com', name: 'Prev', fields: {} },
            { rowNumber: 3, email: 'n1@example.com', name: 'One', fields: {} },
            { rowNumber: 4, email: 'n2@example.com', name: 'Two', fields: {} },
            { rowNumber: 5, email: 'n3@example.com', name: 'Three', fields: {} },
          ],
          mode: 'public_csv',
        }),
        sleep: async (ms) => {
          if (ms === 5) timeline.push('cooldown-sleep');
        },
        log: () => {},
      }
    );

    assert.deepEqual(sentEmails, ['n1@example.com', 'n2@example.com', 'n3@example.com']);
    assert.equal(res.summary.sent, 3);
    assert.ok(loadState(statePath).sent['already-sent-before-crash@example.com']);
    // Must close Sent socket BEFORE cooldown sleep, then append again after cooldown, then close in finally
    assert.deepEqual(timeline, ['append', 'append', 'close', 'cooldown-sleep', 'append', 'close']);
  });
});

