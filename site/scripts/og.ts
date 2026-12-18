// Render both 1200 × 630 social previews with installed Chrome.
import { farcastContent } from "../src/content/landing"
import { chromium } from "playwright"
import { readFileSync } from "node:fs"

const b64 = (path: string) => readFileSync(path).toString("base64")
const geist = b64("node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2")
const svg = (path: string) => `data:image/svg+xml;base64,${b64(path)}`
const dish = `data:image/webp;base64,${b64("public/dish.webp")}`

const cards = [
  { file: "og.png", headline: "You already paid<br>for the cloud.<br>Use it" },
  { file: "og-terms.png", headline: "Provider terms<br>and data<br>access" },
]

const logos = farcastContent.logos.items.map(({ name, icon }) =>
  `<div class="logo"><img src="${svg("public" + icon)}" alt="">${name}</div>`
).join("")

function card(headline: string) {
  return `<!doctype html>
<style>
  @font-face { font-family: Geist; src: url(data:font/woff2;base64,${geist}) format("woff2"); font-weight: 100 900; }
  html, body { margin: 0; width: 1200px; height: 630px; overflow: hidden; }
  body {
    --primary: oklch(0.5334 0.2049 258.8101);
    background: white; color: #181819; font-family: Geist, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  main { height: 520px; position: relative; overflow: hidden; }
  .dish {
    position: absolute; right: -54px; bottom: 0; width: 740px; aspect-ratio: 3 / 2;
    background: var(--primary);
    mask: url(${dish}) bottom / contain no-repeat luminance, linear-gradient(to right, transparent, #000 30%);
    mask-composite: intersect;
  }
  .brand { position: absolute; left: 58px; top: 50px; display: flex; align-items: center; gap: 10px;
    font-size: 40px; font-weight: 650; letter-spacing: -0.04em; }
  .brand img { width: 64px; }
  h1 { position: absolute; left: 64px; top: 176px; margin: 0; font-size: 72px;
    font-weight: 650; letter-spacing: -0.055em; line-height: 1.03; }
  h1 span { color: var(--primary); }
  footer { display: flex; justify-content: space-between; align-items: center;
    height: 109px; border-top: 1px solid #e3e4e8; padding: 0 64px; }
  .logo { display: flex; align-items: center; gap: 9px; font-size: 21px; font-weight: 550;
    letter-spacing: -0.035em; white-space: nowrap; }
  .logo img { width: 30px; height: 30px; }
</style>
<main>
  <div class="dish"></div>
  <div class="brand"><img src="${svg("public/favicon.svg")}" alt="">Farcast</div>
  <h1>${headline}<span>.</span></h1>
</main>
<footer>${logos}</footer>`
}

const browser = await chromium.launch({ channel: "chrome" })
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } })
  for (const { file, headline } of cards) {
    await page.setContent(card(headline))
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: "public/" + file })
  }
} finally {
  await browser.close()
}
