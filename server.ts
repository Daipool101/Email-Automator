import 'dotenv/config';
import express from 'express';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { createServer as createViteServer } from 'vite';
import {
  ALLOWED_IMAP_PORTS,
  ALLOWED_SMTP_PORTS,
  extractSpreadsheetIdFromUrl,
  isValidEmail,
  resolveAndValidateMailHost,
  sanitizeHeaderValue,
  stripHtmlTags,
  validatePort,
} from './server/mailSecurity.ts';

// Prefer IPv4 first on cloud containers to avoid ENETUNREACH on SMTP/IMAP sockets
dns.setDefaultResultOrder('ipv4first');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '2mb' }));

interface ResolvedSmtpCredentials {
  host: string;
  resolvedIp: string;
  family: 4 | 6;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}

interface ResolvedImapCredentials {
  host: string;
  resolvedIp: string;
  family: 4 | 6;
  port: number;
  user: string;
  pass: string;
}

async function resolveSmtpCredentials(
  rawConfig: any,
  useServerEnv: boolean
): Promise<ResolvedSmtpCredentials> {
  const hostInput = useServerEnv ? process.env.SMTP_HOST : rawConfig?.host;
  const portInput = useServerEnv ? process.env.SMTP_PORT || 465 : rawConfig?.port ?? 465;
  const userInput = useServerEnv ? process.env.SMTP_USER : rawConfig?.user;
  const passInput = useServerEnv ? process.env.SMTP_PASS : rawConfig?.pass;

  if (!isValidEmail(userInput)) {
    throw new Error('Please enter a valid SMTP email address (e.g. hello@yourdomain.com).');
  }
  if (typeof passInput !== 'string' || passInput.length === 0) {
    throw new Error('SMTP password or app password is required.');
  }

  const port = validatePort(portInput, ALLOWED_SMTP_PORTS, 'SMTP');
  const validatedHost = await resolveAndValidateMailHost(hostInput);
  const secure = port === 465 ? true : Boolean(rawConfig?.secure === true && port === 465);

  return {
    host: validatedHost.hostname,
    resolvedIp: validatedHost.address,
    family: validatedHost.family,
    port,
    secure,
    user: userInput.trim(),
    pass: passInput,
  };
}

async function resolveImapCredentials(
  rawConfig: any,
  useServerEnv: boolean
): Promise<ResolvedImapCredentials> {
  const hostInput = useServerEnv ? process.env.IMAP_HOST || process.env.SMTP_HOST : rawConfig?.host;
  const portInput = useServerEnv ? process.env.IMAP_PORT || 993 : rawConfig?.port ?? 993;
  const userInput = useServerEnv ? process.env.IMAP_USER || process.env.SMTP_USER : rawConfig?.user;
  const passInput = useServerEnv ? process.env.IMAP_PASS || process.env.SMTP_PASS : rawConfig?.pass;

  if (!isValidEmail(userInput)) {
    throw new Error('Please enter a valid IMAP email address.');
  }
  if (typeof passInput !== 'string' || passInput.length === 0) {
    throw new Error('IMAP password or app password is required.');
  }

  const port = validatePort(portInput, ALLOWED_IMAP_PORTS, 'IMAP');
  const validatedHost = await resolveAndValidateMailHost(hostInput);

  return {
    host: validatedHost.hostname,
    resolvedIp: validatedHost.address,
    family: validatedHost.family,
    port,
    user: userInput.trim(),
    pass: passInput,
  };
}

function createPinnedTransporter(creds: ResolvedSmtpCredentials) {
  return nodemailer.createTransport({
    host: creds.resolvedIp,
    port: creds.port,
    secure: creds.secure,
    requireTLS: !creds.secure,
    auth: {
      user: creds.user,
      pass: creds.pass,
    },
    tls: {
      servername: creds.host,
      rejectUnauthorized: true,
    },
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 25000,
    greetingTimeout: 25000,
    socketTimeout: 40000,
  } as any);
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/mail-defaults', (_req, res) => {
  const hasServerSmtp = Boolean(
    process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS
  );
  const hasServerImap = Boolean(
    (process.env.IMAP_HOST || process.env.SMTP_HOST) &&
      (process.env.IMAP_USER || process.env.SMTP_USER) &&
      (process.env.IMAP_PASS || process.env.SMTP_PASS)
  );

  res.json({
    hasServerSmtp,
    smtpHost: hasServerSmtp ? process.env.SMTP_HOST : '',
    smtpPort: hasServerSmtp ? Number(process.env.SMTP_PORT || 465) : 465,
    smtpUser: hasServerSmtp ? process.env.SMTP_USER : '',
    hasServerImap,
    imapHost: hasServerImap ? process.env.IMAP_HOST || process.env.SMTP_HOST : '',
    imapPort: hasServerImap ? Number(process.env.IMAP_PORT || 993) : 993,
    imapUser: hasServerImap ? process.env.IMAP_USER || process.env.SMTP_USER : '',
  });
});

app.post('/api/smtp/verify', async (req, res) => {
  try {
    const { smtpConfig, useServerEnv } = req.body || {};
    const creds = await resolveSmtpCredentials(smtpConfig, Boolean(useServerEnv));
    const transporter = createPinnedTransporter(creds);
    await transporter.verify();
    transporter.close();
    res.json({
      success: true,
      account: creds.user,
      host: creds.host,
      port: creds.port,
    });
  } catch (err: any) {
    const msg = typeof err?.message === 'string' ? err.message : 'SMTP verification failed.';
    const status = /invalid|required|not allowed|must be one of|restricted|resolve/i.test(msg)
      ? 400
      : 401;
    res.status(status).json({ success: false, error: msg });
  }
});

