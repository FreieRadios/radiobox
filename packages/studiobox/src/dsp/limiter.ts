import { dbToGain, msToCoef } from './dsp-math';
import { DelayLine } from './delay-line';

/**
 * Sliding maximum over the last `win` samples, via a monotonic deque
 * (O(1) amortized). Lets the limiter see the loudest sample anywhere in the
 * look-ahead window, so the gain can be ramped down to meet a peak before it
 * reaches the output — on both the leading and trailing edge of a loud burst.
 */
class SlidingMax {
  private val: Float64Array;
  private dq: Int32Array; // ring of `val` indices, values decreasing front -> back
  private head = 0;
  private tail = 0; // exclusive
  private count = 0;
  private ring = 0; // next write slot in `val`

  constructor(private win: number) {
    this.val = new Float64Array(win);
    this.dq = new Int32Array(win);
  }

  push(v: number): number {
    const W = this.win;
    // The slot about to be overwritten is the sample leaving the window; if it
    // is still the running max it sits at the deque front, so drop it.
    if (this.count > 0 && this.dq[this.head] === this.ring) {
      this.head = (this.head + 1) % W;
      this.count--;
    }
    // Keep the deque monotonic: discard tail entries no larger than the new value.
    while (this.count > 0) {
      const back = (this.tail - 1 + W) % W;
      if (this.val[this.dq[back]] <= v) {
        this.tail = back;
        this.count--;
      } else break;
    }
    this.val[this.ring] = v;
    this.dq[this.tail] = this.ring;
    this.tail = (this.tail + 1) % W;
    this.count++;
    this.ring = (this.ring + 1) % W;
    return this.val[this.dq[this.head]];
  }
}

/**
 * The 4x oversampling interpolator of ITU-R BS.1770-4, Annex 2: a 48-tap FIR
 * as four phases of 12 taps. Phase p estimates the signal at a fraction of
 * the way between two samples, about `TP_DELAY` samples back.
 */
const TP_PHASES: readonly (readonly number[])[] = [
  [
    0.001708984375, 0.010986328125, -0.0196533203125, 0.033203125, -0.0594482421875,
    0.1373291015625, 0.97216796875, -0.102294921875, 0.047607421875, -0.026611328125,
    0.014892578125, -0.00830078125,
  ],
  [
    -0.0291748046875, 0.029296875, -0.0517578125, 0.089111328125, -0.16650390625, 0.465087890625,
    0.77978515625, -0.2003173828125, 0.1015625, -0.0582275390625, 0.0330810546875, -0.0189208984375,
  ],
  [
    -0.0189208984375, 0.0330810546875, -0.0582275390625, 0.1015625, -0.2003173828125, 0.77978515625,
    0.465087890625, -0.16650390625, 0.089111328125, -0.0517578125, 0.029296875, -0.0291748046875,
  ],
  [
    -0.00830078125, 0.014892578125, -0.026611328125, 0.047607421875, -0.102294921875, 0.97216796875,
    0.1373291015625, -0.0594482421875, 0.033203125, -0.0196533203125, 0.010986328125,
    0.001708984375,
  ],
];
const TP_TAPS = 12;
/** Samples the interpolated values lag the input by (rounded up). */
export const TP_DELAY = 6;

/**
 * True-peak estimate of one channel, sample by sample: the largest of the
 * newest sample and the four interpolated values about `TP_DELAY` samples
 * back. Phases unrolled into flat arrays; history doubled so the taps read
 * one contiguous run without a modulo.
 */
export class TruePeak {
  private readonly h0 = Float64Array.from(TP_PHASES[0]);
  private readonly h1 = Float64Array.from(TP_PHASES[1]);
  private readonly h2 = Float64Array.from(TP_PHASES[2]);
  private readonly h3 = Float64Array.from(TP_PHASES[3]);
  private readonly buf = new Float64Array(2 * TP_TAPS);
  private w = 0;

