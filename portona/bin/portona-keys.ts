#!/usr/bin/env bun
// Creates, rotates and recovers a deployment's wrapping key. Run init and
// rotate from the root of a clean checkout of the deployment repository.
//
//   portona-keys init --mode staging [--single-recipient]
//   op read "op://<vault>/<item>/identity" | portona-keys rotate --mode staging --current <key id> keys/<current>.json
//   op read "op://<vault>/<item>/identity" | portona-keys recover keys/<file>.json --check
//
// init needs only a cf login that can write Workers, and push access to the
// deployment repository: no password manager. In order, it:
// 1. refuses unless the checkout is clean and at origin/main, so the
//    recipients and config it reads are the reviewed ones;
// 2. reads the recipients from portona-recipients.pub on origin/main: the
//    team's age post-quantum recipients (age1pq1…), whose identities stay in
//    its password manager. Two or more, unless --single-recipient;
// 3. finds the mode's Worker and account in cloudflare.config.ts, and refuses
//    if the Worker already has PORTONA_WRAPPING_KEY;
// 4. generates 32 random bytes, encrypts them to every recipient, writes
//    keys/<worker>-wrapping-<key id>.json, commits only that file and pushes
//    it to origin/main. A rejected push (someone else pushed, perhaps another
//    init) stops it;
// 5. checks origin/main holds the same escrow, and that the Worker's secrets
//    haven't changed;
// 6. sets PORTONA_WRAPPING_KEY with `cf workers secrets bulk-edit`, which
//    deploys a new version.
// It prints only the key id. The key reaches cf on stdin, never on a command
// line, and cf's output is never relayed.
//
// rotate does the same, but starts from a Worker that has a wrapping key and
// no PORTONA_WRAPPING_KEY_PREVIOUS. --current is the key id the Worker's Keys
// view shows: cf lists secret names only, so that view is the one source of
// the live key's id. It first recovers the current key from its escrow, which
// must be the file committed on origin/main and name that id, with a
// recipient's identity read on stdin, then sets the new
// key as PORTONA_WRAPPING_KEY and the current one as
// PORTONA_WRAPPING_KEY_PREVIOUS in one edit. Re-wrap in the admin Keys view
// then moves every data key to the new key, after which the previous key is
// deleted.
//
// recover reads one recipient's age identity on stdin. With --check it prints
// only the key id, as a recovery drill; without, it writes the key to stdout,
// which must not be a terminal.
import { resolveAndParseConfig } from "@cloudflare/config"
import { Effect, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { realpathSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { keyIdOf } from "../src/crypto"
import { ESCROW_FORMAT, escrowTo, isEscrow, parseRecipients, recoverWith } from "../src/escrow"
import { Fail, main } from "./cli"

const BINDING = "PORTONA_WRAPPING_KEY"
const PREVIOUS = "PORTONA_WRAPPING_KEY_PREVIOUS"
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

const b64 = (raw: Uint8Array) => btoa(String.fromCharCode(...raw))
const idOf = (key: string) => keyIdOf(Uint8Array.from(atob(key), (c) => c.charCodeAt(0)))
const is32Bytes = (key: string) => {
  try {
    return atob(key).length === 32
  } catch {
    return false
  }
}

// Opens an escrow file with the identity on stdin, and checks the key is the
// one it names.
const open = async (file: string) => {
  const escrow: unknown = await Bun.file(file)
    .json()
    .catch(() => undefined)
  if (!isEscrow(escrow)) fail(`${file} is not a Portona escrow file (${ESCROW_FORMAT})`)
  const e = escrow as Parameters<typeof recoverWith>[0]
  if (e.binding !== BINDING) fail(`${file} escrows ${e.binding}, not ${BINDING}`)
  const { key, fingerprint } = await recoverWith(e, await Bun.stdin.text()).catch(failWith(""))
  if (!is32Bytes(key)) fail(`${file} holds no 32-byte key`)
  const id = await idOf(key)
  if (id !== e.key_id) fail(`${file} decrypted to key ${id}, not ${e.key_id}`)
  return { escrow: e, key, id, fingerprint }
}

const recover = async (file: string, check: boolean) => {
  if (!check && process.stdout.isTTY) {
    fail("the key would be printed to a terminal: pipe it, or use --check")
  }
  const { escrow, key, id, fingerprint } = await open(file)
  if (check) {
    await Bun.write(
      Bun.stdout,
      `ok ${id}: ${fingerprint} recovers ${escrow.binding} of ${escrow.worker}. Check the Worker's Keys view shows ${id}.\n`,
    )
  } else await Bun.write(Bun.stdout, key)
}

// Creates a wrapping key, escrows it and sets it on the mode's Worker. With
// `from`, the escrow of the Worker's current key, it rotates: the current key
// becomes PORTONA_WRAPPING_KEY_PREVIOUS.
const create = async (
  mode: string,
  singleRecipient: boolean,
  from?: { file: string; id: string },
) => {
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

  // 1. A clean checkout of origin/main: nothing local is trusted.
  const top = gitOrFail(["rev-parse", "--show-toplevel"], "run it from the deployment repository")
  if (realpathSync(top.trim()) !== realpathSync(root)) {
    fail("run it from the root of the deployment repository")
  }
  if (gitOrFail(["status", "--porcelain"], "couldn't read git status").trim() !== "") {
    fail("the checkout has local changes: only what's reviewed on origin/main is read")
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
      `${RECIPIENTS} isn't on origin/${BRANCH}: add the team's age post-quantum recipients, one per line`,
    )
  }
  const recipients = await parseRecipients(listed.stdout).catch(failWith(`${RECIPIENTS}: `))
  if (recipients.length < 2 && !singleRecipient) {
    fail(
      `${RECIPIENTS} has one recipient, so one lost identity loses this key: add a second, or pass --single-recipient`,
    )
  }

  // 3. The Worker, and for a rotation its current key.
  const { default: input } = (await import(
    pathToFileURL(join(root, "cloudflare.config.ts")).href
  )) as { default: unknown }
  const parsed = await resolveAndParseConfig(input, { mode, isPreview: false })
  if (!parsed.success) fail(`invalid cloudflare.config.ts\n${parsed.error.message}`)
  const worker = parsed.data!.worker?.name ?? fail("cloudflare.config.ts defines no worker")
  const account = parsed.data!.accountId ?? fail("cloudflare.config.ts sets no accountId")
  if (from) {
    // The reviewed escrow, byte for byte, never a stray or edited copy.
    const rel = relative(root, resolve(root, from.file))
    const reviewed = rel.startsWith("..") ? undefined : git(["show", `origin/${BRANCH}:${rel}`])
    if (
      !reviewed ||
      reviewed.code !== 0 ||
      reviewed.stdout !== (await Bun.file(from.file).text())
    ) {
      fail(`${from.file} isn't an escrow committed on origin/${BRANCH}`)
    }
  }
  const current = from ? await open(from.file) : undefined
  if (current && (current.escrow.worker !== worker || current.escrow.account !== account)) {
    fail(`${from!.file} escrows ${current.escrow.worker}'s key, not ${worker}'s`)
  }
  if (current && current.id !== from!.id) {
    fail(
      `${from!.file} escrows key ${current.id}, but ${worker}'s Keys view shows ${from!.id}: pass the escrow of the live key`,
    )
  }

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
  // The Worker must be where this command starts from: no key for init; a
  // key and no unfinished rotation for rotate. Fails closed: anything but a
  // readable list of names stops it.
  const checkWorker = async (when: string) => {
    const list = await cf(["workers", "secrets", "list", "--worker", worker, "--quiet"])
    if (list.code !== 0) fail(`couldn't list ${worker}'s secrets (cf exited ${list.code})`)
    const json = list.stdout.slice(list.stdout.indexOf("["), list.stdout.lastIndexOf("]") + 1)
    let names: Array<unknown> = []
    try {
      names = (JSON.parse(json) as Array<{ name: unknown }>).map((s) => s.name)
    } catch {
      fail(`couldn't read ${worker}'s secrets from cf's output`)
    }
    if (!current && names.includes(BINDING)) {
      fail(`${worker} ${when} has ${BINDING}; replacing it would strand every key it wraps`)
    }
    if (current && !names.includes(BINDING)) fail(`${worker} ${when} has no ${BINDING} to rotate`)
    if (current && names.includes(PREVIOUS)) {
      fail(
        `${worker} ${when} has ${PREVIOUS}: finish that rotation (Re-wrap, then delete ${PREVIOUS}) first`,
      )
    }
  }
  await checkWorker("already")

  // 4. The key, escrowed, committed and pushed.
  const key = b64(crypto.getRandomValues(new Uint8Array(32)))
  const id = await idOf(key)
  const escrow = await escrowTo(
    recipients,
    { format: ESCROW_FORMAT, account, worker, binding: BINDING, key_id: id },
    key,
    new Date().toISOString(),
  )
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

  // 5. Pushed means origin holds these exact bytes; and no one changed the
  // Worker's keys since.
  gitOrFail(["fetch", "--quiet", "origin", BRANCH], `couldn't fetch origin/${BRANCH}; ${unused}`)
  const pushed = git(["show", `origin/${BRANCH}:${path}`])
  if (pushed.code !== 0 || pushed.stdout !== text) {
    fail(`origin/${BRANCH} doesn't hold ${path} as written; ${unused}`)
  }
  await checkWorker(`now (it changed while this ran; ${unused})`)

  // 6. Only now does the Worker get it. cf's output isn't relayed: it could
  // echo what it was given.
  const secrets = {
    [BINDING]: { type: "secret_text", text: key },
    ...(current ? { [PREVIOUS]: { type: "secret_text", text: current.key } } : {}),
  }
  const set = await cf(
    ["workers", "secrets", "bulk-edit", "--worker", worker, "--secrets", "@/dev/stdin"],
    JSON.stringify(secrets),
  )
  if (set.code !== 0) {
    fail(
      [
        `cf exited ${set.code} setting ${Object.keys(secrets).join(" and ")} on ${worker}, which may still have changed.`,
        `Keep ${path}: it's pushed, and if the Worker's ${BINDING} is key ${id}, it's the only copy.`,
        `Check the Worker's Keys view, or: cf workers secrets list --worker ${worker}`,
      ].join("\n"),
    )
  }
  console.log(
    [
      current
        ? `${BINDING} ${id} set on ${worker}, with ${current.id} as ${PREVIOUS}.`
        : `${BINDING} ${id} set on ${worker}.`,
      `Escrowed to ${recipients.length} ${recipients.length === 1 ? "recipient" : "recipients"} in ${path}, pushed to origin/${BRANCH}.`,
      ...(current
        ? [
            `Next: Re-wrap in ${worker}'s Keys view until it reports none remaining, then: cf workers secrets delete ${PREVIOUS} --worker ${worker}`,
          ]
        : []),
      "Have each recipient run the recovery drill: portona-keys recover <file> --check",
    ].join("\n"),
  )
}

const modeFlag = Flag.String("mode").pipe(
  Flag.withDescription("The cloudflare.config.ts mode whose Worker gets the key"),
  Flag.withSchema(Schema.NonEmptyString),
)
const singleRecipientFlag = Flag.Boolean("single-recipient").pipe(
  Flag.withDescription("Allow a portona-recipients.pub with one recipient"),
  Flag.withDefault(false),
)

main(
  Command.make("portona-keys").pipe(
    Command.withDescription("Create, rotate and recover a deployment's wrapping key"),
    Command.withSubcommands([
      Command.make(
        "init",
        { mode: modeFlag, singleRecipient: singleRecipientFlag },
        ({ mode, singleRecipient }) => step(() => create(mode, singleRecipient)),
      ).pipe(Command.withDescription("Escrow a new wrapping key, then set it on the Worker")),
      Command.make(
        "rotate",
        {
          mode: modeFlag,
          singleRecipient: singleRecipientFlag,
          currentId: Flag.String("current").pipe(
            Flag.withDescription("The wrapping key id the Worker's Keys view shows as current"),
            Flag.withSchema(Schema.NonEmptyString),
          ),
          from: Argument.String("current.json").pipe(
            Argument.withDescription("The escrow of the Worker's current wrapping key"),
          ),
        },
        ({ mode, singleRecipient, currentId, from }) =>
          step(() => create(mode, singleRecipient, { file: from, id: currentId })),
      ).pipe(
        Command.withDescription(
          "Escrow a new wrapping key and set it, keeping the current one, recovered with an identity on stdin, as the previous key",
        ),
      ),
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
          "Open an escrow with a recipient's age identity, read on stdin; the key goes to stdout",
        ),
      ),
    ]),
  ),
)
