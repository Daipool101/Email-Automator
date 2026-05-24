import express from "express";
import { createServer as createViteServer } from "vite";
import nodemailer from "nodemailer";
import multer from "multer";
import path from "path";
import fs from "fs";
import dns from "dns";
import Papa from "papaparse";

// Fix for Render ENETUNREACH errors - force IPv4 first
dns.setDefaultResultOrder('ipv4first');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Memory storage for jobs
interface JobStatus {
  total: number;
  sent: number;
  errors: Array<{ email: string; error: string }>;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  pausedUntil: number | null;
  lastSentEmail: string | null;
}

const jobs = new Map<string, JobStatus>();

const storage = multer.memoryStorage();
const upload = multer({ storage });

app.use(express.json({ limit: '100mb' }));

// Helper to extract Spreadsheet ID from Google Sheet URL
function extractSpreadsheetId(url: string): string | null {
  if (!url || typeof url !== 'string') return null;
  const match = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : null;
}

// Helper to extract Google Drive File ID from link or raw ID
function extractFileId(url: string): string | null {
  if (!url || typeof url !== 'string') return null;
  
  const match1 = url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (match1) return match1[1];
  
  const match2 = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (match2) return match2[1];
  
  const docIdPattern = /^[a-zA-Z0-9_-]{33,45}$/;
  if (docIdPattern.test(url.trim())) {
    return url.trim();
  }
  
  return null;
}

// Helper to download a public Google Drive file
async function fetchGoogleDriveFile(fileId: string): Promise<{ buffer: Buffer; contentType: string; filename: string | null } | null> {
  const directUrl = `https://docs.google.com/uc?export=download&id=${fileId}`;
  try {
    const res = await fetch(directUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
      }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const contentType = res.headers.get("content-type") || "application/pdf";

    // Extract original filename from Content-Disposition header if available
    let filename: string | null = null;
    const contentDisposition = res.headers.get("content-disposition");
    if (contentDisposition) {
      // Look for filename*=UTF-8''Form10BE.pdf first
      const utf8Match = contentDisposition.match(/filename\*=utf-8''([^"';\n\r]+)/i);
      if (utf8Match && utf8Match[1]) {
        filename = decodeURIComponent(utf8Match[1].trim());
      } else {
        // Fallback to filename="Form10BE.pdf" or filename=Form10BE.pdf
        const simpleMatch = contentDisposition.match(/filename=["']?([^"';\n\r]+)["']?/i);
        if (simpleMatch && simpleMatch[1]) {
          filename = decodeURIComponent(simpleMatch[1].trim());
        }
      }
    }

    return { buffer, contentType, filename };
  } catch (e: any) {
    console.error(`Error downloading Google Drive file ID ${fileId}:`, e.message);
    return null;
  }
}

// Logger middleware
app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);
  next();
});

