import dns from 'node:dns/promises';
import net from 'node:net';

export const ALLOWED_SMTP_PORTS = new Set([465, 587]);
export const ALLOWED_IMAP_PORTS = new Set([993]);

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"']+@[^\s@<>()[\]\\,;:"']+\.[^\s@<>()[\]\\,;:"']{2,}$/;

export function sanitizeHeaderValue(value: unknown, maxLength = 250): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').trim().slice(0, maxLength);
}

export function isValidEmail(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 254) return false;
  if (/[\r\n]/.test(trimmed)) return false;
  return EMAIL_RE.test(trimmed);
}

export function validateHostnameSyntax(hostname: unknown): string {
  if (typeof hostname !== 'string') {
    throw new Error('Mail server hostname is required.');
  }
  const clean = hostname.trim().toLowerCase();
  if (!clean || clean.length > 253) {
    throw new Error('Invalid mail server hostname.');
  }
  if (clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.local') || clean.endsWith('.internal')) {
    throw new Error('Local or internal hostnames are not allowed.');
  }
  if (net.isIP(clean)) {
    if (isBlockedIp(clean)) {
      throw new Error('Private, loopback, or reserved IP addresses are not allowed.');
    }
    return clean;
  }
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(clean)) {
    throw new Error('Please enter a valid domain name (e.g. smtp.hostinger.com).');
  }
  return clean;
}

export function validatePort(port: unknown, allowedPorts: Set<number>, label: string): number {
  const num = Number(port);
  if (!Number.isInteger(num) || !allowedPorts.has(num)) {
    const allowed = Array.from(allowedPorts).join(', ');
    throw new Error(`${label} port must be one of: ${allowed}.`);
  }
  return num;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 127) return true; // Loopback
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  const family = net.isIP(ip);
  if (family === 4) {
    return isBlockedIpv4(ip);
  }
  if (family === 6) {
    if (ip === '::' || ip === '::1') return true;
    // IPv4-mapped IPv6 address (e.g. ::ffff:127.0.0.1)
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice('::ffff:'.length);
      if (net.isIP(mapped) === 4) {
        return isBlockedIpv4(mapped);
      }
      return true;
    }
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true; // Link-local
    }
    if (ip.startsWith('ff')) return true; // Multicast
    return false;
  }
  return true;
}

export interface ValidatedHostResult {
  hostname: string;
  address: string;
  family: 4 | 6;
}

export async function resolveAndValidateMailHost(rawHostname: unknown): Promise<ValidatedHostResult> {
  const hostname = validateHostnameSyntax(rawHostname);

  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      throw new Error('Private, loopback, or reserved IP addresses are not allowed.');
    }
    return {
      hostname,
      address: hostname,
      family: net.isIP(hostname) === 6 ? 6 : 4,
    };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: false });
  } catch {
    throw new Error(`Could not resolve mail server "${hostname}". Check the hostname and try again.`);
  }

  if (!records || records.length === 0) {
    throw new Error(`No DNS records found for "${hostname}".`);
  }

  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new Error('Mail server resolves to a restricted private or internal address.');
    }
  }

  const ipv4Record = records.find((r) => r.family === 4);
  const chosen = ipv4Record || records[0];
  return {
    hostname,
    address: chosen.address,
    family: chosen.family === 6 ? 6 : 4,
  };
}

export function extractSpreadsheetIdFromUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'docs.google.com') {
      return null;
    }
    const match = parsed.pathname.match(/^\/spreadsheets\/d\/([a-zA-Z0-9_-]{10,120})(?:\/|$)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export function stripHtmlTags(html: string): string {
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
