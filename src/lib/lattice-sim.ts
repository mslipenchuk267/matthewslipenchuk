// Toroidal triangle-lattice simulation stored in flat typed arrays.
// Zero per-frame heap allocations; an exact Verlet neighbor list over open
// nodes (degree < DEGREE_CAP) avoids O(N^2) pair scans on ~99% of frames while
// preserving the exact hysteresis, wrapping, and fade behavior.

export const LINK_DIST = 140;
export const BREAK_DIST = 180;
export const DEGREE_CAP = 3;

const ACCEL = 150;
const FRICTION = 0.98;
const SPEED_CAP = 220;
const SPEED_CAP_SQ = SPEED_CAP * SPEED_CAP;
const FADE_IN_SPEED = 3.0;
const FADE_OUT_SPEED = 2.0;

const LINK_DIST_SQ = LINK_DIST * LINK_DIST;
const BREAK_DIST_SQ = BREAK_DIST * BREAK_DIST;
const INV_LINK_DIST = 1 / LINK_DIST;

// Skin margin for the Verlet neighbor list: while 2 * accumDisp < SKIN, no
// pair outside the list can move within LINK_DIST on the torus.
const VERLET_SKIN = 60;
const VERLET_HALF_SKIN = VERLET_SKIN * 0.5;
const VERLET_CUTOFF = LINK_DIST + VERLET_SKIN;
const VERLET_CUTOFF_SQ = VERLET_CUTOFF * VERLET_CUTOFF;

// Edge colors as [hue, saturation %, lightness %]: one cohesive set of mint,
// teal, sky, lavender, rose, and amber. Dark mode uses lighter tints so they
// glow on the dark page; light mode uses deeper shades so they read on sage.
const DARK_HSL: readonly [number, number, number][] = [
  [145, 45, 70],
  [176, 45, 58],
  [208, 70, 70],
  [258, 70, 78],
  [335, 70, 76],
  [42, 85, 62],
];

const LIGHT_HSL: readonly [number, number, number][] = [
  [148, 40, 38],
  [178, 55, 32],
  [212, 55, 46],
  [258, 45, 55],
  [335, 50, 50],
  [38, 80, 42],
];

function hslToRgb(h: number, sPct: number, lPct: number): readonly [number, number, number] {
  const s = sPct / 100;
  const l = lPct / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return [r + m, g + m, b + m];
}

export const DARK_PALETTE: readonly string[] = DARK_HSL.map(
  ([h, s, l]) => `hsl(${h}, ${s}%, ${l}%)`,
);
export const LIGHT_PALETTE: readonly string[] = LIGHT_HSL.map(
  ([h, s, l]) => `hsl(${h}, ${s}%, ${l}%)`,
);
export const DARK_PALETTE_RGB: readonly (readonly [number, number, number])[] = DARK_HSL.map(
  ([h, s, l]) => hslToRgb(h, s, l),
);
export const LIGHT_PALETTE_RGB: readonly (readonly [number, number, number])[] = LIGHT_HSL.map(
  ([h, s, l]) => hslToRgb(h, s, l),
);

export const PALETTE_SIZE = DARK_HSL.length;

export interface LatticeFrame {
  nodeCount: number;
  nodeX: Float64Array;
  nodeY: Float64Array;
  lineCount: number;
  lineX1: Float64Array;
  lineY1: Float64Array;
  lineX2: Float64Array;
  lineY2: Float64Array;
  lineAlpha: Float64Array;
  lineColorIdx: Uint8Array;
}

export interface LatticeSimulation {
  readonly frame: LatticeFrame;
  step(now: number, dt: number, reducedMotion: boolean): void;
  resize(width: number, height: number): void;
}

function growUint16(src: Uint16Array, nextCap: number) {
  const dst = new Uint16Array(nextCap);
  dst.set(src);
  return dst;
}

function growUint8(src: Uint8Array, nextCap: number) {
  const dst = new Uint8Array(nextCap);
  dst.set(src);
  return dst;
}