// API route to fetch & parse a public Google Sheet
app.post("/api/fetch-sheet", async (req, res) => {
  const { url } = req.body;
  if (!url) {
    return res.status(400).json({ error: "Missing Google Sheet URL" });
  }

  const spreadsheetId = extractSpreadsheetId(url);
  if (!spreadsheetId) {
    return res.status(400).json({ error: "Invalid Google Sheet URL. Could not extract Spreadsheet ID." });
  }

  try {
    const csvUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv`;
    const response = await fetch(csvUrl);
    
    if (!response.ok) {
      throw new Error(`Failed to fetch sheet. Check if Sheet is shared as "Anyone with link can view".`);
    }

    const csvText = await response.text();
    const parsedData = Papa.parse(csvText, {
      header: true,
      skipEmptyLines: true,
    });

    let nameColumn = "name";
    let emailColumn = "email";
    let attachmentColumn = "attachment";

    const recipients = parsedData.data.map((row: any) => {
      const keys = Object.keys(row);
      const nameKey = keys.find(k => k.trim().toLowerCase().includes('name')) || 'name';
      const emailKey = keys.find(k => k.trim().toLowerCase().includes('email') || k.trim().toLowerCase().includes('mail')) || 'email';
      const attachmentKey = keys.find(k => k.trim().toLowerCase().includes('attachment') || k.trim().toLowerCase().includes('link') || k.trim().toLowerCase().includes('drive') || k.trim().toLowerCase().includes('doc') || k.trim().toLowerCase().includes('pdf') || k.trim().toLowerCase().includes('url')) || 'attachment';

      nameColumn = nameKey;
      emailColumn = emailKey;
      attachmentColumn = attachmentKey;

      const cleanEmail = (raw: string) => {
        if (!raw) return '';
        const match = raw.match(/([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+\.[a-zA-Z0-9_-]+)/);
        return match ? match[1] : raw.trim();
      };

      return {
        name: String(row[nameKey] || '').trim(),
        email: cleanEmail(String(row[emailKey] || '')),
        attachment: String(row[attachmentKey] || '').trim()
      };
    }).filter(r => r.name && r.email && r.email.includes('@'));

    console.log(`Successfully fetched Google Sheet. Found ${recipients.length} valid recipient(s). Mapped headers - Name: ${nameColumn}, Email: ${emailColumn}, Attachment: ${attachmentColumn}`);
    res.json({ 
      recipients,
      mapping: {
        nameColumn,
        emailColumn,
        attachmentColumn
      }
    });
  } catch (err: any) {
    console.error("Fetch Sheet error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// API route to stop a campaign
app.post("/api/stop-campaign/:jobId", (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);
  if (job) {
    job.status = 'stopped';
    jobs.set(jobId, job);
    console.log(`Job ${jobId} was manually stopped`);
    return res.json({ success: true });
  }
  res.status(404).json({ error: "Job not found" });
});

// API route to start sending
app.post("/api/send-emails", upload.single('attachment'), async (req, res) => {
  try {
    console.log("Received send-emails request");
    
    if (!req.body.data) {
      console.error("Missing data field in request body");
      return res.status(400).json({ error: "Missing campaign data" });
    }

    const payload = JSON.parse(req.body.data);
    const { smtpConfig, recipients, template, sendingSpeed } = payload;
    const staticAttachment = req.file;

    console.log(`Starting campaign for ${recipients.length} recipients using speed profile: ${sendingSpeed || 'balanced'}`);
    
    const jobId = Math.random().toString(36).substring(7);
    jobs.set(jobId, {
      total: recipients.length,
      sent: 0,
      errors: [],
      status: 'running',
      pausedUntil: null,
      lastSentEmail: null
    });

    // Map speed profile to specific delays and connection counts
    let delayMin = 800;
    let delayMax = 1200;
    let maxConnections = 3;
    let emailsPerBatchLimit = 100;
    let pauseDuration = 3 * 60 * 1000; // 3 minutes pause between batches

    if (sendingSpeed === 'fast') {
      // High speed, great for robust business relays or Amazon SES
      delayMin = 150;
      delayMax = 350;
      maxConnections = 5;
      emailsPerBatchLimit = 200;
      pauseDuration = 2 * 60 * 1000; // 2 minutes pause
    } else if (sendingSpeed === 'safety') {
      // Conservative, slow pacing, best for personal accounts sensitive to spam triggers
      delayMin = 3000;
      delayMax = 5000;
      maxConnections = 1;
      emailsPerBatchLimit = 50;
      pauseDuration = 5 * 60 * 1000; // 5 minutes pause
    } else {
      // Balanced (default) - ~1s delay, excellent for standard Google Workspace
      delayMin = 800;
      delayMax = 1200;
      maxConnections = 3;
      emailsPerBatchLimit = 100;
      pauseDuration = 3 * 60 * 1000; // 3 minutes pause
    }

    const transporter = nodemailer.createTransport({
      pool: true, // Enable SMTP pooling to reuse connections! Eliminates connection handshake delay per email!
      maxConnections: maxConnections,
      maxMessages: 150,
      host: smtpConfig.host,
      port: parseInt(smtpConfig.port),
      secure: smtpConfig.port === "465",
      auth: {
        user: smtpConfig.user,
        pass: smtpConfig.pass,
      },
      family: 4,
      lookup: (hostname: string, options: any, callback: any) => {
        dns.lookup(hostname, { family: 4 }, callback);
      },
      connectionTimeout: 45000,
      greetingTimeout: 45000,
      socketTimeout: 60000,
    } as any);

    // Background sending process with high performance parallel workers
    (async () => {
      console.log(`Job ${jobId} started in background`);
      const job = jobs.get(jobId)!;
      
      const activeSpeed = sendingSpeed || 'balanced';
      let concurrency = 3;
      if (activeSpeed === 'fast') {
        concurrency = 6; // Robust concurrent processing with pooled connections
      } else if (activeSpeed === 'safety') {
        concurrency = 1; // Strict serial dispatching
      }
      
      let nextIndex = 0;
      let batchSentCount = 0;
      let isPaused = false;
      let pausePromise: Promise<void> | null = null;
      let resolvePause: (() => void) | null = null;

      const runWorker = async (workerId: number) => {
        console.log(`Job ${jobId}: Worker ${workerId} worker-thread launched.`);
        while (true) {
          // Check if job was stopped or removed
          const currentJob = jobs.get(jobId);
          if (!currentJob || currentJob.status === 'stopped' || currentJob.status === 'completed' || currentJob.status === 'failed') {
            break;
          }

          // If Campaign is currently in a batch-wise cool down pause, wait
          if (isPaused && pausePromise) {
            await pausePromise;
            continue; // Re-evaluate stop check and next indices after wakeup
          }

          // Grab next index sequentially
          if (nextIndex >= recipients.length) {
            break;
          }
          const index = nextIndex++;
          const recipient = recipients[index];

          try {
            const body = template.body.replace(/{{Name}}/g, recipient.name);
            let emailAttachments: any[] = [];
            
            // Download Google Drive attachment dynamically if present
            if (recipient.attachment) {
              const fileId = extractFileId(recipient.attachment);
              if (fileId) {
                console.log(`Job ${jobId} (Worker ${workerId}): Fetching Google Drive file ID: ${fileId} for ${recipient.name}`);
                const fileData = await fetchGoogleDriveFile(fileId);
                if (fileData) {
                  let filename = fileData.filename;
                  if (!filename || filename.toLowerCase() === 'uc' || filename.trim() === '') {
                    const sanitizedName = recipient.name.replace(/[^a-zA-Z0-9\s-]/g, "").replace(/\s+/g, "_");
                    filename = `Form10BE_${sanitizedName}.pdf`;
                  }

                  emailAttachments.push({
                    filename,
                    content: fileData.buffer,
                    contentType: fileData.contentType
                  });
                  console.log(`Job ${jobId} (Worker ${workerId}): Dynamic PDF attachment added. Name: ${filename}`);
                } else {
                  throw new Error(`Could not access or download Google Drive attachment link.`);
                }
              }
            }

            // If a static workspace file was also attached to the core template
            if (staticAttachment) {
              emailAttachments.push({
                filename: staticAttachment.originalname,
                content: staticAttachment.buffer
              });
            }
            
            await transporter.sendMail({
              from: `"${template.fromName}" <${smtpConfig.user}>`,
              to: recipient.email,
              replyTo: template.replyTo,
              subject: template.subject,
              text: body.replace(/<[^>]*>?/gm, ''), // Plain text fallback
              html: body,
              attachments: emailAttachments
            });
            
            const freshJob = jobs.get(jobId);
            if (freshJob) {
              freshJob.sent++;
              batchSentCount++;
              freshJob.lastSentEmail = recipient.email;
              jobs.set(jobId, { ...freshJob });
              console.log(`Job ${jobId} (Worker ${workerId}): Sent to ${recipient.email} (${freshJob.sent}/${freshJob.total})`);
            }
          } catch (err: any) {
            console.error(`Job ${jobId} (Worker ${workerId}): Error sending to ${recipient.email}:`, err.message);
            const freshJob = jobs.get(jobId);
            if (freshJob) {
              freshJob.errors.push({ email: recipient.email, error: err.message });
              jobs.set(jobId, { ...freshJob });
            }
          }

          // Check if we reached the batch limit and must trigger a global cooldown pause
          if (batchSentCount >= emailsPerBatchLimit && !isPaused && nextIndex < recipients.length) {
            isPaused = true;
            pausePromise = new Promise<void>((resolve) => {
              resolvePause = resolve;
            });
            const freshJob = jobs.get(jobId);
            if (freshJob) {
              freshJob.pausedUntil = Date.now() + pauseDuration;
              jobs.set(jobId, { ...freshJob });
            }
            console.log(`Job ${jobId}: ${emailsPerBatchLimit} emails reached. Pausing progress for ${pauseDuration / 60000} minutes...`);
            
            setTimeout(() => {
              isPaused = false;
              const freshJob = jobs.get(jobId);
              if (freshJob) {
                freshJob.pausedUntil = null;
                batchSentCount = 0;
                jobs.set(jobId, { ...freshJob });
              }
              if (resolvePause) {
                resolvePause();
                resolvePause = null;
                pausePromise = null;
              }
              console.log(`Job ${jobId}: Resuming campaign operations after batch sleep duration.`);
            }, pauseDuration);
          }

          // Adaptive jitter delay between worker dispatches to prevent anti-spam triggerings
          const delay = delayMin + Math.random() * (delayMax - delayMin);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
        console.log(`Job ${jobId}: Worker ${workerId} finished.`);
      };

      // Create and launch the worker threads simultaneously
      const workerPromises = [];
      for (let w = 0; w < concurrency; w++) {
        workerPromises.push(runWorker(w));
      }
      await Promise.all(workerPromises);

      console.log(`Job ${jobId} finished background execution`);
      const finalJob = jobs.get(jobId);
      if (finalJob && finalJob.status === 'running') {
        finalJob.status = 'completed';
        jobs.set(jobId, { ...finalJob });
      }
    })();

    res.json({ jobId });
  } catch (error: any) {
    console.error("Critical error in /api/send-emails:", error);
    res.status(500).json({ error: error.message || "Internal server error" });
  }
});

// Status endpoint
app.get("/api/job-status/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found" });
  res.json(job);
});

// Test connection endpoint
app.post("/api/test-connection", async (req, res) => {
  const { smtpConfig } = req.body;
  
  const transporter = nodemailer.createTransport({
    host: smtpConfig.host,
    port: parseInt(smtpConfig.port),
    secure: smtpConfig.port === "465",
    auth: {
      user: smtpConfig.user,
      pass: smtpConfig.pass,
    },
    family: 4,
    lookup: (hostname: string, options: any, callback: any) => {
      dns.lookup(hostname, { family: 4 }, callback);
    },
    connectionTimeout: 45000,
    greetingTimeout: 45000,
    socketTimeout: 60000,
  } as any);

  try {
    await transporter.verify();
    console.log("SMTP Connection verified for:", smtpConfig.user);
    res.json({ success: true });
  } catch (err: any) {
    console.error("SMTP Connection failed:", err.message);
    res.status(401).json({ success: false, error: err.message });
  }
});

async function startServer() {
  const isProd = process.env.NODE_ENV === "production" || process.env.RENDER === "true";
  
  if (!isProd) {
    console.log("Starting in DEVELOPMENT mode");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    console.log("Starting in PRODUCTION mode");
    const distPath = path.join(process.cwd(), 'dist');
    
    if (!fs.existsSync(distPath)) {
      console.warn("WARNING: 'dist' folder not found! Build might have failed.");
    }

    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();

