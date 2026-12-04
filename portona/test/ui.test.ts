import { expect, test } from "bun:test"
import { Effect, Layer, Redacted, type Scope } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { TestHost } from "effect/ui/testing"
import { Admin } from "../ui/app"
import { SecretForm } from "../ui/forms"

// The admin page, run for real on Effect UI's test host: its view, its
// Commands and the typed admin client, over a fake of the admin API.

const CANARY = "canary-ui-7f3e9d2b"
const role = HtmlLocator.role

// A dumb admin API: answers from fixed data and records every request.
const fakeApi = (requests: Array<{ method: string; url: URL; body: unknown }>) =>
  Layer.sync(HttpClient.HttpClient, () =>
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        const body: unknown =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined
        requests.push({ method: request.method, url, body })
        const answer =
          url.pathname === "/admin/api/bundles"
            ? BUNDLES
            : url.pathname === "/admin/api/audit"
              ? { entries: url.searchParams.has("before") ? [] : AUDIT }
              : url.pathname === "/admin/api/set"
                ? { version: 2 }
                : { deleted: true }
        return HttpClientResponse.fromWeb(request, Response.json(answer))
      }),
    ),
  )

const BUNDLES = {
  admin: "admin@example.com",
  wrappingKeyId: "k1",
  previousWrappingKeyId: null,
  wrappingKeys: [{ id: "k1", data_keys: 1 }],
  maintenance: false,
  bundles: [
    {
      bundle: "acme/ui",
      environment: { id: "env_ui", protected: false },
      ledger: null,
      dataKeyVersion: 1,
      grants: [],
      secrets: [
        {
          bundle: "acme/ui",
          name: "OLD_TOKEN",
          version: 1,
          data_key_version: 1,
          wrapping_key_id: "k1",
          updated_at: "2026-12-01T00:00:00.000Z",
          updated_by: "admin@example.com",
          owner: null,
          expires_at: null,
          notes: null,
        },
      ],
      federations: [],
    },
  ],
}
// A full first page, so the page offers older entries.
const AUDIT = Array.from({ length: 50 }, (_, i) => ({
  id: 1000 - i,
  at: "2026-12-01T00:00:00.000Z",
  actor: "admin@example.com",
  thread_id: null,
  action: "set",
  bundle: "acme/ui",
  names: ["OLD_TOKEN"],
  outcome: "ok",
  environment_id: "env_ui",
  issuer: null,
  grant_ids: null,
}))

const play = <A, E>(
  effect: Effect.Effect<A, E, TestHost.TestHost | HttpClient.HttpClient | Scope.Scope>,
  requests: Parameters<typeof fakeApi>[0] = [],
) =>
  Effect.runPromise(
    Effect.scoped(effect).pipe(
      Effect.provide(fakeApi(requests).pipe(Layer.provideMerge(TestHost.layer()))),
    ),
  )

test("the secret form holds and hands on the value only as a Redacted", () =>
  play(
    Effect.gen(function* () {
      const p = yield* HtmlPlay.make(SecretForm, {
        bundles: ["acme/ui"],
        bundle: "acme/ui",
        name: null,
      })
      yield* p.type(role("textbox", { name: "Secret name" }), "API_TOKEN")
      yield* p.type(HtmlLocator.label("Value"), CANARY)
      expect(JSON.stringify(p.root.model())).not.toContain(CANARY)

      yield* p.click(role("button", { name: "Save secret" }))
      expect(JSON.stringify(p.root.emitted)).not.toContain(CANARY)
      const [submitted] = p.root.emitted
      const change = submitted?._tag === "Submitted" ? submitted.change : undefined
      expect(change?._tag === "SetSecret" ? Redacted.value(change.value) : undefined).toBe(CANARY)
      // Once handed on, the form forgets it.
      expect(Redacted.value(p.root.model()!.value)).toBe("")
    }),
  ))

test("saves a secret, deletes one only once confirmed, and pages the audit log from its oldest row", async () => {
  const requests: Parameters<typeof fakeApi>[0] = []
  const posts = (path: string) =>
    requests.filter((r) => r.method === "POST" && r.url.pathname === path)
  await play(
    Effect.gen(function* () {
      const p = yield* HtmlPlay.make(Admin, {})
      yield* p.expect(role("heading", { name: "Environments" })).toExist()

      yield* p.click(role("button", { name: "New secret" }))
      yield* p.type(role("textbox", { name: "Secret name" }), "API_TOKEN")
      yield* p.type(HtmlLocator.label("Value"), CANARY)
      yield* p.click(role("button", { name: "Save secret" }))
      yield* p.expect(role("status")).toHaveText("Saved API_TOKEN in acme/ui")
      expect(posts("/admin/api/set").map((r) => r.body)).toEqual([
        { bundle: "acme/ui", name: "API_TOKEN", value: CANARY },
      ])
      expect(p.root.text()).not.toContain(CANARY)

      yield* p.click(role("button", { name: "Delete OLD_TOKEN" }))
      yield* p.expect(role("heading", { name: "Delete OLD_TOKEN?" })).toExist()
      expect(posts("/admin/api/delete")).toEqual([])
      yield* p.click(role("button", { name: "Delete" }))
      yield* p.expect(role("status")).toHaveText("Deleted OLD_TOKEN from acme/ui")
      expect(posts("/admin/api/delete").map((r) => r.body)).toEqual([
        { bundle: "acme/ui", name: "OLD_TOKEN" },
      ])

      yield* p.click(role("button", { name: "Audit log" }))
      yield* p.click(role("button", { name: "Load older entries" }))
      const older = requests.filter((r) => r.url.searchParams.has("before"))
      expect(older.map((r) => r.url.searchParams.get("before"))).toEqual(["951"])
    }),
    requests,
  )
})
