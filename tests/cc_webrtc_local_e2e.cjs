/* E2E WebRTC LOCAL — 2 browser contexts, fake media, REAL RTCPeerConnection
   media + data channel between them, signaling served by this script.
   The app normally loads PeerJS from a CDN and signals via the PeerJS public
   cloud; here the CDN request is intercepted and answered with a faithful
   local stub of the PeerJS API surface the app uses (Peer/call/connect,
   'open'/'call'/'connection'/'stream'/'data'/'close'/'error' incl.
   'unavailable-id' and 'peer-unavailable'), backed by real WebRTC and a
   local HTTP signaling mailbox. No external network is touched.
   Honest limit: this proves the app's call flow + real P2P media/chat, not
   the PeerJS cloud itself (tests/cc_e2e.cjs covers that, needs internet).
   Run: npm run e2e:local */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

/* ── local signaling mailbox + static server ── */
const registry = new Set();
const queues = new Map();
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (u.pathname === '/' || u.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, '..', 'index.html')));
  }
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    let data = {}; try { data = JSON.parse(body || '{}'); } catch (e) {}
    if (u.pathname === '/sig/register') {
      if (registry.has(data.id)) return json(200, { ok: false, unavailableId: true });
      registry.add(data.id); queues.set(data.id, []);
      return json(200, { ok: true });
    }
    if (u.pathname === '/sig/unregister') {
      registry.delete(data.id); queues.delete(data.id);
      return json(200, { ok: true });
    }
    if (u.pathname === '/sig/send') {
      if (!registry.has(data.to)) return json(200, { ok: false, unavailable: true });
      queues.get(data.to).push(data);
      return json(200, { ok: true });
    }
    if (u.pathname === '/sig/poll') {
      const id = u.searchParams.get('id');
      const msgs = queues.get(id) || [];
      queues.set(id, []);
      return json(200, { msgs });
    }
    json(404, {});
  });
});

/* ── minimal TURN-over-TCP relay (test-only) ──
   Sandboxes often forbid UDP bind, which makes host-candidate ICE impossible
   even on loopback. This tiny TURN server relays between the two allocations
   over TCP, so the browsers exchange REAL DTLS/SRTP/SCTP (media + data
   channel) through it. Subset of RFC 5766: Allocate (+401 long-term auth),
   Refresh, CreatePermission, ChannelBind, Send/Data indications, ChannelData. */
