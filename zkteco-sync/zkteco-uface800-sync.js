/**
 * May Harvest Corporation — ZKTeco uFace800 LAN -> Supabase Cloud Sync Agent
 *
 * Connects to ZKTeco uFace800 (TCP port 4370) on the plant LAN, pulls live
 * attendance punches, applies Smart Auto-Sequence + ZKTeco In/Out/Break states
 * + anti-double-tap cooldown, and pushes directly to Supabase Cloud so every
 * tap appears live on the Samsung Galaxy Tab A11 running:
 *   https://gmp-loose-item-monitoring.mayharvestcdc03.workers.dev/
 *
 * Usage:
 *   node zkteco-uface800-sync.js                  # continuous live polling
 *   node zkteco-uface800-sync.js --ip 192.168.1.201
 *   node zkteco-uface800-sync.js --test           # check device connection only
 *   node zkteco-uface800-sync.js --sync-users     # sync enrolled users to Masterlist
 *   node zkteco-uface800-sync.js --once           # run one poll cycle and exit
 */

const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'zkteco-config.json');
const STATE_PATH = path.join(__dirname, 'zkteco-sync-state.json');

const GMP_CHECKS = [
  'No signs of illness or open wounds',
  'Clean and proper assigned uniform',
  'Proper hairnet / cap coverage',
  'No jewelry, watches, or accessories',
  'Short, clean fingernails without polish',
  'Clean, enclosed safety footwear',
  'No perfumes or strong scents',
  'Proper handwashing completed',
  'Gloves clean and intact (if required)',
  'Mask worn properly (if required)',
  'No unauthorized personal items',
  'No food, drinks, gum, or tobacco',
  'Approved loose items declared'
];
const DECL_TEXT = 'I declare that the information and loose items listed above are complete and accurate.';

const args = process.argv.slice(2);
function getArg(flag, fallback) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}
const FLAG_TEST = args.includes('--test');
const FLAG_SYNC_USERS = args.includes('--sync-users');
const FLAG_ONCE = args.includes('--once');

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  const cfg = JSON.parse(raw);
  cfg.deviceIp = String(getArg('--ip', cfg.deviceIp || '192.168.1.201')).trim();
  cfg.devicePort = Number(getArg('--port', cfg.devicePort || 4370)) || 4370;
  cfg.pollIntervalSec = Math.max(5, Number(cfg.pollIntervalSec) || 10);
  cfg.cooldownMinutes = Math.max(0, Number(cfg.cooldownMinutes) ?? 3);
  cfg.lookbackHours = Math.max(4, Number(cfg.lookbackHours) || 18);
  cfg.useDevicePunchState = cfg.useDevicePunchState !== false;
  return cfg;
}

function loadState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const s = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
      if (s && Array.isArray(s.seenKeys)) return s;
    }
  } catch (_) {}
  return { seenKeys: [], lastSyncAt: null };
}

function saveState(state) {
  try {
    state.seenKeys = (state.seenKeys || []).slice(-10000);
    state.lastSyncAt = new Date().toISOString();
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.warn('[ZK Sync] Could not save state file:', err.message);
  }
}

// ---------------------------------------------------------------------------
// Shared Pure Logic Helpers (exported for unit tests)
// ---------------------------------------------------------------------------
const normId = (v) => String(v ?? '').trim().toUpperCase().replace(/\s+/g, '');
const normName = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const tIn = (r) => r.timeIn || r.timestamp;
const openBrk = (r) => {
  const arr = Array.isArray(r.breaks) ? r.breaks : [];
  const last = arr[arr.length - 1];
  return last && !last.in ? last : null;
};

function normalizeState(rawState) {
  if (rawState === undefined || rawState === null || rawState === '') return '';
  const v = String(rawState).trim().toLowerCase();
  if (v === '0' || v === 'in' || v === 'checkin' || v === 'check-in') return 'in';
  if (v === '1' || v === 'out' || v === 'checkout' || v === 'check-out') return 'out';
  if (v === '2' || v === 'bout' || v === 'breakout' || v === 'break-out') return 'breakOut';
  if (v === '3' || v === 'bin' || v === 'breakin' || v === 'break-in') return 'breakIn';
  return '';
}

