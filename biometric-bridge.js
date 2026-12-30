/**
 * May Harvest Corporation — Optional Local USB Biometrics / Fingerprint Bridge
 * Zero-dependency Node.js server listening on 127.0.0.1:4371.
 *
 * Bridges vendor-SDK USB fingerprint readers (e.g., ZKTeco Live20R, DigitalPersona)
 * or local attendance log files directly into the open GMP Loose Item Monitoring
 * "Biometrics Tap" browser tab using Server-Sent Events (SSE).
 *
 * Usage:
 *   node biometric-bridge.js
 *   node biometric-bridge.js --watch "C:\path\to\punches.csv"
 *   node biometric-bridge.js --port 4371
 *
 * HTTP Endpoints:
 *   GET  /health   -> { ok: true, clients, port, watchFile }
 *   GET  /events   -> SSE stream broadcasting { bioId, empNo, mode, source, ts }
 *   POST /punch    -> Accepts JSON { bioId, empNo, mode, source } and broadcasts immediately
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
function getArg(flag, fallback) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

const PORT = Number(getArg('--port', process.env.BIO_BRIDGE_PORT || 4371)) || 4371;
const HOST = '127.0.0.1';
const WATCH_FILE = getArg('--watch', '');

const clients = new Set();

function normalizeMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === '0' || v === 'in' || v === 'check-in' || v === 'checkin' || v === 'timein' || v === 'time-in') return 'in';
  if (v === '1' || v === 'out' || v === 'check-out' || v === 'checkout' || v === 'timeout' || v === 'time-out') return 'out';
  if (v === '2' || v === 'bout' || v === 'breakout' || v === 'break-out' || v === 'break_out') return 'breakOut';
  if (v === '3' || v === 'bin' || v === 'breakin' || v === 'break-in' || v === 'break_in') return 'breakIn';
  return '';
}

function broadcastPunch(payload) {
  const bioId = String(payload.bioId || payload.empNo || payload.id || '').trim();
  if (!bioId) return null;
  const event = {
    bioId,
    empNo: String(payload.empNo || '').trim(),
    mode: normalizeMode(payload.mode || payload.state || payload.status || ''),
    source: String(payload.source || 'USB Bridge').trim(),
    ts: payload.ts || new Date().toISOString()
  };
  const dataLine = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) {
    try {
      res.write(dataLine);
    } catch (_) {
      clients.delete(res);
    }
  }
  console.log(`[Bio Bridge] Broadcasted punch -> ID=${event.bioId} mode=${event.mode || 'auto'} source=${event.source} clients=${clients.size}`);
  return event;
}

// Optional file watcher for vendor software writing punch lines (CSV or tab-delimited)
let watchOffset = 0;
let watchBuf = '';
function parseWatchLine(line) {
  const clean = String(line || '').trim();
  if (!clean) return;
  const parts = clean.split(/[,\t|;]+/).map(s => s.trim()).filter(Boolean);
  if (!parts.length) return;
  const first = parts[0];
  if (/^(bioid|biometricid|empno|employeeno|id|userid)$/i.test(first)) return; // header row
  const mode = parts.length >= 2 ? normalizeMode(parts[1]) : (parts.length >= 3 ? normalizeMode(parts[2]) : '');
  broadcastPunch({ bioId: first, mode, source: 'USB Punch File' });
}

if (WATCH_FILE) {
  const absWatch = path.resolve(WATCH_FILE);
  try {
    if (fs.existsSync(absWatch)) watchOffset = fs.statSync(absWatch).size;
  } catch (_) {}
  console.log(`[Bio Bridge] Watching punch file: ${absWatch}`);
  setInterval(() => {
    try {
      if (!fs.existsSync(absWatch)) return;
      const stat = fs.statSync(absWatch);
      if (stat.size < watchOffset) {
        watchOffset = 0;
        watchBuf = '';
      }
      if (stat.size === watchOffset) return;
      const stream = fs.createReadStream(absWatch, { start: watchOffset, end: stat.size - 1, encoding: 'utf8' });
      watchOffset = stat.size;
      stream.on('data', chunk => {
        watchBuf += chunk;
        const lines = watchBuf.split(/\r?\n/);
        watchBuf = lines.pop() || '';
        lines.forEach(parseWatchLine);
      });
    } catch (err) {
      console.warn('[Bio Bridge] Watch read error:', err.message);
    }
  }, 500);
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const reqPath = decodeURI((req.url || '/').split('?')[0]);

  if (reqPath === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, clients: clients.size, port: PORT, watchFile: WATCH_FILE || null }));
  }

  if (reqPath === '/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive'
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, port: PORT })}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (reqPath === '/punch' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 65536) req.destroy();
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const evt = broadcastPunch(parsed);
        if (!evt) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: false, error: 'Missing bioId / empNo field.' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: true, event: evt, clients: clients.size }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: 'Not found. Use /health, /events, or POST /punch.' }));
});

// Keep-alive heartbeat so browser EventSource stays open
setInterval(() => {
  for (const res of clients) {
    try { res.write(': ping\n\n'); } catch (_) { clients.delete(res); }
  }
}, 20000);

server.listen(PORT, HOST, () => {
  console.log(`[Bio Bridge] Listening on http://${HOST}:${PORT}`);
  console.log(`[Bio Bridge] Browser SSE: http://${HOST}:${PORT}/events | Punch API: POST http://${HOST}:${PORT}/punch`);
});
