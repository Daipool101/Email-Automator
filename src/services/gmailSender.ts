export type AbTestMode = 'single' | 'ab';

export interface EmailVariant {
  subject: string;
  body: string;
}

export interface SendMessageInput {
  to: string;
  fromName?: string;
  fromEmail: string;
  replyTo?: string;
  subject: string;
  htmlBody: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function autoLinkSafeUrls(escapedText: string): string {
  const urlRegex = /https?:\/\/[^\s<>"']+/gi;
  return escapedText.replace(urlRegex, (match) => {
    let url = match;
    let trailing = '';
    while (/[.,;:!?)]$/.test(url)) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }
    const decodedForCheck = url.replace(/&amp;/g, '&');
    if (!isSafeHttpUrl(decodedForCheck)) {
      return match;
    }
    return `<a href="${url}" target="_blank" rel="noopener noreferrer" style="color: #2563eb; text-decoration: underline;">${url}</a>${trailing}`;
  });
}

export function textToSimpleHtml(plainText: string): string {
  const normalized = plainText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  const paragraphs = normalized.split(/\n{2,}/);
  const bodyHtml = paragraphs
    .map((para, idx) => {
      const escaped = escapeHtml(para).replace(/\n/g, '<br />');
      const linked = autoLinkSafeUrls(escaped);
      const margin = idx === paragraphs.length - 1 ? '0' : '0 0 14px 0';
      return `  <p style="margin: ${margin};">${linked}</p>`;
    })
    .join('\n\n');

  return `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0; color: #1e293b; line-height: 1.6; font-size: 15px;">\n${bodyHtml}\n</div>`;
}

export function stripHtmlToText(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function renderTemplateVariables(
  template: string,
  variables: Record<string, string | undefined>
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
      return resolved;
    }
    if (key === 'name') {
      return 'there';
    }
    return '';
  });
}

export function selectAbVariant(
  index: number,
  mode: AbTestMode,
  variantA: EmailVariant,
  variantB: EmailVariant
): { variant: 'A' | 'B'; template: EmailVariant } {
  if (mode !== 'ab') {
    return { variant: 'A', template: variantA };
  }
  return index % 2 === 0
    ? { variant: 'A', template: variantA }
    : { variant: 'B', template: variantB };
}

function toBase64Utf8(input: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(input, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function toBase64UrlUtf8(input: string): string {
  return toBase64Utf8(input).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function encodeMimeHeader(value: string): string {
  const clean = sanitizeHeader(value);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${toBase64Utf8(clean)}?=`;
}

export function buildMimeMessage(input: SendMessageInput): string {
  const boundary = `=_part_${Math.random().toString(36).slice(2)}_${Date.now()}`;
  const cleanFromName = sanitizeHeader(input.fromName || '');
  const cleanFromEmail = sanitizeHeader(input.fromEmail);
  const fromHeader = cleanFromName
    ? `${encodeMimeHeader(cleanFromName)} <${cleanFromEmail}>`
    : cleanFromEmail;

  const plainText = stripHtmlToText(input.htmlBody);
  const headers: string[] = [
    `From: ${fromHeader}`,
    `To: ${sanitizeHeader(input.to)}`,
    `Subject: ${encodeMimeHeader(input.subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];

  if (input.replyTo && input.replyTo.trim()) {
    headers.splice(2, 0, `Reply-To: ${sanitizeHeader(input.replyTo)}`);
  }

  return [
    ...headers,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    toBase64Utf8(plainText),
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    toBase64Utf8(input.htmlBody),
    '',
    `--${boundary}--`,
  ].join('\r\n');
}

export async function sendGmailMessage(
  accessToken: string,
  input: SendMessageInput
): Promise<{ id: string }> {
  const mime = buildMimeMessage(input);
  const raw = toBase64UrlUtf8(mime);

  const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw }),
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    const message = errBody?.error?.message || `Gmail API error (HTTP ${response.status})`;
    throw new Error(message);
  }

  return response.json();
}
