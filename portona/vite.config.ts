import { cloudflare } from "@cloudflare/vite-plugin"
import { defineConfig } from "vite"

// The Worker's build, which `cf build` runs: a plain Worker entry
// (src/server.ts). The admin page's app builds separately, from
// ui/vite.config.ts, into public/, which this build ships as static assets.
export default defineConfig({
  plugins: [cloudflare()],
})
