/** The partner's paddle and balls as received (logical units). */
export interface GhostPose {
  /** False while the partner is out of lives (nothing to draw). */
  v: boolean;
  x: number;
  w: number;
  balls: [number, number][];
  fx: string[];
}

/** Render this far behind real time so there are always two snapshots to blend. */
export const GHOST_DELAY_MS = 100;
const KEEP = 24;
const SNAP_DIST = 150;

const lerp = (a: number, b: number, f: number): number => a + (b - a) * f;

/** Timestamped ghost snapshots with linear interpolation (no extrapolation: it holds the newest pose). */
export class GhostBuffer {
  private t: number[] = [];
  private p: GhostPose[] = [];

  clear(): void {
    this.t.length = 0;
    this.p.length = 0;
  }

  get size(): number {
    return this.t.length;
  }

  push(time: number, pose: GhostPose): void {
    const n = this.t.length;
    if (n > 0 && time < this.t[n - 1]) time = this.t[n - 1]; // never go back in time
    this.t.push(time);
    this.p.push(pose);
    if (this.t.length > KEEP) {
      this.t.shift();
      this.p.shift();
    }
  }

  sample(time: number): GhostPose | null {
    const n = this.t.length;
    if (n === 0) return null;
    if (time <= this.t[0]) return this.p[0];
    if (time >= this.t[n - 1]) return this.p[n - 1];
    let i = 1;
    while (this.t[i] < time) i++;
    const a = this.p[i - 1];
    const b = this.p[i];
    const f = (time - this.t[i - 1]) / Math.max(1e-6, this.t[i] - this.t[i - 1]);
    if (!a.v || !b.v) return f < 0.5 ? a : b;
    let balls: [number, number][];
    if (a.balls.length === b.balls.length) {
      balls = a.balls.map((p, k) => {
        const q = b.balls[k];
        return Math.hypot(q[0] - p[0], q[1] - p[1]) > SNAP_DIST ? [q[0], q[1]] : [lerp(p[0], q[0], f), lerp(p[1], q[1], f)];
      });
    } else balls = (f < 0.5 ? a : b).balls;
    return { v: true, x: lerp(a.x, b.x, f), w: lerp(a.w, b.w, f), balls, fx: f < 0.5 ? a.fx : b.fx };
  }
}
