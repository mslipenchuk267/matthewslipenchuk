## Personal Site

Static personal website built with Astro, Tailwind CSS v4, and a vanilla TypeScript WebGL2 liquid-glass triangle lattice, deployed on Cloudflare Workers Static Assets (`matthewslipenchuk.com`).

## Development

```bash
npm run dev         # Start local Astro dev server on port 3000
npm run check       # Run Astro / TypeScript diagnostics
npm run build       # Build static site into dist/
npm run preview     # Preview built dist/ locally
npm run cf-preview  # Build and preview locally via wrangler dev
```

## Deploy

```bash
npm run deploy      # Build static dist/ and deploy via wrangler deploy
```
