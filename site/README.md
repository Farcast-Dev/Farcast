# Farcast site

The landing page: Vite + React, prerendered to static HTML, served from Cloudflare Workers assets.

```sh
bun install
bun run dev                                   # http://localhost:5173
SITE_ORIGIN=https://your.domain bun run build # dist/, with canonical and OG URLs on that origin
bun run og                                    # regenerate public/og.png and public/og-terms.png (uses installed Chrome)
bun run deploy                                # build, then `wrangler deploy`
```

The page is built on the "AI Coding Agent Landing Page Template With a Live Git Graph" from ui.deliverwebsite.com.
Components live in `src/components/`, and all copy in `src/content/landing.ts` and `src/content/sections.ts`.
Colors and fonts (Geist, Geist Mono) are the shared palette tokens in `src/styles.css`: neutral grays with one blue
primary, and a dark theme (system default, toggle in the header). The hero art (`src/components/landing/farcast-fanout.ts`) is adapted from ASCII Magic's "pubsub-fanout" piece and
played with the `ascii-magic-art` package (MIT); nothing is loaded from ascii-magic.com.
`next/link` is shimmed to a plain anchor in `src/shims/`.
