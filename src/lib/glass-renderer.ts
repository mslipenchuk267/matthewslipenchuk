// Canvas 2D fallback renderer used only when WebGL2 is unavailable.
// Keeps lattice lines crisp at native resolution (no blurry halo strokes or
// hard inner dispersion cutoffs) while applying smooth convex squircle bevel
// refraction at pane edges.

import { PALETTE_SIZE, type LatticeFrame } from './lattice-sim';

interface PaneBox {
  x: number;
  y: number;
  width: number;
  height: number;
  halfW: number;
  halfH: number;
  radius: number;
  innerW: number;
  innerH: number;
  bevel: number;
  invBevel: number;
  inset: number;
  hasFlatInterior: boolean;
  nested: boolean;
}

const LUT_STEPS = 64;

function buildSnellLut(ior: number, baseDepth = 1.0, thickness = 0.9): Float64Array {
  const lut = new Float64Array(LUT_STEPS + 1);
  for (let i = 0; i <= LUT_STEPS; i++) {
    const u = i / LUT_STEPS;
    const oneMinusU = 1 - u;
    const p3 = oneMinusU * oneMinusU * oneMinusU;
    const p4 = p3 * oneMinusU;
    const inside = 1 - p4;

    let sin1: number;
    let cos1: number;
    let h: number;
    if (inside <= 1e-9) {
      h = 0;
      sin1 = 1;
      cos1 = 0;
    } else {
      h = Math.pow(inside, 0.25);
      const slope = (thickness * p3) / Math.pow(inside, 0.75);
      const inv = 1 / Math.hypot(1, slope);
      sin1 = slope * inv;
      cos1 = inv;
    }

    const sin2 = sin1 / ior;
    const cos2 = Math.sqrt(Math.max(0, 1 - sin2 * sin2));
    const sinDelta = sin1 * cos2 - cos1 * sin2;
    const cosDelta = cos1 * cos2 + sin1 * sin2;
    const tanDelta = sinDelta / Math.max(1e-6, cosDelta);
    lut[i] = (baseDepth + thickness * h) * tanDelta;
  }
  lut[LUT_STEPS] = 0;
  return lut;
}

const SNELL_G = buildSnellLut(1.52);

let clipT0 = 0;
let clipT1 = 0;
let refractX = 0;
let refractY = 0;

function sampleLut(lut: Float64Array, u: number): number {
  if (u <= 0) return lut[0];
  if (u >= 1) return 0;
  const scaled = u * LUT_STEPS;
  const idx = scaled | 0;
  const frac = scaled - idx;
  return lut[idx] + (lut[idx + 1] - lut[idx]) * frac;
}

