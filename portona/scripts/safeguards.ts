#!/usr/bin/env bun
// Breaks each listed safeguard on purpose, in a disposable copy of the
// workspace, and checks that the one test named for it fails, in the test
// itself rather than in an import, build or setup step.
// It looks for tests that would give false confidence; it is not a register of
// every rule. See the testing-portona skill, references/safeguards.md.
//
//   bun run safeguards                 the entries that need no Worker build
//   bun run safeguards --worker        also the entries that rebuild the Worker
//   bun run safeguards --only <id,id>  just these entries
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"

type Safeguard = {
  // Stable label, used with --only.
  readonly id: string
  // The promise the safeguard keeps.
  readonly rule: string
  // Path in portona/, the exact text to break (it must appear exactly once),
  // and what to put in its place.
  readonly file: string
  readonly find: string
  readonly replace: string
  // The one test that must fail, on its own checks: its file and a
  // substring of its name.
  readonly test: readonly [file: string, name: string]
  // True when the test runs the built Worker, so each mutation rebuilds it.
  readonly worker?: boolean
}

export const SAFEGUARDS: ReadonlyArray<Safeguard> = [
  {
    id: "policy-claims",
    rule: "A token must match every claim its bundle's policy pins",
    file: "src/policies.ts",
    find: ".find(([name, value]) => claims[name] !== value)",
    replace: '.find(([name, value]) => name !== "project_id" && claims[name] !== value)',
    test: ["test/exchange.test.ts", "the wrong project_id"],
  },
  {
    id: "policy-issuer",
    rule: "A policy admits only tokens from its own issuer",
    file: "src/policies.ts",
    find: "principal.issuer !== claims.issuer",
    replace: "false",
    test: ["test/exchange.test.ts", "refuses a token from another issuer than the policy's"],
  },
  {
    id: "alg-allowlist",
    rule: "Only RS256 signatures are accepted, whatever the key set allows",
    file: "src/token.ts",
    find: 'algorithms: ["RS256"],',
    replace: "",
    test: ["test/exchange.test.ts", "RS512 from a published key that names no algorithm"],
  },
  {
    id: "jti-before-policy",
    rule: "Every verified token is used up, even when its policy refuses it",
    file: "src/exchange.ts",
    find: `  yield* claimJti(replayKey(claims), claims.exp + CLOCK_SKEW_SECONDS)

  const access = yield* Access
  const environment = environmentFor(access, input.environment)
  if (!environment) return yield* new Refused({ reason: "unknown_bundle" })
  const grantIds = yield* allowedBy(
    access.grants,
    input.environment,
    claims,
    input.names,
    yield* Clock.currentTimeMillis,
  )
`,
    replace: `  const access = yield* Access
  const environment = environmentFor(access, input.environment)
  if (!environment) return yield* new Refused({ reason: "unknown_bundle" })
  const grantIds = yield* allowedBy(
    access.grants,
    input.environment,
    claims,
    input.names,
    yield* Clock.currentTimeMillis,
  )
  yield* claimJti(replayKey(claims), claims.exp + CLOCK_SKEW_SECONDS)
`,
    test: ["test/exchange.test.ts", "a token its policy refuses is used up"],
  },
  {
    id: "jti-retention",
    rule: "A used jti is kept until no clock could still accept its token",
    file: "src/exchange.ts",
    find: "claimJti(replayKey(claims), claims.exp + CLOCK_SKEW_SECONDS)",
    replace: "claimJti(replayKey(claims), claims.exp)",
    test: ["test/exchange.test.ts", "keeps a used jti through the clock skew"],
  },
  {
    id: "audit-before-grant",
    rule: "No secrets are returned unless the grant's audit row was written",
    file: "src/exchange.ts",
    find: 'yield* audit(input, claims, "ok", Object.keys(secrets), grantIds)',
    replace:
      'yield* Effect.catchCause(audit(input, claims, "ok", Object.keys(secrets), grantIds), () => Effect.void)',
    test: ["test/exchange.test.ts", "grants nothing when the audit write fails"],
  },
  {
    id: "admin-allowlist",
    rule: "Only allowlisted addresses reach the admin page and API",
    file: "src/access.ts",
    find: "if (!config.emails.includes(email))",
    replace: "if (!email)",
    test: ["test/admin.test.ts", "refuses an address off the allowlist"],
  },
  {
    id: "ciphertext-binding",
    rule: "A ciphertext decrypts only in the row it was written for",
    file: "src/crypto.ts",
    find: "encoder.encode(`${ref.bundle}\\0${ref.name}\\0${ref.version}`)",
    replace: 'encoder.encode("")',
    test: ["test/exchange.test.ts", "a ciphertext copied into another row fails to decrypt"],
  },
  {
    id: "reencrypt-cas",
    rule: "Re-encryption never overwrites a secret replaced while it ran",
    file: "src/store.ts",
    find: "and version = ? and key_id = ? and iv = ?`",
    replace: "and version = ? and key_id = ? and ? is not null`",
    test: ["test/store.test.ts", "a secret deleted and recreated during re-encryption"],
  },
  {
    id: "previous-key",
    rule: "During a rotation, rows on the previous key still decrypt, also after a restore",
    file: "src/crypto.ts",
    find: "[keys.current, keys.previous].find(",
    replace: "[keys.current].find(",
    test: ["test/backup.test.ts", "a backup restores into an empty database and decrypts"],
  },
  {
    id: "environment-isolation",
    rule: "A grant to one environment never admits a token to another",
    file: "src/policies.ts",
    find: "grants.filter((g) => g.environment === environment)",
    replace: "grants.filter((g) => g.environment !== undefined)",
    test: ["test/exchange.test.ts", "a grant to one environment never reaches another"],
  },
  {
    id: "name-allowlist",
    rule: "Every name requested must be granted, or the whole request is refused",
    file: "src/policies.ts",
    find: "!active.some((g) => covers(g, name))",
    replace: "!active.some((g) => covers(g, names[0]))",
    test: ["test/exchange.test.ts", "refuses the whole request when one name is not granted"],
  },
  {
    id: "names-only",
    rule: "An exchange returns only the names requested, never the rest of the environment",
    file: "src/exchange.ts",
    find: "loadBundle(input.environment, input.names, environment.id ?? undefined)",
    replace: "loadBundle(input.environment, undefined, environment.id ?? undefined)",
    test: ["test/exchange.test.ts", "returns only the names asked for"],
  },
  {
    id: "narrowed-grant",
    rule: "A grant narrowed to some names never admits the whole environment",
    file: "src/policies.ts",
    find: "active.filter((g) => !g.names)",
    replace: "active",
    test: ["test/exchange.test.ts", "never widens narrowed grants to the whole environment"],
  },
  {
    id: "grant-expiry",
    rule: "An expired grant admits nothing",
    file: "src/policies.ts",
    find: "Date.parse(g.expires) > nowMs",
    replace: "Date.parse(g.expires) > nowMs / 1000",
    test: ["test/exchange.test.ts", "an expired grant admits nothing"],
  },
  {
    id: "both-bindings",
    rule: "A name can't be in both bindings, so moving it to PORTONA_ACCESS drops its wide policy",
    file: "src/policies.ts",
    find: "if (both.length > 0) {",
    replace: "if (false) {",
    test: ["test/config.test.ts", "a name in both PORTONA_POLICIES and PORTONA_ACCESS is refused"],
  },
  {
    id: "ledger-renamed",
    rule: "A configuration can't move an environment's ID to another name, taking its secrets",
    file: "src/ledger.ts",
    find: 'if (byId && byId.name !== name) return { kind: "renamed", ledger: byId }',
    replace: "",
    test: ["test/ledger.test.ts", "refuses a configuration that renames an environment"],
  },
  {
    id: "ledger-recreated",
    rule: "A name recreated under a new ID doesn't inherit the old ID's secrets",
    file: "src/exchange.ts",
    find: "if (conflict) {",
    replace: 'if (conflict && conflict.kind !== "recreated") {',
    test: ["test/ledger.test.ts", "recreates a name under a new ID"],
  },
  {
    id: "restore-retired",
    rule: "A restore never brings back secrets of a name retired since they were written",
    file: "src/backup.ts",
    find: "and retired_at > ?)",
    replace: "and retired_at < ?)",
    test: [
      "test/ledger.test.ts",
      "a restore skips secrets, data keys and copies of a name retired",
    ],
  },
  {
    id: "restore-retired-id",
    rule: "A restore never brings back data keys or copies of an environment ID since retired",
    file: "src/backup.ts",
    find: "where id = ? and retired_at is not null)",
    replace: "where id = ? and retired_at is null and 0)",
    test: [
      "test/ledger.test.ts",
      "a restore skips secrets, data keys and copies of a name retired",
    ],
  },
  {
    id: "restore-copy-key",
    rule: "A restore brings back a copy only beside the data key it was encrypted with",
    file: "src/backup.ts",
    find: "and wrapping_key_id = ? and iv = unhex(?) and wrapped = unhex(?))",
    replace: "and ? is not null and unhex(?) is not null and unhex(?) is not null)",
    test: ["test/backup.test.ts", "an in-place restore keeps no copy whose data key"],
  },
  {
    id: "verify-keyed",
    rule: "A verify digest can't be computed without the wrapping key, so it never stands in for a value",
    file: "src/verify.ts",
    find: `crypto.subtle.sign(
      "HMAC",
      key,`,
    replace: 'crypto.subtle.digest("SHA-256",',
    test: ["test/verify.test.ts", "verify reports each row and its copy by a keyed digest"],
  },
  {
    id: "verify-copy-agrees",
    rule: "Verify reports a copy that decrypts to another value than its row as differing",
    file: "src/verify.ts",
    find: "value.value !== copyValue",
    replace: "false",
    test: ["test/verify.test.ts", "verify reports each row and its copy by a keyed digest"],
  },
  {
    id: "wrapping-key-escrowed",
    rule: "A wrapping key reaches the Worker only once every recipient can open its escrow",
    file: "bin/portona-keys.ts",
    find: "recipients: await escrowTo(recipients, raw, labelOf(meta)),",
    replace: "recipients: await escrowTo(recipients.slice(0, 1), raw, labelOf(meta)),",
    test: [
      "test/keys.test.ts",
      "pushes the key's escrow to every recipient before the Worker gets it",
    ],
  },
  {
    id: "escrow-pushed-first",
    rule: "A wrapping key reaches the Worker only once origin holds its escrow",
    file: "bin/portona-keys.ts",
    find: 'gitOrFail(\n    ["push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`],',
    replace: 'gitOrFail(\n    ["status"],',
    test: [
      "test/keys.test.ts",
      "pushes the key's escrow to every recipient before the Worker gets it",
    ],
  },
  {
    id: "escrow-reviewed-checkout",
    rule: "portona-keys init runs only from a checkout at origin/main",
    file: "bin/portona-keys.ts",
    find: "if (head !== upstream.trim())",
    replace: "if (false)",
    test: ["test/keys.test.ts", "never sets the Worker secret from an unreviewed checkout"],
  },
  {
    id: "escrow-recheck-before-set",
    rule: "portona-keys init never replaces a wrapping key set while it ran",
    file: "bin/portona-keys.ts",
    find: "if (await hasWrappingKey()) {\n    fail(`${worker} got a",
    replace: "if (false) {\n    fail(`${worker} got a",
    test: ["test/keys.test.ts", "or once another key exists"],
  },
  {
    id: "escrow-two-recipients",
    rule: "A wrapping key has two recipients unless one is explicitly allowed",
    file: "bin/portona-keys.ts",
    find: "if (recipients.length < 2 && ",
    replace: "if (recipients.length < 1 && ",
    test: [
      "test/keys.test.ts",
      "never sets the Worker secret when a recipient can't receive the key",
    ],
  },
  {
    id: "escrow-recipient-strength",
    rule: "An escrow recipient's RSA key has at least 3072 bits",
    file: "src/escrow.ts",
    find: "if (bits < MIN_RSA_BITS) {",
    replace: "if (bits < 2048) {",
    test: [
      "test/keys.test.ts",
      "never sets the Worker secret when a recipient can't receive the key",
    ],
  },
  {
    id: "escrow-canonical-key",
    rule: "An escrow recipient's key is OpenSSH's own encoding, so its fingerprint is the private key's",
    file: "src/escrow.ts",
    find: "if (fields.length !== 3 || !equal(wireOf(e, n), wire)) {",
    replace: "if (fields.length !== 3) {",
    test: [
      "test/keys.test.ts",
      "never sets the Worker secret when a recipient can't receive the key",
    ],
  },
  {
    id: "escrow-label",
    rule: "An escrow opens only for the account, Worker, binding and key id it names",
    file: "src/escrow.ts",
    find: "e.format === LEGACY_FORMAT\n    ? undefined",
    replace: "true\n    ? undefined",
    test: [
      "test/keys.test.ts",
      "recover opens the escrow with a recipient's private key, and with no other",
    ],
  },
  {
    id: "dual-write-applied",
    rule: "A data-keyed copy is written only when its legacy write applied, so the two never diverge",
    file: "src/store.ts",
    find: "from secrets s where s.bundle = ? and s.name = ? and changes() > 0",
    replace: "from secrets s where s.bundle = ? and s.name = ?",
    test: ["test/datakeys.test.ts", "loses its version race"],
  },
  {
    id: "data-key-ledger",
    rule: "A data key is created only for an ID the ledger holds live under that name",
    file: "src/store.ts",
    find: "where exists (select 1 from environments where id = ? and name = ? and retired_at is null)`",
    replace: "where ? is not null or ? is not null`",
    test: ["test/datakeys.test.ts", "the ledger doesn't hold live under that name"],
  },
  {
    id: "wrap-binding",
    rule: "A wrapped data key unwraps only in its own deployment, environment and version",
    file: "src/crypto.ts",
    find: "portona/dek/1\\0${wrapping.audience}\\0${environmentId}",
    replace: "portona/dek/1\\0${environmentId}",
    test: ["test/crypto.test.ts", "a wrapped data key unwraps only"],
  },
  {
    id: "backfill-cas",
    rule: "The backfill never overwrites a write that lands while it copies",
    file: "src/store.ts",
    find: "from secrets s where s.bundle = ? and s.name = ? and s.version = ? and s.iv = ?",
    replace: "from secrets s where s.bundle = ? and s.name = ? and ? is not null and ? is not null",
    test: ["test/datakeys.test.ts", "never overwrites a write that lands while it copies"],
  },
  {
    id: "copy-of-row",
    rule: "An exchange reads a data-keyed copy only while it is a copy of the current legacy row",
    file: "src/store.ts",
    find: "and v.version = s.version and v.legacy_iv = s.iv\n       left join data_keys",
    replace: "\n       left join data_keys",
    test: ["test/datakeys.test.ts", "a value comes from its copy only while the copy is of"],
  },
  {
    id: "exchange-wrapping-optional",
    rule: "A wrapping key that fails to load never stops exchanges",
    file: "src/http.ts",
    find: "ManagedRuntime.make(optionalWrapping(env).pipe(",
    replace: "ManagedRuntime.make(wrappingFor(env).pipe(",
    test: ["test/http.test.ts", "a wrapping key that fails to load"],
  },
  {
    id: "maintenance-cron",
    rule: "In maintenance the daily cron writes nothing, so a recovery's backup and ledger survive",
    file: "src/server.ts",
    find: "if (inMaintenance(env)) {",
    replace: "if (inMaintenance(env) && false) {",
    test: ["test/worker.test.ts", "in maintenance, the daily cron writes nothing"],
    worker: true,
  },
  {
    id: "public-paths",
    rule: "Only the exact public paths skip the Access check",
    file: "src/server.ts",
    find: "if (PUBLIC_PATHS.has(pathname))",
    replace: "if (PUBLIC_PATHS.has(pathname.toLowerCase()))",
    test: ["test/worker.test.ts", "every path outside the public ones needs Access"],
    worker: true,
  },
  {
    id: "stack-worker-protected",
    rule: "No deploy can delete or replace the Worker, which holds the keys",
    file: "src/stack.ts",
    find: "    }).pipe(RemovalPolicy.protect())\n    return { url",
    replace: "    })\n    return { url",
    test: ["test/stack.test.ts", "protects it, the database and the backups"],
  },
  {
    id: "stack-admin-path",
    rule: "Cloudflare Access covers /admin only, so the exchange stays public",
    file: "src/stack.ts",
    find: "domain: `${admin.host}/admin`,",
    replace: "domain: admin.host,",
    test: ["test/stack.test.ts", "protects it, the database and the backups"],
  },
  {
    id: "stack-maintenance",
    rule: "A stage declared in maintenance deploys with PORTONA_MAINTENANCE on",
    file: "src/stack.ts",
    find: '...(props.maintenance && { PORTONA_MAINTENANCE: "on" }),',
    replace: "",
    test: ["test/stack.test.ts", "binds maintenance only when asked"],
  },
  {
    id: "ui-value-redacted",
    rule: "The admin page holds a typed secret value only as a Redacted, never in its state as text",
    file: "ui/forms.ts",
    find: "SecretMessage.UpdatedValue({ value: Redacted.make(value) })",
    replace: "SecretMessage.UpdatedValue({ value: value as never })",
    test: ["test/ui.test.ts", "holds and hands on the value only as a Redacted"],
  },
]

