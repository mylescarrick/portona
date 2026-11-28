#!/usr/bin/env bun
// Runs a command with a Portona bundle's secrets in its environment.
//
//   BROKER_URL=https://portona.example.workers.dev \
//   BROKER_AUDIENCE=urn:portona:example \
//   bun broker-run.ts --bundle outlearn/sync -- bun run ./scripts/sync.ts
//
// It mints a 60-second project-scoped Amp workload token, exchanges it for the
// bundle, and starts the command with the secrets added to its environment,
// passing the exit code through. It never prints secret values or writes them
// to disk. This file has no dependencies beyond Bun, so it can be copied into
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

export const fetchBundle = async (options: {
  readonly url: string
  readonly audience: string
  readonly bundle: string
  readonly mintToken?: MintToken
}): Promise<Record<string, string>> => {
  const token = await (options.mintToken ?? ampIdToken)(options.audience)
  const response = await fetch(new URL("/v1/exchange", options.url), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ bundle: options.bundle }),
  })
  const body = (await response.json().catch(() => ({}))) as {
    secrets?: unknown
    error?: string
  }
  if (!response.ok) {
    throw new BrokerError(
      `Portona refused ${options.bundle}: HTTP ${response.status} ${body.error ?? ""}`,
    )
  }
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

// Fetches the bundle, then runs the command with its secrets and returns the
// command's exit code. Signals are forwarded to the command.
export const run = async (options: {
  readonly url: string
  readonly audience: string
  readonly bundle: string
  readonly command: ReadonlyArray<string>
  readonly mintToken?: MintToken
}): Promise<number> => {
  const secrets = await fetchBundle(options)
  const child = Bun.spawn([...options.command], {
    env: { ...process.env, ...secrets },
    stdio: ["inherit", "inherit", "inherit"],
  })
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal)
  process.on("SIGINT", forward("SIGINT"))
  process.on("SIGTERM", forward("SIGTERM"))
  return await child.exited
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: { bundle: { type: "string" } },
    allowPositionals: true,
  })
  const url = process.env.BROKER_URL
  const audience = process.env.BROKER_AUDIENCE
  if (!values.bundle || positionals.length === 0 || !url || !audience) {
    console.error(
      "usage: BROKER_URL=… BROKER_AUDIENCE=… broker-run --bundle <owner/name> -- <command…>",
    )
    process.exit(64)
  }
  try {
    process.exit(await run({ url, audience, bundle: values.bundle, command: positionals }))
  } catch (error) {
    console.error(`broker-run: ${error instanceof BrokerError ? error.message : String(error)}`)
    process.exit(1)
  }
}
