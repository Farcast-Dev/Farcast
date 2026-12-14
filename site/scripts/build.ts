// Client build, then an SSR build of each page whose HTML is put into
// its dist/*.html, so the page reads fully before JavaScript runs.
import { $ } from "bun"
import { readFileSync, rmSync, writeFileSync } from "node:fs"

// The public origin, used in canonical and Open Graph URLs.
const origin = (process.env.SITE_ORIGIN ?? "https://farcast.k3v.workers.dev").replace(/\/$/, "")

await $`tsc`
await $`vite build`
await $`vite build --ssr src/prerender.tsx --outDir dist-server`

const { pages }: { pages: Record<string, () => string> } = await import(`${process.cwd()}/dist-server/prerender.js`)
const marker = '<div id="root"></div>'
for (const [file, render] of Object.entries(pages)) {
  const html = readFileSync(`dist/${file}`, "utf8")
  if (!html.includes(marker)) throw new Error(`dist/${file} has no ${marker}`)
  writeFileSync(`dist/${file}`, html.replace(marker, `<div id="root">${render()}</div>`).replaceAll("__ORIGIN__", origin))
}
rmSync("dist-server", { recursive: true, force: true })

const today = new Date().toISOString().slice(0, 10)
const urls = Object.keys(pages).map((file) => `${origin}/${file === "index.html" ? "" : file.replace(/\.html$/, "")}`)
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((url) => `  <url><loc>${url}</loc><lastmod>${today}</lastmod></url>`).join("\n")}
</urlset>
`
writeFileSync("dist/sitemap.xml", sitemap)
writeFileSync("dist/robots.txt", readFileSync("dist/robots.txt", "utf8").replaceAll("__ORIGIN__", origin))
console.log(`Built dist/ for ${origin}`)
