import crypto from 'node:crypto';
import Papa from 'papaparse';
import { extractSpreadsheetIdFromUrl } from '../server/mailSecurity.ts';
import type { SheetLeadRow } from './stateStore.ts';

export interface ServiceAccountCredentials {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface SheetReadResult {
  spreadsheetId: string;
  tabName: string;
  headers: string[];
  rows: SheetLeadRow[];
  mode: 'service_account' | 'public_csv';
}

export interface SheetRowUpdate {
  rowNumber: number; // 1-indexed spreadsheet row (header = row 1)
  status: string;
  sentDate?: string;
  error?: string;
}

const EMAIL_RE = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/;

export function columnIndexToLetter(index: number): string {
  let col = index + 1;
  let result = '';
  while (col > 0) {
    const rem = (col - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    col = Math.floor((col - 1) / 26);
  }
  return result;
}

export function cleanEmailAddress(raw: string): string {
  if (!raw) return '';
  const match = raw.match(EMAIL_RE);
  return match ? match[1].trim().toLowerCase() : '';
}

export function parseServiceAccountCredentials(rawJson: string): ServiceAccountCredentials {
  const parsed = JSON.parse(rawJson);
  if (!parsed?.client_email || !parsed?.private_key) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON must contain client_email and private_key.');
  }
  return {
    client_email: String(parsed.client_email).trim(),
    private_key: String(parsed.private_key).replace(/\\n/g, '\n'),
    token_uri: parsed.token_uri || 'https://oauth2.googleapis.com/token',
  };
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function getGoogleAccessToken(creds: ServiceAccountCredentials): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = creds.token_uri || 'https://oauth2.googleapis.com/token';

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: creds.client_email,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    })
  );

  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(creds.private_key));
  const assertion = `${signingInput}.${signature}`;

  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Google OAuth token exchange failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
  }

  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error('Google OAuth token response did not include access_token.');
  }
  return data.access_token;
}

export function findColumnIndex(headers: string[], patterns: RegExp[]): number {
  for (const pat of patterns) {
    const idx = headers.findIndex((h) => pat.test(h.trim()));
    if (idx !== -1) return idx;
  }
  return -1;
}

export function parseMatrixToLeads(values: string[][]): {
  headers: string[];
  rows: SheetLeadRow[];
} {
  if (!values || values.length === 0) {
    return { headers: ['Name', 'Email'], rows: [] };
  }

  const headers = values[0].map((h) => String(h ?? '').trim());
  const emailIdx = findColumnIndex(headers, [/^email$/i, /^e-?mail\s*address$/i, /e-?mail/i]);
  const nameIdx = findColumnIndex(headers, [
    /^name$/i,
    /^first\s*name$/i,
    /^full\s*name$/i,
    /contact\s*name|recipient/i,
    /name/i,
  ]);
  const statusIdx = findColumnIndex(headers, [/^status$/i, /^outreach\s*status$/i, /^send\s*status$/i]);

  if (emailIdx === -1) {
    throw new Error('Could not find an Email column in the Google Sheet header row.');
  }

  const rows: SheetLeadRow[] = [];
  for (let r = 1; r < values.length; r++) {
    const cells = values[r] || [];
    const email = cleanEmailAddress(String(cells[emailIdx] ?? ''));
    if (!email) continue;

    const fields: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      if (headers[c]) {
        fields[headers[c]] = String(cells[c] ?? '').trim();
      }
    }

    rows.push({
      rowNumber: r + 1, // Row 1 = header
      email,
      name: nameIdx !== -1 ? String(cells[nameIdx] ?? '').trim() || undefined : undefined,
      status: statusIdx !== -1 ? String(cells[statusIdx] ?? '').trim() || undefined : undefined,
      fields,
    });
  }

  return { headers, rows };
}

export function parseCsvToLeads(csvText: string): {
  headers: string[];
  rows: SheetLeadRow[];
} {
  const parsed = Papa.parse<string[]>(csvText, {
    header: false,
    skipEmptyLines: true,
  });
  return parseMatrixToLeads(parsed.data || []);
}

