import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  type BounceRecord,
  cleanMasterCsvWithBounces,
  exportBouncePoolCsv,
  parseBounceMessages,
  scanGmailBounces,
} from '../services/bounceScanner';
import { type ImapConfig, scanImapBounces } from '../services/smtpClient';

const BOUNCE_STORAGE_KEY = 'email_automator_bounce_pool_v1';

interface BounceCleanerProps {
  defaultSource: 'imap' | 'gmail';
  gmailAccessToken: string | null;
  gmailAccountEmail: string | null;
  imapConfig: ImapConfig;
  useServerImapEnv: boolean;
  onAlert: (message: string, type: 'success' | 'error' | 'info') => void;
}

function downloadCsvFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export const BounceCleaner: React.FC<BounceCleanerProps> = ({
  defaultSource,
  gmailAccessToken,
  gmailAccountEmail,
  imapConfig,
  useServerImapEnv,
  onAlert,
}) => {
  const [source, setSource] = useState<'imap' | 'gmail'>(defaultSource);
  const [daysBack, setDaysBack] = useState<number>(30);
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [records, setRecords] = useState<BounceRecord[]>([]);
  const [cleanResult, setCleanResult] = useState<{
    filename: string;
    totalRows: number;
    removedCount: number;
    keptCount: number;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(BOUNCE_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) setRecords(parsed);
      }
    } catch {
      // ignore corrupted storage
    }
  }, []);

  const persistRecords = (next: BounceRecord[]) => {
    setRecords(next);
    try {
      localStorage.setItem(BOUNCE_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore quota issues
    }
  };

  const mergeRecords = (incoming: BounceRecord[]) => {
    const map = new Map<string, BounceRecord>();
    for (const r of records) map.set(r.email.toLowerCase(), r);
    let added = 0;
    for (const r of incoming) {
      const key = r.email.toLowerCase();
      if (!map.has(key)) added++;
      map.set(key, r);
    }
    const merged = Array.from(map.values());
    persistRecords(merged);
    return { total: merged.length, added };
  };

  const handleScan = async () => {
    setIsScanning(true);
    try {
      if (source === 'imap') {
        const res = await scanImapBounces(imapConfig, {
          daysBack,
          maxMessages: 250,
          useServerEnv: useServerImapEnv,
        });
        const found = parseBounceMessages(res.messages, res.scannedAccount);
        const { added, total } = mergeRecords(found);
        onAlert(`Scanned ${res.scannedAccount}: found ${found.length} bounce(s) (${added} new, ${total} total saved).`, 'success');
      } else {
        if (!gmailAccessToken) {
          onAlert('Sign in with Google in Settings first to scan Gmail bounces.', 'error');
          return;
        }
        const found = await scanGmailBounces(gmailAccessToken, gmailAccountEmail || undefined, daysBack);
        const { added, total } = mergeRecords(found);
        onAlert(`Scanned Gmail: found ${found.length} bounce(s) (${added} new, ${total} total saved).`, 'success');
      }
    } catch (err: any) {
      onAlert(err?.message || 'Bounce scan failed.', 'error');
    } finally {
      setIsScanning(false);
    }
  };

  const handleExportPool = () => {
    if (records.length === 0) {
      onAlert('No bounced emails to export yet.', 'info');
      return;
    }
    downloadCsvFile('bounced-emails.csv', exportBouncePoolCsv(records));
    onAlert(`Exported ${records.length} bounced email(s) to CSV.`, 'success');
  };

  const handleCleanMasterCsv = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (records.length === 0) {
      onAlert('Scan your inbox first so there are bounced emails to remove.', 'info');
      e.target.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      const result = cleanMasterCsvWithBounces(
        text,
        records.map((r) => r.email)
      );
      const outName = file.name.replace(/\.csv$/i, '') + '-cleaned.csv';
      downloadCsvFile(outName, result.cleanedCsv);
      setCleanResult({
        filename: outName,
        totalRows: result.totalRows,
        removedCount: result.removedCount,
        keptCount: result.keptCount,
      });
      onAlert(
        `Cleaned CSV downloaded: removed ${result.removedCount} bounced address(es), kept ${result.keptCount}.`,
        'success'
      );
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleClearPool = () => {
    persistRecords([]);
    setCleanResult(null);
    onAlert('Cleared saved bounce list from this browser.', 'info');
  };

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Bounce Cleaner</h2>
            <p className="text-sm text-slate-500 mt-0.5">
              Scan your inbox for failed delivery notices and strip bounced emails from your CSV list.
            </p>
          </div>

          <div className="inline-flex rounded-md border border-slate-200 bg-slate-50 p-1 self-start">
            <button
              type="button"
              onClick={() => setSource('imap')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                source === 'imap'
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Webmail IMAP
            </button>
            <button
              type="button"
              onClick={() => setSource('gmail')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                source === 'gmail'
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Gmail API
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1.5">
              Lookback window (days)
            </label>
            <input
              type="number"
              min={1}
              max={365}
              value={daysBack}
              onChange={(e) => setDaysBack(Math.max(1, Math.min(365, Number(e.target.value) || 30)))}
              className="w-32 px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/10 tabular-nums"
            />
          </div>

          <button
            type="button"
            onClick={handleScan}
            disabled={isScanning}
            className="inline-flex items-center gap-2 px-4 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white text-sm font-medium rounded-md transition-colors"
          >
            {isScanning ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            {isScanning ? 'Scanning Inbox...' : `Scan ${source === 'imap' ? 'Webmail IMAP' : 'Gmail'} Bounces`}
          </button>

          <button
            type="button"
            onClick={handleExportPool}
            disabled={records.length === 0}
            className="inline-flex items-center gap-2 px-4 py-2 border border-slate-200 hover:bg-slate-50 disabled:opacity-50 text-slate-700 text-sm font-medium rounded-md transition-colors"
          >
            <Download className="w-4 h-4" />
            Export Bounce CSV
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={records.length === 0}
            className="inline-flex items-center gap-2 px-4 py-2 border border-slate-200 hover:bg-slate-50 disabled:opacity-50 text-slate-700 text-sm font-medium rounded-md transition-colors"
          >
            <Upload className="w-4 h-4" />
            Clean Master CSV
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,text/csv"
            onChange={handleCleanMasterCsv}
            className="hidden"
          />

          {records.length > 0 && (
            <button
              type="button"
              onClick={handleClearPool}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-600 hover:bg-red-50 rounded-md transition-colors ml-auto"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear Saved Pool
            </button>
          )}
        </div>

        {source === 'imap' && !useServerImapEnv && (!imapConfig.host || !imapConfig.user || !imapConfig.pass) && (
          <div className="mt-4 flex items-center gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>Enter your Hostinger / Webmail email and password in the Settings tab before scanning IMAP.</span>
          </div>
        )}

        {cleanResult && (
          <div className="mt-4 flex items-center gap-2 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md px-3 py-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span className="tabular-nums">
              Downloaded <strong>{cleanResult.filename}</strong>: kept {cleanResult.keptCount} of{' '}
              {cleanResult.totalRows} row(s), removed {cleanResult.removedCount} bounced address(es).
            </span>
          </div>
        )}
      </div>

      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-slate-600" />
            <h3 className="text-sm font-semibold text-slate-900 tabular-nums">
              Saved Bounce Pool ({records.length})
            </h3>
          </div>
        </div>

        {records.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-slate-500">
            No bounced addresses recorded yet. Run a scan above to detect failed deliveries.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-50 text-xs uppercase text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-6 py-3 font-medium">Email</th>
                  <th className="px-6 py-3 font-medium">Category</th>
                  <th className="px-6 py-3 font-medium">Reason</th>
                  <th className="px-6 py-3 font-medium">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {records.map((record) => (
                  <tr key={record.email} className="hover:bg-slate-50/70">
                    <td className="px-6 py-3 font-mono text-xs text-slate-900">{record.email}</td>
                    <td className="px-6 py-3 text-xs text-slate-700">{record.category}</td>
                    <td className="px-6 py-3 text-xs text-slate-500 max-w-md truncate">{record.reason}</td>
                    <td className="px-6 py-3 text-xs text-slate-500 tabular-nums whitespace-nowrap">
                      {new Date(record.date).toLocaleDateString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
