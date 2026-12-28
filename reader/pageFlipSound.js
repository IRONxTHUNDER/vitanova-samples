// =========================================================
// LOW-LATENCY PAGE-FLIP SOUND CONTROLLER
// Preloads & decodes the flip sound into an in-memory Web
// Audio AudioBuffer (primary path) with leading-silence
// trimming and 120ms debounce cooldown, plus a preloaded
// HTMLAudioElement fallback only if Web Audio is unavailable.
// =========================================================

export const DEFAULT_PAGE_FLIP_MP3 = "./page-flip.mp3";
export const DEFAULT_FLIP_SOUND_COOLDOWN_MS = 120;
export const DEFAULT_SILENCE_THRESHOLD = 0.012;

function defaultCreateAudio(src) {
  if (typeof Audio === "undefined") return null;
  const audio = new Audio();
  audio.preload = "auto";
  audio.src = src;
  return audio;
}

function defaultCreateAudioContext() {
  if (typeof window === "undefined") return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  return Ctx ? new Ctx() : null;
}

function defaultFetch(url) {
  if (typeof fetch !== "function") return Promise.reject(new Error("fetch unavailable"));
  return fetch(url);
}

function defaultNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Pure helper: find the first sample index across all channels whose absolute
 * amplitude exceeds `threshold`, returning the trimmed start offset in seconds
 * (with a tiny 1ms safety pre-roll so the initial paper attack is never clipped).
 */
export function findLeadingSilenceOffset(
  audioBuffer,
  threshold = DEFAULT_SILENCE_THRESHOLD,
  preRollMs = 1
) {
  if (!audioBuffer || typeof audioBuffer.getChannelData !== "function") return 0;
  const sampleRate = Number(audioBuffer.sampleRate) || 44100;
  const channels = Math.max(1, Number(audioBuffer.numberOfChannels) || 1);
  const length = Number(audioBuffer.length) || 0;
  if (length <= 0) return 0;

  let firstActive = length;
  for (let ch = 0; ch < channels; ch++) {
    const data = audioBuffer.getChannelData(ch);
    if (!data) continue;
    const scanLimit = Math.min(length, firstActive, data.length);
    for (let i = 0; i < scanLimit; i++) {
      if (Math.abs(data[i]) >= threshold) {
        firstActive = i;
        break;
      }
    }
  }

  if (firstActive >= length || firstActive <= 0) return 0;
  const preRollSamples = Math.floor((sampleRate * preRollMs) / 1000);
  const startSample = Math.max(0, firstActive - preRollSamples);
  return startSample / sampleRate;
}

/**
 * Copy the non-silent tail of a decoded AudioBuffer starting at `offsetSec`
 * into a compact AudioBuffer when possible, for zero-offset instant playback.
 */
function createTrimmedBuffer(ctx, sourceBuffer, offsetSec) {
  if (!ctx || typeof ctx.createBuffer !== "function" || offsetSec <= 0) {
    return { buffer: sourceBuffer, offsetSec: 0 };
  }
  const sampleRate = sourceBuffer.sampleRate || 44100;
  const startSample = Math.floor(offsetSec * sampleRate);
  const remaining = sourceBuffer.length - startSample;
  if (startSample <= 0 || remaining <= 0) {
    return { buffer: sourceBuffer, offsetSec: 0 };
  }

  try {
    const channels = Math.max(1, sourceBuffer.numberOfChannels || 1);
    const trimmed = ctx.createBuffer(channels, remaining, sampleRate);
    for (let ch = 0; ch < channels; ch++) {
      const src = sourceBuffer.getChannelData(ch);
      const dst = trimmed.getChannelData(ch);
      if (src && dst) {
        dst.set(src.subarray(startSample, startSample + remaining));
      }
    }
    return { buffer: trimmed, offsetSec: 0 };
  } catch {
    return { buffer: sourceBuffer, offsetSec };
  }
}

export class PageFlipSoundController {
  constructor({
    mp3Url = DEFAULT_PAGE_FLIP_MP3,
    mp3Volume = 0.55,
    fallbackVolume = 0.14,
    cooldownMs = DEFAULT_FLIP_SOUND_COOLDOWN_MS,
    silenceThreshold = DEFAULT_SILENCE_THRESHOLD,
    createAudio = defaultCreateAudio,
    createAudioContext = defaultCreateAudioContext,
    fetchImpl = defaultFetch,
    nowFn = defaultNow
  } = {}) {
    this.mp3Url = typeof mp3Url === "string" ? mp3Url.trim() : "";
    this.mp3Volume = mp3Volume;
    this.fallbackVolume = fallbackVolume;
    this.cooldownMs = Math.max(0, Number(cooldownMs) || 0);
    this.silenceThreshold = silenceThreshold;
    this.createAudio = createAudio;
    this.createAudioContext = createAudioContext;
    this.fetchImpl = fetchImpl;
    this.nowFn = nowFn;

    // Web Audio primary state: "idle" | "loading" | "ready" | "unavailable"
    this.bufferState = this.mp3Url ? "idle" : "unavailable";
    this.audioCtx = null;
    this.decodedBuffer = null;
    this.decodedOffsetSec = 0;
    this.decodePromise = null;
    this.noiseBuffer = null;

    // HTMLAudioElement fallback state (only used when Web Audio is unavailable)
    this.htmlAudioState = this.mp3Url ? "untested" : "unavailable";
    this.baseAudio = null;
    this.audioPool = [];
    this.poolIndex = 0;

    // Debounce guard & diagnostics
    this.lastPlayTimestamp = -Infinity;
    this.lastPlayedMode = null;
  }

