import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import nodemailer from 'nodemailer';
import {
  buildMimeMessage,
  renderTemplateVariables,
  selectAbVariant,
  stripHtmlToText,
  textToSimpleHtml,
} from '../src/services/gmailSender.ts';
import { extractSpreadsheetId, parseCsvRecipients } from '../src/services/sheetsReader.ts';
import {
  categorizeBounceReason,
  cleanMasterCsvWithBounces,
  exportBouncePoolCsv,
  extractBouncedEmails,
} from '../src/services/bounceScanner.ts';
import {
  ALLOWED_IMAP_PORTS,
  ALLOWED_SMTP_PORTS,
  extractSpreadsheetIdFromUrl,
  isBlockedIp,
  isValidEmail,
  sanitizeHeaderValue,
  validateHostnameSyntax,
  validatePort,
} from '../server/mailSecurity.ts';

test('Unit: gmailSender encodes RFC 2822 MIME multipart/alternative without hardcoded images', () => {
  const mime = buildMimeMessage({
    to: 'user@example.com',
    fromName: 'Team GetShortlisted',
    fromEmail: 'hello@getshortlisted.in',
    replyTo: 'reply@getshortlisted.in',
    subject: 'Hello there',
    htmlBody: '<p>Hi there, visit <a href="https://getshortlisted.in/e1">GetShortlisted</a>.</p>',
  });

  assert.match(mime, /From: Team GetShortlisted <hello@getshortlisted\.in>/);
  assert.match(mime, /Reply-To: reply@getshortlisted\.in/);
  assert.match(mime, /Content-Type: multipart\/alternative;/);
  assert.match(mime, /Content-Type: text\/plain; charset="UTF-8"/);
  assert.match(mime, /Content-Type: text\/html; charset="UTF-8"/);
  assert.doesNotMatch(mime, /cid:/i);
});

test('Unit: gmailSender omits empty display name cleanly when blank', () => {
  const mime = buildMimeMessage({
    to: 'user@example.com',
    fromName: '   ',
    fromEmail: 'hello@getshortlisted.in',
    subject: 'Clean From',
    htmlBody: '<p>Body</p>',
  });
  assert.match(mime, /From: hello@getshortlisted\.in\r\n/);
});

test('Unit: renderTemplateVariables resolves dynamic columns case-insensitively with Name fallback', () => {
  const rendered = renderTemplateVariables('Hi {{name}}, welcome to {{Company}}!', {
    Name: 'Priya',
    company: 'Acme Inc',
  });
  assert.equal(rendered, 'Hi Priya, welcome to Acme Inc!');

  const fallback = renderTemplateVariables('Hi {{Name}}, {{Missing}}', {
    Name: '',
  });
  assert.equal(fallback, 'Hi there, ');
});

test('Unit: textToSimpleHtml and stripHtmlToText round-trip cleanly with safe auto-links', () => {
  const input = 'Visit https://getshortlisted.in/e1.\n\nIgnore javascript:alert(1)';
  const html = textToSimpleHtml(input);
  assert.match(html, /href="https:\/\/getshortlisted\.in\/e1"/);
  assert.match(html, /<\/a>\./);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.match(html, /margin: 0;/);

  const plain = stripHtmlToText(html);
  assert.match(plain, /https:\/\/getshortlisted\.in\/e1\./);
});

test('Unit: sheetsReader extracts spreadsheet ID, cleans emails, and maps all columns', () => {
  const id = extractSpreadsheetId(
    'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz123456/edit#gid=0'
  );
  assert.equal(id, '1AbCdEfGhIjKlMnOpQrStUvWxYz123456');

  const csv = [
    'Full Name,Email Address,Company',
    'Priya Sharma,"Priya <priya@example.com>",Acme',
    'Duplicate,priya@example.com,Other',
    'Rohan Verma,rohan@example.org,Beta',
    'Invalid,not-an-email,Gamma',
  ].join('\n');

  const parsed = parseCsvRecipients(csv);
  assert.equal(parsed.recipients.length, 2);
  assert.equal(parsed.recipients[0].email, 'priya@example.com');
  assert.equal(parsed.recipients[0].name, 'Priya Sharma');
  assert.equal(parsed.recipients[0].fields?.Company, 'Acme');
  assert.equal(parsed.recipients[1].email, 'rohan@example.org');
});

test('Unit: bounceScanner extracts failed emails dynamically without hardcoded org domains', () => {
  const body = `
    From: mailer-daemon@googlemail.com
    Delivery to hello@getshortlisted.in? No, failed delivering to gone@example.com.
    Also bounced: dead.box@company.org.
  `;
  const found = extractBouncedEmails(body, 'hello@getshortlisted.in');
  assert.deepEqual(found.sort(), ['dead.box@company.org', 'gone@example.com']);
});

