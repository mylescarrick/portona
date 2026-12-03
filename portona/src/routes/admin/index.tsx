import { createFileRoute } from "@tanstack/react-router"
import {
  BadgeCheck,
  BookOpen,
  Boxes,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleUser,
  DoorOpen,
  Info,
  KeyRound,
  Link2,
  NotebookPen,
  Package,
  Pencil,
  Plus,
  RefreshCw,
  ScrollText,
  Trash2,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react"
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import type { Grant } from "@/config"
import { cn } from "@/lib/utils"
import type { AuditRow, Federation, SecretInfo } from "@/store"

// The admin page renders in the browser and calls the JSON API in
// src/admin.ts, which checks every request. It never receives a secret's
// value; it only sends new ones. Design: .agents/skills/designing-portona-ui.
export const Route = createFileRoute("/admin/")({ ssr: false, component: Admin })

// One environment: configured (with an ID unless it comes from
// PORTONA_POLICIES), or rows left behind by one no longer configured.
type Bundle = {
  bundle: string
  environment?: { id: string | null; protected: boolean }
  // Set when the environment's ID and name disagree with the ledger, which
  // then refuses its exchanges and changes.
  ledger?: Conflict | "unrecorded" | null
  // Whether exchanges read its data-keyed copies (M3 phase 3).
  dataKeyReads: boolean
  grants: Array<Grant>
  secrets: Array<SecretInfo>
  federations: Array<Federation>
}
type Conflict = {
  kind: "retired" | "renamed" | "recreated"
  ledger: { id: string; name: string }
}
type Bundles = {
  admin: string
  keyId: string
  // null until `portona-keys init` sets PORTONA_WRAPPING_KEY
  wrappingKeyId: string | null
  maintenance: boolean
  bundles: Array<Bundle>
}
type View = "bundles" | "audit" | "keys"
type Notice = { ok: boolean; text: string }

const AUDIT_PAGE_SIZE = 50
const DOCS_URL = "https://github.com/mylescarrick/portona#admin-pages"

const NAV: Array<{ view: View; label: string; icon: LucideIcon }> = [
  { view: "bundles", label: "Environments", icon: Boxes },
  { view: "audit", label: "Audit log", icon: ScrollText },
  { view: "keys", label: "Keys", icon: KeyRound },
]

const call = async <T,>(path: string, body?: unknown): Promise<T> => {
  const response = await fetch(`/admin/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-broker-request": "1", "content-type": "application/json" },
    body: body === undefined ? null : JSON.stringify(body),
  })
  const json = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(json.error ?? `HTTP ${response.status}`)
  return json
}

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })

// "9:14am": when the page's data was last loaded.
const clock = (d: Date) =>
  `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")}${d.getHours() < 12 ? "am" : "pm"}`

function Admin() {
  const [view, setView] = useState<View>("bundles")
  const [data, setData] = useState<Bundles>()
  const [audit, setAudit] = useState<Array<AuditRow>>([])
  const [notice, setNotice] = useState<Notice>()
  // The secret form's target: a bundle to add to, plus a name when replacing one.
  const [adding, setAdding] = useState<{ bundle: string; name?: string | undefined }>()
  const [describing, setDescribing] = useState<SecretInfo>()
  const [federating, setFederating] = useState<string>()
  const [loadedAt, setLoadedAt] = useState<Date>()
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(async () => {
    try {
      setData(await call<Bundles>("bundles"))
      setAudit((await call<{ entries: Array<AuditRow> }>("audit")).entries)
      setLoadedAt(new Date())
    } catch (error) {
      setNotice({ ok: false, text: `Could not load: ${(error as Error).message}` })
    }
  }, [])
  useEffect(() => void load(), [load])

  // Spin for one full turn (animate-spin takes 1s), so a fast reload still shows.
  const refresh = async () => {
    setRefreshing(true)
    await Promise.all([load(), new Promise((resolve) => setTimeout(resolve, 1000))])
    setRefreshing(false)
  }

  const act = async <T,>(label: string | ((result: T) => string), run: () => Promise<T>) => {
    try {
      const result = await run()
      setNotice({ ok: true, text: typeof label === "string" ? label : label(result) })
    } catch (error) {
      setNotice({ ok: false, text: `Failed: ${(error as Error).message}` })
    }
    await load()
  }

  if (!data) {
    return (
      <main className="grid min-h-svh place-items-center text-sm text-muted-foreground">
        {notice?.text ?? "Loading…"}
      </main>
    )
  }

  const configured = data.bundles.filter((b) => b.environment).map((b) => b.bundle)
  const current = NAV.find((n) => n.view === view)!

  return (
    <div className="flex min-h-svh bg-muted/60">
      <aside className="hidden w-60 shrink-0 flex-col gap-6 p-3 md:flex">
        <div className="flex items-center gap-2 px-2 pt-2">
          <span className="grid size-7 place-items-center rounded-lg bg-brand text-white">
            <DoorOpen className="size-4" />
          </span>
          <span className="font-medium">Portona</span>
        </div>
        <nav className="flex flex-col gap-0.5">
          {NAV.map(({ view: v, label, icon: Icon }) => (
            <button
              key={v}
              type="button"
              onClick={() => setView(v)}
              aria-current={v === view ? "page" : undefined}
              className={cn(
                "flex h-8 items-center gap-2 rounded-lg px-2 text-sm text-foreground/80 hover:bg-background/60",
                v === view && "bg-background font-medium text-foreground shadow-xs",
              )}
            >
              <Icon className="size-4 text-muted-foreground" />
              {label}
            </button>
          ))}
        </nav>
        <div className="mt-auto flex flex-col gap-0.5">
          <a
            href={DOCS_URL}
            className="flex h-8 items-center gap-2 rounded-lg px-2 text-sm text-foreground/80 hover:bg-background/60"
          >
            <BookOpen className="size-4 text-muted-foreground" />
            Docs
          </a>
          <div className="flex h-8 items-center gap-2 px-2 text-sm text-muted-foreground">
            <CircleUser className="size-4 shrink-0" />
            <span className="truncate">{data.admin}</span>
          </div>
        </div>
      </aside>

      <div className="m-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border bg-background md:ml-0">
        <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b px-6">
          <nav className="flex items-center gap-2 text-sm text-muted-foreground">
            {/* Phones show only the current page, so the actions fit beside it. */}
            <span className="hidden sm:inline">Portona</span>
            <span className="hidden sm:inline">/</span>
            <span className="hidden sm:inline">Admin</span>
            <span className="hidden sm:inline">/</span>
            <span className="text-foreground">{current.label}</span>
          </nav>
          <div className="flex items-center gap-2">
            {loadedAt && (
              <time
                dateTime={loadedAt.toISOString()}
                title={`Updated at ${clock(loadedAt)}`}
                className="font-mono text-xs text-muted-foreground tabular-nums"
              >
                {clock(loadedAt)}
              </time>
            )}
            <Button
              variant="outline"
              size="icon"
              aria-label="Refresh"
              aria-busy={refreshing}
              onClick={refreshing ? undefined : () => void refresh()}
            >
              <RefreshCw className={cn(refreshing && "animate-spin")} />
            </Button>
            <Button
              aria-label="New secret"
              onClick={() => setAdding({ bundle: configured[0] ?? "" })}
              disabled={!configured.length}
            >
              <Plus data-icon="inline-start" />
              New<span className="hidden sm:inline"> secret</span>
            </Button>
          </div>
        </header>

        <main className="flex flex-1 flex-col gap-6 overflow-y-auto p-6">
          {/* The sidebar is hidden below md, so phones switch pages here. */}
          <Tabs value={view} onValueChange={(v) => setView(v as View)} className="md:hidden">
            <TabsList className="w-full">
              {NAV.map(({ view: v, label }) => (
                <TabsTrigger key={v} value={v}>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {data.maintenance && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm"
            >
              <TriangleAlert className="size-4 text-warning" />
              Maintenance is on: exchanges and changes are refused until PORTONA_MAINTENANCE is
              removed.
            </div>
          )}
          {notice && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm"
            >
              {notice.ok ? (
                <CircleCheck className="size-4 text-success" />
              ) : (
                <CircleAlert className="size-4 text-destructive" />
              )}
              {notice.text}
            </div>
          )}
          {view === "bundles" && (
            <BundlesView
              data={data}
              audit={audit}
              onAdd={(bundle, name) => setAdding({ bundle, name })}
              onDescribe={setDescribing}
              onFederate={setFederating}
              onShowKeys={() => setView("keys")}
              onDelete={(bundle, name) =>
                act(`Deleted ${name} from ${bundle}`, () => call("delete", { bundle, name }))
              }
              onVerify={(f) =>
                act(`Marked ${f.name} verified`, () =>
                  call("federation", {
                    bundle: f.bundle,
                    name: f.name,
                    provider: f.provider,
                    issuer: f.issuer,
                    subject: f.subject,
                    reference: f.reference,
                    owner: f.owner,
                    verified: true,
                  }),
                )
              }
              onDeleteFederation={(bundle, name) =>
                act(`Deleted ${name} from ${bundle}`, () =>
                  call("federation/delete", { bundle, name }),
                )
              }
            />
          )}
          {view === "audit" && (
            <AuditView
              audit={audit}
              onOlder={async () => {
                const page = await call<{ entries: Array<AuditRow> }>(
                  `audit?before=${audit.at(-1)?.id}`,
                )
                setAudit([...audit, ...page.entries])
              }}
            />
          )}
          {view === "keys" && (
            <KeysView
              data={data}
              onReencrypt={() =>
                act(
                  ({ reencrypted, remaining }: { reencrypted: number; remaining: number }) =>
                    remaining === 0
                      ? `Re-encrypted ${reencrypted}. Every secret now uses the current key.`
                      : `Re-encrypted ${reencrypted}; ${remaining} still on an older key. Run it again once Workers on the old key have drained.`,
                  () => call<{ reencrypted: number; remaining: number }>("reencrypt", {}),
                )
              }
              onBackfill={() => act(backfillNotice, () => call<BackfillResult>("backfill", {}))}
            />
          )}
        </main>
      </div>

      <SetSecretDialog
        bundles={configured}
        target={adding}
        onClose={() => setAdding(undefined)}
        onSave={(bundle, name, value) =>
          act(`Saved ${name} in ${bundle}`, () => call("set", { bundle, name, value }))
        }
      />
      <DetailsDialog
        secret={describing}
        onClose={() => setDescribing(undefined)}
        onSave={(details) =>
          act(`Saved details of ${details.name}`, () => call("details", details))
        }
      />
      <FederationDialog
        bundle={federating}
        onClose={() => setFederating(undefined)}
        onSave={(federation) =>
          act(`Recorded ${federation.name} in ${federation.bundle}`, () =>
            call("federation", federation),
          )
        }
      />
    </div>
  )
}

function PageHeader({ title, description }: { title: string; description: string }) {
  return (
    <div>
      <h1 className="text-xl font-medium">{title}</h1>
      <p className="text-sm text-muted-foreground">{description}</p>
    </div>
  )
}

function IconTile({
  icon: Icon,
  tone = "neutral",
}: {
  icon: LucideIcon
  tone?: "neutral" | "warning"
}) {
  return (
    <span
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-lg",
        tone === "neutral" ? "bg-muted text-muted-foreground" : "bg-warning/10 text-warning",
      )}
    >
      <Icon className="size-4" />
    </span>
  )
}

const TONES = {
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
  info: "bg-info",
} as const

function StatusPill({ tone, children }: { tone: keyof typeof TONES; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-xs">
      <span className={cn("size-1.5 rounded-full", TONES[tone])} />
      {children}
    </span>
  )
}

// Why the ledger refuses this environment, and the way out.
function LedgerConflict({
  bundle,
  id,
  conflict,
}: {
  bundle: string
  id: string
  conflict: Conflict
}) {
  const held = <span className="font-mono">{conflict.ledger.id}</span>
  const message = {
    recreated: (
      <>
        The ledger holds this name under {held}, and its secrets may belong to that environment. To
        let them go and use the new ID, retire the name:
      </>
    ),
    renamed: (
      <>
        The ledger has <span className="font-mono">{id}</span> as{" "}
        <span className="font-mono">{conflict.ledger.name}</span>. An ID can't move to another name:
        rename it back, or give this environment a new ID.
      </>
    ),
    retired: (
      <>
        <span className="font-mono">{id}</span> was retired and can't be used again. Give this
        environment a new ID.
      </>
    ),
  }[conflict.kind]
  return (
    <div className="flex gap-2 border-t bg-muted/40 px-5 py-3 text-sm">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" />
      <div className="min-w-0 space-y-1.5">
        <p>Exchanges and changes are refused. {message}</p>
        {conflict.kind === "recreated" && (
          <code className="block rounded-md bg-muted px-2 py-1 font-mono text-xs break-words">
            portona-ledger retire {bundle} --by you@example.com
          </code>
        )}
      </div>
    </div>
  )
}

const headCell =
  "h-9 font-mono text-[11px] font-normal tracking-wide text-muted-foreground uppercase"

function Stat({ label, value, detail }: { label: string; value: number; detail: string }) {
  return (
    <div className="flex flex-col gap-0.5 px-3 py-3 sm:gap-1 sm:p-5">
      <span className="text-xs text-muted-foreground sm:text-sm">{label}</span>
      <span className="text-xl font-medium tabular-nums sm:text-3xl">{value}</span>
      <span className="hidden text-xs text-muted-foreground sm:block">{detail}</span>
    </div>
  )
}

function BundlesView({
  data,
  audit,
  onAdd,
  onDescribe,
  onFederate,
  onDelete,
  onVerify,
  onDeleteFederation,
  onShowKeys,
}: {
  data: Bundles
  audit: Array<AuditRow>
  onAdd: (bundle: string, name?: string) => void
  onDescribe: (secret: SecretInfo) => void
  onFederate: (bundle: string) => void
  onDelete: (bundle: string, name: string) => Promise<void>
  onVerify: (federation: Federation) => Promise<void>
  onDeleteFederation: (bundle: string, name: string) => Promise<void>
  onShowKeys: () => void
}) {
  const secrets = data.bundles.flatMap((b) => b.secrets)
  const stale = secrets.filter((s) => s.key_id !== data.keyId)
  const unconfigured = data.bundles.filter((b) => !b.environment).length
  const exchanges = audit.filter((row) => row.action === "exchange")
  const granted = exchanges.filter((row) => row.outcome === "ok").length

  return (
    <>
      <PageHeader
        title="Environments"
        description="The secrets each environment hands to the workloads its grants admit, and the providers it federates with instead."
      />
      <Card className="gap-0 py-0">
        <div className="grid grid-cols-4 divide-x">
          <Stat
            label="Environments"
            value={data.bundles.length}
            detail={unconfigured ? `${unconfigured} not configured` : "All configured"}
          />
          <Stat label="Secrets" value={secrets.length} detail="Values never shown" />
          <Stat label="Granted" value={granted} detail="Recent exchanges" />
          <Stat label="Refused" value={exchanges.length - granted} detail="Recent exchanges" />
        </div>
        <div className="flex items-center gap-2 border-t bg-muted/40 px-5 py-3 text-sm">
          {stale.length > 0 ? (
            <>
              <TriangleAlert className="size-4 text-warning" />
              <span>
                {stale.length} {stale.length === 1 ? "secret uses" : "secrets use"} an older master
                key.
              </span>
              <Button variant="outline" size="sm" className="ml-auto" onClick={onShowKeys}>
                Re-encrypt
              </Button>
            </>
          ) : (
            <>
              <Info className="size-4 text-muted-foreground" />
              <span>
                Every secret is encrypted with the current key{" "}
                <span className="font-mono">{data.keyId}</span>.
              </span>
            </>
          )}
        </div>
      </Card>

      {data.bundles.map(({ bundle, environment, ledger, grants, secrets: rows, federations }) => {
        const configured = environment !== undefined
        const conflict = typeof ledger === "object" && ledger !== null ? ledger : undefined
        return (
          <Card key={bundle} className="gap-0 py-0">
            <div className="flex items-center justify-between gap-4 px-5 py-4">
              <div className="flex min-w-0 items-center gap-3">
                <IconTile icon={Package} tone={configured && !conflict ? "neutral" : "warning"} />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-medium break-all">{bundle}</span>
                    {environment?.protected && <StatusPill tone="info">Protected</StatusPill>}
                    {conflict && <StatusPill tone="warning">ID conflict</StatusPill>}
                  </div>
                  <div className="text-muted-foreground">
                    {rows.length} {rows.length === 1 ? "secret" : "secrets"}
                    {environment?.id && (
                      <span className="ml-2 hidden font-mono text-xs sm:inline">
                        {environment.id}
                      </span>
                    )}
                    {!configured && (
                      <span className="ml-2 rounded-sm bg-warning/10 px-1.5 py-0.5 text-xs text-warning">
                        Not configured
                      </span>
                    )}
                  </div>
                </div>
              </div>
              {configured && !conflict && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" size="sm">
                      <Plus data-icon="inline-start" />
                      Add
                      <ChevronDown data-icon="inline-end" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => onAdd(bundle)}>
                      <KeyRound />
                      Secret
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onFederate(bundle)}>
                      <Link2 />
                      Federation
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
            {conflict && environment?.id && (
              <LedgerConflict bundle={bundle} id={environment.id} conflict={conflict} />
            )}
            {grants.length > 0 && <GrantList grants={grants} />}
            {rows.length === 0 ? (
              <p className="border-t px-5 py-4 text-muted-foreground">
                No secrets yet. Add one to start handing it out.
              </p>
            ) : (
              <Table className="table-fixed">
                <TableHeader className="border-t bg-muted/40">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className={cn(headCell, "pl-5")}>Name</TableHead>
                    <TableHead className={cn(headCell, "hidden w-24 sm:table-cell")}>
                      Version
                    </TableHead>
                    <TableHead className={cn(headCell, "hidden w-36 sm:table-cell")}>Key</TableHead>
                    <TableHead className={cn(headCell, "hidden w-64 sm:table-cell")}>
                      Updated
                    </TableHead>
                    <TableHead className={cn(headCell, "w-28 pr-5 sm:w-32")} />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((s) => {
                    const pill =
                      s.key_id === data.keyId ? (
                        <StatusPill tone="success">Current key</StatusPill>
                      ) : (
                        <StatusPill tone="warning">Older key</StatusPill>
                      )
                    return (
                      <TableRow key={s.name} className="h-14">
                        <TableCell className="pl-5 whitespace-normal sm:truncate">
                          <div className="font-mono break-all sm:truncate">{s.name}</div>
                          <SecretDetailsLine secret={s} />
                          {/* On phones the other columns are hidden and their values stack here. */}
                          <div className="mt-1 flex flex-col gap-1 sm:hidden">
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-xs tabular-nums">v{s.version}</span>
                              {pill}
                            </div>
                            <div className="text-xs text-muted-foreground">
                              <span className="font-mono">{when(s.updated_at)}</span> by{" "}
                              {s.updated_by}
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="hidden font-mono tabular-nums sm:table-cell">
                          v{s.version}
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">{pill}</TableCell>
                        <TableCell className="hidden sm:table-cell">
                          <div className="font-mono text-xs">{when(s.updated_at)}</div>
                          <div className="text-muted-foreground">{s.updated_by}</div>
                        </TableCell>
                        <TableCell className="pr-5 text-right">
                          <div className="flex justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Edit details of ${s.name}`}
                              onClick={() => onDescribe(s)}
                            >
                              <NotebookPen />
                            </Button>
                            {configured && (
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={`Replace ${s.name}`}
                                onClick={() => onAdd(bundle, s.name)}
                              >
                                <Pencil />
                              </Button>
                            )}
                            <DeleteSecret bundle={bundle} name={s.name} onDelete={onDelete} />
                          </div>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            )}
            {federations.length > 0 && (
              <FederationList
                federations={federations}
                onVerify={onVerify}
                onDelete={onDeleteFederation}
              />
            )}
          </Card>
        )
      })}
    </>
  )
}

const sectionLabel =
  "border-t bg-muted/40 px-5 py-2 font-mono text-[11px] tracking-wide text-muted-foreground uppercase"

// Who a grant admits, in words.
const principalLabel = ({ issuer, claims }: Grant["principal"]) => {
  if (issuer === "amp") return `Amp project ${claims.project_id}`
  const c = claims as Record<string, string>
  const [path = "", ref = ""] = (c.workflow_ref ?? "").split("@")
  const repo = path.split("/.github/workflows/")[0]
  return `GitHub ${repo}, ${path.split("/").pop()} on ${ref.replace("refs/heads/", "")}, environment ${c.environment}`
}

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })

// Grants come from the deployment's configuration, so they are read-only here.
function GrantList({ grants }: { grants: Array<Grant> }) {
  const now = Date.now()
  return (
    <div>
      <div className={sectionLabel}>Grants</div>
      <ul className="divide-y border-t">
        {grants.map((g) => (
          <li
            key={g.id}
            className="flex flex-col gap-1 px-5 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6"
          >
            <div className="min-w-0">
              <div className="font-mono font-medium break-all">{g.id}</div>
              <div className="text-muted-foreground">{principalLabel(g.principal)}</div>
              <div className="text-xs text-muted-foreground">{g.note}</div>
            </div>
            <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end">
              <span className="font-mono text-xs break-all sm:text-right">
                {g.names ? g.names.join(", ") : "All secrets"}
              </span>
              {g.expires &&
                (Date.parse(g.expires) <= now ? (
                  <StatusPill tone="warning">Expired {day(g.expires)}</StatusPill>
                ) : (
                  <StatusPill tone="info">Until {day(g.expires)}</StatusPill>
                ))}
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

// Owner, rotation date and notes under a secret's name, when it has any.
function SecretDetailsLine({ secret }: { secret: SecretInfo }) {
  const { owner, expires_at, notes } = secret
  if (!owner && !expires_at && !notes) return null
  const daysLeft = expires_at
    ? (Date.parse(`${expires_at}T00:00:00Z`) - Date.now()) / 86_400_000
    : Infinity
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      {owner && <span>{owner}</span>}
      {expires_at &&
        (daysLeft < 0 ? (
          <StatusPill tone="warning">Rotate overdue</StatusPill>
        ) : daysLeft < 30 ? (
          <StatusPill tone="warning">Rotate by {day(expires_at)}</StatusPill>
        ) : (
          <span className="font-mono">Rotate by {day(expires_at)}</span>
        ))}
      {notes && (
        <span className="min-w-0 truncate" title={notes}>
          {notes}
        </span>
      )}
    </div>
  )
}

const PROVIDERS: Record<string, string> = {
  entra: "Microsoft Entra",
  aws: "AWS",
  gcp: "Google Cloud",
  other: "Other",
}

// Providers that trust a workload's OIDC token directly, so no secret is stored.
function FederationList({
  federations,
  onVerify,
  onDelete,
}: {
  federations: Array<Federation>
  onVerify: (federation: Federation) => Promise<void>
  onDelete: (bundle: string, name: string) => Promise<void>
}) {
  return (
    <div>
      <div className={sectionLabel}>Federations</div>
      <ul className="divide-y border-t">
        {federations.map((f) => (
          <li key={f.name} className="flex items-start justify-between gap-4 px-5 py-3">
            <div className="flex min-w-0 items-start gap-3">
              <IconTile icon={Link2} />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-medium">{f.name}</span>
                  <span className="text-muted-foreground">
                    {PROVIDERS[f.provider] ?? f.provider}
                  </span>
                  {f.verified_at ? (
                    <StatusPill tone="success">Verified {day(f.verified_at)}</StatusPill>
                  ) : (
                    <StatusPill tone="warning">Unverified</StatusPill>
                  )}
                </div>
                <div className="font-mono text-xs break-all text-muted-foreground">{f.subject}</div>
                <div className="text-xs break-words text-muted-foreground">
                  {f.reference}
                  {f.owner && <> · {f.owner}</>}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 gap-1">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Mark ${f.name} verified`}
                title="Checked against the provider just now"
                onClick={() => void onVerify(f)}
              >
                <BadgeCheck />
              </Button>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="ghost" size="icon-sm" aria-label={`Delete ${f.name}`}>
                    <Trash2 />
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent size="sm">
                  <AlertDialogHeader>
                    <AlertDialogTitle>Delete {f.name}?</AlertDialogTitle>
                    <AlertDialogDescription>
                      This removes Portona's record only. The provider keeps trusting the workload
                      until you remove it there too.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      variant="destructive"
                      onClick={() => void onDelete(f.bundle, f.name)}
                    >
                      Delete
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

function DeleteSecret({
  bundle,
  name,
  onDelete,
}: {
  bundle: string
  name: string
  onDelete: (bundle: string, name: string) => Promise<void>
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={`Delete ${name}`}>
          <Trash2 />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Workloads using {bundle} stop receiving it at their next exchange. This can't be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => void onDelete(bundle, name)}>
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

const FILTERS = {
  all: () => true,
  exchanges: (row: AuditRow) => row.action === "exchange",
  changes: (row: AuditRow) => row.action !== "exchange",
  refused: (row: AuditRow) => row.outcome !== "ok" && !row.outcome.startsWith("ok:"),
}

const outcomeTone = (outcome: string) =>
  outcome === "ok" || outcome.startsWith("ok:")
    ? "success"
    : outcome.startsWith("error:")
      ? "destructive"
      : "warning"

function AuditView({ audit, onOlder }: { audit: Array<AuditRow>; onOlder: () => Promise<void> }) {
  const [filter, setFilter] = useState<keyof typeof FILTERS>("all")
  const rows = audit.filter(FILTERS[filter])
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <PageHeader
          title="Audit log"
          description="Every exchange and change, newest first. Kept for 90 days."
        />
        <Tabs value={filter} onValueChange={(v) => setFilter(v as keyof typeof FILTERS)}>
          <TabsList>
            <TabsTrigger value="all">All</TabsTrigger>
            <TabsTrigger value="exchanges">Exchanges</TabsTrigger>
            <TabsTrigger value="changes">Changes</TabsTrigger>
            <TabsTrigger value="refused">Refused</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>
      <Card className="gap-0 py-0">
        {rows.length === 0 ? (
          <p className="px-5 py-4 text-muted-foreground">Nothing recorded yet.</p>
        ) : (
          <Table>
            <TableHeader className="bg-muted/40">
              <TableRow className="hover:bg-transparent">
                <TableHead className={cn(headCell, "hidden pl-5 sm:table-cell")}>When</TableHead>
                <TableHead className={cn(headCell, "pl-5 sm:pl-2")}>Event</TableHead>
                <TableHead className={cn(headCell, "hidden sm:table-cell")}>Outcome</TableHead>
                <TableHead className={cn(headCell, "hidden pr-5 sm:table-cell")}>Actor</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id} className="h-14">
                  <TableCell className="hidden pl-5 font-mono text-xs sm:table-cell">
                    {when(row.at)}
                  </TableCell>
                  <TableCell className="py-3 pr-5 pl-5 whitespace-normal sm:py-2 sm:pr-2 sm:pl-2">
                    <div>
                      <span className="font-medium">{row.action.replace("_", " ")}</span>{" "}
                      <span className="font-mono">{row.bundle}</span>
                    </div>
                    {row.names.length > 0 && (
                      <div className="font-mono text-xs break-all text-muted-foreground sm:break-normal">
                        {row.names.join(", ")}
                      </div>
                    )}
                    {row.grant_ids && (
                      <div className="text-xs text-muted-foreground">
                        via <span className="font-mono">{row.grant_ids.join(", ")}</span>
                      </div>
                    )}
                    {/* On phones the other columns are hidden and their values stack here. */}
                    <div className="mt-1 flex flex-col items-start gap-1 sm:hidden">
                      <StatusPill tone={outcomeTone(row.outcome)}>
                        <span className="font-mono">{row.outcome}</span>
                      </StatusPill>
                      <div className="text-xs text-muted-foreground">
                        <span className="font-mono">{when(row.at)}</span> by {row.actor}
                      </div>
                      {row.thread_id && (
                        <div className="font-mono text-xs text-muted-foreground">
                          {row.thread_id}
                        </div>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    <StatusPill tone={outcomeTone(row.outcome)}>
                      <span className="font-mono">{row.outcome}</span>
                    </StatusPill>
                  </TableCell>
                  <TableCell className="hidden pr-5 sm:table-cell">
                    <div>{row.actor}</div>
                    {row.thread_id && (
                      <div className="font-mono text-xs text-muted-foreground">{row.thread_id}</div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {audit.length > 0 && audit.length % AUDIT_PAGE_SIZE === 0 && (
          <div className="flex justify-center border-t px-5 py-3">
            <Button variant="outline" size="sm" onClick={() => void onOlder()}>
              Load older entries
            </Button>
          </div>
        )}
      </Card>
    </>
  )
}

type BackfillResult = {
  copied: number
  remaining: number
  refused: Array<{ bundle: string; name: string; reason: string }>
  quarantined: Array<{ bundle: string; secrets: number }>
  switched: Array<string>
}

const backfillNotice = (r: BackfillResult) =>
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

function KeysView({
  data,
  onReencrypt,
  onBackfill,
}: {
  data: Bundles
  onReencrypt: () => Promise<void>
  onBackfill: () => Promise<void>
}) {
  const all = data.bundles.flatMap((b) => b.secrets)
  const copied = all.filter((s) => s.data_keyed).length
  const reading = data.bundles.filter((b) => b.dataKeyReads).map((b) => b.bundle)
  const counts = new Map<string, number>()
  for (const s of data.bundles.flatMap((b) => b.secrets)) {
    counts.set(s.key_id, (counts.get(s.key_id) ?? 0) + 1)
  }
  const stale = [...counts].filter(([id]) => id !== data.keyId).reduce((n, [, c]) => n + c, 0)
  return (
    <>
      <PageHeader
        title="Keys"
        description="Secrets are encrypted with AES-256-GCM under the Worker's master key."
      />
      <Card className="gap-0 py-0">
        <div className="flex items-center justify-between gap-4 px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <IconTile icon={KeyRound} />
            <div className="min-w-0">
              <div className="font-medium">Encryption keys in use</div>
              <div className="text-muted-foreground">
                {stale === 0
                  ? "Every secret uses the current key."
                  : `${stale} ${stale === 1 ? "secret uses" : "secrets use"} an older key.`}
              </div>
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={stale === 0}
            onClick={() => void onReencrypt()}
          >
            <RefreshCw data-icon="inline-start" />
            Re-encrypt<span className="hidden sm:inline"> with the current key</span>
          </Button>
        </div>
        <Table>
          <TableHeader className="border-t bg-muted/40">
            <TableRow className="hover:bg-transparent">
              <TableHead className={cn(headCell, "pl-5")}>Key id</TableHead>
              <TableHead className={headCell}>Status</TableHead>
              <TableHead className={cn(headCell, "pr-5 text-right")}>Secrets</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {[
              [data.keyId, counts.get(data.keyId) ?? 0] as const,
              ...[...counts].filter(([id]) => id !== data.keyId),
            ].map(([id, count]) => (
              <TableRow key={id} className="h-12">
                <TableCell className="pl-5 font-mono">{id}</TableCell>
                <TableCell>
                  {id === data.keyId ? (
                    <StatusPill tone="success">
                      Current<span className="hidden sm:inline"> key</span>
                    </StatusPill>
                  ) : (
                    <StatusPill tone="warning">
                      Older<span className="hidden sm:inline"> key</span>
                    </StatusPill>
                  )}
                </TableCell>
                <TableCell className="pr-5 text-right font-mono tabular-nums">{count}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <div className="flex items-start gap-2 border-t bg-muted/40 px-5 py-3 text-sm text-muted-foreground">
          <Info className="mt-0.5 size-4 shrink-0" />
          <span>
            Keep every retired key, by id, for 90 days: backups made before re-encrypting still need
            it.
          </span>
        </div>
      </Card>
      <Card className="gap-0 py-0">
        <div className="flex items-center gap-3 px-5 py-4">
          <IconTile icon={KeyRound} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">Wrapping key</span>
              {data.wrappingKeyId ? (
                <StatusPill tone={copied > 0 ? "success" : "info"}>
                  {copied > 0 ? "In use" : "Set, not used yet"}
                </StatusPill>
              ) : (
                <StatusPill tone="warning">Not set</StatusPill>
              )}
            </div>
            <div className="text-muted-foreground">
              {data.wrappingKeyId ? (
                <>
                  <span className="font-mono">{data.wrappingKeyId}</span>
                  <span>
                    {" "}
                    · <span className="tabular-nums">{copied}</span> of{" "}
                    <span className="tabular-nums">{all.length}</span> secrets under data keys
                  </span>
                  {reading.length > 0 && (
                    <div>
                      Exchanges read data keys for{" "}
                      <span className="font-mono">{reading.join(", ")}</span>
                    </div>
                  )}
                </>
              ) : (
                <>
                  Set it with <span className="font-mono">portona-keys init</span>, which escrows it
                  to your team's SSH keys first.
                </>
              )}
            </div>
          </div>
          {data.wrappingKeyId && (
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              disabled={copied === all.length}
              onClick={() => void onBackfill()}
            >
              <RefreshCw data-icon="inline-start" />
              Backfill<span className="hidden sm:inline"> data keys</span>
            </Button>
          )}
        </div>
        <div className="flex items-start gap-2 border-t bg-muted/40 px-5 py-3 text-sm text-muted-foreground">
          <Info className="mt-0.5 size-4 shrink-0" />
          <span>
            It wraps each environment's own data key. Backfill copies secrets of environments in the
            ledger; others stay quarantined until their environment has an ID. Keep its escrow file
            and at least one recipient's private key for as long as any backup needs it: without
            them, those secrets can't be recovered.
          </span>
        </div>
      </Card>
    </>
  )
}

function SetSecretDialog({
  bundles,
  target: open,
  onClose,
  onSave,
}: {
  bundles: Array<string>
  target: { bundle: string; name?: string | undefined } | undefined
  onClose: () => void
  onSave: (bundle: string, name: string, value: string) => Promise<void>
}) {
  const [target, setTarget] = useState("")
  const [name, setName] = useState("")
  const [value, setValue] = useState("")
  const [saving, setSaving] = useState(false)
  const replacing = open?.name
  useEffect(() => {
    if (open !== undefined) {
      setTarget(open.bundle)
      setName(open.name ?? "")
      setValue("")
    }
  }, [open])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true)
    await onSave(target, name, value)
    setSaving(false)
    setValue("")
    onClose()
  }

  return (
    <Dialog open={open !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form onSubmit={(event) => void submit(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>
              {replacing ? (
                <>
                  Replace <span className="font-mono">{replacing}</span>
                </>
              ) : (
                "Set a secret"
              )}
            </DialogTitle>
            <DialogDescription>
              {replacing ? (
                <>
                  Stores a new version in <span className="font-mono">{target}</span>. Workloads get
                  the new value on their next exchange.
                </>
              ) : (
                "Saving an existing name stores a new version."
              )}{" "}
              The value is encrypted at once and never shown again.
            </DialogDescription>
          </DialogHeader>
          {!replacing && (
            <>
              <div className="grid gap-2">
                <Label htmlFor="secret-bundle">Environment</Label>
                <Select value={target} onValueChange={setTarget}>
                  <SelectTrigger id="secret-bundle" className="w-full font-mono">
                    <SelectValue placeholder="Choose an environment" />
                  </SelectTrigger>
                  <SelectContent>
                    {bundles.map((b) => (
                      <SelectItem key={b} value={b} className="font-mono">
                        {b}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-2">
                <Label htmlFor="secret-name">Name</Label>
                <Input
                  id="secret-name"
                  aria-label="Secret name"
                  placeholder="EMDASH_TOKEN"
                  pattern="[A-Z_][A-Z0-9_]*"
                  title="Uppercase letters, digits and underscores, as an environment variable"
                  required
                  className="font-mono"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
            </>
          )}
          <div className="grid gap-2">
            <Label htmlFor="secret-value">{replacing ? "New value" : "Value"}</Label>
            <Input
              id="secret-value"
              aria-label="Secret value"
              type="password"
              autoComplete="off"
              required
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={saving || !target}>
              Save secret
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function DetailsDialog({
  secret,
  onClose,
  onSave,
}: {
  secret: SecretInfo | undefined
  onClose: () => void
  onSave: (details: {
    bundle: string
    name: string
    owner: string | null
    expires_at: string | null
    notes: string | null
  }) => Promise<void>
}) {
  const [owner, setOwner] = useState("")
  const [expires, setExpires] = useState("")
  const [notes, setNotes] = useState("")
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (secret) {
      setOwner(secret.owner ?? "")
      setExpires(secret.expires_at ?? "")
      setNotes(secret.notes ?? "")
    }
  }, [secret])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!secret) return
    setSaving(true)
    await onSave({
      bundle: secret.bundle,
      name: secret.name,
      owner: owner.trim() || null,
      expires_at: expires || null,
      notes: notes.trim() || null,
    })
    setSaving(false)
    onClose()
  }

  return (
    <Dialog open={secret !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form onSubmit={(event) => void submit(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>
              Details of <span className="font-mono">{secret?.name}</span>
            </DialogTitle>
            <DialogDescription>
              Who looks after it, when to rotate it, and where it comes from. Never the value.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="details-owner">Owner</Label>
            <Input
              id="details-owner"
              maxLength={200}
              placeholder="Platform team"
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="details-expires">Rotate by</Label>
            <Input
              id="details-expires"
              type="date"
              className="font-mono"
              value={expires}
              onChange={(e) => setExpires(e.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="details-notes">Notes</Label>
            <Textarea
              id="details-notes"
              maxLength={2000}
              placeholder="Issued in the provider's console under Settings → API keys"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={saving}>
              Save details
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const GITHUB_ISSUER = "https://token.actions.githubusercontent.com"

function FederationDialog({
  bundle,
  onClose,
  onSave,
}: {
  bundle: string | undefined
  onClose: () => void
  onSave: (federation: {
    bundle: string
    name: string
    provider: string
    issuer: string
    subject: string
    reference: string
    owner: string | null
    verified: boolean
  }) => Promise<void>
}) {
  const [name, setName] = useState("")
  const [provider, setProvider] = useState("entra")
  const [issuer, setIssuer] = useState(GITHUB_ISSUER)
  const [subject, setSubject] = useState("")
  const [reference, setReference] = useState("")
  const [owner, setOwner] = useState("")
  const [verified, setVerified] = useState(false)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (bundle !== undefined) {
      setName("")
      setProvider("entra")
      setIssuer(GITHUB_ISSUER)
      setSubject("")
      setReference("")
      setOwner("")
      setVerified(false)
    }
  }, [bundle])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (bundle === undefined) return
    setSaving(true)
    await onSave({
      bundle,
      name,
      provider,
      issuer,
      subject,
      reference,
      owner: owner.trim() || null,
      verified,
    })
    setSaving(false)
    onClose()
  }

  return (
    <Dialog open={bundle !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form onSubmit={(event) => void submit(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Record a federation</DialogTitle>
            <DialogDescription>
              A provider that trusts a workload's token directly, so{" "}
              <span className="font-mono">{bundle}</span> stores no secret for it. Portona keeps the
              record; the provider enforces it.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor="federation-name">Name</Label>
              <Input
                id="federation-name"
                placeholder="entra-graph"
                pattern="[a-z0-9][a-z0-9\-]*"
                title="Lowercase letters, digits and hyphens"
                maxLength={63}
                required
                className="font-mono"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="federation-provider">Provider</Label>
              <Select value={provider} onValueChange={setProvider}>
                <SelectTrigger id="federation-provider" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(PROVIDERS).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="federation-issuer">Trusted issuer</Label>
            <Input
              id="federation-issuer"
              type="url"
              pattern="https://.*"
              required
              className="font-mono"
              value={issuer}
              onChange={(e) => setIssuer(e.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="federation-subject">Trusted subject</Label>
            <Input
              id="federation-subject"
              placeholder="repo:acme@1001/webapp@2002:environment:production"
              maxLength={400}
              required
              className="font-mono"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="federation-reference">Configured at</Label>
            <Input
              id="federation-reference"
              placeholder="Entra app registration webapp-prod, tenant …"
              maxLength={400}
              required
              value={reference}
              onChange={(e) => setReference(e.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="federation-owner">Owner</Label>
            <Input
              id="federation-owner"
              maxLength={200}
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id="federation-verified"
              checked={verified}
              onCheckedChange={(checked) => setVerified(checked === true)}
            />
            <Label htmlFor="federation-verified" className="font-normal">
              I checked this issuer and subject in the provider just now
            </Label>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={saving}>
              Save federation
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
