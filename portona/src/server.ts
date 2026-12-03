import { env } from "cloudflare:workers"
import { Cause, Effect, Exit, Layer } from "effect"
import { handleAdmin } from "./admin"
import { adminShell } from "./admin-shell"
import { backupSecrets, Backups, deleteOldBackups } from "./backup"
import { MasterKeys } from "./crypto"
import { handleExchange, inMaintenance, masterKeysFor } from "./http"
import { recordConfigured } from "./ledger"
import { loadAccess } from "./policies"
import { Db, deleteExpiredJtis, deleteOldAudit } from "./store"

// Paths anyone may reach. Every other path, /admin included, goes through
// handleAdmin, which checks the Access token first, so no spelling of a path
// can reach the admin page without it.
const PUBLIC_PATHS: ReadonlySet<string> = new Set(["/", "/healthz", "/v1/exchange"])

// The landing page: what this Worker is, and nothing about its deployment.
const HOME = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Portona</title>
  </head>
  <body>
    <main>
      <h1>Portona</h1>
      <p>Trade a short-lived workload identity token for a bundle of secrets.</p>
    </main>
  </body>
</html>
`

// The public pages besides the exchange.
const publicPage = async (pathname: string) => {
  if (pathname === "/healthz") {
    await env.DB.prepare("select 1").first()
    return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } })
  }
  return new Response(HOME, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    },
  })
}

// The Worker entry: a plain fetch handler and the daily cron. /v1/exchange
// goes straight to its Effect handler; every path but the public ones goes
// through the Access check, and only /admin and /admin/* get the admin
// page's shell, which loads the Effect UI app in ui/.
export default {
  fetch(request) {
    const { pathname } = new URL(request.url)
    // A router may decode paths or treat empty segments differently from the
    // checks below. Portona's routes need neither, so refuse both.
    if (pathname.includes("%") || pathname.includes("//")) {
      return new Response("Bad request", { status: 400 })
    }
    // Server functions would be RPC endpoints. Portona has none, and this
    // stays refused so none can ever be served, even to an admin.
    if (/^\/_serverFn/i.test(pathname)) return new Response("Not found", { status: 404 })
    if (pathname === "/v1/exchange") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } })
      }
      return Effect.runPromise(handleExchange(request, env))
    }
    if (PUBLIC_PATHS.has(pathname)) return publicPage(pathname)
    // /admin and its client-side routes get the admin page's shell; anything
    // else that passed the Access check is not found.
    const page = () =>
      Promise.resolve(
        pathname === "/admin" || pathname.startsWith("/admin/")
          ? adminShell()
          : new Response("Not found", { status: 404 }),
      )
    return Effect.runPromise(handleAdmin(request, env, page))
  },

  // Daily. Each task runs even if another fails; any failure fails the run,
  // so it shows in the Worker's logs. In maintenance it does nothing: a
  // backup of a database mid-recovery would replace the day's good one, and
  // recording the ledger would pre-empt the ledger being restored.
  async scheduled() {
    if (inMaintenance(env)) {
      console.warn("maintenance: daily tasks skipped")
      return
    }
    const tasks: ReadonlyArray<Effect.Effect<unknown, unknown, Db | Backups | MasterKeys>> = [
      Effect.flatMap(loadAccess(env.PORTONA_POLICIES, env.PORTONA_ACCESS), recordConfigured),
      backupSecrets(),
      deleteOldBackups(),
      deleteExpiredJtis(),
      deleteOldAudit(),
    ]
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
