import { Schema } from "effect"
import type { Html } from "effect/ui/html"
import { AlertDialog, Menu, Tabs } from "effect/ui/kit"
import type { Bundles, Federation, LedgerConflict, SecretInfo } from "../src/admin-api"
import { AUDIT_PAGE_SIZE, Call, LoadOlder } from "./data"
import {
  AUDIT_FILTERS,
  type Audit,
  type AuditFilter,
  day,
  type Grant,
  outcomeTone,
  plural,
  principalLabel,
  PROVIDERS,
  rotation,
  when,
} from "./format"
import { AdminMessage, type AdminModel, Filter } from "./messages"
import * as ui from "./view"

// The admin page's three pages, as view functions of the root's `h`. They
// hold no state: every click is one of the root's messages.

type H = Html.H<AdminMessage>
type Data = typeof Bundles.Type

const table = (h: H, cls: string, ...children: ReadonlyArray<ui.Kid<AdminMessage>>) =>
  h.div
    .class("relative w-full overflow-x-auto")
    .children(h.table.class("w-full caption-bottom text-sm", cls).children(...children))

const head = (
  h: H,
  cells: ReadonlyArray<readonly [label: string, cls: string]>,
  ...cls: ReadonlyArray<string>
) =>
  h.thead
    .class("bg-muted/40", ...cls)
    .children(
      h.tr
        .class("border-b")
        .children(cells.map(([label, c]) => h.th.class(ui.headCell, c).children(label))),
    )

const Stat = (h: H, label: string, value: number, detail: string) =>
  h.div
    .class("flex flex-col gap-0.5 px-3 py-3 sm:gap-1 sm:p-5")
    .children(
      h.span.class("text-xs text-muted-foreground sm:text-sm").children(label),
      h.span.class("text-xl font-medium tabular-nums sm:text-3xl").children(String(value)),
      h.span.class("hidden text-xs text-muted-foreground sm:block").children(detail),
    )

// Whether a secret sits under its environment's active data key, wrapped
// by the current wrapping key.
const keyPill = (h: H, current: boolean) =>
  current ? ui.StatusPill(h, "success", "Current key") : ui.StatusPill(h, "warning", "Older key")
const isCurrent = (data: Data, dataKeyVersion: number | null, s: typeof SecretInfo.Type) =>
  s.wrapping_key_id === data.wrappingKeyId && s.data_key_version === dataKeyVersion

// Why the ledger refuses this environment, and the way out.
const Conflict = (h: H, bundle: string, id: string, conflict: typeof LedgerConflict.Type) => {
  const m = (text: string) => h.span.class(ui.mono).children(text)
  const message = {
    recreated: [
      "The ledger holds this name under ",
      m(conflict.ledger.id),
      ", and its secrets may belong to that environment. To let them go and use the new ID, retire the name:",
    ],
    renamed: [
      "The ledger has ",
      m(id),
      " as ",
      m(conflict.ledger.name),
      ". An ID can't move to another name: rename it back, or give this environment a new ID.",
    ],
    retired: [m(id), " was retired and can't be used again. Give this environment a new ID."],
  }[conflict.kind]
  return h.div
    .class("flex gap-2 border-t bg-muted/40 px-5 py-3 text-sm")
    .children(
      ui.icon(h, "triangleAlert", "mt-0.5 text-warning"),
      h.div
        .class("min-w-0 space-y-1.5")
        .children(
          h.p("Exchanges and changes are refused. ", ...message),
          conflict.kind === "recreated" &&
            h.code
              .class("block rounded-md bg-muted px-2 py-1 font-mono text-xs break-words")
              .children(`portona-ledger retire ${bundle} --by you@example.com`),
        ),
    )
}

