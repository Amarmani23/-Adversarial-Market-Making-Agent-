/**
 * Deterministic 32-bit PRNG (Mulberry32) with Box-Muller Gaussian and Knuth Poisson samplers.
 * Every simulation and adversarial stress test uses an explicit seed for exact reproducibility.
 */
export class DeterministicRng {
  private state: number;
  private spareGaussian: number | null = null;

  constructor(seed: number) {
    if (!Number.isFinite(seed)) {
      throw new RangeError(`Seed must be finite, got ${String(seed)}`);
    }
    this.state = (seed >>> 0) || 0x9e3779b9;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform integer in [minInclusive, maxInclusive]. */
  nextInt(minInclusive: number, maxInclusive: number): number {
    if (maxInclusive < minInclusive) {
      throw new RangeError(`Invalid range [${minInclusive}, ${maxInclusive}]`);
    }
    const span = maxInclusive - minInclusive + 1;
    return minInclusive + Math.floor(this.next() * span);
  }

  /** Standard normal N(0, 1) via Box-Muller transform. */
  nextGaussian(): number {
    if (this.spareGaussian !== null) {
      const z = this.spareGaussian;
      this.spareGaussian = null;
      return z;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = this.next();
    v = this.next();
    const mag = Math.sqrt(-2.0 * Math.log(u));
    const angle = 2.0 * Math.PI * v;
    this.spareGaussian = mag * Math.sin(angle);
    return mag * Math.cos(angle);
  }

  /** Exponential(rate) inter-arrival sample. */
  nextExponential(rate: number): number {
    if (rate <= 0) {
      throw new RangeError(`Exponential rate must be > 0, got ${rate}`);
    }
    const u = Math.max(1e-12, 1 - this.next());
    return -Math.log(u) / rate;
  }

  /** Poisson(lambda) count sample. Uses Gaussian approximation for large lambda (> 30). */
  nextPoisson(lambda: number): number {
    if (lambda <= 0) return 0;
    if (lambda > 30) {
      return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * this.nextGaussian()));
    }
    const L = Math.exp(-lambda);
    let k = 0;
    let p = 1;
    do {
      k += 1;
      p *= this.next();
    } while (p > L);
    return k - 1;
  }
}