function clipSegmentToBox(
  x1: number, y1: number, dx: number, dy: number,
  tStart: number, tEnd: number,
  minX: number, maxX: number, minY: number, maxY: number,
): boolean {
  let t0 = tStart;
  let t1 = tEnd;

  if (dx === 0) {
    if (x1 < minX || x1 > maxX) return false;
  } else {
    const invDx = 1 / dx;
    let a = (minX - x1) * invDx;
    let b = (maxX - x1) * invDx;
    if (a > b) { const tmp = a; a = b; b = tmp; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }

  if (dy === 0) {
    if (y1 < minY || y1 > maxY) return false;
  } else {
    const invDy = 1 / dy;
    let a = (minY - y1) * invDy;
    let b = (maxY - y1) * invDy;
    if (a > b) { const tmp = a; a = b; b = tmp; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }

  clipT0 = t0;
  clipT1 = t1;
  return true;
}

function refractPoint(
  x: number, y: number,
  paneCx: number, paneCy: number,
  innerW: number, innerH: number, radius: number,
  bevel: number, invBevel: number,
) {
  const rx = x - paneCx;
  const ry = y - paneCy;
  const qx = (rx < 0 ? -rx : rx) - innerW;
  const qy = (ry < 0 ? -ry : ry) - innerH;

  let dist: number;
  let nx: number;
  let ny: number;

  if (qx > 0 && qy > 0) {
    const corner = Math.sqrt(qx * qx + qy * qy);
    dist = corner - radius;
    const invC = 1 / corner;
    nx = (rx < 0 ? -qx : qx) * invC;
    ny = (ry < 0 ? -qy : qy) * invC;
  } else if (qx > qy) {
    dist = qx - radius;
    nx = rx < 0 ? -1 : rx > 0 ? 1 : 0;
    ny = 0;
  } else {
    dist = qy - radius;
    nx = 0;
    ny = ry < 0 ? -1 : ry > 0 ? 1 : 0;
  }

  if (dist >= -bevel && dist <= bevel) {
    const u = dist >= 0 ? 0 : -dist * invBevel;
    const bend = bevel * sampleLut(SNELL_G, u);
    refractX = x + nx * bend;
    refractY = y + ny * bend;
  } else {
    refractX = x;
    refractY = y;
  }
}

function traceRefractedInterval(
  ctx: CanvasRenderingContext2D,
  x1: number, y1: number, dx: number, dy: number, segLen: number,
  tStart: number, tEnd: number, moveToFirst: boolean,
  paneCx: number, paneCy: number, box: PaneBox,
) {
  const span = tEnd - tStart;
  const steps = Math.max(1, Math.ceil((segLen * span) / 3));
  const invSteps = span / steps;
  const startIdx = moveToFirst ? 0 : 1;

  for (let s = startIdx; s <= steps; s++) {
    const t = s === steps ? tEnd : tStart + s * invSteps;
    refractPoint(
      x1 + dx * t, y1 + dy * t,
      paneCx, paneCy,
      box.innerW, box.innerH, box.radius,
      box.bevel, box.invBevel,
    );
    if (s === 0) ctx.moveTo(refractX, refractY);
    else ctx.lineTo(refractX, refractY);
  }
}

export function createGlassRenderer(ctx: CanvasRenderingContext2D, invalidate: () => void) {
  let layoutDirty = true;
  let disposed = false;
  let panes: PaneBox[] = [];
  let surface = '';
  const elements = [...document.querySelectorAll<HTMLElement>('.glass')];

  const colorHead = new Int32Array(PALETTE_SIZE);
  let colorNext = new Int32Array(512);
  let hitIdx = new Int32Array(256);
  let hitT0 = new Float64Array(256);
  let hitT1 = new Float64Array(256);
  let hitNodes = new Int32Array(128);

  function markLayoutDirty() {
    layoutDirty = true;
    invalidate();
  }
  const observer = new ResizeObserver(markLayoutDirty);
  elements.forEach(element => observer.observe(element));
  observer.observe(document.body);
  const theme = matchMedia('(prefers-color-scheme: dark)');
  theme.addEventListener('change', markLayoutDirty);
  window.addEventListener('resize', markLayoutDirty);
  window.addEventListener('scroll', invalidate, { passive: true });
  document.fonts.ready.then(() => { if (!disposed) markLayoutDirty(); });

  return {
    render(
      width: number,
      height: number,
      frame: LatticeFrame,
      palette: readonly string[],
      nodeColor: string,
    ) {
      const scrollX = window.scrollX;
      const scrollY = window.scrollY;

      if (layoutDirty) {
        const nextPanes: PaneBox[] = [];
        for (let i = 0; i < elements.length; i++) {
          const element = elements[i];
          const rect = element.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;

          const x = rect.left + scrollX;
          const y = rect.top + scrollY;
          const halfW = rect.width * 0.5;
          const halfH = rect.height * 0.5;
          const radius = Math.min(
            parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0,
            halfW,
            halfH,
          );
          const bevel = Math.min(14, rect.width * 0.22, rect.height * 0.22);
          const inset = Math.max(bevel, radius);

          let nested = false;
          for (let j = 0; j < nextPanes.length; j++) {
            const prev = nextPanes[j];
            if (
              prev.x < x + rect.width && prev.x + prev.width > x
              && prev.y < y + rect.height && prev.y + prev.height > y
            ) {
              nested = true;
              break;
            }
          }

          nextPanes.push({
            x, y, width: rect.width, height: rect.height,
            halfW, halfH, radius,
            innerW: halfW - radius, innerH: halfH - radius,
            bevel, invBevel: bevel > 0 ? 1 / bevel : 0,
            inset,
            hasFlatInterior: rect.width > inset * 2 && rect.height > inset * 2,
            nested,
          });
        }
        panes = nextPanes;
        surface = getComputedStyle(document.documentElement).backgroundColor;
        layoutDirty = false;
      }

      const {
        lineCount, lineX1, lineY1, lineX2, lineY2, lineAlpha, lineColorIdx,
        nodeCount, nodeX, nodeY,
      } = frame;

      if (lineCount > colorNext.length) colorNext = new Int32Array(lineCount * 2);
      if (lineCount > hitIdx.length) {
        const nextCap = lineCount * 2;
        hitIdx = new Int32Array(nextCap);
        hitT0 = new Float64Array(nextCap);
        hitT1 = new Float64Array(nextCap);
      }
      if (nodeCount > hitNodes.length) hitNodes = new Int32Array(nodeCount * 2);

      ctx.clearRect(0, 0, width, height);
      ctx.lineWidth = 1;
      colorHead.fill(-1);
      for (let i = lineCount - 1; i >= 0; i--) {
        const c = lineColorIdx[i];
        colorNext[i] = colorHead[c];
        colorHead[c] = i;
      }
      for (let c = 0; c < PALETTE_SIZE; c++) {
        let i = colorHead[c];
        if (i === -1) continue;
        ctx.strokeStyle = palette[c];
        while (i !== -1) {
          ctx.globalAlpha = lineAlpha[i];
          ctx.beginPath();
          ctx.moveTo(lineX1[i], lineY1[i]);
          ctx.lineTo(lineX2[i], lineY2[i]);
          ctx.stroke();
          i = colorNext[i];
        }
      }

      ctx.globalAlpha = 1;
      ctx.fillStyle = nodeColor;
      ctx.beginPath();
      for (let i = 0; i < nodeCount; i++) ctx.rect(nodeX[i] - 1, nodeY[i] - 1, 2, 2);
      ctx.fill();

      for (let p = 0; p < panes.length; p++) {
        const box = panes[p];
        const px = box.x - scrollX;
        const py = box.y - scrollY;
        const right = px + box.width;
        const bottom = py + box.height;
        if (px >= width || right <= 0 || py >= height || bottom <= 0) continue;

        const padMinX = px - 2;
        const padMaxX = right + 2;
        const padMinY = py - 2;
        const padMaxY = bottom + 2;
        let hasParentSpill = false;

        let hitCount = 0;
        for (let i = 0; i < lineCount; i++) {
          const x1 = lineX1[i], y1 = lineY1[i], x2 = lineX2[i], y2 = lineY2[i];
          const minLX = x1 < x2 ? x1 : x2, maxLX = x1 > x2 ? x1 : x2;
          const minLY = y1 < y2 ? y1 : y2, maxLY = y1 > y2 ? y1 : y2;
          if (maxLX < padMinX || minLX > padMaxX || maxLY < padMinY || minLY > padMaxY) {
            if (box.nested && !hasParentSpill && maxLX >= px - 20 && minLX <= right + 20 && maxLY >= py - 20 && minLY <= bottom + 20) {
              hasParentSpill = true;
            }
            continue;
          }
          if (clipSegmentToBox(x1, y1, x2 - x1, y2 - y1, 0, 1, padMinX, padMaxX, padMinY, padMaxY)) {
            hitIdx[hitCount] = i;
            hitT0[hitCount] = clipT0;
            hitT1[hitCount] = clipT1;
            hitCount++;
          } else if (box.nested) {
            hasParentSpill = true;
          }
        }

        let hitNodeCount = 0;
        for (let i = 0; i < nodeCount; i++) {
          const nx = nodeX[i], ny = nodeY[i];
          if (nx >= padMinX && nx <= padMaxX && ny >= padMinY && ny <= padMaxY) {
            hitNodes[hitNodeCount++] = i;
          } else if (box.nested && !hasParentSpill && nx >= px - 20 && nx <= right + 20 && ny >= py - 20 && ny <= bottom + 20) {
            hasParentSpill = true;
          }
        }

        if (hitCount === 0 && hitNodeCount === 0 && !hasParentSpill) continue;

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(px, py, box.width, box.height, box.radius);
        ctx.clip();

        ctx.globalAlpha = 1;
        ctx.fillStyle = surface;
        ctx.fillRect(px, py, box.width, box.height);

        const paneCx = px + box.halfW;
        const paneCy = py + box.halfH;
        const inLeft = px + box.inset;
        const inRight = right - box.inset;
        const inTop = py + box.inset;
        const inBottom = bottom - box.inset;

        let lastColor = -1;
        ctx.lineWidth = 1;
        for (let h = 0; h < hitCount; h++) {
          const i = hitIdx[h];
          const x1 = lineX1[i], y1 = lineY1[i];
          const dx = lineX2[i] - x1, dy = lineY2[i] - y1;
          const t0 = hitT0[h], t1 = hitT1[h];
          const segLen = Math.sqrt(dx * dx + dy * dy);

          ctx.beginPath();
          if (box.hasFlatInterior && clipSegmentToBox(x1, y1, dx, dy, t0, t1, inLeft, inRight, inTop, inBottom)) {
            const it0 = clipT0, it1 = clipT1;
            if (it0 <= t0 && it1 >= t1) {
              ctx.moveTo(x1 + dx * t0, y1 + dy * t0);
              ctx.lineTo(x1 + dx * t1, y1 + dy * t1);
            } else {
              if (t0 < it0) traceRefractedInterval(ctx, x1, y1, dx, dy, segLen, t0, it0, true, paneCx, paneCy, box);
              else ctx.moveTo(x1 + dx * it0, y1 + dy * it0);
              if (it1 > it0) ctx.lineTo(x1 + dx * it1, y1 + dy * it1);
              if (it1 < t1) traceRefractedInterval(ctx, x1, y1, dx, dy, segLen, it1, t1, false, paneCx, paneCy, box);
            }
          } else {
            traceRefractedInterval(ctx, x1, y1, dx, dy, segLen, t0, t1, true, paneCx, paneCy, box);
          }

          const c = lineColorIdx[i];
          if (c !== lastColor) {
            ctx.strokeStyle = palette[c];
            lastColor = c;
          }
          ctx.globalAlpha = 0.85 * lineAlpha[i];
          ctx.stroke();
        }

        if (hitNodeCount > 0) {
          ctx.globalAlpha = 0.85;
          ctx.fillStyle = nodeColor;
          ctx.beginPath();
          for (let h = 0; h < hitNodeCount; h++) {
            const i = hitNodes[h];
            const nx = nodeX[i], ny = nodeY[i];
            if (box.hasFlatInterior && nx >= inLeft && nx <= inRight && ny >= inTop && ny <= inBottom) {
              ctx.rect(nx - 1, ny - 1, 2, 2);
            } else {
              refractPoint(nx, ny, paneCx, paneCy, box.innerW, box.innerH, box.radius, box.bevel, box.invBevel);
              ctx.rect(refractX - 1, refractY - 1, 2, 2);
            }
          }
          ctx.fill();
        }

        ctx.restore();
      }
    },
    dispose() {
      disposed = true;
      observer.disconnect();
      theme.removeEventListener('change', markLayoutDirty);
      window.removeEventListener('resize', markLayoutDirty);
      window.removeEventListener('scroll', invalidate);
    },
  };
}
