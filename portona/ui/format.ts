import type { AuditRow, BackfillResult, Bundle } from "../src/admin-api"

// Pure helpers the admin page's views share: dates, labels and notices.

export type Grant = (typeof Bundle.Type)["grants"][number]
export type Audit = typeof AuditRow.Type
export type Tone = "success" | "warning" | "destructive" | "info"

// "3 Dec, 02:19:37 pm": an audit time or an update, in the browser's zone.
export const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })

// "3 Dec 2026": a rotation date, an expiry or a verification.
export const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })

// "9:14am": when the page's data was last loaded.
export const clock = (d: Date) =>
  `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")}${d.getHours() < 12 ? "am" : "pm"}`

// Who a grant admits, in words.
export const principalLabel = ({ issuer, claims }: Grant["principal"]) => {
  if (issuer === "amp") return `Amp project ${claims.project_id}`
  const [path = "", ref = ""] = claims.workflow_ref.split("@")
  const repo = path.split("/.github/workflows/")[0]
  return `GitHub ${repo}, ${path.split("/").pop()} on ${ref.replace("refs/heads/", "")}, environment ${claims.environment}`
}

export const PROVIDERS: Readonly<Record<string, string>> = {
  entra: "Microsoft Entra",
  aws: "AWS",
  gcp: "Google Cloud",
  other: "Other",
}

export const AUDIT_FILTERS = {
  all: { label: "All", keep: () => true },
  exchanges: { label: "Exchanges", keep: (row: Audit) => row.action === "exchange" },
  changes: { label: "Changes", keep: (row: Audit) => row.action !== "exchange" },
  refused: {
    label: "Refused",
    keep: (row: Audit) => row.outcome !== "ok" && !row.outcome.startsWith("ok:"),
  },
} as const
export type AuditFilter = keyof typeof AUDIT_FILTERS

export const outcomeTone = (outcome: string): Tone =>
  outcome === "ok" || outcome.startsWith("ok:")
    ? "success"
    : outcome.startsWith("error:")
      ? "destructive"
      : "warning"

// A secret's rotation date, as a status: overdue and due within 30 days
// call for attention.
export const rotation = (expiresAt: string, now: number) => {
  const daysLeft = (Date.parse(`${expiresAt}T00:00:00Z`) - now) / 86_400_000
  return daysLeft < 0
    ? { label: "Rotate overdue", attention: true }
    : { label: `Rotate by ${day(expiresAt)}`, attention: daysLeft < 30 }
}

export const backfillNotice = (r: typeof BackfillResult.Type) =>
  [
    `Copied ${r.copied}`,
    r.remaining > 0 ? `${r.remaining} left: run it again` : "",
    r.switched.length > 0 ? `reads switched for ${r.switched.join(", ")}` : "",
    r.refused.length > 0 ? `${r.refused.length} refused` : "",
    r.quarantined.length > 0
      ? `quarantined, not in the ledger: ${r.quarantined.map((q) => q.bundle).join(", ")}`
      : "",
  ]
    .filter(Boolean)
    .join("; ") + "."

export const reencryptNotice = ({
  reencrypted,
  remaining,
}: {
  readonly reencrypted: number
  readonly remaining: number
}) =>
  remaining === 0
    ? `Re-encrypted ${reencrypted}. Every secret now uses the current key.`
    : `Re-encrypted ${reencrypted}; ${remaining} still on an older key. Run it again once Workers on the old key have drained.`

export const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`
