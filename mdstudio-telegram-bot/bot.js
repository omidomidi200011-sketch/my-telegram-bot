'use strict';
/*
 * ربات تلگرام MD Studio
 * متن Markdown (پیام یا فایل .md/.txt) ← رندر با همان برنامهٔ app.html (نسخهٔ ۲۴) و تنظیمات ثابت settings.json ← ارسال PDF و PNG
 * رندر داخل Chromium بدون رابط انجام می‌شود و از توابع خود برنامه (downloadPDF و downloadPNG) استفاده می‌کند.
 */
const fs = require('fs');
const path = require('path');

// ---------- بارگذاری .env (بدون وابستگی) ----------
(function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const TOKEN = process.env.BOT_TOKEN;
const API = (process.env.TELEGRAM_API || 'https://api.telegram.org').replace(/\/$/, '');
const ALLOWED = new Set((process.env.ALLOWED_USERS || '').split(',').map(s => s.trim()).filter(Boolean));
const CHROME_PATH = process.env.CHROME_PATH || undefined;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;           // سقف حجم متن ورودی
const RENDER_TIMEOUT = +process.env.RENDER_TIMEOUT_MS || 240000;
const MERGE_WAIT_MS = +process.env.MERGE_WAIT_MS || 2500;   // پیام‌های متنی پشت‌سرهم تا این مدت جمع می‌شوند
const MAX_QUEUE = 6;
const RUN_SECONDS = +process.env.RUN_SECONDS || 0;   // اگر مقدار داشته باشد، ربات بعد از این مدت تمیز خاموش می‌شود (برای GitHub Actions)
const TG_FILE_LIMIT = 49 * 1024 * 1024;             // سقف ارسال فایل توسط ربات ≈ ۵۰ مگابایت

if (!TOKEN) { console.error('BOT_TOKEN تنظیم نشده است (فایل .env را ببینید).'); process.exit(1); }

const APP_HTML = fs.readFileSync(path.join(__dirname, 'app.html'));
const SETTINGS_JSON = fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf8');
JSON.parse(SETTINGS_JSON);                          // اگر خراب باشد همین‌جا خطا می‌دهد
const NM = (...p) => path.join(__dirname, 'node_modules', ...p);
const ORIGIN = 'https://mdstudio.local';
const FONT_WEIGHTS = { Thin: 100, ExtraLight: 200, Light: 300, Regular: 400, Medium: 500, SemiBold: 600, Bold: 700, ExtraBold: 800, Black: 900 };
const FONT_CSS = Object.entries(FONT_WEIGHTS).map(([n, w]) =>
  `@font-face{font-family:Vazirmatn;font-weight:${w};font-style:normal;font-display:block;src:url(${ORIGIN}/fonts/Vazirmatn-${n}.ttf) format("truetype");}`).join('\n');

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- تلگرام ----------
async function tg(method, params = {}, files = null) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      let init;
      if (files) {
        const fd = new FormData();
        for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) fd.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
        for (const f of files) fd.append(f.field, new Blob([f.data], { type: f.type }), f.name);
        init = { method: 'POST', body: fd };
      } else {
        init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) };
      }
      const timeout = method === 'getUpdates' ? ((params.timeout || 0) + 20) * 1000 : (files ? 180000 : 30000);
      const res = await fetch(`${API}/bot${TOKEN}/${method}`, { ...init, signal: AbortSignal.timeout(timeout) });
      const j = await res.json().catch(() => ({}));
      if (j.ok) return j.result;
      if (res.status === 429 && j.parameters && j.parameters.retry_after) { await sleep((j.parameters.retry_after + 1) * 1000); continue; }
      const err = new Error(`${method}: ${j.description || res.status}`); err.code = res.status; err.fatal = true;
      throw err;
    } catch (e) {
      if (e.fatal || attempt === 4) throw e;
      await sleep(1000 * attempt);
    }
  }
}
const say = (chat_id, text, extra = {}) => tg('sendMessage', { chat_id, text, ...extra }).catch(e => log('sendMessage failed:', e.message));

