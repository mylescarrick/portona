import { defineConfig } from "cf/config"

// The docs site: static files from `astro build`, served by Workers static
// assets with no Worker code. Deploy with `bun run deploy` in this directory.
// It serves on workers.dev until it gets its own domain (`domains: [...]`).
export default defineConfig({
  worker: {
    name: "portona-docs",
    compatibilityDate: "2026-11-23",
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "404-page",
    },
    previewUrls: false,
  },
})