// Grants come from the deployment's configuration, so they are read-only.
const GrantList = (h: H, grants: ReadonlyArray<Grant>, now: number) =>
  h.div(
    h.div.class(ui.sectionLabel).children("Grants"),
    h.ul.class("divide-y border-t").children(
      grants.map((g) =>
        h.li
          .key(g.id)
          .class(
            "flex flex-col gap-1 px-5 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6",
          )
          .children(
            h.div
              .class("min-w-0")
              .children(
                h.div.class("font-mono font-medium break-all").children(g.id),
                h.div.class("text-muted-foreground").children(principalLabel(g.principal)),
                h.div.class("text-xs text-muted-foreground").children(g.note),
              ),
            h.div
              .class("flex shrink-0 flex-col items-start gap-1 sm:items-end")
              .children(
                h.span
                  .class("font-mono text-xs break-all sm:text-right")
                  .children(g.names ? g.names.join(", ") : "All secrets"),
                g.expires !== undefined &&
                  (Date.parse(g.expires) <= now
                    ? ui.StatusPill(h, "warning", `Expired ${day(g.expires)}`)
                    : ui.StatusPill(h, "info", `Until ${day(g.expires)}`)),
              ),
          ),
      ),
    ),
  )

// Owner, rotation date and notes under a secret's name, when it has any.
const DetailsLine = (h: H, { owner, expires_at, notes }: typeof SecretInfo.Type, now: number) => {
  if (!owner && !expires_at && !notes) return null
  const rotate = expires_at ? rotation(expires_at, now) : null
  return h.div
    .class("mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground")
    .children(
      owner && h.span(owner),
      rotate &&
        (rotate.attention
          ? ui.StatusPill(h, "warning", rotate.label)
          : h.span.class(ui.mono).children(rotate.label)),
      notes && h.span.class("min-w-0 truncate").attr("title", notes).children(notes),
    )
}

const iconButton = (h: H, name: ui.IconName, label: string, message: AdminMessage) =>
  h.button
    .class(ui.button("ghost", "icon-sm"))
    .attrs({ type: "button", "aria-label": label })
    .on("click", message)
    .children(ui.icon(h, name))

const SecretRows = (
  h: H,
  data: Data,
  bundle: string,
  configured: boolean,
  dataKeyVersion: number | null,
  rows: ReadonlyArray<typeof SecretInfo.Type>,
  now: number,
) =>
  table(
    h,
    "table-fixed",
    head(
      h,
      [
        ["Name", "pl-5"],
        ["Version", "hidden w-24 sm:table-cell"],
        ["Key", "hidden w-36 sm:table-cell"],
        ["Updated", "hidden w-64 sm:table-cell"],
        ["", "w-28 pr-5 sm:w-32"],
      ],
      "border-t",
    ),
    h.tbody.children(
      rows.map((s) => {
        const current = isCurrent(data, dataKeyVersion, s)
        return h.tr
          .key(s.name)
          .class(ui.row, "h-14")
          .children(
            h.td.class(ui.cell, "pl-5 whitespace-normal sm:truncate").children(
              h.div.class("font-mono break-all sm:truncate").children(s.name),
              DetailsLine(h, s, now),
              // On phones the other columns are hidden and their values stack here.
              h.div
                .class("mt-1 flex flex-col gap-1 sm:hidden")
                .children(
                  h.div
                    .class("flex items-center gap-2")
                    .children(
                      h.span.class("font-mono text-xs tabular-nums").children(`v${s.version}`),
                      keyPill(h, current),
                    ),
                  h.div
                    .class("text-xs text-muted-foreground")
                    .children(
                      h.span.class(ui.mono).children(when(s.updated_at)),
                      ` by ${s.updated_by}`,
                    ),
                ),
            ),
            h.td
              .class(ui.cell, "hidden font-mono tabular-nums sm:table-cell")
              .children(`v${s.version}`),
            h.td.class(ui.cell, "hidden sm:table-cell").children(keyPill(h, current)),
            h.td
              .class(ui.cell, "hidden sm:table-cell")
              .children(
                h.div.class("font-mono text-xs").children(when(s.updated_at)),
                h.div.class("text-muted-foreground").children(s.updated_by),
              ),
            h.td.class(ui.cell, "pr-5 text-right").children(
              h.div.class("flex justify-end gap-1").children(
                iconButton(
                  h,
                  "notebookPen",
                  `Edit details of ${s.name}`,
                  AdminMessage.OpenedForm({
                    form: { _tag: "Details", secret: s },
                  }),
                ),
                configured &&
                  iconButton(
                    h,
                    "pencil",
                    `Replace ${s.name}`,
                    AdminMessage.OpenedForm({
                      form: { _tag: "Secret", bundle, name: s.name },
                    }),
                  ),
                iconButton(
                  h,
                  "trash",
                  `Delete ${s.name}`,
                  AdminMessage.ClickedDelete({
                    deletion: { _tag: "DeleteSecret", bundle, name: s.name },
                  }),
                ),
              ),
            ),
          )
      }),
    ),
  )

