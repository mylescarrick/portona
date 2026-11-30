-- M3 phase 2: each environment's own data keys, and its secrets encrypted
-- with them, keyed by the environment's ID. Written alongside `secrets`,
-- which stays complete and is still what exchanges read, so any earlier
-- release keeps working on this database.

-- Data keys, wrapped (AES-GCM) with PORTONA_WRAPPING_KEY. The wrap's
-- authenticated data names the deployment's audience, the environment ID, the
-- version and the wrapping key, so a copied row won't unwrap anywhere else.
create table data_keys (
  environment_id text not null,      -- "env_…", a live row of `environments` when created
  version integer not null,
  wrapping_key_id text not null,
  iv blob not null,
  wrapped blob not null,
  state text not null check (state in ('active', 'decrypt_only', 'retired')),
  created_at text not null,
  primary key (environment_id, version)
);
-- One key encrypts new writes per environment.
create unique index one_active_data_key on data_keys (environment_id) where state = 'active';

create table secrets_v2 (
  environment_id text not null,
  name text not null,
  version integer not null,          -- the same version as its `secrets` row
  data_key_version integer not null,
  iv blob not null,
  ciphertext blob not null,
  -- The IV of the `secrets` row written in the same batch. The row counts only
  -- while that row still has this IV: a release that writes `secrets` alone,
  -- after a rollback, or a restore, leaves this copy stale, never wrong.
  legacy_iv blob not null,
  owner text,
  expires_at text,
  notes text,
  updated_at text not null,
  updated_by text not null,
  primary key (environment_id, name)
);
