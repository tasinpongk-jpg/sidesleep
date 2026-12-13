import {
  formatClock,
  hasTracking,
  heardMin,
  comparable,
  gapMinutes,
  snorePerHour,
  minuteBarGeometry,
  minuteBands,
  sessionBands,
  MIN_TRACKED_MIN,
  loadSettings,
  saveSettings,
  putSession,
  getAllSessions,
  getSession,
  deleteSession,
  putClip,
  deleteClip,
  getClipsForSession,
  seedDemoSessions,
  clearDemoSessions,
  buildCsvExport,
  SETUP_LABELS,
  FACTOR_LABELS,
  WAKE_POS_LABELS,
  WAKE_FEEL_LABELS,
  SIDE_AID_TAGS
} from './db.js?v=4';
import { SleepAudioEngine } from './audio-engine.js?v=4';
import { calculateSnoreScore } from './dsp-core.js?v=4';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  settings: loadSettings(),
  selectedSetups: new Set(),
  selectedFactors: new Set(),
  activeTab: 'tonight',
  detailSessionId: null,
  timelineMode: 'band',
  micTestEngine: null,
  sleepEngine: null,
  activeSession: null,
  trackedMs: 0,
  lastTick: null,
  credited: new WeakSet(),
  activeClips: [],
  pendingCheckinSessionId: null,
  checkinWakePos: '',
  checkinWakeFeel: '',
  oledDimTimer: null,
  clockTimer: null,
  burnInTimer: null,
  playingAudio: null,
  playingClipId: null
};

// ---------- Helpers ----------
function showToast(msg) {
  const el = $('#toast');
  (document.querySelector('dialog[open]') || document.body).append(el);
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 2800);
}

function formatDate(ts, options = { weekday: 'short', month: 'short', day: 'numeric' }) {
  return new Date(ts).toLocaleDateString('en-US', options);
}

function formatDuration(mins) {
  if (!Number.isFinite(mins) || mins < 1) return mins > 0 ? `${Math.max(1, Math.round(mins * 60))}s` : 'under 1 min';
  const whole = Math.round(mins);
  return whole >= 60 ? `${Math.floor(whole / 60)}h ${whole % 60}m` : `${whole} min`;
}

function nights(n) {
  return `${n} ${n === 1 ? 'night' : 'nights'}`;
}

function updateDate() {
  $('#today').textContent = formatDate(Date.now(), { weekday: 'long', month: 'long', day: 'numeric' });
}

