// Pure DSP snore detection engine & 16kHz mono WAV encoder (zero DOM dependencies)

export const SENSITIVITY_PRESETS = {
  low: { snrThreshold: 13.0, minSnoreRatio: 0.52, minMidRatio: 0.6, minAbsDb: -46 },
  medium: { snrThreshold: 9.5, minSnoreRatio: 0.45, minMidRatio: 0.53, minAbsDb: -52 },
  high: { snrThreshold: 7.0, minSnoreRatio: 0.38, minMidRatio: 0.46, minAbsDb: -56 }
};

export function computeBandEnergies(freqDbArray, sampleRate, fftSize) {
  const binHz = sampleRate / fftSize;
  let lowSum = 0, lowCount = 0;
  let midSum = 0, midCount = 0;
  let highSum = 0, highCount = 0;

  for (let i = 1; i < freqDbArray.length; i++) {
    const hz = i * binHz;
    if (hz > 6000) break;
    // Convert dB (-120..0) to linear power
    const db = Math.max(-120, Number.isFinite(freqDbArray[i]) ? freqDbArray[i] : -120);
    const power = Math.pow(10, db / 10);
    if (hz >= 80 && hz <= 500) {
      lowSum += power;
      lowCount++;
    } else if (hz > 500 && hz <= 1500) {
      midSum += power;
      midCount++;
    } else if (hz > 1500 && hz <= 6000) {
      highSum += power;
      highCount++;
    }
  }

  const lowBand = lowCount ? lowSum / lowCount : 0;
  const midBand = midCount ? midSum / midCount : 0;
  const highBand = highCount ? highSum / highCount : 0;
  const lowRatio = lowBand / (lowBand + highBand + 1e-12);
  const midRatio = midBand / (midBand + highBand + 1e-12);
  const lowShare = lowBand / (lowBand + midBand + 1e-12);
  return {
    lowBand,
    snoreBand: lowBand,
    midBand,
    highBand,
    lowRatio,
    snoreRatio: lowRatio,
    midRatio,
    lowShare
  };
}

export function computeRmsDb(timeDomainFloat32) {
  let sumSq = 0;
  for (let i = 0; i < timeDomainFloat32.length; i++) {
    const v = timeDomainFloat32[i];
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, timeDomainFloat32.length));
  if (rms <= 1e-6) return -90;
  return Math.max(-90, Math.min(0, 20 * Math.log10(rms)));
}

export class SnoreDetector {
  constructor(sensitivity = 'medium') {
    this.setSensitivity(sensitivity);
    this.reset();
  }

  setSensitivity(sensitivity) {
    this.sensitivity = SENSITIVITY_PRESETS[sensitivity] ? sensitivity : 'medium';
    this.preset = SENSITIVITY_PRESETS[this.sensitivity];
  }

  reset() {
    this.calibrated = false;
    this.calibrationSamples = [];
    this.calibrationStartMs = null;
    this.noiseFloorDb = -58;

    // Active burst state
    this.inBurst = false;
    this.burstStartMs = 0;
    this.burstLastActiveMs = 0;
    this.burstPeakSnr = 0;
    this.burstPeakDb = -90;
    this.burstLowRatioSum = 0;
    this.burstMidRatioSum = 0;
    this.burstLowShareSum = 0;
    this.burstLowFrames = 0;
    this.burstMidFrames = 0;
    this.burstFrameCount = 0;
    this.burstDbSamples = [];

    // Steady-drone detector (AC compressor / fan)
    this.elevatedSinceMs = null;
    this.elevatedDbSamples = [];

    // Recent candidate bursts for rhythmic confirmation
    this.recentCandidates = [];
  }

