import { createFileRoute } from "@tanstack/react-router"
import {
  BookOpen,
  Boxes,
  CircleAlert,
  CircleCheck,
  CircleUser,
  DoorOpen,
  Info,
  KeyRound,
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
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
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
import { cn } from "@/lib/utils"
import type { AuditRow, SecretInfo } from "@/store"

// The admin page renders in the browser and calls the JSON API in
// src/admin.ts, which checks every request. It never receives a secret's
// value; it only sends new ones. Design: .agents/skills/designing-portona-ui.
export const Route = createFileRoute("/admin/")({ ssr: false, component: Admin })

type Bundle = { bundle: string; configured: boolean; secrets: Array<SecretInfo> }
type Bundles = { admin: string; keyId: string; maintenance: boolean; bundles: Array<Bundle> }
type View = "bundles" | "audit" | "keys"
type Notice = { ok: boolean; text: string }

const AUDIT_PAGE_SIZE = 50
const DOCS_URL = "https://github.com/mylescarrick/portona#admin-pages"

const NAV: Array<{ view: View; label: string; icon: LucideIcon }> = [
  { view: "bundles", label: "Bundles", icon: Boxes },
  { view: "audit", label: "Audit log", icon: ScrollText },
  { view: "keys", label: "Master key", icon: KeyRound },
]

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
  const [adding, setAdding] = useState<{ bundle: string; name?: string }>()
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

  const configured = data.bundles.filter((b) => b.configured).map((b) => b.bundle)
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
              onShowKeys={() => setView("keys")}
              onDelete={(bundle, name) =>
                act(`Deleted ${name} from ${bundle}`, () => call("delete", { bundle, name }))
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
  onDelete,
  onShowKeys,
}: {
  data: Bundles
  audit: Array<AuditRow>
  onAdd: (bundle: string, name?: string) => void
  onDelete: (bundle: string, name: string) => Promise<void>
  onShowKeys: () => void
}) {
  const secrets = data.bundles.flatMap((b) => b.secrets)
  const stale = secrets.filter((s) => s.key_id !== data.keyId)
  const unconfigured = data.bundles.filter((b) => !b.configured).length
  const exchanges = audit.filter((row) => row.action === "exchange")
  const granted = exchanges.filter((row) => row.outcome === "ok").length

  return (
    <>
      <PageHeader
        title="Bundles"
        description="The secrets each bundle hands to the workloads its policy admits."
      />
      <Card className="gap-0 py-0">
        <div className="grid grid-cols-4 divide-x">
          <Stat
            label="Bundles"
            value={data.bundles.length}
            detail={unconfigured ? `${unconfigured} not in policies` : "All in policies"}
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

      {data.bundles.map(({ bundle, configured, secrets: rows }) => (
        <Card key={bundle} className="gap-0 py-0">
          <div className="flex items-center justify-between gap-4 px-5 py-4">
            <div className="flex items-center gap-3">
              <IconTile icon={Package} tone={configured ? "neutral" : "warning"} />
              <div>
                <div className="font-mono font-medium">{bundle}</div>
                <div className="text-muted-foreground">
                  {rows.length} {rows.length === 1 ? "secret" : "secrets"}
                  {!configured && (
                    <span className="ml-2 rounded-sm bg-warning/10 px-1.5 py-0.5 text-xs text-warning">
                      Not in policies
                    </span>
                  )}
                </div>
              </div>
            </div>
            {configured && (
              <Button variant="outline" size="sm" onClick={() => onAdd(bundle)}>
                <Plus data-icon="inline-start" />
                Add secret
              </Button>
            )}
          </div>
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
                  <TableHead className={cn(headCell, "w-20 pr-5 sm:w-24")} />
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
        </Card>
      ))}
    </>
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
                      <span className="font-medium">{row.action}</span>{" "}
                      <span className="font-mono">{row.bundle}</span>
                    </div>
                    {row.names.length > 0 && (
                      <div className="font-mono text-xs break-all text-muted-foreground sm:break-normal">
                        {row.names.join(", ")}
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

function KeysView({ data, onReencrypt }: { data: Bundles; onReencrypt: () => Promise<void> }) {
  const counts = new Map<string, number>()
  for (const s of data.bundles.flatMap((b) => b.secrets)) {
    counts.set(s.key_id, (counts.get(s.key_id) ?? 0) + 1)
  }
  const stale = [...counts].filter(([id]) => id !== data.keyId).reduce((n, [, c]) => n + c, 0)
  return (
    <>
      <PageHeader
        title="Master key"
        description="Secrets are encrypted with AES-256-GCM under the Worker's master key."
      />
      <Card className="gap-0 py-0">
        <div className="flex items-center justify-between gap-4 px-5 py-4">
          <div className="flex items-center gap-3">
            <IconTile icon={KeyRound} />
            <div>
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
            Re-encrypt with the current key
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
                    <StatusPill tone="success">Current key</StatusPill>
                  ) : (
                    <StatusPill tone="warning">Older key</StatusPill>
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
  target: { bundle: string; name?: string } | undefined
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
                <Label htmlFor="secret-bundle">Bundle</Label>
                <Select value={target} onValueChange={setTarget}>
                  <SelectTrigger id="secret-bundle" className="w-full font-mono">
                    <SelectValue placeholder="Choose a bundle" />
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
