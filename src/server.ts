import handler from "@tanstack/react-start/server-entry"
import { env } from "cloudflare:workers"
import { Effect } from "effect"
import { Db, deleteExpiredJtis, deleteOldAudit } from "./store"

// The Worker entry: TanStack Start serves HTTP, and the daily cron runs here.
// /v1/exchange is src/routes/v1/exchange.ts.
export default {
  fetch: (request) => handler.fetch(request),
  async scheduled() {
    await Effect.runPromise(
      Effect.all([deleteExpiredJtis(), deleteOldAudit()]).pipe(Effect.provideService(Db, env.DB)),
    )
  },
} satisfies ExportedHandler
