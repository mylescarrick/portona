import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// portona-keys against a fake `cf`, which only records each call (its
// arguments, its stdin, and which escrow files exist at that moment) and
// answers as told. Recipient keys come from ssh-keygen, and the escrow is
// checked with ssh-keygen and openssl, independently of Portona's own code.
const bin = join(import.meta.dir, "..", "bin", "portona-keys.ts")
const scratch = await mkdtemp(join(tmpdir(), "portona-keys-"))
afterAll(() => rm(scratch, { recursive: true, force: true }))

const sh = (argv: Array<string>, stdin?: Uint8Array | string) => {
  const result = Bun.spawnSync(argv, { stdin: stdin === undefined ? "ignore" : Buffer.from(stdin) })
  if (result.exitCode !== 0) throw new Error(`${argv[0]} failed: ${result.stderr.toString()}`)
  return result.stdout
}
const sshKey = (name: string, type: "rsa" | "ed25519", bits?: number) => {
  const path = join(scratch, name)
  sh([
    "ssh-keygen",
    "-q",
    "-t",
    type,
    ...(bits ? ["-b", String(bits)] : []),
    "-m",
    "PKCS8",
    "-N",
    "",
    "-C",
    name,
    "-f",
    path,
  ])
  return {
    path,
    pub: Bun.file(`${path}.pub`).text(),
    // OpenSSH's own fingerprint, the expected value.
    fingerprint: sh(["ssh-keygen", "-lf", `${path}.pub`])
      .toString()
      .split(" ")[1],
  }
}
const [alice, bob, stranger] = [
  sshKey("alice", "rsa", 3072),
  sshKey("bob", "rsa", 3072),
  sshKey("stranger", "rsa", 3072),
]

const CF = `#!/usr/bin/env bun
const argv = process.argv.slice(2)
const stdin = await Bun.stdin.text()
const fs = require("node:fs")
const escrows = fs.existsSync(process.env.FAKE_KEYS) ? fs.readdirSync(process.env.FAKE_KEYS) : []
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, stdin, escrows }) + "\\n")
if (argv[2] === "list") {
  const names = ["BROKER_MASTER_KEY", ...(process.env.FAKE_EXISTING ? ["PORTONA_WRAPPING_KEY"] : [])]
  console.log(JSON.stringify(names.map((name) => ({ name, type: "secret_text" }))))
} else console.log("{}")
`

type Call = { argv: Array<string>; stdin: string; escrows: Array<string> }

const init = async (recipients: string | undefined, env: Record<string, string> = {}) => {
  const dir = await mkdtemp(join(scratch, "deploy-"))
  await Bun.write(
    join(dir, "cloudflare.config.ts"),
    `export default ({ mode }: { mode: string }) => ({
  accountId: "acct0001",
  worker: { name: mode === "staging" ? "portona-staging" : "portona", compatibilityDate: "2026-11-23" },
})`,
  )
  if (recipients !== undefined) await Bun.write(join(dir, "portona-recipients.pub"), recipients)
  await Bun.write(join(dir, "fakes", "cf"), CF)
  await chmod(join(dir, "fakes", "cf"), 0o755)
  const log = join(dir, "calls.jsonl")
  await Bun.write(log, "")
  const proc = Bun.spawn(["bun", bin, "init", "--mode", "staging"], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${join(dir, "fakes")}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_KEYS: join(dir, "keys"),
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
  const escrows = (await readdir(join(dir, "keys")).catch(() => [])).map((f) =>
    join(dir, "keys", f),
  )
  return { stdout, stderr, code, calls, escrows }
}

const recover = (escrow: string, privateKey: string, check: boolean) =>
  Bun.spawnSync(["bun", bin, "recover", escrow, ...(check ? ["--check"] : [])], {
    stdin: Bun.file(privateKey),
    stdout: "pipe",
    stderr: "pipe",
  })

const isWorkerSet = (call: Call) => call.argv.includes("bulk-edit")
const both = `# The team\n${await alice.pub}\n${await bob.pub}\n`

describe("portona-keys", () => {
  test("escrows the key to every recipient before the Worker gets it, and prints only its id", async () => {
    const { stdout, stderr, code, calls, escrows } = await init(both)
    expect(code).toBe(0)
    expect(calls.map((c) => c.argv.slice(0, 3).join(" "))).toEqual([
      "workers secrets list",
      "workers secrets bulk-edit",
    ])
    expect(calls[1].argv).toContain("portona-staging")
    // The escrow existed when the Worker's secret was set.
    expect(escrows).toHaveLength(1)
    expect(calls[1].escrows).toEqual([escrows[0].split("/").pop()!])

    const set = JSON.parse(calls[1].stdin) as Record<string, { type: string; text: string }>
    const key = set.PORTONA_WRAPPING_KEY.text
    const raw = Buffer.from(key, "base64")
    expect(raw.length).toBe(32)
    // The key id, as the spec defines it: the first 16 hex digits of its SHA-256.
    const id = createHash("sha256").update(raw).digest("hex").slice(0, 16)
    expect(stdout).toContain(id)
    expect(escrows[0]).toEndWith(`portona-staging-wrapping-${id}.json`)

    // Each recipient's own private key opens it with plain openssl.
    const escrow = (await Bun.file(escrows[0]).json()) as {
      key_id: string
      recipients: Array<{ fingerprint: string; ciphertext: string }>
    }
    expect(escrow.key_id).toBe(id)
    expect(escrow.recipients.map((r) => r.fingerprint)).toEqual([
      alice.fingerprint,
      bob.fingerprint,
    ])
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
        ],
        Buffer.from(entry.ciphertext, "base64"),
      )
      expect(Buffer.from(opened).toString("base64")).toBe(key)
    }
    expect(stdout + stderr + (await Bun.file(escrows[0]).text())).not.toContain(key)
    for (const call of calls) expect(call.argv.join(" ")).not.toContain(key)
  })

  test("recover opens the escrow with a recipient's private key, and with no other", async () => {
    const { calls, escrows } = await init(both)
    const key = (JSON.parse(calls[1].stdin) as Record<string, { text: string }>)
      .PORTONA_WRAPPING_KEY.text
    const id = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 16)

    const drill = recover(escrows[0], bob.path, true)
    expect(drill.exitCode).toBe(0)
    expect(drill.stdout.toString()).toContain(`ok ${id}`)
    expect(drill.stdout.toString() + drill.stderr.toString()).not.toContain(key)

    const piped = recover(escrows[0], alice.path, false)
    expect(piped.exitCode).toBe(0)
    expect(piped.stdout.toString()).toBe(key)

    const refused = recover(escrows[0], stranger.path, true)
    expect(refused.exitCode).not.toBe(0)
    expect(refused.stderr.toString()).toContain("is not a recipient")
  })

  test("never sets the Worker secret when a recipient can't receive the key", async () => {
    const weak = sshKey("weak", "rsa", 2048)
    const ed = sshKey("ed", "ed25519")
    for (const recipients of [
      `${await alice.pub}${await weak.pub}`,
      `${await ed.pub}`,
      "# nobody\n",
      undefined,
    ]) {
      const { code, calls, escrows } = await init(recipients)
      expect(code).not.toBe(0)
      expect(calls.some(isWorkerSet)).toBe(false)
      expect(escrows).toEqual([])
    }
  })

  test("refuses to replace a wrapping key the Worker already has", async () => {
    const { code, calls, escrows } = await init(both, { FAKE_EXISTING: "1" })
    expect(code).not.toBe(0)
    expect(calls.some(isWorkerSet)).toBe(false)
    expect(escrows).toEqual([])
  })
})
