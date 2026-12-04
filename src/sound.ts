// Zero-asset synthesized Web Audio tactical sound engine (default muted).
const STORAGE_KEY = "tankagent.sfx";

export class SoundEngine {
  private ctx?: AudioContext;
  private noiseBuffer?: AudioBuffer;
  private enabled = false;
  private unlocked = false;
  private readonly lastPlayed = new Map<string, number>();

  constructor() {
    try {
      this.enabled = localStorage.getItem(STORAGE_KEY) === "1";
    } catch {
      this.enabled = false;
    }
  }

  get isEnabled() {
    return this.enabled;
  }

  setEnabled(next: boolean) {
    this.enabled = next;
    try {
      if (next) localStorage.setItem(STORAGE_KEY, "1");
      else localStorage.removeItem(STORAGE_KEY);
    } catch { /* Ignore blocked storage */ }
    if (next) {
      this.unlocked = true;
      this.playBeacon(true);
    }
  }

  unlock() {
    this.unlocked = true;
    if (!this.enabled) return;
    this.ensureContext(true);
  }

  private ensureContext(allowPending = false): AudioContext | undefined {
    if (!this.enabled || !this.unlocked) return undefined;
    if (!this.ctx) {
      const AudioCtor = window.AudioContext
        ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) return undefined;
      this.ctx = new AudioCtor();
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume();
      if (!allowPending) return undefined;
    }
    return this.ctx;
  }

  private allow(key: string, gapMs: number) {
    const now = performance.now();
    const prev = this.lastPlayed.get(key) ?? -1e9;
    if (now - prev < gapMs) return false;
    this.lastPlayed.set(key, now);
    return true;
  }

  private ensureNoise(ctx: AudioContext) {
    if (this.noiseBuffer) return this.noiseBuffer;
    const length = Math.floor(ctx.sampleRate * 0.3);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuffer = buffer;
    return buffer;
  }

  playFire() {
    const ctx = this.ensureContext();
    if (!ctx || !this.allow("fire", 65)) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(245, t);
    osc.frequency.exponentialRampToValueAtTime(88, t + 0.055);
    gain.gain.setValueAtTime(0.042, t);
    gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.058);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.06);
  }

  playBounce(powered = false) {
    const ctx = this.ensureContext();
    if (!ctx || !this.allow("bounce", 45)) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(powered ? 940 : 690, t);
    osc.frequency.exponentialRampToValueAtTime(powered ? 1360 : 990, t + 0.045);
    gain.gain.setValueAtTime(0.032, t);
    gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.048);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.05);
  }

  playHit(shieldBroken = false) {
    const ctx = this.ensureContext();
    if (!ctx || !this.allow("hit", 55)) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = shieldBroken ? "sawtooth" : "sine";
    osc.frequency.setValueAtTime(shieldBroken ? 580 : 160, t);
    osc.frequency.exponentialRampToValueAtTime(shieldBroken ? 240 : 58, t + 0.085);
    gain.gain.setValueAtTime(shieldBroken ? 0.045 : 0.058, t);
    gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.09);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.092);
  }

  playExplosion() {
    const ctx = this.ensureContext();
    if (!ctx || !this.allow("exp", 95)) return;
    const t = ctx.currentTime;

    const osc = ctx.createOscillator();
    const oscGain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(130, t);
    osc.frequency.exponentialRampToValueAtTime(34, t + 0.24);
    oscGain.gain.setValueAtTime(0.082, t);
    oscGain.gain.exponentialRampToValueAtTime(0.0008, t + 0.25);
    osc.connect(oscGain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.26);

    const noise = ctx.createBufferSource();
    noise.buffer = this.ensureNoise(ctx);
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(620, t);
    filter.frequency.exponentialRampToValueAtTime(140, t + 0.22);
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.05, t);
    nGain.gain.exponentialRampToValueAtTime(0.0008, t + 0.22);
    noise.connect(filter).connect(nGain).connect(ctx.destination);
    noise.start(t);
    noise.stop(t + 0.23);
  }

  playBeacon(allowPending = false) {
    const ctx = this.ensureContext(allowPending);
    if (!ctx || !this.allow("beacon", 180)) return;
    const t = ctx.currentTime;
    for (const [offset, freq] of [[0, 523.25], [0.065, 783.99]] as const) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, t + offset);
      gain.gain.setValueAtTime(0.048, t + offset);
      gain.gain.exponentialRampToValueAtTime(0.0008, t + offset + 0.13);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t + offset);
      osc.stop(t + offset + 0.135);
    }
  }
}
