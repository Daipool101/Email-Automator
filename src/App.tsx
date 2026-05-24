import React, { useState, useRef, useEffect } from 'react';
import { 
  Mail, 
  Send, 
  Settings, 
  FileText, 
  Users, 
  CheckCircle2, 
  XCircle, 
  Loader2, 
  AlertCircle,
  HelpCircle,
  Upload,
  Trash2,
  ChevronRight,
  Monitor
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import Papa from 'papaparse';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

interface Recipient {
  name: string;
  email: string;
  attachment?: string;
  company?: string;
}

interface JobStatus {
  total: number;
  sent: number;
  errors: Array<{ email: string; error: string }>;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  pausedUntil: number | null;
  lastSentEmail: string | null;
}

export default function App() {
  const [smtp, setSmtp] = useState({
    host: 'smtp.gmail.com',
    port: '465',
    user: 'give@cuddlesfoundation.com',
    pass: '',
  });

  const [template, setTemplate] = useState({
    subject: 'Your Form 10BE - Cuddles Foundation (FY 2025-26)',
    fromName: 'Cuddles Foundation',
    replyTo: 'fundraising@cuddlesfoundation.com',
    body: `<p>Dear {{Name}},</p>

<p>Thank you very much for your support! Your contribution plays a crucial role in helping us provide the necessary resources and care to children battling cancer.</p>

<p>I am pleased to enclose <strong>Form 10BE</strong>, which details your donation for the financial year <strong>2025–26</strong>.</p>

<p>Thank you once again for your support and trust in our work.</p>

<p>If you have any questions or need further assistance, please do not hesitate to reach out.</p>

<div style="margin-top: 24px; font-family: 'Helvetica', 'Arial', sans-serif;">
  <p style="margin: 0; color: #999999;">__</p>
  <p style="margin: 4px 0 8px 0; color: #FF9F00; font-size: 14px;">Kind Regards</p>
  <p style="margin: 0; font-weight: bold; color: #333333; font-size: 16px;">Team Cuddles</p>
  <br/>
  <p style="margin: 0; font-weight: bold; color: #333333; font-size: 15px;">Cuddles Foundation</p>
  <p style="margin: 0; color: #888888; font-style: italic; font-size: 13px;">Winner of National Award for Child Welfare</p>
  <p style="margin: 0; color: #888888; font-style: italic; font-size: 13px;">(Presidential Award 2015–16)</p>
  <p style="margin: 4px 0 0 0;"><a href="https://www.cuddlesfoundation.org" style="color: #FF9F00; text-decoration: none; font-size: 13px;">cuddlesfoundation.org</a></p>
</div>`,
  });

  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [sheetMapping, setSheetMapping] = useState<{
    nameColumn: string;
    emailColumn: string;
    attachmentColumn: string;
  } | null>(null);
  const [sheetUrl, setSheetUrl] = useState<string>('');
  const [isFetchingSheet, setIsFetchingSheet] = useState<boolean>(false);
  const [batchStart, setBatchStart] = useState<number>(1);
  const [batchLimit, setBatchLimit] = useState<number>(1500);
  const [sendingSpeed, setSendingSpeed] = useState<'balanced' | 'fast' | 'safety'>('balanced');
  const [attachment, setAttachment] = useState<File | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [status, setStatus] = useState<JobStatus | null>(null);
  const [activeTab, setActiveTab] = useState<'setup' | 'template' | 'run'>('setup');
  const [isSending, setIsSending] = useState(false);
  const [isTestingSmtp, setIsTestingSmtp] = useState(false);
  const [smtpTestResult, setSmtpTestResult] = useState<{ success: boolean; error?: string } | null>(null);
  const [timeLeft, setTimeLeft] = useState<string | null>(null);

  // Custom notification & confirmation overlays
  const [alertState, setAlertState] = useState<{
    message: string;
    type: 'success' | 'error' | 'info';
  } | null>(null);

  const [confirmState, setConfirmState] = useState<{
    message: string;
    onConfirm: () => void;
  } | null>(null);

  const customAlert = (message: string, type: 'success' | 'error' | 'info' = 'info') => {
    setAlertState({ message, type });
  };

  useEffect(() => {
    if (alertState) {
      const timer = setTimeout(() => {
        setAlertState(null);
      }, 5000);
      return () => clearTimeout(timer);
    }
  }, [alertState]);

  // Countdown timer for batch pauses
  useEffect(() => {
    let timer: number;
    if (status?.pausedUntil) {
      timer = window.setInterval(() => {
        const diff = status.pausedUntil! - Date.now();
        if (diff <= 0) {
          setTimeLeft(null);
          clearInterval(timer);
        } else {
          const mins = Math.floor(diff / 60000);
          const secs = Math.floor((diff % 60000) / 1000);
          setTimeLeft(`${mins}:${secs < 10 ? '0' : ''}${secs}`);
        }
      }, 1000);
    } else {
      setTimeLeft(null);
    }
    return () => clearInterval(timer);
  }, [status?.pausedUntil]);

  // Load jobId from localStorage on mount
  useEffect(() => {
    const savedJobId = localStorage.getItem('cuddles_last_job_id');
    if (savedJobId) {
      setJobId(savedJobId);
      setIsSending(true);
      setActiveTab('run');
    }
  }, []);

  // Poll for job status
  useEffect(() => {
    let interval: number;
    if (jobId && isSending) {
      interval = window.setInterval(async () => {
        try {
          const res = await fetch(`/api/job-status/${jobId}`);
          if (res.status === 404) {
            setIsSending(false);
            setJobId(null);
            localStorage.removeItem('cuddles_last_job_id');
            clearInterval(interval);
            return;
          }
          const data = await res.json();
          setStatus(data);
          if (data.status === 'completed' || data.status === 'failed') {
            setIsSending(false);
            clearInterval(interval);
          }
        } catch (err) {
          console.error("Polling error:", err);
        }
      }, 2000);
    }
    return () => clearInterval(interval);
  }, [jobId, isSending]);

  const fetchGoogleSheet = async () => {
    if (!sheetUrl) return customAlert("Please enter your Google Sheet URL First.", 'error');
    setIsFetchingSheet(true);
    try {
      const res = await fetch('/api/fetch-sheet', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ url: sheetUrl })
      });
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({ error: "Server error" }));
        throw new Error(errorData.error || `Error ${res.status}`);
      }
      const data = await res.json();
      setRecipients(data.recipients || []);
      if (data.mapping) {
        setSheetMapping(data.mapping);
      }
      if (data.recipients && data.recipients.length > 0) {
        customAlert(`Successfully imported ${data.recipients.length} donors from Google Sheet!`, 'success');
      } else {
        customAlert("We couldn't parse any donors from this Google Sheet. Please check that columns contain 'Name' and 'Email' headers.", 'error');
      }
    } catch (err: any) {
      console.error(err);
      customAlert(`Failed to fetch Google Sheet: ${err.message}`, 'error');
    } finally {
      setIsFetchingSheet(false);
    }
  };

  const executeCampaign = async (selectedRecipients: Recipient[]) => {
    setIsSending(true);
    setStatus(null);

    const formData = new FormData();
    formData.append('data', JSON.stringify({
      smtpConfig: smtp,
      recipients: selectedRecipients,
      template,
      sendingSpeed
    }));
    if (attachment) {
      formData.append('attachment', attachment);
    }

    try {
      console.log("Sending start campaign request...");
      const res = await fetch('/api/send-emails', {
        method: 'POST',
        body: formData
      });
      
      if (!res.ok) {
        const errData = await res.json().catch(() => ({ error: "Server error" }));
        console.error("Campaign start failed:", errData);
        throw new Error(errData.error || `Server responded with ${res.status}`);
      }
      
      const data = await res.json();
      console.log("Campaign started successfully:", data);
      
      if (data.jobId) {
        setJobId(data.jobId);
        localStorage.setItem('cuddles_last_job_id', data.jobId);
        setActiveTab('run');
      } else {
        throw new Error("No Job ID received from server");
      }
    } catch (err: any) {
      console.error("Start campaign error:", err);
      customAlert(`Failed to start campaign: ${err.message}`, 'error');
      setIsSending(false);
    }
  };

  const startCampaign = async () => {
    if (!smtp.user) {
      setActiveTab('setup');
      return customAlert("Sender email is missing. Please enter your Cuddles sender email in the 'Settings' tab first.", 'error');
    }
    if (!smtp.pass) {
      setActiveTab('setup');
      return customAlert("SMTP password is missing. Please enter your App Password/Master Password in the 'Settings' tab first.", 'error');
    }
    if (recipients.length === 0) {
      setActiveTab('setup');
      return customAlert("Google Sheet has not been imported. Please connect and fetch your Google Sheet in the 'Settings' tab first.", 'error');
    }
    
    const startIndex = Math.max(0, batchStart - 1);
    const selectedRecipients = recipients.slice(startIndex, startIndex + batchLimit);
    
    if (selectedRecipients.length === 0) {
      return customAlert("No donors found in the specified batch range. Please check your Row Start Index.", 'error');
    }

    const confirmMsg = `You are about to launch a campaign for ${selectedRecipients.length} donor(s) (Rows ${batchStart} to ${startIndex + selectedRecipients.length}) using the account "${smtp.user}". Would you like to proceed?`;
    
    setConfirmState({
      message: confirmMsg,
      onConfirm: () => {
        setConfirmState(null);
        executeCampaign(selectedRecipients);
      }
    });
  };

  const testSmtpConnection = async () => {
    if (!smtp.pass) return customAlert("Please enter your SMTP password.", 'error');
    
    setIsTestingSmtp(true);
    setSmtpTestResult(null);

    try {
      const res = await fetch('/api/test-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ smtpConfig: smtp })
      });
      const data = await res.json();
      setSmtpTestResult({ success: data.success, error: data.error });
    } catch (err: any) {
      setSmtpTestResult({ success: false, error: "Network error or server down" });
    } finally {
      setIsTestingSmtp(false);
    }
  };

  const progress = status ? Math.round((status.sent / status.total) * 100) : 0;

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900 font-sans">
      {/* Header */}
      <header className="bg-white border-b border-slate-200 sticky top-0 z-30">
        <div className="max-w-7xl mx-auto px-4 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-[#E11D48] rounded-xl flex items-center justify-center shadow-sm">
              <Mail className="text-white w-6 h-6" />
            </div>
            <div>
              <h1 className="font-bold text-lg tracking-tight">Cuddles Foundation</h1>
              <p className="text-xs text-slate-500 font-medium uppercase tracking-wider">CSR Outreach Automator</p>
            </div>
          </div>
          
          <div className="flex items-center gap-4">
             <div className="flex bg-slate-100 p-1 rounded-lg">
                {[
                  { id: 'setup', icon: Settings, label: 'Settings' },
                  { id: 'template', icon: FileText, label: 'Template' },
                  { id: 'run', icon: Send, label: 'Automation' }
                ].map((tab) => (
                  <button
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id as any)}
                    className={cn(
                      "flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium transition-all",
                      activeTab === tab.id 
                        ? "bg-white text-slate-900 shadow-sm" 
                        : "text-slate-500 hover:text-slate-700 hover:bg-slate-200"
                    )}
                  >
                    <tab.icon className="w-4 h-4" />
                    {tab.label}
                  </button>
                ))}
             </div>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 py-8">
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          
          {/* Left Column (Forms) */}
          <div className="lg:col-span-2 space-y-6">
            <AnimatePresence mode="wait">
              {activeTab === 'setup' && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  className="space-y-6"
                >
                  {/* SMTP CONFIG */}
                  <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
                    <div className="flex items-center justify-between mb-6">
                      <h2 className="font-semibold text-lg flex items-center gap-2">
                        <Settings className="w-5 h-5 text-[#E11D48]" />
                        SMTP Configuration
                      </h2>
                      <div className="bg-blue-50 text-blue-700 px-3 py-1 rounded-full text-xs font-semibold flex items-center gap-1">
                        <HelpCircle className="w-3.5 h-3.5" />
                        Using Gmail? Use an App Password
                      </div>
                    </div>
                    
                    <div className="grid grid-cols-2 gap-4">
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium text-slate-700">Host</label>
                        <input 
                          value={smtp.host}
                          onChange={e => setSmtp({...smtp, host: e.target.value})}
                          className="w-full px-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium text-slate-700">Port</label>
                        <input 
                          value={smtp.port}
                          onChange={e => setSmtp({...smtp, port: e.target.value})}
                          className="w-full px-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all"
                        />
                      </div>
                      <div className="space-y-1.5 col-span-2">
                        <label className="text-sm font-medium text-slate-700">Email Address</label>
                        <input 
                          value={smtp.user}
                          onChange={e => setSmtp({...smtp, user: e.target.value})}
                          className="w-full px-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all"
                          placeholder="e.g. give@cuddlesfoundation.com"
                        />
                      </div>
                      <div className="space-y-1.5 col-span-2">
                        <label className="text-sm font-medium text-slate-700">App Password / Master Password</label>
                        <div className="flex gap-2">
                          <input 
                            type="password"
                            value={smtp.pass}
                            onChange={e => setSmtp({...smtp, pass: e.target.value})}
                            className="flex-1 px-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all"
                            placeholder="••••••••••••••••"
                          />
                          <button 
                            onClick={testSmtpConnection}
                            disabled={isTestingSmtp}
                            className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-sm font-bold transition-all flex items-center gap-2"
                          >
                            {isTestingSmtp ? <Loader2 className="w-4 h-4 animate-spin" /> : <Settings className="w-4 h-4" />}
                            Test
                          </button>
                        </div>
                      </div>
                    </div>

                    {smtpTestResult && (
                      <div className={cn(
                        "mt-4 p-4 rounded-xl border flex items-start gap-3",
                        smtpTestResult.success ? "bg-emerald-50 border-emerald-100 text-emerald-800" : "bg-rose-50 border-rose-100 text-rose-800"
                      )}>
                        {smtpTestResult.success ? (
                          <CheckCircle2 className="w-5 h-5 flex-shrink-0" />
                        ) : (
                          <XCircle className="w-5 h-5 flex-shrink-0" />
                        )}
                        <div>
                          <p className="font-bold text-sm">
                            {smtpTestResult.success ? "Connection Successful!" : "Connection Failed"}
                          </p>
                          <p className="text-xs opacity-90 mt-1">
                            {smtpTestResult.success 
                              ? "Your credentials are valid. You can now start the campaign." 
                              : smtpTestResult.error?.includes("BadCredentials") 
                                ? "Invalid login. Please use a Google App Password (not your regular password)." 
                                : smtpTestResult.error || "Please check your network settings and credentials."}
                          </p>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* DATA UPLOAD (GOOGLE SHEETS) */}
                  <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6 space-y-6">
                    <div>
                      <h2 className="font-semibold text-lg flex items-center gap-2">
                        <Users className="w-5 h-5 text-[#E11D48]" />
                        Google Sheet Data Import
                      </h2>
                      <p className="text-xs text-slate-500 mt-1 font-medium">
                        Connect directly to a Google Sheet containing <strong>Name</strong>, <strong>Email</strong>, and <strong>Attachment</strong> columns.
                      </p>
                    </div>

                    <div className="space-y-3">
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium text-slate-700">Google Sheet URL</label>
                        <div className="flex gap-2">
                          <input 
                            value={sheetUrl}
                            onChange={e => setSheetUrl(e.target.value)}
                            placeholder="https://docs.google.com/spreadsheets/d/..."
                            className="flex-1 px-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all text-sm"
                          />
                          <button 
                            onClick={fetchGoogleSheet}
                            disabled={isFetchingSheet}
                            className="px-5 py-2 bg-[#E11D48] text-white rounded-lg text-sm font-bold shadow-sm hover:bg-rose-600 transition-all disabled:opacity-50 flex items-center gap-2 whitespace-nowrap cursor-pointer"
                          >
                            {isFetchingSheet ? <Loader2 className="w-4 h-4 animate-spin" /> : <Users className="w-4 h-4" />}
                            Connect Sheet
                          </button>
                        </div>
                      </div>

                      <div className="p-4 bg-slate-50 rounded-xl border border-slate-100 text-xs text-slate-600 space-y-1">
                        <p className="font-bold text-slate-700 mb-1">How to share your Google Sheet & Google Drive PDFs:</p>
                        <p>1. Open your Google Sheet, click <strong>Share</strong>, and set General Access to <strong>"Anyone with the link can view"</strong> (as Viewer).</p>
                        <p>2. In Google Drive, share your PDFs folder similarly with <strong>"Anyone with the link can view"</strong> so the app can download and attach them.</p>
                      </div>

                      {sheetMapping && (
                        <div className="bg-emerald-50 border border-emerald-100 rounded-xl p-4 text-xs text-slate-700 space-y-2">
                          <p className="font-bold text-emerald-800 flex items-center gap-1.5 mb-1">
                            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                            Google Sheet Connected Successfully!
                          </p>
                          <div className="grid grid-cols-3 gap-2 bg-white/70 p-2 rounded-lg border border-emerald-100/50">
                            <div>
                              <p className="text-[10px] text-slate-400 font-bold uppercase">Name Column</p>
                              <p className="font-mono text-emerald-700 font-bold truncate">{sheetMapping.nameColumn}</p>
                            </div>
                            <div>
                              <p className="text-[10px] text-slate-400 font-bold uppercase">Email Column</p>
                              <p className="font-mono text-emerald-700 font-bold truncate">{sheetMapping.emailColumn}</p>
                            </div>
                            <div>
                              <p className="text-[10px] text-slate-400 font-bold uppercase">Attachment (Drive)</p>
                              <p className="font-mono text-emerald-700 font-bold truncate">
                                {sheetMapping.attachmentColumn || <span className="text-red-500 font-bold italic">Missing</span>}
                              </p>
                            </div>
                          </div>
                          {sheetMapping.attachmentColumn ? (
                            <p className="text-[11px] text-emerald-800 leading-relaxed">
                              ✨ <strong>Active Connection:</strong> Individual Google Drive links placed under your <strong>"{sheetMapping.attachmentColumn}"</strong> column will be dynamically downloaded and attached as PDFs to their respective emails!
                            </p>
                          ) : (
                            <p className="text-[11px] text-rose-700 leading-relaxed font-semibold">
                              ⚠️ <strong>Column missing:</strong> No column containing "Attachment", "Drive", or "Link" was detected. Make sure you add one with the Google Drive URLs!
                            </p>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Batching Selection Panel */}
                    <div className="border-t border-slate-100 pt-6 space-y-4">
                      <div>
                        <h3 className="font-bold text-sm text-slate-800 uppercase tracking-wide">Manual Batching / Range Limits</h3>
                        <p className="text-xs text-slate-500 mt-0.5 font-medium">Define which segment of your list to submit for this run (ideal for the 1,500 email-account rotation strategy).</p>
                      </div>

                      <div className="grid grid-cols-2 gap-4">
                        <div className="space-y-1.5">
                          <label className="text-sm font-medium text-slate-700">Start from row number</label>
                          <input 
                             type="number"
                             min="1"
                             value={batchStart}
                             onChange={e => setBatchStart(Math.max(1, parseInt(e.target.value) || 1))}
                             className="w-full px-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <label className="text-sm font-medium text-slate-700">Emails to send this batch</label>
                          <input 
                             type="number"
                             min="1"
                             value={batchLimit}
                             onChange={e => setBatchLimit(Math.max(1, parseInt(e.target.value) || 1))}
                             className="w-full px-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all"
                          />
                        </div>
                      </div>

                      {/* Campaign Speed & Safety Selector */}
                      <div className="space-y-2 border-t border-slate-100 pt-4">
                        <div>
                          <label className="text-xs font-bold text-slate-800 uppercase tracking-wider block flex items-center gap-1.5">
                            ⚡ Send Speed & Anti-Spam Profile
                          </label>
                          <p className="text-[11px] text-slate-500">
                            Adjust spacing delays. Persistent SMTP pooling is automatically enabled for fast, secure pipelines.
                          </p>
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                          <button
                            type="button"
                            onClick={() => setSendingSpeed('safety')}
                            className={cn(
                              "px-3 py-2 border rounded-xl flex flex-col items-center justify-center text-center gap-1 transition-all cursor-pointer",
                              sendingSpeed === 'safety' 
                                ? "border-amber-300 bg-amber-50/70 text-amber-900 shadow-sm" 
                                : "border-slate-200 bg-white hover:bg-slate-50 text-slate-600"
                            )}
                          >
                            <span className="text-xs font-bold">Guardian Slow</span>
                            <span className="text-[9px] text-slate-500">3-5s spacing • Ultra Safe</span>
                          </button>
                          
                          <button
                            type="button"
                            onClick={() => setSendingSpeed('balanced')}
                            className={cn(
                              "px-3 py-2 border rounded-xl flex flex-col items-center justify-center text-center gap-1 transition-all cursor-pointer",
                              sendingSpeed === 'balanced' 
                                ? "border-emerald-300 bg-emerald-50/70 text-emerald-900 shadow-sm"
                                : "border-slate-200 bg-white hover:bg-slate-50 text-slate-600"
                            )}
                          >
                            <span className="text-xs font-bold">Balanced (Rec.)</span>
                            <span className="text-[9px] text-slate-500">~1s spacing • Quick/Secure</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => setSendingSpeed('fast')}
                            className={cn(
                              "px-3 py-2 border rounded-xl flex flex-col items-center justify-center text-center gap-1 transition-all cursor-pointer",
                              sendingSpeed === 'fast' 
                                ? "border-rose-300 bg-rose-50/70 text-[#E11D48] shadow-sm" 
                                : "border-slate-200 bg-white hover:bg-slate-50 text-slate-600"
                            )}
                          >
                            <span className="text-xs font-bold">Express Fast</span>
                            <span className="text-[9px] text-slate-500">0.3s spacing • High Capacity</span>
                          </button>
                        </div>
                      </div>

                      {recipients.length > 0 && (
                        <div className="bg-rose-50 border border-rose-100 p-3 rounded-lg text-xs font-semibold text-[#E11D48]">
                          Selected Batch Segment: Rows {batchStart} to {Math.min(recipients.length, batchStart + batchLimit - 1)} ({Math.min(recipients.length, batchStart + batchLimit - 1) - batchStart + 1} donors)
                        </div>
                      )}
                    </div>

                    {recipients.length > 0 && (
                      <div className="border-t border-slate-100 pt-6">
                        <div className="bg-slate-50 px-4 py-2 border border-slate-200 rounded-t-xl flex justify-between items-center text-xs">
                          <span className="font-bold text-slate-500 uppercase">Loaded: {recipients.length} donors total</span>
                          <button onClick={() => { setRecipients([]); setSheetMapping(null); }} className="text-slate-400 hover:text-red-500 transition-colors">
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                        <div className="max-h-64 overflow-y-auto border-x border-b border-slate-200 rounded-b-xl divide-y divide-slate-100">
                          {recipients.slice(0, 10).map((r, i) => (
                            <div key={i} className="px-4 py-2.5 text-xs flex items-center justify-between gap-4">
                              <div className="space-y-0.5 flex-1 min-w-0">
                                <p className="font-bold text-slate-800 flex items-center gap-1.5 truncate">
                                  <span className="text-slate-400 font-mono font-medium">#{i+1}</span>
                                  {r.name}
                                </p>
                                {r.attachment ? (
                                  <p className="text-[10px] text-green-700 bg-green-50 px-1.5 py-0.5 rounded font-mono truncate inline-block max-w-full" title={r.attachment}>
                                    📎 PDF: {r.attachment}
                                  </p>
                                ) : (
                                  <span className="text-[10px] text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded font-mono">
                                    ⚠️ No attachment link found
                                  </span>
                                )}
                              </div>
                              <span className="font-mono text-slate-500 flex-shrink-0">{r.email}</span>
                            </div>
                          ))}
                          {recipients.length > 10 && (
                            <div className="px-4 py-2 bg-slate-50 text-[10px] text-slate-400 text-center font-bold uppercase tracking-wider">
                              + {recipients.length - 10} more recipients
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </motion.div>
              )}

              {activeTab === 'template' && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  className="space-y-6"
                >
                  <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
                    <h2 className="font-semibold text-lg flex items-center gap-2 mb-6">
                      <FileText className="w-5 h-5 text-[#E11D48]" />
                      Email Content
                    </h2>

                    <div className="space-y-4">
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium text-slate-700">From Name</label>
                        <input 
                          value={template.fromName}
                          onChange={e => setTemplate({...template, fromName: e.target.value})}
                          className="w-full px-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium text-slate-700">Reply-To Address</label>
                        <input 
                          value={template.replyTo}
                          onChange={e => setTemplate({...template, replyTo: e.target.value})}
                          className="w-full px-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all"
                          placeholder="e.g. fundraising@cuddlesfoundation.com"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium text-slate-700">Subject</label>
                        <input 
                          value={template.subject}
                          onChange={e => setTemplate({...template, subject: e.target.value})}
                          className="w-full px-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all font-semibold"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium text-slate-700">Body</label>
                        <div className="relative">
                          <textarea 
                            value={template.body}
                            onChange={e => setTemplate({...template, body: e.target.value})}
                            className="w-full h-80 px-4 py-3 bg-slate-50 border border-slate-200 rounded-lg focus:ring-2 focus:ring-[#E11D48] outline-none transition-all text-sm leading-relaxed"
                          />
                          <div className="absolute top-2 right-2 flex gap-1">
                            <span className="bg-slate-200 text-slate-600 px-2 py-0.5 rounded text-[10px] font-bold">Variable: {"{{Name}}"}</span>
                          </div>
                        </div>
                      </div>

                      <div className="pt-4">
                        <label className="text-sm font-medium text-slate-700 block mb-2">Introduction Deck (Attachment)</label>
                        <div className="flex items-center gap-3">
                          <button 
                            onClick={() => document.getElementById('att-upload')?.click()}
                            className="flex items-center gap-2 px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-sm font-medium transition-all"
                          >
                            <Upload className="w-4 h-4" />
                            {attachment ? attachment.name : 'Attach Introduction Deck'}
                          </button>
                          {attachment && (
                            <button onClick={() => setAttachment(null)} className="text-red-500 hover:bg-red-50 p-2 rounded-lg transition-all">
                              <Trash2 className="w-5 h-5" />
                            </button>
                          )}
                          <input id="att-upload" type="file" className="hidden" onChange={e => setAttachment(e.target.files?.[0] || null)} />
                        </div>
                      </div>
                    </div>
                  </div>
                </motion.div>
              )}

              {activeTab === 'run' && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  className="space-y-6"
                >
                  <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-8 text-center">
                    {!jobId ? (
                      <div className="py-12">
                         <div className="w-20 h-20 bg-rose-50 text-[#E11D48] rounded-full flex items-center justify-center mx-auto mb-6">
                            <Send className="w-10 h-10 ml-1" />
                         </div>
                         <h3 className="text-2xl font-bold mb-2">Ready to Launch?</h3>
                         <p className="text-slate-500 mb-8 max-w-sm mx-auto text-sm leading-relaxed">
                            We will send emails to the active batch of <strong>{recipients.length > 0 ? Math.min(recipients.length - Math.max(0, batchStart - 1), batchLimit) : '0'}</strong> selected donors (Rows {batchStart} to {Math.min(recipients.length, batchStart + batchLimit - 1)} out of {recipients.length} total) using the "{template.fromName}" identity.
                         </p>
                         <button 
                          disabled={isSending}
                          onClick={startCampaign}
                          className="inline-flex items-center gap-2 px-8 py-3 bg-[#E11D48] text-white rounded-xl font-bold shadow-lg shadow-rose-200 hover:bg-rose-600 transition-all disabled:opacity-50 disabled:shadow-none cursor-pointer"
                         >
                            {isSending ? <Loader2 className="w-5 h-5 animate-spin" /> : <ChevronRight className="w-5 h-5" />}
                            Start Campaign Now
                         </button>
                         {recipients.length === 0 && (
                           <div 
                            onClick={() => setActiveTab('setup')}
                            className="mt-6 flex items-center justify-center gap-2 text-rose-500 font-bold text-xs uppercase cursor-pointer hover:bg-rose-50 py-2 rounded-lg transition-all"
                           >
                             <AlertCircle className="w-4 h-4" />
                             Upload a donor list in Settings to begin
                           </div>
                         )}
                      </div>
                    ) : (
                      <div className="py-6">
                        <div className="mb-8">
                          <div className="flex justify-between items-end mb-2">
                             <h3 className="text-xl font-bold">Campaign Status</h3>
                             <span className="text-sm font-bold text-[#E11D48]">{progress}%</span>
                          </div>
                          <div className="h-4 w-full bg-slate-100 rounded-full overflow-hidden border border-slate-200 p-0.5">
                             <motion.div 
                               initial={{ width: 0 }}
                               animate={{ width: `${progress}%` }}
                               className="h-full bg-[#E11D48] rounded-full shadow-[0_0_8px_rgba(225,29,72,0.3)]"
                             />
                          </div>
                        </div>

                        <div className="grid grid-cols-3 gap-4 mb-4">
                          <div className="bg-slate-50 p-4 rounded-xl border border-slate-100">
                            <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1">Total</p>
                            <p className="text-2xl font-bold">{status?.total || recipients.length}</p>
                          </div>
                          <div className="bg-emerald-50 p-4 rounded-xl border border-emerald-100">
                            <p className="text-[10px] font-bold text-emerald-600 uppercase tracking-widest mb-1">Sent</p>
                            <p className="text-2xl font-bold text-emerald-700">{status?.sent || 0}</p>
                          </div>
                          <div className="bg-rose-50 p-4 rounded-xl border border-rose-100">
                            <p className="text-[10px] font-bold text-rose-600 uppercase tracking-widest mb-1">Errors</p>
                            <p className="text-2xl font-bold text-rose-700">{status?.errors?.length || 0}</p>
                          </div>
                        </div>

                        {status?.lastSentEmail && (
                          <div className="mb-8 p-3 bg-slate-50 border border-slate-100 rounded-xl flex items-center justify-center gap-2">
                            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">Last Sent:</span>
                            <span className="text-xs font-mono text-slate-600 truncate max-w-[200px]">{status.lastSentEmail}</span>
                          </div>
                        )}

                        {status?.status === 'running' && (
                          <div className="flex flex-col items-center gap-4">
                            {status?.pausedUntil && timeLeft ? (
                              <div className="flex flex-col items-center gap-2">
                                <div className="flex items-center justify-center gap-2 text-amber-600 font-bold bg-amber-50 px-6 py-3 rounded-2xl border border-amber-100 shadow-sm animate-pulse">
                                  <Loader2 className="w-5 h-5 animate-spin" />
                                  Account Cool-down: Resuming in {timeLeft}
                                </div>
                                <p className="text-[10px] text-amber-500 font-medium uppercase tracking-wider">
                                  Pausing for 5 mins after every 100 emails to prevent lockout
                                </p>
                              </div>
                            ) : (
                              <div className="flex items-center justify-center gap-2 text-[#E11D48] font-semibold animate-pulse">
                                <Loader2 className="w-4 h-4 animate-spin" />
                                Broadcasting emails...
                              </div>
                            )}
                            
                            <button 
                              onClick={async () => {
                                if (jobId) {
                                  try {
                                    await fetch(`/api/stop-campaign/${jobId}`, { method: 'POST' });
                                    setIsSending(false);
                                  } catch (err) {
                                    console.error("Failed to stop:", err);
                                  }
                                }
                              }}
                              className="px-4 py-1.5 bg-rose-50 text-rose-600 rounded-lg text-xs font-bold hover:bg-rose-100 transition-colors border border-rose-100 flex items-center gap-2"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                              STOP CAMPAIGN
                            </button>
                          </div>
                        )}

                        {status?.status === 'completed' && (
                          <div className="space-y-4">
                            <div className="flex items-center justify-center gap-2 text-emerald-600 bg-emerald-50 px-4 py-2 rounded-lg font-bold mx-auto w-fit">
                              <CheckCircle2 className="w-5 h-5" />
                              Campaign Finished
                            </div>
                            <button 
                              onClick={() => { 
                                setJobId(null); 
                                setStatus(null); 
                                localStorage.removeItem('cuddles_last_job_id');
                              }}
                              className="text-sm font-medium text-slate-400 hover:text-slate-600"
                            >
                              Reset Dashboard
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {status?.errors && status.errors.length > 0 && (
                    <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
                      <div className="bg-rose-50 px-6 py-3 border-b border-rose-100">
                        <h4 className="font-bold text-rose-700 text-sm">Failed Deliveries ({status.errors.length})</h4>
                      </div>
                      <div className="max-h-60 overflow-y-auto">
                        {status.errors.map((err, i) => (
                          <div key={i} className="px-6 py-3 text-xs border-b border-slate-100 flex items-center justify-between">
                            <span className="font-mono text-slate-500">{err.email}</span>
                            <span className="text-[10px] font-bold text-rose-500 bg-rose-50 px-2 py-0.5 rounded uppercase">{err.error}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Right Column (Instructions/Summary) */}
          <div className="space-y-6">
            <div className="bg-slate-900 text-white rounded-2xl p-6 shadow-xl shadow-slate-200 relative overflow-hidden">
              <div className="absolute -top-10 -right-10 w-24 h-24 bg-white/5 rounded-full blur-2xl" />
              <h3 className="font-bold text-white mb-4 flex items-center gap-2 italic">
                Cuddles Mission Control
              </h3>
              <ul className="space-y-4 text-sm text-slate-300">
                <li className="flex gap-3">
                  <div className={cn("w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 text-[10px] font-bold", 
                    smtp.pass ? "bg-emerald-500 text-white" : "bg-white/10 text-white/40")}>
                    {smtp.pass ? <CheckCircle2 className="w-3 h-3" /> : "1"}
                  </div>
                  <div>
                    <p className="font-bold text-white">Connect SMTP</p>
                    <p className="text-xs opacity-70">Enter your Cuddles foundation email/alias and app password.</p>
                  </div>
                </li>
                <li className="flex gap-3">
                  <div className={cn("w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 text-[10px] font-bold", 
                    recipients.length > 0 ? "bg-emerald-500 text-white" : "bg-white/10 text-white/40")}>
                    {recipients.length > 0 ? <CheckCircle2 className="w-3 h-3" /> : "2"}
                  </div>
                  <div>
                    <p className="font-bold text-white">Import Google Sheet</p>
                    <p className="text-xs opacity-70">Load donors directly. Supports dynamic Google Drive PDFs as inline attachments.</p>
                  </div>
                </li>
                <li className="flex gap-3">
                  <div className={cn("w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 text-[10px] font-bold", 
                    recipients.length > 0 ? "bg-emerald-500 text-white" : "bg-white/10 text-white/40")}>
                    {recipients.length > 0 ? <CheckCircle2 className="w-3 h-3" /> : "3"}
                  </div>
                  <div>
                    <p className="font-bold text-white">Define Batch limits</p>
                    <p className="text-xs opacity-70">Control donor ranges to split campaigns across multiple SMTP mailboxes manually.</p>
                  </div>
                </li>
              </ul>
            </div>

            <div className="bg-white rounded-2xl p-6 border border-slate-200">
               <h4 className="text-sm font-bold mb-4 flex items-center gap-2">
                 <AlertCircle className="w-4 h-4 text-rose-500" />
                 Gmail Requirements
               </h4>
               <div className="space-y-3">
                  <p className="text-xs leading-relaxed text-slate-600">
                    To send emails via Gmail (like give@cuddlesfoundation.com), you <strong>MUST</strong> use an App Password.
                  </p>
                  <div className="space-y-2">
                    <div className="flex items-start gap-2 text-xs">
                      <div className="w-4 h-4 rounded bg-slate-100 flex items-center justify-center text-[10px] font-bold flex-shrink-0">1</div>
                      <span>Enable <strong>2-Step Verification</strong> in your Google Account.</span>
                    </div>
                    <div className="flex items-start gap-2 text-xs">
                      <div className="w-4 h-4 rounded bg-slate-100 flex items-center justify-center text-[10px] font-bold flex-shrink-0">2</div>
                      <span>Go to "App Passwords" and generate one for "Mail".</span>
                    </div>
                  </div>
                  <a 
                    href="https://myaccount.google.com/apppasswords" 
                    target="_blank" 
                    className="flex items-center justify-between p-3 bg-rose-50 border border-rose-100 rounded-lg text-xs font-bold text-rose-700 hover:bg-rose-100 transition-all mt-2"
                  >
                    Generate App Password
                    <ChevronRight className="w-4 h-4" />
                  </a>
               </div>
            </div>

            <div className="bg-emerald-50 text-emerald-800 rounded-2xl p-6 border border-emerald-100">
               <h4 className="text-xs font-bold uppercase tracking-widest mb-2 flex items-center gap-2">
                 <Monitor className="w-3.5 h-3.5" />
                 Best Practices & Limits
               </h4>
               <ul className="text-[11px] space-y-2 list-disc pl-3">
                  <li><strong>Human Pattern:</strong> We pause for 5 mins after every 100 emails & use random delays.</li>
                  <li><strong>Safety First:</strong> For your account's health, keep daily total under <strong>500 emails</strong>.</li>
                  <li><strong>No Dual Logins:</strong> Do not use this account in Gmail while a campaign is running.</li>
                  <li><strong>Bounce Checking:</strong> Check your Gmail inbox for delivery errors after the campaign.</li>
               </ul>
            </div>
          </div>
        </div>
      </main>

      {/* Floating Status (Mobile-ish) */}
      <AnimatePresence>
        {isSending && status && status.total > 0 && (
          <motion.div 
            initial={{ y: 100 }}
            animate={{ y: 0 }}
            exit={{ y: 100 }}
            className="fixed bottom-6 left-1/2 -translate-x-1/2 bg-slate-900 text-white px-6 py-4 rounded-full shadow-2xl z-50 flex items-center gap-4"
          >
             <div className="w-8 h-8 rounded-full border-2 border-[#E11D48] border-t-transparent animate-spin" />
             <div className="text-sm font-bold flex flex-col">
               <span>Campaign In Progress: {status?.sent || 0} / {status?.total || 0}</span>
               {status?.errors && status.errors.length > 0 && (
                 <span className="text-rose-400 text-[10px]">Failures: {status.errors.length}</span>
               )}
             </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Custom Alerts */}
      <AnimatePresence>
        {alertState && (
          <motion.div
            initial={{ opacity: 0, y: -50, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            className="fixed top-20 right-6 z-50 max-w-sm w-full bg-white rounded-xl shadow-2xl border border-slate-100 p-4 flex items-start gap-3"
          >
            {alertState.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-500 flex-shrink-0" />
            ) : alertState.type === 'error' ? (
              <XCircle className="w-5 h-5 text-rose-500 flex-shrink-0" />
            ) : (
              <AlertCircle className="w-5 h-5 text-sky-500 flex-shrink-0" />
            )}
            <div className="flex-1">
              <p className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                {alertState.type === 'success' ? 'Success' : alertState.type === 'error' ? 'Warning / Error' : 'Notification'}
              </p>
              <p className="text-xs text-slate-600 mt-1 leading-relaxed">{alertState.message}</p>
            </div>
            <button 
              onClick={() => setAlertState(null)} 
              className="text-slate-400 hover:text-slate-600 text-xs font-bold bg-slate-50 hover:bg-slate-100 px-1.5 py-0.5 rounded transition-all"
            >
              ✕
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Custom Confirm Modal */}
      <AnimatePresence>
        {confirmState && (
          <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-md w-full p-6 text-center space-y-4"
            >
              <div className="w-12 h-12 bg-rose-50 text-[#E11D48] rounded-full flex items-center justify-center mx-auto">
                <Send className="w-6 h-6 ml-0.5" />
              </div>
              <h3 className="text-lg font-bold text-slate-900">Confirm Launch</h3>
              <p className="text-sm text-slate-500 leading-relaxed">
                {confirmState.message}
              </p>
              <div className="flex gap-3 pt-2">
                <button
                  onClick={() => setConfirmState(null)}
                  className="flex-1 px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold transition-all"
                >
                  Cancel
                </button>
                <button
                  onClick={confirmState.onConfirm}
                  className="flex-1 px-4 py-2.5 bg-[#E11D48] hover:bg-rose-600 text-white rounded-xl text-xs font-bold transition-all shadow-md shadow-rose-100"
                >
                  Confirm & Launch
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
