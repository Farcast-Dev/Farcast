// Renders public/og.png (1200 × 630), the link preview card, with headless Chromium.
import { chromium } from "playwright"
import { readFileSync } from "node:fs"

const b64 = (path: string) => readFileSync(path).toString("base64")
const inter = b64("node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2")
const svg = (path: string) => `data:image/svg+xml;base64,${b64(path)}`
const dish = `data:image/webp;base64,${b64("public/dish.webp")}`

const agents = [
  ["Claude Code", svg("public/logos/claude-icon.svg")],
  ["Codex", svg("public/logos/codex-icon-dark.svg")],
  ["Antigravity", svg("public/logos/antigravity-icon.svg")],
]

const html = `<!doctype html>
<style>
  @font-face { font-family: Inter; src: url(data:font/woff2;base64,${inter}) format("woff2"); font-weight: 100 900; }
  html, body { margin: 0; width: 1200px; height: 630px; overflow: hidden; }
  body {
    position: relative; box-sizing: border-box; padding: 80px 88px;
    display: flex; flex-direction: column; justify-content: space-between;
    background: radial-gradient(900px 520px at 82% 70%, #12224a 0%, #0b1120 70%);
    color: #f5f7fb; font-family: Inter, sans-serif; -webkit-font-smoothing: antialiased;
  }
  .dish {
    position: absolute; right: -60px; bottom: -10px; width: 820px; aspect-ratio: 3 / 2;
    background: #7aa5fa; opacity: .85;
    mask: url(${dish}) bottom / contain no-repeat luminance, linear-gradient(to right, transparent 0%, #000 45%);
    mask-composite: intersect;
  }
  .brand, h1, .agents { position: relative; }
  .brand { display: flex; align-items: center; gap: 16px; font-size: 38px; font-weight: 650; letter-spacing: -0.03em; }
  .brand img { width: 54px; }
  h1 { margin: 0; font-size: 68px; font-weight: 650; letter-spacing: -0.055em; line-height: 1; }
  h1 span { color: #ff6a3d; }
  .agents { display: flex; flex-wrap: wrap; gap: 12px; max-width: 400px; }
  .agent {
    display: flex; align-items: center; gap: 10px; padding: 10px 18px 10px 14px; border-radius: 999px;
    background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.12); font-size: 24px; font-weight: 500;
  }
  .agent img { width: 28px; height: 28px; }
</style>
<div class="dish"></div>
<div class="brand"><img src="${svg("public/favicon.svg")}" alt="">Farcast</div>
<h1>You already paid<br>for the cloud.<br><span>Use it.</span></h1>
<div class="agents">${agents.map(([name, src]) => `<div class="agent"><img src="${src}" alt="">${name}</div>`).join("")}</div>`

const browser = await chromium.launch({ channel: "chrome" })
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } })
  await page.setContent(html)
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: "public/og.png" })
} finally {
  await browser.close()
}
