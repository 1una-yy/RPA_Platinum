import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import puppeteer from 'puppeteer';
import cron from 'node-cron';
import nodemailer from 'nodemailer';
import { createObjectCsvWriter } from 'csv-writer';
import crypto from 'crypto';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MASTER_KEY = process.env.MASTER_KEY || 'dev_master_key_change_me';
function aesEncrypt(plain) {
  const iv = crypto.randomBytes(12);
  const key = crypto.createHash('sha256').update(MASTER_KEY).digest();
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}
function aesDecrypt(b64) {
  const raw = Buffer.from(b64, 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const enc = raw.subarray(28);
  const key = crypto.createHash('sha256').update(MASTER_KEY).digest();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const dec = Buffer.concat([decipher.update(enc), decipher.final()]);
  return dec.toString('utf8');
}

process.on('uncaughtException', (e) => {
  console.error('[uncaughtException]', e);
});
process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection]', e);
});

// ---------- 基本設定 ----------
const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DATABASE_PATH || './data/rpa.db';
const DATA_DIR = path.resolve(__dirname, 'data');
const EXPORT_DIR = path.resolve(__dirname, 'exports');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(EXPORT_DIR, { recursive: true });

// ---------- 資料庫 ----------
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

// 建表（第一次啟動會自動建）
db.exec(`
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE,
    password_hash TEXT,
    role TEXT DEFAULT 'admin',
    created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS scripts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'json', 
    content TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    script_id INTEGER NOT NULL,
    cron_expr TEXT,     
    enabled INTEGER DEFAULT 0,
    timeout_ms INTEGER DEFAULT 600000, -- 10 min
    retries INTEGER DEFAULT 2,
    notify_on_success INTEGER DEFAULT 0,
    notify_on_error INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (script_id) REFERENCES scripts(id)
);

CREATE TABLE IF NOT EXISTS executions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    status TEXT NOT NULL, -- success / error
    started_at TEXT DEFAULT (datetime('now')),
    finished_at TEXT,
    error_message TEXT,
    rows_count INTEGER DEFAULT 0,
    artifact_path TEXT,
    FOREIGN KEY (task_id) REFERENCES tasks(id)
);

CREATE TABLE IF NOT EXISTS records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    data_json TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (task_id) REFERENCES tasks(id)
);

CREATE TABLE IF NOT EXISTS monitors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    selector TEXT,         
    compare_mode TEXT DEFAULT 'text',
    last_fingerprint TEXT,
    cron_expr TEXT,
    enabled INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    kind TEXT DEFAULT 'web',      
    json_path TEXT                
);

CREATE TABLE IF NOT EXISTS credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,  
    username_enc TEXT NOT NULL,
    password_enc TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
);
`);

// ---------- 寄信 ----------
let transporter;

if ((process.env.MAIL_AUTH || 'oauth2') === 'app') {
  transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASSWORD
    }
  });
} else {
  transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      type: 'OAuth2',
      user: process.env.GMAIL_USER,
      clientId: process.env.GMAIL_CLIENT_ID,
      clientSecret: process.env.GMAIL_CLIENT_SECRET,
      refreshToken: process.env.GMAIL_REFRESH_TOKEN,
      accessToken: process.env.GMAIL_ACCESS_TOKEN || undefined
    }
  });
}

async function sendMail({ to, subject, html, attachments = [] }) {
  const from = process.env.MAIL_FROM || process.env.GMAIL_USER;
  const info = await transporter.sendMail({ from, to, subject, html, attachments });
  return info;
}

