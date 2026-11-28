import { createFileRoute } from "@tanstack/react-router"
import { env } from "cloudflare:workers"

export const Route = createFileRoute("/healthz")({
  server: {
    handlers: {
      GET: async () => {
        await env.DB.prepare("select 1").first()
        return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } })
      },
    },
  },
})