async function downloadTgFile(file_id) {
  const info = await tg('getFile', { file_id });
  const res = await fetch(`${API}/file/bot${TOKEN}/${info.file_path}`, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error('دریافت فایل از تلگرام ناموفق بود (' + res.status + ')');
  return Buffer.from(await res.arrayBuffer());
}

// ---------- رندر با مرورگر ----------
let browserPromise = null;
async function getBrowser() {
  if (browserPromise) {
    const b = await browserPromise.catch(() => null);
    if (b && b.isConnected()) return b;
    browserPromise = null;
  }
  const { chromium } = require('playwright');
  const args = ['--disable-dev-shm-usage', '--font-render-hinting=none'];
  if (typeof process.getuid === 'function' && process.getuid() === 0) args.push('--no-sandbox');
  browserPromise = chromium.launch({ headless: true, args, executablePath: CHROME_PATH });
  return browserPromise;
}

async function routeHandler(route) {
  const u = new URL(route.request().url());
  const href = u.href;
  try {
    if (u.origin === ORIGIN) {
      if (u.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: APP_HTML });
      const m = /^\/fonts\/(Vazirmatn-[A-Za-z]+\.ttf)$/.exec(u.pathname);
      if (m && fs.existsSync(NM('vazirmatn', 'fonts', 'ttf', m[1]))) return route.fulfill({ status: 200, contentType: 'font/ttf', path: NM('vazirmatn', 'fonts', 'ttf', m[1]) });
      return route.fulfill({ status: 404, body: '' });
    }
    if (/marked@12\.0\.2\/marked\.min\.js/.test(href)) return route.fulfill({ status: 200, contentType: 'application/javascript', path: NM('marked', 'marked.min.js') });
    if (/html2canvas\/1\.4\.1\/html2canvas\.min\.js/.test(href)) return route.fulfill({ status: 200, contentType: 'application/javascript', path: NM('html2canvas', 'dist', 'html2canvas.min.js') });
    if (/Vazirmatn-font-face\.css/.test(href)) return route.fulfill({ status: 200, contentType: 'text/css', body: FONT_CSS });
  } catch (e) { /* به abort می‌رسد */ }
  return route.abort();
}

function safeName(s) {
  const t = String(s || '').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
  return t || 'summary';
}

async function render(md) {
  const browser = await getBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(RENDER_TIMEOUT);
    page.on('dialog', d => d.accept().catch(() => {}));
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(String(e)));
    await ctx.route('**/*', routeHandler);
    await page.goto(ORIGIN + '/', { waitUntil: 'load' });

    // ورود تنظیمات ثابت با همان تابع خود برنامه
    const imported = await page.evaluate(t => applyImportedText(t), SETTINGS_JSON);
    if (!imported) throw new Error('ورود تنظیمات در برنامه ناموفق بود');

    await page.evaluate(async text => {
      document.getElementById('input').value = text;
      renderMD();
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      await new Promise(r => setTimeout(r, 400));
    }, md);

    const title = await page.evaluate(() => {
      const h = document.querySelector('#content h1, #content h2');
      return h ? h.textContent : '';
    });

    const grab = async (fn) => {
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: RENDER_TIMEOUT }), page.evaluate(fn)]);
      const file = await dl.path();
      const data = fs.readFileSync(file);
      return { data, suggested: dl.suggestedFilename() };
    };
    const statusFail = async () => page.evaluate(() => { const s = document.getElementById('status'); return s && /^❌/.test(s.textContent) ? s.textContent : ''; });

    const pdf = await grab(() => downloadPDF());
    const bad1 = await statusFail(); if (bad1) throw new Error(bad1);
    const png = await grab(() => downloadPNG());
    const bad2 = await statusFail(); if (bad2) throw new Error(bad2);

    return { pdf: pdf.data, png: png.data, pngName: png.suggested, title: safeName(title), pageErrors };
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ---------- صف کار (هر بار فقط یک رندر) ----------
let queueLen = 0;
let chain = Promise.resolve();
function enqueue(task) {
  queueLen++;
  const run = chain.then(task, task).finally(() => { queueLen--; });
  chain = run.catch(() => {});
  return run;
}