function growFloat64(src: Float64Array, nextCap: number) {
  const dst = new Float64Array(nextCap);
  dst.set(src);
  return dst;
}

// Class fields stay unboxed in V8 instead of allocating HeapNumbers in closure slots.
class TypedLatticeSimulation implements LatticeSimulation {
  readonly frame: LatticeFrame;

  private readonly nodeCount: number;
  private width: number;
  private height: number;
  private halfW: number;
  private halfH: number;

  private readonly nodeX: Float64Array;
  private readonly nodeY: Float64Array;
  private readonly nodeVX: Float64Array;
  private readonly nodeVY: Float64Array;

  private edgeCap = 256;
  private edgeI = new Uint16Array(256);
  private edgeJ = new Uint16Array(256);
  private edgeOpacity = new Float64Array(256);
  private edgeColorIdx = new Uint8Array(256);
  private edgeLastActive = new Float64Array(256);
  private edgeCount = 0;

  // Dense pair membership table (80x80 = 6.4 KB, fits in L1 cache).
  private readonly edgeExists: Uint8Array;
  private readonly degree: Uint8Array;
  private readonly openNodes: Uint16Array;
  private readonly inVerletOpen: Uint8Array;

  private verletCap = 256;
  private verletI = new Uint16Array(256);
  private verletJ = new Uint16Array(256);
  private verletCount = 0;
  private verletDirty = true;
  private accumDisp = 0;

  private candCap = 128;
  private candI = new Uint16Array(128);
  private candJ = new Uint16Array(128);
  private candDSq = new Float64Array(128);

  private lineCap = 512;
  private lineX1 = new Float64Array(512);
  private lineY1 = new Float64Array(512);
  private lineX2 = new Float64Array(512);
  private lineY2 = new Float64Array(512);
  private lineAlpha = new Float64Array(512);
  private lineColorIdx = new Uint8Array(512);

  constructor(nodeCount: number, initialWidth: number, initialHeight: number) {
    this.nodeCount = nodeCount;
    this.width = initialWidth;
    this.height = initialHeight;
    this.halfW = initialWidth * 0.5;
    this.halfH = initialHeight * 0.5;

    const nodeX = new Float64Array(nodeCount);
    const nodeY = new Float64Array(nodeCount);
    for (let i = 0; i < nodeCount; i++) {
      nodeX[i] = Math.random() * initialWidth;
      nodeY[i] = Math.random() * initialHeight;
    }
    this.nodeX = nodeX;
    this.nodeY = nodeY;
    this.nodeVX = new Float64Array(nodeCount);
    this.nodeVY = new Float64Array(nodeCount);

    this.edgeExists = new Uint8Array(nodeCount * nodeCount);
    this.degree = new Uint8Array(nodeCount);
    this.openNodes = new Uint16Array(nodeCount);
    this.inVerletOpen = new Uint8Array(nodeCount);

    this.frame = {
      nodeCount,
      nodeX,
      nodeY,
      lineCount: 0,
      lineX1: this.lineX1,
      lineY1: this.lineY1,
      lineX2: this.lineX2,
      lineY2: this.lineY2,
      lineAlpha: this.lineAlpha,
      lineColorIdx: this.lineColorIdx,
    };
  }

  private ensureEdgeCap(needed: number) {
    if (needed <= this.edgeCap) return;
    const nextCap = Math.max(this.edgeCap * 2, needed);
    this.edgeI = growUint16(this.edgeI, nextCap);
    this.edgeJ = growUint16(this.edgeJ, nextCap);
    this.edgeOpacity = growFloat64(this.edgeOpacity, nextCap);
    this.edgeColorIdx = growUint8(this.edgeColorIdx, nextCap);
    this.edgeLastActive = growFloat64(this.edgeLastActive, nextCap);
    this.edgeCap = nextCap;
  }

  private ensureVerletCap(needed: number) {
    if (needed <= this.verletCap) return;
    const nextCap = Math.max(this.verletCap * 2, needed);
    this.verletI = growUint16(this.verletI, nextCap);
    this.verletJ = growUint16(this.verletJ, nextCap);
    this.verletCap = nextCap;
  }

