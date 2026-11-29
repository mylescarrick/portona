#!/usr/bin/env bun
// Runs a command with secrets from a Portona environment in its environment.
//
//   BROKER_URL=https://portona.example.workers.dev \
//   BROKER_AUDIENCE=urn:portona:example \
//   bun broker-run.ts --environment webapp/staging --env API_TOKEN,API_SECRET -- bun run ./scripts/sync.ts
//
// It mints a workload token for BROKER_AUDIENCE, exchanges it for exactly the
// --env names, and starts the command with them added to its environment,
// passing the exit code through. Portona refuses the whole exchange if any
// name is not granted or has no secret. Anything else in the response is
// dropped, so the broker cannot set PATH or anything else the caller didn't
// ask for. --bundle is the older name for --environment. It never
// prints secret values or what Portona sends back, and never writes them to
// disk. This file has no dependencies beyond Bun, so it can be copied into
// another repository.
//
// In an Amp orb the token is a 60-second project-scoped Amp token. In a
// GitHub Actions job with `permissions: id-token: write`, it is the job's
// GitHub OIDC token instead.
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

// Mints a token from GitHub Actions' OIDC endpoint, which GitHub exposes to
// jobs granted `id-token: write` through these two variables.
export const githubIdToken: MintToken = async (audience) => {
  const endpoint = process.env.ACTIONS_ID_TOKEN_REQUEST_URL
  const bearer = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (!endpoint || !bearer) throw new BrokerError("the job needs permissions: id-token: write")
  const url = new URL(endpoint)
  url.searchParams.set("audience", audience)
  const response = await fetch(url, {
    redirect: "error",
    headers: { authorization: `Bearer ${bearer}` },
  }).catch(() => {
    throw new BrokerError("could not reach GitHub's token endpoint")
  })
  if (!response.ok)
    throw new BrokerError(`GitHub's token endpoint answered HTTP ${response.status}`)
  const { value } = (await response.json().catch(() => ({}))) as { value?: unknown }
  if (typeof value !== "string" || !value) {
    throw new BrokerError("GitHub's token endpoint returned no token")
  }
  return value
}

// GitHub Actions when its token endpoint is available, otherwise Amp.
export const defaultMintToken = (): MintToken =>
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL ? githubIdToken : ampIdToken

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
  readonly names?: ReadonlyArray<string>
  readonly mintToken?: MintToken
}): Promise<Record<string, string>> => {
  const url = exchangeUrl(options.url)
  const token = await (options.mintToken ?? defaultMintToken())(options.audience)
  // A redirect could send the token elsewhere, so it is an error.
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    // Sent as `bundle`, which every Portona version accepts; one older than
    // 0.4 ignores `names` and returns the whole environment.
    body: JSON.stringify({ bundle: options.bundle, names: options.names }),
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
  const secrets = await fetchBundle({ ...options, names: [...new Set(options.names)] })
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
    options: {
      environment: { type: "string" },
      bundle: { type: "string" },
      env: { type: "string", multiple: true },
    },
    allowPositionals: true,
  })
  const url = process.env.BROKER_URL
  const audience = process.env.BROKER_AUDIENCE
  const names = (values.env ?? []).flatMap((value) => value.split(",")).filter(Boolean)
  const bundle = values.environment ?? values.bundle
  const both = values.environment !== undefined && values.bundle !== undefined
  if (!bundle || both || names.length === 0 || positionals.length === 0 || !url || !audience) {
    console.error(
      "usage: BROKER_URL=… BROKER_AUDIENCE=… broker-run --environment <app/environment> --env NAME[,NAME…] -- <command…>",
    )
    process.exit(64)
  }
  try {
    process.exit(await run({ url, audience, bundle, names, command: positionals }))
  } catch (error) {
    console.error(`broker-run: ${error instanceof BrokerError ? error.message : String(error)}`)
    process.exit(1)
  }
}