function htmlToText(html = '') {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function sendSms({ subject, text }) {
  if ((process.env.SMS_ENABLED || 'false') !== 'true') return { skipped: true };

  const to = process.env.SMS_TO;
  if (!to) throw new Error('SMS_TO is required when SMS_ENABLED=true');

  const body = `[RPA] ${subject}\n${String(text || '').slice(0, 1000)}`;
  const provider = (process.env.SMS_PROVIDER || 'webhook').toLowerCase();

  if (provider === 'twilio') {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    const from = process.env.TWILIO_FROM_NUMBER;
    const serviceSid = process.env.TWILIO_MESSAGING_SERVICE_SID;
    if (!sid || !token || (!from && !serviceSid)) {
      throw new Error('Twilio SMS requires TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER or TWILIO_MESSAGING_SERVICE_SID');
    }

    const params = new URLSearchParams({ To: to, Body: body });
    if (serviceSid) params.set('MessagingServiceSid', serviceSid);
    else params.set('From', from);

    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params
    });
    if (!resp.ok) throw new Error(`Twilio SMS failed: ${resp.status} ${await resp.text()}`);
    return resp.json();
  }

  const webhookUrl = process.env.SMS_WEBHOOK_URL;
  if (!webhookUrl) throw new Error('SMS_WEBHOOK_URL is required when SMS_PROVIDER=webhook');

  const resp = await fetch(webhookUrl, {
    method: process.env.SMS_WEBHOOK_METHOD || 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to, subject, message: body })
  });
  if (!resp.ok) throw new Error(`SMS webhook failed: ${resp.status} ${await resp.text()}`);
  return { ok: true };
}

async function sendAlert({ to, subject, html, text, attachments = [] }) {
  const messageText = text || htmlToText(html);
  const results = {};
  results.mail = await sendMail({ to, subject, html, attachments });
  try {
    results.sms = await sendSms({ subject, text: messageText });
  } catch (e) {
    console.error('[sms]', e);
    results.sms = { ok: false, error: String(e.message || e) };
  }
  return results;
}

// ---------- Puppeteer Runner ----------
const _sleep = (ms) => new Promise(res => setTimeout(res, ms)); // polyfill 用

async function runJsonScript(page, steps, ctx = {}) {
  for (const raw of steps) {
    // 允許 steps 裡混入字串或物件
    const step = typeof raw === 'string' ? JSON.parse(raw) : raw;

    // 1) 標準化 type，避免 "wait\n" 之類變成 "waitn"
    const type = String(step.type || '')
      .toLowerCase()
      .trim()
      .replace(/\s+/g, ''); // e.g. "wait\n" -> "wait"

    if (type === 'goto') {
      await page.goto(step.url, {
        waitUntil: 'networkidle2',
        timeout: ctx.timeoutMs ?? 600000
      });
    }

    // 2) 小寫比對：waitForSelector => waitforselector
    else if (type === 'waitforselector') {
      await page.waitForSelector(step.selector, {
        timeout: step.timeout ?? 20000
      });
    }

    else if (type === 'click') {
      if (step.selector) {
        await page.click(step.selector);
      } else if (step.x != null && step.y != null) {
        await page.mouse.click(step.x, step.y);
      } else {
        throw new Error('click step needs selector or (x,y)');
      }
    }

    else if (type === 'type') {
      // 3) 錄製器用 value；你也支援 text + 模板
      const text = step.value != null ? String(step.value) : template(step.text, ctx);
      if (!step.selector) throw new Error('type step needs selector');
      await page.focus(step.selector);
      await page.type(step.selector, text, { delay: step.delay ?? 20 });
    }

    // 4) 新增 wait：polyfill page.waitForTimeout（某些版本沒有）
    else if (type === 'wait') {
      const ms = Number(step.ms ?? step.milliseconds ?? step.time ?? 0);
      const delay = Number.isFinite(ms) && ms > 0 ? ms : 700;
      if (typeof page.waitForTimeout === 'function') {
        await page.waitForTimeout(delay);
      } else {
        await _sleep(delay);
      }
    }

    // 5) 新增 select：錄製器可能產生
    else if (type === 'select') {
      if (!step.selector) throw new Error('select step needs selector');
      await page.select(step.selector, String(step.value ?? ''));
    }

    else if (type === 'evaluate') {
      await page.evaluate(new Function(step.script));
    }

    else if (type === 'extract') {
      const rows = await page.$$eval(step.rowSelector || 'table tbody tr', (trs, fields) => {
        const toNumber = (s) => {
          if (s == null) return null;
          const n = Number(String(s).replace(/[^\d.\-]/g, ''));
          return Number.isNaN(n) ? null : n;
        };
        return Array.from(trs).map(tr => {
          const obj = {};
          for (const f of fields) {
            const el = f.selector ? tr.querySelector(f.selector) : null;
            let val = '';
            if (el) {
              if (f.attr) val = el.getAttribute(f.attr) || '';
              else val = el.textContent?.trim() || '';
            }
            if (f.transform === 'toNumber') val = toNumber(val);
            obj[f.name] = val;
          }
          return obj;
        });
      }, step.fields || []);
      ctx.__extracted = (ctx.__extracted || []).concat(rows);
    }

    else if (type === 'screenshot') {
      const file = step.path || path.join(EXPORT_DIR, `shot_${Date.now()}.png`);
      await page.screenshot({ path: file, fullPage: true });
      (ctx.__shots ||= []).push(file);
    }

    else {
      throw new Error(`Unsupported step type: ${type}`);
    }
  }
  return ctx;
}

