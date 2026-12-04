-- Portona's schema from v0.7.0, a fresh start: earlier databases are not
-- upgraded. Later migrations only add tables and nullable columns, so the
-- previous release keeps working on a migrated database.

-- The environment ledger: which ID each name has had. A row is added when a
-- configured environment is first used and retired only by an explicit,
-- reviewed step (portona-ledger), never deleted. IDs are never reused.
create table environments (
  id text primary key not null,      -- "env_…", from the configuration
  name text not null,                -- "app/environment"
  first_seen_at text not null,
  retired_at text                    -- set when the ID's secrets were let go
);
-- One live row per name. A partial index, because SQLite treats NULLs in a
-- unique constraint as distinct.
create unique index live_environment_name on environments (name) where retired_at is null;

-- Each environment's data keys, wrapped (AES-256-GCM) with
-- PORTONA_WRAPPING_KEY. The wrap's authenticated data names the deployment's
-- audience, the environment ID, the version and the wrapping key, so a copied
-- row won't unwrap anywhere else. One key per environment is active and
-- encrypts new writes; older ones only decrypt until a rotation moves every
-- secret off them, and are then deleted.
create table data_keys (
  environment_id text not null,
  version integer not null,
  wrapping_key_id text not null,
  iv blob not null,
  wrapped blob not null,
  state text not null check (state in ('active', 'decrypt_only')),
  created_at text not null,
  primary key (environment_id, version)
);
create unique index one_active_data_key on data_keys (environment_id) where state = 'active';

-- Each secret, encrypted (AES-256-GCM) with its environment's data key. The
-- ciphertext's authenticated data names the environment ID, the name and the
-- version, so a ciphertext copied to another row won't decrypt.
create table secrets (
  environment_id text not null,
  name text not null,
  version integer not null,
  data_key_version integer not null,
  iv blob not null,
  ciphertext blob not null,
  -- Inventory, never the value: who owns it, the date it should be rotated
  -- by (YYYY-MM-DD) and notes such as where it is issued.
  owner text,
  expires_at text,
  notes text,
  updated_at text not null,
  updated_by text not null,
  primary key (environment_id, name)
);

-- Provider connections that need no stored secret, such as an Entra app that
-- trusts a GitHub environment. Inventory only: Portona does not enforce them.
create table federations (
  environment_id text not null,
  name text not null,
  provider text not null,            -- entra, aws, gcp, other
  issuer text not null,              -- the OIDC issuer the provider trusts
  subject text not null,             -- the subject it trusts, by immutable ID where it can
  reference text not null,           -- where it is configured: app ID, tenant, role ARN, ...
  owner text,
  verified_at text,                  -- when someone last checked the provider side
  updated_at text not null,
  updated_by text not null,
  primary key (environment_id, name)
);

create table audit (
  id integer primary key,
  at text not null,
  actor text not null,               -- token sub, or the admin's Access email
  thread_id text,
  action text not null,              -- exchange, set, delete, details, rotate, ...
  bundle text not null,              -- the environment's name
  names text not null,               -- JSON array of names, never values
  outcome text not null,             -- ok, or the refusal reason
  jti text,
  environment_id text,
  issuer text,
  grant_ids text                     -- JSON array of grant IDs, for granted exchanges
);

create table used_jti (
  jti text primary key,
  expires_at integer not null
);