test('Unit: bounceScanner categorizes bounces, exports CSV, and cleans master CSV', () => {
  assert.equal(categorizeBounceReason('550 5.1.1 User unknown'), 'Invalid Address');
  assert.equal(categorizeBounceReason('452 Mailbox full quota exceeded'), 'Mailbox Full');
  assert.equal(categorizeBounceReason('550 Rejected by DMARC check'), 'Security / Spam Filter');

  const bounceCsv = exportBouncePoolCsv([
    {
      email: 'gone@example.com',
      category: 'Invalid Address',
      reason: 'User unknown',
      date: '2026-12-23T00:00:00.000Z',
      subject: 'Delivery Failure',
    },
  ]);
  assert.match(bounceCsv, /gone@example\.com/);

  const master = 'Name,Email\nA,gone@example.com\nB,keep@example.com';
  const cleaned = cleanMasterCsvWithBounces(master, ['gone@example.com']);
  assert.equal(cleaned.totalRows, 2);
  assert.equal(cleaned.removedCount, 1);
  assert.equal(cleaned.keptCount, 1);
  assert.match(cleaned.cleanedCsv, /keep@example\.com/);
  assert.doesNotMatch(cleaned.cleanedCsv, /gone@example\.com/);
});

test('A/B Testing: 50/50 variant routing across 100 recipients', () => {
  const vA = { subject: 'A {{Name}}', body: '<p>A</p>' };
  const vB = { subject: 'B {{Name}}', body: '<p>B</p>' };
  let countA = 0;
  let countB = 0;
  for (let i = 0; i < 100; i++) {
    const pick = selectAbVariant(i, 'ab', vA, vB);
    if (pick.variant === 'A') countA++;
    else countB++;
  }
  assert.equal(countA, 50);
  assert.equal(countB, 50);
});

test('Unit: mailSecurity blocks private/internal IPs, bad hosts, bad ports, and CR/LF headers', () => {
  assert.equal(isBlockedIp('127.0.0.1'), true);
  assert.equal(isBlockedIp('10.0.0.5'), true);
  assert.equal(isBlockedIp('169.254.169.254'), true);
  assert.equal(isBlockedIp('192.168.1.1'), true);
  assert.equal(isBlockedIp('::1'), true);
  assert.equal(isBlockedIp('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedIp('8.8.8.8'), false);

  assert.throws(() => validateHostnameSyntax('localhost'));
  assert.throws(() => validateHostnameSyntax('127.0.0.1'));
  assert.equal(validateHostnameSyntax('smtp.hostinger.com'), 'smtp.hostinger.com');

  assert.equal(validatePort(465, ALLOWED_SMTP_PORTS, 'SMTP'), 465);
  assert.throws(() => validatePort(22, ALLOWED_SMTP_PORTS, 'SMTP'));
  assert.equal(validatePort(993, ALLOWED_IMAP_PORTS, 'IMAP'), 993);
  assert.throws(() => validatePort(143, ALLOWED_IMAP_PORTS, 'IMAP'));

  assert.equal(sanitizeHeaderValue('Hello\r\nBcc: evil@x.com'), 'Hello Bcc: evil@x.com');
  assert.equal(isValidEmail('hello@getshortlisted.in'), true);
  assert.equal(isValidEmail('bad\r\n@example.com'), false);

  assert.equal(
    extractSpreadsheetIdFromUrl('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit'),
    '1AbCdEfGhIjKlMnOpQrStUvWx'
  );
  assert.equal(extractSpreadsheetIdFromUrl('http://127.0.0.1/spreadsheets/d/1AbCdEfGhIjKlMnOpQr'), null);
  assert.equal(extractSpreadsheetIdFromUrl('https://evil.example.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQr'), null);
});

test('Integration: nodemailer SMTP wire-protocol delivery against local mock SMTP server', async () => {
  const receivedData: string[] = [];

  const server = net.createServer((socket) => {
    socket.write('220 mock.local ESMTP Ready\r\n');
    let inData = false;
    let buffer = '';
    let dataBuffer = '';

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\r\n')) {
        const idx = buffer.indexOf('\r\n');
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        if (inData) {
          if (line === '.') {
            inData = false;
            receivedData.push(dataBuffer);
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
        } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO') || upper.startsWith('RSET')) {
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

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as net.AddressInfo;

  try {
    const transporter = nodemailer.createTransport({
      host: '127.0.0.1',
      port: address.port,
      secure: false,
      ignoreTLS: true,
      disableFileAccess: true,
      disableUrlAccess: true,
    });

    await transporter.sendMail({
      from: '"Team GetShortlisted" <hello@getshortlisted.in>',
      to: 'recipient@example.com',
      subject: 'Test Wire Subject',
      text: 'Plain body',
      html: '<p>HTML body</p>',
    });
    transporter.close();

    assert.equal(receivedData.length, 1);
    assert.match(receivedData[0], /Test Wire Subject/);
    assert.match(receivedData[0], /hello@getshortlisted\.in/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