function template(str, ctx) {
  if (!str) return '';
  return str.replace(/\{\{([^}]+)\}\}/g, (_, key) => {
    const v = key.split('.').reduce((acc, k) => (acc ? acc[k] : ''), ctx);
    return v ?? '';
  });
}

// ---------- 任務執行 ----------
async function runTask(taskId) {
  const getTask = db.prepare(`SELECT * FROM tasks WHERE id = ?`);
  const getScript = db.prepare(`SELECT * FROM scripts WHERE id = ?`);
  const insExec = db.prepare(`
    INSERT INTO executions (task_id, status, started_at) VALUES (?, 'running', datetime('now'))
  `);
  const updExecSuccess = db.prepare(`
    UPDATE executions SET status='success', finished_at=datetime('now'), rows_count=?, artifact_path=? WHERE id=?
  `);
  const updExecError = db.prepare(`
    UPDATE executions SET status='error', finished_at=datetime('now'), error_message=? WHERE id=?
  `);
  const insRecord = db.prepare(`INSERT INTO records (task_id, data_json) VALUES (?, ?)`);

  const task = getTask.get(taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);

  const script = getScript.get(task.script_id);
  if (!script) throw new Error(`Script ${task.script_id} not found`);

  const execId = insExec.run(taskId).lastInsertRowid;

  let browser;
  try {
    const launchOpt = {
        headless: (process.env.PUPPETEER_HEADLESS || 'true') === 'true',
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
        protocolTimeout: 120000
    };
    if (process.env.PUPPETEER_EXECUTABLE_PATH) {
        launchOpt.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
    }
    console.log('[RPA] launching with:', launchOpt);    browser = await puppeteer.launch(launchOpt);
    console.log('[RPA] browser launched');
    const page = await browser.newPage();
    console.log('[RPA] page created');
    await page.setDefaultTimeout(task.timeout_ms || 600000);
    if (script.type !== 'json') throw new Error('Only type=json is supported for now');

    const steps = JSON.parse(script.content);
    let cred = { username:'', password:'' };
    if (task.credential_name) {
        const row = db.prepare(`SELECT * FROM credentials WHERE name = ?`).get(task.credential_name);
        if (!row) throw new Error(`Credential not found: ${task.credential_name}`);
        cred = {
            username: aesDecrypt(row.username_enc),
            password: aesDecrypt(row.password_enc)
        };
    }
    const ctx = {
        timeoutMs: task.timeout_ms || 600000,
        cred
    };

    const resultCtx = await runJsonScript(page, steps, ctx);

    let rows = resultCtx.__extracted || [];
    let artifactPath = null;

    // records
    if (rows.length > 0) {
      for (const r of rows) {
        insRecord.run(taskId, JSON.stringify(r));
      }

      // CSV
      const fileBase = `task_${taskId}_${Date.now()}`;
      const csvPath = path.join(EXPORT_DIR, `${fileBase}.csv`);
      const csvWriter = createObjectCsvWriter({
        path: csvPath,
        header: Object.keys(rows[0]).map(k => ({ id: k, title: k }))
      });
      await csvWriter.writeRecords(rows);
      artifactPath = csvPath;
    }

    updExecSuccess.run(rows.length, artifactPath, execId);

    // 通知
    if (task.notify_on_success) {
      const to = process.env.MAIL_TO || process.env.GMAIL_USER;
      await sendAlert({
        to,
        subject: `✅ 任務成功：${task.name}`,
        html: `<p>任務 <b>${task.name}</b> 執行成功。擷取筆數：${rows.length}。</p>` +
              (artifactPath ? `<p>CSV：${path.basename(artifactPath)}</p>` : ''),
        attachments: artifactPath ? [{ filename: path.basename(artifactPath), path: artifactPath }] : []
      });
    }

    return { ok: true, execId, rows: rows.length, artifactPath };

    } catch (err) {
        const msg =
            (err && err.stack) ||
            (err && err.message) ||
            (() => { try { return JSON.stringify(err); } catch { return String(err); } })();

        updExecError.run(String(msg), execId);

        // 寄信fail
        const taskRow = db.prepare(`SELECT * FROM tasks WHERE id=?`).get(taskId);
        if (taskRow?.notify_on_error) {
            const to = process.env.MAIL_TO || process.env.GMAIL_USER;
            await sendAlert({
            to,
            subject: `❌ 任務失敗：${taskRow.name}`,
            html: `<p>任務 <b>${taskRow.name}</b> 失敗。</p><pre>${String(msg)}</pre>`
            }).catch(() => {});
        }
        return { ok: false, error: String(msg) };
    } finally {
        if (browser) await browser.close().catch(() => {});
    }
}

