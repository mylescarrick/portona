import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { escrowTo, parseRecipients } from "../src/escrow"

// portona-keys against a real git repository with a bare "origin", and a
// fake `cf` that only records each call (its arguments, its stdin, and which
// escrow files origin/main held at that moment) and answers as told.
// Recipient keys come from ssh-keygen, and the escrow is checked with
// ssh-keygen and openssl, independently of Portona's own code.
const bin = join(import.meta.dir, "..", "bin", "portona-keys.ts")
const scratch = await mkdtemp(join(tmpdir(), "portona-keys-"))
afterAll(() => rm(scratch, { recursive: true, force: true }))

const GIT_ENV = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}
const sh = (argv: Array<string>, opts: { stdin?: Uint8Array | string; cwd?: string } = {}) => {
  const result = Bun.spawnSync(argv, {
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    env: { ...process.env, ...GIT_ENV },
    stdin: opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin),
  })
  if (result.exitCode !== 0)
    throw new Error(`${argv.join(" ")} failed: ${result.stderr.toString()}`)
  return result.stdout
}
const keyPair = async (name: string, type: "rsa" | "ed25519", bits?: number, format = "PKCS8") => {
  const path = join(scratch, name)
  sh([
    "ssh-keygen",
    "-q",
    "-t",
    type,
    ...(bits ? ["-b", String(bits)] : []),
    "-m",
    format,
    "-N",
    "",
    "-C",
    name,
    "-f",
    path,
  ])
  return {
    path,
    pub: await Bun.file(`${path}.pub`).text(),
    // OpenSSH's own fingerprint, the expected value.
    fingerprint: sh(["ssh-keygen", "-lf", `${path}.pub`])
      .toString()
      .split(" ")[1],
  }
}
const [alice, bob, stranger, carol] = await Promise.all([
  keyPair("alice", "rsa", 3072),
  keyPair("bob", "rsa", 3072),
  keyPair("stranger", "rsa", 3072),
  // PKCS#1 (BEGIN RSA PRIVATE KEY), which `op read` can also return.
  keyPair("carol", "rsa", 3072, "PEM"),
])
const team = `# The team\n${alice.pub}${bob.pub}`

// Alice's key with its modulus padded by a zero byte: the same number, but
// not OpenSSH's encoding, so its fingerprint isn't Alice's.
const padded = (() => {
  const [type, data, comment] = alice.pub.trim().split(" ")
  const wire = Buffer.from(data, "base64")
  const fields: Array<Buffer> = []
  for (let at = 0; at < wire.length; at += 4 + wire.readUInt32BE(at)) {
    fields.push(wire.subarray(at + 4, at + 4 + wire.readUInt32BE(at)))
  }
  fields[2] = Buffer.concat([Buffer.of(0), fields[2]])
  const out = Buffer.concat(fields.flatMap((f) => [Buffer.alloc(4), f]))
  let at = 0
  for (const f of fields) {
    out.writeUInt32BE(f.length, at)
    at += 4 + f.length
  }
  return `${type} ${out.toString("base64")} ${comment}\n`
})()

const CF = `#!/usr/bin/env bun
const argv = process.argv.slice(2)
const stdin = await Bun.stdin.text()
const fs = require("node:fs")
const ls = Bun.spawnSync(["git", "--git-dir", process.env.FAKE_ORIGIN, "ls-tree", "-r", "--name-only", "main", "--", "keys"])
const pushed = ls.stdout.toString().split("\\n").filter(Boolean)
const before = fs.readFileSync(process.env.FAKE_LOG, "utf8").split("\\n").filter(Boolean).length
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, stdin, pushed }) + "\\n")
if (argv[2] === "list") {
  const has = process.env.FAKE_EXISTING || (process.env.FAKE_EXISTING_LATER && before > 0)
  const names = ["BROKER_MASTER_KEY", ...(has ? ["PORTONA_WRAPPING_KEY"] : [])]
  console.log("cf 1.0.0")
  console.log(JSON.stringify(names.map((name) => ({ name, type: "secret_text" }))))
} else if (process.env.FAKE_FAIL_SET) {
  // A failing cf that echoes what it was given.
  console.log(stdin)
  console.error(stdin)
  process.exit(1)
} else console.log("{}")
`

type Call = { argv: Array<string>; stdin: string; pushed: Array<string> }

// A deployment repository with its recipients committed and pushed.
const deployment = async (recipients: string | undefined) => {
  const dir = await mkdtemp(join(scratch, "deploy-"))
  const origin = join(dir, "origin.git")
  const repo = join(dir, "repo")
  await mkdir(repo)
  sh(["git", "init", "--quiet", "--bare", "-b", "main", origin])
  sh(["git", "init", "--quiet", "-b", "main"], { cwd: repo })
  sh(["git", "remote", "add", "origin", origin], { cwd: repo })
  await Bun.write(
    join(repo, "cloudflare.config.ts"),
    `export default ({ mode }: { mode: string }) => ({
  accountId: "acct0001",
  worker: { name: mode === "staging" ? "portona-staging" : "portona", compatibilityDate: "2026-11-23" },
})\n`,
  )
  if (recipients !== undefined) await Bun.write(join(repo, "portona-recipients.pub"), recipients)
  sh(["git", "add", "."], { cwd: repo })
  sh(["git", "commit", "--quiet", "-m", "init"], { cwd: repo })
  sh(["git", "push", "--quiet", "-u", "origin", "main"], { cwd: repo })
  await Bun.write(join(dir, "fakes", "cf"), CF)
  await chmod(join(dir, "fakes", "cf"), 0o755)
  return { dir, origin, repo }
}