app.post('/api/smtp/send', async (req, res) => {
  try {
    const { smtpConfig, useServerEnv, message } = req.body || {};
    if (!message || typeof message !== 'object') {
      return res.status(400).json({ error: 'Message payload is required.' });
    }

    const to = typeof message.to === 'string' ? message.to.trim() : '';
    if (!isValidEmail(to)) {
      return res.status(400).json({ error: 'Valid recipient email address is required.' });
    }

    const subject = sanitizeHeaderValue(message.subject, 300);
    if (!subject) {
      return res.status(400).json({ error: 'Email subject is required.' });
    }

    const htmlBody = typeof message.htmlBody === 'string' ? message.htmlBody : '';
    if (!htmlBody.trim()) {
      return res.status(400).json({ error: 'Email body is required.' });
    }

    const fromName = sanitizeHeaderValue(message.fromName, 120);
    const replyToRaw = typeof message.replyTo === 'string' ? message.replyTo.trim() : '';
    const replyTo = replyToRaw ? (isValidEmail(replyToRaw) ? replyToRaw : null) : undefined;
    if (replyTo === null) {
      return res.status(400).json({ error: 'Reply-To must be a valid email address.' });
    }

    const creds = await resolveSmtpCredentials(smtpConfig, Boolean(useServerEnv));
    const transporter = createPinnedTransporter(creds);

    const safeFromName = fromName.replace(/"/g, "'");
    const fromHeader = safeFromName ? `"${safeFromName}" <${creds.user}>` : creds.user;

    const info = await transporter.sendMail({
      from: fromHeader,
      to,
      replyTo,
      subject,
      text: stripHtmlTags(htmlBody),
      html: htmlBody,
    });
    transporter.close();

    res.json({
      success: true,
      messageId: info.messageId || '',
    });
  } catch (err: any) {
    const msg = typeof err?.message === 'string' ? err.message : 'SMTP delivery failed.';
    const status = /invalid|required|not allowed|must be one of|restricted|resolve/i.test(msg)
      ? 400
      : 502;
    res.status(status).json({ error: msg });
  }
});

app.post('/api/imap/scan-bounces', async (req, res) => {
  let client: ImapFlow | null = null;
  try {
    const { imapConfig, useServerEnv, daysBack = 30, maxMessages = 250 } = req.body || {};
    const creds = await resolveImapCredentials(imapConfig, Boolean(useServerEnv));

    const safeDays = Math.min(365, Math.max(1, Number(daysBack) || 30));
    const safeMax = Math.min(500, Math.max(10, Number(maxMessages) || 250));
    const sinceDate = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);

    client = new ImapFlow({
      host: creds.resolvedIp,
      port: creds.port,
      secure: true,
      auth: {
        user: creds.user,
        pass: creds.pass,
      },
      tls: {
        servername: creds.host,
        rejectUnauthorized: true,
      },
      logger: false,
      socketTimeout: 35000,
    });

    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    const messages: Array<{
      id: string;
      from: string;
      subject: string;
      date: string;
      text: string;
    }> = [];

    try {
      const uids = await client.search({ since: sinceDate });
      if (uids && uids.length > 0) {
        const recentUids = uids.slice(-safeMax).reverse();
        for await (const msg of client.fetch(recentUids, {
          uid: true,
          envelope: true,
          source: true,
        })) {
          const fromAddr = msg.envelope?.from?.[0]?.address || '';
          const subject = msg.envelope?.subject || '';
          const looksLikeBounce =
            /mailer-daemon|postmaster|delivery|undeliver|bounce|failure|returned mail/i.test(
              `${fromAddr} ${subject}`
            );
          if (!looksLikeBounce) continue;

          let parsedText = '';
          if (msg.source) {
            try {
              const parsed = await simpleParser(msg.source);
              parsedText = `${parsed.text || ''}\n${
                typeof parsed.html === 'string' ? stripHtmlTags(parsed.html) : ''
              }`.slice(0, 12000);
            } catch {
              parsedText = msg.source.toString('utf8').slice(0, 12000);
            }
          }

          messages.push({
            id: String(msg.uid),
            from: fromAddr,
            subject,
            date:
              msg.envelope?.date instanceof Date
                ? msg.envelope.date.toISOString()
                : msg.envelope?.date
                ? String(msg.envelope.date)
                : new Date().toISOString(),
            text: parsedText,
          });
        }
      }
    } finally {
      lock.release();
    }

    await client.logout();
    client = null;
    res.json({ success: true, scannedAccount: creds.user, messages });
  } catch (err: any) {
    if (client) {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    }
    const msg = typeof err?.message === 'string' ? err.message : 'IMAP scan failed.';
    const status = /invalid|required|not allowed|must be one of|restricted|resolve/i.test(msg)
      ? 400
      : 401;
    res.status(status).json({ error: msg });
  }
});

app.post('/api/fetch-sheet', async (req, res) => {
  const spreadsheetId = extractSpreadsheetIdFromUrl(req.body?.url);
  if (!spreadsheetId) {
    return res.status(400).json({
      error: 'Please enter a valid public https://docs.google.com/spreadsheets/d/... URL.',
    });
  }

  try {
    const csvUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv`;
    const response = await fetch(csvUrl, {
      redirect: 'follow',
      headers: { Accept: 'text/csv' },
    });
    if (!response.ok) {
      throw new Error(
        'Could not fetch Google Sheet. Make sure sharing is set to "Anyone with the link can view".'
      );
    }
    const csvText = await response.text();
    res.json({ spreadsheetId, csvText });
  } catch (err: any) {
    res.status(502).json({
      error: typeof err?.message === 'string' ? err.message : 'Failed to fetch Google Sheet.',
    });
  }
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();