// ---------- 監控 ----------
async function runMonitor(monitorId) {
  const getMon = db.prepare(`SELECT * FROM monitors WHERE id = ?`);
  const updMon = db.prepare(`UPDATE monitors SET last_fingerprint = ?, updated_at=datetime('now') WHERE id = ?`);
  const mon = getMon.get(monitorId);
  if (!mon) throw new Error(`Monitor ${monitorId} not found`);

  // 小工具：從 JSON 走路徑取值，例如 "current_weather.temperature"
  const getByPath = (obj, path) => {
    if (!path) return obj;
    return path.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
  };

  let browser;
  try {
    // --- JSON monitor（直接打 API） ---
    if ((mon.kind || 'web') === 'json') {
      const resp = await fetch(mon.url, { method: 'GET' });
      if (!resp.ok) throw new Error(`Fetch failed: ${resp.status} ${resp.statusText}`);
      const json = await resp.json();
      const value = getByPath(json, mon.json_path); // 例如 "current_weather.temperature"
      let fingerprint;
      if (mon.compare_mode === 'number') {
        const n = Number(String(value).replace(/[^\d.\-]/g, ''));
        fingerprint = `num:${isNaN(n) ? 'NaN' : n}`;
      } else if (mon.compare_mode === 'hash') {
        const hash = crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
        fingerprint = `sha256:${hash}`;
      } else {
        fingerprint = `txt:${String(value)}`;
      }

      const changed = mon.last_fingerprint && mon.last_fingerprint !== fingerprint;
      await updMon.run(fingerprint, monitorId);

      if (changed) {
        const to = process.env.MAIL_TO || process.env.GMAIL_USER;
        await sendAlert({
          to,
          subject: `🔔 監控變化：${mon.name}`,
          html: `<p>監控<b>${mon.name}</b>偵測到變化。</p>
                 <p>URL：<code>${mon.url}</code></p>
                 <p>Path：<code>${mon.json_path || '(root)'}</code></p>
                 <p>Compare：${mon.compare_mode}</p>
                 <p>新值：<pre>${String(value)}</pre></p>`
        }).catch(()=>{});
      }
      return { ok: true, changed, fingerprint };
    }

    // --- Web monitor（用 Puppeteer 抓網頁） ---
    const launchOpt = {
      headless: (process.env.PUPPETEER_HEADLESS || 'true') === 'true',
      args: ['--no-sandbox','--disable-dev-shm-usage'],
      protocolTimeout: 120000
    };
    if (process.env.PUPPETEER_EXECUTABLE_PATH) launchOpt.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

    browser = await puppeteer.launch(launchOpt);
    const page = await browser.newPage();
    await page.goto(mon.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector(mon.selector, { timeout: 40000 }); // 時間久一點比較好抓動態der～

    const content = await page.$eval(mon.selector, el => el.innerText || el.textContent || '');
    let fingerprint;
    if (mon.compare_mode === 'hash') {
      const hash = crypto.createHash('sha256').update(content).digest('hex');
      fingerprint = `sha256:${hash}`;
    } else if (mon.compare_mode === 'number') {
      const n = Number((content || '').replace(/[^\d.\-]/g, ''));
      fingerprint = `num:${isNaN(n)?'NaN':n}`;
    } else {
      fingerprint = `txt:${content.trim()}`;
    }

    const changed = mon.last_fingerprint && mon.last_fingerprint !== fingerprint;
    await updMon.run(fingerprint, monitorId);

    if (changed) {
      const to = process.env.MAIL_TO || process.env.GMAIL_USER;
      await sendAlert({
        to,
        subject: `🔔 監控變化：${mon.name}`,
        html: `<p>監控<b>${mon.name}</b>偵測到變化。</p>
               <p>URL：<a href="${mon.url}">${mon.url}</a></p>
               <p>Selector：<code>${mon.selector}</code></p>
               <p>Compare：${mon.compare_mode}</p>`
      }).catch(() => {});
    }
    return { ok: true, changed, fingerprint };

  } catch (e) {
    const to = process.env.MAIL_TO || process.env.GMAIL_USER;
    await sendAlert({
      to,
      subject: `❌ 監控失敗：${mon?.name || monitorId}`,
      html: `<p>Monitor 執行失敗。</p><pre>${String(e.stack || e)}</pre>`
    }).catch(()=>{});
    return { ok: false, error: String(e) };
  } finally {
    if (browser) await browser.close().catch(()=>{});
  }
}

// ---------- 排程 ----------
function mountCronJobs() {
    // Tasks
    const tasks = db.prepare(`SELECT * FROM tasks WHERE enabled = 1 AND cron_expr IS NOT NULL`).all();
    for (const t of tasks) {
        try {
        cron.schedule(t.cron_expr, async () => {
            for (let i = 0; i <= (t.retries ?? 0); i++) {
            const res = await runTask(t.id);
            if (res.ok) break;
            if (i < (t.retries ?? 0)) await new Promise(r => setTimeout(r, 2000));
            }
        }, { timezone: 'Asia/Taipei' });
        console.log(`[CRON] Task #${t.id} "${t.name}" => ${t.cron_expr}`);
        } catch (e) {
        console.error(`[CRON] schedule task #${t.id}:`, e.message);
        }
    }

    // Monitors
    const mons = db.prepare(`SELECT * FROM monitors WHERE enabled = 1 AND cron_expr IS NOT NULL`).all();
    for (const m of mons) {
        try {
        cron.schedule(m.cron_expr, async () => {
            await runMonitor(m.id);
        }, { timezone: 'Asia/Taipei' });
        console.log(`[CRON] Monitor #${m.id} "${m.name}" => ${m.cron_expr}`);
        } catch (e) {
        console.error(`[CRON] schedule monitor #${m.id}:`, e.message);
        }
    }
}

// ---------- API ----------
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --- Scripts ---
app.get('/api/scripts', (req, res) => {
    const rows = db.prepare(`SELECT * FROM scripts ORDER BY id DESC`).all();
    res.json(rows);
});

app.post('/api/scripts', (req, res) => {
    const { name, type = 'json', content } = req.body;
    if (!name || !content) return res.status(400).json({ error: 'name, content required' });
    const stmt = db.prepare(`INSERT INTO scripts (name, type, content) VALUES (?, ?, ?)`);
    const id = stmt.run(name, type, typeof content === 'string' ? content : JSON.stringify(content)).lastInsertRowid;
    res.json({ id });
});

app.put('/api/scripts/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM scripts WHERE id=?').get(id);
  if (!existing) return res.status(404).json({ ok:false, error:'Script not found' });

  const updated = {
    name: req.body.name ?? existing.name,
    type: req.body.type ?? existing.type,
    content: req.body.content ?? existing.content
  };

  db.prepare(`UPDATE scripts SET name=?, type=?, content=?, updated_at=datetime('now') WHERE id=?`)
    .run(updated.name, updated.type, typeof updated.content==='string'? updated.content: JSON.stringify(updated.content), id);

  res.json({ ok:true });
});

