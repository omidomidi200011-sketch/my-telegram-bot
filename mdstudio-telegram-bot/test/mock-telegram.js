'use strict';
// تلگرام شبیه‌سازی‌شده برای آزمایش محلی (فقط متدهای مورد نیاز ربات)
const http = require('http'), fs = require('fs'), path = require('path');
function startMock(port, token, outDir) {
  const updates = []; let nextId = 1; const waiters = []; const received = []; const files = new Map();
  fs.mkdirSync(outDir, { recursive: true });
  const flush = () => { while (waiters.length && updates.length) { const w = waiters.shift(); clearTimeout(w.t); w.res(updates.splice(0)); } };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c); const body = Buffer.concat(chunks);
    const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const url = req.url;
    if (url.startsWith('/file/bot' + token + '/')) { const f = files.get(url.split('/').pop()); if (!f) { res.writeHead(404); return res.end(); } res.writeHead(200); return res.end(f); }
    const m = new RegExp('^/bot' + token + '/(\\w+)').exec(url);
    if (!m) { res.writeHead(404); return res.end('{"ok":false,"description":"Unauthorized"}'); }
    const method = m[1];
    let params = {}; let docs = [];
    const ct = req.headers['content-type'] || '';
    if (ct.startsWith('multipart/')) {
      const fd = await new Response(body, { headers: { 'content-type': ct } }).formData();
      for (const [k, v] of fd.entries()) { if (typeof v === 'string') params[k] = v; else docs.push({ field: k, name: v.name, data: Buffer.from(await v.arrayBuffer()) }); }
    } else if (body.length) params = JSON.parse(body.toString());
    if (url.startsWith('/_inject')) { const u = JSON.parse(body.toString()); u.update_id = nextId++; updates.push(u); flush(); return json({ ok: true }); }
    if (method === 'getUpdates') {
      if (updates.length) return json({ ok: true, result: updates.splice(0) });
      const w = { res: (r) => json({ ok: true, result: r }), t: setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); json({ ok: true, result: [] }); }, 3000) };
      waiters.push(w); return;
    }
    if (method === 'getMe') return json({ ok: true, result: { id: 1, is_bot: true, username: 'mock_bot' } });
    if (method === 'getFile') return json({ ok: true, result: { file_id: params.file_id, file_path: 'docs/' + params.file_id } });
    if (method === 'sendMessage') { received.push({ method, text: params.text }); return json({ ok: true, result: { message_id: Math.floor(Math.random() * 1e6) } }); }
    if (method === 'sendDocument') { for (const d of docs) fs.writeFileSync(path.join(outDir, d.name), d.data); received.push({ method, caption: params.caption, files: docs.map(d => ({ name: d.name, size: d.data.length })) }); return json({ ok: true, result: { message_id: 1 } }); }
    received.push({ method, params }); return json({ ok: true, result: true });
  });
  return new Promise(r => server.listen(port, () => r({
    server, received, files,
    inject: (u) => { u.update_id = nextId++; updates.push(u); flush(); },
    close: () => server.close(),
  })));
}
module.exports = { startMock };