  processFrame({ rmsDb, snoreRatio, lowRatio, midRatio = 0, lowShare, nowMs }) {
    // 1) Initial 3-second room noise calibration
    if (this.calibrationStartMs === null) {
      this.calibrationStartMs = nowMs;
    }
    if (!this.calibrated) {
      this.calibrationSamples.push(rmsDb);
      if (nowMs - this.calibrationStartMs >= 2800 && this.calibrationSamples.length >= 10) {
        const sorted = [...this.calibrationSamples].sort((a, b) => a - b);
        const p30 = sorted[Math.floor(sorted.length * 0.3)];
        this.noiseFloorDb = Math.max(-75, Math.min(-28, p30));
        this.calibrated = true;
      }
      return {
        calibrated: this.calibrated,
        noiseFloorDb: this.noiseFloorDb,
        snr: 0,
        snoreLike: false,
        activeBand: null,
        event: null
      };
    }

    const effLowRatio = Number.isFinite(lowRatio)
      ? lowRatio
      : Number.isFinite(snoreRatio)
        ? snoreRatio
        : 0;
    const effMidRatio = Number.isFinite(midRatio) ? midRatio : 0;
    const effLowShare = Number.isFinite(lowShare)
      ? lowShare
      : effMidRatio > 0
        ? effLowRatio / (effLowRatio + effMidRatio + 1e-12)
        : 1;

    const snr = rmsDb - this.noiseFloorDb;
    const { snrThreshold, minSnoreRatio, minMidRatio, minAbsDb } = this.preset;

    // 2) Steady ambient noise adaptation & AC drone rejection
    if (snr < snrThreshold * 0.6) {
      // Quiet frame: adapt floor gently
      this.noiseFloorDb = this.noiseFloorDb * 0.96 + rmsDb * 0.04;
      this.noiseFloorDb = Math.max(-78, Math.min(-25, this.noiseFloorDb));
      this.elevatedSinceMs = null;
      this.elevatedDbSamples.length = 0;
    } else {
      if (this.elevatedSinceMs === null) {
        this.elevatedSinceMs = nowMs;
        this.elevatedDbSamples = [rmsDb];
      } else {
        this.elevatedDbSamples.push(rmsDb);
        // If elevated for > 5.5s with low variance (std < 2.2 dB), it's a steady fan/AC drone
        if (nowMs - this.elevatedSinceMs > 5500 && this.elevatedDbSamples.length >= 25) {
          const mean = this.elevatedDbSamples.reduce((a, b) => a + b, 0) / this.elevatedDbSamples.length;
          const variance =
            this.elevatedDbSamples.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) /
            this.elevatedDbSamples.length;
          const std = Math.sqrt(variance);
          if (std < 2.3) {
            this.noiseFloorDb = mean;
            this.inBurst = false;
            this.elevatedSinceMs = null;
            this.elevatedDbSamples.length = 0;
            return {
              calibrated: true,
              noiseFloorDb: this.noiseFloorDb,
              snr: 0,
              snoreLike: false,
              activeBand: null,
              event: null,
              droneAbsorbed: true
            };
          }
        }
      }
    }

    // 3) Frame-level dual-band snore-like detection (low 80-500 Hz, mid 500-1500 Hz)
    const aboveLevel = snr >= snrThreshold && rmsDb >= minAbsDb;
    const lowLike = aboveLevel && effLowRatio >= minSnoreRatio;
    const midLike = aboveLevel && effMidRatio >= minMidRatio;
    const snoreLike = lowLike || midLike;
    let activeBand = null;
    if (lowLike && midLike) {
      activeBand = effLowShare >= 0.5 ? 'low' : 'mid';
    } else if (lowLike) {
      activeBand = 'low';
    } else if (midLike) {
      activeBand = 'mid';
    }
    let event = null;

    if (snoreLike) {
      if (!this.inBurst) {
        this.inBurst = true;
        this.burstStartMs = nowMs;
        this.burstPeakSnr = snr;
        this.burstPeakDb = rmsDb;
        this.burstLowRatioSum = effLowRatio;
        this.burstMidRatioSum = effMidRatio;
        this.burstLowShareSum = effLowShare;
        this.burstLowFrames = activeBand === 'low' ? 1 : 0;
        this.burstMidFrames = activeBand === 'mid' ? 1 : 0;
        this.burstFrameCount = 1;
        this.burstDbSamples = [rmsDb];
      } else {
        this.burstPeakSnr = Math.max(this.burstPeakSnr, snr);
        this.burstPeakDb = Math.max(this.burstPeakDb, rmsDb);
        this.burstLowRatioSum += effLowRatio;
        this.burstMidRatioSum += effMidRatio;
        this.burstLowShareSum += effLowShare;
        if (activeBand === 'low') this.burstLowFrames++;
        else if (activeBand === 'mid') this.burstMidFrames++;
        this.burstFrameCount++;
        this.burstDbSamples.push(rmsDb);
      }
      this.burstLastActiveMs = nowMs;

      // Guard: if a single continuous burst exceeds 4.8s, cancel it (continuous noise, not breathing)
      if (nowMs - this.burstStartMs > 4800) {
        this.inBurst = false;
      }
    } else if (this.inBurst && nowMs - this.burstLastActiveMs > 280) {
      // Finalize burst
      const durationMs = this.burstLastActiveMs - this.burstStartMs + 100;
      const frames = Math.max(1, this.burstFrameCount);
      const avgLowRatio = this.burstLowRatioSum / frames;
      const avgMidRatio = this.burstMidRatioSum / frames;
      const avgLowShare = this.burstLowShareSum / frames;
      const band =
        this.burstMidFrames > this.burstLowFrames
          ? 'mid'
          : this.burstLowFrames > this.burstMidFrames
            ? 'low'
            : avgLowShare < 0.5
              ? 'mid'
              : 'low';
      const avgRatio = band === 'mid' ? avgMidRatio : avgLowRatio;
      const peakSnr = this.burstPeakSnr;
      const peakDb = this.burstPeakDb;
      const startMs = this.burstStartMs;
      this.inBurst = false;

      if (durationMs >= 350 && durationMs <= 4200) {
        event = this._evaluateCandidate({
          startMs,
          endMs: nowMs,
          durationMs,
          peakSnr,
          peakDb,
          avgRatio,
          avgLowRatio,
          avgMidRatio,
          avgLowShare,
          band
        });
      }
    }

