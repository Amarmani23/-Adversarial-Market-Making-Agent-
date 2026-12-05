/**
 * Fixed-capacity Float64 circular buffer with O(1) push and running sum/sum-of-squares.
 * Eliminates array shift/GC churn on hot quoting paths.
 */
export class Float64RingBuffer {
  private readonly data: Float64Array;
  private head = 0;
  private count = 0;
  private runningSum = 0;

  constructor(readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new RangeError(`RingBuffer capacity must be positive integer, got ${capacity}`);
    }
    this.data = new Float64Array(capacity);
  }

  get length(): number {
    return this.count;
  }

  get isFull(): boolean {
    return this.count === this.capacity;
  }

  push(value: number): void {
    if (!Number.isFinite(value)) {
      throw new RangeError(`RingBuffer rejects non-finite value: ${String(value)}`);
    }
    if (this.count === this.capacity) {
      this.runningSum -= this.data[this.head]!;
    } else {
      this.count += 1;
    }
    this.data[this.head] = value;
    this.runningSum += value;
    this.head = (this.head + 1) % this.capacity;
  }

  mean(): number {
    if (this.count === 0) return 0;
    return this.runningSum / this.count;
  }

  sum(): number {
    return this.runningSum;
  }

  /** Sample variance via two-pass deviation to avoid catastrophic cancellation. */
  variance(): number {
    if (this.count < 2) return 0;
    const mu = this.mean();
    let acc = 0;
    for (let i = 0; i < this.count; i += 1) {
      const idx = this.count === this.capacity ? (this.head + i) % this.capacity : i;
      const d = this.data[idx]! - mu;
      acc += d * d;
    }
    return acc / (this.count - 1);
  }

  stdDev(): number {
    return Math.sqrt(this.variance());
  }

  latest(): number | undefined {
    if (this.count === 0) return undefined;
    const idx = (this.head - 1 + this.capacity) % this.capacity;
    return this.data[idx];
  }

  percentile(p: number): number {
    if (this.count === 0) return 0;
    if (p <= 0) p = 0;
    if (p >= 1) p = 1;
    const copy = new Float64Array(this.count);
    for (let i = 0; i < this.count; i += 1) {
      const idx = this.count === this.capacity ? (this.head + i) % this.capacity : i;
      copy[i] = this.data[idx]!;
    }
    copy.sort();
    const pos = p * (this.count - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return copy[lo]!;
    return copy[lo]! * (hi - pos) + copy[hi]! * (pos - lo);
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
    this.runningSum = 0;
  }
}
