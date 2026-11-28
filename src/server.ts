import handler from "@tanstack/react-start/server-entry"
import { env } from "cloudflare:workers"
import { Cause, Effect, Exit, Layer } from "effect"
import { handleAdmin, isAdminPath } from "./admin"
import { backupSecrets, Backups, deleteOldBackups } from "./backup"
import { masterKeysFor } from "./http"
import { Db, deleteExpiredJtis, deleteOldAudit } from "./store"

// The Worker entry: TanStack Start serves HTTP, and the daily cron runs here.
// /v1/exchange is src/routes/v1/exchange.ts; everything under /admin goes
// through handleAdmin, which checks the Access token first.
export default {
  fetch(request) {
    const { pathname } = new URL(request.url)
    // Server functions would be RPC endpoints outside /admin. Portona has
    // none, so none may be served.
    if (/^\/+_serverFn/i.test(pathname)) return new Response("Not found", { status: 404 })
    if (isAdminPath(pathname)) {
      return Effect.runPromise(handleAdmin(request, env, async () => handler.fetch(request)))
    }
    return handler.fetch(request)
  },

  // Daily. Each task runs even if another fails; any failure fails the run,
  // so it shows in the Worker's logs.
  async scheduled() {
    const tasks = [backupSecrets(), deleteOldBackups(), deleteExpiredJtis(), deleteOldAudit()]
    const exits = await Effect.runPromise(
      Effect.forEach(tasks, (task) => Effect.exit(task)).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(Db, env.DB),
            Layer.succeed(Backups, env.BACKUPS),
            masterKeysFor(env),
          ),
        ),
      ),
    )
    const failures = exits.filter(Exit.isFailure)
    if (failures.length > 0) {
      throw new Error(failures.map((exit) => Cause.pretty(exit.cause)).join("\n"))
    }
  },
} satisfies ExportedHandler
