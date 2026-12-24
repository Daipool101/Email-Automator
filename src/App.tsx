import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Code2,
  Eye,
  EyeOff,
  FileSpreadsheet,
  Loader2,
  Mail,
  PauseCircle,
  Play,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Square,
  Type,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { BounceCleaner } from './components/BounceCleaner';
import {
  type AbTestMode,
  type EmailVariant,
  renderTemplateVariables,
  selectAbVariant,
  sendGmailMessage,
  textToSimpleHtml,
} from './services/gmailSender';
import {
  fetchGoogleSheetWithToken,
  fetchPublicGoogleSheet,
  parseCsvRecipients,
  type Recipient,
} from './services/sheetsReader';
import {
  fetchMailDefaults,
  HOSTINGER_PRESET,
  type MailDefaultsInfo,
  sendSmtpMessage,
  type SmtpConfig,
  verifySmtpConnection,
} from './services/smtpClient';
import {
  FROZEN_HTML_BODY,
  FROZEN_PLAIN_TEXT,
  FROZEN_SUBJECT_TEMPLATE,
  renderSubjectLine,
} from '../scripts/template.ts';

type SenderProvider = 'smtp' | 'google';
type TabId = 'template' | 'setup' | 'run' | 'cleaner';

interface CampaignStatus {
  total: number;
  sent: number;
  variantASent: number;
  variantBSent: number;
  errors: Array<{ email: string; error: string }>;
  status: 'idle' | 'running' | 'completed' | 'failed' | 'stopped';
  pausedUntil: number | null;
  lastSentEmail: string | null;
  currentRowIndex?: number;
  stopReason?: string;
}

const DEFAULT_HTML_BODY = FROZEN_HTML_BODY;
const DEFAULT_PLAIN_TEXT = FROZEN_PLAIN_TEXT;

const DEFAULT_VARIANT_B_BODY = `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0; color: #1e293b; line-height: 1.6; font-size: 15px;">
  <p style="margin: 0 0 14px 0;">Hi {{Name}},</p>
  <p style="margin: 0 0 14px 0;">Just checking in with a brief note. Let me know if you have a few minutes to connect this week.</p>
  <p style="margin: 0;">Cheers,<br /><strong>Team GetShortlisted</strong></p>
</div>`;

