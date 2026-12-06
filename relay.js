// QuantaForge Discord relay: run this on ANY server whose IP Discord does not block (your VPS, etc.)
// Needs Node 18+. No npm install needed.
//
//   SECRET=mysecret123 BOT_TOKEN=xxxx CHANNEL_ID=123456 PORT=8080 node relay.js
//   (or use WEBHOOK_URL=https://discord.com/api/webhooks/... instead of BOT_TOKEN + CHANNEL_ID)
//
// Then in QuantaForge Admin > Settings > Discord Order Alerts:
//   Relay URL    = http://YOUR_SERVER_IP:8080
//   Relay secret = mysecret123   (same as SECRET above)
const http = require('http');
const { PORT = 8080, SECRET, BOT_TOKEN, CHANNEL_ID, WEBHOOK_URL } = process.env;
if (!SECRET || !(WEBHOOK_URL || (BOT_TOKEN && CHANNEL_ID))) {
  console.error('Set SECRET and either WEBHOOK_URL or BOT_TOKEN + CHANNEL_ID');
  process.exit(1);
}
const reply = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/') return reply(res, 200, { ok: true, service: 'quantaforge-relay' });
  if (req.method !== 'POST' || req.url !== '/notify') return reply(res, 404, { error: 'not found' });
  if (req.headers['x-secret'] !== SECRET) return reply(res, 401, { error: 'bad secret' });
  let body = '';
  req.on('data', c => { body += c; if (body.length > 100000) req.destroy(); });
  req.on('end', async () => {
    try {
      const j = JSON.parse(body);
      const r = await fetch(WEBHOOK_URL || `https://discord.com/api/v10/channels/${CHANNEL_ID}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(WEBHOOK_URL ? {} : { Authorization: 'Bot ' + BOT_TOKEN.replace(/^Bot\s+/i, '') }) },
        body: JSON.stringify({ embeds: j.embeds })
      });
      if (r.ok) return reply(res, 200, { ok: true });
      const t = await r.text();
      console.error('discord', r.status, t.slice(0, 200));
      reply(res, 502, { error: 'Discord ' + r.status + ': ' + t.slice(0, 150) });
    } catch (e) { reply(res, 500, { error: e.message }); }
  });
}).listen(PORT, () => console.log('QuantaForge relay listening on', PORT));
