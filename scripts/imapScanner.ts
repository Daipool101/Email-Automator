import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import {
  ALLOWED_IMAP_PORTS,
  isValidEmail,
  resolveAndValidateMailHost,
  stripHtmlTags,
  validatePort,
} from '../server/mailSecurity.ts';
import { categorizeBounceReason, extractBouncedEmails } from '../src/services/bounceScanner.ts';

export interface DetectedBounce {
  email: string;
  category: string;
  reason: string;
  detectedAt: string;
}

export interface DetectedOptOut {
  email: string;
  subject: string;
  detectedAt: string;
}

export interface RecoveredSentRecipient {
  email: string;
  sentAt: string;
  messageId?: string;
}

export interface MailboxScanResult {
  bounces: DetectedBounce[];
  optOuts: DetectedOptOut[];
  recoveredSent?: RecoveredSentRecipient[];
  scannedMessages: number;
}

export function isOutreachSubject(subject: string): boolean {
  return /are recruiters finding you on naukri\?/i.test(subject || '');
}

/**
 * Attaches mandatory 'error' and 'close' listeners to any ImapFlow/EventEmitter socket
 * so an idle socket timeout (e.g. during cooldown pauses) can never crash the Node process.
 */
export function attachImapErrorHandlers(
  emitter: { on(event: string, listener: (...args: any[]) => void): unknown },
  onDisconnect?: (err?: unknown) => void
): void {
  emitter.on('error', (err) => {
    if (onDisconnect) onDisconnect(err);
  });
  emitter.on('close', () => {
    if (onDisconnect) onDisconnect();
  });
}

/**
 * Strips quoted original emails and our own outreach footer so the word "stop"
 * inside `Reply "stop" to opt out` never triggers a false opt-out on positive replies.
 */
