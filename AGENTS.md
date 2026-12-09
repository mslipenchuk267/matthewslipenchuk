# Personal Site (`matthewslipenchuk.com`)

Static personal website built with Astro 7, Tailwind CSS v4 (`@tailwindcss/vite`), and a vanilla TypeScript WebGL2 liquid-glass triangle lattice (`src/lib/`), deployed to Cloudflare Workers Static Assets (`wrangler.jsonc`).

## Architecture

- `src/pages/index.astro` and `src/layouts/Layout.astro`: page markup, self-hosted Geist / Geist Mono font preloads, and Astro `<Picture>` optimization of `src/assets/profile_film.jpeg`.
- `src/styles/global.css`: light/dark sage theme tokens, `.glass` / `.glass-pill` / `.aero-btn` styles.
- `src/lib/{triangle-network,lattice-sim,webgl-glass,glass-renderer}.ts`: toroidal triangle lattice simulation and WebGL2 refraction renderer mounted inside `requestAnimationFrame`.
- `astro.config.mjs`: inlines all CSS in production builds (`build.inlineStylesheets: "always"`) and bundles `src/lib/triangle-network.ts` in dev via an esbuild Vite plugin to avoid multi-hop dev waterfalls.

## Commands

All commands finish non-interactively:

- `npm run check` — Astro and TypeScript diagnostics (~2s)
- `npm run build` — static build into `dist/` (~1s warm, ~2.5s cold)
- `npm run deploy` — builds `dist/` and deploys to `matthewslipenchuk.com` via `wrangler deploy` (~5s; requires `CLOUDFLARE_API_TOKEN` in Amp secrets; never run without explicit user approval)
- `npm run cf-preview` — interactive local preview via `wrangler dev` (long-running)

## In an Orb

- Dependencies (`node_modules`) and Astro's image/type caches (`.astro`, `node_modules/.astro/assets`) are prebuilt by `.agents/setup`.
- Start and expose the Astro dev server with `amp orb services ensure` (configured in `.amp/services.yaml` as service `web`). Do not launch dev servers with `nohup`, `&`, or `tmux`.
- For UI changes, verify both light and dark color schemes (`prefers-color-scheme: light` and `dark`) against the running portal before finishing.
