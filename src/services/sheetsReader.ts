import Papa from 'papaparse';

export interface Recipient {
  email: string;
  name?: string;
  fields?: Record<string, string>;
}

export interface ParsedSheetResult {
  recipients: Recipient[];
  columns: string[];
  emailColumn: string;
  nameColumn?: string;
}

export function extractSpreadsheetId(url: string): string | null {
  if (!url || typeof url !== 'string') return null;
  const match = url.trim().match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{10,120})/);
  return match ? match[1] : null;
}

function cleanEmailAddress(raw: string): string {
  if (!raw) return '';
  const match = raw.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
  return match ? match[1].trim().toLowerCase() : '';
}

export function parseCsvRecipients(csvText: string): ParsedSheetResult {
  const parsed = Papa.parse<Record<string, string>>(csvText, {
    header: true,
    skipEmptyLines: true,
  });

  const columns = (parsed.meta.fields || []).map((c) => c.trim()).filter(Boolean);
  const emailColumn =
    columns.find((c) => /^email$/i.test(c)) ||
    columns.find((c) => /e-?mail/i.test(c)) ||
    columns[0] ||
    'Email';
  const nameColumn =
    columns.find((c) => /^name$/i.test(c)) ||
    columns.find((c) => /first\s*name|full\s*name|contact\s*name|recipient/i.test(c)) ||
    columns.find((c) => /name/i.test(c));

  const seen = new Set<string>();
  const recipients: Recipient[] = [];

  for (const row of parsed.data) {
    const rawEmail = String(row[emailColumn] ?? '').trim();
    const email = cleanEmailAddress(rawEmail);
    if (!email || !email.includes('@') || seen.has(email)) continue;
    seen.add(email);

    const fields: Record<string, string> = {};
    for (const col of columns) {
      fields[col] = String(row[col] ?? '').trim();
    }

    const name = nameColumn ? String(row[nameColumn] ?? '').trim() : undefined;
    recipients.push({
      email,
      name: name || undefined,
      fields,
    });
  }

  return {
    recipients,
    columns: columns.length > 0 ? columns : ['Name', 'Email'],
    emailColumn,
    nameColumn,
  };
}

export async function fetchPublicGoogleSheet(url: string): Promise<ParsedSheetResult & { title: string }> {
  const spreadsheetId = extractSpreadsheetId(url);
  if (!spreadsheetId) {
    throw new Error('Please enter a valid Google Sheet URL.');
  }

  const res = await fetch('/api/fetch-sheet', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.csvText) {
    throw new Error(data.error || 'Could not fetch public Google Sheet.');
  }

  const result = parseCsvRecipients(data.csvText);
  return {
    ...result,
    title: `Google Sheet (${spreadsheetId.slice(0, 8)}...)`,
  };
}

export async function fetchGoogleSheetWithToken(
  accessToken: string,
  url: string
): Promise<ParsedSheetResult & { title: string }> {
  const spreadsheetId = extractSpreadsheetId(url);
  if (!spreadsheetId) {
    throw new Error('Please enter a valid Google Sheet URL.');
  }

  const metaRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=properties.title,sheets.properties.title`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!metaRes.ok) {
    throw new Error(`Google Sheets HTTP ${metaRes.status}: unable to access spreadsheet.`);
  }
  const meta = await metaRes.json();
  const title = meta?.properties?.title || 'Google Sheet';
  const firstTab = meta?.sheets?.[0]?.properties?.title || 'Sheet1';

  const valuesRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(firstTab)}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!valuesRes.ok) {
    throw new Error(`Google Sheets HTTP ${valuesRes.status}: unable to read rows.`);
  }
  const valuesData = await valuesRes.json();
  const rows: string[][] = valuesData.values || [];
  if (rows.length < 2) {
    return { title, recipients: [], columns: ['Name', 'Email'], emailColumn: 'Email' };
  }

  const csvText = Papa.unparse(rows);
  return {
    ...parseCsvRecipients(csvText),
    title,
  };
}
