import {
  SnoreDetector,
  computeBandEnergies,
  computeRmsDb,
  downsampleTo16k,
  encodeWav16kMono
} from './dsp-core.js?v=4';

const TARGET_RATE = 16000;
const PREROLL_SEC = 2.5;
const POSTROLL_SEC = 7.5;
const PREROLL_SAMPLES = Math.floor(TARGET_RATE * PREROLL_SEC);
const POSTROLL_SAMPLES = Math.floor(TARGET_RATE * POSTROLL_SEC);

export class SleepAudioEngine {
  constructor({ sensitivity = 'medium', maxClips = 12, onTick, onSnore, onClipReady, onWakeLockChange }) {
    this.detector = new SnoreDetector(sensitivity);
    this.maxClips = maxClips;
    this.onTick = onTick;
    this.onSnore = onSnore;
    this.onClipReady = onClipReady;
    this.onWakeLockChange = onWakeLockChange;

    this.stream = null;
    this.audioCtx = null;
    this.analyser = null;
    this.processor = null;
    this.source = null;
    this.tickTimer = null;
    this.wakeLock = null;
    this.running = false;
    this.delayUntilMs = 0;

    // Pre-roll ring buffer (16kHz Float32)
    this.ringBuffer = new Float32Array(PREROLL_SAMPLES);
    this.ringPos = 0;
    this.ringFilled = false;

    // Active clip capture
    this.activeClip = null;
    this.lastClipSavedMs = 0;
    this.clipsSavedCount = 0;

    this._onVisibilityChange = this._handleVisibilityChange.bind(this);
  }

  setSensitivity(sens) {
    this.detector.setSensitivity(sens);
  }