  push(x: number): number {
    const buf = this.buf;
    this.w = this.w === TP_TAPS - 1 ? 0 : this.w + 1;
    buf[this.w] = x;
    buf[this.w + TP_TAPS] = x;
    // x[n - i] = buf[top - i]
    const top = this.w + TP_TAPS;
    const { h0, h1, h2, h3 } = this;
    let y0 = 0;
    let y1 = 0;
    let y2 = 0;
    let y3 = 0;
    for (let i = 0; i < TP_TAPS; i++) {
      const v = buf[top - i];
      y0 += h0[i] * v;
      y1 += h1[i] * v;
      y2 += h2[i] * v;
      y3 += h3[i] * v;
    }
    let m = x < 0 ? -x : x;
    if (y0 < 0) y0 = -y0;
    if (y1 < 0) y1 = -y1;
    if (y2 < 0) y2 = -y2;
    if (y3 < 0) y3 = -y3;
    if (y0 > m) m = y0;
    if (y1 > m) m = y1;
    if (y2 > m) m = y2;
    if (y3 > m) m = y3;
    // Denormal guard: the history decays to exact zeros, no feedback path.
    return m < 1e-30 ? 0 : m;
  }
}

/**
 * Stereo-linked look-ahead brick-wall limiter, true-peak by default.
 *
 * The signal is delayed by the look-ahead window while a sliding-maximum
 * detector tracks the loudest peak within it. The gain ramps down linearly to
 * meet an upcoming peak and reaches the required reduction before that peak
 * exits the delay, so peaks never exceed the ceiling.
 *
 * True peak (`truePeak`, ITU-R BS.1770-4 Annex 2): the detector sees each
 * channel 4x oversampled, so the peaks between samples a DAC or an MP3
 * encoder will reconstruct are held under the ceiling too, not only the
 * samples. The interpolator lags its input by `TP_DELAY` samples and the
 * output's reconstruction reaches as far around each sample, so the attack
 * gets the look-ahead minus twice that to ramp; the window (look-ahead + 1
 * pushes) still covers every sample whose interpolation touches the output.
 * The latency is the look-ahead either way.
 */
export class Limiter {
  private dl: DelayLine;
  private dr: DelayLine;
  private smax: SlidingMax;
  private ceiling: number;
  private attackStep: number;
  private rel: number;
  private gain = 1;
  private tpl: TruePeak | null;
  private tpr: TruePeak | null;

  constructor(
    sampleRate: number,
    ceilingDb: number,
    lookaheadMs: number,
    releaseMs: number,
    truePeak = true
  ) {
    const look = Math.max(1, Math.round((lookaheadMs / 1000) * sampleRate));
    this.dl = new DelayLine(look);
    this.dr = new DelayLine(look);
    // Window spans the look-ahead plus the sample currently leaving the delay.
    this.smax = new SlidingMax(look + 1);
    this.ceiling = dbToGain(ceilingDb);
    this.tpl = truePeak ? new TruePeak() : null;
    this.tpr = truePeak ? new TruePeak() : null;
    // Linear attack: a step of 1/ramp per sample lets the gain fall from unity
    // to any required value within the ramp, so it always settles in time.
    // True peak: a peak shows `TP_DELAY` late and has to be met as many
    // samples early (the reconstruction around it).
    const ramp = truePeak ? Math.max(1, look - 2 * TP_DELAY) : look;
    this.attackStep = 1 / ramp;
    this.rel = msToCoef(releaseMs, sampleRate);
  }

  /** Process one stereo frame; mutates and returns `[l, r]`. */
  process(out: [number, number], l: number, r: number): [number, number] {
    let peak: number;
    if (this.tpl) {
      const a = this.tpl.push(l);
      const b = this.tpr!.push(r);
      peak = a > b ? a : b;
    } else {
      const a = l < 0 ? -l : l;
      const b = r < 0 ? -r : r;
      peak = a > b ? a : b;
    }
    const windowPeak = this.smax.push(peak);
    const required = windowPeak > this.ceiling ? this.ceiling / windowPeak : 1;
    if (required < this.gain) {
      // Ramp down, never overshooting past the target reduction.
      this.gain = Math.max(required, this.gain - this.attackStep);
    } else {
      // Release upward, but never above what the current window allows.
      this.gain = this.rel * (this.gain - required) + required;
    }
    out[0] = this.dl.process(l) * this.gain;
    out[1] = this.dr.process(r) * this.gain;
    return out;
  }

  get gainReductionDb(): number {
    return -20 * Math.log10(Math.max(this.gain, 1e-6));
  }
}
