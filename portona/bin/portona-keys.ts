#!/usr/bin/env bun
// Creates and recovers a deployment's wrapping key. Run from the deployment
// repository.
//
//   portona-keys init --mode staging
//   op read "op://<vault>/<item>/private key" | portona-keys recover keys/<file>.json --check
//
// init needs only a cf login that can write Workers: no password manager.
// In order, it:
// 1. finds the mode's Worker and account in cloudflare.config.ts, and refuses
//    if the Worker already has PORTONA_WRAPPING_KEY;
// 2. reads the recipients from portona-recipients.pub: the team's RSA SSH
//    public keys, whose private keys stay in its password manager;
// 3. generates 32 random bytes and writes them, encrypted to every
//    recipient, to keys/<worker>-wrapping-<key id>.json, which the deployment
//    commits;
// 4. sets PORTONA_WRAPPING_KEY on the Worker with `cf workers secrets
//    bulk-edit`, which deploys a new version.
// It prints only the key id. The key reaches cf on stdin, never on a command
// line.
//
// recover reads one recipient's PKCS#8 private key on stdin. With --check it
// prints only the key id, as a recovery drill; without, it writes the key to
// stdout, which must not be a terminal.
import { resolveAndParseConfig } from "@cloudflare/config"
import { Effect } from "effect"
import { mkdir, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { importMasterKey } from "../src/crypto"
import { ESCROW_FORMAT, escrowTo, parseRecipients, recoverWith, type Escrow } from "../src/escrow"

const BINDING = "PORTONA_WRAPPING_KEY"

const fail = (message: string): never => {
  console.error(`portona-keys: ${message}`)
  process.exit(1)
}
const usage = () => {
  console.error(
    [
      "usage: portona-keys init --mode <mode> [--recipients portona-recipients.pub]",
      "       portona-keys recover <escrow.json> [--check] < private-key.pem",
    ].join("\n"),
  )
  process.exit(64)
}

const { values, positionals } = parseArgs({
  options: {
    mode: { type: "string" },
    recipients: { type: "string", default: "portona-recipients.pub" },
    check: { type: "boolean", default: false },
  },
  allowPositionals: true,
})
const root = process.cwd()

if (positionals[0] === "recover") {
  const [, file] = positionals
  if (!file || positionals.length !== 2) usage()
  if (!values.check && process.stdout.isTTY) {
    fail("the key would be printed to a terminal: pipe it, or use --check")
  }
  const json = (await Bun.file(file).json()) as { format?: unknown }
  if (json.format !== ESCROW_FORMAT) fail(`${file} is not a ${ESCROW_FORMAT} file`)
  const escrow = json as Escrow
  const { raw, fingerprint } = await recoverWith(escrow, await Bun.stdin.text()).catch(
    (error: unknown) => fail(String(error instanceof Error ? error.message : error)),
  )
  const key = btoa(String.fromCharCode(...raw))
  const { id } = await Effect.runPromise(importMasterKey(key))
  if (id !== escrow.key_id) fail(`${file} decrypted to key ${id}, not ${escrow.key_id}`)
  if (values.check)
    console.log(`ok ${id}: ${fingerprint} recovers ${escrow.binding} of ${escrow.worker}`)
  else process.stdout.write(key)
  process.exit(0)
}

if (positionals[0] !== "init" || positionals.length !== 1 || !values.mode) usage()

const { default: input } = (await import(
  pathToFileURL(join(root, "cloudflare.config.ts")).href
)) as { default: unknown }
const parsed = await resolveAndParseConfig(input, { mode: values.mode!, isPreview: false })
if (!parsed.success) fail(`invalid cloudflare.config.ts\n${parsed.error.message}`)
const worker = parsed.data!.worker?.name ?? fail("cloudflare.config.ts defines no worker")
const account = parsed.data!.accountId ?? fail("cloudflare.config.ts sets no accountId")

const recipientsFile = Bun.file(join(root, values.recipients))
if (!(await recipientsFile.exists())) {
  fail(`${values.recipients} is missing: add the team's RSA SSH public keys, one per line`)
}
const recipients = await parseRecipients(await recipientsFile.text()).catch((error: unknown) =>
  fail(`${values.recipients}: ${error instanceof Error ? error.message : String(error)}`),
)

// cf from the deployment's own install, run from the home directory: it
// evaluates the nearest cloudflare.config.ts even for account commands.
const cfPath =
  Bun.which("cf", { PATH: `${join(root, "node_modules", ".bin")}:${process.env.PATH}` }) ??
  fail("cf is not installed")
const { CLOUDFLARE_API_TOKEN: _token, ...env } = process.env
const cf = async (argv: Array<string>, stdin?: string) => {
  const proc = Bun.spawn([cfPath, ...argv], {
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

const existing = await cf(["workers", "secrets", "list", "--worker", worker])
if (existing.code !== 0) fail(`couldn't list ${worker}'s secrets\n${existing.stderr}`)
if (existing.stdout.includes(`"${BINDING}"`)) {
  fail(`${worker} already has ${BINDING}; replacing it would strand every key it wraps`)
}

const raw = crypto.getRandomValues(new Uint8Array(32))
const key = btoa(String.fromCharCode(...raw))
const { id } = await Effect.runPromise(importMasterKey(key))

const escrow: Escrow = {
  format: ESCROW_FORMAT,
  worker,
  binding: BINDING,
  key_id: id,
  created_at: new Date().toISOString(),
  recipients: await escrowTo(recipients, raw),
}
const path = join("keys", `${worker}-wrapping-${id}.json`)
await mkdir(join(root, "keys"), { recursive: true })
// "wx": never overwrite an escrow, even of a key that was never set.
await writeFile(join(root, path), `${JSON.stringify(escrow, null, 2)}\n`, { flag: "wx" }).catch(
  (error: unknown) => fail(`couldn't write ${path}, so ${worker} is unchanged\n${String(error)}`),
)

const set = await cf(
  ["workers", "secrets", "bulk-edit", "--worker", worker, "--secrets", "@/dev/stdin"],
  JSON.stringify({ [BINDING]: { type: "secret_text", text: key } }),
)
if (set.code !== 0) {
  fail(`couldn't set ${BINDING} on ${worker}; delete ${path} before running again\n${set.stderr}`)
}
console.log(
  [
    `${BINDING} ${id} set on ${worker}.`,
    `Escrowed to ${recipients.length} ${recipients.length === 1 ? "recipient" : "recipients"} in ${path}: commit it now.`,
  ].join("\n"),
)
