import { calculateSnoreScore, encodeWav16kMono } from './dsp-core.js?v=4';

const DB_NAME = 'sidesleep-db';
const DB_VERSION = 1;
const SETTINGS_KEY = 'sidesleep-settings-v1';

export const DEFAULT_SETTINGS = {
  sensitivity: 'medium',
  maxClips: 12,
  delayMinutes: 0
};

export const SETUP_LABELS = {
  side_left: 'Left side',
  side_right: 'Right side',
  body_pillow: 'Body pillow',
  back_bumper: 'Back support',
  elevated: 'Head raised',
  no_aid: 'Unassisted'
};

export const FACTOR_LABELS = {
  alcohol: 'Alcohol',
  congestion: 'Congestion',
  late_sleep: 'Late night',
  late_meal: 'Late meal'
};

export const WAKE_POS_LABELS = {
  side: 'On my side',
  back: 'On my back',
  unknown: 'Unsure'
};

export const WAKE_FEEL_LABELS = {
  fresh: 'Refreshed',
  okay: 'Okay',
  tired: 'Tired'
};

export const SIDE_AID_TAGS = new Set(['side_left', 'side_right', 'body_pillow', 'back_bumper']);

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(partial) {
  const next = { ...loadSettings(), ...partial };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('sessions')) {
        const s = db.createObjectStore('sessions', { keyPath: 'id' });
        s.createIndex('startedAt', 'startedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('clips')) {
        const c = db.createObjectStore('clips', { keyPath: 'id' });
        c.createIndex('sessionId', 'sessionId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function putSession(session) {
  const db = await openDb();
  const tx = db.transaction('sessions', 'readwrite');
  tx.objectStore('sessions').put(session);
  await txDone(tx);
  db.close();
}

export async function getAllSessions() {
  const db = await openDb();
  const tx = db.transaction('sessions', 'readonly');
  const req = tx.objectStore('sessions').getAll();
  const rows = await new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return rows.map(localizedSession).sort((a, b) => b.startedAt - a.startedAt);
}

export async function getSession(id) {
  const db = await openDb();
  const tx = db.transaction('sessions', 'readonly');
  const req = tx.objectStore('sessions').get(id);
  const row = await new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return localizedSession(row);
}

export async function deleteSession(id) {
  const db = await openDb();
  const clips = await getClipsForSession(id);
  const tx = db.transaction(['sessions', 'clips'], 'readwrite');
  tx.objectStore('sessions').delete(id);
  const clipStore = tx.objectStore('clips');
  for (const c of clips) clipStore.delete(c.id);
  await txDone(tx);
  db.close();
}

export async function putClip(clip) {
  const db = await openDb();
  const tx = db.transaction('clips', 'readwrite');
  tx.objectStore('clips').put(clip);
  await txDone(tx);
  db.close();
}

export async function deleteClip(id) {
  const db = await openDb();
  const tx = db.transaction('clips', 'readwrite');
  tx.objectStore('clips').delete(id);
  await txDone(tx);
  db.close();
}

export async function getClipsForSession(sessionId) {
  const db = await openDb();
  const tx = db.transaction('clips', 'readonly');
  const idx = tx.objectStore('clips').index('sessionId');
  const req = idx.getAll(sessionId);
  const rows = await new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return rows.sort((a, b) => a.timestampMs - b.timestampMs);
}

export async function clearDemoSessions() {
  const all = await getAllSessions();
  for (const s of all) {
    if (s.isDemo) await deleteSession(s.id);
  }
}

function makeSyntheticSnoreClipBlob(band = 'low') {
  // 4-second gentle synthetic snore sound (16kHz) so demo audio player works offline
  const sr = 16000;
  const len = sr * 4;
  const samples = new Float32Array(len);
  const f1 = band === 'mid' ? 820 : 155;
  const f2 = band === 'mid' ? 1180 : 310;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const burst =
      (t > 0.4 && t < 1.5 ? Math.sin(Math.PI * ((t - 0.4) / 1.1)) : 0) +
      (t > 2.3 && t < 3.4 ? Math.sin(Math.PI * ((t - 2.3) / 1.1)) : 0);
    const fundamental = Math.sin(2 * Math.PI * f1 * t) * 0.55 + Math.sin(2 * Math.PI * f2 * t) * 0.25;
    const flutter = 0.7 + 0.3 * Math.sin(2 * Math.PI * 24 * t);
    const noise = (Math.random() * 2 - 1) * 0.08;
    samples[i] = burst * flutter * (fundamental + noise) * (band === 'mid' ? 0.22 : 0.38);
  }
  return new Blob([encodeWav16kMono(samples)], { type: 'audio/wav' });
}

const demoNotes = [
  'Woke up on my side after a quiet night.',
  'The pillow behind my back stayed in place.',
  'Slightly congested tonight.',
  'Hugged a body pillow and slept on my side.',
  'Started on my side and woke up on my back.',
  'Had a drink before bed.',
  'Spent most of the night on my back.'
];

// Older demo rows use the same stable day IDs. Leave personal notes untouched.
function localizedSession(s) {
  if (!s?.isDemo) return s;
  const day = Number(s.id.split('_')[1]);
  return { ...s, note: demoNotes[day - 1] || '' };
}

export async function seedDemoSessions() {
  await clearDemoSessions();
  const now = Date.now();
  const dayMs = 86_400_000;

  const blueprints = [
    { daysAgo: 7, setups: ['no_aid'], factors: ['late_sleep'], wakePos: 'back', wakeFeel: 'tired', snoreRate: 0.26, maxTier: 3, lowRatio: 0.84 },
    { daysAgo: 6, setups: ['no_aid'], factors: ['alcohol'], wakePos: 'back', wakeFeel: 'tired', snoreRate: 0.31, maxTier: 3, lowRatio: 0.82 },
    { daysAgo: 5, setups: ['side_left'], factors: [], wakePos: 'back', wakeFeel: 'okay', snoreRate: 0.16, maxTier: 2, lowRatio: 0.68 },
    { daysAgo: 4, setups: ['side_left', 'body_pillow'], factors: [], wakePos: 'side', wakeFeel: 'fresh', snoreRate: 0.08, maxTier: 2, lowRatio: 0.48 },
    { daysAgo: 3, setups: ['side_right', 'body_pillow'], factors: ['congestion'], wakePos: 'side', wakeFeel: 'okay', snoreRate: 0.12, maxTier: 2, lowRatio: 0.42 },
    { daysAgo: 2, setups: ['side_left', 'body_pillow', 'back_bumper'], factors: [], wakePos: 'side', wakeFeel: 'fresh', snoreRate: 0.05, maxTier: 1, lowRatio: 0.36 },
    { daysAgo: 1, setups: ['side_left', 'body_pillow', 'back_bumper'], factors: [], wakePos: 'side', wakeFeel: 'fresh', snoreRate: 0.04, maxTier: 1, lowRatio: 0.32 }
  ];

  const demoLowBlob = makeSyntheticSnoreClipBlob('low');
  const demoMidBlob = makeSyntheticSnoreClipBlob('mid');

  for (const bp of blueprints) {
    const startDate = new Date(now - bp.daysAgo * dayMs);
    startDate.setHours(23, 15, 0, 0);
    const startedAt = startDate.getTime();
    const durationMin = 420; // 7h
    const endedAt = startedAt + durationMin * 60_000;
    const timeline = [];
    let totalSnoreSec = 0;
    let totalLowSec = 0;
    let totalMidSec = 0;

    for (let m = 0; m < durationMin; m++) {
      // Simulate realistic sleep cycles (supine roll-over often happens mid-to-late night)
      const cycleWave = Math.sin((m / 90) * Math.PI * 2) * 0.5 + 0.5;
      const prob = bp.snoreRate * (0.45 + 1.1 * cycleWave);
      let snoreSec = 0;
      let lowSec = 0;
      let midSec = 0;
      let maxTier = 0;
      let maxSnr = 0;
      if (((m * 37 + bp.daysAgo * 13) % 100) / 100 < prob) {
        snoreSec = 10 + ((m * 19 + bp.daysAgo * 7) % 34);
        maxTier = Math.min(bp.maxTier, snoreSec > 32 ? 3 : snoreSec > 20 ? 2 : 1);
        maxSnr = maxTier === 3 ? 25 : maxTier === 2 ? 18 : 12;
        const hash = ((m * 29 + bp.daysAgo * 11) % 100) / 100;
        if (hash < bp.lowRatio - 0.12) {
          lowSec = snoreSec;
        } else if (hash > bp.lowRatio + 0.18) {
          midSec = snoreSec;
        } else {
          lowSec = Math.round(snoreSec * bp.lowRatio * 10) / 10;
          midSec = Math.round((snoreSec - lowSec) * 10) / 10;
        }
        totalSnoreSec += snoreSec;
        totalLowSec = Math.round((totalLowSec + lowSec) * 10) / 10;
        totalMidSec = Math.round((totalMidSec + midSec) * 10) / 10;
      }
      timeline.push({ minuteIndex: m, snoreSec, lowSec, midSec, maxTier, maxSnr });
    }

    const id = `demo_${bp.daysAgo}_${startedAt}`;
    const snoreScore = calculateSnoreScore(timeline, durationMin);
    const session = {
      id,
      isDemo: true,
      startedAt,
      endedAt,
      durationMin,
      trackedMin: durationMin,
      snoreSec: totalSnoreSec,
      lowSnoreSec: totalLowSec,
      midSnoreSec: totalMidSec,
      snoreScore,
      maxTier: bp.maxTier,
      maxSnr: bp.maxTier === 3 ? 25.4 : bp.maxTier === 2 ? 18.2 : 12.6,
      setups: bp.setups,
      factors: bp.factors,
      wakePos: bp.wakePos,
      wakeFeel: bp.wakeFeel,
      note: demoNotes[bp.daysAgo - 1],
      timeline
    };
    await putSession(session);

    // Add 2 demo clips for the most recent and worst demo nights
    if (bp.daysAgo === 1 || bp.daysAgo === 6) {
      const clipBand = bp.daysAgo === 6 ? 'low' : 'mid';
      await putClip({
        id: `${id}_clip1`,
        sessionId: id,
        timestampMs: startedAt + 145 * 60_000,
        durationSec: 4.0,
        peakSnr: bp.maxTier === 3 ? 24.8 : 12.1,
        peakDb: bp.maxTier === 3 ? -26.5 : -39.2,
        tier: bp.maxTier,
        band: clipBand,
        excluded: false,
        blob: clipBand === 'mid' ? demoMidBlob : demoLowBlob
      });
    }
  }
}

export function formatClock(ts) {
  return new Date(ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

export function hasTracking(s) {
  return Number.isFinite(s.trackedMin) && s.trackedMin > 0 &&
    Number.isFinite(s.snoreSec) && s.snoreSec >= 0;
}

// A mic check is not a night. Progress waits for 30 minutes of real audio.
export const MIN_TRACKED_MIN = 30;

// Older saves stored the open-session length in trackedMin after the mic dropped.
// Each timeline row is one minute SideSleep actually wrote.
export function heardMin(s) {
  const rows = s.timeline?.length || 0;
  if (rows && Number.isFinite(s.trackedMin) && s.trackedMin > rows + 1) return rows;
  return Number.isFinite(s.trackedMin) ? s.trackedMin : 0;
}

export function comparable(s) {
  return hasTracking(s) && heardMin(s) >= MIN_TRACKED_MIN;
}

export function gapMinutes(s) {
  const tl = s.timeline || [];
  if (tl.length < 2) return 0;
  const first = tl[0].minuteIndex;
  const last = tl[tl.length - 1].minuteIndex;
  return Math.max(0, last - first + 1 - tl.length);
}

// Snore minutes per tracked hour. A few quiet seconds cannot move the average.
export function snorePerHour(rows) {
  const tracked = rows.reduce((sum, s) => sum + heardMin(s), 0);
  if (!tracked) return null;
  const snoreMin = rows.reduce((sum, s) => sum + (Number(s.snoreSec) || 0) / 60, 0);
  return snoreMin / (tracked / 60);
}

export function minuteBarGeometry(minuteCount) {
  const step = 286 / Math.max(1, minuteCount);
  const width = Math.min(12, step * 0.92);
  return { step, width };
}

function isoDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function isoTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function minuteBands(m) {
  if (!m) return { lowSec: 0, midSec: 0 };
  if (Number.isFinite(m.lowSec) || Number.isFinite(m.midSec)) {
    return { lowSec: Math.max(0, m.lowSec || 0), midSec: Math.max(0, m.midSec || 0) };
  }
  // Legacy rows only tracked the low band (80-550 Hz)
  return { lowSec: Math.max(0, m.snoreSec || 0), midSec: 0 };
}

export function sessionBands(s) {
  if (!s) return { lowSec: 0, midSec: 0 };
  if (Number.isFinite(s.lowSnoreSec) || Number.isFinite(s.midSnoreSec)) {
    return { lowSec: Math.max(0, s.lowSnoreSec || 0), midSec: Math.max(0, s.midSnoreSec || 0) };
  }
  const tl = s.timeline || [];
  if (tl.some((m) => Number.isFinite(m.lowSec) || Number.isFinite(m.midSec))) {
    let lowSec = 0;
    let midSec = 0;
    for (const m of tl) {
      const b = minuteBands(m);
      lowSec += b.lowSec;
      midSec += b.midSec;
    }
    return { lowSec: Math.round(lowSec * 10) / 10, midSec: Math.round(midSec * 10) / 10 };
  }
  return { lowSec: Math.max(0, s.snoreSec || 0), midSec: 0 };
}

export function buildCsvExport(sessions) {
  const headers = [
    'date',
    'start_time',
    'end_time',
    'duration_min',
    'snore_min',
    'low_snore_min',
    'mid_snore_min',
    'snore_pct',
    'snore_score',
    'max_tier',
    'setups',
    'factors',
    'wake_position',
    'wake_feel',
    'note',
    'is_demo'
  ];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [headers.join(',')];
  for (const s of sessions) {
    const start = new Date(s.startedAt);
    const end = new Date(s.endedAt);
    const bands = sessionBands(s);
    const snoreMin = hasTracking(s) ? (s.snoreSec / 60).toFixed(1) : '';
    const lowMin = hasTracking(s) ? (bands.lowSec / 60).toFixed(1) : '';
    const midMin = hasTracking(s) ? (bands.midSec / 60).toFixed(1) : '';
    const snorePct = hasTracking(s) ? ((s.snoreSec / 60 / s.trackedMin) * 100).toFixed(1) : '';
    lines.push(
      [
        isoDate(start),
        isoTime(start),
        isoTime(end),
        s.durationMin,
        snoreMin,
        lowMin,
        midMin,
        snorePct,
        hasTracking(s) ? s.snoreScore : '',
        hasTracking(s) ? s.maxTier : '',
        (s.setups || []).map((k) => SETUP_LABELS[k] || k).join('; '),
        (s.factors || []).map((k) => FACTOR_LABELS[k] || k).join('; '),
        WAKE_POS_LABELS[s.wakePos] || '',
        WAKE_FEEL_LABELS[s.wakeFeel] || '',
        s.note || '',
        s.isDemo ? 'true' : 'false'
      ]
        .map(esc)
        .join(',')
    );
  }
  return '\uFEFF' + lines.join('\n');
}