function formatElapsed(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

const tierNames = ['Quiet', 'Light', 'Moderate', 'Loud'];
const tierLabel = tier => tierNames[tier] || 'Unknown';
const bandShort = band => (band === 'mid' ? 'Mid band' : 'Low band');

function scoreLabel(score) {
  if (score <= 12) return 'Quiet';
  if (score <= 25) return 'Light snoring';
  if (score <= 50) return 'Moderate snoring';
  return 'Heavy snoring';
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function stopClipPlayback() {
  if (state.playingAudio) {
    state.playingAudio.pause();
    URL.revokeObjectURL(state.playingAudio._url);
    state.playingAudio = null;
    state.playingClipId = null;
  }
}

// ---------- Tabs & Initialization ----------
function switchTab(tab) {
  stopClipPlayback();
  if (state.micTestEngine && tab !== 'tonight') toggleMicTest();
  state.activeTab = tab;
  window.scrollTo(0, 0);
  updateDate();
  setDetailHeader(false);
  $$('.tab-btn').forEach(b => {
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  $$('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
  if (tab === 'history') {
    state.detailSessionId = null;
    renderHistory();
  } else if (tab === 'progress') {
    renderProgress();
  } else if (tab === 'tonight') {
    renderLastNightBanner();
  }
}

function syncPressed() {
  $$('.chip, .seg-btn').forEach(b => b.setAttribute('aria-pressed', b.matches('.selected, .active')));
}

function syncSettingsUI() {
  $$('#delay-selector .seg-btn').forEach((b) =>
    b.classList.toggle('active', Number(b.dataset.delay) === state.settings.delayMinutes)
  );
  $$('#sensitivity-selector .seg-btn').forEach((b) =>
    b.classList.toggle('active', b.dataset.sens === state.settings.sensitivity)
  );
  $$('#maxclips-selector .seg-btn').forEach((b) =>
    b.classList.toggle('active', Number(b.dataset.clips) === state.settings.maxClips)
  );
  $$('#setup-chips .chip').forEach((c) =>
    c.classList.toggle('selected', state.selectedSetups.has(c.dataset.tag))
  );
  $$('#factor-chips .chip').forEach((c) =>
    c.classList.toggle('selected', state.selectedFactors.has(c.dataset.factor))
  );
  syncPressed();
}

// ---------- Mic Test Mode ----------
async function toggleMicTest() {
  const btn = $('#btn-mic-test');
  const meterWrap = $('#mic-meter-wrap');
  const statusEl = $('#mic-test-status');

  if (btn.disabled) return;
  if (state.micTestEngine) {
    btn.disabled = true;
    await state.micTestEngine.stop();
    btn.disabled = false;
    state.micTestEngine = null;
    btn.textContent = 'Test mic';
    $('#mic-detect-pill').textContent = 'Test before bed';
    $('#mic-detect-pill').classList.remove('snore');
    meterWrap.classList.add('hidden');
    statusEl.textContent = '';
    return;
  }

  let engine;
  try {
    btn.disabled = true;
    $('#btn-start-sleep').disabled = true;
    $('#mic-detect-pill').textContent = 'Connecting…';
    statusEl.textContent = 'Requesting microphone access…';
    engine = new SleepAudioEngine({
      sensitivity: state.settings.sensitivity,
      captureClips: false,
      onTick: (t) => {
        const pct = Math.max(2, Math.min(100, ((t.rmsDb + 75) / 65) * 100));
        $('#mic-meter-fill').style.width = `${pct}%`;
        const threshDb = t.noiseFloorDb + engine.detector.preset.snrThreshold;
        const markPct = Math.max(5, Math.min(95, ((threshDb + 75) / 65) * 100));
        $('#mic-threshold-mark').style.left = `${markPct}%`;
        $('#mic-db-readout').textContent = `${Math.round(t.rmsDb)} dB · Floor ${Math.round(t.noiseFloorDb)}`;
        $('#mic-band-readout').textContent = `Low ${Math.round((t.lowRatio ?? t.snoreRatio) * 100)}% · Mid ${Math.round((t.midRatio ?? 0) * 100)}%`;

        const pill = $('#mic-detect-pill');
        if (!t.calibrated) {
          pill.textContent = 'Calibrating…';
          pill.classList.remove('snore');
        } else if (t.snoreLike) {
          pill.textContent = t.activeBand === 'mid' ? 'Possible mid snore' : 'Possible low snore';
          pill.classList.add('snore');
        } else {
          pill.textContent = 'Listening';
          pill.classList.remove('snore');
        }
      },
      onSnore: (ev) => {
        statusEl.textContent = `${tierLabel(ev.tier)} ${ev.band === 'mid' ? 'mid-band' : 'low-band'} snore · +${ev.peakSnr} dB above background`;
      }
    });

    await engine.start({ delayMinutes: 0, captureClips: false });
    if (state.activeTab !== 'tonight') {
      await engine.stop();
      $('#mic-detect-pill').textContent = 'Test before bed';
      return;
    }
    state.micTestEngine = engine;
    meterWrap.classList.remove('hidden');
    btn.textContent = 'Stop test';
    statusEl.textContent = 'Try two snores 3 seconds apart. Tracks low (80–500 Hz) and mid (500–1,500 Hz) bands.';
    $('.mic').scrollIntoView({ block: 'nearest' });
  } catch (err) {
    await engine?.stop();
    $('#mic-detect-pill').textContent = 'Mic unavailable';
    showToast('Allow microphone access to run the test.');
  } finally {
    btn.disabled = false;
    $('#btn-start-sleep').disabled = false;
  }
}

// ---------- Sleep Session Recording ----------
async function startSleepSession() {
  if (state.activeSession) return;
  $('#btn-start-sleep').disabled = true;
  if (state.micTestEngine) {
    await toggleMicTest();
  }

  $('#app').inert = true;
  const startedAt = Date.now();
  const sessionId = `night_${startedAt}`;
  state.activeSession = {
    id: sessionId,
    isDemo: false,
    startedAt,
    endedAt: startedAt,
    durationMin: 0,
    trackedMin: 0,
    snoreSec: 0,
    lowSnoreSec: 0,
    midSnoreSec: 0,
    snoreScore: 0,
    maxTier: 0,
    maxSnr: 0,
    setups: Array.from(state.selectedSetups),
    factors: Array.from(state.selectedFactors),
    wakePos: '',
    wakeFeel: '',
    note: '',
    timeline: []
  };
  state.activeClips = [];
  state.trackedMs = 0;
  state.lastTick = null;
  state.credited = new WeakSet();

  try {
    const engine = new SleepAudioEngine({
      sensitivity: state.settings.sensitivity,
      maxClips: state.settings.maxClips,
      onWakeLockChange: (active) => {
        const badge = $('#wakelock-badge');
        badge.textContent = active ? 'Wake Lock on' : 'Wake Lock off';
        badge.classList.toggle('warn', !active);
        $('#lock-tip').classList.toggle('hidden', active);
      },
      onTick: (t) => handleSleepTick(t),
      onSnore: (ev) => handleSnoreEvent(ev),
      onClipReady: (clip) => handleClipReady(clip)
    });

    state.sleepEngine = engine;
    await engine.start({ delayMinutes: state.settings.delayMinutes, captureClips: true });
    state.activeSession.startedAt = state.activeSession.endedAt = Date.now();

    // Persist draft immediately in case of refresh
    await putSession(state.activeSession);
    openSleepOverlay();
  } catch (err) {
    await state.sleepEngine?.stop();
    state.sleepEngine = null;
    state.activeSession = null;
    showToast('Could not start. Check microphone access and device storage.');
  } finally {
    $('#app').inert = false;
    $('#btn-start-sleep').disabled = false;
  }
}

// Keep the original minuteIndex schema. Do not create quiet rows for missed minutes.
function ensureTimelineMinute(minuteIndex) {
  const tl = state.activeSession.timeline;
  const last = tl.at(-1);
  if (last?.minuteIndex === minuteIndex) return last;
  if (last && last.minuteIndex > minuteIndex) {
    const existing = tl.find(m => m.minuteIndex === minuteIndex);
    if (existing) return existing;
  }
  const row = { minuteIndex, snoreSec: 0, lowSec: 0, midSec: 0, maxTier: 0, maxSnr: 0 };
  tl.push(row);
  if (last && last.minuteIndex > minuteIndex) tl.sort((a,b) => a.minuteIndex - b.minuteIndex);
  return row;
}

function handleSleepTick(t) {
  if (!state.activeSession) return;
  const now = Date.now();
  const elapsedMin = Math.max(0, Math.floor((now - state.activeSession.startedAt) / 60_000));
  const engine = state.sleepEngine;
  const track = engine?.stream?.getAudioTracks()[0];
  const live = track?.readyState === 'live' && !track.muted && engine.audioCtx?.state === 'running';
  // The engine samples every 100 ms. Ignore long gaps when iOS suspends the page.
  // Count only live, calibrated audio. A start delay is not a Quiet minute.
  if (live && t.calibrated) {
    const dt = now - (state.lastTick ?? now);
    state.trackedMs += dt > 0 && dt <= 2000 ? dt : 100;
    state.lastTick = now;
    ensureTimelineMinute(elapsedMin);
  } else {
    state.lastTick = null;
  }

  // Update peek UI only when visible
  if (!$('#oled-peek').classList.contains('hidden')) {
    const pct = Math.max(3, Math.min(100, ((t.rmsDb + 75) / 65) * 100));
    $('#live-wave-fill').style.width = `${pct}%`;
    $('#live-db').textContent = Math.round(t.rmsDb);

    const delayEl = $('#peek-delay-note');
    if (t.delayRemainingSec > 0) {
      const mm = Math.floor(t.delayRemainingSec / 60);
      const ss = String(t.delayRemainingSec % 60).padStart(2, '0');
      delayEl.textContent = `Detection starts in ${mm}:${ss}`;
      delayEl.classList.remove('hidden');
      $('#live-event-text').textContent = 'Waiting to start counting snores';
    } else {
      delayEl.classList.add('hidden');
      if (!live) {
        $('#live-event-text').textContent = 'Microphone paused · Keep SideSleep open';
      } else if (!t.calibrated) {
        $('#live-event-text').textContent = 'Calibrating to room sound…';
      } else if (t.droneAbsorbed) {
        $('#live-event-text').textContent = 'Background level adjusted';
      } else if (t.snoreLike) {
        $('#live-event-text').textContent = t.activeBand === 'mid' ? 'Possible mid-band snore…' : 'Possible low-band snore…';
      } else {
        $('#live-event-text').textContent = `Listening · Background ${Math.round(t.noiseFloorDb)} dB`;
      }
    }
  }
}

function updateSessionTotals(s) {
  s.endedAt = Date.now();
  s.durationMin = Math.max(0, Math.round((s.endedAt - s.startedAt) / 60_000));
  // Keep seconds. Do not round a short test up to one minute.
  s.trackedMin = Math.round(state.trackedMs / 1000) / 60;
  s.snoreScore = calculateSnoreScore(s.timeline, s.trackedMin);
}

function addBurst(startMs, durationMs, event, band = event.band || 'low') {
  // Split at minute boundaries using tenths so rounding cannot double-count a split.
  let start = Math.max(0, Math.round((startMs - state.activeSession.startedAt) / 100));
  const end = start + Math.round(durationMs / 100);
  while (start < end) {
    const index = Math.floor(start / 600);
    const next = Math.min(end, (index + 1) * 600);
    const bucket = ensureTimelineMinute(index);
    const currentTenths = Math.round(bucket.snoreSec * 10);
    const allowedTenths = Math.max(0, Math.min(next - start, 600 - currentTenths));
    if (allowedTenths > 0) {
      bucket.snoreSec = (currentTenths + allowedTenths) / 10;
      if (band === 'mid') {
        bucket.midSec = (Math.round((bucket.midSec || 0) * 10) + allowedTenths) / 10;
      } else {
        bucket.lowSec = (Math.round((bucket.lowSec || 0) * 10) + allowedTenths) / 10;
      }
    }
    bucket.maxTier = Math.max(bucket.maxTier, event.tier);
    bucket.maxSnr = Math.max(bucket.maxSnr, event.peakSnr);
    start = next;
  }
}

function handleSnoreEvent(ev) {
  const s = state.activeSession;
  if (!s || state.lastTick === null) return;
  // A rhythmic event can also credit an earlier burst. Read its original timestamp
  // and band without allocating that time to the later burst.
  const bursts = state.sleepEngine.detector.recentCandidates.filter(c =>
    c.credited && !state.credited.has(c));
  const total = bursts.reduce((ms,c) => ms + c.durationMs, 0);
  bursts.forEach(c => state.credited.add(c));
  if (total && total === Math.round(ev.durationSec * 1000)) {
    bursts.forEach(c => addBurst(
      c.startMs,
      c.durationMs,
      { tier: c.tier || ev.tier, peakSnr: Math.round(c.peakSnr * 10) / 10 },
      c.band || ev.band || 'low'
    ));
  } else {
    addBurst(ev.startMs, ev.durationSec * 1000, ev, ev.band || 'low');
  }

  const lowAdd = Number.isFinite(ev.lowSec) ? ev.lowSec : (ev.band === 'mid' ? 0 : ev.durationSec);
  const midAdd = Number.isFinite(ev.midSec) ? ev.midSec : (ev.band === 'mid' ? ev.durationSec : 0);
  s.snoreSec = Math.round((s.snoreSec + ev.durationSec) * 10) / 10;
  s.lowSnoreSec = Math.round(((s.lowSnoreSec || 0) + lowAdd) * 10) / 10;
  s.midSnoreSec = Math.round(((s.midSnoreSec || 0) + midAdd) * 10) / 10;
  s.maxTier = Math.max(s.maxTier, ev.tier);
  s.maxSnr = Math.max(s.maxSnr, ev.peakSnr);

  $('#live-snore-min').textContent = (s.snoreSec / 60).toFixed(1);
  $('#live-event-text').textContent = `${tierLabel(ev.tier)} ${ev.band === 'mid' ? 'mid-band' : 'low-band'} snore · ${(s.snoreSec / 60).toFixed(1)} min total`;

  // Periodic background checkpoint save
  updateSessionTotals(s);
  putSession(s).catch(() => {});
}

async function handleClipReady(clipData) {
  const s = state.activeSession;
  if (!s) return;

  const clip = {
    id: `${s.id}_c_${clipData.timestampMs}`,
    sessionId: s.id,
    ...clipData,
    excluded: false
  };

  // Keep top maxClips loudest clips across the night
  if (state.activeClips.length >= state.settings.maxClips) {
    let quietestIdx = 0;
    for (let i = 1; i < state.activeClips.length; i++) {
      if (state.activeClips[i].peakSnr < state.activeClips[quietestIdx].peakSnr) {
        quietestIdx = i;
      }
    }
    if (clip.peakSnr <= state.activeClips[quietestIdx].peakSnr) {
      return; // Existing clips are louder
    }
    const removed = state.activeClips.splice(quietestIdx, 1)[0];
    await deleteClip(removed.id).catch(() => {});
  }

  state.activeClips.push(clip);
  await putClip(clip).catch(() => {});
  $('#live-clip-count').textContent = String(state.activeClips.length);
}

// ---------- OLED Nightstand Overlay ----------
function openSleepOverlay() {
  $('#live-snore-min').textContent = '0.0';
  $('#live-wave-fill').style.width = '0%';
  $('#live-clip-count').textContent = '0';
  $('#live-db').textContent = '—';
  $('#live-event-text').textContent = 'Checking room sound…';
  $('#peek-delay-note').classList.add('hidden');
  $('#toast').classList.add('hidden');
  document.querySelector('meta[name=theme-color]').content = '#000000';
  $('#sleep-overlay').showModal();
  showPeekMode();
  updateClocks();
  clearInterval(state.clockTimer);
  state.clockTimer = setInterval(updateClocks, 1000);

  // Anti-burn-in subtle clock drift every 60s
  clearInterval(state.burnInTimer);
  state.burnInTimer = setInterval(() => {
    const dx = Math.round((Math.random() - 0.5) * 44);
    const dy = Math.round((Math.random() - 0.5) * 80);
    $('#oled-clock-wrap').style.transform = `translate(${dx}px, ${dy}px)`;
  }, 60_000);
}

function updateClocks() {
  const now = Date.now();
  const clockStr = formatClock(now);
  $('#peek-clock').textContent = clockStr;
  $('#oled-clock').textContent = clockStr;
  if (state.activeSession) {
    const elapsed = formatElapsed(now - state.activeSession.startedAt);
    $('#peek-elapsed').textContent = `${elapsed} elapsed`;
    $('#oled-elapsed').textContent = elapsed;
  }
}

function showPeekMode() {
  $('#oled-blackout').classList.add('hidden');
  $('#oled-peek').classList.remove('hidden');
  clearTimeout(state.oledDimTimer);
  state.oledDimTimer = setTimeout(enterOledBlackout, 10_000);
}

function enterOledBlackout() {
  clearTimeout(state.oledDimTimer);
  $('#oled-peek').classList.add('hidden');
  $('#oled-blackout').classList.remove('hidden');
}

async function stopSleepSession() {
  clearTimeout(state.oledDimTimer);
  clearInterval(state.clockTimer);
  clearInterval(state.burnInTimer);

  if (state.sleepEngine) {
    await state.sleepEngine.stop();
    state.sleepEngine = null;
  }

  $('#sleep-overlay').close();
  document.querySelector('meta[name=theme-color]').content = '#0c1020';

  const s = state.activeSession;
  state.activeSession = null;
  if (!s) return;

  updateSessionTotals(s);
  await putSession(s);

  // Open morning check-in modal
  state.pendingCheckinSessionId = s.id;
  state.checkinWakePos = '';
  state.checkinWakeFeel = '';
  $('#morning-note-input').value = '';
  const heard = heardMin(s);
  $('#morning-summary-line').textContent = !hasTracking(s)
    ? 'Tracking ended before detection began. No score is available.'
    : heard < MIN_TRACKED_MIN
      ? `${formatDuration(heard)} heard. Too short for Progress.`
      : `${formatDuration(heard)} tracked · ${(s.snoreSec / 60).toFixed(1)} min snoring · Score ${s.snoreScore}`;
  syncCheckinChips();
  $('#morning-modal').showModal();
}

function syncCheckinChips() {
  $$('#wake-pos-chips .chip').forEach((c) =>
    c.classList.toggle('selected', c.dataset.wakePos === state.checkinWakePos)
  );
  $$('#wake-feel-chips .chip').forEach((c) =>
    c.classList.toggle('selected', c.dataset.wakeFeel === state.checkinWakeFeel)
  );
  syncPressed();
}

async function finishMorningCheckin(skip = false) {
  const id = state.pendingCheckinSessionId;
  $('#morning-modal').close();
  state.pendingCheckinSessionId = null;
  if (!id) return;

  if (!skip) {
    const s = await getSession(id);
    if (s) {
      s.wakePos = state.checkinWakePos;
      s.wakeFeel = state.checkinWakeFeel;
      s.note = $('#morning-note-input').value.trim();
      await putSession(s);
    }
  }

  state.selectedSetups.clear();
  state.selectedFactors.clear();
  syncSettingsUI();
  switchTab('history');
  await openSessionDetail(id);
}

// Hold-to-stop button (prevents accidental stop at 3 AM)
function setupHoldToStop() {
  const btn = $('#btn-stop-sleep');
  const bar = $('#hold-progress');
  const HOLD_MS = 1400;
  let rafId = null;
  let startTime = 0;
  let holding = false;

  const cancel = () => {
    if (!holding) return;
    holding = false;
    state.oledDimTimer = setTimeout(enterOledBlackout, 10_000);
    cancelAnimationFrame(rafId);
    bar.style.width = '0%';
  };

  const step = () => {
    if (!holding) return;
    const elapsed = performance.now() - startTime;
    const pct = Math.min(100, (elapsed / HOLD_MS) * 100);
    bar.style.width = `${pct}%`;
    if (elapsed >= HOLD_MS) {
      cancel();
      stopSleepSession();
      return;
    }
    rafId = requestAnimationFrame(step);
  };

  const begin = (e) => {
    e.preventDefault();
    if (holding) return;
    clearTimeout(state.oledDimTimer);
    holding = true;
    startTime = performance.now();
    rafId = requestAnimationFrame(step);
  };

  btn.addEventListener('keydown', e => {
    if (e.key === ' ' || e.key === 'Enter') begin(e);
  });
  btn.addEventListener('keyup', cancel);
  btn.addEventListener('blur', cancel);
  btn.addEventListener('pointerdown', begin);
  btn.addEventListener('pointerup', cancel);
  btn.addEventListener('pointerleave', cancel);
  btn.addEventListener('pointercancel', cancel);
}

// Local line icons share a 24-point grid.
const paths = {
  moon: 'M20.8 14.3A9 9 0 0 1 9.7 3.2a8.8 8.8 0 1 0 11.1 11.1ZM17 2v6m-3-3h6',
  history: 'M3 5v5h5M3 10a9 9 0 1 1 .8 6M12 7v5l3.5 2',
  progress: 'M4 19v-4m5 4V9m5 10v-7m5 7V4',
  settings: 'M10 2h4l.7 2.4 2 .9 2.3-1.1 2.7 3.6-1.7 2v4.4l1.7 2-2.7 3.6-2.3-1.1-2 .9L14 22h-4l-.7-2.4-2-.9L5 19.8l-2.7-3.6 1.7-2V9.8l-1.7-2L5 4.2l2.3 1.1 2-.9ZM15.4 12a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 0 1 6.8 0Z',
  timer: 'M20 13a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM10 2h4m-2 3V2m0 11 3-4m3-2 2-2',
  phone: 'M8 2h8q2 0 2 2v16q0 2-2 2H8q-2 0-2-2V4q0-2 2-2Zm2 17h4',
  mic: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-3 0h6',
  side_left: 'M20 12H4m6-6-6 6 6 6',
  side_right: 'M4 12h16m-6-6 6 6-6 6',
  body_pillow: 'M3 7C1 3 6 4 7 5q5 1 10 0c3-1 5-1 4 3q-1 4 0 8c1 4-1 4-4 3q-5-1-10 0c-3 1-5 1-4-3q1-4 0-9ZM7 9l1 1m8 4 1 1',
  back_bumper: 'M6 3q-3 0-3 3v10q0 4 4 4h12a2 2 0 0 0 0-4h-9q-3 0-3-3V6q0-3-1-3ZM11 5v7h8',
  elevated: 'M2 18h20M3 15 20 6v9M7 10l6-3',
  no_aid: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM6 18 18 6',
  alcohol: 'M7.5 3h9l1 6a5.5 5.5 0 0 1-11 0ZM7 9q2-1 5 0t5 0m-5 6v6m-4 0h8',
  congestion: 'M3 8h10a3 3 0 1 0-3-3M2 12h17a2.7 2.7 0 1 0-2.7-2.7M4 16h9a2.8 2.8 0 1 1-2.8 2.8',
  late_sleep: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2',
  late_meal: 'M4 3v5a3 3 0 0 0 6 0V3M7 3v18m12 0V3q-5 3-4 11h4',
  back: 'M15 5l-7 7 7 7', next: 'M9 5l7 7-7 7', close: 'M5 5l14 14M5 19 19 5',
  play: 'M7 4l13 8-13 8Z', stop: 'M5 5h14v14H5z'
};
function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

function buildControls() {
  $$('[data-icon]').forEach(el => el.outerHTML = icon(el.dataset.icon));
  const chips = (id, attr, labels) => {
    $(id).innerHTML = Object.entries(labels).map(([key, label]) =>
      `<button class="chip" data-${attr}="${key}">${!attr.startsWith('wake-') && paths[key] ? icon(key) : ''}${label}</button>`
    ).join('');
  };
  chips('#setup-chips', 'tag', SETUP_LABELS);
  chips('#factor-chips', 'factor', FACTOR_LABELS);
  chips('#wake-pos-chips', 'wake-pos', WAKE_POS_LABELS);
  chips('#wake-feel-chips', 'wake-feel', WAKE_FEEL_LABELS);
}

function setDetailHeader(detail) {
  $('.brand').classList.toggle('hidden', detail);
  $('#btn-back-history').classList.toggle('hidden', !detail);
}

const durationLine = s => `${formatClock(s.startedAt)} – ${formatClock(s.endedAt)} · ${formatDuration(s.durationMin)}`;

const noData = 'No tracking data';
const snoreMinutes = s => (s.snoreSec / 60).toFixed(1);
const setupText = s => (s.setups || []).map(k => SETUP_LABELS[k]).filter(Boolean).join(' · ') || 'No setup logged';

async function renderLastNightBanner() {
  const sessions = await getAllSessions();
  const pool = sessions.some(s => !s.isDemo) ? sessions.filter(s => !s.isDemo) : sessions;
  const latest = pool.find(comparable) || pool.find(hasTracking);
  const banner = $('#last-night-banner');
  banner.classList.toggle('hidden', !latest);
  if (!latest) return;
  banner.innerHTML = `<span>${latest.isDemo ? 'Sample' : 'Last night logged'} · ${formatDate(latest.startedAt)}
    <small>${snoreMinutes(latest)} min snoring · Score ${latest.snoreScore}</small></span>${icon('next')}`;
  banner.onclick = () => {
    switchTab('history');
    openSessionDetail(latest.id);
  };
}

async function renderHistory() {
  $('#history-detail-view').classList.add('hidden');
  $('#history-list-view').classList.remove('hidden');
  const sessions = await getAllSessions();
  $('#history-count').textContent = nights(sessions.length);
  $('#history-empty').classList.toggle('hidden', !!sessions.length);
  $('#session-list').innerHTML = sessions.map(s => `
    <button class="card session-card">
      <span class="mini-score">${hasTracking(s) ? s.snoreScore : '—'}<small>Score</small></span>
      <span><strong>${formatDate(s.startedAt)}${s.isDemo ? ' · Sample' : ''}</strong>
        <small>${durationLine(s)}</small>
        <small>${hasTracking(s) ? `${snoreMinutes(s)} min snoring · ${tierLabel(s.maxTier)} peak${comparable(s) ? '' : ' · Too short for Progress'}` : noData}</small>
        <small>${setupText(s)}</small>
      </span>${icon('next')}
    </button>`).join('');
  $$('.session-card').forEach((card, i) => card.onclick = () => openSessionDetail(sessions[i].id));
}

const legend = entries => `<div class="legend">${entries.map(([name,color]) =>
  `<span style="--dot:${color}">${name}</span>`).join('')}</div>`;

function grid(max, suffix = '') {
  return [0, .5, 1].map(k => `<path class="grid" d="M32 ${104-94*k}H318"/>
    <text x="26" y="${108-94*k}" text-anchor="end">${k*max}${k ? suffix : ''}</text>`).join('');
}

function renderOvernightTimelineSvg(s, mode = 'band') {
  const tl = s.timeline || [];
  if (!tl.length) return '<p>No minute data recorded.</p>';
  const tierColors = ['#56627e', '#9baaff', '#6cdac9', '#ffaf91'];
  const bandColors = { quiet: '#56627e', low: '#9baaff', mid: '#ffaf91' };
  const minutes = Math.max(s.durationMin, tl.at(-1).minuteIndex + 1, 1);
  const { step, width } = minuteBarGeometry(minutes);
  const minuteLabel = i => formatClock(s.startedAt + i * 60000);
  const bars = tl.map(m => {
    const i = m.minuteIndex;
    const x = 32 + step * i + (step - width) / 2;
    const snore = Math.min(60, m.snoreSec);
    if (snore <= 0) {
      return `<rect x="${x.toFixed(2)}" y="102" width="${width.toFixed(2)}" height="2" rx=".4" fill="${bandColors.quiet}"/>`;
    }
    const height = Math.max(1.5, snore * 94 / 60);
    if (mode === 'loudness') {
      const y = 104 - height;
      return `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${width.toFixed(2)}"
        height="${height.toFixed(2)}" rx=".4" fill="${tierColors[m.maxTier]}"/>`;
    }
    const { lowSec, midSec } = minuteBands(m);
    const bandSum = lowSec + midSec;
    if (bandSum <= 0) {
      return `<rect x="${x.toFixed(2)}" y="${(104 - height).toFixed(2)}" width="${width.toFixed(2)}"
        height="${height.toFixed(2)}" rx=".4" fill="${bandColors.low}"/>`;
    }
    const lowH = lowSec > 0 ? height * (lowSec / bandSum) : 0;
    const midH = midSec > 0 ? height - lowH : 0;
    let out = '';
    if (lowH > 0) {
      out += `<rect x="${x.toFixed(2)}" y="${(104 - lowH).toFixed(2)}" width="${width.toFixed(2)}"
        height="${lowH.toFixed(2)}" rx=".3" fill="${bandColors.low}"/>`;
    }
    if (midH > 0) {
      out += `<rect x="${x.toFixed(2)}" y="${(104 - height).toFixed(2)}" width="${width.toFixed(2)}"
        height="${midH.toFixed(2)}" rx=".3" fill="${bandColors.mid}"/>`;
    }
    return out;
  }).join('');
  const ticks = minutes < 4 ? [0] : [0, .5, 1];
  const legendEntries = mode === 'loudness'
    ? tierNames.map((label, i) => [label, tierColors[i]])
    : [
        ['Quiet', bandColors.quiet],
        ['Low 80–500 Hz', bandColors.low],
        ['Mid 500–1.5k Hz', bandColors.mid]
      ];
  return `<div class="plot">
    <svg viewBox="0 0 320 134" role="img" aria-label="Seconds of snoring per minute by ${mode === 'loudness' ? 'loudness' : 'frequency band'}">
      ${grid(60,'s')}${bars}
      ${ticks.map(k => `<text x="${32+285*k}" y="127" text-anchor="${k===0?'start':k===1?'end':'middle'}">${k===1 ? formatClock(s.endedAt) : minuteLabel(Math.floor(k*minutes))}</text>`).join('')}
    </svg>
    <input id="minute" type="range" min="0" max="${minutes-1}" value="0" aria-label="Inspect a minute">
    </div>${legend(legendEntries)}`;
}

// Read the actual PCM peaks from the local 16 kHz mono WAV.
async function showWaveform(blob, el) {
  if (!blob || blob.size < 46) return;
  const samples = new Int16Array(await blob.arrayBuffer(), 44);
  const peaks = Array.from({ length: 64 }, (_, i) => {
    let peak = 0;
    for (let j = Math.floor(i*samples.length/64); j < (i+1)*samples.length/64; j++) {
      peak = Math.max(peak, Math.abs(samples[j]));
    }
    return peak;
  });
  const max = Math.max(1, ...peaks);
  el.innerHTML = peaks.map(peak => `<b style="height:${Math.max(6,peak/max*100)}%"></b>`).join('');
}

function renderClips(clips) {
  const updateCount = () => $('#clip-count').textContent = `${clips.filter(c => !c.excluded).length} saved`;
  updateCount();
  if (!clips.length) return;
  $('#clips').innerHTML = clips.map((c,i) => `
    <div class="clip-item">
      <div class="row">
        <button class="play-btn" data-play="${i}" aria-label="Play clip at ${formatClock(c.timestampMs)}">${icon('play')}</button>
        <div class="clip-info">
          <strong>${formatClock(c.timestampMs)} · ${tierLabel(c.tier)}</strong>
          <small>${c.durationSec}s · +${c.peakSnr} dB${c.band ? ` · <span class="band-tag ${c.band}">${bandShort(c.band)}</span>` : ''}</small>
        </div>
        <button class="flag" data-toggle-exclude="${i}"></button>
      </div>
      <div class="wave" aria-hidden="true"></div>
    </div>`).join('');
  $$('.clip-item').forEach((item,i) => {
    const c = clips[i];
    const play = item.querySelector('.play-btn');
    const flag = item.querySelector('.flag');
    const wave = item.querySelector('.wave');
    showWaveform(c.blob, wave);
    const sync = () => {
      item.classList.toggle('excluded', c.excluded);
      flag.textContent = c.excluded ? 'Restore' : 'Not a snore';
      updateCount();
    };
    sync();
    flag.onclick = async () => {
      flag.disabled = true;
      if (state.playingClipId === c.id) stopClipPlayback();
      try {
        await putClip({ ...c, excluded: !c.excluded });
        c.excluded = !c.excluded;
        sync();
      } catch {
        showToast('Could not save this change.');
      } finally {
        flag.disabled = false;
      }
    };
    play.onclick = () => {
      const playing = state.playingClipId === c.id;
      stopClipPlayback();
      if (playing || !c.blob) return;
      const url = URL.createObjectURL(c.blob);
      const audio = new Audio(url);
      audio._url = url;
      state.playingAudio = audio;
      state.playingClipId = c.id;
      play.innerHTML = icon('stop');
      play.setAttribute('aria-label','Stop playback');
      const paint = fraction => Array.from(wave.children).forEach((bar, i) =>
        bar.classList.toggle('played', i < fraction * wave.children.length));
      audio.ontimeupdate = () => paint(audio.currentTime / c.durationSec);
      audio.onpause = audio.onended = () => {
        play.innerHTML = icon('play');
        play.setAttribute('aria-label', `Play clip at ${formatClock(c.timestampMs)}`);
        paint(0);
        if (audio === state.playingAudio) stopClipPlayback();
      };
      audio.play().catch(() => {
        if (audio === state.playingAudio) {
          audio.onpause();
          showToast('Could not play this clip.');
        }
      });
    };
  });
}

async function openSessionDetail(sessionId) {
  stopClipPlayback();
  state.detailSessionId = sessionId;
  const [s, clips] = await Promise.all([getSession(sessionId), getClipsForSession(sessionId)]);
  if (!s || state.detailSessionId !== sessionId || state.activeTab !== 'history') return;
  setDetailHeader(true);
  $('#history-list-view').classList.add('hidden');
  $('#history-detail-view').classList.remove('hidden');
  window.scrollTo(0,0);
  const heard = heardMin(s);
  const score = heard !== s.trackedMin ? calculateSnoreScore(s.timeline || [], heard) : s.snoreScore;
  const pct = hasTracking(s) && heard > 0 ? `${(s.snoreSec / 60 / heard * 100).toFixed(1)}%` : '—';
  const bands = sessionBands(s);
  const bandTotal = bands.lowSec + bands.midSec;
  const lowPct = bandTotal > 0 ? Math.round((bands.lowSec / bandTotal) * 100) : 0;
  const midPct = bandTotal > 0 ? 100 - lowPct : 0;
  const mode = state.timelineMode === 'loudness' ? 'loudness' : 'band';
  const details = [setupText(s), ...(s.factors || []).map(k => FACTOR_LABELS[k])];
  const morning = [WAKE_POS_LABELS[s.wakePos], WAKE_FEEL_LABELS[s.wakeFeel]].filter(Boolean);
  $('#detail-content').innerHTML = `
    <div class="intro"><h1>${formatDate(s.startedAt)}</h1><p>${durationLine(s)}</p></div>
    ${!hasTracking(s) ? `<section class="card"><h2>${noData}</h2><p>No score is available. This night is excluded from Progress.</p></section>` : `
    <section class="card summary">
      ${hasTracking(s) && !comparable(s) ? `<p class="gap">Too short for Progress · ${formatDuration(heard)} heard.</p>` : ''}
      ${gapMinutes(s) ? `<p class="gap">Microphone paused for ${gapMinutes(s)} min. Progress counts only time SideSleep heard.</p>` : ''}
      <div class="score">
        <div class="ring" style="--score:${score}%"><strong>${score}</strong><small>of 100</small></div>
        <div><div class="score-label">Snore Score</div><h2>${scoreLabel(score)}</h2><small>Lower is quieter</small></div>
        ${s.isDemo ? '<span class="sample">Sample</span>' : ''}
      </div>
      <div class="metrics">
        <div><strong>${snoreMinutes(s)} <em>min</em></strong>Snoring</div>
        <div><strong>${pct}</strong>Of tracked time</div>
        <div><strong>${tierLabel(s.maxTier)}</strong>Peak level</div>
      </div>
      ${bandTotal > 0 ? `
      <div class="band-split">
        <div class="row">
          <span><i class="dot low"></i>Low 80–500 Hz <b>${(bands.lowSec / 60).toFixed(1)}m</b> <small>${lowPct}%</small></span>
          <span><i class="dot mid"></i>Mid 500–1.5k Hz <b>${(bands.midSec / 60).toFixed(1)}m</b> <small>${midPct}%</small></span>
        </div>
        <div class="split-track" role="img" aria-label="Low band ${lowPct} percent, mid band ${midPct} percent">
          <div class="split-low" style="width:${lowPct}%"></div>
          <div class="split-mid" style="width:${midPct}%"></div>
        </div>
      </div>` : ''}
    </section>
    <section class="card">
      <div class="row">
        <h2>Snore timeline</h2>
        <div class="mini-seg" role="group" aria-label="Timeline view">
          <button class="mini-seg-btn ${mode === 'band' ? 'active' : ''}" data-tl-mode="band" aria-pressed="${mode === 'band'}">Band</button>
          <button class="mini-seg-btn ${mode === 'loudness' ? 'active' : ''}" data-tl-mode="loudness" aria-pressed="${mode === 'loudness'}">Level</button>
        </div>
      </div>
      <p id="minute-readout">Slide across the chart to inspect a minute.</p>
      <div id="timeline-chart-wrap">${renderOvernightTimelineSvg(s, mode)}</div>
    </section>`}
    <section class="card">
      <div class="row"><h2>Audio highlights</h2><small id="clip-count"></small></div>
      <div id="clips"><p>No clips recorded this night.</p></div>
      ${clips.length ? '<p class="hint">Excluding a clip leaves your score and timeline unchanged.</p>' : ''}
    </section>
    <section class="card">
      <h2>Night notes</h2>
      <p>${details.filter(Boolean).join(' · ')}</p>
      ${morning.length ? `<p>Woke up · ${morning.join(' · ')}</p>` : ''}
      <p id="night-note"></p>
    </section>
    <div class="actions">
      <button id="btn-export-one" class="secondary">Export JSON</button>
      <button id="btn-delete-one" class="secondary danger">Delete night</button>
    </div>`;
  $('#night-note').textContent = s.note || '';
  const wireMinuteSlider = (initialVal) => {
    const slider = $('#minute');
    if (!slider) return;
    if (Number.isFinite(initialVal)) slider.value = String(initialVal);
    const read = () => {
      const i = slider.valueAsNumber;
      const m = s.timeline.find(row => row.minuteIndex === i);
      let value = 'No data';
      if (m) {
        if (m.snoreSec <= 0) {
          value = 'Quiet';
        } else {
          const mb = minuteBands(m);
          const parts = [];
          if (mb.lowSec > 0) parts.push(`${mb.lowSec}s low`);
          if (mb.midSec > 0) parts.push(`${mb.midSec}s mid`);
          const split = parts.length ? ` (${parts.join(' · ')})` : '';
          value = `${m.snoreSec}s${split} · ${tierLabel(m.maxTier)}`;
        }
      }
      const label = `${formatClock(s.startedAt + i*60000)} · ${value}`;
      slider.setAttribute('aria-valuetext', label);
      $('#minute-readout').textContent = label;
    };
    slider.oninput = slider.onfocus = read;
    if (Number.isFinite(initialVal)) read();
  };
  wireMinuteSlider();
  $$('[data-tl-mode]').forEach(btn => {
    btn.onclick = () => {
      const next = btn.dataset.tlMode;
      if (next === state.timelineMode) return;
      const currentVal = $('#minute')?.valueAsNumber;
      const wasInspected = $('#minute-readout').textContent !== 'Slide across the chart to inspect a minute.';
      state.timelineMode = next;
      $$('[data-tl-mode]').forEach(b => {
        const active = b.dataset.tlMode === next;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', active);
      });
      $('#timeline-chart-wrap').innerHTML = renderOvernightTimelineSvg(s, next);
      wireMinuteSlider(wasInspected ? currentVal : undefined);
    };
  });
  renderClips(clips);
  $('#btn-export-one').onclick = () => {
    const blob = new Blob([JSON.stringify(s, null, 2)], { type: 'application/json' });
    downloadBlob(blob, `sidesleep-${new Date(s.startedAt).toISOString().slice(0, 10)}.json`);
  };
  $('#btn-delete-one').onclick = async () => {
    if (!confirm('Delete this night and its audio clips? This cannot be undone.')) return;
    await deleteSession(sessionId);
    switchTab('history');
    showToast('Night deleted');
  };
}

// Compare only explicitly tagged nights. A raised head alone is neither group.
function group(s) {
  const tags = s.setups || [];
  if (tags.some(t => SIDE_AID_TAGS.has(t))) return 'Side sleep';
  return tags.includes('no_aid') ? 'Unassisted' : 'Other';
}
const groupColors = { 'Side sleep': '#79deca', Unassisted: '#acacff', Other: '#8491ab' };
const rateText = value => value === null ? '—' : `${value.toFixed(1)} min/h`;

function renderComparison(sessions) {
  const side = sessions.filter(s => group(s) === 'Side sleep');
  const unaided = sessions.filter(s => group(s) === 'Unassisted');
  const a = snorePerHour(side), b = snorePerHour(unaided);
  const max = Math.max(a || 0, b || 0, 0.1);
  let verdict = '<p>Log both setups to compare snoring time.</p>';
  if (a !== null && b !== null) {
    if (a === b) verdict = '<h3>Same average</h3>';
    else if (!b) verdict = '<p>No snoring on unassisted nights. A percentage comparison needs a nonzero baseline.</p>';
    else {
      const change = Math.abs((b-a)/b*100);
      verdict = `<h3 class="${a>b ? 'higher' : ''}"><strong>${change<1?'&lt;1':Math.round(change)}%</strong> ${a>b ? 'more' : 'less'} snoring</h3>`;
    }
  }
  const row = (label,avg,count) => `<div class="compare-row" style="--color:${groupColors[label]}">
    <div class="row"><span>${label} <small>· ${nights(count)}</small></span><b>${rateText(avg)}</b></div>
    <div class="track"><div style="width:${avg/max*100}%"></div></div>
  </div>`;
  $('#comparison-card').innerHTML = `<h2>Side sleep vs. unassisted</h2>
    ${verdict}
    ${row('Side sleep',a,side.length)}${row('Unassisted',b,unaided.length)}
    <p class="hint">Snoring per tracked hour, by starting setup. Nights under 30 minutes stay in History.</p>`;
}

function nightRate(s) {
  const heard = heardMin(s);
  return heard > 0 ? (s.snoreSec / 60) / (heard / 60) : 0;
}

function renderTrend(recent) {
  const rates = recent.map(nightRate);
  const max = Math.max(1, Math.ceil(Math.max(...rates)));
  const step = 286/recent.length;
  const width = Math.min(23, step*.63);
  const marks = new Set(Array.from({length:Math.min(4,recent.length)},(_,i) =>
    Math.round(i*(recent.length-1)/Math.max(1,Math.min(3,recent.length-1)))));
  const bars = recent.map((s,i) => {
    const h = rates[i]/max*94;
    const x = 32+(i+.5)*step;
    const date = formatDate(s.startedAt, {month:'short',day:'numeric'});
    const anchor = recent.length<=4 ? 'middle' : i===0 ? 'start' : i===recent.length-1 ? 'end' : 'middle';
    return `<rect x="${x-width/2}" y="${104-h}" width="${width}" height="${h}" rx="4" fill="${groupColors[group(s)]}">
      <title>${date} · ${rates[i].toFixed(1)} min/h · ${group(s)}</title></rect>
      ${h === 0 ? `<circle cx="${x}" cy="104" r="2.5" fill="${groupColors[group(s)]}"/>` : ''}
      ${marks.has(i) ? `<text x="${x}" y="127" text-anchor="${anchor}">${date}</text>` : ''}`;
  }).join('');
  $('#trend-title').textContent = recent.length === 1 ? 'Latest night' : `Last ${nights(recent.length)}`;
  $('#trend-avg-badge').textContent = `Avg ${snorePerHour(recent).toFixed(1)} min/h`;
  $('#trend-chart').innerHTML = `<svg viewBox="0 0 320 134" role="img" aria-label="Snoring minutes per tracked hour, oldest first">
    ${grid(max)}${bars}</svg>${legend(Object.entries(groupColors).filter(([g])=>recent.some(s=>group(s)===g)))}`;
}

async function renderProgress() {
  const all = await getAllSessions();
  const valid = all.filter(comparable);
  const real = valid.filter(s => !s.isDemo);
  const sessions = all.some(s => !s.isDemo) ? real : valid;
  $('#progress-empty').classList.toggle('hidden', !!sessions.length);
  $('#progress-content').classList.toggle('hidden', !sessions.length);
  $('#progress-range').textContent = sessions.length ?
    `${real.length ? 'All time' : 'Sample data'} · ${nights(sessions.length)}` : 'Your snoring patterns';
  if (!sessions.length) {
    const short = all.filter(s => !s.isDemo && hasTracking(s) && !comparable(s)).length;
    $('#progress-empty p').textContent = short
      ? `${nights(short)} in History ${short === 1 ? 'is' : 'are'} under 30 minutes. Progress starts after 30 minutes of audio.`
      : 'Track a night with a side-sleep setup and one without support to see the difference.';
    return;
  }

  renderComparison(sessions);
  renderTrend(sessions.slice(0,14).reverse());
  const rows = Object.entries(SETUP_LABELS).map(([key,label]) => {
    const matches = sessions.filter(s => s.setups?.includes(key));
    return { label, avg: snorePerHour(matches), count: matches.length };
  }).filter(r => r.count).sort((a,b) => a.avg-b.avg);
  $('#setup-breakdown-card').innerHTML = `
    <h2>Setup ranking</h2>
    <p>${rows.length ? 'Least snoring first · Per tracked hour' : 'Choose a setup to see it here.'}</p>
    ${rows.map((r,i) => `<div class="rank row"><span class="place">${i+1}</span>
      <span>${r.label}<small>${nights(r.count)}</small></span>
      <strong>${rateText(r.avg)}</strong></div>`).join('')}
    ${rows.length ? '<p class="hint">A night can count toward more than one setup.</p>' : ''}`;
}


// ---------- Wire Events ----------
function bindEvents() {
  $$('.tab-btn').forEach((btn) =>
    btn.addEventListener('click', () => switchTab(btn.dataset.tab))
  );

  // Setup chips (selecting "no_aid" clears side aids, and vice versa)
  $$('#setup-chips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const tag = chip.dataset.tag;
      if (state.selectedSetups.has(tag)) {
        state.selectedSetups.delete(tag);
      } else {
        if (tag === 'no_aid') state.selectedSetups.clear();
        else state.selectedSetups.delete('no_aid');
        if (tag === 'side_left') state.selectedSetups.delete('side_right');
        if (tag === 'side_right') state.selectedSetups.delete('side_left');
        state.selectedSetups.add(tag);
      }
      syncSettingsUI();
    });
  });

  // Factor chips
  $$('#factor-chips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const f = chip.dataset.factor;
      if (state.selectedFactors.has(f)) state.selectedFactors.delete(f);
      else state.selectedFactors.add(f);
      syncSettingsUI();
    });
  });

  // Start delay
  $$('#delay-selector .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings = saveSettings({ delayMinutes: Number(btn.dataset.delay) });
      syncSettingsUI();
    });
  });

  $('#btn-mic-test').addEventListener('click', toggleMicTest);
  $('#btn-start-sleep').addEventListener('click', startSleepSession);

  // OLED overlay controls
  $('#btn-dim-now').addEventListener('click', enterOledBlackout);
  $('#oled-blackout').addEventListener('click', showPeekMode);
  setupHoldToStop();

  $('#sleep-overlay').addEventListener('cancel', e => e.preventDefault());
  $('#morning-modal').addEventListener('cancel', e => {
    e.preventDefault();
    finishMorningCheckin(true);
  });

  // Morning check-in
  $$('#wake-pos-chips .chip').forEach((c) =>
    c.addEventListener('click', () => {
      state.checkinWakePos = c.dataset.wakePos;
      syncCheckinChips();
    })
  );
  $$('#wake-feel-chips .chip').forEach((c) =>
    c.addEventListener('click', () => {
      state.checkinWakeFeel = c.dataset.wakeFeel;
      syncCheckinChips();
    })
  );
  $('#btn-skip-checkin').addEventListener('click', () => finishMorningCheckin(true));
  $('#btn-save-checkin').addEventListener('click', () => finishMorningCheckin(false));

  // History back
  $('#btn-back-history').addEventListener('click', () => {
    switchTab('history');
  });

  // Settings modal
  $('#btn-open-settings').addEventListener('click', () =>
    $('#settings-modal').showModal()
  );
  $('#btn-close-settings').addEventListener('click', () =>
    $('#settings-modal').close()
  );
  $('#settings-modal').addEventListener('click', (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (e.clientY < box.top || e.clientX < box.left || e.clientX > box.right) e.currentTarget.close();
  });

  $$('#sensitivity-selector .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings = saveSettings({ sensitivity: btn.dataset.sens });
      if (state.micTestEngine) state.micTestEngine.setSensitivity(state.settings.sensitivity);
      syncSettingsUI();
      showToast('Sensitivity saved');
    });
  });

  $$('#maxclips-selector .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings = saveSettings({ maxClips: Number(btn.dataset.clips) });
      syncSettingsUI();
    });
  });

  // Export
  $('#btn-export-csv').addEventListener('click', async () => {
    const sessions = await getAllSessions();
    if (!sessions.length) return showToast('No nights to export yet');
    const csv = buildCsvExport(sessions);
    downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'sidesleep-history.csv');
    showToast('CSV downloaded');
  });

  $('#btn-export-json').addEventListener('click', async () => {
    const sessions = await getAllSessions();
    if (!sessions.length) return showToast('No nights to export yet');
    const json = JSON.stringify({ exportedAt: new Date().toISOString(), sessions }, null, 2);
    downloadBlob(new Blob([json], { type: 'application/json' }), 'sidesleep-backup.json');
    showToast('JSON downloaded');
  });

  // Demo helpers
  const loadDemoHandler = async () => {
    await seedDemoSessions();
    $('#settings-modal').close();
    showToast('Added 7 sample nights');
    renderLastNightBanner();
    switchTab(state.activeTab);
  };

  $('#btn-load-demo').addEventListener('click', loadDemoHandler);
  $('#btn-load-demo-inline').addEventListener('click', loadDemoHandler);
  $('#btn-load-demo-progress').addEventListener('click', loadDemoHandler);

  $('#btn-clear-demo').addEventListener('click', async () => {
    await clearDemoSessions();
    $('#settings-modal').close();
    showToast('Sample nights cleared');
    renderLastNightBanner();
    switchTab(state.activeTab);
  });
}

// Register service worker for offline PWA support
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

buildControls();
updateDate();
document.addEventListener('visibilitychange', updateDate);
bindEvents();
syncSettingsUI();
renderLastNightBanner();