export function stripQuotedReplyText(rawText: string): string {
  const normalized = rawText.replace(/\r\n/g, '\n');

  // Truncate at common reply dividers
  const dividerPatterns = [
    /^on\s+.+wrote:\s*$/im,
    /^-{2,}\s*original message\s*-{2,}/im,
    /^_{4,}/m,
    /^from:\s+.+\n(?:sent|date):/im,
    /p\.s\.\s*we're here to help,\s*not flood your inbox/i,
    /reply\s*["']?stop["']?\s*to\s*opt\s*out/i,
  ];

  let cut = normalized;
  for (const pat of dividerPatterns) {
    const match = pat.exec(cut);
    if (match && match.index !== undefined) {
      cut = cut.slice(0, match.index);
    }
  }

  // Drop quoted '>' lines
  const lines = cut
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .map((line) => line.trim())
    .filter(Boolean);

  return lines.join('\n').trim();
}

const OPT_OUT_PATTERNS = [
  /^stop[\s.!,]*$/i,
  /\bplease\s+stop\b/i,
  /\bstop\s+(emailing|sending|mailing|contacting|this|messages?)\b/i,
  /\bunsubscribe\b/i,
  /\bopt[\s-]*out\b/i,
  /\bremove\s+me\b/i,
  /\bdo\s+not\s+(email|mail|contact)\b/i,
  /\btake\s+me\s+off\b/i,
  /\bno\s+more\s+emails?\b/i,
];

export function isOptOutReply(subject: string, rawBody: string): boolean {
  const cleanBody = stripQuotedReplyText(rawBody);
  const cleanSubject = subject.replace(/^(re|fwd?):\s*/i, '').trim();

  if (/^(stop|unsubscribe|opt[\s-]*out)[\s.!,]*$/i.test(cleanSubject)) {
    return true;
  }

  // Only inspect short direct replies (avoid false positives in long forwarded threads)
  if (!cleanBody) return false;
  const checkSlice = cleanBody.slice(0, 600);
  return OPT_OUT_PATTERNS.some((pat) => pat.test(checkSlice));
}

export function isBounceMessage(fromAddress: string, subject: string): boolean {
  return /mailer-daemon|postmaster|delivery\s+status|undeliverable|returned\s+mail|mail\s+delivery\s+failed|bounce/i.test(
    `${fromAddress} ${subject}`
  );
}

export async function scanMailboxForSuppressions(config: {
  host: string;
  port: number;
  user: string;
  pass: string;
  daysBack?: number;
  maxMessages?: number;
  sentFolder?: string;
}): Promise<MailboxScanResult> {
  if (!isValidEmail(config.user)) {
    throw new Error('IMAP_USER must be a valid email address.');
  }
  if (!config.pass) {
    throw new Error('IMAP_PASS is required for IMAP scanning.');
  }
  const port = validatePort(config.port, ALLOWED_IMAP_PORTS, 'IMAP');
  const validatedHost = await resolveAndValidateMailHost(config.host);

  const daysBack = Math.min(90, Math.max(1, Number(config.daysBack) || 14));
  const maxMessages = Math.min(1000, Math.max(20, Number(config.maxMessages) || 400));
  const sinceDate = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

  const client = new ImapFlow({
    host: validatedHost.address,
    port,
    secure: true,
    auth: {
      user: config.user.trim(),
      pass: config.pass,
    },
    tls: {
      servername: validatedHost.hostname,
      rejectUnauthorized: true,
    },
    logger: false,
    socketTimeout: 60000,
  });
  attachImapErrorHandlers(client);

  const bounceMap = new Map<string, DetectedBounce>();
  const optOutMap = new Map<string, DetectedOptOut>();
  const recoveredSentMap = new Map<string, RecoveredSentRecipient>();
  let scannedMessages = 0;

  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = await client.search({ since: sinceDate });
      if (uids && uids.length > 0) {
        const recent = uids.slice(-maxMessages).reverse();
        for await (const msg of client.fetch(recent, {
          uid: true,
          envelope: true,
          source: true,
        })) {
          scannedMessages++;
          const fromAddr = (msg.envelope?.from?.[0]?.address || '').trim().toLowerCase();
          const subject = msg.envelope?.subject || '';
          const detectedAt =
            msg.envelope?.date instanceof Date
              ? msg.envelope.date.toISOString()
              : msg.envelope?.date
              ? String(msg.envelope.date)
              : new Date().toISOString();

          if (!msg.source) continue;
          let textBody = '';
          try {
            const parsed = await simpleParser(msg.source);
            textBody = `${parsed.text || ''}\n${
              typeof parsed.html === 'string' ? stripHtmlTags(parsed.html) : ''
            }`.slice(0, 12000);
          } catch {
            textBody = msg.source.toString('utf8').slice(0, 12000);
          }

          if (isBounceMessage(fromAddr, subject)) {
            const combined = `${subject}\n${textBody}`;
            const emails = extractBouncedEmails(combined, config.user);
            const category = categorizeBounceReason(combined);
            const reasonLine =
              textBody
                .split(/\r?\n/)
                .map((l) => l.trim())
                .find((l) => /550|552|554|450|451|452|not found|unknown|full|blocked|rejected/i.test(l)) ||
              subject ||
              category;

            for (const email of emails) {
              if (!bounceMap.has(email)) {
                bounceMap.set(email, {
                  email,
                  category,
                  reason: reasonLine.slice(0, 180),
                  detectedAt,
                });
              }
            }
            continue;
          }

          if (
            fromAddr &&
            fromAddr !== config.user.trim().toLowerCase() &&
            isOptOutReply(subject, textBody)
          ) {
            if (!optOutMap.has(fromAddr)) {
              optOutMap.set(fromAddr, {
                email: fromAddr,
                subject: subject.slice(0, 160),
                detectedAt,
              });
            }
          }
        }
      }
    } finally {
      lock.release();
    }

    // Best-effort crash recovery: read recent outreach headers from Sent folder
    // so any emails delivered before a hard runner crash are never re-sent.
    try {
      const mailboxes = await client.list();
      const sentPath = resolveSentFolderName(
        mailboxes.map((m) => ({ path: m.path, specialUse: m.specialUse })),
        config.sentFolder
      );
      const sentLock = await client.getMailboxLock(sentPath);
      try {
        const sentSince = new Date(Date.now() - Math.min(daysBack, 3) * 24 * 60 * 60 * 1000);
        const sentUids = await client.search({ since: sentSince });
        if (sentUids && sentUids.length > 0) {
          const recentSent = sentUids.slice(-2000);
          const selfAddr = config.user.trim().toLowerCase();
          for await (const msg of client.fetch(recentSent, {
            uid: true,
            envelope: true,
          })) {
            const subj = msg.envelope?.subject || '';
            if (!isOutreachSubject(subj)) continue;
            const sentAt =
              msg.envelope?.date instanceof Date
                ? msg.envelope.date.toISOString()
                : msg.envelope?.date
                ? String(msg.envelope.date)
                : new Date().toISOString();
            const messageId = msg.envelope?.messageId || undefined;
            for (const recipient of msg.envelope?.to || []) {
              const addr = (recipient.address || '').trim().toLowerCase();
              if (addr && isValidEmail(addr) && addr !== selfAddr && !recoveredSentMap.has(addr)) {
                recoveredSentMap.set(addr, { email: addr, sentAt, messageId });
              }
            }
          }
        }
      } finally {
        sentLock.release();
      }
    } catch {
      // Non-fatal: Sent recovery must never abort bounce/opt-out scanning
    }

    if (client.usable) {
      await client.logout();
    }
  } catch (err) {
    try {
      client.close();
    } catch {
      // ignore close error
    }
    throw err;
  }

  return {
    bounces: Array.from(bounceMap.values()),
    optOuts: Array.from(optOutMap.values()),
    recoveredSent: Array.from(recoveredSentMap.values()),
    scannedMessages,
  };
}

