'use strict';
/*
 * Microphone capture with voice-activity detection (VAD), producing 16 kHz mono WAV
 * clips that are sent straight to Gemini for transcription.
 *
 *   mode 'vad'    : emits one clip per utterance (speech followed by `pauseMs` of silence).
 *   mode 'manual' : records everything until stop(), which returns one clip.
 *
 * The VAD is an energy detector with an adaptive noise floor: a frame counts as speech
 * when its loudness is `sensitivity` times above the background level. The frame logic
 * (`feed`) has no browser dependencies, so it can be tested in Node.
 */
(function (root) {
  const TARGET_RATE = 16000;
  const PRE_ROLL_MS = 400;   // audio kept from just before speech started
  const START_MS = 150;      // speech needed to open an utterance
  const MIN_VOICED_MS = 400; // shorter blips (coughs, clicks) are dropped
  const KEEP_TAIL_MS = 300;  // trailing silence kept at the end of a clip
  const MAX_MS = 60000;      // force a cut on very long monologues

  function toBase64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  /* Float32 frames at `rate` -> { base64, mimeType, ms } as 16 kHz 16-bit mono WAV. */
  function encodeWav(frames, rate, dropTail = 0) {
    const total = frames.reduce((n, f) => n + f.length, 0) - Math.max(0, dropTail);
    if (total <= 0) return null;
    const flat = new Float32Array(total);
    let o = 0;
    for (const f of frames) {
      const n = Math.min(f.length, total - o);
      if (n <= 0) break;
      flat.set(f.subarray(0, n), o);
      o += n;
    }
    const ratio = rate / TARGET_RATE;
    const outLen = Math.max(1, Math.floor(total / ratio));
    const bytes = new Uint8Array(44 + outLen * 2);
    const v = new DataView(bytes.buffer);
    const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + outLen * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, TARGET_RATE, true); v.setUint32(28, TARGET_RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, outLen * 2, true);
    for (let i = 0; i < outLen; i++) {
      const s = Math.floor(i * ratio);
      const e = Math.min(total, Math.floor((i + 1) * ratio));
      let x;
      if (e > s + 1) { let acc = 0; for (let j = s; j < e; j++) acc += flat[j]; x = acc / (e - s); } else x = flat[Math.min(s, total - 1)];
      x = Math.max(-1, Math.min(1, x));
      v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
    }
    return { base64: toBase64(bytes), mimeType: 'audio/wav', ms: Math.round((outLen / TARGET_RATE) * 1000) };
  }

  /* The VAD state machine. Feed it Float32 frames; it calls back with clips. */
  class Vad {
    constructor({ rate, mode = 'vad', pauseMs = 1200, sensitivity = 2.5, onLevel, onState, onUtterance }) {
      Object.assign(this, { rate, mode, pauseMs, sensitivity, onLevel, onState, onUtterance });
      this.floor = 0.004;
      this.pre = []; this.preMs = 0;
      this.cur = null; this.curMs = 0; this.voicedMs = 0; this.silenceMs = 0; this.startMs = 0;
      this.all = [];
    }

    feed(frame) {
      const ms = (frame.length / this.rate) * 1000;
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      const rms = Math.sqrt(sum / frame.length);
      const thr = Math.max(this.floor * this.sensitivity, 0.006);
      const speech = rms > thr;
      // Track the background level: quickly while quiet, barely at all during speech.
      this.floor = speech ? this.floor * 0.999 + rms * 0.001 : this.floor * 0.95 + rms * 0.05;
      this.onLevel?.(Math.min(1, rms / (thr * 3)), speech);

      if (this.mode === 'manual') { this.all.push(frame); return; }

      if (!this.cur) {
        this.pre.push(frame); this.preMs += ms;
        while (this.preMs > PRE_ROLL_MS && this.pre.length > 1) { this.preMs -= (this.pre[0].length / this.rate) * 1000; this.pre.shift(); }
        if (speech) {
          this.startMs += ms;
          if (this.startMs >= START_MS) {
            this.cur = this.pre; this.curMs = this.preMs; this.voicedMs = this.startMs; this.silenceMs = 0;
            this.pre = []; this.preMs = 0;
            this.onState?.('speech');
          }
        } else {
          this.startMs = Math.max(0, this.startMs - ms);
        }
        return;
      }

      this.cur.push(frame); this.curMs += ms;
      if (speech) { this.voicedMs += ms; this.silenceMs = 0; } else this.silenceMs += ms;
      if (this.silenceMs >= this.pauseMs || this.curMs >= MAX_MS) this.cut();
    }

    /* End the current utterance now (also used for "Answer now"). */
    cut() {
      if (!this.cur) return;
      const frames = this.cur; const voiced = this.voicedMs; const silence = this.silenceMs;
      this.cur = null; this.curMs = 0; this.voicedMs = 0; this.silenceMs = 0; this.startMs = 0;
      this.onState?.('idle');
      if (voiced < MIN_VOICED_MS) return;
      const dropTail = Math.floor((Math.max(0, silence - KEEP_TAIL_MS) / 1000) * this.rate);
      const clip = encodeWav(frames, this.rate, dropTail);
      if (clip) this.onUtterance?.(clip);
    }

    finish() {
      if (this.mode === 'manual') return this.all.length ? encodeWav(this.all, this.rate) : null;
      this.cut();
      return null;
    }
  }

  /* Browser wrapper: getUserMedia -> ScriptProcessor -> Vad. */
  class Mic {
    constructor() { this.active = false; }

    async start(opts) {
      await this.stop();
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true },
      });
      const AC = root.AudioContext || root.webkitAudioContext;
      this.ctx = new AC();
      await this.ctx.resume();
      const src = this.ctx.createMediaStreamSource(this.stream);
      this.node = this.ctx.createScriptProcessor(2048, 1, 1);
      const mute = this.ctx.createGain();
      mute.gain.value = 0; // the processor must reach the destination to run; keep it silent
      src.connect(this.node); this.node.connect(mute); mute.connect(this.ctx.destination);
      this.vad = new Vad({ ...opts, rate: this.ctx.sampleRate });
      this.node.onaudioprocess = (e) => { if (this.active) this.vad.feed(new Float32Array(e.inputBuffer.getChannelData(0))); };
      this.active = true;
    }

    cut() { if (this.active) this.vad.cut(); }

    /* Stops the mic. In manual mode returns the whole recording; in VAD mode flushes the last utterance. */
    async stop() {
      if (!this.active && !this.stream) return null;
      this.active = false;
      const out = this.vad ? this.vad.finish() : null;
      try { this.node.onaudioprocess = null; this.node.disconnect(); } catch { /* ignore */ }
      this.stream?.getTracks().forEach((t) => t.stop());
      try { await this.ctx?.close(); } catch { /* ignore */ }
      this.stream = this.ctx = this.node = this.vad = null;
      return out;
    }
  }

  root.Recorder = { Mic, Vad, encodeWav, TARGET_RATE };
  if (typeof module !== 'undefined') module.exports = root.Recorder;
})(typeof window !== 'undefined' ? window : globalThis);
