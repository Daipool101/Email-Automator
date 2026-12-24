export const HOSTINGER_PRESET = {
  smtpHost: 'smtp.hostinger.com',
  smtpPort: 465,
  smtpSecure: true,
  imapHost: 'imap.hostinger.com',
  imapPort: 993,
};

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}

export interface ImapConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
}

export interface MailDefaultsInfo {
  hasServerSmtp: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  hasServerImap: boolean;
  imapHost: string;
  imapPort: number;
  imapUser: string;
}

export interface SmtpMessagePayload {
  to: string;
  fromName?: string;
  replyTo?: string;
  subject: string;
  htmlBody: string;
}

export interface RawBounceEmailMessage {
  id: string;
  from: string;
  subject: string;
  date: string;
  text: string;
}

export async function fetchMailDefaults(): Promise<MailDefaultsInfo> {
  const res = await fetch('/api/mail-defaults');
  if (!res.ok) {
    throw new Error('Could not read mail server defaults.');
  }
  return res.json();
}

export async function verifySmtpConnection(
  smtpConfig: SmtpConfig,
  useServerEnv = false
): Promise<{ success: boolean; account: string; host: string; port: number }> {
  const res = await fetch('/api/smtp/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ smtpConfig, useServerEnv }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.error || `SMTP connection failed (HTTP ${res.status}).`);
  }
  return data;
}

export async function sendSmtpMessage(
  smtpConfig: SmtpConfig,
  message: SmtpMessagePayload,
  useServerEnv = false
): Promise<{ success: boolean; messageId: string }> {
  const res = await fetch('/api/smtp/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ smtpConfig, useServerEnv, message }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.error || `SMTP send failed (HTTP ${res.status}).`);
  }
  return data;
}

export async function scanImapBounces(
  imapConfig: ImapConfig,
  options?: { daysBack?: number; maxMessages?: number; useServerEnv?: boolean }
): Promise<{ success: boolean; scannedAccount: string; messages: RawBounceEmailMessage[] }> {
  const res = await fetch('/api/imap/scan-bounces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      imapConfig,
      useServerEnv: Boolean(options?.useServerEnv),
      daysBack: options?.daysBack ?? 30,
      maxMessages: options?.maxMessages ?? 250,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.error || `IMAP bounce scan failed (HTTP ${res.status}).`);
  }
  return data;
}