  private ensureCandCap(needed: number) {
    if (needed <= this.candCap) return;
    const nextCap = Math.max(this.candCap * 2, needed);
    this.candI = growUint16(this.candI, nextCap);
    this.candJ = growUint16(this.candJ, nextCap);
    this.candDSq = growFloat64(this.candDSq, nextCap);
    this.candCap = nextCap;
  }

  private ensureLineCap(needed: number) {
    if (needed <= this.lineCap) return;
    const nextCap = Math.max(this.lineCap * 2, needed);
    this.lineX1 = growFloat64(this.lineX1, nextCap);
    this.lineY1 = growFloat64(this.lineY1, nextCap);
    this.lineX2 = growFloat64(this.lineX2, nextCap);
    this.lineY2 = growFloat64(this.lineY2, nextCap);
    this.lineAlpha = growFloat64(this.lineAlpha, nextCap);
    this.lineColorIdx = growUint8(this.lineColorIdx, nextCap);
    this.lineCap = nextCap;
    this.frame.lineX1 = this.lineX1;
    this.frame.lineY1 = this.lineY1;
    this.frame.lineX2 = this.lineX2;
    this.frame.lineY2 = this.lineY2;
    this.frame.lineAlpha = this.lineAlpha;
    this.frame.lineColorIdx = this.lineColorIdx;
  }

  private pushSegment(
    x1: number, y1: number, x2: number, y2: number,
    colorIdx: number, alpha: number,
  ) {
    const idx = this.frame.lineCount;
    if (idx >= this.lineCap) this.ensureLineCap(idx + 2);
    this.lineX1[idx] = x1;
    this.lineY1[idx] = y1;
    this.lineX2[idx] = x2;
    this.lineY2[idx] = y2;
    this.lineColorIdx[idx] = colorIdx;
    this.lineAlpha[idx] = alpha;
    this.frame.lineCount = idx + 1;
  }

  private emitWrappedLine(
    x1: number, y1: number, x2: number, y2: number,
    needsH: boolean, needsV: boolean,
    colorIdx: number, alpha: number,
  ) {
    if (!needsH && !needsV) {
      this.pushSegment(x1, y1, x2, y2, colorIdx, alpha);
      return;
    }

    const w = this.width;
    const h = this.height;
    const actualX2 = needsH ? (x2 > x1 ? x2 - w : x2 + w) : x2;
    const actualY2 = needsV ? (y2 > y1 ? y2 - h : y2 + h) : y2;

    if (needsH && !needsV) {
      if (actualX2 < x1) {
        const t = x1 / (x1 - actualX2);
        const iy = y1 + t * (actualY2 - y1);
        this.pushSegment(x1, y1, 0, iy, colorIdx, alpha);
        this.pushSegment(w, iy, x2, y2, colorIdx, alpha);
      } else {
        const t = (w - x1) / (actualX2 - x1);
        const iy = y1 + t * (actualY2 - y1);
        this.pushSegment(x1, y1, w, iy, colorIdx, alpha);
        this.pushSegment(0, iy, x2, y2, colorIdx, alpha);
      }
    } else if (needsV && !needsH) {
      if (actualY2 < y1) {
        const t = y1 / (y1 - actualY2);
        const ix = x1 + t * (actualX2 - x1);
        this.pushSegment(x1, y1, ix, 0, colorIdx, alpha);
        this.pushSegment(ix, h, x2, y2, colorIdx, alpha);
      } else {
        const t = (h - y1) / (actualY2 - y1);
        const ix = x1 + t * (actualX2 - x1);
        this.pushSegment(x1, y1, ix, h, colorIdx, alpha);
        this.pushSegment(ix, 0, x2, y2, colorIdx, alpha);
      }
    } else {
      this.pushSegment(x1, y1, actualX2, actualY2, colorIdx, alpha);
    }
  }

