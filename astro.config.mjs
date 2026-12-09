import path from "node:path";
import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import { build as esbuild } from "esbuild";

const devCanvasEntry = path.resolve("src/lib/triangle-network.ts");
const devCanvasDir = path.resolve("src/lib") + path.sep;

// Collapse the 3-hop ESM waterfall for the canvas engine into one module in dev
// while keeping production builds untouched.
function bundleDevCanvas() {
  return {
    name: "bundle-dev-canvas",
    apply: "serve",
    async load(id) {
      if (id.split("?")[0] !== devCanvasEntry) return null;
      const result = await esbuild({
        entryPoints: [devCanvasEntry],
        bundle: true,
        format: "esm",
        write: false,
        target: "es2022",
      });
      return result.outputFiles[0].text;
    },
    handleHotUpdate({ file, server }) {
      if (!file.startsWith(devCanvasDir)) return;
      const mod = server.moduleGraph.getModuleById(devCanvasEntry);
      if (mod) server.moduleGraph.invalidateModule(mod);
      server.ws.send({ type: "full-reload" });
      return [];
    },
  };
}

export default defineConfig({
  build: {
    inlineStylesheets: "always",
  },
  devToolbar: {
    enabled: false,
  },
  server: {
    port: 3000,
  },
  vite: {
    plugins: [tailwindcss(), bundleDevCanvas()],
    server: {
      allowedHosts: process.env.AMP_ORB ? true : undefined,
    },
  },
});
