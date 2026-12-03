import { Redacted, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Dialog } from "effect/ui/kit"
import { SecretInfo } from "../src/admin-api"
import { Change } from "./data"
import { PROVIDERS } from "./format"
import * as ui from "./view"

// The admin page's three forms, each in a modal dialog. A form only collects
// a change: it emits it, and the page makes it, so a save outlives the
// dialog. Validation is the browser's, from `required` and `pattern`, as no
// kit Form (which sets `novalidate`) is used.

const FormEvents = UiSchema.TaggedEnum({ Submitted: { change: Change }, Closed: {} })

// The dialog around a form: open while it is mounted.
const Modal = <M>(
  h: Html.H<M>,
  closed: M,
  submitted: M,
  title: ui.Kid<M>,
  description: ui.Kid<M>,
  submit: string,
  disabled: boolean,
  ...fields: ReadonlyArray<ui.Kid<M>>
) =>
  Dialog(h, {
    props: { open: true },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => closed,
      Settled: () => undefined,
    },
    // The portal is drawn in the top layer; its holder is empty in the page.
    view: (dialog) =>
      h.div(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class(ui.backdrop)),
          dialog.viewport(h.div).children(
            dialog.popup(h.div.class(ui.dialogPopup)).children(
              dialog
                .close(h.button.class(ui.button("ghost", "icon-sm"), "absolute top-2 right-2"))
                .attr("aria-label", "Close")
                .children(ui.icon(h, "x")),
              h.form
                .class("grid gap-4")
                .on("submit", submitted)
                .children(
                  h.div
                    .class("flex flex-col gap-2")
                    .children(
                      dialog.title(h.h2.class(ui.dialogTitle)).children(title),
                      dialog.description(h.p.class(ui.dialogDescription)).children(description),
                    ),
                  ...fields,
                  h.div
                    .class(ui.dialogFooter)
                    .children(
                      dialog.close(h.button.class(ui.button("outline"))).children("Cancel"),
                      h.button
                        .class(ui.button("primary"))
                        .attr("type", "submit")
                        .disabled(disabled)
                        .children(submit),
                    ),
                ),
            ),
          ),
        ),
      ),
  })

const field = <M>(h: Html.H<M>, id: string, text: string, control: ui.Kid<M>) =>
  h.div
    .class("grid gap-2")
    .children(h.label.class(ui.label).attr("for", id).children(text), control)

const select = <M>(
  h: Html.H<M>,
  id: string,
  value: string,
  options: ReadonlyArray<readonly [value: string, label: string]>,
  pick: (value: string) => M,
  ...cls: ReadonlyArray<string>
) =>
  h.div.class("relative").children(
    h.select
      .id(id)
      .class(
        "h-8 w-full appearance-none rounded-lg border border-input bg-transparent pr-8 pl-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50",
        ...cls,
      )
      .value(value)
      .on("change", ({ value }) => pick(value))
      .children(options.map(([v, label]) => h.option.key(v).attr("value", v).children(label))),
    ui.icon(h, "chevronDown", "pointer-events-none absolute top-2 right-2.5 text-muted-foreground"),
  )

// Names a secret takes: those of an environment variable.
const SECRET_NAME = "[A-Z_][A-Z0-9_]*"

const SecretMessage = UiSchema.TaggedEnum({
  PickedBundle: { bundle: Schema.String },
  UpdatedName: { name: Schema.String },
  // Wrapped as it leaves the input, so the message log shows <redacted>.
  UpdatedValue: { value: Schema.Redacted(Schema.String) },
  Submitted: {},
  RequestedClose: {},
})

