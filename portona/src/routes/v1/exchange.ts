import { createFileRoute } from "@tanstack/react-router"
import { env } from "cloudflare:workers"
import { Effect } from "effect"
import { handleExchange } from "../../http"

export const Route = createFileRoute("/v1/exchange")({
  server: {
    handlers: {
      POST: ({ request }) => Effect.runPromise(handleExchange(request, env)),
    },
  },
})
