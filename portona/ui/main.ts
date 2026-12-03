import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { BrowserHost } from "effect/ui/html"
import { Admin } from "./app"
import "./styles.css"

// Mounts the admin page into the shell src/admin-shell.ts serves.
BrowserHost.mount(Admin, {}, document.getElementById("app")!).pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.launch,
  Effect.runFork,
)
