import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// portona-keys against a real git repository with a bare "origin", and a
// fake `cf` that only records each call (its arguments, its stdin, and which
// escrow files origin/main held at that moment) and answers as told.
// Recipients come from age-keygen, and escrows are opened with the age
// binary, independently of Portona's own code.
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
const identity = (name: string, pq = true) => {
  const path = join(scratch, name)
  sh(["age-keygen", ...(pq ? [] : ["-pq=false"]), "-o", path])
  const recipient = sh(["age-keygen", "-y", path]).toString().trim()
  return { path, recipient, pub: `# ${name}\n${recipient}\n` }
}
const [alice, bob, stranger, carol] = ["alice", "bob", "stranger", "carol"].map((name) =>
  identity(name),
)
const team = `${alice.pub}${bob.pub}`

const CF = `#!/usr/bin/env bun
const argv = process.argv.slice(2)
const stdin = await Bun.stdin.text()
const fs = require("node:fs")
const ls = Bun.spawnSync(["git", "--git-dir", process.env.FAKE_ORIGIN, "ls-tree", "-r", "--name-only", "main", "--", "keys"])
const pushed = ls.stdout.toString().split("\\n").filter(Boolean)
const before = fs.readFileSync(process.env.FAKE_LOG, "utf8").split("\\n").filter(Boolean).length
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, stdin, pushed }) + "\\n")
if (argv[2] === "list") {
  // FAKE_SECRETS on the first list; FAKE_SECRETS_LATER, if set, after it.
  const later = before > 0 && process.env.FAKE_SECRETS_LATER !== undefined
  const names = (later ? process.env.FAKE_SECRETS_LATER : process.env.FAKE_SECRETS ?? "").split(",").filter(Boolean)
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
type Deployment = Awaited<ReturnType<typeof deployment>>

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

// Runs a portona-keys subcommand in the deployment, with the fake cf.
const run = async (
  d: Deployment,
  args: Array<string>,
  env: Record<string, string> = {},
  stdin?: string,
) => {
  const log = join(d.dir, "calls.jsonl")
  await Bun.write(log, "")
  const proc = Bun.spawn(["bun", bin, ...args], {
    cwd: d.repo,
    env: {
      ...process.env,
      ...GIT_ENV,
      PATH: `${join(d.dir, "fakes")}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_ORIGIN: d.origin,
      ...env,
    },
    stdin: stdin === undefined ? "ignore" : Bun.file(stdin),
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
const init = (d: Deployment, args: Array<string> = [], env: Record<string, string> = {}) =>
  run(d, ["init", "--mode", "staging", ...args], env)

const recover = (escrow: string, identityPath: string, check: boolean) =>
  Bun.spawnSync(["bun", bin, "recover", escrow, ...(check ? ["--check"] : [])], {
    stdin: Bun.file(identityPath),
    stdout: "pipe",
    stderr: "pipe",
  })
// Opens an escrow with plain age, as the docs tell a recipient to.
const ageOpen = (file: string, identityPath: string) =>
  JSON.parse(
    sh(["age", "-d", "-i", identityPath], {
      stdin: sh(["jq", "-r", ".age", file]),
    }).toString(),
  ) as Record<string, string>

const isWorkerSet = (call: Call) => call.argv.includes("bulk-edit")
const setOf = (call: Call) => JSON.parse(call.stdin) as Record<string, { text: string }>
const keyOf = (call: Call) => setOf(call).PORTONA_WRAPPING_KEY.text
// The key id, as the spec defines it: the first 16 hex digits of its SHA-256.
const idOf = (key: string) =>
  createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 16)

// Each test spawns git, bun and age; under a parallel suite they need more
// than the default 5 s.
setDefaultTimeout(30_000)

