import { defineConfig } from "cf/config"

// The docs site: static files from `astro build`, served by Workers static
// assets with no Worker code. Cloudflare Workers Builds deploys it from the docs
// branch, which each release moves; `bun run deploy` here deploys by hand.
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
