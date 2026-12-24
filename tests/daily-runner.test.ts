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
import { isBounceMessage, isOptOutReply, stripQuotedReplyText } from '../scripts/imapScanner.ts';
import {
  type DailyRunnerConfig,
  formatIstDate,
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
