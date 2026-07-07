const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
app.use(express.json());

const PORT = process.env.PORT || 3000;
const TWILIO_SID = process.env.TWILIO_SID || '';
const TWILIO_AUTH = process.env.TWILIO_AUTH || '';
const TWILIO_PHONE = process.env.TWILIO_PHONE || '';

let twilioClient = null;
if (TWILIO_SID && TWILIO_AUTH) {
  twilioClient = require('twilio')(TWILIO_SID, TWILIO_AUTH);
  console.log('✅ Twilio SMS enabled');
} else {
  console.log('⚠️  Dev mode — codes shown in console');
}

const DATA = path.join(__dirname, 'data');
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA);
const UF = path.join(DATA, 'users.json');
const loadU = () => { try { return JSON.parse(fs.readFileSync(UF, 'utf8')); } catch { return {}; } };
const saveU = u => fs.writeFileSync(UF, JSON.stringify(u, null, 2));

const codes = {}, online = {}, ph2sock = {}, tokens = {};

app.post('/api/send-code', async (req, res) => {
  let { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Phone required' });
  phone = phone.replace(/[\s\-\(\)]/g, '');
  if (!phone.startsWith('+')) phone = phone.startsWith('0') ? '+98' + phone.slice(1) : '+' + phone;
  if (codes[phone] && Date.now() - codes[phone].t < 60000)
    return res.status(429).json({ error: 'Wait 60s' });
  const code = String(10000 + Math.floor(Math.random() * 90000));
  codes[phone] = { code, t: Date.now(), exp: Date.now() + 300000, try: 0 };
  if (twilioClient) {
    try { await twilioClient.messages.create({ body: `Code: ${code}`, from: TWILIO_PHONE, to: phone }); }
    catch (e) { console.log(`SMS fail, code for ${phone}: ${code}`); }
  } else { console.log(`\n📱 CODE for ${phone}: ${code}\n`); }
  res.json({ ok: true });
});

app.post('/api/verify', (req, res) => {
  let { phone, code, name } = req.body;
  if (!phone || !code) return res.status(400).json({ error: 'Missing fields' });
  phone = phone.replace(/[\s\-\(\)]/g, '');
  if (!phone.startsWith('+')) phone = phone.startsWith('0') ? '+98' + phone.slice(1) : '+' + phone;
  const p = codes[phone];
  if (!p) return res.status(400).json({ error: 'No code sent' });
  if (Date.now() > p.exp) { delete codes[phone]; return res.status(400).json({ error: 'Expired' }); }
  if (p.try >= 5) { delete codes[phone]; return res.status(429).json({ error: 'Too many tries' }); }
  p.try++;
  if (p.code !== code) return res.status(400).json({ error: 'Wrong code' });
  delete codes[phone];
  const users = loadU();
  if (!users[phone]) users[phone] = { phone, name: name || phone.slice(-4), created: new Date().toISOString() };
  if (name) users[phone].name = name;
  saveU(users);
  const token = crypto.randomBytes(32).toString('hex');
  tokens[token] = phone;
  res.json({ ok: true, token, user: users[phone] });
});

app.get('/api/contacts', (req, res) => {
  const phone = tokens[req.headers.authorization];
  if (!phone) return res.status(401).json({ error: 'Unauthorized' });
  const users = loadU();
  res.json(Object.values(users).filter(u => u.phone !== phone)
    .map(u => ({ phone: u.phone, name: u.name, online: !!ph2sock[u.phone] })));
});

io.on('connection', socket => {
  socket.on('auth', token => {
    const phone = tokens[token];
    if (!phone) return socket.emit('err', 'bad token');
    const users = loadU();
    online[socket.id] = { phone, name: users[phone]?.name || phone };
    ph2sock[phone] = socket.id;
    socket.emit('ok', { phone, name: online[socket.id].name });
    io.emit('status', { phone, on: true });
  });
  socket.on('call', d => {
    const s = ph2sock[d.phone];
    if (!s) return socket.emit('err', 'offline');
    io.to(s).emit('ring', { from: socket.id, phone: online[socket.id]?.phone, name: online[socket.id]?.name, offer: d.offer });
  });
  socket.on('ans', d => io.to(d.to).emit('ans', { from: socket.id, answer: d.answer }));
  socket.on('rej', d => io.to(d.to).emit('rej'));
  socket.on('ice', d => io.to(d.to).emit('ice', { from: socket.id, candidate: d.candidate }));
  socket.on('bye', d => io.to(d.to).emit('bye'));
  socket.on('msg', d => { const u = online[socket.id]; if (u) io.to(d.to).emit('msg', { from: socket.id, name: u.name, text: d.text }); });
  socket.on('disconnect', () => {
    const u = online[socket.id];
    if (u) { delete ph2sock[u.phone]; delete online[socket.id]; io.emit('status', { phone: u.phone, on: false }); }
  });
});

server.listen(PORT, '0.0.0.0', () => console.log(`📡 Server on port ${PORT}`));
