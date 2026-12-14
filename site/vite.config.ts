import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const src = (path: string) => fileURLToPath(new URL(`./src/${path}`, import.meta.url))

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: { input: { index: "index.html", terms: "terms.html" } },
  },
  resolve: {
    alias: [
      { find: "next/link", replacement: src("shims/next-link.tsx") },
      { find: /^@\//, replacement: src("") },
    ],
  },
})