app.delete('/api/scripts/:id', (req, res) => {
  const scriptId = Number(req.params.id);
  const findTasks = db.prepare(`SELECT id FROM tasks WHERE script_id = ?`);
  const delExec   = db.prepare(`DELETE FROM executions WHERE task_id = ?`);
  const delRecs   = db.prepare(`DELETE FROM records WHERE task_id = ?`);
  const delTask   = db.prepare(`DELETE FROM tasks WHERE id = ?`);
  const delScript = db.prepare(`DELETE FROM scripts WHERE id = ?`);

  const tx = db.transaction((sid) => {
    const tasks = findTasks.all(sid);
    for (const t of tasks) {
      delExec.run(t.id);
      delRecs.run(t.id);
      delTask.run(t.id);
    }
    delScript.run(sid);
  });

  tx(scriptId);
  res.json({ ok: true, deleted_script_id: scriptId });
});

// --- Tasks ---
app.get('/api/tasks', (req, res) => {
    const rows = db.prepare(`
        SELECT t.*, s.name AS script_name
        FROM tasks t JOIN scripts s ON t.script_id = s.id
        ORDER BY t.id DESC
    `).all();
    res.json(rows);
});

app.post('/api/tasks', (req, res) => {
    const {
        name, script_id, cron_expr = null, enabled = 0,
        timeout_ms = 600000, retries = 2, notify_on_success = 0, notify_on_error = 1
    } = req.body;
    if (!name || !script_id) return res.status(400).json({ error: 'name, script_id required' });
    const stmt = db.prepare(`
        INSERT INTO tasks (name, script_id, cron_expr, enabled, timeout_ms, retries, notify_on_success, notify_on_error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const id = stmt.run(name, script_id, cron_expr, enabled ? 1 : 0, timeout_ms, retries, notify_on_success ? 1 : 0, notify_on_error ? 1 : 0).lastInsertRowid;
    res.json({ id });
});

app.post('/api/tasks/:id/run', async (req, res) => {
    const id = Number(req.params.id);
    try {
        const result = await runTask(id);
        res.json(result);
    } catch (e) {
        res.status(500).json({ ok: false, error: String(e) });
    }
});

app.put('/api/tasks/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  if (!existing) return res.status(404).json({ ok:false, error:'Task not found' });

  const updated = {
    name: req.body.name ?? existing.name,
    script_id: req.body.script_id ?? existing.script_id,
    cron_expr: req.body.cron_expr ?? existing.cron_expr,
    timeout_ms: req.body.timeout_ms ?? existing.timeout_ms,
    retries: req.body.retries ?? existing.retries,
    notify_on_success: req.body.notify_on_success ?? existing.notify_on_success,
    notify_on_error: req.body.notify_on_error ?? existing.notify_on_error
  };

  db.prepare(`
    UPDATE tasks SET
      name=?, script_id=?, cron_expr=?, timeout_ms=?, retries=?,
      notify_on_success=?, notify_on_error=?, updated_at=datetime('now')
    WHERE id=?
  `).run(updated.name, updated.script_id, updated.cron_expr, updated.timeout_ms,
         updated.retries, updated.notify_on_success, updated.notify_on_error, id);

  res.json({ ok:true });
});

app.patch('/api/tasks/:id/enabled', (req, res) => {
    const id = Number(req.params.id);
    const { enabled } = req.body;
    db.prepare(`UPDATE tasks SET enabled = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(enabled ? 1 : 0, id);
    res.json({ ok: true });
});

app.delete('/api/tasks/:id', (req, res) => {
  const id = Number(req.params.id);
  const delExec = db.prepare(`DELETE FROM executions WHERE task_id = ?`);
  const delRecs = db.prepare(`DELETE FROM records WHERE task_id = ?`);
  const delTask = db.prepare(`DELETE FROM tasks WHERE id = ?`);

  const tx = db.transaction((taskId) => {
    delExec.run(taskId);
    delRecs.run(taskId);
    delTask.run(taskId);
  });

  tx(id);
  res.json({ ok: true, deleted_task_id: id });
});
// --- Executions & Records ---
app.get('/api/executions', (req, res) => {
    const { taskId } = req.query;
    let rows;
    if (taskId) {
        rows = db.prepare(`SELECT * FROM executions WHERE task_id = ? ORDER BY id DESC`).all(taskId);
    } else {
        rows = db.prepare(`SELECT * FROM executions ORDER BY id DESC`).all();
    }
    res.json(rows);
});

app.get('/api/records', (req, res) => {
    const { taskId } = req.query;
    if (!taskId) return res.status(400).json({ error: 'taskId required' });
    const rows = db.prepare(`SELECT * FROM records WHERE task_id = ? ORDER BY id DESC LIMIT 1000`).all(taskId)
        .map(r => ({ ...r, data: safeParse(r.data_json) }));
    res.json(rows);
});

// --- 匯出 CSV ---
app.get('/api/export/:taskId.csv', (req, res) => {
    const taskId = Number(req.params.taskId);
    const rows = db.prepare(`SELECT data_json FROM records WHERE task_id = ? ORDER BY id`).all(taskId)
        .map(r => safeParse(r.data_json));
    if (rows.length === 0) return res.status(404).send('No data');

    const fileBase = `task_${taskId}_${Date.now()}`;
    const csvPath = path.join(EXPORT_DIR, `${fileBase}.csv`);
    const csvWriter = createObjectCsvWriter({
        path: csvPath,
        header: Object.keys(rows[0]).map(k => ({ id: k, title: k }))
    });
    csvWriter.writeRecords(rows).then(() => {
        res.download(csvPath, path.basename(csvPath));
    }).catch(e => {
        res.status(500).send(String(e));
    });
});

// --- 寄信測試 ---
// app.post('/api/notifications/test', async (req, res) => {
//     try {
//         const to = process.env.MAIL_TO || process.env.GMAIL_USER;
//         const info = await sendMail({
//         to,
//         subject: 'RPA 測試信件',
//         html: `<p>這是一封測試信件，後端已成功連線 Gmail OAuth2。</p>`
//         });
//         res.json({ ok: true, messageId: info.messageId });
//     } catch (e) {
//         res.status(500).json({ ok: false, error: String(e) });
//     }
// });

// 靜態資料夾（可直接載匯出檔案）
app.use('/exports', express.static(EXPORT_DIR));

// 啟動
app.listen(PORT, () => {
    console.log(`RPA backend listening on http://localhost:${PORT}`);
    mountCronJobs();
});

// 工具
function safeParse(s) {
    try { return JSON.parse(s); } catch { return null; }
}

// --- Credentials ---
app.get('/api/credentials', (req, res) => {
    const rows = db.prepare(`SELECT id,name,created_at FROM credentials ORDER BY id DESC`).all();
    res.json(rows);
});
app.post('/api/credentials', (req, res) => {
    const { name, username, password } = req.body || {};
    if (!name || !username || !password) return res.status(400).json({ error: 'name, username, password required' });
    const stmt = db.prepare(`INSERT INTO credentials (name, username_enc, password_enc) VALUES (?, ?, ?)`);
    const id = stmt.run(name, aesEncrypt(username), aesEncrypt(password)).lastInsertRowid;
    res.json({ id });
});
app.put('/api/credentials/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM credentials WHERE id=?').get(id);
  if (!existing) return res.status(404).json({ ok:false, error:'Credential not found' });

  const name = req.body.name ?? existing.name;

  const username_enc = req.body.username != null
    ? aesEncrypt(String(req.body.username))
    : existing.username_enc;

  const password_enc = req.body.password != null
    ? aesEncrypt(String(req.body.password))
    : existing.password_enc;

  db.prepare(`
    UPDATE credentials
       SET name = ?, username_enc = ?, password_enc = ?
     WHERE id = ?
  `).run(name, username_enc, password_enc, id);

  res.json({ ok:true });
});
app.delete('/api/credentials/:id', (req, res) => {
    const id = Number(req.params.id);
    db.prepare(`DELETE FROM credentials WHERE id=?`).run(id);
    res.json({ ok: true });
});

