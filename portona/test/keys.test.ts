import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// portona-keys init against fake `op` and `cf` programs. The fakes only record
// each call (its arguments and stdin) and answer as told; they never decide
// what the test checks.
const bin = join(import.meta.dir, "..", "bin", "portona-keys.ts")

const recorder = (answer: string) => `#!/usr/bin/env bun
const argv = process.argv.slice(2)
const stdin = await Bun.stdin.text()
require("node:fs").appendFileSync(\`\${process.env.FAKE_LOG}/calls.jsonl\`, JSON.stringify({ tool: process.argv[1].split("/").pop(), argv, stdin }) + "\\n")
${answer}
`

const OP = recorder(`
const mode = process.env.FAKE_OP
const saved = \`\${process.env.FAKE_LOG}/../op-item.json\`
if (argv[1] === "create") {
  if (mode === "create-fails") process.exit(1)
  await Bun.write(saved, stdin)
  console.log(JSON.stringify({ id: "item0001" }))
} else if (argv[1] === "get") {
  const item = await Bun.file(saved).json()
  console.log(mode === "mismatch" ? "c29tZXRoaW5nIGVsc2U=" : item.fields[0].value)
}
`)

const CF = recorder(`
if (argv[2] === "list") {
  const names = ["BROKER_MASTER_KEY", ...(process.env.FAKE_EXISTING ? ["PORTONA_WRAPPING_KEY"] : [])]
  console.log(JSON.stringify(names.map((name) => ({ name, type: "secret_text" }))))
} else console.log("{}")
`)

type Call = { tool: string; argv: Array<string>; stdin: string }

const init = async (env: Record<string, string> = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "portona-keys-"))
  try {
    await Bun.write(
      join(dir, "cloudflare.config.ts"),
      `export default ({ mode }: { mode: string }) => ({
  accountId: "acct0001",
  worker: { name: mode === "staging" ? "portona-staging" : "portona", compatibilityDate: "2026-11-23" },
})`,
    )
    for (const [name, script] of [
      ["op", OP],
      ["cf", CF],
    ] as const) {
      await Bun.write(join(dir, "fakes", name), script)
      await chmod(join(dir, "fakes", name), 0o755)
    }
    const log = join(dir, "log")
    await Bun.write(join(log, ".keep"), "")
    const proc = Bun.spawn(["bun", bin, "init", "--mode", "staging", "--vault", "Ops"], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${join(dir, "fakes")}:${process.env.PATH}`,
        FAKE_LOG: log,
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
    const lines = (await Bun.file(join(log, "calls.jsonl")).text()).split("\n").filter(Boolean)
    const calls = lines.map((line) => JSON.parse(line) as Call)
    return { stdout, stderr, code, calls }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const step = (call: Call) => `${call.tool} ${call.argv.slice(0, 3).join(" ")}`
const isWorkerSet = (call: Call) => call.tool === "cf" && call.argv.includes("bulk-edit")

describe("portona-keys init", () => {
  test("saves the key to 1Password and reads it back before the Worker gets it, printing only its id", async () => {
    const { stdout, stderr, code, calls } = await init()
    expect(code).toBe(0)
    expect(calls.map(step)).toEqual([
      "cf workers secrets list",
      "op item create --vault",
      "op item get item0001",
      "cf workers secrets bulk-edit",
    ])
    // Each tool targets the staging Worker, in the configured account.
    expect(calls[0].argv).toContain("portona-staging")
    expect(calls[3].argv).toContain("portona-staging")

    const saved = (JSON.parse(calls[1].stdin) as { fields: Array<{ value: string }> }).fields[0]
      .value
    const set = JSON.parse(calls[3].stdin) as Record<string, { type: string; text: string }>
    expect(set).toEqual({ PORTONA_WRAPPING_KEY: { type: "secret_text", text: saved } })
    const raw = Buffer.from(saved, "base64")
    expect(raw.length).toBe(32)
    // The key id, as the spec defines it: the first 16 hex digits of the
    // key's SHA-256.
    const id = createHash("sha256").update(raw).digest("hex").slice(0, 16)
    expect(stdout).toContain(id)
    expect(stdout + stderr).not.toContain(saved)
    for (const call of calls) expect(call.argv.join(" ")).not.toContain(saved)
  })

  test("never sets the Worker secret unless 1Password returns the same key", async () => {
    for (const mode of ["create-fails", "mismatch"]) {
      const { code, stderr, calls } = await init({ FAKE_OP: mode })
      expect(code).not.toBe(0)
      expect(stderr).toContain("portona-staging is unchanged")
      expect(calls.some(isWorkerSet)).toBe(false)
    }
  })

  test("refuses to replace a wrapping key the Worker already has", async () => {
    const { code, calls } = await init({ FAKE_EXISTING: "1" })
    expect(code).not.toBe(0)
    expect(calls.map(step)).toEqual(["cf workers secrets list"])
  })
})