const net = require('net');
const crypto = require('crypto');
const TURN_USER = 'callchat', TURN_PASS = 'callchat-test', TURN_REALM = 'callchat';
const allocations = new Map(); /* "ip:port" -> alloc */
let allocSeq = 0;
const crcTable = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function attr(type, value) {
  const pad = (4 - (value.length % 4)) % 4;
  const b = Buffer.alloc(4 + value.length + pad);
  b.writeUInt16BE(type, 0); b.writeUInt16BE(value.length, 2); value.copy(b, 4);
  return b;
}
function xorAddr(ip, port) {
  const b = Buffer.alloc(8);
  b[1] = 1; b.writeUInt16BE(port ^ 0x2112, 2);
  const parts = ip.split('.').map(Number);
  const cookie = [0x21, 0x12, 0xa4, 0x42];
  for (let i = 0; i < 4; i++) b[4 + i] = parts[i] ^ cookie[i];
  return b;
}
function parseXorAddr(v) {
  const port = v.readUInt16BE(2) ^ 0x2112;
  const cookie = [0x21, 0x12, 0xa4, 0x42];
  const ip = [0, 1, 2, 3].map(i => v[4 + i] ^ cookie[i]).join('.');
  return ip + ':' + port;
}
function stunMsg(type, txn, attrs, withAuth) {
  let body = Buffer.concat(attrs);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(type, 0);
  header.writeUInt32BE(0x2112a442, 4);
  txn.copy(header, 8);
  if (withAuth) {
    header.writeUInt16BE(body.length + 24, 2); /* + MESSAGE-INTEGRITY attr */
    const key = crypto.createHash('md5').update(`${TURN_USER}:${TURN_REALM}:${TURN_PASS}`).digest();
    const mac = crypto.createHmac('sha1', key).update(Buffer.concat([header, body])).digest();
    body = Buffer.concat([body, attr(0x0008, mac)]);
  }
  header.writeUInt16BE(body.length + 8, 2); /* + FINGERPRINT attr */
  const fp = Buffer.alloc(4);
  fp.writeUInt32BE((crc32(Buffer.concat([header, body])) ^ 0x5354554e) >>> 0, 0);
  return Buffer.concat([header, body, attr(0x8028, fp)]);
}
function parseAttrs(buf) {
  const out = new Map();
  let off = 20;
  while (off + 4 <= buf.length) {
    const type = buf.readUInt16BE(off), len = buf.readUInt16BE(off + 2);
    out.set(type, buf.subarray(off + 4, off + 4 + len));
    off += 4 + len + ((4 - (len % 4)) % 4);
  }
  return out;
}
function forward(fromAlloc, destKey, payload) {
  const dest = allocations.get(destKey);
  if (!dest) return;
  const fromKey = fromAlloc.relayIp + ':' + fromAlloc.relayPort;
  const ch = dest.peerToChannel.get(fromKey);
  if (ch) {
    const pad = (4 - (payload.length % 4)) % 4;
    const head = Buffer.alloc(4);
    head.writeUInt16BE(ch, 0); head.writeUInt16BE(payload.length, 2);
    dest.socket.write(Buffer.concat([head, payload, Buffer.alloc(pad)]));
  } else {
    const [ip, port] = fromKey.split(':');
    dest.socket.write(stunMsg(0x0017, crypto.randomBytes(12),
      [attr(0x0012, xorAddr(ip, Number(port))), attr(0x0013, payload)], false));
  }
}
const turnServer = net.createServer(socket => {
  let buf = Buffer.alloc(0);
  let alloc = null;
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 4) return;
      const first = buf[0] >> 6;
      if (first === 1) { /* ChannelData */
        const len = buf.readUInt16BE(2);
        const total = 4 + len + ((4 - (len % 4)) % 4);
        if (buf.length < total) return;
        const ch = buf.readUInt16BE(0);
        const payload = Buffer.from(buf.subarray(4, 4 + len));
        buf = buf.subarray(total);
        if (alloc && alloc.channels.has(ch)) forward(alloc, alloc.channels.get(ch), payload);
        continue;
      }
      if (buf.length < 20) return;
      const len = buf.readUInt16BE(2);
      const total = 20 + len;
      if (buf.length < total) return;
      const msg = Buffer.from(buf.subarray(0, total));
      buf = buf.subarray(total);
      const type = msg.readUInt16BE(0);
      const txn = msg.subarray(8, 20);
      const attrs = parseAttrs(msg);
      const hasAuth = attrs.has(0x0006) && attrs.has(0x0008);
      if (process.env.DEBUG) console.log('[turn] type=0x' + type.toString(16), 'auth=' + hasAuth);
      if (type === 0x0001) { /* Binding */
        socket.write(stunMsg(0x0101, txn,
          [attr(0x0020, xorAddr(socket.remoteAddress.replace('::ffff:', ''), socket.remotePort))], false));
      } else if (type === 0x0003 && !hasAuth) { /* Allocate -> 401 */
        const err = Buffer.alloc(4 + 12);
        err[2] = 4; err[3] = 1; err.write('Unauthorized', 4);
        socket.write(stunMsg(0x0113, txn,
          [attr(0x0009, err), attr(0x0014, Buffer.from(TURN_REALM)), attr(0x0015, Buffer.from('callchatnonce'))], false));
      } else if (type === 0x0003) { /* Allocate ok */
        allocSeq++;
        alloc = { socket, relayIp: '10.99.0.' + allocSeq, relayPort: 50000 + allocSeq,
          channels: new Map(), peerToChannel: new Map() };
        allocations.set(alloc.relayIp + ':' + alloc.relayPort, alloc);
        const life = Buffer.alloc(4); life.writeUInt32BE(600, 0);
        socket.write(stunMsg(0x0103, txn, [
          attr(0x0016, xorAddr(alloc.relayIp, alloc.relayPort)),
          attr(0x0020, xorAddr(socket.remoteAddress.replace('::ffff:', ''), socket.remotePort)),
          attr(0x000d, life)], true));
      } else if (type === 0x0004) { /* Refresh */
        const life = Buffer.alloc(4); life.writeUInt32BE(600, 0);
        socket.write(stunMsg(0x0104, txn, [attr(0x000d, life)], true));
      } else if (type === 0x0008) { /* CreatePermission */
        socket.write(stunMsg(0x0108, txn, [], true));
      } else if (type === 0x0009) { /* ChannelBind */
        const ch = attrs.get(0x000c).readUInt16BE(0);
        const peer = parseXorAddr(attrs.get(0x0012));
        if (alloc) { alloc.channels.set(ch, peer); alloc.peerToChannel.set(peer, ch); }
        socket.write(stunMsg(0x0109, txn, [], true));
      } else if (type === 0x0016) { /* Send indication */
        if (alloc) forward(alloc, parseXorAddr(attrs.get(0x0012)), Buffer.from(attrs.get(0x0013)));
      }
    }
  });
  socket.on('close', () => { if (alloc) allocations.delete(alloc.relayIp + ':' + alloc.relayPort); });
  socket.on('error', () => {});
});