// --- Monitors ---
app.get('/api/monitors', (req, res) => {
    const rows = db.prepare(`SELECT * FROM monitors ORDER BY id DESC`).all();
    res.json(rows);
});
app.post('/api/monitors', (req, res) => {
    const { name, url, selector=null, compare_mode='text', cron_expr=null, enabled=0, kind='web', json_path=null } = req.body || {};

    if (!name || !url) return res.status(400).json({ error: 'name, url required' });
    if (kind === 'web' && !selector) return res.status(400).json({ error: 'selector required for web kind' });
    if (kind === 'json' && !json_path) return res.status(400).json({ error: 'json_path required for json kind' });

    const id = db.prepare(`
        INSERT INTO monitors (name,url,selector,compare_mode,cron_expr,enabled,kind,json_path)
        VALUES (?,?,?,?,?,?,?,?)
    `).run(name, url, selector, compare_mode, cron_expr, enabled?1:0, kind, json_path).lastInsertRowid;

    res.json({ id });
});
app.post('/api/monitors/:id/run', async (req, res) => {
    try {
        const out = await runMonitor(Number(req.params.id));
        res.json(out);
    } catch (e) {
        res.status(500).json({ ok:false, error:String(e) });
    }
});

app.put('/api/monitors/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM monitors WHERE id=?').get(id);
  if (!existing) return res.status(404).json({ ok:false, error:'Monitor not found' });

  const updated = {
    name: req.body.name ?? existing.name,
    url: req.body.url ?? existing.url,
    selector: req.body.selector ?? existing.selector,
    compare_mode: req.body.compare_mode ?? existing.compare_mode,
    kind: req.body.kind ?? existing.kind,
    json_path: req.body.json_path ?? existing.json_path,
    cron_expr: req.body.cron_expr ?? existing.cron_expr,
    enabled: req.body.enabled ?? existing.enabled
  };

  db.prepare(`
    UPDATE monitors SET
      name=?, url=?, selector=?, compare_mode=?, kind=?, json_path=?,
      cron_expr=?, enabled=?, updated_at=datetime('now')
    WHERE id=?
  `).run(updated.name, updated.url, updated.selector, updated.compare_mode,
         updated.kind, updated.json_path, updated.cron_expr, updated.enabled, id);

  res.json({ ok:true });
});

app.delete('/api/monitors/:id', (req, res) => {
    const id = Number(req.params.id);
    db.prepare(`DELETE FROM monitors WHERE id=?`).run(id);
    res.json({ ok: true });
});


app.get('/api/status', (req, res) => {
  try {
    const scripts = db.prepare('SELECT COUNT(*) AS c FROM scripts').get().c;
    const tasks   = db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c;
    const monitors= db.prepare('SELECT COUNT(*) AS c FROM monitors').get().c;
    res.json({ ok: true, service: 'rpa-backend', time: new Date().toISOString(), scripts, tasks, monitors });
  } catch (e) {
    res.json({ ok: false, error: String(e) });
  }
});
