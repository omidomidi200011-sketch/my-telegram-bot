'use strict';
// آزمایش کامل: ربات واقعی + تلگرام شبیه‌سازی‌شده. اجرا:  CHROME_PATH=... node test/run-test.js [فایل.md]
const { spawn } = require('child_process'); const fs = require('fs'); const path = require('path');
const { startMock } = require('./mock-telegram');
const TOKEN = '123456:TEST', PORT = 18081, OUT = path.join(__dirname, 'out');
const mdFile = process.argv[2] || path.join(__dirname, 'sample.md');
(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  const mock = await startMock(PORT, TOKEN, OUT);
  mock.files.set('doc1.md', fs.readFileSync(mdFile));
  const bot = spawn('node', [path.join(__dirname, '..', 'bot.js')], { env: { ...process.env, BOT_TOKEN: TOKEN, TELEGRAM_API: 'http://127.0.0.1:' + PORT, MERGE_WAIT_MS: '800' }, stdio: ['ignore', 'pipe', 'pipe'] });
  bot.stdout.on('data', d => process.stdout.write('[bot] ' + d)); bot.stderr.on('data', d => process.stdout.write('[bot!] ' + d));
  const chat = { id: 42, type: 'private' }, from = { id: 42 };
  const docsSent = () => mock.received.filter(r => r.method === 'sendDocument').length;
  const waitDocs = async (n, ms) => { const t = Date.now(); while (docsSent() < n && Date.now() - t < ms) await new Promise(r => setTimeout(r, 300)); };
  await new Promise(r => setTimeout(r, 4000));
  mock.inject({ message: { message_id: 1, chat, from, text: '/start' } });
  mock.inject({ message: { message_id: 2, chat, from, document: { file_id: 'doc1.md', file_name: 'jozve.md', file_size: fs.statSync(mdFile).size } } });
  await waitDocs(2, 240000);
  mock.inject({ message: { message_id: 3, chat, from, text: '# عنوان آزمایشی\n\n- مورد اول\n- مورد دوم (Test)\n\n| الف | ب |\n|---|---|\n| ۱ | ۲ |' } });
  await waitDocs(4, 240000);
  mock.inject({ message: { message_id: 4, chat, from, document: { file_id: 'x.pdf', file_name: 'x.pdf', file_size: 10 } } });
  await new Promise(r => setTimeout(r, 1500));
  console.log('\nRECEIVED:'); for (const r of mock.received) console.log(JSON.stringify(r).slice(0, 220));
  bot.kill('SIGTERM'); mock.close(); setTimeout(() => process.exit(0), 800);
})();
