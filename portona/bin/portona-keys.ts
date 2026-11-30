#!/usr/bin/env bun
// Creates a deployment's wrapping key, run from the deployment repository:
//
//   portona-keys init --mode staging --vault "Portona"
//
// The key exists only in memory until 1Password holds it. In order, it:
// 1. finds the mode's Worker and account in cloudflare.config.ts, and refuses
//    if the Worker already has PORTONA_WRAPPING_KEY;
// 2. generates 32 random bytes and saves them to 1Password with `op`, in an
//    item titled with the Worker and the key's id;
// 3. reads the item back and stops unless it holds the same key;
// 4. sets PORTONA_WRAPPING_KEY on the Worker with `cf workers secrets
//    bulk-edit`, which deploys a new version.
// It prints only the key id. The key reaches `op` and `cf` on stdin, never on a
// command line. Needs `op` signed in, and a cf login that can write Workers.
import { resolveAndParseConfig } from "@cloudflare/config"
import { Effect } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { importMasterKey } from "../src/crypto"

const BINDING = "PORTONA_WRAPPING_KEY"

const fail = (message: string): never => {
  console.error(`portona-keys: ${message}`)
  process.exit(1)
}

const { values, positionals } = parseArgs({
  options: { mode: { type: "string" }, vault: { type: "string" } },
  allowPositionals: true,
})
if (positionals[0] !== "init" || positionals.length !== 1 || !values.mode || !values.vault) {
  console.error("usage: portona-keys init --mode <mode> --vault <1Password vault>")
  process.exit(64)
}
const vault = values.vault

const root = process.cwd()
const { default: input } = (await import(
  pathToFileURL(join(root, "cloudflare.config.ts")).href
)) as { default: unknown }
const parsed = await resolveAndParseConfig(input, { mode: values.mode, isPreview: false })
if (!parsed.success) fail(`invalid cloudflare.config.ts\n${parsed.error.message}`)
const worker = parsed.data!.worker?.name ?? fail("cloudflare.config.ts defines no worker")
const account = parsed.data!.accountId ?? fail("cloudflare.config.ts sets no accountId")

// cf from the deployment's own install, run from the home directory: it
// evaluates the nearest cloudflare.config.ts even for account commands.
const cfPath =
  Bun.which("cf", { PATH: `${join(root, "node_modules", ".bin")}:${process.env.PATH}` }) ??
  fail("cf is not installed")
const { CLOUDFLARE_API_TOKEN: _token, ...env } = process.env
const run = async (argv: Array<string>, stdin?: string) => {
  const proc = Bun.spawn(argv, {
    cwd: homedir(),
    env: { ...env, CLOUDFLARE_ACCOUNT_ID: account },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}

const existing = await run([cfPath, "workers", "secrets", "list", "--worker", worker])
if (existing.code !== 0) fail(`couldn't list ${worker}'s secrets\n${existing.stderr}`)
if (existing.stdout.includes(`"${BINDING}"`)) {
  fail(`${worker} already has ${BINDING}; replacing it would strand every key it wraps`)
}

const raw = crypto.getRandomValues(new Uint8Array(32))
const key = btoa(String.fromCharCode(...raw))
const { id } = await Effect.runPromise(importMasterKey(key))
const title = `Portona wrapping key ${worker} ${id}`

const item = {
  title,
  category: "PASSWORD",
  fields: [
    { id: "password", type: "CONCEALED", purpose: "PASSWORD", label: "password", value: key },
    {
      id: "notesPlain",
      type: "STRING",
      purpose: "NOTES",
      label: "notesPlain",
      value: `${BINDING} of the ${worker} Worker (account ${account}), key id ${id}. Without it, the secrets of every environment it wraps can't be recovered. Keep it for as long as any backup needs it.`,
    },
  ],
}
const created = await run(
  ["op", "item", "create", "--vault", vault, "--format", "json", "-"],
  JSON.stringify(item),
)
if (created.code !== 0)
  fail(`1Password didn't save the key, so ${worker} is unchanged\n${created.stderr}`)
const itemId =
  (JSON.parse(created.stdout) as { id?: string }).id ?? fail("1Password returned no item id")

const saved = await run([
  "op",
  "item",
  "get",
  itemId,
  "--vault",
  vault,
  "--fields",
  "label=password",
  "--reveal",
])
if (saved.code !== 0 || saved.stdout.trim() !== key) {
  fail(
    `1Password's copy of "${title}" doesn't match, so ${worker} is unchanged. Delete that item and run again.`,
  )
}

const secrets = { [BINDING]: { type: "secret_text", text: key } }
const set = await run(
  [cfPath, "workers", "secrets", "bulk-edit", "--worker", worker, "--secrets", "@/dev/stdin"],
  JSON.stringify(secrets),
)
if (set.code !== 0) {
  fail(
    `couldn't set ${BINDING} on ${worker}. Delete "${title}" from 1Password before running again, which makes a new key\n${set.stderr}`,
  )
}
console.log(`${BINDING} ${id} set on ${worker}, and saved in 1Password (${vault}) as "${title}"`)