export interface SentFolderAppenderLike {
  append(rawMime: Buffer, date?: Date): Promise<string>;
  close(): Promise<void>;
}

/**
 * Picks the mailbox path used for Sent emails. Hostinger uses "INBOX.Sent"
 * (and marks it with specialUse "\\Sent").
 */
export function resolveSentFolderName(
  mailboxes: Array<{ path: string; specialUse?: string }>,
  preferredFolder?: string
): string {
  const pref = preferredFolder?.trim();
  if (pref) {
    const exact = mailboxes.find((m) => m.path.toLowerCase() === pref.toLowerCase());
    if (exact) return exact.path;
  }

  const bySpecialUse = mailboxes.find((m) => m.specialUse === '\\Sent');
  if (bySpecialUse) return bySpecialUse.path;

  const candidates = ['INBOX.Sent', 'Sent', 'Sent Messages', 'Sent Items'];
  for (const name of candidates) {
    const found = mailboxes.find((m) => m.path.toLowerCase() === name.toLowerCase());
    if (found) return found.path;
  }

  return pref || 'INBOX.Sent';
}

export class ImapSentAppender implements SentFolderAppenderLike {
  private client: ImapFlow | null = null;
  private sentFolder: string | null = null;
  private readonly host: string;
  private readonly port: number;
  private readonly user: string;
  private readonly pass: string;
  private readonly preferredFolder?: string;

  constructor(config: {
    host: string;
    port: number;
    user: string;
    pass: string;
    preferredFolder?: string;
  }) {
    this.host = config.host;
    this.port = config.port;
    this.user = config.user.trim();
    this.pass = config.pass;
    this.preferredFolder = config.preferredFolder?.trim() || undefined;
  }

  private async ensureConnected(): Promise<{ client: ImapFlow; folder: string }> {
    if (this.client && this.client.usable && this.sentFolder) {
      return { client: this.client, folder: this.sentFolder };
    }

    await this.close();

    if (!isValidEmail(this.user)) {
      throw new Error('IMAP_USER must be a valid email address.');
    }
    if (!this.pass) {
      throw new Error('IMAP_PASS is required to save copies to Sent.');
    }
    const port = validatePort(this.port, ALLOWED_IMAP_PORTS, 'IMAP');
    const validatedHost = await resolveAndValidateMailHost(this.host);

    const client = new ImapFlow({
      host: validatedHost.address,
      port,
      secure: true,
      auth: { user: this.user, pass: this.pass },
      tls: { servername: validatedHost.hostname, rejectUnauthorized: true },
      logger: false,
      socketTimeout: 60000,
    });
    attachImapErrorHandlers(client, () => {
      if (this.client === client) {
        this.client = null;
        this.sentFolder = null;
      }
    });

    await client.connect();
    const list = await client.list();
    const folder = resolveSentFolderName(
      list.map((m) => ({ path: m.path, specialUse: m.specialUse })),
      this.preferredFolder
    );

    this.client = client;
    this.sentFolder = folder;
    return { client, folder };
  }

  async append(rawMime: Buffer, date?: Date): Promise<string> {
    try {
      const { client, folder } = await this.ensureConnected();
      await client.append(folder, rawMime, ['\\Seen'], date);
      return folder;
    } catch {
      // One clean reconnect retry in case Hostinger closed the idle IMAP socket
      await this.close();
      const { client, folder } = await this.ensureConnected();
      await client.append(folder, rawMime, ['\\Seen'], date);
      return folder;
    }
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    this.sentFolder = null;
    if (!c) return;
    try {
      if (c.usable) {
        await c.logout();
      } else {
        c.close();
      }
    } catch {
      try {
        c.close();
      } catch {
        // ignore close error
      }
    }
  }
}