let active = 0;
async function handleJob(chatId, md, srcLabel) {
  active++;
  try { return await handleJobInner(chatId, md, srcLabel); } finally { active--; }
}
async function handleJobInner(chatId, md, srcLabel) {
  if (queueLen >= MAX_QUEUE) return say(chatId, '⚠️ صف پردازش پر است؛ چند دقیقه دیگر دوباره بفرستید.');
  const pos = queueLen;
  const wait = await tg('sendMessage', { chat_id: chatId, text: pos ? `⏳ در صف قرار گرفت (نفر ${pos + 1}).` : '⏳ در حال ساخت PDF و تصویر... (برای متن‌های طولانی ممکن است تا چند دقیقه طول بکشد)' }).catch(() => null);
  try {
    const out = await enqueue(async () => {
      tg('sendChatAction', { chat_id: chatId, action: 'upload_document' }).catch(() => {});
      const t0 = Date.now();
      const r = await render(md);
      log(`rendered ${srcLabel} chat=${chatId} in ${((Date.now() - t0) / 1000).toFixed(1)}s pdf=${r.pdf.length} png=${r.png.length}`);
      if (r.pageErrors.length) log('page errors:', r.pageErrors.slice(0, 3).join(' | '));
      return r;
    });
    const sent = [];
    if (out.pdf.length <= TG_FILE_LIMIT) {
      await tg('sendDocument', { chat_id: chatId, caption: '📄 PDF (متن قابل انتخاب و جست‌وجو)' }, [{ field: 'document', data: out.pdf, name: out.title + '.pdf', type: 'application/pdf' }]);
      sent.push('PDF');
    } else await say(chatId, '⚠️ حجم PDF از سقف ۵۰ مگابایتِ تلگرام بیشتر شد و ارسال نشد.');
    if (out.png.length <= TG_FILE_LIMIT) {
      const isZip = /\.zip$/i.test(out.pngName);
      await tg('sendDocument', { chat_id: chatId, caption: '🖼️ تصویر با کیفیت بالا' }, [{ field: 'document', data: out.png, name: out.title + (isZip ? '.zip' : '.png'), type: isZip ? 'application/zip' : 'image/png' }]);
      sent.push('PNG');
    } else await say(chatId, '⚠️ حجم تصویر از سقف ۵۰ مگابایتِ تلگرام بیشتر شد و ارسال نشد؛ PDF را ببینید.');
  } catch (e) {
    log('job failed:', e && e.stack || e);
    await say(chatId, '❌ ساخت خروجی ناموفق بود: ' + String(e.message || e).slice(0, 300));
  } finally {
    if (wait) tg('deleteMessage', { chat_id: chatId, message_id: wait.message_id }).catch(() => {});
  }
}

// ---------- پیام‌ها ----------
const HELP = `سلام 👋
من متن Markdown را با برنامهٔ MD Studio به PDF و تصویر PNG تبدیل می‌کنم.

چطور استفاده کنم؟
• متن Markdown را همین‌جا بفرستید، یا
• فایل .md یا .txt را به‌صورت Document بفرستید (برای متن‌های طولانی بهتر است).

تنظیمات ظاهری ثابت است و همان فایل تنظیمات برنامه را دارد.
دستورها: /start  /help  /id`;

const pending = new Map();   // chatId -> { parts, timer }
function collectText(chatId, text) {
  let p = pending.get(chatId);
  if (!p) { p = { parts: [], timer: null }; pending.set(chatId, p); }
  p.parts.push(text);
  clearTimeout(p.timer);
  p.flush = () => {
    clearTimeout(p.timer);
    pending.delete(chatId);
    const md = p.parts.join('\n');
    if (!md.trim()) return;
    handleJob(chatId, md, 'text').catch(e => log('handleJob', e));
  };
  p.timer = setTimeout(p.flush, MERGE_WAIT_MS);
}