  async start({ delayMinutes = 0, captureClips = true } = {}) {
    if (this.running) return;
    this.captureClips = captureClips;
    this.detector.reset();
    this.ringBuffer.fill(0);
    this.ringPos = 0;
    this.ringFilled = false;
    this.activeClip = null;
    this.lastClipSavedMs = 0;
    this.clipsSavedCount = 0;

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    });

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.audioCtx = new AudioCtx();
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }

    this.source = this.audioCtx.createMediaStreamSource(this.stream);
    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.25;
    this.source.connect(this.analyser);

    // Lightweight PCM tap for pre-roll + highlight WAV clips (iOS Safari compatible)
    if (this.captureClips && typeof this.audioCtx.createScriptProcessor === 'function') {
      this.processor = this.audioCtx.createScriptProcessor(4096, 1, 1);
      const silentGain = this.audioCtx.createGain();
      silentGain.gain.value = 0;
      this.processor.onaudioprocess = (e) => {
        if (!this.running) return;
        const input = e.inputBuffer.getChannelData(0);
        const down = downsampleTo16k(input, this.audioCtx.sampleRate);
        this._pushSamples(down);
      };
      this.source.connect(this.processor);
      this.processor.connect(silentGain);
      silentGain.connect(this.audioCtx.destination);
    }

    this.delayUntilMs = delayMinutes > 0 ? Date.now() + delayMinutes * 60_000 : 0;
    this.running = true;

    await this._acquireWakeLock();
    document.addEventListener('visibilitychange', this._onVisibilityChange);

    const timeBuf = new Float32Array(this.analyser.fftSize);
    const freqBuf = new Float32Array(this.analyser.frequencyBinCount);

    this.tickTimer = setInterval(() => {
      if (!this.running || !this.analyser) return;
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }

      const nowMs = Date.now();
      this.analyser.getFloatTimeDomainData(timeBuf);
      this.analyser.getFloatFrequencyData(freqBuf);

      const rmsDb = computeRmsDb(timeBuf);
      const { lowRatio, midRatio, lowShare, snoreRatio } = computeBandEnergies(
        freqBuf,
        this.audioCtx.sampleRate,
        this.analyser.fftSize
      );

      const inDelay = this.delayUntilMs > 0 && nowMs < this.delayUntilMs;
      if (inDelay) {
        this.onTick?.({
          rmsDb,
          snoreRatio,
          lowRatio,
          midRatio,
          lowShare,
          calibrated: false,
          noiseFloorDb: this.detector.noiseFloorDb,
          snr: 0,
          snoreLike: false,
          activeBand: null,
          delayRemainingSec: Math.ceil((this.delayUntilMs - nowMs) / 1000)
        });
        return;
      }

      const result = this.detector.processFrame({ rmsDb, snoreRatio, lowRatio, midRatio, lowShare, nowMs });
      this.onTick?.({
        rmsDb,
        snoreRatio,
        lowRatio,
        midRatio,
        lowShare,
        delayRemainingSec: 0,
        ...result
      });

      if (result.event && result.event.type === 'snore') {
        this.onSnore?.(result.event);
        this._maybeStartClip(result.event, nowMs);
      }
    }, 100);
  }

  _pushSamples(samples16k) {
    // Update rolling pre-roll buffer
    for (let i = 0; i < samples16k.length; i++) {
      this.ringBuffer[this.ringPos] = samples16k[i];
      this.ringPos = (this.ringPos + 1) % PREROLL_SAMPLES;
      if (this.ringPos === 0) this.ringFilled = true;
    }

    // If capturing a highlight clip, append samples
    if (this.activeClip) {
      const remaining = POSTROLL_SAMPLES - this.activeClip.postCollected;
      const take = Math.min(remaining, samples16k.length);
      this.activeClip.postChunks.push(samples16k.subarray(0, take).slice());
      this.activeClip.postCollected += take;

      if (this.activeClip.postCollected >= POSTROLL_SAMPLES) {
        const finished = this.activeClip;
        this.activeClip = null;
        this._finalizeClip(finished);
      }
    }
  }

  _snapshotPreRoll() {
    if (!this.ringFilled) {
      return this.ringBuffer.subarray(0, this.ringPos).slice();
    }
    const out = new Float32Array(PREROLL_SAMPLES);
    const tailLen = PREROLL_SAMPLES - this.ringPos;
    out.set(this.ringBuffer.subarray(this.ringPos), 0);
    out.set(this.ringBuffer.subarray(0, this.ringPos), tailLen);
    return out;
  }

  _maybeStartClip(event, nowMs) {
    if (!this.captureClips) return;
    if (this.activeClip) return;
    // Space out clips at least 25s apart so we capture diverse moments across the night
    if (nowMs - this.lastClipSavedMs < 25_000) return;

    this.lastClipSavedMs = nowMs;
    this.activeClip = {
      timestampMs: nowMs,
      peakSnr: event.peakSnr,
      peakDb: event.peakDb,
      tier: event.tier,
      band: event.band || 'low',
      preRoll: this._snapshotPreRoll(),
      postChunks: [],
      postCollected: 0
    };
  }

  _finalizeClip(clip) {
    const totalLen = clip.preRoll.length + clip.postCollected;
    const merged = new Float32Array(totalLen);
    merged.set(clip.preRoll, 0);
    let offset = clip.preRoll.length;
    for (const chunk of clip.postChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const wavBuffer = encodeWav16kMono(merged);
    const blob = new Blob([wavBuffer], { type: 'audio/wav' });
    this.clipsSavedCount++;
    this.onClipReady?.({
      timestampMs: clip.timestampMs,
      durationSec: Math.round((totalLen / TARGET_RATE) * 10) / 10,
      peakSnr: clip.peakSnr,
      peakDb: clip.peakDb,
      tier: clip.tier,
      band: clip.band || 'low',
      blob
    });
  }

  async _acquireWakeLock() {
    try {
      if ('wakeLock' in navigator) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => {
          this.onWakeLockChange?.(false);
        });
        this.onWakeLockChange?.(true);
      } else {
        this.onWakeLockChange?.(false);
      }
    } catch {
      this.onWakeLockChange?.(false);
    }
  }

  _handleVisibilityChange() {
    if (this.running && document.visibilityState === 'visible') {
      this._acquireWakeLock();
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
    }
  }

  async stop() {
    this.running = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    document.removeEventListener('visibilitychange', this._onVisibilityChange);

    if (this.activeClip && this.activeClip.postCollected > TARGET_RATE * 2) {
      const partial = this.activeClip;
      this.activeClip = null;
      this._finalizeClip(partial);
    } else {
      this.activeClip = null;
    }

    try {
      if (this.processor) {
        this.processor.disconnect();
        this.processor.onaudioprocess = null;
      }
      if (this.source) this.source.disconnect();
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      if (this.audioCtx) await this.audioCtx.close();
      if (this.wakeLock) await this.wakeLock.release();
    } catch {
      // ignore cleanup errors
    }

    this.processor = null;
    this.source = null;
    this.analyser = null;
    this.stream = null;
    this.audioCtx = null;
    this.wakeLock = null;
  }
}
