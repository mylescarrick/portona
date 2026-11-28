import handler from "@tanstack/react-start/server-entry"
import { env } from "cloudflare:workers"

// The Worker entry: TanStack Start serves HTTP, and the daily cron runs here.
export default {
  fetch: (request) => handler.fetch(request),
  async scheduled() {
    await env.DB.prepare("delete from used_jti where expires_at < ?")
      .bind(Math.floor(Date.now() / 1000))
      .run()
  },
} satisfies ExportedHandler
