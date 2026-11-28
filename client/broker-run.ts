#!/usr/bin/env bun
// Runs a command with a Portona bundle's secrets in its environment.
//
//   BROKER_URL=https://portona.example.workers.dev \
//   BROKER_AUDIENCE=urn:portona:example \
//   bun broker-run.ts --bundle outlearn/sync --env API_TOKEN,API_SECRET -- bun run ./scripts/sync.ts
//
// It mints a 60-second project-scoped Amp workload token, exchanges it for the
// bundle, and starts the command with exactly the --env names added to its
// environment, passing the exit code through. A name the bundle lacks stops
// the run; names the bundle has but --env doesn't list are dropped, so the
// broker cannot set PATH or anything else the caller didn't ask for. It never
// prints secret values or what Portona sends back, and never writes them to
// disk. This file has no dependencies beyond Bun, so it can be copied into
// another repository.
import { parseArgs } from "node:util"

export class BrokerError extends Error {}

export type MintToken = (audience: string) => Promise<string>

// Mints a token with the Amp CLI. Works in an Amp orb.
export const ampIdToken: MintToken = async (audience) => {
  const process = Bun.spawn(
    [
      "amp",
      "orb",
      "id-token",
      "--audience",
      audience,
      "--subject-scope",
      "project",
      "--ttl-seconds",
      "60",
    ],
    { stdout: "pipe", stderr: "inherit" },
  )
  const [token, code] = await Promise.all([new Response(process.stdout).text(), process.exited])
  if (code !== 0) throw new BrokerError(`amp orb id-token exited with ${code}`)
  return token.trim()
}

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

// Secrets travel over HTTPS only; plain HTTP is allowed to loopback, for tests.
const exchangeUrl = (url: string) => {
  let base: URL
  try {
    base = new URL(url)
  } catch {
    throw new BrokerError("BROKER_URL is not a URL")
  }
  if (base.protocol !== "https:" && !(base.protocol === "http:" && LOOPBACK.has(base.hostname))) {
    throw new BrokerError("BROKER_URL must use https")
  }
  return new URL("/v1/exchange", base)
}

export const fetchBundle = async (options: {
  readonly url: string
  readonly audience: string
  readonly bundle: string
  readonly mintToken?: MintToken
}): Promise<Record<string, string>> => {
  const url = exchangeUrl(options.url)
  const token = await (options.mintToken ?? ampIdToken)(options.audience)
  // A redirect could send the token elsewhere, so it is an error.
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ bundle: options.bundle }),
  }).catch(() => {
    throw new BrokerError(`could not reach Portona at ${url.origin}`)
  })
  // Only the status is reported: the body is Portona's, not ours to print.
  if (!response.ok) {
    throw new BrokerError(`Portona refused ${options.bundle}: HTTP ${response.status}`)
  }
  const body = (await response.json().catch(() => ({}))) as { secrets?: unknown }
  const { secrets } = body
  if (
    typeof secrets !== "object" ||
    secrets === null ||
    !Object.values(secrets).every((value) => typeof value === "string")
  ) {
    throw new BrokerError("Portona returned a malformed response")
  }
  return secrets as Record<string, string>
}

// Fetches the bundle, then runs the command with the secrets named in
// `names` and returns the command's exit code. Signals are forwarded to the
// command.
export const run = async (options: {
  readonly url: string
  readonly audience: string
  readonly bundle: string
  readonly names: ReadonlyArray<string>
  readonly command: ReadonlyArray<string>
  readonly mintToken?: MintToken
}): Promise<number> => {
  const invalid = options.names.filter((name) => !ENV_NAME.test(name))
  if (options.names.length === 0 || invalid.length > 0) {
    throw new BrokerError(`--env needs environment variable names, not: ${invalid.join(", ")}`)
  }
  const secrets = await fetchBundle(options)
  const missing = options.names.filter((name) => !Object.hasOwn(secrets, name) || !secrets[name])
  if (missing.length > 0) {
    throw new BrokerError(`${options.bundle} has no value for ${missing.join(", ")}`)
  }
  const selected = Object.fromEntries(options.names.map((name) => [name, secrets[name]]))
  const child = Bun.spawn([...options.command], {
    env: { ...process.env, ...selected },
    stdio: ["inherit", "inherit", "inherit"],
  })
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal)
  process.on("SIGINT", forward("SIGINT"))
  process.on("SIGTERM", forward("SIGTERM"))
  return await child.exited
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: { bundle: { type: "string" }, env: { type: "string", multiple: true } },
    allowPositionals: true,
  })
  const url = process.env.BROKER_URL
  const audience = process.env.BROKER_AUDIENCE
  const names = (values.env ?? []).flatMap((value) => value.split(",")).filter(Boolean)
  if (!values.bundle || names.length === 0 || positionals.length === 0 || !url || !audience) {
    console.error(
      "usage: BROKER_URL=… BROKER_AUDIENCE=… broker-run --bundle <owner/name> --env NAME[,NAME…] -- <command…>",
    )
    process.exit(64)
  }
  try {
    process.exit(await run({ url, audience, bundle: values.bundle, names, command: positionals }))
  } catch (error) {
    console.error(`broker-run: ${error instanceof BrokerError ? error.message : String(error)}`)
    process.exit(1)
  }
}