const init = async (
  d: Awaited<ReturnType<typeof deployment>>,
  args: Array<string> = [],
  env: Record<string, string> = {},
) => {
  const log = join(d.dir, "calls.jsonl")
  await Bun.write(log, "")
  const proc = Bun.spawn(["bun", bin, "init", "--mode", "staging", ...args], {
    cwd: d.repo,
    env: {
      ...process.env,
      ...GIT_ENV,
      PATH: `${join(d.dir, "fakes")}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_ORIGIN: d.origin,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const calls = (await Bun.file(log).text())
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Call)
  const pushed = sh([
    "git",
    "--git-dir",
    d.origin,
    "ls-tree",
    "-r",
    "--name-only",
    "main",
    "--",
    "keys",
  ])
    .toString()
    .split("\n")
    .filter(Boolean)
  return { stdout, stderr, code, calls, pushed }
}

const recover = (escrow: string, privateKey: string, check: boolean) =>
  Bun.spawnSync(["bun", bin, "recover", escrow, ...(check ? ["--check"] : [])], {
    stdin: Bun.file(privateKey),
    stdout: "pipe",
    stderr: "pipe",
  })

const isWorkerSet = (call: Call) => call.argv.includes("bulk-edit")
const keyOf = (call: Call) =>
  (JSON.parse(call.stdin) as Record<string, { text: string }>).PORTONA_WRAPPING_KEY.text
// The key id, as the spec defines it: the first 16 hex digits of its SHA-256.
const idOf = (key: string) =>
  createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 16)

type EscrowFile = {
  format: string
  account: string
  worker: string
  binding: string
  key_id: string
  recipients: Array<{ fingerprint: string; ciphertext: string }>
}

// Each test spawns git, bun and openssl; under a parallel suite they need more
// than the default 5 s.
setDefaultTimeout(30_000)

describe("portona-keys", () => {
  test("pushes the key's escrow to every recipient before the Worker gets it, and prints only its id", async () => {
    const d = await deployment(team)
    const { stdout, stderr, code, calls, pushed } = await init(d)
    expect(code).toBe(0)
    const set = calls.find(isWorkerSet)!
    expect(set.argv).toContain("portona-staging")
    const key = keyOf(set)
    expect(Buffer.from(key, "base64").length).toBe(32)
    const id = idOf(key)
    expect(stdout).toContain(id)
    // origin/main already held the escrow when the Worker's secret was set.
    const path = `keys/portona-staging-wrapping-${id}.json`
    expect(set.pushed).toEqual([path])
    expect(pushed).toEqual([path])

    // Each recipient's own private key opens it with plain openssl, given
    // the label that binds it to its account, Worker, binding and key id.
    const escrow = (await Bun.file(join(d.repo, path)).json()) as EscrowFile
    expect(escrow.key_id).toBe(id)
    expect(escrow.recipients.map((r) => r.fingerprint)).toEqual([
      alice.fingerprint,
      bob.fingerprint,
    ])
    const label = Buffer.from(
      ["portona-escrow/2", "acct0001", "portona-staging", "PORTONA_WRAPPING_KEY", id].join("\n"),
    ).toString("hex")
    for (const [recipient, entry] of [alice, bob].map(
      (r, i) => [r, escrow.recipients[i]] as const,
    )) {
      const opened = sh(
        [
          "openssl",
          "pkeyutl",
          "-decrypt",
          "-inkey",
          recipient.path,
          "-pkeyopt",
          "rsa_padding_mode:oaep",
          "-pkeyopt",
          "rsa_oaep_md:sha256",
          "-pkeyopt",
          "rsa_mgf1_md:sha256",
          "-pkeyopt",
          `rsa_oaep_label:${label}`,
        ],
        { stdin: Buffer.from(entry.ciphertext, "base64") },
      )
      expect(Buffer.from(opened).toString("base64")).toBe(key)
    }
    expect(stdout + stderr + JSON.stringify(escrow)).not.toContain(key)
    for (const call of calls) expect(call.argv.join(" ")).not.toContain(key)
  })

  test("recover opens the escrow with a recipient's private key, and with no other", async () => {
    const d = await deployment(`${alice.pub}${carol.pub}`)
    const { calls, pushed } = await init(d)
    const key = keyOf(calls.find(isWorkerSet)!)
    const file = join(d.repo, pushed[0])

    const drill = recover(file, carol.path, true)
    expect(drill.stdout.toString()).toContain(`ok ${idOf(key)}`)
    expect(drill.stdout.toString() + drill.stderr.toString()).not.toContain(key)

    const piped = recover(file, alice.path, false)
    expect(piped.exitCode).toBe(0)
    expect(piped.stdout.toString()).toBe(key)

    const refused = recover(file, stranger.path, true)
    expect(refused.exitCode).not.toBe(0)
    expect(refused.stderr.toString()).toContain("is not a recipient")

    // Relabelled for another Worker, the ciphertext no longer opens.
    const relabelled = join(d.dir, "relabelled.json")
    await Bun.write(
      relabelled,
      JSON.stringify({ ...(await Bun.file(file).json()), worker: "portona" }),
    )
    const moved = recover(relabelled, alice.path, true)
    expect(moved.exitCode).not.toBe(0)
    expect(moved.stdout.toString()).not.toContain("ok")

    // On a terminal, the key isn't printed.
    const tty = Bun.spawnSync(
      ["script", "-qec", `bun ${bin} recover ${file} < ${alice.path}`, "/dev/null"],
      { stdout: "pipe", stderr: "pipe" },
    )
    expect(tty.exitCode).not.toBe(0)
    expect(tty.stdout.toString()).toContain("terminal")
    expect(tty.stdout.toString()).not.toContain(key)
  })

  test("recover still opens a v0.6.1 escrow, which has no label", async () => {
    const raw = crypto.getRandomValues(new Uint8Array(32))
    const key = Buffer.from(raw).toString("base64")
    const file = join(scratch, "v061.json")
    await Bun.write(
      file,
      JSON.stringify({
        format: "portona-escrow/1",
        worker: "portona-staging",
        binding: "PORTONA_WRAPPING_KEY",
        key_id: idOf(key),
        created_at: "2026-11-30T08:57:53.156Z",
        recipients: await escrowTo(await parseRecipients(alice.pub), raw, undefined),
      }),
    )
    const piped = recover(file, alice.path, false)
    expect(piped.stdout.toString()).toBe(key)
  })

  test("never sets the Worker secret when a recipient can't receive the key", async () => {
    const [weak, near, ed] = await Promise.all([
      keyPair("weak", "rsa", 2048),
      // ssh-keygen makes a 3070-bit key for -b 3071: just under the minimum.
      keyPair("near", "rsa", 3071),
      keyPair("ed", "ed25519"),
    ])
    const runs = await Promise.all(
      (
        [
          [`${alice.pub}${weak.pub}`, []],
          [`${alice.pub}${near.pub}`, []],
          [`${alice.pub}${ed.pub}`, []],
          [`${bob.pub}${padded}`, []],
          [`${alice.pub}${alice.pub}`, []],
          [alice.pub, []],
          ["# nobody\n", ["--single-recipient"]],
          [undefined, ["--single-recipient"]],
        ] as const
      ).map(async ([recipients, args]) => init(await deployment(recipients), [...args])),
    )
    for (const { code, calls, pushed } of runs) {
      expect(code).not.toBe(0)
      expect(calls.some(isWorkerSet)).toBe(false)
      expect(pushed).toEqual([])
    }
    // One recipient works only when asked for.
    const single = await init(await deployment(alice.pub), ["--single-recipient"])
    expect(single.code).toBe(0)
  })

  test("never sets the Worker secret from an unreviewed checkout, or once another key exists", async () => {
    // A local, uncommitted recipient.
    const dirty = await deployment(team)
    await Bun.write(join(dirty.repo, "portona-recipients.pub"), `${team}${stranger.pub}`)
    // A local commit that isn't on origin/main.
    const ahead = await deployment(team)
    await Bun.write(join(ahead.repo, "portona-recipients.pub"), `${team}${stranger.pub}`)
    sh(["git", "commit", "--quiet", "-am", "add a reader"], { cwd: ahead.repo })
    // origin rejects the push, as it would one based on a stale main.
    const rejected = await deployment(team)
    await Bun.write(join(rejected.origin, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n")
    await chmod(join(rejected.origin, "hooks", "pre-receive"), 0o755)

    for (const [d, env] of [
      [dirty, {}],
      [ahead, {}],
      [rejected, {}],
      [await deployment(team), { FAKE_EXISTING: "1" }],
      // Another init set a key after this one pushed its escrow.
      [await deployment(team), { FAKE_EXISTING_LATER: "1" }],
    ] as const) {
      const { code, calls } = await init(d, [], env)
      expect(code).not.toBe(0)
      expect(calls.some(isWorkerSet)).toBe(false)
    }
  })

  test("keeps the pushed escrow, and relays nothing, when cf fails to set the key", async () => {
    const d = await deployment(team)
    const { code, stdout, stderr, calls, pushed } = await init(d, [], { FAKE_FAIL_SET: "1" })
    expect(code).not.toBe(0)
    const key = keyOf(calls.find(isWorkerSet)!)
    expect(stdout + stderr).not.toContain(key)
    expect(pushed).toEqual([`keys/portona-staging-wrapping-${idOf(key)}.json`])
    expect(stderr).toContain("Keep")
  })
})