export default function App() {
  // Active sender provider (defaults to Hostinger / Custom SMTP)
  const [senderProvider, setSenderProvider] = useState<SenderProvider>('smtp');

  // Optional Google Workspace token (kept strictly in memory)
  const [googleAccessToken, setGoogleAccessToken] = useState<string>('');
  const [googleAccountEmail, setGoogleAccountEmail] = useState<string>('');

  // Hostinger / Custom SMTP & IMAP state (password kept strictly in memory)
  const [mailDefaults, setMailDefaults] = useState<MailDefaultsInfo | null>(null);
  const [useServerSmtpEnv, setUseServerSmtpEnv] = useState<boolean>(false);
  const [smtpConfig, setSmtpConfig] = useState<SmtpConfig>({
    host: HOSTINGER_PRESET.smtpHost,
    port: HOSTINGER_PRESET.smtpPort,
    secure: HOSTINGER_PRESET.smtpSecure,
    user: '',
    pass: '',
  });
  const [imapHost, setImapHost] = useState<string>(HOSTINGER_PRESET.imapHost);
  const [imapPort, setImapPort] = useState<number>(HOSTINGER_PRESET.imapPort);
  const [showSmtpPassword, setShowSmtpPassword] = useState<boolean>(false);
  const [isVerifyingSmtp, setIsVerifyingSmtp] = useState<boolean>(false);
  const [smtpVerifiedAccount, setSmtpVerifiedAccount] = useState<string | null>(null);

  // Template & sender metadata
  const [fromName, setFromName] = useState<string>('');
  const [replyTo, setReplyTo] = useState<string>('');
  const [abMode, setAbMode] = useState<AbTestMode>('single');
  const [editingVariant, setEditingVariant] = useState<'A' | 'B'>('A');
  const [variantA, setVariantA] = useState<EmailVariant>({
    subject: FROZEN_SUBJECT_TEMPLATE,
    body: DEFAULT_HTML_BODY,
  });
  const [variantB, setVariantB] = useState<EmailVariant>({
    subject: 'Following up, {{Name}}',
    body: DEFAULT_VARIANT_B_BODY,
  });

  const [composeMode, setComposeMode] = useState<'preview' | 'text' | 'html'>('preview');
  const [plainTextDraft, setPlainTextDraft] = useState<string>(DEFAULT_PLAIN_TEXT);
  const [testEmailAddress, setTestEmailAddress] = useState<string>('');
  const [testVariant, setTestVariant] = useState<'A' | 'B'>('A');
  const [isSendingTestEmail, setIsSendingTestEmail] = useState<boolean>(false);

  // Recipients & campaign controls
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [sheetColumns, setSheetColumns] = useState<string[]>(['Name', 'Email']);
  const [sheetUrl, setSheetUrl] = useState<string>('');
  const [isFetchingSheet, setIsFetchingSheet] = useState<boolean>(false);
  const [sheetTitle, setSheetTitle] = useState<string>('');
  const [batchStart, setBatchStart] = useState<number>(1);
  const [batchLimit, setBatchLimit] = useState<number>(500);
  const [pacingSpeed, setPacingSpeed] = useState<'smart' | 'gentle'>('smart');

  // Navigation & live run status
  const [activeTab, setActiveTab] = useState<TabId>('template');
  const [status, setStatus] = useState<CampaignStatus>({
    total: 0,
    sent: 0,
    variantASent: 0,
    variantBSent: 0,
    errors: [],
    status: 'idle',
    pausedUntil: null,
    lastSentEmail: null,
  });
  const [timeLeft, setTimeLeft] = useState<string | null>(null);
  const stopRequestedRef = useRef<boolean>(false);
  const csvFileInputRef = useRef<HTMLInputElement>(null);

  // Notifications & confirmation modal
  const [alertState, setAlertState] = useState<{
    message: string;
    type: 'success' | 'error' | 'info';
  } | null>(null);
  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    onConfirm: () => void;
  } | null>(null);

  const customAlert = (message: string, type: 'success' | 'error' | 'info' = 'info') => {
    setAlertState({ message, type });
    setTimeout(() => {
      setAlertState((prev) => (prev?.message === message ? null : prev));
    }, 6000);
  };

  useEffect(() => {
    fetchMailDefaults()
      .then((defaults) => {
        setMailDefaults(defaults);
        if (defaults.hasServerSmtp) {
          setUseServerSmtpEnv(true);
        }
      })
      .catch(() => {
        // optional server defaults unavailable
      });
  }, []);

  useEffect(() => {
    if (!status.pausedUntil) {
      setTimeLeft(null);
      return;
    }
    const tick = () => {
      const remaining = Math.max(0, status.pausedUntil! - Date.now());
      if (remaining <= 0) {
        setTimeLeft(null);
        return;
      }
      const mins = Math.floor(remaining / 60000);
      const secs = Math.floor((remaining % 60000) / 1000);
      setTimeLeft(`${mins}:${String(secs).padStart(2, '0')}`);
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [status.pausedUntil]);

  const activeVariant = editingVariant === 'A' ? variantA : variantB;
  const setActiveVariant = (next: EmailVariant) => {
    if (editingVariant === 'A') setVariantA(next);
    else setVariantB(next);
  };

  const activeSenderEmail =
    senderProvider === 'google'
      ? googleAccountEmail.trim()
      : useServerSmtpEnv && mailDefaults?.hasServerSmtp
      ? mailDefaults.smtpUser
      : smtpConfig.user.trim();

  const resolvedSenderName = fromName.trim();
  const resolvedReplyTo = replyTo.trim() || undefined;

  const activeSenderReady =
    senderProvider === 'google'
      ? Boolean(googleAccessToken.trim() && googleAccountEmail.trim())
      : Boolean(
          (useServerSmtpEnv && mailDefaults?.hasServerSmtp) ||
            (smtpConfig.host.trim() && smtpConfig.user.trim() && smtpConfig.pass)
        );

  const buildVariablesForRecipient = (recipient?: Recipient): Record<string, string | undefined> => ({
    ...(recipient?.fields || {}),
    Name: recipient?.name,
    Email: recipient?.email,
    Sender: resolvedSenderName || activeSenderEmail || '',
  });

  const handleApplyHostingerPreset = () => {
    setUseServerSmtpEnv(false);
    setSmtpConfig((prev) => ({
      ...prev,
      host: HOSTINGER_PRESET.smtpHost,
      port: HOSTINGER_PRESET.smtpPort,
      secure: HOSTINGER_PRESET.smtpSecure,
    }));
    setImapHost(HOSTINGER_PRESET.imapHost);
    setImapPort(HOSTINGER_PRESET.imapPort);
    setSmtpVerifiedAccount(null);
    customAlert('Hostinger SMTP (465 SSL) and IMAP (993 SSL) settings filled in.', 'info');
  };

  const handleVerifySmtp = async () => {
    setIsVerifyingSmtp(true);
    try {
      const res = await verifySmtpConnection(
        smtpConfig,
        useServerSmtpEnv && Boolean(mailDefaults?.hasServerSmtp)
      );
      setSmtpVerifiedAccount(res.account);
      customAlert(`Connected successfully to ${res.host}:${res.port} as ${res.account}.`, 'success');
    } catch (err: any) {
      setSmtpVerifiedAccount(null);
      customAlert(err?.message || 'SMTP verification failed.', 'error');
    } finally {
      setIsVerifyingSmtp(false);
    }
  };

  const handleCsvUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      const parsed = parseCsvRecipients(text);
      setRecipients(parsed.recipients);
      setSheetColumns(parsed.columns);
      setSheetTitle(file.name);
      setBatchStart(1);
      customAlert(
        `Loaded ${parsed.recipients.length} unique recipient(s) from ${file.name}.`,
        'success'
      );
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleFetchSheet = async () => {
    if (!sheetUrl.trim()) {
      customAlert('Paste a Google Sheet URL first.', 'info');
      return;
    }
    setIsFetchingSheet(true);
    try {
      const parsed =
        senderProvider === 'google' && googleAccessToken.trim()
          ? await fetchGoogleSheetWithToken(googleAccessToken.trim(), sheetUrl.trim())
          : await fetchPublicGoogleSheet(sheetUrl.trim());
      setRecipients(parsed.recipients);
      setSheetColumns(parsed.columns);
      setSheetTitle(parsed.title);
      setBatchStart(1);
      customAlert(
        `Loaded ${parsed.recipients.length} unique recipient(s) from ${parsed.title}.`,
        'success'
      );
    } catch (err: any) {
      customAlert(err?.message || 'Could not load Google Sheet.', 'error');
    } finally {
      setIsFetchingSheet(false);
    }
  };

  const handleInsertPlaceholder = (token: string) => {
    const snippet = `{{${token}}}`;
    if (composeMode === 'text') {
      const nextText = `${plainTextDraft}${
        plainTextDraft.endsWith(' ') || plainTextDraft.endsWith('\n') ? '' : ' '
      }${snippet}`;
      setPlainTextDraft(nextText);
      setActiveVariant({
        ...activeVariant,
        body: textToSimpleHtml(nextText),
      });
    } else {
      setActiveVariant({
        ...activeVariant,
        body: `${activeVariant.body}\n${snippet}`,
      });
    }
    customAlert(`Added ${snippet} to your template.`, 'info');
  };

  const dispatchSingleEmail = async (params: {
    to: string;
    subject: string;
    htmlBody: string;
  }) => {
    if (senderProvider === 'google') {
      if (!googleAccessToken.trim() || !googleAccountEmail.trim()) {
        throw new Error('Enter your Gmail OAuth access token and email address in Settings.');
      }
      await sendGmailMessage(googleAccessToken.trim(), {
        to: params.to,
        fromName: resolvedSenderName,
        fromEmail: googleAccountEmail.trim(),
        replyTo: resolvedReplyTo,
        subject: params.subject,
        htmlBody: params.htmlBody,
      });
      return;
    }

    await sendSmtpMessage(
      smtpConfig,
      {
        to: params.to,
        fromName: resolvedSenderName,
        replyTo: resolvedReplyTo,
        subject: params.subject,
        htmlBody: params.htmlBody,
      },
      useServerSmtpEnv && Boolean(mailDefaults?.hasServerSmtp)
    );
  };

  const sendTestEmail = async () => {
    if (!activeSenderReady) {
      setActiveTab('setup');
      return customAlert(
        senderProvider === 'smtp'
          ? 'Please enter and verify your Hostinger / SMTP credentials in Settings first.'
          : 'Please configure your Gmail OAuth token in Settings first.',
        'error'
      );
    }

    const target = testEmailAddress.trim() || activeSenderEmail;
    if (!target) {
      return customAlert('Enter a destination email address for the test.', 'error');
    }

    const chosenVariant = abMode === 'ab' && testVariant === 'B' ? variantB : variantA;
    const sampleRecipient: Recipient = recipients[0] || {
      email: target,
      name: undefined,
    };
    const vars = buildVariablesForRecipient(sampleRecipient);

    setIsSendingTestEmail(true);
    try {
      await dispatchSingleEmail({
        to: target,
        subject: `[TEST${abMode === 'ab' ? ` Variant ${testVariant}` : ''}] ${renderSubjectLine(
          chosenVariant.subject,
          vars
        )}`,
        htmlBody: renderTemplateVariables(chosenVariant.body, vars),
      });
      customAlert(
        `Test email sent to ${target} via ${senderProvider === 'smtp' ? 'SMTP' : 'Gmail API'}.`,
        'success'
      );
    } catch (err: any) {
      customAlert(`Test email failed: ${err?.message || 'Unknown error'}`, 'error');
    } finally {
      setIsSendingTestEmail(false);
    }
  };

  const executeCampaign = async (selectedRecipients: Recipient[], startRowIndex: number) => {
    if (!activeSenderReady) {
      return customAlert('Sender connection is not configured. Check Settings.', 'error');
    }

    stopRequestedRef.current = false;
    setStatus({
      total: selectedRecipients.length,
      sent: 0,
      variantASent: 0,
      variantBSent: 0,
      errors: [],
      status: 'running',
      pausedUntil: null,
      lastSentEmail: null,
      currentRowIndex: startRowIndex,
    });
    setActiveTab('run');

    const delayMs = pacingSpeed === 'gentle' ? 4500 : 2500;
    const batchCycleLimit = 50;
    const batchPauseDuration = 2 * 60 * 1000;

    let sentCount = 0;
    let aSent = 0;
    let bSent = 0;
    const errorsList: Array<{ email: string; error: string }> = [];

    for (let i = 0; i < selectedRecipients.length; i++) {
      if (stopRequestedRef.current) {
        setStatus((prev) => ({
          ...prev,
          status: 'stopped',
          stopReason: `Stopped by user at row #${startRowIndex + i}.`,
        }));
        return;
      }

      const recipient = selectedRecipients[i];
      const absoluteRow = startRowIndex + i;
      const { variant, template: activeEmailTemplate } = selectAbVariant(
        i,
        abMode,
        variantA,
        variantB
      );
      const vars = buildVariablesForRecipient(recipient);

      try {
        await dispatchSingleEmail({
          to: recipient.email,
          subject: renderSubjectLine(activeEmailTemplate.subject, vars),
          htmlBody: renderTemplateVariables(activeEmailTemplate.body, vars),
        });
        sentCount++;
        if (variant === 'B') bSent++;
        else aSent++;
        setStatus((prev) => ({
          ...prev,
          sent: sentCount,
          variantASent: aSent,
          variantBSent: bSent,
          lastSentEmail: recipient.email,
          currentRowIndex: absoluteRow + 1,
        }));
      } catch (err: any) {
        const errorMsg = err?.message || 'Delivery failed';
        errorsList.push({ email: recipient.email, error: errorMsg });
        const fatal =
          /quota|rate limit|403|421|535|expired|unauthorized|authentication failed|too many/i.test(
            errorMsg
          );
        if (fatal) {
          setStatus((prev) => ({
            ...prev,
            errors: [...errorsList],
            status: 'failed',
            stopReason: `Halted: ${errorMsg} (row #${absoluteRow}, ${recipient.email}).`,
          }));
          return;
        }
        setStatus((prev) => ({ ...prev, errors: [...errorsList] }));
      }

      if (sentCount > 0 && sentCount % batchCycleLimit === 0 && i < selectedRecipients.length - 1) {
        const pausedUntil = Date.now() + batchPauseDuration;
        setStatus((prev) => ({ ...prev, pausedUntil }));
        await new Promise((r) => setTimeout(r, batchPauseDuration));
        setStatus((prev) => ({ ...prev, pausedUntil: null }));
      } else if (i < selectedRecipients.length - 1) {
        const jitter = delayMs + Math.random() * 1000;
        await new Promise((r) => setTimeout(r, jitter));
      }
    }

    if (!stopRequestedRef.current) {
      setStatus((prev) => ({ ...prev, status: 'completed' }));
    }
  };

  const promptStartCampaign = () => {
    if (!activeSenderReady) {
      setActiveTab('setup');
      return customAlert('Configure your sender credentials in Settings first.', 'error');
    }
    if (recipients.length === 0) {
      setActiveTab('setup');
      return customAlert('Load a CSV file or Google Sheet in Settings first.', 'error');
    }
    const startIndex = Math.max(0, batchStart - 1);
    const selected = recipients.slice(startIndex, startIndex + batchLimit);
    if (selected.length === 0) {
      return customAlert('No recipients in that row range.', 'error');
    }

    const modeLabel = abMode === 'ab' ? 'A/B Split (50% A / 50% B)' : 'Single Template';
    const providerLabel =
      senderProvider === 'smtp'
        ? `SMTP (${useServerSmtpEnv && mailDefaults?.hasServerSmtp ? mailDefaults.smtpHost : smtpConfig.host})`
        : 'Gmail REST API';

    setConfirmState({
      title: 'Confirm Campaign Launch',
      message: `Send ${selected.length} email(s) (rows ${batchStart}–${
        startIndex + selected.length
      }) from ${activeSenderEmail} via ${providerLabel} using ${modeLabel}?`,
      onConfirm: () => {
        setConfirmState(null);
        executeCampaign(selected, batchStart);
      },
    });
  };

  const handleStopCampaign = () => {
    stopRequestedRef.current = true;
    setStatus((prev) => ({ ...prev, status: 'stopped' }));
  };

  const progress = status.total > 0 ? Math.round((status.sent / status.total) * 100) : 0;
  const previewRecipient: Recipient = recipients[0] || { email: 'recipient@example.com' };
  const previewVars = buildVariablesForRecipient(previewRecipient);
  const renderedPreviewSubject = renderSubjectLine(activeVariant.subject, previewVars);
  const renderedPreviewHtml = renderTemplateVariables(activeVariant.body, previewVars);
  const previewDocument = `<!doctype html><html><head><meta charset="utf-8" /></head><body style="margin:0;padding:16px;background:#ffffff;">${renderedPreviewHtml}</body></html>`;

  const selectedEndRow = Math.min(recipients.length, batchStart + batchLimit - 1);
  const selectedBatchCount = recipients.length > 0 ? Math.max(0, selectedEndRow - batchStart + 1) : 0;

  const imapConfigForCleaner = {
    host: useServerSmtpEnv && mailDefaults?.hasServerImap ? mailDefaults.imapHost : imapHost.trim(),
    port: useServerSmtpEnv && mailDefaults?.hasServerImap ? mailDefaults.imapPort : imapPort,
    user:
      useServerSmtpEnv && mailDefaults?.hasServerImap
        ? mailDefaults.imapUser
        : smtpConfig.user.trim(),
    pass: smtpConfig.pass,
  };

  const tabs: Array<{ id: TabId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'template', label: 'Template & Send', icon: Mail },
    { id: 'setup', label: 'Settings & List', icon: Settings },
    { id: 'run', label: 'Live Monitor', icon: Play },
    { id: 'cleaner', label: 'Bounce Cleaner', icon: ShieldCheck },
  ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Header */}
      <header className="bg-white border-b border-slate-200 sticky top-0 z-30">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 shrink-0">
            <div className="w-9 h-9 bg-slate-900 rounded-md flex items-center justify-center">
              <Mail className="text-white w-5 h-5" />
            </div>
            <div>
              <h1 className="text-sm font-semibold text-slate-900 leading-tight">
                Email Automator
              </h1>
              <p className="text-xs text-slate-500">Outreach & Bounce Cleaner</p>
            </div>
          </div>

          <nav className="flex items-center gap-1 overflow-x-auto">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs sm:text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="hidden md:flex items-center gap-2 text-xs text-slate-600 shrink-0">
            <span
              className={`w-2 h-2 rounded-full ${
                activeSenderReady ? 'bg-emerald-500' : 'bg-amber-400'
              }`}
            />
            <span className="font-mono truncate max-w-[180px]">
              {activeSenderEmail || 'Not connected'}
            </span>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-8">
        <AnimatePresence>
          {alertState && (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className={`mb-6 flex items-center justify-between gap-3 px-4 py-3 rounded-md border text-sm ${
                alertState.type === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : alertState.type === 'error'
                  ? 'bg-red-50 border-red-200 text-red-900'
                  : 'bg-sky-50 border-sky-200 text-sky-900'
              }`}
            >
              <div className="flex items-center gap-2">
                {alertState.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 shrink-0" />
                )}
                <span>{alertState.message}</span>
              </div>
              <button
                type="button"
                onClick={() => setAlertState(null)}
                className="p-1 opacity-70 hover:opacity-100"
              >
                <X className="w-4 h-4" />
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        {/* TEMPLATE TAB */}
        {activeTab === 'template' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-8 space-y-6">
              <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">Email Template</h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Frozen default ready to send. Use <code className="font-mono">{'{{Name}}'}</code>{' '}
                      or any sheet column header.
                    </p>
                  </div>

                  <div className="inline-flex rounded-md border border-slate-200 bg-slate-50 p-1">
                    <button
                      type="button"
                      onClick={() => setAbMode('single')}
                      className={`px-3 py-1.5 text-xs font-medium rounded ${
                        abMode === 'single'
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Single
                    </button>
                    <button
                      type="button"
                      onClick={() => setAbMode('ab')}
                      className={`px-3 py-1.5 text-xs font-medium rounded ${
                        abMode === 'ab'
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      A/B Split
                    </button>
                  </div>
                </div>

                {abMode === 'ab' && (
                  <div className="flex items-center gap-2 border-b border-slate-200 pb-3">
                    {(['A', 'B'] as const).map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setEditingVariant(v)}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md border ${
                          editingVariant === v
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        Variant {v}
                      </button>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1.5">
                      Sender Display Name
                    </label>
                    <input
                      type="text"
                      value={fromName}
                      onChange={(e) => setFromName(e.target.value)}
                      placeholder="e.g. Your Name or Team"
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1.5">
                      Reply-To Email (optional)
                    </label>
                    <input
                      type="email"
                      value={replyTo}
                      onChange={(e) => setReplyTo(e.target.value)}
                      placeholder="hello@yourdomain.com"
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1.5 uppercase tracking-wide">
                    Subject Line
                  </label>
                  <input
                    type="text"
                    value={activeVariant.subject}
                    onChange={(e) =>
                      setActiveVariant({ ...activeVariant, subject: e.target.value })
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="inline-flex rounded-md border border-slate-200 bg-slate-50 p-1">
                    {[
                      { id: 'preview' as const, label: 'Preview', icon: Eye },
                      { id: 'text' as const, label: 'Compose Text', icon: Type },
                      { id: 'html' as const, label: 'HTML Code', icon: Code2 },
                    ].map((mode) => {
                      const Icon = mode.icon;
                      return (
                        <button
                          key={mode.id}
                          type="button"
                          onClick={() => setComposeMode(mode.id)}
                          className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded ${
                            composeMode === mode.id
                              ? 'bg-white text-slate-900 shadow-xs border border-slate-200'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          <Icon className="w-3.5 h-3.5" />
                          {mode.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-slate-500 mr-1">Insert:</span>
                    {sheetColumns.slice(0, 6).map((col) => (
                      <button
                        key={col}
                        type="button"
                        onClick={() => handleInsertPlaceholder(col)}
                        className="px-2 py-1 text-[11px] font-mono bg-slate-100 hover:bg-slate-200 text-slate-700 rounded border border-slate-200"
                      >
                        {`{{${col}}}`}
                      </button>
                    ))}
                  </div>
                </div>

                {composeMode === 'preview' && (
                  <div className="border border-slate-200 rounded-md overflow-hidden bg-white">
                    <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-xs">
                      <div className="text-slate-500">
                        Preview Subject:{' '}
                        <span className="font-medium text-slate-900">{renderedPreviewSubject}</span>
                      </div>
                      <div className="text-slate-500 mt-0.5">
                        Sample Recipient:{' '}
                        <span className="font-mono text-slate-700">
                          {previewRecipient.name ? `${previewRecipient.name} <${previewRecipient.email}>` : previewRecipient.email}
                        </span>
                      </div>
                    </div>
                    <iframe
                      title="Email template preview"
                      sandbox=""
                      srcDoc={previewDocument}
                      className="w-full h-[460px] border-0 bg-white"
                    />
                  </div>
                )}

                {composeMode === 'text' && (
                  <textarea
                    value={plainTextDraft}
                    onChange={(e) => {
                      const val = e.target.value;
                      setPlainTextDraft(val);
                      setActiveVariant({ ...activeVariant, body: textToSimpleHtml(val) });
                    }}
                    rows={16}
                    className="w-full px-3 py-2.5 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/10 leading-relaxed"
                  />
                )}

                {composeMode === 'html' && (
                  <textarea
                    value={activeVariant.body}
                    onChange={(e) => setActiveVariant({ ...activeVariant, body: e.target.value })}
                    rows={16}
                    className="w-full px-3 py-2.5 text-xs font-mono border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/10 leading-relaxed"
                  />
                )}
              </div>
            </div>

            {/* Right Sidebar */}
            <div className="lg:col-span-4 space-y-6">
              <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
                <div className="flex items-center gap-2">
                  <Send className="w-4 h-4 text-slate-700" />
                  <h3 className="text-sm font-semibold text-slate-900">Send Test Email</h3>
                </div>
                <p className="text-xs text-slate-500">
                  Verify formatting, links, and subject line in a real inbox before launching.
                </p>

                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1.5">
                    Test Recipient Email
                  </label>
                  <input
                    type="email"
                    value={testEmailAddress}
                    onChange={(e) => setTestEmailAddress(e.target.value)}
                    placeholder={activeSenderEmail || 'you@domain.com'}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                  />
                </div>

                {abMode === 'ab' && (
                  <div className="flex items-center gap-2">
                    {(['A', 'B'] as const).map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setTestVariant(v)}
                        className={`flex-1 py-1.5 text-xs font-medium rounded border ${
                          testVariant === v
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        Test Variant {v}
                      </button>
                    ))}
                  </div>
                )}

                <button
                  type="button"
                  onClick={sendTestEmail}
                  disabled={isSendingTestEmail}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white text-sm font-medium rounded-md transition-colors"
                >
                  {isSendingTestEmail ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Send className="w-4 h-4" />
                  )}
                  {isSendingTestEmail ? 'Sending Test...' : 'Send 1 Test Email'}
                </button>
              </div>

              <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
                <div className="flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-slate-700" />
                  <h3 className="text-sm font-semibold text-slate-900">Campaign Launch</h3>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div className="p-3 bg-slate-50 rounded-md border border-slate-200">
                    <div className="text-slate-500">Loaded Rows</div>
                    <div className="text-lg font-semibold text-slate-900 tabular-nums mt-0.5">
                      {recipients.length}
                    </div>
                  </div>
                  <div className="p-3 bg-slate-50 rounded-md border border-slate-200">
                    <div className="text-slate-500">Selected Batch</div>
                    <div className="text-lg font-semibold text-slate-900 tabular-nums mt-0.5">
                      {selectedBatchCount}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      Start Row
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={batchStart}
                      onChange={(e) => setBatchStart(Math.max(1, Number(e.target.value) || 1))}
                      className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-md tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      Batch Limit
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={2000}
                      value={batchLimit}
                      onChange={(e) =>
                        setBatchLimit(Math.max(1, Math.min(2000, Number(e.target.value) || 500)))
                      }
                      className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-md tabular-nums"
                    />
                  </div>
                </div>

                <button
                  type="button"
                  onClick={promptStartCampaign}
                  disabled={status.status === 'running'}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-medium rounded-md transition-colors"
                >
                  <Play className="w-4 h-4" />
                  Launch Campaign
                </button>
              </div>
            </div>
          </div>
        )}

        {/* SETTINGS & LIST TAB */}
        {activeTab === 'setup' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Mail Sender */}
            <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">Sender Connection</h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Passwords and tokens are held strictly in memory for this session only.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 p-1 bg-slate-50 border border-slate-200 rounded-md">
                <button
                  type="button"
                  onClick={() => setSenderProvider('smtp')}
                  className={`py-2 text-xs font-medium rounded transition-colors ${
                    senderProvider === 'smtp'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Hostinger / Custom SMTP
                </button>
                <button
                  type="button"
                  onClick={() => setSenderProvider('google')}
                  className={`py-2 text-xs font-medium rounded transition-colors ${
                    senderProvider === 'google'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Gmail API Token
                </button>
              </div>

              {senderProvider === 'smtp' ? (
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={handleApplyHostingerPreset}
                      className="text-xs font-medium text-blue-600 hover:text-blue-700 underline"
                    >
                      Use Hostinger Webmail Preset (465 SSL / 993 SSL)
                    </button>
                    {mailDefaults?.hasServerSmtp && (
                      <label className="inline-flex items-center gap-1.5 text-xs text-slate-700">
                        <input
                          type="checkbox"
                          checked={useServerSmtpEnv}
                          onChange={(e) => setUseServerSmtpEnv(e.target.checked)}
                        />
                        Use server env
                      </label>
                    )}
                  </div>

                  {!useServerSmtpEnv && (
                    <>
                      <div className="grid grid-cols-3 gap-3">
                        <div className="col-span-2">
                          <label className="block text-xs font-medium text-slate-600 mb-1">
                            SMTP Host
                          </label>
                          <input
                            type="text"
                            value={smtpConfig.host}
                            onChange={(e) => {
                              setSmtpConfig({ ...smtpConfig, host: e.target.value });
                              setSmtpVerifiedAccount(null);
                            }}
                            placeholder="smtp.hostinger.com"
                            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-600 mb-1">
                            SMTP Port
                          </label>
                          <select
                            value={smtpConfig.port}
                            onChange={(e) => {
                              const port = Number(e.target.value);
                              setSmtpConfig({ ...smtpConfig, port, secure: port === 465 });
                              setSmtpVerifiedAccount(null);
                            }}
                            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md tabular-nums"
                          >
                            <option value={465}>465 (SSL)</option>
                            <option value={587}>587 (TLS)</option>
                          </select>
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          Webmail Email Address
                        </label>
                        <input
                          type="email"
                          value={smtpConfig.user}
                          onChange={(e) => {
                            setSmtpConfig({ ...smtpConfig, user: e.target.value });
                            setSmtpVerifiedAccount(null);
                          }}
                          placeholder="hello@yourdomain.com"
                          className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          Password / Third-Party App Password
                        </label>
                        <div className="relative">
                          <input
                            type={showSmtpPassword ? 'text' : 'password'}
                            value={smtpConfig.pass}
                            onChange={(e) => {
                              setSmtpConfig({ ...smtpConfig, pass: e.target.value });
                              setSmtpVerifiedAccount(null);
                            }}
                            placeholder="Enter mailbox or app password"
                            className="w-full px-3 py-2 pr-10 text-sm border border-slate-200 rounded-md"
                          />
                          <button
                            type="button"
                            onClick={() => setShowSmtpPassword((s) => !s)}
                            className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-700"
                          >
                            {showSmtpPassword ? (
                              <EyeOff className="w-4 h-4" />
                            ) : (
                              <Eye className="w-4 h-4" />
                            )}
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-3 gap-3 pt-2 border-t border-slate-100">
                        <div className="col-span-2">
                          <label className="block text-xs font-medium text-slate-600 mb-1">
                            IMAP Host (for Bounce Cleaner)
                          </label>
                          <input
                            type="text"
                            value={imapHost}
                            onChange={(e) => setImapHost(e.target.value)}
                            placeholder="imap.hostinger.com"
                            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-600 mb-1">
                            IMAP Port
                          </label>
                          <input
                            type="number"
                            value={imapPort}
                            onChange={(e) => setImapPort(Number(e.target.value) || 993)}
                            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md tabular-nums"
                          />
                        </div>
                      </div>
                    </>
                  )}

                  <div className="flex items-center justify-between gap-3 pt-1">
                    <button
                      type="button"
                      onClick={handleVerifySmtp}
                      disabled={isVerifyingSmtp}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white text-sm font-medium rounded-md transition-colors"
                    >
                      {isVerifyingSmtp && <Loader2 className="w-4 h-4 animate-spin" />}
                      Test SMTP Connection
                    </button>

                    {smtpVerifiedAccount && (
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                        <CheckCircle2 className="w-4 h-4" />
                        Verified: {smtpVerifiedAccount}
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-md p-3">
                    Paste a valid Google OAuth access token with Gmail send scope if you want to
                    dispatch through the Gmail REST API instead of SMTP.
                  </p>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      Gmail Sender Email
                    </label>
                    <input
                      type="email"
                      value={googleAccountEmail}
                      onChange={(e) => setGoogleAccountEmail(e.target.value)}
                      placeholder="you@gmail.com"
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      OAuth Access Token
                    </label>
                    <input
                      type="password"
                      value={googleAccessToken}
                      onChange={(e) => setGoogleAccessToken(e.target.value)}
                      placeholder="Held in memory only"
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md"
                    />
                  </div>
                </div>
              )}

              <div className="pt-4 border-t border-slate-100">
                <label className="block text-xs font-medium text-slate-600 mb-2">
                  Sending Pacing
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setPacingSpeed('smart')}
                    className={`p-3 text-left rounded-md border text-xs ${
                      pacingSpeed === 'smart'
                        ? 'border-slate-900 bg-slate-50'
                        : 'border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="font-semibold text-slate-900">Smart (2.5–3.5s)</div>
                    <div className="text-slate-500 mt-0.5">Recommended for warm domains</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPacingSpeed('gentle')}
                    className={`p-3 text-left rounded-md border text-xs ${
                      pacingSpeed === 'gentle'
                        ? 'border-slate-900 bg-slate-50'
                        : 'border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="font-semibold text-slate-900">Gentle (4.5–5.5s)</div>
                    <div className="text-slate-500 mt-0.5">Safer for newer domains</div>
                  </button>
                </div>
              </div>
            </div>

            {/* Recipient List */}
            <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Recipient List</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Upload a CSV file or connect a public Google Sheet. Duplicate emails are skipped
                  automatically.
                </p>
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-medium text-slate-600">
                  Public Google Sheet URL
                </label>
                <div className="flex gap-2">
                  <input
                    type="url"
                    value={sheetUrl}
                    onChange={(e) => setSheetUrl(e.target.value)}
                    placeholder="https://docs.google.com/spreadsheets/d/..."
                    className="flex-1 px-3 py-2 text-sm border border-slate-200 rounded-md"
                  />
                  <button
                    type="button"
                    onClick={handleFetchSheet}
                    disabled={isFetchingSheet}
                    className="inline-flex items-center gap-1.5 px-4 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white text-sm font-medium rounded-md whitespace-nowrap"
                  >
                    {isFetchingSheet ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <FileSpreadsheet className="w-4 h-4" />
                    )}
                    Load Sheet
                  </button>
                </div>
              </div>

              <div className="relative">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-slate-200" />
                </div>
                <div className="relative flex justify-center text-xs">
                  <span className="bg-white px-2 text-slate-400 uppercase">or</span>
                </div>
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => csvFileInputRef.current?.click()}
                  className="w-full flex flex-col items-center justify-center gap-2 py-8 border-2 border-dashed border-slate-200 hover:border-slate-400 rounded-md transition-colors text-sm text-slate-600"
                >
                  <Upload className="w-5 h-5 text-slate-400" />
                  <span className="font-medium text-slate-900">Upload CSV file</span>
                  <span className="text-xs text-slate-500">
                    Include columns like <code className="font-mono">Name</code> and{' '}
                    <code className="font-mono">Email</code>
                  </span>
                </button>
                <input
                  ref={csvFileInputRef}
                  type="file"
                  accept=".csv,text/csv"
                  onChange={handleCsvUpload}
                  className="hidden"
                />
              </div>

              <div className="border border-slate-200 rounded-md overflow-hidden">
                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 tabular-nums">
                    <Users className="w-3.5 h-3.5" />
                    {recipients.length} unique recipient(s)
                  </span>
                  {sheetTitle && (
                    <span className="text-slate-500 truncate max-w-[180px]">{sheetTitle}</span>
                  )}
                </div>

                {recipients.length === 0 ? (
                  <div className="px-4 py-6 text-center text-xs text-slate-500">
                    No recipients loaded yet.
                  </div>
                ) : (
                  <div className="max-h-56 overflow-y-auto divide-y divide-slate-100">
                    {recipients.slice(0, 15).map((r, idx) => (
                      <div
                        key={r.email}
                        className="px-4 py-2 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="truncate">
                          <span className="text-slate-400 tabular-nums mr-2">#{idx + 1}</span>
                          <span className="font-medium text-slate-900">{r.name || '—'}</span>
                        </div>
                        <span className="font-mono text-slate-600 truncate">{r.email}</span>
                      </div>
                    ))}
                    {recipients.length > 15 && (
                      <div className="px-4 py-2 text-center text-xs text-slate-400 tabular-nums">
                        Showing first 15 of {recipients.length} recipients
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* RUN / LIVE MONITOR TAB */}
        {activeTab === 'run' && (
          <div className="space-y-6">
            <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">Live Campaign Monitor</h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Status: <span className="font-medium text-slate-900 uppercase">{status.status}</span>
                    {status.lastSentEmail && ` · Last sent: ${status.lastSentEmail}`}
                  </p>
                </div>

                {status.status === 'running' ? (
                  <button
                    type="button"
                    onClick={handleStopCampaign}
                    className="inline-flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-sm font-medium rounded-md"
                  >
                    <Square className="w-4 h-4" />
                    Stop Campaign
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={promptStartCampaign}
                    className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-medium rounded-md"
                  >
                    <Play className="w-4 h-4" />
                    Start Campaign
                  </button>
                )}
              </div>

              <div className="w-full h-3 bg-slate-100 rounded-full overflow-hidden">
                <div
                  className="h-full bg-slate-900 transition-all duration-300"
                  style={{ width: `${progress}%` }}
                />
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
                <div className="p-4 bg-slate-50 rounded-md border border-slate-200">
                  <div className="text-slate-500">Sent</div>
                  <div className="text-2xl font-semibold text-slate-900 tabular-nums mt-1">
                    {status.sent}
                  </div>
                </div>
                <div className="p-4 bg-slate-50 rounded-md border border-slate-200">
                  <div className="text-slate-500">Total Target</div>
                  <div className="text-2xl font-semibold text-slate-900 tabular-nums mt-1">
                    {status.total}
                  </div>
                </div>
                <div className="p-4 bg-slate-50 rounded-md border border-slate-200">
                  <div className="text-slate-500">Progress</div>
                  <div className="text-2xl font-semibold text-slate-900 tabular-nums mt-1">
                    {progress}%
                  </div>
                </div>
                <div className="p-4 bg-slate-50 rounded-md border border-slate-200">
                  <div className="text-slate-500">Errors</div>
                  <div className="text-2xl font-semibold text-red-600 tabular-nums mt-1">
                    {status.errors.length}
                  </div>
                </div>
              </div>

              {abMode === 'ab' && (
                <div className="flex items-center gap-6 text-xs text-slate-600 tabular-nums">
                  <span>Variant A sent: {status.variantASent}</span>
                  <span>Variant B sent: {status.variantBSent}</span>
                </div>
              )}

              {timeLeft && (
                <div className="flex items-center gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
                  <PauseCircle className="w-4 h-4 shrink-0" />
                  <span>Cooldown pause active to protect sender reputation. Resuming in {timeLeft}.</span>
                </div>
              )}

              {status.stopReason && (
                <div className="flex items-center gap-2 text-xs text-slate-800 bg-slate-100 border border-slate-200 rounded-md px-3 py-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{status.stopReason}</span>
                </div>
              )}
            </div>

            {status.errors.length > 0 && (
              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-6 py-4 border-b border-slate-200 text-sm font-semibold text-slate-900 tabular-nums">
                  Delivery Errors ({status.errors.length})
                </div>
                <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
                  {status.errors.map((item, idx) => (
                    <div key={`${item.email}-${idx}`} className="px-6 py-3 text-xs">
                      <div className="font-mono text-slate-900">{item.email}</div>
                      <div className="text-red-600 mt-0.5">{item.error}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* BOUNCE CLEANER TAB */}
        {activeTab === 'cleaner' && (
          <BounceCleaner
            defaultSource={senderProvider === 'google' ? 'gmail' : 'imap'}
            gmailAccessToken={googleAccessToken.trim() || null}
            gmailAccountEmail={googleAccountEmail.trim() || null}
            imapConfig={imapConfigForCleaner}
            useServerImapEnv={useServerSmtpEnv && Boolean(mailDefaults?.hasServerImap)}
            onAlert={customAlert}
          />
        )}
      </main>

      {/* Confirmation Modal */}
      <AnimatePresence>
        {confirmState && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
            <motion.div
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6 shadow-xl space-y-4"
            >
              <h3 className="text-base font-semibold text-slate-900">{confirmState.title}</h3>
              <p className="text-sm text-slate-600">{confirmState.message}</p>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setConfirmState(null)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={confirmState.onConfirm}
                  className="px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
                >
                  Confirm & Send
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