type Outcome = "caught" | "SURVIVED" | "stale" | "baseline" | "error" | "timeout"

const TIMEOUT_MS = 180_000
const repo = join(import.meta.dir, "../..")

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// Runs one test by name in `ws` and reports how it went.
const runTest = async (ws: string, [file, name]: Safeguard["test"]) => {
  const proc = Bun.spawn([process.execPath, "test", file, "-t", escape(name)], {
    cwd: join(ws, "portona"),
    env: { ...process.env, CF_QUIET: "1" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => proc.kill(), TIMEOUT_MS)
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  clearTimeout(timer)
  const output = stdout + stderr
  const count = (label: string) => Number(new RegExp(`^ *(\\d+) ${label}$`, "m").exec(output)?.[1])
  return {
    timedOut: proc.signalCode !== null,
    pass: count("pass"),
    fail: count("fail"),
    // The named test itself failed, rather than an import, build or setup
    // error outside it, which Bun counts as an error.
    failedInTest:
      code !== 0 &&
      output.split("\n").some((line) => line.startsWith("(fail) ") && line.includes(name)) &&
      !(count("errors?") > 0) &&
      !output.includes("Unhandled error"),
    output,
  }
}

// A copy of the workspace to break: the sources are copied, dependencies are
// linked read-only, and the Worker build and Vite's cache stay inside the copy.
const workspace = async () => {
  const ws = await mkdtemp(join(tmpdir(), "portona-safeguards-"))
  for (const file of ["package.json", "bun.lock", "bunfig.toml"]) {
    await cp(join(repo, file), join(ws, file))
  }
  await symlink(join(repo, "node_modules"), join(ws, "node_modules"))
  const pkg = join(repo, "portona")
  for (const entry of await readdir(pkg)) {
    if ([".cloudflare", "dist", "node_modules"].includes(entry) || entry.endsWith(".tgz")) continue
    await cp(join(pkg, entry), join(ws, "portona", entry), { recursive: true })
  }
  await mkdir(join(ws, "portona/node_modules"))
  for (const dep of await readdir(join(pkg, "node_modules"))) {
    if (dep === ".vite" || dep === ".cache") continue
    await symlink(join(pkg, "node_modules", dep), join(ws, "portona/node_modules", dep))
  }
  return ws
}

const { values } = parseArgs({
  options: {
    worker: { type: "boolean", default: false },
    only: { type: "string" },
    help: { type: "boolean", default: false },
  },
})
if (values.help) {
  console.log(
    "usage: bun run safeguards [--worker] [--only id,id]\n\n" +
      SAFEGUARDS.map((s) => `  ${s.id}${s.worker ? " (worker)" : ""}: ${s.rule}`).join("\n"),
  )
  process.exit(0)
}
const only = values.only?.split(",")
const unknown = only?.filter((id) => !SAFEGUARDS.some((s) => s.id === id)) ?? []
if (unknown.length > 0) {
  console.error(`unknown safeguard: ${unknown.join(", ")}; see --help`)
  process.exit(64)
}
const selected = SAFEGUARDS.filter((s) => (only ? only.includes(s.id) : values.worker || !s.worker))

const started = Date.now()
const ws = await workspace()
const results: Array<{ id: string; outcome: Outcome; detail: string }> = []
try {
  // Baselines first, on unchanged sources, once per test.
  const baselines = new Map<string, Awaited<ReturnType<typeof runTest>>>()
  for (const s of selected) {
    const key = s.test.join("\0")
    if (!baselines.has(key)) baselines.set(key, await runTest(ws, s.test))
  }

  for (const s of selected) {
    const record = (outcome: Outcome, detail = "") => {
      results.push({ id: s.id, outcome, detail })
      console.log(`${outcome.padEnd(8)} ${s.id}: ${s.rule}${detail ? `\n         ${detail}` : ""}`)
    }
    const base = baselines.get(s.test.join("\0"))!
    if (base.timedOut) {
      record("timeout", "the unchanged test timed out")
      continue
    }
    if (base.pass !== 1 || base.fail !== 0) {
      record(
        "baseline",
        `"${s.test[1]}" must select one passing test; got ${base.pass} pass, ${base.fail} fail`,
      )
      continue
    }
    const path = join(ws, "portona", s.file)
    const original = await Bun.file(path).text()
    const matches = original.split(s.find).length - 1
    if (matches !== 1) {
      record("stale", `the text to break appears ${matches} times in ${s.file}`)
      continue
    }
    await Bun.write(path, original.replace(s.find, s.replace))
    try {
      const run = await runTest(ws, s.test)
      if (run.timedOut) record("timeout")
      else if (run.pass === 0 && run.fail === 1 && run.failedInTest) record("caught")
      else if (run.pass === 1 && run.fail === 0) record("SURVIVED", "the test still passes")
      else
        record(
          "error",
          "the test failed outside its own checks: " +
            run.output.trim().split("\n").slice(-3).join(" | "),
        )
    } finally {
      await Bun.write(path, original)
    }
  }
} finally {
  await rm(ws, { recursive: true, force: true })
}

const notCaught = results.filter((r) => r.outcome !== "caught")
const seconds = Math.round((Date.now() - started) / 1000)
console.log(
  `\n${results.length - notCaught.length} of ${results.length} caught in ${seconds}s` +
    (values.worker || only ? "" : " (worker entries skipped; add --worker)"),
)
process.exit(notCaught.length === 0 ? 0 : 1)