function inferShiftByClock(dateObj) {
  const h = (dateObj || new Date()).getHours();
  if (h >= 6 && h < 14) return 'Day Shift';
  if (h >= 14 && h < 22) return 'Mid Shift';
  return 'Night Shift';
}

function resolveAgency(emp) {
  if (!emp || !emp.agency) return 'Direct';
  return emp.agency === 'Others' ? `Others (${emp.other || 'Unspecified'})` : emp.agency;
}

function resolveArea(emp) {
  if (!emp || !emp.area) return 'Others (Unassigned)';
  return emp.area === 'Others' ? `Others (${emp.areaOther || 'Unspecified'})` : emp.area;
}

function makePunchKey(userId, punchIso) {
  return `${normId(userId)}@${String(punchIso).slice(0, 16)}`;
}

function matchEmployee(spList, rawUserId) {
  const q = normId(rawUserId);
  if (!q || !Array.isArray(spList)) return null;
  const exactBio = spList.find((p) => p && normId(p.bioId) === q);
  if (exactBio) return exactBio;
  if (/^\d+$/.test(q)) {
    const stripped = q.replace(/^0+/, '') || '0';
    const bioMatches = spList.filter((p) => {
      const pb = normId(p && p.bioId);
      return /^\d+$/.test(pb) && ((pb.replace(/^0+/, '') || '0') === stripped);
    });
    if (bioMatches.length === 1) return bioMatches[0];
  }
  const exactNo = spList.find((p) => p && normId(p.empNo) === q);
  if (exactNo) return exactNo;
  if (/^\d+$/.test(q)) {
    const stripped = q.replace(/^0+/, '') || '0';
    const noMatches = spList.filter((p) => {
      const pn = normId(p && p.empNo);
      return /^\d+$/.test(pn) && ((pn.replace(/^0+/, '') || '0') === stripped);
    });
    if (noMatches.length === 1) return noMatches[0];
  }
  return null;
}

function latestPunchMs(r) {
  let max = new Date(tIn(r)).getTime() || 0;
  (r.breaks || []).forEach((b) => {
    const bo = b && b.out ? new Date(b.out).getTime() : 0;
    const bi = b && b.in ? new Date(b.in).getTime() : 0;
    if (bo > max) max = bo;
    if (bi > max) max = bi;
  });
  if (r.timeOut) {
    const to = new Date(r.timeOut).getTime() || 0;
    if (to > max) max = to;
  }
  return max;
}

function findActiveRecordAt(records, emp, punchMs, lookbackHours = 18) {
  const eno = normId(emp.empNo);
  const nk = normName(emp.name);
  const maxAgeMs = lookbackHours * 3600 * 1000;
  return (records || [])
    .filter((r) => {
      if (!r || r.timeOut) return false;
      const inMs = new Date(tIn(r)).getTime();
      if (!Number.isFinite(inMs) || inMs > punchMs || (punchMs - inMs) > maxAgeMs) return false;
      if (eno && r.empNo && normId(r.empNo) === eno) return true;
      if (nk && normName(r.person) === nk) return true;
      return false;
    })
    .sort((a, b) => new Date(tIn(b)) - new Date(tIn(a)))[0] || null;
}

