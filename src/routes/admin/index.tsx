import { createFileRoute } from "@tanstack/react-router"
import { useCallback, useEffect, useState, type FormEvent } from "react"
import type { AuditRow, SecretInfo } from "../../store"

// The admin page renders in the browser and calls the JSON API in
// src/admin.ts, which checks every request. It never receives a secret's
// value; it only sends new ones.
export const Route = createFileRoute("/admin/")({ ssr: false, component: Admin })

type Bundles = {
  admin: string
  keyId: string
  bundles: Array<{ bundle: string; configured: boolean; secrets: Array<SecretInfo> }>
}

const call = async <T,>(path: string, body?: unknown): Promise<T> => {
  const response = await fetch(`/admin/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-broker-request": "1", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(json.error ?? `HTTP ${response.status}`)
  return json
}

const when = (iso: string) => new Date(iso).toLocaleString()

function Admin() {
  const [data, setData] = useState<Bundles>()
  const [audit, setAudit] = useState<Array<AuditRow>>([])
  const [message, setMessage] = useState<string>()

  const load = useCallback(async () => {
    try {
      setData(await call<Bundles>("bundles"))
      setAudit((await call<{ entries: Array<AuditRow> }>("audit")).entries)
    } catch (error) {
      setMessage(`Could not load: ${(error as Error).message}`)
    }
  }, [])
  useEffect(() => void load(), [load])

  const act = async (label: string, run: () => Promise<unknown>) => {
    try {
      await run()
      setMessage(label)
    } catch (error) {
      setMessage(`Failed: ${(error as Error).message}`)
    }
    await load()
  }

  const olderAudit = async () => {
    const before = audit.at(-1)?.id
    const page = await call<{ entries: Array<AuditRow> }>(`audit?before=${before}`)
    setAudit([...audit, ...page.entries])
  }

  if (!data) return <main style={styles.main}>{message ?? "Loading…"}</main>
  const stale = data.bundles.flatMap((b) => b.secrets).filter((s) => s.key_id !== data.keyId)

  return (
    <main style={styles.main}>
      <header style={styles.header}>
        <h1 style={{ margin: 0 }}>Portona admin</h1>
        <span style={styles.muted}>{data.admin}</span>
      </header>
      {message && <p style={styles.message}>{message}</p>}

      <section>
        <h2>Bundles</h2>
        {data.bundles.map(({ bundle, configured, secrets }) => (
          <div key={bundle} style={styles.card}>
            <h3 style={{ marginTop: 0 }}>
              {bundle} {!configured && <span style={styles.warn}>not in policies</span>}
            </h3>
            {secrets.length === 0 ? (
              <p style={styles.muted}>No secrets.</p>
            ) : (
              <table style={styles.table}>
                <thead>
                  <tr>
                    <th style={styles.th}>Name</th>
                    <th style={styles.th}>Version</th>
                    <th style={styles.th}>Updated</th>
                    <th style={styles.th}>By</th>
                    <th style={styles.th} />
                  </tr>
                </thead>
                <tbody>
                  {secrets.map((s) => (
                    <tr key={s.name}>
                      <td style={styles.td}>
                        <code>{s.name}</code>
                      </td>
                      <td style={styles.td}>{s.version}</td>
                      <td style={styles.td}>{when(s.updated_at)}</td>
                      <td style={styles.td}>{s.updated_by}</td>
                      <td style={styles.td}>
                        <button
                          type="button"
                          onClick={() =>
                            confirm(`Delete ${s.name} from ${bundle}?`) &&
                            act(`Deleted ${s.name}`, () => call("delete", { bundle, name: s.name }))
                          }
                        >
                          Delete
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {configured && (
              <SetSecret
                onSet={(name, value) =>
                  act(`Saved ${name}`, () => call("set", { bundle, name, value }))
                }
              />
            )}
          </div>
        ))}
      </section>

      <section>
        <h2>Master key</h2>
        <p>
          Current key <code>{data.keyId}</code>.{" "}
          {stale.length === 0
            ? "Every secret is encrypted with it."
            : `${stale.length} secret(s) use an older key.`}
        </p>
        <button
          type="button"
          disabled={stale.length === 0}
          onClick={() => act("Re-encrypted", () => call<{ reencrypted: number }>("reencrypt", {}))}
        >
          Re-encrypt with the current key
        </button>
      </section>

      <section>
        <h2>Audit log</h2>
        <table style={styles.table}>
          <thead>
            <tr>
              <th style={styles.th}>When</th>
              <th style={styles.th}>Action</th>
              <th style={styles.th}>Bundle</th>
              <th style={styles.th}>Names</th>
              <th style={styles.th}>Outcome</th>
              <th style={styles.th}>Actor</th>
            </tr>
          </thead>
          <tbody>
            {audit.map((row) => (
              <tr key={row.id}>
                <td style={styles.td}>{when(row.at)}</td>
                <td style={styles.td}>{row.action}</td>
                <td style={styles.td}>{row.bundle}</td>
                <td style={styles.td}>{row.names.join(", ")}</td>
                <td style={styles.td}>{row.outcome}</td>
                <td style={styles.td}>
                  {row.actor}
                  {row.thread_id && <div style={styles.muted}>{row.thread_id}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {audit.length > 0 && audit.length % 50 === 0 && (
          <button type="button" onClick={() => void olderAudit()}>
            Older
          </button>
        )}
      </section>
    </main>
  )
}

function SetSecret({ onSet }: { onSet: (name: string, value: string) => Promise<void> }) {
  const [name, setName] = useState("")
  const [value, setValue] = useState("")
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    await onSet(name, value)
    setValue("")
  }
  return (
    <form onSubmit={(event) => void submit(event)} style={styles.form}>
      <input
        aria-label="Secret name"
        placeholder="NAME"
        pattern="[A-Z_][A-Z0-9_]*"
        required
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <input
        aria-label="Secret value"
        placeholder="value"
        type="password"
        autoComplete="off"
        required
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <button type="submit">Set secret</button>
    </form>
  )
}

const styles = {
  main: { fontFamily: "system-ui, sans-serif", maxWidth: 960, margin: "0 auto", padding: 24 },
  header: { display: "flex", justifyContent: "space-between", alignItems: "baseline" },
  muted: { color: "#666", fontSize: 13 },
  warn: { color: "#a15c00", fontSize: 13, fontWeight: "normal" },
  message: { background: "#eef6ff", border: "1px solid #b6d4fe", padding: "8px 12px" },
  card: { border: "1px solid #ddd", borderRadius: 6, padding: 16, marginBottom: 16 },
  table: { borderCollapse: "collapse", width: "100%", fontSize: 14 },
  th: { textAlign: "left", borderBottom: "1px solid #ccc", padding: "4px 8px" },
  td: { borderBottom: "1px solid #eee", padding: "4px 8px", verticalAlign: "top" },
  form: { display: "flex", gap: 8, marginTop: 12 },
} as const
