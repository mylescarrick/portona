import { AsyncResult } from "effect/reactivity"
import { Command, Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { AdminData, Call, type Change, ListAudit, ListBundles, LoadOlder, Reload } from "./data"
import { clock } from "./format"
import { DetailsForm, FederationForm, SecretForm } from "./forms"
import { AdminMessage, AdminModel, type Page } from "./messages"
import { AuditPage, ConfirmDelete, EnvironmentsPage, KeysPage, TabBar } from "./pages"
import * as ui from "./view"

// The admin page: a client-rendered Effect UI app over the admin API, which
// checks every request. It never receives a secret's value; it only sends
// new ones. Design: .agents/skills/designing-portona-ui.

const DOCS_URL = "https://github.com/mylescarrick/portona#admin-pages"

const NAV: ReadonlyArray<readonly [page: Page, label: string, icon: ui.IconName]> = [
  ["bundles", "Environments", "boxes"],
  ["audit", "Audit log", "scrollText"],
  ["keys", "Keys", "keyRound"],
]
const isPage = (value: string): value is Page => NAV.some(([page]) => page === value)

// Makes a change; its notice comes back as a message.
const call = (change: Change) =>
  Call.make({ change }).pipe(Command.map((notice) => AdminMessage.Finished({ notice })))

// Each query reports a fresh load, not one kept while a reload runs.
const fresh = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
  AsyncResult.isSuccess(result) && !result.waiting

const loadedBundles = (result: AsyncResult.AsyncResult<unknown, string>) =>
  fresh(result) ? AdminMessage.LoadedBundles({ at: Date.now() }) : undefined
const loadedAudit = (result: AsyncResult.AsyncResult<unknown, string>) =>
  fresh(result) ? AdminMessage.LoadedAudit() : undefined

// Without its Layers, for Stories and Scenes; `Admin` below has them.
export const AdminNoDeps = Html.component({
  name: "Admin",
  model: AdminModel,
  message: AdminMessage,
  // The return types are spelled out: `bun check` resolves the overloads
  // wrongly for a bare `() => ({})`, which tsc accepts.
  queries: {
    bundles: {
      query: ListBundles,
      args: (): Record<string, never> => ({}),
      onChange: loadedBundles,
    },
    audit: { query: ListAudit, args: (): Record<string, never> => ({}), onChange: loadedAudit },
  },
}).make({
  init: () => ({
    page: "bundles" as const,
    filter: "all" as const,
    notice: null,
    form: null,
    forms: 0,
    confirm: null,
    menu: null,
    older: [],
    loadedAt: null,
  }),
  update: {
    SelectedPage: ($, { page }) => $.evolve({ page, menu: null }),
    SelectedFilter: ($, { filter }) => $.evolve({ filter }),
    ClickedRefresh: ($) => $.run(Reload.make()),
    OpenedForm: ($, { form }) => $.evolve({ form, forms: (n) => n + 1, menu: null }),
    ClosedForm: ($) => $.evolve({ form: null }),
    SubmittedChange: ($, { change }) => $.evolve({ form: null }).run(call(change)),
    ToggledMenu: ($, { menu }) => $.evolve({ menu }),
    PickedAdd: ($, { bundle, value }) =>
      $.evolve({
        menu: null,
        forms: (n) => n + 1,
        form:
          value === "federation"
            ? { _tag: "Federation", bundle }
            : { _tag: "Secret", bundle, name: null },
      }),
    ClickedVerify: ($, { federation: f }) =>
      $.run(
        call({
          _tag: "VerifyFederation",
          bundle: f.bundle,
          name: f.name,
          provider: f.provider as "entra" | "aws" | "gcp" | "other",
          issuer: f.issuer,
          subject: f.subject,
          reference: f.reference,
          owner: f.owner,
          verified: true,
        }),
      ),
    ClickedDelete: ($, { deletion }) => $.evolve({ confirm: deletion }),
    ClosedConfirm: ($) => $.evolve({ confirm: null }),
    ConfirmedDelete: ($) =>
      $.model.confirm === null ? $.model : $.evolve({ confirm: null }).run(call($.model.confirm)),
    ClickedRotate: ($, { bundle }) => $.run(call({ _tag: "Rotate", bundle })),
    ClickedRewrap: ($) => $.run(call({ _tag: "Rewrap" })),
    ClickedOlder: ($) => {
      const last = (
        AsyncResult.isSuccess($.queries.audit) ? [...$.queries.audit.value, ...$.model.older] : []
      ).at(-1)
      return last === undefined
        ? $.model
        : $.run(
            LoadOlder.make({ before: last.id }).pipe(
              Command.map((page) => AdminMessage.LoadedOlder(page)),
            ),
          )
    },
    Finished: ($, { notice }) => $.evolve({ notice }),
    LoadedOlder: ($, { entries, failure }) =>
      failure === null
        ? $.evolve({ older: (older) => [...older, ...entries] })
        : $.evolve({ notice: { ok: false, text: `Could not load: ${failure}` } }),
    LoadedBundles: ($, { at }) => $.evolve({ loadedAt: at }),
    // A reload starts the log from its newest page again.
    LoadedAudit: ($) => $.evolve({ older: [] }),
  },
  view: (h, model) => {
    const data = AsyncResult.value(h.queries.bundles)
    if (data._tag === "None") {
      const failure = AsyncResult.error(h.queries.bundles)
      return h.main
        .class("grid min-h-svh place-items-center text-sm text-muted-foreground")
        .children(failure._tag === "Some" ? `Could not load: ${failure.value}` : "Loading…")
    }
    const bundles = data.value
    const audit = [...AsyncResult.getOrElse(h.queries.audit, () => []), ...model.older]
    const configured = bundles.bundles.filter((b) => b.environment).map((b) => b.bundle)
    const [, title] = NAV.find(([page]) => page === model.page)!
    const refreshing = h.isRunning(Reload)
    const loadedAt = model.loadedAt === null ? null : new Date(model.loadedAt)
    const reloadFailure = AsyncResult.error(h.queries.bundles)
    const notice =
      reloadFailure._tag === "Some"
        ? { ok: false, text: `Could not load: ${reloadFailure.value}` }
        : model.notice

    const navLink = ([page, label, name]: (typeof NAV)[number]) =>
      h.button
        .key(page)
        .class(
          "flex h-8 items-center gap-2 rounded-lg px-2 text-sm text-foreground/80 hover:bg-background/60",
          page === model.page && "bg-background font-medium text-foreground shadow-xs",
        )
        .attrs({ type: "button", "aria-current": page === model.page ? "page" : undefined })
        .on("click", AdminMessage.SelectedPage({ page }))
        .children(ui.icon(h, name, "text-muted-foreground"), label)

    return h.div.class("flex min-h-svh bg-muted/60").children(
      h.aside.class("hidden w-60 shrink-0 flex-col gap-6 p-3 md:flex").children(
        h.div
          .class("flex items-center gap-2 px-2 pt-2")
          .children(
            h.span
              .class("grid size-7 place-items-center rounded-lg bg-brand text-white")
              .children(ui.icon(h, "doorOpen")),
            h.span.class("font-medium").children("Portona"),
          ),
        h.nav.class("flex flex-col gap-0.5").children(NAV.map(navLink)),
        h.div.class("mt-auto flex flex-col gap-0.5").children(
          h.a
            .class(
              "flex h-8 items-center gap-2 rounded-lg px-2 text-sm text-foreground/80 hover:bg-background/60",
            )
            .attr("href", DOCS_URL)
            .children(ui.icon(h, "bookOpen", "text-muted-foreground"), "Docs"),
          h.div
            .class("flex h-8 items-center gap-2 px-2 text-sm text-muted-foreground")
            .children(ui.icon(h, "circleUser"), h.span.class("truncate").children(bundles.admin)),
        ),
      ),
      h.div
        .class(
          "m-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border bg-background md:ml-0",
        )
        .children(
          h.header
            .class("flex h-14 shrink-0 items-center justify-between gap-4 border-b px-6")
            .children(
              // Phones show only the current page, so the actions fit beside it.
              h.nav
                .class("flex items-center gap-2 text-sm text-muted-foreground")
                .children(
                  ...["Portona", "/", "Admin", "/"].map((part) =>
                    h.span.class("hidden sm:inline").children(part),
                  ),
                  h.span.class("text-foreground").children(title),
                ),
              h.div.class("flex items-center gap-2").children(
                loadedAt &&
                  h.time
                    .class("font-mono text-xs text-muted-foreground tabular-nums")
                    .attrs({
                      datetime: loadedAt.toISOString(),
                      title: `Updated at ${clock(loadedAt)}`,
                    })
                    .children(clock(loadedAt)),
                h.button
                  .class(ui.button("outline", "icon"))
                  .attrs({ type: "button", "aria-label": "Refresh", "aria-busy": `${refreshing}` })
                  .on("click", () => (refreshing ? undefined : AdminMessage.ClickedRefresh()))
                  .children(ui.icon(h, "refreshCw", refreshing && "animate-spin")),
                h.button
                  .class(ui.button("primary"))
                  .attrs({ type: "button", "aria-label": "New secret" })
                  .disabled(configured.length === 0)
                  .on(
                    "click",
                    AdminMessage.OpenedForm({
                      form: { _tag: "Secret", bundle: configured[0] ?? "", name: null },
                    }),
                  )
                  .children(ui.icon(h, "plus"), "New", ui.wide(h, " secret")),
              ),
            ),
          h.main.class("flex flex-1 flex-col gap-6 overflow-y-auto p-6").children(
            // The sidebar is hidden below md, so phones switch pages here.
            TabBar(
              h,
              "nav",
              model.page,
              NAV.map(([page, label]) => [page, label] as const),
              (value) => (isPage(value) ? AdminMessage.SelectedPage({ page: value }) : undefined),
              "md:hidden",
            ),
            bundles.maintenance &&
              h.div
                .class(
                  "flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm",
                )
                .attr("role", "alert")
                .children(
                  ui.icon(h, "triangleAlert", "text-warning"),
                  "Maintenance is on: exchanges and changes are refused until PORTONA_MAINTENANCE is removed.",
                ),
            notice &&
              h.div
                .class("flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm")
                .attr("role", "status")
                .children(
                  notice.ok
                    ? ui.icon(h, "circleCheck", "text-success")
                    : ui.icon(h, "circleAlert", "text-destructive"),
                  notice.text,
                ),
            ...(model.page === "bundles"
              ? EnvironmentsPage(h, bundles, audit, model, Date.now())
              : model.page === "audit"
                ? AuditPage(h, audit, model.filter)
                : KeysPage(h, bundles)),
          ),
        ),
      ConfirmDelete(h, model.confirm),
      model.form?._tag === "Secret" &&
        SecretForm(h, {
          key: String(model.forms),
          props: { bundles: configured, bundle: model.form.bundle, name: model.form.name },
          onEmit: {
            Submitted: ({ change }) => AdminMessage.SubmittedChange({ change }),
            Closed: () => AdminMessage.ClosedForm(),
          },
        }),
      model.form?._tag === "Details" &&
        DetailsForm(h, {
          key: String(model.forms),
          props: { secret: model.form.secret },
          onEmit: {
            Submitted: ({ change }) => AdminMessage.SubmittedChange({ change }),
            Closed: () => AdminMessage.ClosedForm(),
          },
        }),
      model.form?._tag === "Federation" &&
        FederationForm(h, {
          key: String(model.forms),
          props: { bundle: model.form.bundle },
          onEmit: {
            Submitted: ({ change }) => AdminMessage.SubmittedChange({ change }),
            Closed: () => AdminMessage.ClosedForm(),
          },
        }),
    )
  },
})

export const Admin = AdminNoDeps.pipe(Component.provide(AdminData))
