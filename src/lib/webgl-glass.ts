// Single-pass, zero-FBO, zero-texture native-resolution WebGL2 Liquid Glass renderer.
// CSS owns every .glass element's translucent fill, hairline border, and drop
// shadow so cards and pills stay 100% compositor-locked during fast scrolling
// and macOS rubber-band overscroll. This WebGL2 canvas renders ONLY:
//   1. Full-DPR crisp lattice lines & nodes
//   2. Tiny slab-clipped bevel erase + analytic RGB-dispersed refraction quads
//      (~0.05% of the viewport) strictly where lines or nodes brush a pane rim.

import {
  DARK_PALETTE_RGB,
  LIGHT_PALETTE_RGB,
  PALETTE_SIZE,
  type LatticeFrame,
} from './lattice-sim';

interface PaneRect {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
}

export interface WebGLGlassRenderer {
  resize(pixelWidth: number, pixelHeight: number, cssWidth: number, cssHeight: number): void;
  render(frame: LatticeFrame, isDark: boolean): void;
  dispose(): void;
}

const MAX_LINES = 256;
const MAX_NODES = 128;
// Conservative outer reach for bevel-line/node scatter culling:
// maxWarp (7.0) + maxDisp (0.77) + line/node radius + AA (~1.9) < 10.5 px.
const SCATTER_MARGIN = 10.5;
// Split large panes into 4 bevel strips for tight scatter culling when their
// flat interior exceeds this CSS px^2 area.
const FLAT_SPLIT_MIN_AREA = 2500;

// Shared std140 UBO layout (9,312 bytes, well inside WebGL2's 16 KB minimum):
//   uPalette[6]  : floats    0..23   (96 B)
//   uNodes[64]   : floats   24..279  (1024 B) -> 2 nodes per vec4: (x0,y0,x1,y1)
//   uLines[512]  : floats  280..2327 (8192 B) -> [2*i]=(x1,y1,abX,abY), [2*i+1]=(invLenSq,alpha,colorIdx,len)
const UBO_PALETTE_OFFSET = 0;
const UBO_NODES_OFFSET = 24;
const UBO_LINES_OFFSET = 280;
const UBO_TOTAL_FLOATS = 280 + MAX_LINES * 8;

const SCENE_BLOCK_DECL = `
layout(std140) uniform SceneBlock {
  vec4 uPalette[${PALETTE_SIZE}];
  vec4 uNodes[${MAX_NODES / 2}];
  vec4 uLines[${MAX_LINES * 2}];
};`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aQuad;
${SCENE_BLOCK_DECL}

uniform vec2 uViewport;
uniform float uDpr;

out vec2 vLocal;
out float vHalfLen;
out vec4 vColor;

