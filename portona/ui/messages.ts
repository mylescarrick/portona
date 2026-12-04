import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import {
  AuditRow,
  DeleteFederationRequest,
  DeleteRequest,
  Federation,
  SecretInfo,
} from "../src/admin-api"
import { Change, Notice } from "./data"

// The admin page's state and messages. Fetched data stays in the queries;
// the Model holds only what the admin is doing.

export const Page = Schema.Literals(["bundles", "audit", "keys"])
export type Page = typeof Page.Type
export const Filter = Schema.Literals(["all", "exchanges", "changes", "refused"])

// The form open over the page, if any.
export const Form = Schema.Union([
  // A new secret, or a new version of `name`.
  Schema.TaggedStruct("Secret", { bundle: Schema.String, name: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct("Details", { secret: SecretInfo }),
  Schema.TaggedStruct("Federation", { bundle: Schema.String }),
])

// A deletion waiting for the admin to confirm it.
export const Deletion = Schema.Union([
  Schema.TaggedStruct("DeleteSecret", DeleteRequest.fields),
  Schema.TaggedStruct("DeleteFederation", DeleteFederationRequest.fields),
])

export const AdminModel = Schema.Struct({
  page: Page,
  filter: Filter,
  notice: Schema.NullOr(Notice),
  form: Schema.NullOr(Form),
  // Bumped for each form opened, so each starts afresh.
  forms: Schema.Number,
  confirm: Schema.NullOr(Deletion),
  // The environment whose Add menu is open.
  menu: Schema.NullOr(Schema.String),
  // Audit rows older than the newest page, loaded on request.
  older: Schema.Array(AuditRow),
  loadedAt: Schema.NullOr(Schema.Number),
})
export type AdminModel = typeof AdminModel.Type

export const AdminMessage = UiSchema.TaggedEnum({
  SelectedPage: { page: Page },
  SelectedFilter: { filter: Filter },
  ClickedRefresh: {},
  OpenedForm: { form: Form },
  ClosedForm: {},
  SubmittedChange: { change: Change },
  ToggledMenu: { menu: Schema.NullOr(Schema.String) },
  PickedAdd: { bundle: Schema.String, value: Schema.String },
  ClickedVerify: { federation: Federation },
  ClickedDelete: { deletion: Deletion },
  ClosedConfirm: {},
  ConfirmedDelete: {},
  ClickedRotate: { bundle: Schema.String },
  ClickedRewrap: {},
  ClickedOlder: {},
  Finished: { notice: Notice },
  LoadedOlder: { entries: Schema.Array(AuditRow), failure: Schema.NullOr(Schema.String) },
  LoadedBundles: { at: Schema.Number },
  LoadedAudit: {},
})
export type AdminMessage = typeof AdminMessage.Type