    return {
      calibrated: true,
      noiseFloorDb: this.noiseFloorDb,
      snr,
      snoreLike,
      activeBand,
      event
    };
  }

  _evaluateCandidate(cand) {
    // Prune candidates older than 18s
    this.recentCandidates = this.recentCandidates.filter((c) => cand.startMs - c.startMs <= 18000);

    // Look for rhythmic predecessor (1.8s to 9.5s apart)
    const rhythmicPrev = [...this.recentCandidates]
      .reverse()
      .find((c) => {
        const gap = cand.startMs - c.startMs;
        return gap >= 1800 && gap <= 9500;
      });

    // Only low-band palatal snores can confirm solo; mid-band requires breathing rhythm
    const isStrongSolo =
      cand.band === 'low' &&
      cand.peakSnr >= this.preset.snrThreshold + 8 &&
      cand.avgRatio >= 0.6 &&
      cand.durationMs >= 500 &&
      cand.durationMs <= 3500;

    const tier = cand.peakSnr >= 22 ? 3 : cand.peakSnr >= 15 ? 2 : 1;
    cand.tier = tier;

    if (rhythmicPrev || isStrongSolo) {
      const currSec = cand.durationMs / 1000;
      let prevSec = 0;
      let prevBand = null;
      if (rhythmicPrev && !rhythmicPrev.credited) {
        rhythmicPrev.credited = true;
        prevSec = rhythmicPrev.durationMs / 1000;
        prevBand = rhythmicPrev.band || 'low';
      }
      cand.credited = true;
      this.recentCandidates.push(cand);
      const lowSec = (cand.band === 'low' ? currSec : 0) + (prevBand === 'low' ? prevSec : 0);
      const midSec = (cand.band === 'mid' ? currSec : 0) + (prevBand === 'mid' ? prevSec : 0);
      return {
        type: 'snore',
        band: cand.band,
        startMs: cand.startMs,
        durationSec: currSec + prevSec,
        lowSec,
        midSec,
        peakSnr: Math.round(cand.peakSnr * 10) / 10,
        peakDb: Math.round(cand.peakDb * 10) / 10,
        avgRatio: Math.round(cand.avgRatio * 100) / 100,
        avgLowShare: Math.round(cand.avgLowShare * 100) / 100,
        tier,
        rhythmic: Boolean(rhythmicPrev)
      };
    }

    cand.credited = false;
    this.recentCandidates.push(cand);
    return null;
  }
}

export function calculateSnoreScore(timelineMinutes, totalTrackedMinutes) {
  if (!totalTrackedMinutes || totalTrackedMinutes <= 0) return 0;
  let weightedSec = 0;
  for (const m of timelineMinutes) {
    if (!m || !m.snoreSec) continue;
    const w = m.maxTier === 3 ? 1.5 : m.maxTier === 2 ? 1.0 : 0.65;
    weightedSec += m.snoreSec * w;
  }
  const weightedMin = weightedSec / 60;
  const ratio = weightedMin / Math.max(1, totalTrackedMinutes);
  // 50% moderate-to-loud snoring -> ~80 score; gentle curve
  return Math.min(100, Math.round(ratio * 165));
}

export function downsampleTo16k(float32Samples, inputSampleRate) {
  const targetRate = 16000;
  if (inputSampleRate <= targetRate) return float32Samples;
  const ratio = inputSampleRate / targetRate;
  const newLength = Math.floor(float32Samples.length / ratio);
  const result = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32Samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += float32Samples[j];
    result[i] = sum / Math.max(1, end - start);
  }
  return result;
}

export function encodeWav16kMono(samples16k) {
  const sampleRate = 16000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const dataSize = samples16k.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * (bitsPerSample / 8), true);
  view.setUint16(32, numChannels * (bitsPerSample / 8), true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples16k.length; i++) {
    const s = Math.max(-1, Math.min(1, samples16k[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return buffer;
}
