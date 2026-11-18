import { Limiter, TruePeak } from '../../src/dsp/limiter';
import { dbToGain } from '../../src/dsp/dsp-math';
import { rng } from '../../test-support/voice';

const SR = 48000;

describe('Limiter', () => {
  it('passes a signal below the ceiling through unchanged (after the look-ahead delay)', () => {
    const lim = new Limiter(SR, 6, 5, 50); // ceiling +6 dB
    const out: [number, number] = [0, 0];
    const look = Math.round((5 / 1000) * SR);
    let tail: [number, number] = [0, 0];
    for (let i = 0; i < look + 500; i++) tail = [...lim.process(out, 0.5, 0.5)] as [number, number];
    expect(tail[0]).toBeCloseTo(0.5, 4);
    expect(tail[1]).toBeCloseTo(0.5, 4);
    expect(lim.gainReductionDb).toBeCloseTo(0, 4);
  });

  it('never lets the output exceed the ceiling for a sustained loud signal', () => {
    const lim = new Limiter(SR, -1, 5, 50); // ceiling -1 dBFS
    const ceiling = dbToGain(-1);
    const out: [number, number] = [0, 0];
    let maxAbs = 0;
    for (let i = 0; i < 4000; i++) {
      lim.process(out, 1, 1); // +0 dBFS, above the -1 dB ceiling
      if (i > 1000) maxAbs = Math.max(maxAbs, Math.abs(out[0]), Math.abs(out[1]));
    }
    expect(maxAbs).toBeLessThanOrEqual(ceiling + 0.01);
    expect(lim.gainReductionDb).toBeGreaterThan(0);
  });

  it('brick-walls a sudden sustained transient with no overshoot', () => {
    // The linear attack reaches the required reduction within the look-ahead
    // window, so even the very first loud output sample is already at the ceiling.
    const lim = new Limiter(SR, -1, 5, 50);
    const ceiling = dbToGain(-1);
    const look = Math.round((5 / 1000) * SR);
    const out: [number, number] = [0, 0];
    let maxAbs = 0;
    for (let i = 0; i < look; i++) lim.process(out, 0, 0); // silence fills the look-ahead
    for (let i = 0; i < look + 2000; i++) {
      lim.process(out, 4, 4); // abrupt 4x-over-ceiling block
      maxAbs = Math.max(maxAbs, Math.abs(out[0]), Math.abs(out[1]));
    }
    expect(maxAbs).toBeLessThanOrEqual(ceiling + 1e-3);
  });

  it('catches a lone single-sample impulse without overshoot (sliding window-max)', () => {
    // A 1-sample spike amid quiet audio: the window-max keeps the gain low for the
    // whole time the spike is in flight, so it surfaces clamped to the ceiling.
    const lim = new Limiter(SR, -1, 5, 50);
    const ceiling = dbToGain(-1);
    const out: [number, number] = [0, 0];
    let maxAbs = 0;
    for (let i = 0; i < 2000; i++) {
      const x = i === 500 ? 5 : 0.1; // lone 5.0 spike, otherwise below the ceiling
      lim.process(out, x, x);
      maxAbs = Math.max(maxAbs, Math.abs(out[0]), Math.abs(out[1]));
    }
    expect(maxAbs).toBeLessThanOrEqual(ceiling + 1e-3);
  });

  it('is stereo-linked — both channels share one gain', () => {
    const lim = new Limiter(SR, -1, 5, 50);
    const out: [number, number] = [0, 0];
    for (let i = 0; i < 4000; i++) lim.process(out, 1, 0.2); // L drives, R quieter
    // Both delayed inputs are scaled by the same gain, so their ratio is preserved.
    expect(out[1] / out[0]).toBeCloseTo(0.2, 3);
  });

  describe('true peak (4x oversampled, ITU-R BS.1770-4 Annex 2)', () => {
    const LOOK = Math.round((5 / 1000) * SR);
    /** A sine at fs/4 starting at 45 degrees: every sample sits at 0.707 of
     *  the waveform's peak, which lies exactly between two samples. */
    const quarter = (i: number, amp: number) => amp * Math.sin((Math.PI / 2) * i + Math.PI / 4);

    /** Run `x` (mono, both channels) through `lim`; the BS.1770 true peak of
     *  the output and the output itself. */
    function run(lim: Limiter, x: Float64Array): { tp: number; y: Float64Array } {
      const meter = new TruePeak();
      const out: [number, number] = [0, 0];
      const y = new Float64Array(x.length);
      let tp = 0;
      for (let i = 0; i < x.length; i++) {
        lim.process(out, x[i], x[i]);
        y[i] = out[0];
        const m = meter.push(out[0]);
        if (m > tp) tp = m;
      }
      return { tp, y };
    }

    it('the meter reads a sine at fs/4, 45 degrees, at its peak, not 3 dB under', () => {
      const m = new TruePeak();
      let tp = 0;
      let sp = 0;
      for (let i = 0; i < 2000; i++) {
        const x = quarter(i, 1);
        sp = Math.max(sp, Math.abs(x));
        tp = Math.max(tp, m.push(x));
      }
      expect(20 * Math.log10(sp)).toBeCloseTo(-3.01, 1);
      // The 4x points fall 1/8 sample from this peak and the standard's
      // filter ripples a little at 12 kHz: it reads within 0.2 dB of it.
      expect(Math.abs(20 * Math.log10(tp))).toBeLessThan(0.2);
    });

    it('holds the inter-sample peak of a full-scale fs/4 sine under the ceiling', () => {
      const x = Float64Array.from({ length: 8000 }, (_, i) => quarter(i, 1));
      const { tp, y } = run(new Limiter(SR, -1, 5, 50), x);
      expect(tp).toBeLessThanOrEqual(dbToGain(-1) * (1 + 1e-6));
      // Analytically: the output is g * x, whose real peak is g (the sine's
      // amplitude). Over the 4x estimate's 0.17 dB, never more.
      const g = Math.abs(y[6000] / x[6000 - LOOK]);
      expect(20 * Math.log10(g)).toBeLessThanOrEqual(-1 + 0.18);
    });

    it('the sample-peak mode lets the same sine through 3 dB over the ceiling', () => {
      const x = Float64Array.from({ length: 8000 }, (_, i) => quarter(i, 1));
      const { tp } = run(new Limiter(SR, -1, 5, 50, false), x);
      expect(20 * Math.log10(tp)).toBeGreaterThan(-0.2);
    });

    it('keeps true peaks under the ceiling on clicks, edges and bursts of bright noise', () => {
      const r = rng(5);
      const n = SR * 2;
      const x = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const sec = i / SR;
        if (sec < 0.4)
          x[i] = i % 4800 === 100 ? 1.5 : 0.05 * r(); // full-scale clicks
        else if (sec < 0.8)
          x[i] = (Math.floor(i / 7) % 2 ? 1 : -1) * 0.95; // hard edges
        else if (sec < 1.2)
          x[i] = 1.2 * r(); // white noise, peaks over full scale
        else if (sec < 1.6)
          x[i] = (i % 2400 < 200 ? 1.4 : 0.1) * Math.sin(2.7 * i); // bright bursts
        else x[i] = quarter(i, 1.3) * (i % 1000 < 30 ? 1 : 0.2); // fs/4 blips after quiet
      }
      const ceiling = dbToGain(-1);
      const { tp } = run(new Limiter(SR, -1, 5, 50), x);
      // The reconstruction of an output whose gain moves sample by sample can
      // pass the ceiling by a hair; 0.05 dB is the allowance.
      expect(20 * Math.log10(tp / ceiling)).toBeLessThan(0.05);
    });

    it('keeps its latency: the look-ahead, as before', () => {
      for (const tp of [true, false]) {
        const lim = new Limiter(SR, -1, 5, 50, tp);
        const out: [number, number] = [0, 0];
        let at = -1;
        for (let i = 0; i < 1000; i++) {
          lim.process(out, i === 100 ? 0.5 : 0, 0);
          if (out[0] !== 0 && at < 0) at = i;
        }
        expect(at).toBe(100 + LOOK);
        expect(out[0]).toBe(0);
      }
    });

    it('stays finite and silent on silence and on denormal-sized input', () => {
      const lim = new Limiter(SR, -1, 5, 50);
      const out: [number, number] = [0, 0];
      for (let i = 0; i < 5000; i++) {
        lim.process(out, i < 10 ? 1e-310 : 0, 0);
        expect(Number.isFinite(out[0])).toBe(true);
      }
      expect(out[0]).toBe(0);
      expect(lim.gainReductionDb).toBeCloseTo(0, 6);
    });
  });
});