function applyPunchToDataset(dataset, punch, opts = {}) {
  const records = dataset.records = Array.isArray(dataset.records) ? dataset.records : [];
  const sp = Array.isArray(dataset.sp) ? dataset.sp : [];
  const cooldownMs = Math.max(0, Number(opts.cooldownMinutes ?? 3)) * 60000;
  const lookbackHours = Math.max(4, Number(opts.lookbackHours ?? 18));
  const useState = opts.useDevicePunchState !== false;
  const source = opts.deviceName || 'ZKTeco uFace800';

  const userId = String(punch.userId || punch.bioId || '').trim();
  const punchDate = new Date(punch.timestamp || punch.recordTime);
  if (!userId || Number.isNaN(punchDate.getTime())) return { status: 'invalid' };

  const punchIso = punchDate.toISOString();
  const punchMs = punchDate.getTime();
  const punchKey = makePunchKey(userId, punchIso);

  // Deduplicate across all records
  const alreadyExists = records.some((r) => Array.isArray(r.bioPunches) && r.bioPunches.includes(punchKey));
  if (alreadyExists) return { status: 'duplicate', punchKey };

  const emp = matchEmployee(sp, userId);
  if (!emp) return { status: 'unlinked', userId, punchKey };

  const active = findActiveRecordAt(records, emp, punchMs, lookbackHours);
  if (active && active.status === 'Not Permitted') return { status: 'not_permitted', person: emp.name, punchKey };

  let action = useState ? normalizeState(punch.state) : '';
  if (!action) {
    if (active && cooldownMs > 0) {
      const lastMs = latestPunchMs(active);
      if (lastMs > 0 && punchMs >= lastMs && (punchMs - lastMs) < cooldownMs) {
        return { status: 'cooldown', person: emp.name, punchKey };
      }
    }
    if (!active) action = 'in';
    else if (openBrk(active)) action = 'breakIn';
    else if ((active.breaks || []).length === 0) action = 'breakOut';
    else action = 'out';
  }

  const looseStr = (r) => {
    const arr = Array.isArray(r && r.looseItemList) ? r.looseItemList : [];
    return arr.length ? arr.map((i) => `${i.item} x${i.qty}`).join(', ') : (r && r.looseItems) || '';
  };

  if (action === 'in') {
    if (active) return { status: 'already_in', person: emp.name, punchKey };
    const rec = {
      id: `${punchMs}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: punchIso,
      empNo: emp.empNo || '',
      person: emp.name,
      timeIn: punchIso,
      timeOut: '',
      agency: resolveAgency(emp),
      area: resolveArea(emp),
      shift: emp.shift || inferShiftByClock(punchDate),
      dress: emp.dress || 'Production Uniform',
      checks: GMP_CHECKS.map((label) => ({ label, ok: true })),
      gmpRemarks: `Auto-logged via ${source} (ID: ${userId})`,
      looseItems: '',
      looseItemList: [],
      declaration: DECL_TEXT,
      status: 'Pending Verification',
      remarks: '',
      autoHold: false,
      bioSource: source,
      bioId: emp.bioId || userId,
      bioPunches: [punchKey]
    };
    records.unshift(rec);
    return { status: 'applied', action: 'in', person: emp.name, punchKey, punchIso };
  }

  if (action === 'breakOut') {
    if (!active || openBrk(active)) return { status: 'skipped', reason: 'no_active_or_on_break', person: emp.name, punchKey };
    active.breaks = Array.isArray(active.breaks) ? active.breaks : [];
    active.breaks.push({ out: punchIso, in: '', outItems: looseStr(active), source });
    active.bioPunches = Array.from(new Set([...(active.bioPunches || []), punchKey]));
    return { status: 'applied', action: 'breakOut', person: emp.name, punchKey, punchIso };
  }

  if (action === 'breakIn') {
    if (!active) return { status: 'skipped', reason: 'no_active', person: emp.name, punchKey };
    const b = openBrk(active);
    if (!b) return { status: 'skipped', reason: 'no_open_break', person: emp.name, punchKey };
    b.in = punchIso;
    b.inItems = b.outItems !== undefined ? b.outItems : looseStr(active);
    b.inSource = source;
    active.bioPunches = Array.from(new Set([...(active.bioPunches || []), punchKey]));
    return { status: 'applied', action: 'breakIn', person: emp.name, punchKey, punchIso };
  }

  if (action === 'out') {
    if (!active) return { status: 'skipped', reason: 'no_active', person: emp.name, punchKey };
    const ob = openBrk(active);
    if (ob) {
      ob.in = punchIso;
      ob.inItems = ob.outItems !== undefined ? ob.outItems : looseStr(active);
      ob.autoClosedOnOut = true;
    }
    active.timeOut = punchIso;
    active.timeOutItems = looseStr(active);
    active.timeOutSource = source;
    active.bioPunches = Array.from(new Set([...(active.bioPunches || []), punchKey]));
    return { status: 'applied', action: 'out', person: emp.name, punchKey, punchIso };
  }

  return { status: 'skipped', punchKey };
}

// ---------------------------------------------------------------------------
// Supabase REST helpers
// ---------------------------------------------------------------------------
async function pullSupabase(cfg) {
  const url = `${cfg.supabaseUrl}/rest/v1/party_sync?room=eq.${encodeURIComponent(cfg.supabaseRoom)}&select=data,updated_at`;
  const res = await fetch(url, {
    headers: { apikey: cfg.supabaseKey, Authorization: `Bearer ${cfg.supabaseKey}` }
  });
  if (!res.ok) throw new Error(`Supabase GET failed (${res.status})`);
  const rows = await res.json();
  if (Array.isArray(rows) && rows[0] && rows[0].data) return rows[0].data;
  return { records: [], weeks: {}, notedWeeks: {}, sp: [], spUpdatedAt: 0, sigs: [], sigsUpdatedAt: 0, docControl: null, updatedAt: Date.now() };
}

async function pushSupabase(cfg, data) {
  data.updatedAt = Date.now();
  const url = `${cfg.supabaseUrl}/rest/v1/party_sync`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      apikey: cfg.supabaseKey,
      Authorization: `Bearer ${cfg.supabaseKey}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates'
    },
    body: JSON.stringify({ room: cfg.supabaseRoom, data, updated_at: new Date().toISOString() })
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Supabase POST failed (${res.status}): ${txt.slice(0, 120)}`);
  }
}

// ---------------------------------------------------------------------------
// ZKTeco uFace800 LAN Poller
// ---------------------------------------------------------------------------
async function readDevice(cfg, includeUsers = false) {
  const ZKLib = require('zkteco-js');
  const zk = new ZKLib(cfg.deviceIp, cfg.devicePort, 10000, 4000);
  try {
    await zk.createSocket();
    const users = includeUsers ? await zk.getUsers() : null;
    const logs = await zk.getAttendances();
    return {
      users: users && Array.isArray(users.data) ? users.data : [],
      logs: logs && Array.isArray(logs.data) ? logs.data : []
    };
  } finally {
    try { await zk.disconnect(); } catch (_) {}
  }
}

async function runSyncUsers(cfg) {
  console.log(`[ZK Sync] Connecting to ${cfg.deviceIp}:${cfg.devicePort} to read users...`);
  const { users } = await readDevice(cfg, true);
  console.log(`[ZK Sync] Found ${users.length} enrolled user(s) on ${cfg.deviceName}.`);
  const dataset = await pullSupabase(cfg);
  dataset.sp = Array.isArray(dataset.sp) ? dataset.sp : [];
  let added = 0;
  let linked = 0;
  for (const u of users) {
    const userId = String(u.userId || u.uid || '').trim();
    const uName = String(u.name || '').trim();
    if (!userId) continue;
    const byBio = matchEmployee(dataset.sp, userId);
    if (byBio) {
      if (!byBio.bioId) { byBio.bioId = userId; linked++; }
      continue;
    }
    const byName = uName ? dataset.sp.find((p) => normName(p.name) === normName(uName)) : null;
    if (byName) {
      byName.bioId = userId;
      linked++;
      continue;
    }
    if (uName) {
      dataset.sp.push({ empNo: userId, name: uName, bioId: userId, webauthnCredId: '', agency: '', other: '', area: '', areaOther: '', shift: '', dress: '' });
      added++;
    }
  }
  if (added > 0 || linked > 0) {
    dataset.spUpdatedAt = Date.now();
    await pushSupabase(cfg, dataset);
    console.log(`[ZK Sync] Masterlist updated in Supabase -> ${added} added, ${linked} linked by bioId.`);
  } else {
    console.log('[ZK Sync] All enrolled users are already linked in Masterlist.');
  }
}

async function pollOnce(cfg, state) {
  const { logs } = await readDevice(cfg, false);
  const cutoffMs = Date.now() - (cfg.lookbackHours * 3600 * 1000);
  const seen = new Set(state.seenKeys || []);

  const candidates = logs
    .map((l) => ({
      userId: String(l.deviceUserId || l.userId || l.user_id || '').trim(),
      timestamp: l.recordTime || l.timestamp || l.attTime,
      state: l.inOutState ?? l.state ?? l.status ?? ''
    }))
    .filter((l) => l.userId && l.timestamp)
    .filter((l) => {
      const ms = new Date(l.timestamp).getTime();
      return Number.isFinite(ms) && ms >= cutoffMs;
    })
    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

  const fresh = candidates.filter((c) => !seen.has(makePunchKey(c.userId, new Date(c.timestamp).toISOString())));
  if (!fresh.length) {
    console.log(`[ZK Sync] ${new Date().toLocaleTimeString()} — ${logs.length} log(s) checked, 0 new.`);
    return;
  }

  const dataset = await pullSupabase(cfg);
  let applied = 0;
  let unlinkedIds = new Set();
  for (const p of fresh) {
    const res = applyPunchToDataset(dataset, p, cfg);
    if (res.punchKey) seen.add(res.punchKey);
    if (res.status === 'applied') {
      applied++;
      console.log(`  [+] ${res.action.toUpperCase()} -> ${res.person} (${p.userId}) @ ${new Date(res.punchIso).toLocaleTimeString()}`);
    } else if (res.status === 'unlinked') {
      unlinkedIds.add(p.userId);
    } else if (res.status === 'cooldown') {
      console.log(`  [~] Cooldown skipped -> ${res.person} (${p.userId})`);
    }
  }

  state.seenKeys = Array.from(seen);
  saveState(state);

  if (applied > 0) {
    dataset.records.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
    await pushSupabase(cfg, dataset);
    console.log(`[ZK Sync] Synced ${applied} new punch(es) to Supabase Cloud!`);
  }
  if (unlinkedIds.size > 0) {
    console.log(`[ZK Sync] Unlinked uFace800 User ID(s): ${Array.from(unlinkedIds).join(', ')} (link in Masterlist or run --sync-users)`);
  }
}

async function main() {
  const cfg = loadConfig();
  if (FLAG_TEST) {
    console.log(`[ZK Test] Connecting to ${cfg.deviceName} at ${cfg.deviceIp}:${cfg.devicePort}...`);
    const { users, logs } = await readDevice(cfg, true);
    console.log(`[ZK Test] CONNECTED! Users: ${users.length}, Attendance logs: ${logs.length}`);
    console.log('[ZK Test] Last 5 logs:', logs.slice(-5));
    return;
  }
  if (FLAG_SYNC_USERS) {
    await runSyncUsers(cfg);
    return;
  }

  const state = loadState();
  console.log(`[ZK Sync] Starting live sync for ${cfg.deviceName} (${cfg.deviceIp}:${cfg.devicePort}) -> Supabase room "${cfg.supabaseRoom}"`);
  console.log(`[ZK Sync] Poll interval: ${cfg.pollIntervalSec}s | Cooldown: ${cfg.cooldownMinutes} min | Use device state: ${cfg.useDevicePunchState}`);

  do {
    try {
      await pollOnce(cfg, state);
    } catch (err) {
      console.warn(`[ZK Sync] Poll error (${new Date().toLocaleTimeString()}): ${err.message}`);
    }
    if (FLAG_ONCE) break;
    await new Promise((r) => setTimeout(r, cfg.pollIntervalSec * 1000));
  } while (true);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[ZK Sync] Fatal:', err.message);
    process.exit(1);
  });
}

module.exports = {
  normalizeState,
  makePunchKey,
  matchEmployee,
  findActiveRecordAt,
  applyPunchToDataset
};
