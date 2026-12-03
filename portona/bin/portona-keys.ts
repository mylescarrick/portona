#!/usr/bin/env bun
// Creates and recovers a deployment's wrapping key. Run from the root of a
// clean checkout of the deployment repository.
//
//   portona-keys init --mode staging [--single-recipient]
//   op read "op://<vault>/<item>/private key" | portona-keys recover keys/<file>.json --check
//
// init needs only a cf login that can write Workers, and push access to the
// deployment repository: no password manager. In order, it:
// 1. refuses unless the checkout is clean and at origin/main, so the
//    recipients and config it reads are the reviewed ones;
// 2. reads the recipients from portona-recipients.pub on origin/main: the
//    team's RSA SSH public keys, whose private keys stay in its password
//    manager. Two or more, unless --single-recipient;
// 3. finds the mode's Worker and account in cloudflare.config.ts, and refuses
//    if the Worker already has PORTONA_WRAPPING_KEY;
// 4. generates 32 random bytes, encrypts them to every recipient, writes
//    keys/<worker>-wrapping-<key id>.json, commits only that file and pushes
//    it to origin/main. A rejected push (someone else pushed, perhaps another
//    init) stops it;
// 5. checks origin/main holds the same escrow, and that the Worker still has
//    no wrapping key;
// 6. sets PORTONA_WRAPPING_KEY with `cf workers secrets bulk-edit`, which
//    deploys a new version.
// It prints only the key id. The key reaches cf on stdin, never on a command
// line, and cf's output is never relayed.
//
// recover reads one recipient's unencrypted RSA private key on stdin. With
// --check it prints only the key id, as a recovery drill; without, it writes
// the key to stdout, which must not be a terminal.
import { resolveAndParseConfig } from "@cloudflare/config"
import { Effect, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { realpathSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { importMasterKey } from "../src/crypto"
import {
  ESCROW_FORMAT,
  escrowTo,
  isEscrow,
  labelOf,
  parseRecipients,
  recoverWith,
  type Escrow,
} from "../src/escrow"
import { Fail, main } from "./cli"

const BINDING = "PORTONA_WRAPPING_KEY"
const RECIPIENTS = "portona-recipients.pub"
const BRANCH = "main"

// Stops the command: main prints `portona-keys: <message>` and exits 1.
const fail = (message: string): never => {
  throw new Fail({ message })
}
const failWith = (prefix: string) => (error: unknown) =>
  fail(`${prefix}${error instanceof Error ? error.message : String(error)}`)
// Runs a step written with fail(), turning anything it throws into a Fail.
const step = (run: () => Promise<void>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => (error instanceof Fail ? error : new Fail({ message: String(error) })),
  })

const recover = async (file: string, check: boolean) => {
  if (!check && process.stdout.isTTY) {
    fail("the key would be printed to a terminal: pipe it, or use --check")
  }
  const escrow: unknown = await Bun.file(file).json()
  if (!isEscrow(escrow)) fail(`${file} is not a Portona escrow file`)
  const { raw, fingerprint } = await recoverWith(escrow as Escrow, await Bun.stdin.text()).catch(
    failWith(""),
  )
  const key = btoa(String.fromCharCode(...raw))
  const { id } = await Effect.runPromise(importMasterKey(key))
  const { key_id, binding, worker } = escrow as Escrow
  if (id !== key_id) fail(`${file} decrypted to key ${id}, not ${key_id}`)
  if (check) {
    await Bun.write(
      Bun.stdout,
      `ok ${id}: ${fingerprint} recovers ${binding} of ${worker}. Check the Worker's Keys view shows ${id}.\n`,
    )
  } else await Bun.write(Bun.stdout, key)
}

const init = async (mode: string, singleRecipient: boolean) => {
  const root = process.cwd()
  const git = (args: Array<string>) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
    return {
      code: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    }
  }
  const gitOrFail = (args: Array<string>, what: string) => {
    const result = git(args)
    if (result.code !== 0) fail(`${what}\n${result.stderr.trim()}`)
    return result.stdout
  }

  // 1. A clean checkout of origin/main: init trusts nothing local.
  const top = gitOrFail(["rev-parse", "--show-toplevel"], "run it from the deployment repository")
  if (realpathSync(top.trim()) !== realpathSync(root)) {
    fail("run it from the root of the deployment repository")
  }
  if (gitOrFail(["status", "--porcelain"], "couldn't read git status").trim() !== "") {
    fail("the checkout has local changes: init reads only what's reviewed on origin/main")
  }
  gitOrFail(["fetch", "--quiet", "origin", BRANCH], `couldn't fetch origin/${BRANCH}`)
  const head = gitOrFail(["rev-parse", "HEAD"], "couldn't read HEAD").trim()
  const upstream = gitOrFail(["rev-parse", `origin/${BRANCH}`], `couldn't read origin/${BRANCH}`)
  if (head !== upstream.trim())
    fail(`check out origin/${BRANCH} exactly: HEAD is ${head.slice(0, 7)}`)

  // 2. The recipients, as reviewed.
  const listed = git(["show", `origin/${BRANCH}:${RECIPIENTS}`])
  if (listed.code !== 0) {
    fail(
      `${RECIPIENTS} isn't on origin/${BRANCH}: add the team's RSA SSH public keys, one per line`,
    )
  }
  const recipients = await parseRecipients(listed.stdout).catch(failWith(`${RECIPIENTS}: `))
  if (recipients.length < 2 && !singleRecipient) {
    fail(
      `${RECIPIENTS} has one recipient, so one lost key loses this one: add a second, or pass --single-recipient`,
    )
  }

  // 3. The Worker, which must not have a wrapping key yet.
  const { default: input } = (await import(
    pathToFileURL(join(root, "cloudflare.config.ts")).href
  )) as { default: unknown }
  const parsed = await resolveAndParseConfig(input, { mode, isPreview: false })
  if (!parsed.success) fail(`invalid cloudflare.config.ts\n${parsed.error.message}`)
  const worker = parsed.data!.worker?.name ?? fail("cloudflare.config.ts defines no worker")
  const account = parsed.data!.accountId ?? fail("cloudflare.config.ts sets no accountId")

  // cf from the deployment's own install, run from the home directory: it
  // evaluates the nearest cloudflare.config.ts even for account commands.
  const cfPath =
    Bun.which("cf", { PATH: `${join(root, "node_modules", ".bin")}:${process.env.PATH}` }) ??
    fail("cf is not installed")
  const { CLOUDFLARE_API_TOKEN: _token, ...env } = process.env
  const cf = async (argv: Array<string>, stdin?: string) => {
    const proc = Bun.spawn([cfPath, ...argv], {
      cwd: homedir(),
      env: { ...env, CLOUDFLARE_ACCOUNT_ID: account, CF_QUIET: "1" },
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return { stdout, code }
  }
  // Fails closed: anything but a readable list of names stops init.
  const hasWrappingKey = async () => {
    const list = await cf(["workers", "secrets", "list", "--worker", worker, "--quiet"])
    if (list.code !== 0) fail(`couldn't list ${worker}'s secrets (cf exited ${list.code})`)
    const json = list.stdout.slice(list.stdout.indexOf("["), list.stdout.lastIndexOf("]") + 1)
    let names: Array<unknown> = []
    try {
      names = (JSON.parse(json) as Array<{ name: unknown }>).map((s) => s.name)
    } catch {
      fail(`couldn't read ${worker}'s secrets from cf's output`)
    }
    return names.includes(BINDING)
  }
  if (await hasWrappingKey()) {
    fail(`${worker} already has ${BINDING}; replacing it would strand every key it wraps`)
  }

  // 4. The key, escrowed, committed and pushed.
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const key = btoa(String.fromCharCode(...raw))
  const { id } = await Effect.runPromise(importMasterKey(key))
  const meta = { format: ESCROW_FORMAT, account, worker, binding: BINDING, key_id: id } as const
  const escrow: Escrow = {
    ...meta,
    created_at: new Date().toISOString(),
    recipients: await escrowTo(recipients, raw, labelOf(meta)),
  }
  const path = `keys/${worker}-wrapping-${id}.json`
  const text = `${JSON.stringify(escrow, null, 2)}\n`
  await mkdir(join(root, "keys"), { recursive: true })
  // "wx": never overwrite an escrow.
  await writeFile(join(root, path), text, { flag: "wx" }).catch((error: unknown) =>
    fail(`couldn't write ${path}, so ${worker} is unchanged\n${String(error)}`),
  )
  const unused = `${worker} is unchanged, and ${path} escrows a key that was never used`
  gitOrFail(["add", "--", path], `couldn't stage ${path}; ${unused}`)
  gitOrFail(
    ["commit", "--quiet", "-m", `Escrow ${worker}'s wrapping key ${id}`, "--", path],
    `couldn't commit ${path}; ${unused}`,
  )
  gitOrFail(
    ["push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`],
    `couldn't push ${path} to origin/${BRANCH}; ${unused}`,
  )

  // 5. Pushed means origin holds these exact bytes; and no one set a key since.
  gitOrFail(["fetch", "--quiet", "origin", BRANCH], `couldn't fetch origin/${BRANCH}; ${unused}`)
  const pushed = git(["show", `origin/${BRANCH}:${path}`])
  if (pushed.code !== 0 || pushed.stdout !== text) {
    fail(`origin/${BRANCH} doesn't hold ${path} as written; ${unused}`)
  }
  if (await hasWrappingKey()) {
    fail(`${worker} got a ${BINDING} while this ran; leave it, and its escrow. ${unused}`)
  }

  // 6. Only now does the Worker get it. cf's output isn't relayed: it could
  // echo what it was given.
  const set = await cf(
    ["workers", "secrets", "bulk-edit", "--worker", worker, "--secrets", "@/dev/stdin"],
    JSON.stringify({ [BINDING]: { type: "secret_text", text: key } }),
  )
  if (set.code !== 0) {
    fail(
      [
        `cf exited ${set.code} setting ${BINDING} on ${worker}, which may still have it.`,
        `Keep ${path}: it's pushed, and if the Worker has a ${BINDING}, it's key ${id}.`,
        `Check with: cf workers secrets list --worker ${worker}`,
      ].join("\n"),
    )
  }
  console.log(
    [
      `${BINDING} ${id} set on ${worker}.`,
      `Escrowed to ${recipients.length} ${recipients.length === 1 ? "recipient" : "recipients"} in ${path}, pushed to origin/${BRANCH}.`,
      "Have each recipient run the recovery drill: portona-keys recover <file> --check",
    ].join("\n"),
  )
}

main(
  Command.make("portona-keys").pipe(
    Command.withDescription("Create and recover a deployment's wrapping key"),
    Command.withSubcommands([
      Command.make(
        "init",
        {
          mode: Flag.String("mode").pipe(
            Flag.withDescription("The cloudflare.config.ts mode whose Worker gets the key"),
            Flag.withSchema(Schema.NonEmptyString),
          ),
          singleRecipient: Flag.Boolean("single-recipient").pipe(
            Flag.withDescription("Allow a portona-recipients.pub with one recipient"),
            Flag.withDefault(false),
          ),
        },
        ({ mode, singleRecipient }) => step(() => init(mode, singleRecipient)),
      ).pipe(Command.withDescription("Escrow a new wrapping key, then set it on the Worker")),
      Command.make(
        "recover",
        {
          file: Argument.String("escrow.json").pipe(Argument.withDescription("The key's escrow")),
          check: Flag.Boolean("check").pipe(
            Flag.withDescription("Print only the key id, as a recovery drill"),
            Flag.withDefault(false),
          ),
        },
        ({ file, check }) => step(() => recover(file, check)),
      ).pipe(
        Command.withDescription(
          "Open an escrow with a recipient's private key, read on stdin; the key goes to stdout",
        ),
      ),
    ]),
  ),
)
