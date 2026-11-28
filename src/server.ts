import handler from "@tanstack/react-start/server-entry"
import { env } from "cloudflare:workers"
import { Effect } from "effect"
import { Db, deleteExpiredJtis } from "./store"

// The Worker entry: TanStack Start serves HTTP, and the daily cron runs here.
export default {
  fetch: (request) => handler.fetch(request),
  async scheduled() {
    await Effect.runPromise(deleteExpiredJtis().pipe(Effect.provideService(Db, env.DB)))
  },
} satisfies ExportedHandler