describe("portona-keys", () => {
  test("pushes the key's escrow to every recipient before the Worker gets it, and prints only its id", async () => {
    const d = await deployment(team)
    const { stdout, stderr, code, calls, pushed } = await init(d)
    expect(code).toBe(0)
    const set = calls.find(isWorkerSet)!
    expect(set.argv).toContain("portona-staging")
    expect(Object.keys(setOf(set))).toEqual(["PORTONA_WRAPPING_KEY"])
    const key = keyOf(set)
    expect(Buffer.from(key, "base64").length).toBe(32)
    const id = idOf(key)
    expect(stdout).toContain(id)
    // origin/main already held the escrow when the Worker's secret was set.
    const path = `keys/portona-staging-wrapping-${id}.json`
    expect(set.pushed).toEqual([path])
    expect(pushed).toEqual([path])

    // Each recipient's own identity opens it with plain age, to a record
    // naming where the key belongs.
    const file = join(d.repo, path)
    const escrow = (await Bun.file(file).json()) as { key_id: string; age: string }
    expect(escrow.key_id).toBe(id)
    for (const r of [alice, bob]) {
      expect(ageOpen(file, r.path)).toEqual({
        format: "portona-escrow/3",
        account: "acct0001",
        worker: "portona-staging",
        binding: "PORTONA_WRAPPING_KEY",
        key_id: id,
        key,
      })
    }
    // Encrypted only to post-quantum recipients: age refuses to open it
    // otherwise when told post-quantum is required.
    const pq = Bun.spawnSync(["age", "-d", "-i", alice.path], {
      stdin: sh(["jq", "-r", ".age", file]),
      env: { ...process.env, AGE_PQC_REQUIRED: "YES" },
    })
    expect(pq.exitCode).toBe(0)
    expect(stdout + stderr + JSON.stringify(escrow)).not.toContain(key)
    for (const call of calls) expect(call.argv.join(" ")).not.toContain(key)
  })

  test("recover opens the escrow with a recipient's identity, and with no other", async () => {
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

    // Relabelled for another Worker, it's refused, though age still opens it.
    const relabelled = join(d.dir, "relabelled.json")
    await Bun.write(
      relabelled,
      JSON.stringify({ ...(await Bun.file(file).json()), worker: "portona" }),
    )
    const moved = recover(relabelled, alice.path, false)
    expect(moved.exitCode).not.toBe(0)
    expect(moved.stdout.toString()).not.toContain(key)

    // On a terminal, the key isn't printed.
    const tty = Bun.spawnSync(
      ["script", "-qec", `bun ${bin} recover ${file} < ${alice.path}`, "/dev/null"],
      { stdout: "pipe", stderr: "pipe" },
    )
    expect(tty.exitCode).not.toBe(0)
    expect(tty.stdout.toString()).toContain("terminal")
    expect(tty.stdout.toString()).not.toContain(key)
  })

  test("never sets the Worker secret when a recipient isn't post-quantum or the list is wrong", async () => {
    const classic = identity("classic", false)
    const ssh = join(scratch, "ssh")
    sh(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", ssh])
    const runs = await Promise.all(
      (
        [
          [`${alice.pub}${classic.pub}`, []],
          [`${alice.pub}${await Bun.file(`${ssh}.pub`).text()}`, []],
          // A truncated post-quantum recipient.
          [`${alice.pub}${bob.recipient.slice(0, -10)}\n`, []],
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
      [await deployment(team), { FAKE_SECRETS: "PORTONA_WRAPPING_KEY" }],
      // Another init set a key after this one pushed its escrow.
      [await deployment(team), { FAKE_SECRETS_LATER: "PORTONA_WRAPPING_KEY" }],
    ] as const) {
      const { code, calls } = await init(d, [], env)
      expect(code).not.toBe(0)
      expect(calls.some(isWorkerSet)).toBe(false)
    }
  })

  test("rotate escrows the new key first, then sets it with the current key as the previous one", async () => {
    const d = await deployment(team)
    const first = await init(d)
    const current = keyOf(first.calls.find(isWorkerSet)!)
    const from = join(d.repo, first.pushed[0])
    sh(["git", "pull", "--quiet"], { cwd: d.repo })

    const live = { FAKE_SECRETS: "PORTONA_WRAPPING_KEY" }
    const { code, stdout, stderr, calls, pushed } = await run(
      d,
      ["rotate", "--mode", "staging", "--current", idOf(current), from],
      live,
      bob.path,
    )
    expect(code).toBe(0)
    const set = calls.find(isWorkerSet)!
    const next = setOf(set)
    expect(next.PORTONA_WRAPPING_KEY_PREVIOUS.text).toBe(current)
    const key = next.PORTONA_WRAPPING_KEY.text
    expect(key).not.toBe(current)
    const path = `keys/portona-staging-wrapping-${idOf(key)}.json`
    expect(set.pushed).toContain(path)
    expect(pushed).toEqual([...first.pushed, path].sort())
    expect(ageOpen(join(d.repo, path), alice.path).key).toBe(key)
    for (const k of [key, current]) {
      expect(stdout + stderr).not.toContain(k)
      for (const call of calls) expect(call.argv.join(" ")).not.toContain(k)
    }

    // Not mid-rotation, not without a key, not from another Worker's escrow
    // or one that isn't on origin, not from an escrow of a key the Keys view
    // doesn't show as live, and not without a recipient's identity.
    const other = join(d.dir, "other.json")
    await Bun.write(other, JSON.stringify({ ...(await Bun.file(from).json()), worker: "portona" }))
    sh(["git", "pull", "--quiet"], { cwd: d.repo })
    const was = idOf(current)
    const now = idOf(key)
    for (const [file, env, id, shown] of [
      [from, { FAKE_SECRETS: "PORTONA_WRAPPING_KEY,PORTONA_WRAPPING_KEY_PREVIOUS" }, bob.path, was],
      [from, {}, bob.path, was],
      [
        from,
        { FAKE_SECRETS_LATER: "PORTONA_WRAPPING_KEY,PORTONA_WRAPPING_KEY_PREVIOUS" },
        bob.path,
        was,
      ],
      [other, live, bob.path, was],
      // The escrow of the key before the live one.
      [from, live, bob.path, now],
      [from, live, stranger.path, was],
    ] as const) {
      const refused = await run(
        d,
        ["rotate", "--mode", "staging", "--current", shown, file],
        env,
        id,
      )
      expect(refused.code).not.toBe(0)
      expect(refused.calls.some(isWorkerSet)).toBe(false)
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