void main() {
  int base = gl_InstanceID * 2;
  vec4 p = uLines[base];
  vec4 a = uLines[base + 1];
  float len = a.w;
  vec2 dir = p.zw / len;
  vec2 perp = vec2(-dir.y, dir.x);
  vec2 mid = p.xy + p.zw * 0.5;

  float halfLen = 0.5 * len;
  float pad = 0.52 + 0.90 / uDpr;
  float extX = halfLen + pad;
  float extY = pad;

  vec2 pos = mid + dir * (aQuad.x * extX) + perp * (aQuad.y * extY);
  vLocal = vec2(aQuad.x * extX, aQuad.y * extY);
  vHalfLen = halfLen;
  vColor = vec4(uPalette[int(a.z)].rgb, a.y);

  vec2 ndc = vec2((pos.x / uViewport.x) * 2.0 - 1.0, 1.0 - (pos.y / uViewport.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}`;

const LINE_FS = `#version 300 es
precision highp float;
in vec2 vLocal;
in float vHalfLen;
in vec4 vColor;

uniform float uDpr;
out vec4 fragColor;

void main() {
  float dx = abs(vLocal.x) - vHalfLen;
  float dist = dx > 0.0 ? length(vec2(dx, vLocal.y)) : abs(vLocal.y);
  float aa = 0.85 / uDpr;
  float cov = 1.0 - smoothstep(0.52 - aa, 0.52 + aa, dist);
  if (cov <= 0.002) discard;
  fragColor = vec4(vColor.rgb, vColor.a * cov);
}`;

const NODE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aQuad;
${SCENE_BLOCK_DECL}

uniform vec2 uViewport;

void main() {
  vec4 pair = uNodes[gl_InstanceID >> 1];
  vec2 center = ((gl_InstanceID & 1) == 0) ? pair.xy : pair.zw;
  vec2 pos = center + aQuad * 1.05;
  vec2 ndc = vec2((pos.x / uViewport.x) * 2.0 - 1.0, 1.0 - (pos.y / uViewport.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}`;

const NODE_FS = `#version 300 es
precision highp float;
uniform vec3 uNodeColor;
out vec4 fragColor;

void main() {
  fragColor = vec4(uNodeColor, 1.0);
}`;

// Shared scatter vertex shader for bevel erase, refracted lines, and refracted nodes.
const SCATTER_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aUnit;  // 0..1
layout(location = 1) in vec4 aBox;   // x, y, w, h (tight overlap quad)
layout(location = 2) in vec4 aPane;  // cx, cy, halfW, halfH
layout(location = 3) in vec2 aMeta;  // radius, itemIdx

uniform vec2 uViewport;

out vec2 vCssPos;
out vec2 vLocalPos;
out vec2 vHalfSize;
out float vRadius;
flat out int vItemIdx;

void main() {
  vec2 pos = aBox.xy + aUnit * aBox.zw;
  vCssPos = pos;
  vLocalPos = pos - aPane.xy;
  vHalfSize = aPane.zw;
  vRadius = aMeta.x;
  vItemIdx = int(aMeta.y + 0.5);

  vec2 ndc = vec2((pos.x / uViewport.x) * 2.0 - 1.0, 1.0 - (pos.y / uViewport.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}`;

// Idempotent bevel erase pass: resets ONLY the tiny overlap patches strictly
// inside a pane's bevel (-bevel < d <= 0) back to uSurfaceRgb before scattered
// refracted lines & nodes are drawn on top.
const ERASE_FS = `#version 300 es
precision highp float;
in vec2 vLocalPos;
in vec2 vHalfSize;
in float vRadius;

uniform vec3 uSurfaceRgb;
out vec4 fragColor;

void main() {
  vec2 q = abs(vLocalPos) - vHalfSize + vRadius;
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - vRadius;
  if (d > 0.0) discard;
  float bevel = min(14.0, min(vHalfSize.x, vHalfSize.y) * 0.44);
  if (-d >= bevel) discard;
  fragColor = vec4(uSurfaceRgb, 1.0);
}`;

// Refracted line scatter fragment shader: runs ONLY on tiny slab-clipped quads
// where a line passes near a pane's bevel (~0.05% of viewport), zero loops.
const SCATTER_LINE_FS = `#version 300 es
precision highp float;
${SCENE_BLOCK_DECL}

in vec2 vCssPos;
in vec2 vLocalPos;
in vec2 vHalfSize;
in float vRadius;
flat in int vItemIdx;

uniform vec2 uViewport;
uniform float uDpr;
uniform float uIsDark;
uniform vec3 uSurfaceRgb;

out vec4 fragColor;

void main() {
  vec2 q = abs(vLocalPos) - vHalfSize + vRadius;
  vec2 qc = max(q, 0.0);
  float corner = length(qc);
  float d = corner + min(max(q.x, q.y), 0.0) - vRadius;
  if (d > 0.0) discard;

  float bevel = min(14.0, min(vHalfSize.x, vHalfSize.y) * 0.44);
  if (-d >= bevel) discard;

  vec2 sgn = vec2(vLocalPos.x < 0.0 ? -1.0 : 1.0, vLocalPos.y < 0.0 ? -1.0 : 1.0);
  vec2 grad;
  if (corner > 1e-4) {
    grad = (qc / corner) * sgn;
  } else if (q.x > q.y) {
    grad = vec2(sgn.x, 0.0);
  } else {
    grad = vec2(0.0, sgn.y);
  }

  float rim = 1.0 - clamp(-d / max(bevel, 1.0), 0.0, 1.0);
  float curve = rim * rim * rim;
  float warpPx = curve * bevel * 0.50;
  float dispPx = warpPx * 0.11;

  vec2 pG = clamp(vCssPos + grad * warpPx, vec2(0.0), uViewport);

  int base = vItemIdx * 2;
  vec4 lp = uLines[base];
  vec4 la = uLines[base + 1];

  float aa = 0.85 / uDpr;
  float r0 = 0.52 - aa;
  float r1 = 0.52 + aa;
  float r1Sq = r1 * r1;
  float reject = r1 + dispPx;

  vec2 apG = pG - lp.xy;
  float tG = clamp(dot(apG, lp.zw) * la.x, 0.0, 1.0);
  vec2 dfG = apG - lp.zw * tG;
  float d2G = dot(dfG, dfG);
  if (d2G >= reject * reject) discard;

  float covG = d2G < r1Sq ? (1.0 - smoothstep(r0, r1, sqrt(d2G))) : 0.0;
  float covR = covG;
  float covB = covG;

  if (dispPx > 0.02) {
    vec2 dispVec = grad * dispPx;
    vec2 pR = clamp(pG - dispVec, vec2(0.0), uViewport);
    vec2 apR = pR - lp.xy;
    float tR = clamp(dot(apR, lp.zw) * la.x, 0.0, 1.0);
    vec2 dfR = apR - lp.zw * tR;
    float d2R = dot(dfR, dfR);
    covR = d2R < r1Sq ? (1.0 - smoothstep(r0, r1, sqrt(d2R))) : 0.0;

    vec2 pB = clamp(pG + dispVec, vec2(0.0), uViewport);
    vec2 apB = pB - lp.xy;
    float tB = clamp(dot(apB, lp.zw) * la.x, 0.0, 1.0);
    vec2 dfB = apB - lp.zw * tB;
    float d2B = dot(dfB, dfB);
    covB = d2B < r1Sq ? (1.0 - smoothstep(r0, r1, sqrt(d2B))) : 0.0;
  }

  vec3 lc = uPalette[int(la.z)].rgb;
  vec3 diff = uIsDark > 0.5 ? (lc - uSurfaceRgb) : (uSurfaceRgb - lc);
  float lumaDiff = dot(diff, vec3(0.299, 0.587, 0.114));
  vec3 vDiff = mix(vec3(lumaDiff), diff, 1.0 + 0.16 * curve);

  vec3 delta = max(vDiff, vec3(0.0)) * vec3(covR, covG, covB) * la.y;
  fragColor = vec4(delta, 0.0);
}`;

// Refracted node scatter fragment shader: runs ONLY on tiny clipped quads where
// a node sits near a pane's bevel (~0.02% of viewport), zero loops.
const SCATTER_NODE_FS = `#version 300 es
precision highp float;
${SCENE_BLOCK_DECL}

in vec2 vCssPos;
in vec2 vLocalPos;
in vec2 vHalfSize;
in float vRadius;
flat in int vItemIdx;

uniform vec2 uViewport;
uniform float uIsDark;
uniform vec3 uSurfaceRgb;
uniform vec3 uNodeColor;

out vec4 fragColor;

void main() {
  vec2 q = abs(vLocalPos) - vHalfSize + vRadius;
  vec2 qc = max(q, 0.0);
  float corner = length(qc);
  float d = corner + min(max(q.x, q.y), 0.0) - vRadius;
  if (d > 0.0) discard;

  float bevel = min(14.0, min(vHalfSize.x, vHalfSize.y) * 0.44);
  if (-d >= bevel) discard;

  vec2 sgn = vec2(vLocalPos.x < 0.0 ? -1.0 : 1.0, vLocalPos.y < 0.0 ? -1.0 : 1.0);
  vec2 grad;
  if (corner > 1e-4) {
    grad = (qc / corner) * sgn;
  } else if (q.x > q.y) {
    grad = vec2(sgn.x, 0.0);
  } else {
    grad = vec2(0.0, sgn.y);
  }

  float rim = 1.0 - clamp(-d / max(bevel, 1.0), 0.0, 1.0);
  float curve = rim * rim * rim;
  float warpPx = curve * bevel * 0.50;
  float dispPx = warpPx * 0.11;

  vec2 pG = clamp(vCssPos + grad * warpPx, vec2(0.0), uViewport);
  vec4 pair = uNodes[vItemIdx >> 1];
  vec2 np = ((vItemIdx & 1) == 0) ? pair.xy : pair.zw;

  vec2 dg = abs(pG - np);
  float nodeReject = 1.05 + dispPx;
  if (dg.x > nodeReject || dg.y > nodeReject) discard;

  vec2 dispVec = grad * dispPx;
  vec2 dr = abs(clamp(pG - dispVec, vec2(0.0), uViewport) - np);
  vec2 db = abs(clamp(pG + dispVec, vec2(0.0), uViewport) - np);

  vec3 mask = vec3(
    (dr.x <= 1.05 && dr.y <= 1.05) ? 1.0 : 0.0,
    (dg.x <= 1.05 && dg.y <= 1.05) ? 1.0 : 0.0,
    (db.x <= 1.05 && db.y <= 1.05) ? 1.0 : 0.0
  );
  if (dot(mask, vec3(1.0)) <= 0.0) discard;

  vec3 diff = uIsDark > 0.5 ? (uNodeColor - uSurfaceRgb) : (uSurfaceRgb - uNodeColor);
  fragColor = vec4(max(diff, vec3(0.0)) * mask, 0.0);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

function parseRgbString(css: string, fallback: [number, number, number]): [number, number, number] {
  const m = css.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (!m) return fallback;
  return [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255];
}

function createScatterVao(
  gl: WebGL2RenderingContext,
  unitQuadBuf: WebGLBuffer,
  instBuf: WebGLBuffer,
): WebGLVertexArrayObject {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, unitQuadBuf);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 40, 0);
  gl.vertexAttribDivisor(1, 1);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 40, 16);
  gl.vertexAttribDivisor(2, 1);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 40, 32);
  gl.vertexAttribDivisor(3, 1);
  return vao;
}

export function createWebGLGlassRenderer(
  canvas: HTMLCanvasElement,
  invalidate: () => void,
): WebGLGlassRenderer | null {
  const rawGl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: 'low-power',
  });
  if (!rawGl) return null;
  const gl: WebGL2RenderingContext = rawGl;

  const lineProg = linkProgram(gl, LINE_VS, LINE_FS);
  const nodeProg = linkProgram(gl, NODE_VS, NODE_FS);
  const eraseProg = linkProgram(gl, SCATTER_VS, ERASE_FS);
  const scatterLineProg = linkProgram(gl, SCATTER_VS, SCATTER_LINE_FS);
  const scatterNodeProg = linkProgram(gl, SCATTER_VS, SCATTER_NODE_FS);
  if (!lineProg || !nodeProg || !eraseProg || !scatterLineProg || !scatterNodeProg) {
    if (lineProg) gl.deleteProgram(lineProg);
    if (nodeProg) gl.deleteProgram(nodeProg);
    if (eraseProg) gl.deleteProgram(eraseProg);
    if (scatterLineProg) gl.deleteProgram(scatterLineProg);
    if (scatterNodeProg) gl.deleteProgram(scatterNodeProg);
    return null;
  }

  const bindSceneBlock = (prog: WebGLProgram) => {
    const idx = gl.getUniformBlockIndex(prog, 'SceneBlock');
    if (idx !== gl.INVALID_INDEX) gl.uniformBlockBinding(prog, idx, 0);
  };
  bindSceneBlock(lineProg);
  bindSceneBlock(nodeProg);
  bindSceneBlock(scatterLineProg);
  bindSceneBlock(scatterNodeProg);

  const sceneUbo = gl.createBuffer()!;
  const uboData = new Float32Array(UBO_TOTAL_FLOATS);
  gl.bindBuffer(gl.UNIFORM_BUFFER, sceneUbo);
  gl.bufferData(gl.UNIFORM_BUFFER, uboData.byteLength, gl.STREAM_DRAW);
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, sceneUbo);

  const centeredQuadBuf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, centeredQuadBuf);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );

  const unitQuadBuf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, unitQuadBuf);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]),
    gl.STATIC_DRAW,
  );

  const centeredVao = gl.createVertexArray()!;
  gl.bindVertexArray(centeredVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, centeredQuadBuf);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  // Dedicated scatter buffers for lines and nodes (no mid-frame overwrite stalls).
  let scLineCap = 256;
  let scLineData = new Float32Array(scLineCap * 10);
  const scLineBuf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, scLineBuf);
  gl.bufferData(gl.ARRAY_BUFFER, scLineData.byteLength, gl.STREAM_DRAW);
  const scLineVao = createScatterVao(gl, unitQuadBuf, scLineBuf);

  let scNodeCap = 128;
  let scNodeData = new Float32Array(scNodeCap * 10);
  const scNodeBuf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, scNodeBuf);
  gl.bufferData(gl.ARRAY_BUFFER, scNodeData.byteLength, gl.STREAM_DRAW);
  const scNodeVao = createScatterVao(gl, unitQuadBuf, scNodeBuf);
  gl.bindVertexArray(null);

  // CPU scratch buffer of visible bevel strips (x, y, w, h, paneCx, paneCy, halfW, halfH, radius).
  let stripCap = 128;
  let stripData = new Float32Array(stripCap * 9);

  // Precomputed line endpoints & AABBs for exact Liang-Barsky slab clipping.
  const lX1 = new Float32Array(MAX_LINES);
  const lY1 = new Float32Array(MAX_LINES);
  const lDx = new Float32Array(MAX_LINES);
  const lDy = new Float32Array(MAX_LINES);
  const lInvDx = new Float32Array(MAX_LINES);
  const lInvDy = new Float32Array(MAX_LINES);
  const lineMinX = new Float32Array(MAX_LINES);
  const lineMaxX = new Float32Array(MAX_LINES);
  const lineMinY = new Float32Array(MAX_LINES);
  const lineMaxY = new Float32Array(MAX_LINES);

  // Uniform locations (viewport/DPR updated only on resize; colors only on theme change).
  const uLineVP = gl.getUniformLocation(lineProg, 'uViewport');
  const uLineDpr = gl.getUniformLocation(lineProg, 'uDpr');
  const uNodeVP = gl.getUniformLocation(nodeProg, 'uViewport');
  const uNodeCol = gl.getUniformLocation(nodeProg, 'uNodeColor');
  const uEraseVP = gl.getUniformLocation(eraseProg, 'uViewport');
  const uEraseSurface = gl.getUniformLocation(eraseProg, 'uSurfaceRgb');
  const uScLineVP = gl.getUniformLocation(scatterLineProg, 'uViewport');
  const uScLineDpr = gl.getUniformLocation(scatterLineProg, 'uDpr');
  const uScLineDark = gl.getUniformLocation(scatterLineProg, 'uIsDark');
  const uScLineSurface = gl.getUniformLocation(scatterLineProg, 'uSurfaceRgb');
  const uScNodeVP = gl.getUniformLocation(scatterNodeProg, 'uViewport');
  const uScNodeDark = gl.getUniformLocation(scatterNodeProg, 'uIsDark');
  const uScNodeSurface = gl.getUniformLocation(scatterNodeProg, 'uSurfaceRgb');
  const uScNodeCol = gl.getUniformLocation(scatterNodeProg, 'uNodeColor');

  let pixelW = 1;
  let pixelH = 1;
  let cssW = 1;
  let cssH = 1;
  let dpr = 1;

  let layoutDirty = true;
  let disposed = false;
  let lastThemeDark = -1;
  let panes: PaneRect[] = [];
  let surfaceRgb: [number, number, number] = [0.933, 0.941, 0.918];
  const elements = [...document.querySelectorAll<HTMLElement>('.glass')];

  function markLayoutDirty() {
    layoutDirty = true;
    invalidate();
  }

  function syncViewportUniforms() {
    gl.useProgram(lineProg);
    gl.uniform2f(uLineVP, cssW, cssH);
    gl.uniform1f(uLineDpr, dpr);
    gl.useProgram(nodeProg);
    gl.uniform2f(uNodeVP, cssW, cssH);
    gl.useProgram(eraseProg);
    gl.uniform2f(uEraseVP, cssW, cssH);
    gl.useProgram(scatterLineProg);
    gl.uniform2f(uScLineVP, cssW, cssH);
    gl.uniform1f(uScLineDpr, dpr);
    gl.useProgram(scatterNodeProg);
    gl.uniform2f(uScNodeVP, cssW, cssH);
  }

  function syncThemeUniforms(isDark: boolean) {
    const darkFlag = isDark ? 1.0 : 0.0;
    const nodeR = isDark ? 0.910 : 0.361;
    const nodeG = isDark ? 0.922 : 0.388;
    const nodeB = isDark ? 0.898 : 0.361;
    const sr = surfaceRgb[0];
    const sg = surfaceRgb[1];
    const sb = surfaceRgb[2];

    gl.useProgram(nodeProg);
    gl.uniform3f(uNodeCol, nodeR, nodeG, nodeB);
    gl.useProgram(eraseProg);
    gl.uniform3f(uEraseSurface, sr, sg, sb);
    gl.useProgram(scatterLineProg);
    gl.uniform1f(uScLineDark, darkFlag);
    gl.uniform3f(uScLineSurface, sr, sg, sb);
    gl.useProgram(scatterNodeProg);
    gl.uniform1f(uScNodeDark, darkFlag);
    gl.uniform3f(uScNodeSurface, sr, sg, sb);
    gl.uniform3f(uScNodeCol, nodeR, nodeG, nodeB);
  }

  const observer = new ResizeObserver(markLayoutDirty);
  elements.forEach(el => observer.observe(el));
  observer.observe(document.body);
  const theme = matchMedia('(prefers-color-scheme: dark)');
  theme.addEventListener('change', markLayoutDirty);
  window.addEventListener('resize', markLayoutDirty);
  window.addEventListener('scroll', invalidate, { passive: true });
  document.fonts.ready.then(() => { if (!disposed) markLayoutDirty(); });

  const onContextLost = (e: Event) => e.preventDefault();
  canvas.addEventListener('webglcontextlost', onContextLost);

  return {
    resize(pw: number, ph: number, cw: number, ch: number) {
      pixelW = Math.max(1, pw);
      pixelH = Math.max(1, ph);
      cssW = Math.max(1, cw);
      cssH = Math.max(1, ch);
      dpr = pixelW / cssW;
      gl.viewport(0, 0, pixelW, pixelH);
      syncViewportUniforms();
      layoutDirty = true;
    },

    render(frame: LatticeFrame, isDark: boolean) {
      if (gl.isContextLost()) return;
      // Reading documentElement rect tracks Safari elastic overscroll too.
      const docRect = document.documentElement.getBoundingClientRect();
      const scrollX = -docRect.left;
      const scrollY = -docRect.top;

      const themeFlag = isDark ? 1 : 0;
      if (layoutDirty || themeFlag !== lastThemeDark) {
        if (layoutDirty) {
          const nextPanes: PaneRect[] = [];
          for (let i = 0; i < elements.length; i++) {
            const el = elements[i];
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const radius = Math.min(
              parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0,
              rect.width * 0.5,
              rect.height * 0.5,
            );
            nextPanes.push({
              x: rect.left + scrollX,
              y: rect.top + scrollY,
              width: rect.width,
              height: rect.height,
              radius,
            });
          }
          panes = nextPanes;
          layoutDirty = false;
        }
        surfaceRgb = parseRgbString(
          getComputedStyle(document.documentElement).backgroundColor,
          isDark ? [0.063, 0.071, 0.063] : [0.933, 0.941, 0.918],
        );
        const palette = isDark ? DARK_PALETTE_RGB : LIGHT_PALETTE_RGB;
        for (let c = 0; c < PALETTE_SIZE; c++) {
          const base = UBO_PALETTE_OFFSET + c * 4;
          uboData[base] = palette[c][0];
          uboData[base + 1] = palette[c][1];
          uboData[base + 2] = palette[c][2];
          uboData[base + 3] = 1.0;
        }
        gl.bindBuffer(gl.UNIFORM_BUFFER, sceneUbo);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, uboData.subarray(0, PALETTE_SIZE * 4));
        syncThemeUniforms(isDark);
        lastThemeDark = themeFlag;
      }

      const {
        lineCount, lineX1, lineY1, lineX2, lineY2, lineAlpha, lineColorIdx,
        nodeCount, nodeX, nodeY,
      } = frame;

      // ─── 1. Pack lines & nodes into SceneBlock UBO (~3 KB) ───
      let packedLines = 0;
      const maxL = lineCount < MAX_LINES ? lineCount : MAX_LINES;
      for (let i = 0; i < maxL; i++) {
        const x1 = lineX1[i];
        const y1 = lineY1[i];
        const x2 = lineX2[i];
        const y2 = lineY2[i];
        const abX = x2 - x1;
        const abY = y2 - y1;
        const lenSq = abX * abX + abY * abY;
        if (lenSq <= 1e-8) continue;

        const uBase = UBO_LINES_OFFSET + packedLines * 8;
        uboData[uBase] = x1;
        uboData[uBase + 1] = y1;
        uboData[uBase + 2] = abX;
        uboData[uBase + 3] = abY;
        uboData[uBase + 4] = 1.0 / lenSq;
        uboData[uBase + 5] = lineAlpha[i];
        uboData[uBase + 6] = lineColorIdx[i];
        uboData[uBase + 7] = Math.sqrt(lenSq);

        lX1[packedLines] = x1;
        lY1[packedLines] = y1;
        lDx[packedLines] = abX;
        lDy[packedLines] = abY;
        lInvDx[packedLines] = abX !== 0 ? 1 / abX : 0;
        lInvDy[packedLines] = abY !== 0 ? 1 / abY : 0;
        lineMinX[packedLines] = (x1 < x2 ? x1 : x2) - SCATTER_MARGIN;
        lineMaxX[packedLines] = (x1 > x2 ? x1 : x2) + SCATTER_MARGIN;
        lineMinY[packedLines] = (y1 < y2 ? y1 : y2) - SCATTER_MARGIN;
        lineMaxY[packedLines] = (y1 > y2 ? y1 : y2) + SCATTER_MARGIN;
        packedLines++;
      }

      const packedNodes = nodeCount < MAX_NODES ? nodeCount : MAX_NODES;
      for (let i = 0; i < packedNodes; i++) {
        const uBase = UBO_NODES_OFFSET + (i >> 1) * 4 + (i & 1) * 2;
        uboData[uBase] = nodeX[i];
        uboData[uBase + 1] = nodeY[i];
      }

      gl.bindBuffer(gl.UNIFORM_BUFFER, sceneUbo);
      if (packedNodes > 0) {
        const nodeFloats = ((packedNodes + 1) >> 1) * 4;
        gl.bufferSubData(
          gl.UNIFORM_BUFFER,
          UBO_NODES_OFFSET * 4,
          uboData.subarray(UBO_NODES_OFFSET, UBO_NODES_OFFSET + nodeFloats),
        );
      }
      if (packedLines > 0) {
        gl.bufferSubData(
          gl.UNIFORM_BUFFER,
          UBO_LINES_OFFSET * 4,
          uboData.subarray(UBO_LINES_OFFSET, UBO_LINES_OFFSET + packedLines * 8),
        );
      }

      // ─── 2. Single pass directly to swapchain: backdrop lines & nodes ───
      gl.clearColor(surfaceRgb[0], surfaceRgb[1], surfaceRgb[2], 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindVertexArray(centeredVao);

      if (packedLines > 0) {
        gl.useProgram(lineProg);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, packedLines);
      }

      if (packedNodes > 0) {
        gl.useProgram(nodeProg);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, packedNodes);
      }

      // ─── 3. Collect visible bevel strips & scatter ONLY overlapping lines/nodes ───
      let stripCount = 0;
      const invDpr = 1 / dpr;

      const pushStrip = (
        x0: number, y0: number, x1: number, y1: number,
        paneCx: number, paneCy: number, halfW: number, halfH: number, radius: number,
      ) => {
        const cx0 = x0 < 0 ? 0 : x0;
        const cy0 = y0 < 0 ? 0 : y0;
        const cx1 = x1 > cssW ? cssW : x1;
        const cy1 = y1 > cssH ? cssH : y1;
        if (cx1 <= cx0 || cy1 <= cy0) return;
        if (stripCount >= stripCap) {
          stripCap *= 2;
          const next = new Float32Array(stripCap * 9);
          next.set(stripData);
          stripData = next;
        }
        const o = stripCount * 9;
        stripData[o] = cx0;
        stripData[o + 1] = cy0;
        stripData[o + 2] = cx1 - cx0;
        stripData[o + 3] = cy1 - cy0;
        stripData[o + 4] = paneCx;
        stripData[o + 5] = paneCy;
        stripData[o + 6] = halfW;
        stripData[o + 7] = halfH;
        stripData[o + 8] = radius;
        stripCount++;
      };

      for (let i = 0; i < panes.length; i++) {
        const p = panes[i];
        const px = p.x - scrollX;
        const py = p.y - scrollY;
        const right = px + p.width;
        const bottom = py + p.height;
        if (px >= cssW || right <= 0 || py >= cssH || bottom <= 0) continue;

        const halfW = p.width * 0.5;
        const halfH = p.height * 0.5;
        const paneCx = px + halfW;
        const paneCy = py + halfH;
        const minHalf = halfW < halfH ? halfW : halfH;
        const bevel = Math.min(14.0, minHalf * 0.44);
        const inset = Math.max(bevel, p.radius) + invDpr;

        const ix0 = Math.ceil((px + inset) * dpr) * invDpr;
        const iy0 = Math.ceil((py + inset) * dpr) * invDpr;
        const ix1 = Math.floor((right - inset) * dpr) * invDpr;
        const iy1 = Math.floor((bottom - inset) * dpr) * invDpr;

        if (ix1 > ix0 && iy1 > iy0 && (ix1 - ix0) * (iy1 - iy0) >= FLAT_SPLIT_MIN_AREA) {
          pushStrip(px, py, right, iy0, paneCx, paneCy, halfW, halfH, p.radius);
          pushStrip(px, iy1, right, bottom, paneCx, paneCy, halfW, halfH, p.radius);
          pushStrip(px, iy0, ix0, iy1, paneCx, paneCy, halfW, halfH, p.radius);
          pushStrip(ix1, iy0, right, iy1, paneCx, paneCy, halfW, halfH, p.radius);
        } else {
          pushStrip(px, py, right, bottom, paneCx, paneCy, halfW, halfH, p.radius);
        }
      }

      if (stripCount > 0) {
        let scLineCount = 0;
        let scNodeCount = 0;

        for (let r = 0; r < stripCount; r++) {
          const sOff = r * 9;
          const sx0 = stripData[sOff];
          const sy0 = stripData[sOff + 1];
          const sx1 = sx0 + stripData[sOff + 2];
          const sy1 = sy0 + stripData[sOff + 3];
          const ex0 = sx0 - SCATTER_MARGIN;
          const ey0 = sy0 - SCATTER_MARGIN;
          const ex1 = sx1 + SCATTER_MARGIN;
          const ey1 = sy1 + SCATTER_MARGIN;

          for (let l = 0; l < packedLines; l++) {
            if (lineMinX[l] >= sx1 || lineMaxX[l] <= sx0 || lineMinY[l] >= sy1 || lineMaxY[l] <= sy0) {
              continue;
            }
            const x1 = lX1[l];
            const y1 = lY1[l];
            const dx = lDx[l];
            const dy = lDy[l];
            let t0 = 0;
            let t1 = 1;
            if (dx === 0) {
              if (x1 < ex0 || x1 > ex1) continue;
            } else {
              const inv = lInvDx[l];
              let a = (ex0 - x1) * inv;
              let b = (ex1 - x1) * inv;
              if (a > b) { const tmp = a; a = b; b = tmp; }
              if (a > t0) t0 = a;
              if (b < t1) t1 = b;
              if (t0 > t1) continue;
            }
            if (dy === 0) {
              if (y1 < ey0 || y1 > ey1) continue;
            } else {
              const inv = lInvDy[l];
              let a = (ey0 - y1) * inv;
              let b = (ey1 - y1) * inv;
              if (a > b) { const tmp = a; a = b; b = tmp; }
              if (a > t0) t0 = a;
              if (b < t1) t1 = b;
              if (t0 > t1) continue;
            }

            const q0x = x1 + dx * t0;
            const q0y = y1 + dy * t0;
            const q1x = x1 + dx * t1;
            const q1y = y1 + dy * t1;
            const bx0 = Math.max(sx0, (q0x < q1x ? q0x : q1x) - SCATTER_MARGIN);
            const by0 = Math.max(sy0, (q0y < q1y ? q0y : q1y) - SCATTER_MARGIN);
            const bx1 = Math.min(sx1, (q0x > q1x ? q0x : q1x) + SCATTER_MARGIN);
            const by1 = Math.min(sy1, (q0y > q1y ? q0y : q1y) + SCATTER_MARGIN);
            if (bx1 <= bx0 || by1 <= by0) continue;

            if (scLineCount >= scLineCap) {
              scLineCap *= 2;
              const next = new Float32Array(scLineCap * 10);
              next.set(scLineData);
              scLineData = next;
              gl.bindBuffer(gl.ARRAY_BUFFER, scLineBuf);
              gl.bufferData(gl.ARRAY_BUFFER, scLineData.byteLength, gl.STREAM_DRAW);
            }
            const o = scLineCount * 10;
            scLineData[o] = bx0;
            scLineData[o + 1] = by0;
            scLineData[o + 2] = bx1 - bx0;
            scLineData[o + 3] = by1 - by0;
            scLineData[o + 4] = stripData[sOff + 4];
            scLineData[o + 5] = stripData[sOff + 5];
            scLineData[o + 6] = stripData[sOff + 6];
            scLineData[o + 7] = stripData[sOff + 7];
            scLineData[o + 8] = stripData[sOff + 8];
            scLineData[o + 9] = l;
            scLineCount++;
          }

          for (let n = 0; n < packedNodes; n++) {
            const nx = nodeX[n];
            const nx0 = nx - SCATTER_MARGIN;
            if (nx0 >= sx1) continue;
            const nx1 = nx + SCATTER_MARGIN;
            if (nx1 <= sx0) continue;
            const ny = nodeY[n];
            const ny0 = ny - SCATTER_MARGIN;
            if (ny0 >= sy1) continue;
            const ny1 = ny + SCATTER_MARGIN;
            if (ny1 <= sy0) continue;

            const bx0 = nx0 > sx0 ? nx0 : sx0;
            const by0 = ny0 > sy0 ? ny0 : sy0;
            const bx1 = nx1 < sx1 ? nx1 : sx1;
            const by1 = ny1 < sy1 ? ny1 : sy1;
            if (scNodeCount >= scNodeCap) {
              scNodeCap *= 2;
              const next = new Float32Array(scNodeCap * 10);
              next.set(scNodeData);
              scNodeData = next;
              gl.bindBuffer(gl.ARRAY_BUFFER, scNodeBuf);
              gl.bufferData(gl.ARRAY_BUFFER, scNodeData.byteLength, gl.STREAM_DRAW);
            }
            const o = scNodeCount * 10;
            scNodeData[o] = bx0;
            scNodeData[o + 1] = by0;
            scNodeData[o + 2] = bx1 - bx0;
            scNodeData[o + 3] = by1 - by0;
            scNodeData[o + 4] = stripData[sOff + 4];
            scNodeData[o + 5] = stripData[sOff + 5];
            scNodeData[o + 6] = stripData[sOff + 6];
            scNodeData[o + 7] = stripData[sOff + 7];
            scNodeData[o + 8] = stripData[sOff + 8];
            scNodeData[o + 9] = n;
            scNodeCount++;
          }
        }

        if (scLineCount > 0 || scNodeCount > 0) {
          if (scLineCount > 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, scLineBuf);
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, scLineData.subarray(0, scLineCount * 10));
          }
          if (scNodeCount > 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, scNodeBuf);
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, scNodeData.subarray(0, scNodeCount * 10));
          }

          // Pass A: Idempotent erase of unretracted lines/nodes inside overlap bevels.
          gl.disable(gl.BLEND);
          gl.useProgram(eraseProg);
          if (scLineCount > 0) {
            gl.bindVertexArray(scLineVao);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, scLineCount);
          }
          if (scNodeCount > 0) {
            gl.bindVertexArray(scNodeVao);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, scNodeCount);
          }

          // Pass B: Draw exact RGB-dispersed refracted lines & nodes into bevels.
          gl.enable(gl.BLEND);
          gl.blendEquation(isDark ? gl.FUNC_ADD : gl.FUNC_REVERSE_SUBTRACT);
          gl.blendFunc(gl.ONE, gl.ONE);

          if (scLineCount > 0) {
            gl.useProgram(scatterLineProg);
            gl.bindVertexArray(scLineVao);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, scLineCount);
          }
          if (scNodeCount > 0) {
            gl.useProgram(scatterNodeProg);
            gl.bindVertexArray(scNodeVao);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, scNodeCount);
          }

          gl.blendEquation(gl.FUNC_ADD);
        }
      }

      gl.bindVertexArray(null);
    },

    dispose() {
      disposed = true;
      observer.disconnect();
      theme.removeEventListener('change', markLayoutDirty);
      window.removeEventListener('resize', markLayoutDirty);
      window.removeEventListener('scroll', invalidate);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      gl.deleteBuffer(sceneUbo);
      gl.deleteBuffer(centeredQuadBuf);
      gl.deleteBuffer(unitQuadBuf);
      gl.deleteBuffer(scLineBuf);
      gl.deleteBuffer(scNodeBuf);
      gl.deleteVertexArray(centeredVao);
      gl.deleteVertexArray(scLineVao);
      gl.deleteVertexArray(scNodeVao);
      gl.deleteProgram(lineProg);
      gl.deleteProgram(nodeProg);
      gl.deleteProgram(eraseProg);
      gl.deleteProgram(scatterLineProg);
      gl.deleteProgram(scatterNodeProg);
    },
  };
}
