import { createGlassRenderer } from "./glass-renderer";
import { createLatticeSimulation, DARK_PALETTE, LIGHT_PALETTE } from "./lattice-sim";
import { createWebGLGlassRenderer } from "./webgl-glass";

export function mountTriangleNetwork(canvas: HTMLCanvasElement): () => void {
  const isMobile = window.matchMedia("(pointer: coarse)").matches;
  const theme = window.matchMedia("(prefers-color-scheme: dark)");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let isDark = theme.matches;
  let animationFrame = 0;
  let sceneDirty = true;

  let width = 0;
  let height = 0;

  const getViewportDimensions = () => {
    if (window.visualViewport) {
      return {
        width: window.visualViewport.width,
        height: window.visualViewport.height,
      };
    }
    return {
      width: window.innerWidth,
      height: window.innerHeight,
    };
  };

  function scheduleFrame() {
    if (!animationFrame && !document.hidden) {
      animationFrame = requestAnimationFrame(frame);
    }
  }

  // Prefer native-resolution WebGL2 for continuous per-pixel rim wrapping;
  // fall back cleanly to Canvas 2D when WebGL2 is unavailable.
  const webgl = createWebGLGlassRenderer(canvas, scheduleFrame);
  const ctx2d = webgl ? null : canvas.getContext("2d");
  const glass2d = ctx2d ? createGlassRenderer(ctx2d, scheduleFrame) : null;

  function resizeCanvas() {
    const { width: cssW, height: cssH } = getViewportDimensions();
    const ratio = window.devicePixelRatio || 1;

    width = cssW;
    height = cssH;

    const pixelW = Math.round(cssW * ratio);
    const pixelH = Math.round(cssH * ratio);
    canvas.width = pixelW;
    canvas.height = pixelH;
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;

    if (webgl) {
      webgl.resize(pixelW, pixelH, cssW, cssH);
    } else if (ctx2d) {
      ctx2d.scale(pixelW / cssW, pixelH / cssH);
      ctx2d.imageSmoothingEnabled = false;
    }
    sceneDirty = true;
  }

  resizeCanvas();

  const sim = createLatticeSimulation(isMobile ? 30 : 80, width, height);
  let last = performance.now();

  function frame(now: number) {
    animationFrame = 0;
    if (sceneDirty || !reducedMotion.matches) {
      const dt = Math.max(0, Math.min((now - last) / 1000, 0.05));
      last = now;
      sim.step(now, dt, reducedMotion.matches);
    }
    if (webgl) {
      webgl.render(sim.frame, isDark);
    } else if (glass2d) {
      glass2d.render(
        width,
        height,
        sim.frame,
        isDark ? DARK_PALETTE : LIGHT_PALETTE,
        isDark ? "#e8ebe5" : "#5c635c",
      );
    }
    sceneDirty = false;
    if (!reducedMotion.matches) scheduleFrame();
  }

  function resume() {
    cancelAnimationFrame(animationFrame);
    animationFrame = 0;
    last = performance.now();
    sceneDirty = true;
    scheduleFrame();
  }

  function changeTheme() {
    isDark = theme.matches;
    scheduleFrame();
  }

  theme.addEventListener("change", changeTheme);
  reducedMotion.addEventListener("change", resume);
  document.addEventListener("visibilitychange", resume);
  scheduleFrame();

  let resizeTimeout: ReturnType<typeof setTimeout> | undefined;

  const handleResize = () => {
    const { width: newWidth, height: newHeight } = getViewportDimensions();
    const ratio = window.devicePixelRatio || 1;

    if (
      newWidth !== width ||
      newHeight !== height ||
      canvas.width !== Math.round(newWidth * ratio) ||
      canvas.height !== Math.round(newHeight * ratio)
    ) {
      clearTimeout(resizeTimeout);
      resizeTimeout = setTimeout(() => {
        resizeCanvas();
        sim.resize(width, height);
        scheduleFrame();
      }, 100);
    }
  };

  window.addEventListener("resize", handleResize);
  window.visualViewport?.addEventListener("resize", handleResize);

  return () => {
    cancelAnimationFrame(animationFrame);
    webgl?.dispose();
    glass2d?.dispose();
    theme.removeEventListener("change", changeTheme);
    reducedMotion.removeEventListener("change", resume);
    document.removeEventListener("visibilitychange", resume);
    window.removeEventListener("resize", handleResize);
    window.visualViewport?.removeEventListener("resize", handleResize);
    clearTimeout(resizeTimeout);
  };
}
