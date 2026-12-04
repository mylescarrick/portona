import { Effect, Layer, Schema } from "effect"
import { Command, Query } from "effect/ui"
import {
  AuditRow,
  Bundles,
  DeleteFederationRequest,
  DeleteRequest,
  DetailsRequest,
  FederationRequest,
  RotateRequest,
  SetRequest,
} from "../src/admin-api"
import { AdminClient, failureText } from "./api"
import { rewrapNotice, rotateNotice } from "./format"

// What the admin page reads and changes, over the typed admin API. Values
// only ever travel inward: no read returns one.

export const AUDIT_PAGE_SIZE = 50

// Everything the page shows is refetched after any change.
export const AdminTag = Query.Tag("admin")

export class ListBundles extends Query.Service<ListBundles>()("portona/ListBundles", {
  success: Bundles,
  error: Schema.String,
  staleTime: "0 seconds",
  tags: [AdminTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* AdminClient
      return () => client.bundles().pipe(Effect.catch((error) => Effect.flip(failureText(error))))
    }),
  )
}

// The audit log's newest page. Older pages are loaded on request.
export class ListAudit extends Query.Service<ListAudit>()("portona/ListAudit", {
  success: Schema.Array(AuditRow),
  error: Schema.String,
  staleTime: "0 seconds",
  tags: [AdminTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* AdminClient
      return () =>
        client.audit({ query: {} }).pipe(
          Effect.map((page) => page.entries),
          Effect.catch((error) => Effect.flip(failureText(error))),
        )
    }),
  )
}

// A change the admin asked for. The secret's value stays Redacted from the
// form's state to the request body, so it never prints or logs.
export const Change = Schema.Union([
  Schema.TaggedStruct("SetSecret", SetRequest.fields),
  Schema.TaggedStruct("DeleteSecret", DeleteRequest.fields),
  Schema.TaggedStruct("SaveDetails", DetailsRequest.fields),
  Schema.TaggedStruct("SaveFederation", FederationRequest.fields),
  // The same request, from a federation's "Mark verified" button.
  Schema.TaggedStruct("VerifyFederation", FederationRequest.fields),
  Schema.TaggedStruct("DeleteFederation", DeleteFederationRequest.fields),
  Schema.TaggedStruct("Rotate", RotateRequest.fields),
  Schema.TaggedStruct("Rewrap", {}),
])
export type Change = typeof Change.Type

// The notice a change ends with.
export const Notice = Schema.Struct({ ok: Schema.Boolean, text: Schema.String })
export type Notice = typeof Notice.Type

const perform = (client: AdminClient["Service"], change: Change) => {
  switch (change._tag) {
    case "SetSecret": {
      const { _tag, ...payload } = change
      return client.set({ payload }).pipe(Effect.as(`Saved ${change.name} in ${change.bundle}`))
    }
    case "DeleteSecret": {
      const { _tag, ...payload } = change
      return client
        .delete({ payload })
        .pipe(Effect.as(`Deleted ${change.name} from ${change.bundle}`))
    }
    case "SaveDetails": {
      const { _tag, ...payload } = change
      return client.details({ payload }).pipe(Effect.as(`Saved details of ${change.name}`))
    }
    case "SaveFederation": {
      const { _tag, ...payload } = change
      return client
        .federation({ payload })
        .pipe(Effect.as(`Recorded ${change.name} in ${change.bundle}`))
    }
    case "VerifyFederation": {
      const { _tag, ...payload } = change
      return client.federation({ payload }).pipe(Effect.as(`Marked ${change.name} verified`))
    }
    case "DeleteFederation": {
      const { _tag, ...payload } = change
      return client
        .deleteFederation({ payload })
        .pipe(Effect.as(`Deleted ${change.name} from ${change.bundle}`))
    }
    case "Rotate": {
      const { _tag, ...payload } = change
      return client.rotate({ payload }).pipe(Effect.map((r) => rotateNotice(change.bundle, r)))
    }
    case "Rewrap":
      return client.rewrap().pipe(Effect.map(rewrapNotice))
  }
}

// Makes a change, then refetches everything, whatever the outcome.
export class Call extends Command.Service<Call>()("portona/Call", {
  args: { change: Change },
  success: Notice,
  mode: "queue",
  invalidates: () => [AdminTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* AdminClient
      return ({ change }) =>
        (perform(client, change) as Effect.Effect<string, unknown>).pipe(
          Effect.map((text) => ({ ok: true, text })),
          Effect.catch((error) =>
            failureText(error).pipe(Effect.map((text) => ({ ok: false, text: `Failed: ${text}` }))),
          ),
        )
    }),
  )
}

// Refetches everything. Takes at least a second, so the spinner turns once
// even when the reload is fast.
export class Reload extends Command.Service<Reload>()("portona/Reload", {
  mode: "switch",
  invalidates: () => [AdminTag],
}) {
  static readonly layer = this.toLayer(() => Effect.sleep("1 second"))
}

// The audit log's next page: rows older than `before`.
export const OlderPage = Schema.Struct({
  entries: Schema.Array(AuditRow),
  failure: Schema.NullOr(Schema.String),
})
export class LoadOlder extends Command.Service<LoadOlder>()("portona/LoadOlder", {
  args: { before: Schema.Number },
  success: OlderPage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* AdminClient
      return ({ before }) =>
        client.audit({ query: { before: String(before) } }).pipe(
          Effect.map(({ entries }) => ({ entries, failure: null })),
          Effect.catch((error) =>
            failureText(error).pipe(Effect.map((failure) => ({ entries: [], failure }))),
          ),
        )
    }),
  )
}

// Every Layer the page needs over an HTTP client: the browser provides
// FetchHttpClient, tests a fake.
export const AdminData = Layer.mergeAll(
  ListBundles.layer,
  ListAudit.layer,
  Call.layer,
  Reload.layer,
  LoadOlder.layer,
).pipe(Layer.provide(AdminClient.layer))
