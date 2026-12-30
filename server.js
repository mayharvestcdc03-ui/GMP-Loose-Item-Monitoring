const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = __dirname;
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'gmp-data.json');

function ensureDataFile() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DATA_FILE)) {
    const initial = { records: [], weeks: {}, notedWeeks: {}, sp: [], sigs: [], sigsUpdatedAt: 0, docControl: null, recordsResetAt: 0, updatedAt: Date.now() };
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2), 'utf-8');
  }
}

function readData() {
  ensureDataFile();
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch (e) {
    return { records: [], weeks: {}, notedWeeks: {}, sp: [], sigs: [], sigsUpdatedAt: 0, docControl: null, recordsResetAt: 0, updatedAt: Date.now() };
  }
}

function writeData(data) {
  ensureDataFile();
  data.updatedAt = Date.now();
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf-8');
  return data;
}

function mergeData(existing, incoming) {
  const exReset = Number(existing.recordsResetAt) || 0;
  const inReset = Number(incoming.recordsResetAt) || 0;
  let mergedRecords = [];
  let mergedWeeks = {};
  let mergedNoted = {};
  let mergedResetAt = Math.max(exReset, inReset);

  if (inReset > exReset) {
    mergedRecords = Array.isArray(incoming.records) ? [...incoming.records] : [];
    mergedWeeks = incoming.weeks ? { ...incoming.weeks } : {};
    mergedNoted = incoming.notedWeeks ? { ...incoming.notedWeeks } : {};
  } else if (exReset > inReset) {
    mergedRecords = Array.isArray(existing.records) ? [...existing.records] : [];
    mergedWeeks = existing.weeks ? { ...existing.weeks } : {};
    mergedNoted = existing.notedWeeks ? { ...existing.notedWeeks } : {};
  } else {
    const recordMap = new Map();

    // Existing records
    for (const r of existing.records || []) {
      if (r && r.id) recordMap.set(r.id, r);
    }

    // Incoming records
    for (const r of incoming.records || []) {
      if (!r || !r.id) continue;
      if (!recordMap.has(r.id)) {
        recordMap.set(r.id, r);
      } else {
        const cur = recordMap.get(r.id);
        const merged = { ...cur, ...r };

        // Keep existing decision if incoming is still pending
        if (cur.status && cur.status !== 'Pending Verification' && r.status === 'Pending Verification') {
          merged.status = cur.status;
          merged.verifiedBy = cur.verifiedBy;
          merged.verifierSig = cur.verifierSig;
          merged.decidedAt = cur.decidedAt;
          merged.violation = cur.violation;
          merged.remarks = cur.remarks;
        }

        // Keep existing timeout if incoming lacks it
        if (cur.timeOut && !r.timeOut) {
          merged.timeOut = cur.timeOut;
          merged.timeOutItems = cur.timeOutItems;
        }

        // Keep longest break history; if equal length, prefer the one with more completed Break In timestamps
        const curBreaks = Array.isArray(cur.breaks) ? cur.breaks : [];
        const incBreaks = Array.isArray(r.breaks) ? r.breaks : [];
        const curDone = curBreaks.filter(b => b && b.in).length;
        const incDone = incBreaks.filter(b => b && b.in).length;
        if (curBreaks.length > incBreaks.length || (curBreaks.length === incBreaks.length && curDone > incDone)) {
          merged.breaks = curBreaks;
        }

        // Union deduplicated biometric punch keys so re-imports never duplicate
        const pSet = new Set([...(Array.isArray(cur.bioPunches) ? cur.bioPunches : []), ...(Array.isArray(r.bioPunches) ? r.bioPunches : [])].filter(Boolean));
        if (pSet.size) merged.bioPunches = Array.from(pSet);

        recordMap.set(r.id, merged);
      }
    }

    // Sort descending by timestamp
    mergedRecords = Array.from(recordMap.values()).sort((a, b) => {
      return new Date(b.timestamp || 0) - new Date(a.timestamp || 0);
    });

    mergedWeeks = { ...(existing.weeks || {}), ...(incoming.weeks || {}) };
    mergedNoted = { ...(existing.notedWeeks || {}), ...(incoming.notedWeeks || {}) };
  }

  // Merge saved personnel (preserve bioId and webauthnCredId; honor spUpdatedAt when provided)
  const exSpTs = Number(existing.spUpdatedAt) || 0;
  const inSpTs = Number(incoming.spUpdatedAt) || 0;
  let mergedSp = [];
  let mergedSpTs = Math.max(exSpTs, inSpTs);
  if (inSpTs > exSpTs && Array.isArray(incoming.sp)) {
    mergedSp = incoming.sp.filter(p => p && (p.name || p.empNo || p.bioId));
  } else if (exSpTs > inSpTs && Array.isArray(existing.sp)) {
    mergedSp = existing.sp.filter(p => p && (p.name || p.empNo || p.bioId));
  } else {
    const spMap = new Map();
    const spKeyFn = p => {
      const eno = p && p.empNo ? String(p.empNo).trim().toUpperCase().replace(/\s+/g, '') : '';
      return eno ? 'no:' + eno : 'nm:' + String(p.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
    };
    for (const p of [...(existing.sp || []), ...(incoming.sp || [])]) {
      if (!p || (!p.name && !p.empNo && !p.bioId)) continue;
      const k = spKeyFn(p);
      const prev = spMap.get(k);
      spMap.set(k, prev ? {
        ...prev,
        ...p,
        empNo: p.empNo || prev.empNo || '',
        name: p.name || prev.name || '',
        bioId: p.bioId || prev.bioId || '',
        webauthnCredId: p.webauthnCredId || prev.webauthnCredId || '',
        faceDescriptors: (Array.isArray(p.faceDescriptors) && p.faceDescriptors.length) ? p.faceDescriptors : (Array.isArray(prev.faceDescriptors) ? prev.faceDescriptors : []),
        agency: p.agency || prev.agency || '',
        other: p.agency ? (p.other || '') : (prev.other || ''),
        area: p.area || prev.area || '',
        areaOther: p.area ? (p.areaOther || '') : (prev.areaOther || ''),
        shift: p.shift || prev.shift || '',
        dress: p.dress || prev.dress || ''
      } : p);
    }
    mergedSp = Array.from(spMap.values());
  }

  const exDc = existing.docControl || null;
  const inDc = incoming.docControl || null;
  let mergedDocControl = exDc || inDc;
  if (exDc && inDc) {
    const exTs = Number(exDc.updatedAt) || 0;
    const inTs = Number(inDc.updatedAt) || 0;
    mergedDocControl = inTs >= exTs ? inDc : exDc;
  }

  const exSigTs = Number(existing.sigsUpdatedAt) || 0;
  const inSigTs = Number(incoming.sigsUpdatedAt) || 0;
  let mergedSigs = Array.isArray(existing.sigs) ? existing.sigs : [];
  let mergedSigsTs = exSigTs;
  if (Array.isArray(incoming.sigs)) {
    if (inSigTs > exSigTs) {
      mergedSigs = incoming.sigs;
      mergedSigsTs = inSigTs;
    } else if (inSigTs === 0 && exSigTs === 0 && incoming.sigs.length) {
      const sigMap = new Map();
      for (const s of [...mergedSigs, ...incoming.sigs]) {
        if (s && s.name && s.signature) sigMap.set(String(s.name).trim().toLowerCase().replace(/\s+/g, ' '), s);
      }
      mergedSigs = Array.from(sigMap.values());
    }
  }

  return {
    records: mergedRecords,
    weeks: mergedWeeks,
    notedWeeks: mergedNoted,
    sp: mergedSp,
    spUpdatedAt: mergedSpTs,
    sigs: mergedSigs,
    sigsUpdatedAt: mergedSigsTs,
    docControl: mergedDocControl,
    recordsResetAt: mergedResetAt,
    updatedAt: Date.now()
  };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  let reqPath = decodeURI(req.url.split('?')[0]);

  // REST API Endpoints
  if (reqPath === '/api/data' && req.method === 'GET') {
    const data = readData();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(data));
  }

  if (reqPath === '/api/sync' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const incoming = JSON.parse(body || '{}');
        const existing = readData();
        const merged = mergeData(existing, incoming);
        writeData(merged);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(merged));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (reqPath === '/api/clear' && req.method === 'POST') {
    const existing = readData();
    const emptyData = { records: [], weeks: {}, notedWeeks: {}, sp: [], sigs: existing.sigs || [], sigsUpdatedAt: existing.sigsUpdatedAt || 0, docControl: existing.docControl || null, recordsResetAt: Date.now(), updatedAt: Date.now() };
    writeData(emptyData);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ success: true }));
  }

  // Static files
  if (reqPath === '/' || reqPath === '') {
    reqPath = '/index.html';
  }

  let filePath = path.join(PUBLIC_DIR, reqPath);

  // Prevent directory traversal attacks
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('403 Forbidden');
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      filePath = path.join(PUBLIC_DIR, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('500 Internal Server Error');
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`GMP Loose Item Monitoring server running on http://0.0.0.0:${PORT}`);
});