export function buildSheetUpdateRanges(
  tabName: string,
  headers: string[],
  updates: SheetRowUpdate[]
): {
  updatedHeaders: string[];
  headerChanged: boolean;
  data: Array<{ range: string; values: string[][] }>;
} {
  const nextHeaders = [...headers];
  let headerChanged = false;

  const ensureHeader = (label: string, patterns: RegExp[]): number => {
    const existing = findColumnIndex(nextHeaders, patterns);
    if (existing !== -1) return existing;
    nextHeaders.push(label);
    headerChanged = true;
    return nextHeaders.length - 1;
  };

  const statusCol = ensureHeader('Status', [/^status$/i, /^outreach\s*status$/i, /^send\s*status$/i]);
  const sentDateCol = ensureHeader('Sent Date', [/^sent\s*date$/i, /^sent\s*at$/i, /^date\s*sent$/i]);
  const errorCol = ensureHeader('Error', [/^error$/i, /^error\s*message$/i, /^notes$/i]);

  const escapedTab = `'${tabName.replace(/'/g, "''")}'`;
  const data: Array<{ range: string; values: string[][] }> = [];

  if (headerChanged) {
    const lastLetter = columnIndexToLetter(nextHeaders.length - 1);
    data.push({
      range: `${escapedTab}!A1:${lastLetter}1`,
      values: [nextHeaders],
    });
  }

  const statusLetter = columnIndexToLetter(statusCol);
  const sentDateLetter = columnIndexToLetter(sentDateCol);
  const errorLetter = columnIndexToLetter(errorCol);

  for (const upd of updates) {
    data.push({
      range: `${escapedTab}!${statusLetter}${upd.rowNumber}`,
      values: [[upd.status]],
    });
    if (upd.sentDate !== undefined) {
      data.push({
        range: `${escapedTab}!${sentDateLetter}${upd.rowNumber}`,
        values: [[upd.sentDate]],
      });
    }
    if (upd.error !== undefined) {
      data.push({
        range: `${escapedTab}!${errorLetter}${upd.rowNumber}`,
        values: [[upd.error]],
      });
    }
  }

  return { updatedHeaders: nextHeaders, headerChanged, data };
}

export async function fetchSheetLeads(options: {
  sheetUrl: string;
  tabName?: string;
  serviceAccountJson?: string;
}): Promise<SheetReadResult> {
  const spreadsheetId = extractSpreadsheetIdFromUrl(options.sheetUrl);
  if (!spreadsheetId) {
    throw new Error(
      'Invalid GOOGLE_SHEET_URL. Use a full https://docs.google.com/spreadsheets/d/... link.'
    );
  }

  if (options.serviceAccountJson && options.serviceAccountJson.trim()) {
    const creds = parseServiceAccountCredentials(options.serviceAccountJson);
    const token = await getGoogleAccessToken(creds);

    let tabName = options.tabName?.trim() || '';
    if (!tabName) {
      const metaRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties.title`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!metaRes.ok) {
        throw new Error(
          `Sheets API metadata failed (HTTP ${metaRes.status}). Make sure the sheet is shared as Editor with ${creds.client_email}.`
        );
      }
      const meta = (await metaRes.json()) as {
        sheets?: Array<{ properties?: { title?: string } }>;
      };
      tabName = meta.sheets?.[0]?.properties?.title || 'Sheet1';
    }

    const escapedRange = encodeURIComponent(`'${tabName.replace(/'/g, "''")}'`);
    const valuesRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${escapedRange}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!valuesRes.ok) {
      throw new Error(`Sheets API read failed (HTTP ${valuesRes.status}).`);
    }
    const valuesJson = (await valuesRes.json()) as { values?: string[][] };
    const { headers, rows } = parseMatrixToLeads(valuesJson.values || []);
    return { spreadsheetId, tabName, headers, rows, mode: 'service_account' };
  }

  // Fallback: public read-only CSV export
  const csvUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv`;
  const response = await fetch(csvUrl, {
    redirect: 'follow',
    headers: { Accept: 'text/csv' },
  });
  if (!response.ok) {
    throw new Error(
      `Failed to read public Google Sheet (HTTP ${response.status}). Make sure sharing is set to "Anyone with the link can view".`
    );
  }
  const csvText = await response.text();
  const { headers, rows } = parseCsvToLeads(csvText);
  return {
    spreadsheetId,
    tabName: options.tabName?.trim() || 'Sheet1',
    headers,
    rows,
    mode: 'public_csv',
  };
}

export async function writeLeadUpdatesToSheet(options: {
  spreadsheetId: string;
  tabName: string;
  serviceAccountJson: string;
  headers: string[];
  updates: SheetRowUpdate[];
}): Promise<number> {
  if (options.updates.length === 0) return 0;

  const creds = parseServiceAccountCredentials(options.serviceAccountJson);
  const token = await getGoogleAccessToken(creds);
  const { data } = buildSheetUpdateRanges(options.tabName, options.headers, options.updates);

  const chunkSize = 400; // safe batchUpdate payload chunks
  for (let i = 0; i < data.length; i += chunkSize) {
    const chunk = data.slice(i, i + chunkSize);
    const res = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${options.spreadsheetId}/values:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data: chunk,
        }),
      }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Sheets API batchUpdate failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
    }
  }

  return options.updates.length;
}