// Providers that trust a workload's OIDC token directly: no secret stored.
const FederationList = (h: H, federations: ReadonlyArray<typeof Federation.Type>) =>
  h.div(
    h.div.class(ui.sectionLabel).children("Federations"),
    h.ul.class("divide-y border-t").children(
      federations.map((f) =>
        h.li
          .key(f.name)
          .class("flex items-start justify-between gap-4 px-5 py-3")
          .children(
            h.div
              .class("flex min-w-0 items-start gap-3")
              .children(
                ui.IconTile(h, "link2"),
                h.div
                  .class("min-w-0")
                  .children(
                    h.div
                      .class("flex flex-wrap items-center gap-2")
                      .children(
                        h.span.class("font-mono font-medium").children(f.name),
                        h.span
                          .class("text-muted-foreground")
                          .children(PROVIDERS[f.provider] ?? f.provider),
                        f.verified_at
                          ? ui.StatusPill(h, "success", `Verified ${day(f.verified_at)}`)
                          : ui.StatusPill(h, "warning", "Unverified"),
                      ),
                    h.div
                      .class("font-mono text-xs break-all text-muted-foreground")
                      .children(f.subject),
                    h.div
                      .class("text-xs break-words text-muted-foreground")
                      .children(f.reference, f.owner && ` · ${f.owner}`),
                  ),
              ),
            h.div.class("flex shrink-0 gap-1").children(
              iconButton(
                h,
                "badgeCheck",
                `Mark ${f.name} verified`,
                AdminMessage.ClickedVerify({ federation: f }),
              ).attr("title", "Checked against the provider just now"),
              iconButton(
                h,
                "trash",
                `Delete ${f.name}`,
                AdminMessage.ClickedDelete({
                  deletion: {
                    _tag: "DeleteFederation",
                    bundle: f.bundle,
                    name: f.name,
                  },
                }),
              ),
            ),
          ),
      ),
    ),
  )

const ADD_ITEMS = [
  { value: "secret", label: "Secret" },
  { value: "federation", label: "Federation" },
]