  resize(nextWidth: number, nextHeight: number) {
    this.width = nextWidth;
    this.height = nextHeight;
    this.halfW = nextWidth * 0.5;
    this.halfH = nextHeight * 0.5;
    const { nodeCount, nodeX, nodeY } = this;
    for (let i = 0; i < nodeCount; i++) {
      if (nodeX[i] > nextWidth) nodeX[i] = Math.random() * nextWidth;
      if (nodeY[i] > nextHeight) nodeY[i] = Math.random() * nextHeight;
    }
    this.verletDirty = true;
  }

  step(now: number, dt: number, reducedMotion: boolean) {
    const w = this.width;
    const h = this.height;
    if (w <= 0 || h <= 0) {
      this.frame.lineCount = 0;
      return;
    }

    const hw = this.halfW;
    const hh = this.halfH;
    const nodeCount = this.nodeCount;
    const nodeX = this.nodeX;
    const nodeY = this.nodeY;
    const nodeVX = this.nodeVX;
    const nodeVY = this.nodeVY;
    const accelDt = ACCEL * dt;
    const halfAccelDt = accelDt * 0.5;

    // 1. Advance node kinematics and track maximum displacement for Verlet validity.
    let maxStepSq = 0;
    for (let i = 0; i < nodeCount; i++) {
      let vx = (nodeVX[i] + Math.random() * accelDt - halfAccelDt) * FRICTION;
      let vy = (nodeVY[i] + Math.random() * accelDt - halfAccelDt) * FRICTION;

      const speedSq = vx * vx + vy * vy;
      if (speedSq > SPEED_CAP_SQ) {
        const inv = SPEED_CAP / Math.sqrt(speedSq);
        vx *= inv;
        vy *= inv;
      }
      nodeVX[i] = vx;
      nodeVY[i] = vy;

      const stepX = vx * dt;
      const stepY = vy * dt;
      const stepSq = stepX * stepX + stepY * stepY;
      if (stepSq > maxStepSq) maxStepSq = stepSq;

      let x = nodeX[i] + stepX;
      if (x < 0) {
        x += w;
        if (x < 0) x = ((x % w) + w) % w;
      } else if (x >= w) {
        x -= w;
        if (x >= w) x %= w;
      }
      nodeX[i] = x;

      let y = nodeY[i] + stepY;
      if (y < 0) {
        y += h;
        if (y < 0) y = ((y % h) + h) % h;
      } else if (y >= h) {
        y -= h;
        if (y >= h) y %= h;
      }
      nodeY[i] = y;
    }

    this.accumDisp += Math.sqrt(maxStepSq);
    if (this.accumDisp >= VERLET_HALF_SKIN) this.verletDirty = true;

    // 2. Fused single pass over persistent edges: validate hysteresis & degree,
    //    fade opacity, compact expired edges in-place, and emit visible segments.
    //    (An existing edge rejected here can never be activated in Pass 3 on the
    //    same frame, because LINK_DIST < BREAK_DIST and degrees only increase.)
    const degree = this.degree;
    const edgeExists = this.edgeExists;
    degree.fill(0);

    const fadeIn = FADE_IN_SPEED * dt;
    const fadeOut = FADE_OUT_SPEED * dt;
    const ec = this.edgeCount;
    if (ec * 2 > this.lineCap) this.ensureLineCap(ec * 2);

    const eI = this.edgeI;
    const eJ = this.edgeJ;
    const eOp = this.edgeOpacity;
    const eCol = this.edgeColorIdx;
    const eLast = this.edgeLastActive;
    const lX1 = this.lineX1;
    const lY1 = this.lineY1;
    const lX2 = this.lineX2;
    const lY2 = this.lineY2;
    const lA = this.lineAlpha;
    const lC = this.lineColorIdx;

    let write = 0;
    let lc = 0;

    for (let read = 0; read < ec; read++) {
      const i = eI[read];
      const j = eJ[read];
      const ax = nodeX[i];
      const ay = nodeY[i];
      const bx = nodeX[j];
      const by = nodeY[j];

      let dx = ax - bx;
      let needsH = false;
      if (dx > hw) { dx -= w; needsH = true; }
      else if (dx < -hw) { dx += w; needsH = true; }

      let dy = ay - by;
      let needsV = false;
      if (dy > hh) { dy -= h; needsV = true; }
      else if (dy < -hh) { dy += h; needsV = true; }

      const dSq = dx * dx + dy * dy;
      let opacity = eOp[read];
      let lastActive = eLast[read];

      if (dSq <= BREAK_DIST_SQ && degree[i] < DEGREE_CAP && degree[j] < DEGREE_CAP) {
        degree[i]++;
        degree[j]++;
        lastActive = now;
        if (reducedMotion) {
          opacity = 1;
        } else if (opacity < 1) {
          opacity += fadeIn;
          if (opacity > 1) opacity = 1;
        }
      } else {
        if (reducedMotion) {
          opacity = 0;
        } else if (opacity > 0) {
          opacity -= fadeOut;
          if (opacity < 0) opacity = 0;
        }
        if (opacity <= 0 && now - lastActive > 1000) {
          edgeExists[i * nodeCount + j] = 0;
          this.verletDirty = true;
          continue;
        }
      }

      const colorIdx = eCol[read];
      if (write !== read) {
        eI[write] = i;
        eJ[write] = j;
        eCol[write] = colorIdx;
      }
      eOp[write] = opacity;
      eLast[write] = lastActive;
      write++;

      if (opacity > 0.01 && dSq < LINK_DIST_SQ) {
        const finalAlpha = (1 - Math.sqrt(dSq) * INV_LINK_DIST) * opacity;
        if (finalAlpha > 0.01) {
          if (!needsH && !needsV) {
            lX1[lc] = ax;
            lY1[lc] = ay;
            lX2[lc] = bx;
            lY2[lc] = by;
            lC[lc] = colorIdx;
            lA[lc] = finalAlpha;
            lc++;
          } else {
            this.frame.lineCount = lc;
            this.emitWrappedLine(ax, ay, bx, by, needsH, needsV, colorIdx, finalAlpha);
            lc = this.frame.lineCount;
          }
        }
      }
    }
    this.edgeCount = write;
    this.frame.lineCount = lc;

    // Any node that dropped below DEGREE_CAP since the last rebuild invalidates
    // the open-node Verlet list.
    const inVerletOpen = this.inVerletOpen;
    if (!this.verletDirty) {
      for (let i = 0; i < nodeCount; i++) {
        if (degree[i] < DEGREE_CAP && !inVerletOpen[i]) {
          this.verletDirty = true;
          break;
        }
      }
    }

    // 3. Find new candidate edges among open nodes via the Verlet neighbor list.
    let candCount = 0;
    if (this.verletDirty) {
      this.verletDirty = false;
      this.accumDisp = 0;
      this.verletCount = 0;
      inVerletOpen.fill(0);

      const openNodes = this.openNodes;
      let openCount = 0;
      for (let i = 0; i < nodeCount; i++) {
        if (degree[i] < DEGREE_CAP) {
          inVerletOpen[i] = 1;
          openNodes[openCount++] = i;
        }
      }

      for (let oi = 0; oi < openCount - 1; oi++) {
        const i = openNodes[oi];
        const ax = nodeX[i];
        const ay = nodeY[i];
        const rowOff = i * nodeCount;
        for (let oj = oi + 1; oj < openCount; oj++) {
          const j = openNodes[oj];
          let dx = ax - nodeX[j];
          if (dx > hw) dx -= w;
          else if (dx < -hw) dx += w;
          if (dx > VERLET_CUTOFF || dx < -VERLET_CUTOFF) continue;

          let dy = ay - nodeY[j];
          if (dy > hh) dy -= h;
          else if (dy < -hh) dy += h;
          const dSq = dx * dx + dy * dy;
          if (dSq <= VERLET_CUTOFF_SQ && !edgeExists[rowOff + j]) {
            if (this.verletCount >= this.verletCap) this.ensureVerletCap(this.verletCount + 1);
            this.verletI[this.verletCount] = i;
            this.verletJ[this.verletCount] = j;
            this.verletCount++;
            if (dSq <= LINK_DIST_SQ) {
              if (candCount >= this.candCap) this.ensureCandCap(candCount + 1);
              this.candI[candCount] = i;
              this.candJ[candCount] = j;
              this.candDSq[candCount] = dSq;
              candCount++;
            }
          }
        }
      }
    } else {
      const vI = this.verletI;
      const vJ = this.verletJ;
      const vc = this.verletCount;
      for (let p = 0; p < vc; p++) {
        const i = vI[p];
        const j = vJ[p];
        if (degree[i] >= DEGREE_CAP || degree[j] >= DEGREE_CAP) continue;
        if (edgeExists[i * nodeCount + j]) continue;

        let dx = nodeX[i] - nodeX[j];
        if (dx > hw) dx -= w;
        else if (dx < -hw) dx += w;
        if (dx > LINK_DIST || dx < -LINK_DIST) continue;

        let dy = nodeY[i] - nodeY[j];
        if (dy > hh) dy -= h;
        else if (dy < -hh) dy += h;
        const dSq = dx * dx + dy * dy;
        if (dSq <= LINK_DIST_SQ) {
          if (candCount >= this.candCap) this.ensureCandCap(candCount + 1);
          this.candI[candCount] = i;
          this.candJ[candCount] = j;
          this.candDSq[candCount] = dSq;
          candCount++;
        }
      }
    }

    if (candCount === 0) return;

    const cI = this.candI;
    const cJ = this.candJ;
    const cD = this.candDSq;

    // Insertion sort candidates by squared distance (monotonic with distance).
    for (let k = 1; k < candCount; k++) {
      const kd = cD[k];
      const ki = cI[k];
      const kj = cJ[k];
      let m = k - 1;
      while (m >= 0 && cD[m] > kd) {
        cD[m + 1] = cD[m];
        cI[m + 1] = cI[m];
        cJ[m + 1] = cJ[m];
        m--;
      }
      cD[m + 1] = kd;
      cI[m + 1] = ki;
      cJ[m + 1] = kj;
    }

    // Activate shortest valid edges and emit their initial frame segments.
    for (let k = 0; k < candCount; k++) {
      const i = cI[k];
      const j = cJ[k];
      if (degree[i] < DEGREE_CAP && degree[j] < DEGREE_CAP) {
        degree[i]++;
        degree[j]++;
        edgeExists[i * nodeCount + j] = 1;
        if (this.edgeCount >= this.edgeCap) this.ensureEdgeCap(this.edgeCount + 1);
        const idx = this.edgeCount++;
        const opacity = reducedMotion ? 1 : (fadeIn > 1 ? 1 : fadeIn);
        const colorIdx = (i * 73 + j * 37) % PALETTE_SIZE;
        this.edgeI[idx] = i;
        this.edgeJ[idx] = j;
        this.edgeOpacity[idx] = opacity;
        this.edgeColorIdx[idx] = colorIdx;
        this.edgeLastActive[idx] = now;

        const dSq = cD[k];
        if (opacity > 0.01 && dSq < LINK_DIST_SQ) {
          const finalAlpha = (1 - Math.sqrt(dSq) * INV_LINK_DIST) * opacity;
          if (finalAlpha > 0.01) {
            const ax = nodeX[i];
            const ay = nodeY[i];
            const bx = nodeX[j];
            const by = nodeY[j];
            const needsH = ax - bx > hw || ax - bx < -hw;
            const needsV = ay - by > hh || ay - by < -hh;
            this.emitWrappedLine(ax, ay, bx, by, needsH, needsV, colorIdx, finalAlpha);
          }
        }
      }
    }
  }
}

export function createLatticeSimulation(
  nodeCount: number,
  initialWidth: number,
  initialHeight: number,
): LatticeSimulation {
  return new TypedLatticeSimulation(nodeCount, initialWidth, initialHeight);
}