async function onMessage(msg) {
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const chatId = msg.chat.id, uid = String(msg.from && msg.from.id || '');
  const text = msg.text || '';
  if (/^\/id(@\w+)?\b/.test(text)) return void await say(chatId, 'شناسهٔ عددی شما: ' + uid);
  if (ALLOWED.size && !ALLOWED.has(uid)) return void await say(chatId, '⛔ دسترسی ندارید. شناسهٔ شما: ' + uid);
  if (/^\/(start|help)(@\w+)?\b/.test(text)) return void await say(chatId, HELP);
  if (text.startsWith('/')) return void await say(chatId, 'دستور ناشناخته است.\n\n' + HELP);

  if (msg.document) {
    const d = msg.document;
    const name = d.file_name || '';
    if (!/\.(md|markdown|txt)$/i.test(name) && !/^text\//.test(d.mime_type || '')) return void await say(chatId, '⚠️ فقط فایل‌های .md یا .txt پشتیبانی می‌شوند.');
    if (d.file_size && d.file_size > MAX_INPUT_BYTES) return void await say(chatId, '⚠️ حجم فایل بیشتر از ۲ مگابایت است.');
    let buf;
    try { buf = await downloadTgFile(d.file_id); } catch (e) { return void await say(chatId, '❌ ' + e.message); }
    const md = buf.toString('utf8').replace(/^﻿/, '');
    if (!md.trim()) return void await say(chatId, '⚠️ فایل خالی است.');
    return void await handleJob(chatId, md, 'file:' + name);
  }
  if (text.trim()) {
    if (Buffer.byteLength(text) > MAX_INPUT_BYTES) return void await say(chatId, '⚠️ متن خیلی بزرگ است.');
    return void collectText(chatId, text);
  }
  await say(chatId, 'لطفاً متن Markdown یا فایل .md/.txt بفرستید.');
}

// ---------- حلقهٔ دریافت پیام ----------
let stopping = false;
let handling = 0;
async function poll() {
  let offset = 0, backoff = 1000;
  const deadline = RUN_SECONDS ? Date.now() + RUN_SECONDS * 1000 : 0;
  while (!stopping && !(deadline && Date.now() >= deadline)) {
    try {
      const remain = deadline ? Math.max(1, Math.floor((deadline - Date.now()) / 1000)) : 30;
      const ups = await tg('getUpdates', { offset, timeout: Math.min(30, remain), allowed_updates: ['message'] });
      backoff = 1000;
      for (const u of ups) {
        offset = u.update_id + 1;
        handling++;
        onMessage(u.message).catch(e => log('onMessage', e && e.message)).finally(() => { handling--; });
      }
    } catch (e) {
      log('getUpdates:', e.message);
      if (/Unauthorized|401/.test(e.message)) { console.error('توکن نامعتبر است.'); process.exit(2); }
      await sleep(backoff); backoff = Math.min(backoff * 2, 30000);
    }
  }
  if (stopping) return;
  // پایان زمان مجاز: کارهای در جریان را تمام کن، سپس آخرین پیام‌ها را «تأیید» کن تا اجرای بعدی دوباره پردازششان نکند
  log('time is up; draining...');
  for (const p of [...pending.values()]) p.flush();
  const t0 = Date.now();
  while ((handling > 0 || active > 0 || pending.size > 0) && Date.now() - t0 < 15 * 60 * 1000) await sleep(500);
  await tg('getUpdates', { offset, timeout: 0, allowed_updates: ['message'] }).catch(() => {});
  log('drained; exiting');
  await shutdown();
}

async function main() {
  const me = await tg('getMe').catch(e => { console.error('اتصال به تلگرام ناموفق بود:', e.message); process.exit(1); });
  log('bot started as @' + me.username);
  await tg('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
  await tg('setMyCommands', { commands: [{ command: 'start', description: 'شروع و راهنما' }, { command: 'help', description: 'راهنما' }, { command: 'id', description: 'شناسهٔ عددی من' }] }).catch(() => {});
  await getBrowser().then(() => log('browser ready')).catch(e => { console.error('اجرای مرورگر ناموفق بود:', e.message, '\nدستور «npx playwright install chromium» را اجرا کنید.'); process.exit(1); });
  poll();
}

async function shutdown() {
  stopping = true;
  try { const b = await browserPromise; if (b) await b.close(); } catch (e) {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', e => log('unhandledRejection', e && e.message || e));

main();