// An environment's Add menu: a secret, or a federation.
const AddMenu = (h: H, bundle: string, open: boolean) =>
  Menu(h, {
    key: bundle,
    props: { open, items: ADD_ITEMS, align: "end" },
    onEmit: {
      Picked: ({ value }) => AdminMessage.PickedAdd({ bundle, value }),
      RequestedOpen: () => AdminMessage.ToggledMenu({ menu: bundle }),
      RequestedClose: () => AdminMessage.ToggledMenu({ menu: null }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.div(
        menu
          .trigger({ element: h.button.class(ui.button("outline", "sm")) })
          .children(ui.icon(h, "plus"), "Add", ui.icon(h, "chevronDown")),
        menu.positioner(h.div.class(ui.menuPositioner)).children(
          menu.popup(h.div.class(ui.menuPopup)).children(
            menu
              .item({ element: h.div.class(ui.menuItem), value: "secret" })
              .children(ui.icon(h, "keyRound"), "Secret"),
            menu
              .item({
                element: h.div.class(ui.menuItem),
                value: "federation",
              })
              .children(ui.icon(h, "link2"), "Federation"),
          ),
        ),
      ),
  })

export const EnvironmentsPage = (
  h: H,
  data: Data,
  audit: ReadonlyArray<Audit>,
  model: AdminModel,
  now: number,
) => {
  const secrets = data.bundles.flatMap((b) => b.secrets)
  const stale = secrets.filter((s) => s.wrapping_key_id !== data.wrappingKeyId)
  const unconfigured = data.bundles.filter((b) => !b.environment).length
  const exchanges = audit.filter((row) => row.action === "exchange")
  const granted = exchanges.filter((row) => row.outcome === "ok").length
  return [
    ui.PageHeader(
      h,
      "Environments",
      "The secrets each environment hands to the workloads its grants admit, and the providers it federates with instead.",
    ),
    h.div.class(ui.card).children(
      h.div
        .class("grid grid-cols-4 divide-x")
        .children(
          Stat(
            h,
            "Environments",
            data.bundles.length,
            unconfigured ? `${unconfigured} not configured` : "All configured",
          ),
          Stat(h, "Secrets", secrets.length, "Values never shown"),
          Stat(h, "Granted", granted, "Recent exchanges"),
          Stat(h, "Refused", exchanges.length - granted, "Recent exchanges"),
        ),
      h.div.class("flex items-center gap-2 border-t bg-muted/40 px-5 py-3 text-sm").children(
        ...(stale.length > 0
          ? [
              ui.icon(h, "triangleAlert", "text-warning"),
              h.span(
                `${stale.length} ${stale.length === 1 ? "secret's data key is" : "secrets' data keys are"} wrapped by an older key.`,
              ),
              h.button
                .class(ui.button("outline", "sm"), "ml-auto")
                .attr("type", "button")
                .on("click", AdminMessage.SelectedPage({ page: "keys" }))
                .children("Re-wrap"),
            ]
          : [
              ui.icon(h, "info", "text-muted-foreground"),
              h.span(
                "Every data key is wrapped by the current key ",
                h.span.class(ui.mono).children(data.wrappingKeyId),
                ".",
              ),
            ]),
      ),
    ),
    ...data.bundles.map(
      ({ bundle, environment, ledger, dataKeyVersion, grants, secrets: rows, federations }) => {
        const configured = environment !== undefined
        const conflict = typeof ledger === "object" && ledger !== null ? ledger : undefined
        return h.div
          .key(bundle)
          .class(ui.card)
          .children(
            h.div
              .class("flex items-center justify-between gap-4 px-5 py-4")
              .children(
                h.div
                  .class("flex min-w-0 items-center gap-3")
                  .children(
                    ui.IconTile(h, "package", configured && !conflict ? "neutral" : "warning"),
                    h.div
                      .class("min-w-0")
                      .children(
                        h.div
                          .class("flex flex-wrap items-center gap-2")
                          .children(
                            h.span.class("font-mono font-medium break-all").children(bundle),
                            environment?.protected === true &&
                              ui.StatusPill(h, "info", "Protected"),
                            conflict && ui.StatusPill(h, "warning", "ID conflict"),
                          ),
                        h.div
                          .class("text-muted-foreground")
                          .children(
                            plural(rows.length, "secret", "secrets"),
                            environment?.id &&
                              h.span
                                .class("ml-2 hidden font-mono text-xs sm:inline")
                                .children(environment.id),
                            !configured &&
                              h.span
                                .class(
                                  "ml-2 rounded-sm bg-warning/10 px-1.5 py-0.5 text-xs text-warning",
                                )
                                .children("Not configured"),
                          ),
                      ),
                  ),
                configured && !conflict && AddMenu(h, bundle, model.menu === bundle),
              ),
            conflict && environment?.id && Conflict(h, bundle, environment.id, conflict),
            grants.length > 0 && GrantList(h, grants, now),
            rows.length === 0
              ? h.p
                  .class("border-t px-5 py-4 text-muted-foreground")
                  .children("No secrets yet. Add one to start handing it out.")
              : SecretRows(h, data, bundle, configured, dataKeyVersion, rows, now),
            federations.length > 0 && FederationList(h, federations),
          )
      },
    ),
  ]
}

// Tabs over the kit's: the active one is the Model's.
export const TabBar = <V extends string>(
  h: H,
  key: string,
  value: V,
  tabs: ReadonlyArray<readonly [value: V, label: string]>,
  select: (value: string) => AdminMessage | undefined,
  ...cls: ReadonlyArray<string>
) =>
  Tabs(h, {
    key,
    props: { value, tabs: tabs.map(([value]) => ({ value })) },
    onEmit: { Selected: ({ value }) => select(value) },
    view: (t) =>
      t
        .root(h.div.class(...cls))
        .children(
          t
            .list(h.div.class(ui.tabList, "w-full"))
            .children(
              tabs.map(([v, label]) =>
                t.tab({ element: h.button.key(v).class(ui.tab), value: v }).children(label),
              ),
            ),
        ),
  })

export const AuditPage = (h: H, audit: ReadonlyArray<Audit>, filter: AuditFilter) => {
  const rows = audit.filter(AUDIT_FILTERS[filter].keep)
  const outcome = (row: Audit) =>
    ui.StatusPill(h, outcomeTone(row.outcome), h.span.class(ui.mono).children(row.outcome))
  return [
    h.div.class("flex flex-wrap items-end justify-between gap-4").children(
      ui.PageHeader(h, "Audit log", "Every exchange and change, newest first. Kept for 90 days."),
      TabBar(
        h,
        "filter",
        filter,
        Object.entries(AUDIT_FILTERS).map(
          ([value, { label }]) => [value as AuditFilter, label] as const,
        ),
        (value) =>
          Schema.is(Filter)(value) ? AdminMessage.SelectedFilter({ filter: value }) : undefined,
      ),
    ),
    h.div.class(ui.card).children(
      rows.length === 0
        ? h.p.class("px-5 py-4 text-muted-foreground").children("Nothing recorded yet.")
        : table(
            h,
            "",
            head(h, [
              ["When", "hidden pl-5 sm:table-cell"],
              ["Event", "pl-5 sm:pl-2"],
              ["Outcome", "hidden sm:table-cell"],
              ["Actor", "hidden pr-5 sm:table-cell"],
            ]),
            h.tbody.children(
              rows.map((row) =>
                h.tr
                  .key(String(row.id))
                  .class(ui.row, "h-14")
                  .children(
                    h.td
                      .class(ui.cell, "hidden pl-5 font-mono text-xs sm:table-cell")
                      .children(when(row.at)),
                    h.td
                      .class(ui.cell, "py-3 pr-5 pl-5 whitespace-normal sm:py-2 sm:pr-2 sm:pl-2")
                      .children(
                        h.div(
                          h.span.class("font-medium").children(row.action.replace("_", " ")),
                          " ",
                          h.span.class(ui.mono).children(row.bundle),
                        ),
                        row.names.length > 0 &&
                          h.div
                            .class(
                              "font-mono text-xs break-all text-muted-foreground sm:break-normal",
                            )
                            .children(row.names.join(", ")),
                        row.grant_ids &&
                          h.div
                            .class("text-xs text-muted-foreground")
                            .children(
                              "via ",
                              h.span.class(ui.mono).children(row.grant_ids.join(", ")),
                            ),
                        // On phones the other columns are hidden and their values stack here.
                        h.div
                          .class("mt-1 flex flex-col items-start gap-1 sm:hidden")
                          .children(
                            outcome(row),
                            h.div
                              .class("text-xs text-muted-foreground")
                              .children(
                                h.span.class(ui.mono).children(when(row.at)),
                                ` by ${row.actor}`,
                              ),
                            row.thread_id &&
                              h.div
                                .class("font-mono text-xs text-muted-foreground")
                                .children(row.thread_id),
                          ),
                      ),
                    h.td.class(ui.cell, "hidden sm:table-cell").children(outcome(row)),
                    h.td
                      .class(ui.cell, "hidden pr-5 sm:table-cell")
                      .children(
                        h.div(row.actor),
                        row.thread_id &&
                          h.div
                            .class("font-mono text-xs text-muted-foreground")
                            .children(row.thread_id),
                      ),
                  ),
              ),
            ),
          ),
      audit.length > 0 &&
        audit.length % AUDIT_PAGE_SIZE === 0 &&
        h.div
          .class("flex justify-center border-t px-5 py-3")
          .children(
            h.button
              .class(ui.button("outline", "sm"))
              .attr("type", "button")
              .disabled(h.isRunning(LoadOlder))
              .on("click", AdminMessage.ClickedOlder())
              .children("Load older entries"),
          ),
    ),
  ]
}

export const KeysPage = (h: H, data: Data) => {
  const all = data.bundles.flatMap((b) => b.secrets)
  // Secrets by the wrapping key their data key is wrapped with.
  const counts = new Map<string, number>([[data.wrappingKeyId, 0]])
  if (data.previousWrappingKeyId) counts.set(data.previousWrappingKeyId, 0)
  for (const s of all) counts.set(s.wrapping_key_id, (counts.get(s.wrapping_key_id) ?? 0) + 1)
  const onPrevious = all.filter((s) => s.wrapping_key_id !== data.wrappingKeyId).length
  const environments = data.bundles.filter((b) => b.dataKeyVersion !== null)
  const pending = h.isRunning(Call)
  return [
    ui.PageHeader(
      h,
      "Keys",
      "Each environment's secrets are encrypted with AES-256-GCM under its own data key, wrapped by the Worker's wrapping key.",
    ),
    h.div.class(ui.card).children(
      h.div.class("flex items-center justify-between gap-4 px-5 py-4").children(
        h.div
          .class("flex min-w-0 items-center gap-3")
          .children(
            ui.IconTile(h, "keyRound"),
            h.div
              .class("min-w-0")
              .children(
                h.div.class("font-medium").children("Wrapping key"),
                h.div
                  .class("text-muted-foreground")
                  .children(
                    data.previousWrappingKeyId === null
                      ? "Every data key is wrapped by the current key."
                      : onPrevious === 0
                        ? "Rotation re-wrapped: delete PORTONA_WRAPPING_KEY_PREVIOUS."
                        : `Rotating: ${plural(onPrevious, "secret's data key is", "secrets' data keys are")} still wrapped by the previous key.`,
                  ),
              ),
          ),
        h.button
          .class(ui.button("outline", "sm"))
          .attr("type", "button")
          .disabled(data.previousWrappingKeyId === null || onPrevious === 0 || pending)
          .on("click", AdminMessage.ClickedRewrap())
          .children(ui.icon(h, "refreshCw"), "Re-wrap", ui.wide(h, " with the current key")),
      ),
      table(
        h,
        "",
        head(
          h,
          [
            ["Key id", "pl-5"],
            ["Status", ""],
            ["Secrets", "pr-5 text-right"],
          ],
          "border-t",
        ),
        h.tbody.children(
          [...counts].map(([id, count]) =>
            h.tr
              .key(id)
              .class(ui.row, "h-12")
              .children(
                h.td.class(ui.cell, "pl-5 font-mono").children(id),
                h.td
                  .class(ui.cell)
                  .children(
                    id === data.wrappingKeyId
                      ? ui.StatusPill(h, "success", "Current", ui.wide(h, " key"))
                      : id === data.previousWrappingKeyId
                        ? ui.StatusPill(h, "warning", "Previous", ui.wide(h, " key"))
                        : ui.StatusPill(h, "destructive", "Not loaded"),
                  ),
                h.td
                  .class(ui.cell, "pr-5 text-right font-mono tabular-nums")
                  .children(String(count)),
              ),
          ),
        ),
      ),
      ui.CardNote(
        h,
        ui.icon(h, "info", "mt-0.5"),
        h.span(
          "Rotate it with ",
          h.span.class(ui.mono).children("portona-keys rotate"),
          ", which escrows the new key to your team's age post-quantum recipients before the Worker gets it. Keep every escrow, and at least one recipient's identity, for as long as a backup needs its key.",
        ),
      ),
    ),
    h.div.class(ui.card).children(
      h.div
        .class("flex items-center gap-3 px-5 py-4")
        .children(
          ui.IconTile(h, "keyRound"),
          h.div
            .class("min-w-0")
            .children(
              h.div.class("font-medium").children("Data keys"),
              h.div
                .class("text-muted-foreground")
                .children(
                  "Rotating one re-encrypts its environment's secrets under a new data key, then deletes the old one.",
                ),
            ),
        ),
      environments.length === 0
        ? h.div
            .class("border-t px-5 py-4 text-muted-foreground")
            .children("An environment gets its data key with its first secret.")
        : table(
            h,
            "",
            head(
              h,
              [
                ["Environment", "pl-5"],
                ["Data key", ""],
                ["Secrets", "hidden text-right sm:table-cell"],
                ["", "pr-5"],
              ],
              "border-t",
            ),
            h.tbody.children(
              environments.map((b) => {
                const older = b.secrets.filter((s) => s.data_key_version !== b.dataKeyVersion)
                return h.tr
                  .key(b.bundle)
                  .class(ui.row, "h-12")
                  .children(
                    h.td
                      .class(ui.cell, "pl-5 font-mono break-all whitespace-normal")
                      .children(b.bundle),
                    h.td
                      .class(ui.cell)
                      .children(
                        h.div
                          .class("flex items-center gap-2")
                          .children(
                            h.span.class("font-mono tabular-nums").children(`v${b.dataKeyVersion}`),
                            older.length > 0 &&
                              ui.StatusPill(h, "warning", `${older.length} on older`),
                          ),
                      ),
                    h.td
                      .class(ui.cell, "hidden text-right font-mono tabular-nums sm:table-cell")
                      .children(String(b.secrets.length)),
                    h.td.class(ui.cell, "pr-5 text-right").children(
                      b.environment !== undefined &&
                        h.button
                          .class(ui.button("outline", "sm"))
                          .attr("type", "button")
                          .disabled(pending)
                          .on("click", AdminMessage.ClickedRotate({ bundle: b.bundle }))
                          .children("Rotate"),
                    ),
                  )
              }),
            ),
          ),
    ),
  ]
}

// The one confirmation the page asks for: a deletion.
export const ConfirmDelete = (h: H, deletion: AdminModel["confirm"]) =>
  AlertDialog(h, {
    key: "confirm",
    props: { open: deletion !== null },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => AdminMessage.ClosedConfirm(),
      Settled: () => undefined,
    },
    view: (a) =>
      h.div(
        deletion &&
          a
            .portal(h.div)
            ?.children(
              a.backdrop(h.div.class(ui.backdrop)),
              a
                .viewport(h.div)
                .children(
                  a
                    .popup(h.div.class(ui.alertPopup))
                    .children(
                      h.div
                        .class("grid gap-1.5 text-center")
                        .children(
                          a
                            .title(h.h2.class("text-base font-medium"))
                            .children(`Delete ${deletion.name}?`),
                          a
                            .description(h.p.class("text-sm text-balance text-muted-foreground"))
                            .children(
                              deletion._tag === "DeleteSecret"
                                ? `Workloads using ${deletion.bundle} stop receiving it at their next exchange. This can't be undone.`
                                : "This removes Portona's record only. The provider keeps trusting the workload until you remove it there too.",
                            ),
                        ),
                      h.div
                        .class(ui.dialogFooter, "grid grid-cols-2")
                        .children(
                          a
                            .initialFocus(a.close(h.button.class(ui.button("outline"))))
                            .children("Cancel"),
                          h.button
                            .class(ui.button("destructive"))
                            .attr("type", "button")
                            .on("click", AdminMessage.ConfirmedDelete())
                            .children("Delete"),
                        ),
                    ),
                ),
            ),
      ),
  })