  setMp3Url(url) {
    const next = typeof url === "string" ? url.trim() : "";
    if (next === this.mp3Url) return;
    this.mp3Url = next;
    this.bufferState = next ? "idle" : "unavailable";
    this.decodedBuffer = null;
    this.decodedOffsetSec = 0;
    this.decodePromise = null;
    this.htmlAudioState = next ? "untested" : "unavailable";
    this.baseAudio = null;
    this.audioPool = [];
    this.poolIndex = 0;
  }

  ensureAudioContext({ resume = true } = {}) {
    if (!this.audioCtx) {
      try {
        this.audioCtx = this.createAudioContext();
      } catch {
        this.audioCtx = null;
        return null;
      }
    }
    if (
      resume &&
      this.audioCtx &&
      this.audioCtx.state === "suspended" &&
      typeof this.audioCtx.resume === "function"
    ) {
      try {
        const res = this.audioCtx.resume();
        if (res && typeof res.catch === "function") {
          res.catch(() => {});
        }
      } catch {
        // Ignore resume errors in restricted contexts
      }
    }
    return this.audioCtx;
  }

  getSoftNoiseBuffer(ctx) {
    if (this.noiseBuffer && this.noiseBuffer.sampleRate === ctx.sampleRate) {
      return this.noiseBuffer;
    }
    const durationSec = 0.16;
    const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec));
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);

    // Lightly smoothed noise for soft paper swish with zero leading silence
    let prev = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      prev = prev * 0.62 + white * 0.38;
      data[i] = prev;
    }

    this.noiseBuffer = buffer;
    return buffer;
  }

  preload() {
    const ctx = this.ensureAudioContext({ resume: true });

    // Primary path: fetch & decode MP3 into an in-memory AudioBuffer with leading silence trimmed
    if (ctx && typeof ctx.decodeAudioData === "function" && this.mp3Url) {
      if (this.bufferState === "idle") {
        this.bufferState = "loading";
        this.decodePromise = this.fetchImpl(this.mp3Url)
          .then((res) => {
            if (!res || !res.ok) throw new Error(`HTTP ${res?.status || "error"}`);
            return res.arrayBuffer();
          })
          .then((arrayBuffer) => {
            // Copy slice for engines that detach buffers during decode
            const copy = typeof arrayBuffer.slice === "function" ? arrayBuffer.slice(0) : arrayBuffer;
            return ctx.decodeAudioData(copy);
          })
          .then((decoded) => {
            const offsetSec = findLeadingSilenceOffset(decoded, this.silenceThreshold);
            const trimmed = createTrimmedBuffer(ctx, decoded, offsetSec);
            this.decodedBuffer = trimmed.buffer;
            this.decodedOffsetSec = trimmed.offsetSec;
            this.bufferState = "ready";
            return trimmed.buffer;
          })
          .catch(() => {
            this.bufferState = "unavailable";
            this.decodedBuffer = null;
            this.decodedOffsetSec = 0;
            return null;
          });
      }
      return this.decodePromise;
    }

    // Fallback path: preload HTMLAudioElement only when Web Audio API is unavailable
    if (this.mp3Url && this.htmlAudioState === "untested") {
      this.initBaseAudio();
    }
    return null;
  }

  initBaseAudio() {
    if (!this.mp3Url || this.htmlAudioState === "unavailable") return null;
    if (this.baseAudio) return this.baseAudio;

    try {
      const audio = this.createAudio(this.mp3Url);
      if (!audio) {
        this.htmlAudioState = "unavailable";
        return null;
      }

      this.htmlAudioState = "loading";

      const markReady = () => {
        if (this.htmlAudioState === "loading" || this.htmlAudioState === "untested") {
          this.htmlAudioState = "ready";
        }
      };

      const markError = () => {
        this.htmlAudioState = "unavailable";
        this.audioPool = [];
      };

      if (typeof audio.addEventListener === "function") {
        audio.addEventListener("canplaythrough", markReady, { once: true });
        audio.addEventListener("loadeddata", markReady, { once: true });
        audio.addEventListener("error", markError, { once: true });
      }

      this.baseAudio = audio;
      return audio;
    } catch {
      this.htmlAudioState = "unavailable";
      return null;
    }
  }

  getPooledAudioInstance() {
    if (!this.baseAudio) return null;
    if (this.htmlAudioState !== "ready") {
      return this.baseAudio;
    }
    if (this.audioPool.length === 0) {
      this.audioPool.push(this.baseAudio);
    }
    if (this.audioPool.length < 3) {
      const instance = this.createAudio(this.mp3Url);
      if (instance) {
        if (typeof instance.addEventListener === "function") {
          instance.addEventListener("error", () => {
            this.htmlAudioState = "unavailable";
          });
        }
        this.audioPool.push(instance);
      }
    }

    const chosen = this.audioPool[this.poolIndex % this.audioPool.length];
    this.poolIndex = (this.poolIndex + 1) % this.audioPool.length;
    return chosen;
  }

  playDecodedBuffer(ctx) {
    if (!ctx || !this.decodedBuffer) return false;
    try {
      const source = ctx.createBufferSource();
      source.buffer = this.decodedBuffer;

      if (typeof ctx.createGain === "function") {
        const gain = ctx.createGain();
        if (gain.gain && typeof gain.gain.setValueAtTime === "function") {
          gain.gain.setValueAtTime(this.mp3Volume, ctx.currentTime || 0);
        } else if (gain.gain) {
          gain.gain.value = this.mp3Volume;
        }
        source.connect(gain);
        gain.connect(ctx.destination);
      } else {
        source.connect(ctx.destination);
      }

      // Trigger immediately at currentTime=0 (start right away with trimmed offset)
      if (this.decodedOffsetSec > 0) {
        source.start(0, this.decodedOffsetSec);
      } else {
        source.start(0);
      }
      this.lastPlayedMode = "webaudio";
      return true;
    } catch {
      return false;
    }
  }

  playSynthesizedFallback(ctx) {
    if (!ctx) return false;
    try {
      const now = ctx.currentTime || 0;
      const noise = ctx.createBufferSource();
      noise.buffer = this.getSoftNoiseBuffer(ctx);

      const bandpass = ctx.createBiquadFilter();
      bandpass.type = "bandpass";
      bandpass.Q.setValueAtTime(1.1, now);
      bandpass.frequency.setValueAtTime(920, now);
      bandpass.frequency.exponentialRampToValueAtTime(1800, now + 0.055);
      bandpass.frequency.exponentialRampToValueAtTime(700, now + 0.15);

      const lowpass = ctx.createBiquadFilter();
      lowpass.type = "lowpass";
      lowpass.frequency.setValueAtTime(2400, now);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(this.fallbackVolume, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.155);

      noise.connect(bandpass);
      bandpass.connect(lowpass);
      lowpass.connect(gain);
      gain.connect(ctx.destination);

      noise.start(now);
      noise.stop(now + 0.16);
      this.lastPlayedMode = "fallback";
      return true;
    } catch {
      return false;
    }
  }

  playHtmlAudioFallback() {
    if (!this.mp3Url || this.htmlAudioState === "unavailable") return false;
    const base = this.initBaseAudio();
    const audio = this.getPooledAudioInstance() || base;
    if (!audio || typeof audio.play !== "function") {
      this.htmlAudioState = "unavailable";
      return false;
    }

    try {
      audio.volume = this.mp3Volume;
      if (typeof audio.pause === "function" && !audio.paused) {
        audio.pause();
      }
      try {
        audio.currentTime = 0;
      } catch {
        // Ignore if media metadata isn't seekable yet
      }

      const playPromise = audio.play();
      this.lastPlayedMode = "html-audio";

      if (playPromise && typeof playPromise.then === "function") {
        playPromise
          .then(() => {
            if (this.htmlAudioState !== "unavailable") {
              this.htmlAudioState = "ready";
            }
          })
          .catch((err) => {
            if (!err || err.name !== "AbortError") {
              this.htmlAudioState = "unavailable";
            }
          });
      }
      return true;
    } catch {
      this.htmlAudioState = "unavailable";
      return false;
    }
  }

  play() {
    const nowMs = this.nowFn();
    if (this.cooldownMs > 0 && nowMs - this.lastPlayTimestamp < this.cooldownMs) {
      return false;
    }
    this.lastPlayTimestamp = nowMs;

    // 1. Synchronously create/resume AudioContext inside the user gesture
    const ctx = this.ensureAudioContext({ resume: true });

    // 2. Primary path: decoded in-memory Web Audio AudioBuffer (instant <2ms trigger)
    if (ctx && this.bufferState === "ready" && this.decodedBuffer) {
      if (this.playDecodedBuffer(ctx)) {
        return true;
      }
    }

    // 3. Kick off decode if not yet started while playing zero-latency synthesized swish
    if (ctx && typeof ctx.decodeAudioData === "function" && this.mp3Url) {
      if (this.bufferState === "idle") {
        this.preload();
      }
      return this.playSynthesizedFallback(ctx);
    }

    // 4. Fallback path: preloaded HTMLAudioElement only when Web Audio API is unavailable
    if (this.playHtmlAudioFallback()) {
      return true;
    }

    return ctx ? this.playSynthesizedFallback(ctx) : false;
  }
}
