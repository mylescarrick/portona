import { Context, Effect, Layer } from "effect"
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { AdminApi } from "../src/admin-api"

// The typed client for /admin/api, built from the same HttpApi the Worker
// serves. Every request carries the header the API's CSRF check needs, and
// stays same-origin. The HTTP client comes from the entry: FetchHttpClient
// in the browser, a fake in tests.
export class AdminClient extends Context.Service<
  AdminClient,
  HttpApiClient.ForApi<typeof AdminApi>
>()("portona/AdminClient") {
  static readonly layer = Layer.effect(
    AdminClient,
    HttpApiClient.make(AdminApi, {
      baseUrl: globalThis.location?.origin ?? "http://localhost",
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("x-broker-request", "1")),
    }),
  )
}

// What a failed call shows: the API's own error code, or the status. The
// Access gate's refusals (forbidden, maintenance) aren't in the HttpApi, so
// their code is read from the response body, as the API answers it.
export const failureText = (error: unknown): Effect.Effect<string> => {
  if (typeof error === "object" && error !== null) {
    if ("error" in error && typeof error.error === "string") return Effect.succeed(error.error)
    const response = HttpClientError.isHttpClientError(error) ? error.response : undefined
    if (response !== undefined) {
      return response.json.pipe(
        Effect.map((body) =>
          typeof body === "object" &&
          body !== null &&
          "error" in body &&
          typeof body.error === "string"
            ? body.error
            : `HTTP ${response.status}`,
        ),
        Effect.orElseSucceed(() => `HTTP ${response.status}`),
      )
    }
  }
  return Effect.succeed("network")
}
