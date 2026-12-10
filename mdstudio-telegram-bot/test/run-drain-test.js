'use strict';
// آزمایش خاموش‌شدن تمیز (RUN_SECONDS): پیامی که نزدیک پایان زمان می‌رسد باید کامل پردازش شود و ربات با کد ۰ خارج شود
const { spawn } = require('child_process'); const fs = require('fs'); const path = require('path');
const { startMock } = require('./mock-telegram');
const TOKEN = '123456:TEST', PORT = 18082, OUT = path.join(__dirname, 'out2');
(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  const mock = await startMock(PORT, TOKEN, OUT);
  const t0 = Date.now();
  const bot = spawn('node', [path.join(__dirname, '..', 'bot.js')], { env: { ...process.env, BOT_TOKEN: TOKEN, TELEGRAM_API: 'http://127.0.0.1:' + PORT, RUN_SECONDS: '14', MERGE_WAIT_MS: '800' }, stdio: ['ignore', 'pipe', 'pipe'] });
  bot.stdout.on('data', d => process.stdout.write('[bot] ' + d)); bot.stderr.on('data', d => process.stdout.write('[bot!] ' + d));
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  setTimeout(() => mock.inject({ message: { message_id: 1, chat, from, text: '# پیام دیرهنگام\n\n- یک\n- دو' } }), 12000);   // نزدیک پایان زمان
  bot.on('exit', code => {
    const docs = mock.received.filter(r => r.method === 'sendDocument').length;
    const acks = mock.received.filter(r => r.method === 'getUpdates').length;
    console.log(`\nexit code=${code} after ${((Date.now() - t0) / 1000).toFixed(1)}s; documents sent=${docs}`);
    mock.close(); fs.rmSync(OUT, { recursive: true, force: true }); process.exit(code === 0 && docs === 2 ? 0 : 1);
  });
})();