/* ── faithful PeerJS-API stub over real RTCPeerConnection ── */
const STUB = `
window.__pcs = [];
function _emitter(o){ o._h={}; o.on=function(ev,fn){ (o._h[ev]=o._h[ev]||[]).push(fn); return o; };
  o._emit=function(ev,a){ (o._h[ev]||[]).slice().forEach(function(fn){ try{fn(a);}catch(e){} }); }; return o; }
function _rand(){ return 'p'+Math.random().toString(36).slice(2,12); }
function Peer(id, opts){
  var self=this; _emitter(this);
  this.id = (typeof id==='string' && id) ? id : _rand();
  this._conns={}; this._dead=false;
  fetch('/sig/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:this.id})})
    .then(function(r){return r.json();}).then(function(r){
      if(self._dead) return;
      if(!r.ok){ self._emit('error',{type:'unavailable-id'}); return; }
      self._emit('open',self.id);
      self._poll=setInterval(function(){ self._doPoll(); },120);
    }).catch(function(){ self._emit('error',{type:'network'}); });
}
Peer.prototype._doPoll=function(){
  var self=this;
  fetch('/sig/poll?id='+encodeURIComponent(this.id)).then(function(r){return r.json();})
    .then(function(r){ (r.msgs||[]).forEach(function(m){ self._handle(m); }); }).catch(function(){});
};
Peer.prototype._send=function(to,msg){
  var self=this; msg.from=this.id; msg.to=to;
  fetch('/sig/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(msg)})
    .then(function(r){return r.json();}).then(function(r){
      if(r && r.unavailable && !self._dead) self._emit('error',{type:'peer-unavailable'});
    }).catch(function(){});
};
Peer.prototype._newPC=function(){
  var pc=new RTCPeerConnection({iceServers:[{urls:'turn:127.0.0.1:__TURN_PORT__?transport=tcp',username:'callchat',credential:'callchat-test'}],iceTransportPolicy:'relay'});
  window.__pcs.push(pc);
  return pc;
};
Peer.prototype._wireIce=function(conn){
  var self=this;
  conn.peerConnection.onicecandidate=function(e){
    if(e.candidate){ self._send(conn.peer,{kind:'ice',connId:conn._cid,candidate:e.candidate.toJSON()}); }
  };
  conn.peerConnection.oniceconnectionstatechange=function(){
    var st=conn.peerConnection.iceConnectionState;
    if((st==='disconnected'||st==='failed'||st==='closed') && !conn._closed){ conn._closed=true; conn._emit('close'); }
  };
};
Peer.prototype._offer=function(conn){
  var self=this;
  conn.peerConnection.createOffer().then(function(o){
    return conn.peerConnection.setLocalDescription(o);
  }).then(function(){
    self._send(conn.peer,{kind:'offer',connId:conn._cid,connType:conn._type,sdp:conn.peerConnection.localDescription.toJSON()});
  }).catch(function(){});
};
Peer.prototype._mediaConn=function(peerId,cid){
  var conn=_emitter({peer:peerId,_cid:cid,_type:'media',peerConnection:this._newPC(),_ice:[],_stream:new MediaStream()});
  var self=this;
  conn.peerConnection.ontrack=function(e){
    conn._stream.addTrack(e.track);
    conn._emit('stream',conn._stream);
  };
  conn.answer=function(stream){
    stream.getTracks().forEach(function(tr){ conn.peerConnection.addTrack(tr,stream); });
    conn.peerConnection.setRemoteDescription(conn._remoteOffer).then(function(){
      conn._ice.forEach(function(c){ conn.peerConnection.addIceCandidate(c).catch(function(){}); }); conn._ice=[];
      return conn.peerConnection.createAnswer();
    }).then(function(a){ return conn.peerConnection.setLocalDescription(a); }).then(function(){
      self._send(peerId,{kind:'answer',connId:cid,sdp:conn.peerConnection.localDescription.toJSON()});
    }).catch(function(){});
  };
  conn.close=function(){ try{conn.peerConnection.close();}catch(e){} };
  this._wireIce(conn);
  this._conns[cid]=conn;
  return conn;
};
Peer.prototype._dataConn=function(peerId,cid,dc){
  var conn=_emitter({peer:peerId,_cid:cid,_type:'data',peerConnection:this._newPC(),_ice:[],open:false});
  conn._wireDC=function(ch){
    conn._dc=ch;
    ch.onopen=function(){ conn.open=true; conn._emit('open'); };
    ch.onmessage=function(e){ var d; try{d=JSON.parse(e.data);}catch(err){return;} conn._emit('data',d); };
    ch.onclose=function(){ conn.open=false; if(!conn._closed){conn._closed=true; conn._emit('close');} };
  };
  if(dc) conn._wireDC(dc);
  conn.send=function(obj){ if(conn._dc && conn._dc.readyState==='open') conn._dc.send(JSON.stringify(obj)); };
  conn.close=function(){ try{conn._dc&&conn._dc.close();}catch(e){} try{conn.peerConnection.close();}catch(e){} };
  this._wireIce(conn);
  this._conns[cid]=conn;
  return conn;
};
Peer.prototype.call=function(peerId,stream){
  var conn=this._mediaConn(peerId,_rand());
  stream.getTracks().forEach(function(tr){ conn.peerConnection.addTrack(tr,stream); });
  this._offer(conn);
  return conn;
};
Peer.prototype.connect=function(peerId){
  var conn=this._dataConn(peerId,_rand(),null);
  conn._wireDC(conn.peerConnection.createDataChannel('data'));
  this._offer(conn);
  return conn;
};
Peer.prototype._handle=function(m){
  var self=this, conn=this._conns[m.connId];
  if(m.kind==='offer' && !conn){
    if(m.connType==='media'){
      conn=this._mediaConn(m.from,m.connId);
      conn._remoteOffer=m.sdp;
      this._emit('call',conn);
    } else {
      conn=this._dataConn(m.from,m.connId,null);
      conn.peerConnection.ondatachannel=function(e){ conn._wireDC(e.channel); };
      this._emit('connection',conn);
      conn.peerConnection.setRemoteDescription(m.sdp).then(function(){
        conn._ice.forEach(function(c){ conn.peerConnection.addIceCandidate(c).catch(function(){}); }); conn._ice=[];
        return conn.peerConnection.createAnswer();
      }).then(function(a){ return conn.peerConnection.setLocalDescription(a); }).then(function(){
        self._send(m.from,{kind:'answer',connId:m.connId,sdp:conn.peerConnection.localDescription.toJSON()});
      }).catch(function(){});
    }
    return;
  }
  if(!conn) return;
  if(m.kind==='answer'){
    conn.peerConnection.setRemoteDescription(m.sdp).then(function(){
      conn._ice.forEach(function(c){ conn.peerConnection.addIceCandidate(c).catch(function(){}); }); conn._ice=[];
    }).catch(function(){});
  } else if(m.kind==='ice'){
    if(conn.peerConnection.remoteDescription) conn.peerConnection.addIceCandidate(m.candidate).catch(function(){});
    else conn._ice.push(m.candidate);
  }
};
Peer.prototype.destroy=function(){
  this._dead=true;
  if(this._poll) clearInterval(this._poll);
  Object.values(this._conns).forEach(function(c){ try{c.close();}catch(e){} });
  fetch('/sig/unregister',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:this.id})}).catch(function(){});
};
window.Peer=Peer;
`;

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  await new Promise(r => turnServer.listen(0, '127.0.0.1', r));
  const stubBody = STUB.replace('__TURN_PORT__', String(turnServer.address().port));
  const base = `http://127.0.0.1:${server.address().port}`;
  const report = [];
  let falhas = 0;
  const check = (name, cond) => { const line = (cond ? 'OK: ' : 'FALHOU: ') + name; report.push(line); console.log(line); if (!cond) falhas++; };

  const launchArgs = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-features=WebRtcHideLocalIpsWithMdns', '--allow-loopback-in-peer-connection'];
  let browser;
  try {
    browser = await chromium.launch({ args: launchArgs });
  } catch (e) {
    /* cache may hold a newer Chromium than this Playwright pin expects */
    const os = require('os');
    const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
    const found = fs.existsSync(cache) && fs.readdirSync(cache)
      .filter(d => d.startsWith('chromium'))
      .flatMap(d => [path.join(cache, d, 'chrome-linux64', 'chrome'),
        path.join(cache, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell')])
      .find(f => fs.existsSync(f));
    if (!found) throw e;
    console.log('usando Chromium do cache:', found);
    browser = await chromium.launch({ args: launchArgs, executablePath: found });
  }
  async function newPage() {
    const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
    const page = await ctx.newPage();
    page.on('pageerror', e => report.push('pageerror: ' + e.message.slice(0, 120)));
    if (process.env.DEBUG) page.on('console', m => console.log('[page]', m.text().slice(0, 200)));
    await page.addInitScript(() => { try { localStorage.setItem('callchat-lang', 'en'); } catch (e) {} });
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url.includes('peerjs')) return route.fulfill({ contentType: 'application/javascript', body: stubBody });
      if (url.startsWith(base)) return route.continue();
      return route.abort(); /* fonts etc.: fully offline */
    });
    return page;
  }
  const tiles = pg => pg.evaluate(() => document.querySelectorAll('.vbox').length);
  const remoteVideoLive = pg => pg.evaluate(() => [...document.querySelectorAll('.vbox')]
    .filter(b => b.id !== 'v-eu')
    .some(b => { const v = b.querySelector('video');
      return v && v.srcObject && v.srcObject.getVideoTracks().some(tr => tr.readyState === 'live') && v.videoWidth > 0; }));
  const inboundBytes = pg => pg.evaluate(async () => {
    let bytes = 0, states = [];
    for (const pc of window.__pcs || []) {
      states.push(pc.connectionState);
      try { const st = await pc.getStats();
        st.forEach(r => { if (r.type === 'inbound-rtp') bytes += (r.bytesReceived || 0); }); } catch (e) {}
    }
    return { bytes, states };
  });

  /* ── cenário 1: host cria, convidado entra pelo link ── */
  const A = await newPage();
  await A.goto(base + '/', { waitUntil: 'load' });
  await A.fill('#in-nome', 'Ana');
  await A.click('#b-criar');
  await A.waitForFunction(() => document.querySelector('#home').hidden, { timeout: 15000 });
  const url = A.url();
  check('A criou a sala: ' + url.replace(base, ''), /[?&]sala=[A-Z0-9]{6}/.test(url));

  const B = await newPage();
  await B.goto(url, { waitUntil: 'load' });
  await B.waitForFunction(() => document.querySelectorAll('.vbox').length >= 2, { timeout: 20000 })
    .then(() => check('B vê 2 tiles', true)).catch(async () => check('B vê 2 tiles (viu ' + await tiles(B) + ')', false));
  await A.waitForFunction(() => document.querySelectorAll('.vbox').length >= 2, { timeout: 10000 })
    .then(() => check('A vê 2 tiles', true)).catch(async () => check('A vê 2 tiles (viu ' + await tiles(A) + ')', false));

  const waitRemoteVideo = pg => pg.waitForFunction(() => [...document.querySelectorAll('.vbox')]
    .filter(b => b.id !== 'v-eu')
    .some(b => { const v = b.querySelector('video');
      return v && v.srcObject && v.videoWidth > 0; }), { timeout: 20000 }).catch(() => {});
  await waitRemoteVideo(B);
  await waitRemoteVideo(A);
  check('mídia remota ao vivo em B (vídeo fake de A, videoWidth>0)', await remoteVideoLive(B));
  check('mídia remota ao vivo em A (vídeo fake de B)', await remoteVideoLive(A));
  await new Promise(r => setTimeout(r, 1500));
  const stA = await inboundBytes(A), stB = await inboundBytes(B);
  check(`RTP entrando em A (${stA.bytes} bytes, estados ${stA.states.join(',')})`, stA.bytes > 0);
  check(`RTP entrando em B (${stB.bytes} bytes, estados ${stB.states.join(',')})`, stB.bytes > 0);
  check('nome do par visível nos tiles', await B.evaluate(() =>
    [...document.querySelectorAll('.vnome')].some(el => el.textContent === 'Ana')));

  await A.fill('#chat-in', 'hello from Ana'); await A.press('#chat-in', 'Enter');
  await B.waitForFunction(() => document.body.innerText.includes('hello from Ana'), { timeout: 8000 })
    .then(() => check('chat A→B pelo data channel', true)).catch(() => check('chat A→B pelo data channel', false));
  await B.fill('#chat-in', 'hi Ana, got it'); await B.press('#chat-in', 'Enter');
  await A.waitForFunction(() => document.body.innerText.includes('hi Ana, got it'), { timeout: 8000 })
    .then(() => check('chat B→A pelo data channel', true)).catch(() => check('chat B→A pelo data channel', false));

  /* ── cenário 2: convidado em sala vazia vira host, dono entra depois ── */
  const C = await newPage();
  await C.goto(base + '/?sala=ZKMW9P', { waitUntil: 'load' });
  await C.waitForFunction(() => document.querySelector('#home').hidden, { timeout: 20000 });
  await new Promise(r => setTimeout(r, 6000)); /* timeout de 4s: C vira host */
  const D = await newPage();
  await D.goto(base + '/?sala=ZKMW9P', { waitUntil: 'load' });
  await D.waitForFunction(() => document.querySelectorAll('.vbox').length >= 2, { timeout: 25000 })
    .then(() => check('cenário 2: entrou no host tardio (2 tiles)', true))
    .catch(async () => check('cenário 2: host tardio (tiles=' + await tiles(D) + ')', false));
  await C.waitForFunction(() => document.querySelectorAll('.vbox').length >= 2, { timeout: 10000 })
    .then(() => check('cenário 2: host tardio vê o convidado', true))
    .catch(async () => check('cenário 2: host tardio vê o convidado (tiles=' + await tiles(C) + ')', false));

  await browser.close();
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(); turnServer.close();
  console.log(falhas ? `\nE2E LOCAL FALHOU: ${falhas}` : '\nE2E LOCAL OK: WebRTC real entre 2 contextos, sinalização local');
  process.exit(falhas ? 1 : 0);
})().catch(e => { console.error('E2E local erro fatal:', e); process.exit(1); });