// Sets a secret, or stores a new version of one (`name` set).
export const SecretForm = Html.component({
  name: "SecretForm",
  props: Schema.Struct({
    bundles: Schema.Array(Schema.String),
    bundle: Schema.String,
    name: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({
    bundle: Schema.String,
    name: Schema.String,
    value: Schema.Redacted(Schema.String),
  }),
  message: SecretMessage,
  events: FormEvents,
}).make({
  init: ($) => ({ bundle: $.props.bundle, name: $.props.name ?? "", value: Redacted.make("") }),
  update: {
    PickedBundle: ($, { bundle }) => $.evolve({ bundle }),
    UpdatedName: ($, { name }) => $.evolve({ name }),
    UpdatedValue: ($, { value }) => $.evolve({ value }),
    // The form stops holding the value as soon as it hands it on.
    Submitted: ($) =>
      $.model.bundle === ""
        ? $.model
        : $.evolve({ value: Redacted.make("") }).emit(
            FormEvents.Submitted({
              change: {
                _tag: "SetSecret",
                bundle: $.model.bundle,
                name: $.model.name,
                value: $.model.value,
              },
            }),
          ),
    RequestedClose: ($) => $.evolve({ value: Redacted.make("") }).emit(FormEvents.Closed()),
  },
  view: (h, model) => {
    const replacing = h.props.name
    const ids = { bundle: h.id("bundle"), name: h.id("name"), value: h.id("value") }
    return Modal(
      h,
      SecretMessage.RequestedClose(),
      SecretMessage.Submitted(),
      replacing === null
        ? "Set a secret"
        : h.span("Replace ", h.span.class(ui.mono).children(replacing)),
      h.span(
        replacing === null
          ? "Saving an existing name stores a new version."
          : h.span(
              "Stores a new version in ",
              h.span.class(ui.mono).children(model.bundle),
              ". Workloads get the new value on their next exchange.",
            ),
        " The value is encrypted at once and never shown again.",
      ),
      "Save secret",
      model.bundle === "",
      replacing === null &&
        field(
          h,
          ids.bundle,
          "Environment",
          select(
            h,
            ids.bundle,
            model.bundle,
            h.props.bundles.map((b) => [b, b] as const),
            (bundle) => SecretMessage.PickedBundle({ bundle }),
            "font-mono",
          ),
        ),
      replacing === null &&
        field(
          h,
          ids.name,
          "Name",
          h.input
            .id(ids.name)
            .class(ui.input, "font-mono")
            .attrs({
              "aria-label": "Secret name",
              placeholder: "EMDASH_TOKEN",
              pattern: SECRET_NAME,
              title: "Uppercase letters, digits and underscores, as an environment variable",
              required: "",
            })
            .value(model.name)
            .on("input", ({ value }) => SecretMessage.UpdatedName({ name: value })),
        ),
      field(
        h,
        ids.value,
        replacing === null ? "Value" : "New value",
        // Unwrapped only to fill the input; wrapped again before it leaves.
        h.input
          .id(ids.value)
          .class(ui.input)
          .attrs({
            "aria-label": "Secret value",
            type: "password",
            autocomplete: "off",
            required: "",
          })
          .value(Redacted.value(model.value))
          .on("input", ({ value }) => SecretMessage.UpdatedValue({ value: Redacted.make(value) })),
      ),
    )
  },
})

const DetailsField = Schema.Literals(["owner", "expires", "notes"])
const DetailsMessage = UiSchema.TaggedEnum({
  Edited: { field: DetailsField, value: Schema.String },
  Submitted: {},
  RequestedClose: {},
})

// Who looks after a secret, when to rotate it, and notes. Never its value.
export const DetailsForm = Html.component({
  name: "DetailsForm",
  props: Schema.Struct({ secret: SecretInfo }),
  model: Schema.Struct({ owner: Schema.String, expires: Schema.String, notes: Schema.String }),
  message: DetailsMessage,
  events: FormEvents,
}).make({
  init: ({ props: { secret } }) => ({
    owner: secret.owner ?? "",
    expires: secret.expires_at ?? "",
    notes: secret.notes ?? "",
  }),
  update: {
    Edited: ($, { field, value }) => $.evolve({ [field]: value }),
    Submitted: ($) =>
      $.emit(
        FormEvents.Submitted({
          change: {
            _tag: "SaveDetails",
            bundle: $.props.secret.bundle,
            name: $.props.secret.name,
            owner: $.model.owner.trim() || null,
            expires_at: $.model.expires || null,
            notes: $.model.notes.trim() || null,
          },
        }),
      ),
    RequestedClose: ($) => $.emit(FormEvents.Closed()),
  },
  view: (h, model) => {
    const edit = (field: typeof DetailsField.Type) => (value: string) =>
      DetailsMessage.Edited({ field, value })
    const ids = { owner: h.id("owner"), expires: h.id("expires"), notes: h.id("notes") }
    return Modal(
      h,
      DetailsMessage.RequestedClose(),
      DetailsMessage.Submitted(),
      h.span("Details of ", h.span.class(ui.mono).children(h.props.secret.name)),
      "Who looks after it, when to rotate it, and where it comes from. Never the value.",
      "Save details",
      false,
      field(
        h,
        ids.owner,
        "Owner",
        h.input
          .id(ids.owner)
          .class(ui.input)
          .attrs({ maxlength: "200", placeholder: "Platform team" })
          .value(model.owner)
          .on("input", ({ value }) => edit("owner")(value)),
      ),
      field(
        h,
        ids.expires,
        "Rotate by",
        h.input
          .id(ids.expires)
          .class(ui.input, "font-mono")
          .attr("type", "date")
          .value(model.expires)
          .on("input", ({ value }) => edit("expires")(value)),
      ),
      field(
        h,
        ids.notes,
        "Notes",
        h.textarea
          .id(ids.notes)
          .class(ui.textarea)
          .attrs({
            maxlength: "2000",
            placeholder: "Issued in the provider's console under Settings → API keys",
          })
          .value(model.notes)
          .on("input", ({ value }) => edit("notes")(value)),
      ),
    )
  },
})

const GITHUB_ISSUER = "https://token.actions.githubusercontent.com"
const Provider = Schema.Literals(["entra", "aws", "gcp", "other"])
const FederationField = Schema.Literals(["name", "issuer", "subject", "reference", "owner"])
const FederationMessage = UiSchema.TaggedEnum({
  Edited: { field: FederationField, value: Schema.String },
  PickedProvider: { provider: Schema.String },
  Toggled: { verified: Schema.Boolean },
  Submitted: {},
  RequestedClose: {},
})

// A provider that trusts a workload's token directly, so no secret is
// stored for it.
export const FederationForm = Html.component({
  name: "FederationForm",
  props: Schema.Struct({ bundle: Schema.String }),
  model: Schema.Struct({
    name: Schema.String,
    provider: Provider,
    issuer: Schema.String,
    subject: Schema.String,
    reference: Schema.String,
    owner: Schema.String,
    verified: Schema.Boolean,
  }),
  message: FederationMessage,
  events: FormEvents,
}).make({
  init: () => ({
    name: "",
    provider: "entra" as const,
    issuer: GITHUB_ISSUER,
    subject: "",
    reference: "",
    owner: "",
    verified: false,
  }),
  update: {
    Edited: ($, { field, value }) => $.evolve({ [field]: value }),
    PickedProvider: ($, { provider }) =>
      Schema.is(Provider)(provider) ? $.evolve({ provider }) : $.model,
    Toggled: ($, { verified }) => $.evolve({ verified }),
    Submitted: ($) =>
      $.emit(
        FormEvents.Submitted({
          change: {
            _tag: "SaveFederation",
            bundle: $.props.bundle,
            name: $.model.name,
            provider: $.model.provider,
            issuer: $.model.issuer,
            subject: $.model.subject,
            reference: $.model.reference,
            owner: $.model.owner.trim() || null,
            verified: $.model.verified,
          },
        }),
      ),
    RequestedClose: ($) => $.emit(FormEvents.Closed()),
  },
  view: (h, model) => {
    const text = (
      field: typeof FederationField.Type,
      label: string,
      attrs: Readonly<Record<string, string>>,
      ...cls: ReadonlyArray<string>
    ) =>
      fieldFor(h, h.id(field), label, model[field], attrs, cls, (value) =>
        FederationMessage.Edited({ field, value }),
      )
    const ids = { provider: h.id("provider"), verified: h.id("verified") }
    return Modal(
      h,
      FederationMessage.RequestedClose(),
      FederationMessage.Submitted(),
      "Record a federation",
      h.span(
        "A provider that trusts a workload's token directly, so ",
        h.span.class(ui.mono).children(h.props.bundle),
        " stores no secret for it. Portona keeps the record; the provider enforces it.",
      ),
      "Save federation",
      false,
      h.div.class("grid gap-4 sm:grid-cols-2").children(
        text(
          "name",
          "Name",
          {
            placeholder: "entra-graph",
            pattern: "[a-z0-9][a-z0-9\\-]*",
            title: "Lowercase letters, digits and hyphens",
            maxlength: "63",
            required: "",
          },
          "font-mono",
        ),
        field(
          h,
          ids.provider,
          "Provider",
          select(h, ids.provider, model.provider, Object.entries(PROVIDERS), (provider) =>
            FederationMessage.PickedProvider({ provider }),
          ),
        ),
      ),
      text(
        "issuer",
        "Trusted issuer",
        { type: "url", pattern: "https://.*", required: "" },
        "font-mono",
      ),
      text(
        "subject",
        "Trusted subject",
        {
          placeholder: "repo:acme@1001/webapp@2002:environment:production",
          maxlength: "400",
          required: "",
        },
        "font-mono",
      ),
      text("reference", "Configured at", {
        placeholder: "Entra app registration webapp-prod, tenant …",
        maxlength: "400",
        required: "",
      }),
      text("owner", "Owner", { maxlength: "200" }),
      h.div.class("flex items-center gap-2").children(
        h.input
          .id(ids.verified)
          .class("size-4 rounded-[4px] accent-primary")
          .attr("type", "checkbox")
          .checked(model.verified)
          .on("change", ({ checked }) => FederationMessage.Toggled({ verified: checked })),
        h.label
          .class(ui.label, "font-normal")
          .attr("for", ids.verified)
          .children("I checked this issuer and subject in the provider just now"),
      ),
    )
  },
})

const fieldFor = <M>(
  h: Html.H<M>,
  id: string,
  label: string,
  value: string,
  attrs: Readonly<Record<string, string>>,
  cls: ReadonlyArray<string>,
  edit: (value: string) => M,
) =>
  field(
    h,
    id,
    label,
    h.input
      .id(id)
      .class(ui.input, ...cls)
      .attrs(attrs)
      .value(value)
      .on("input", ({ value }) => edit(value)),
  )
