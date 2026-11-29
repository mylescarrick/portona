-- M2: inventory about each secret, never its value.
alter table secrets add column owner text;
alter table secrets add column expires_at text;  -- YYYY-MM-DD: when it should be rotated by
alter table secrets add column notes text;

-- Exchanges record which environment, issuer and grants were involved.
alter table audit add column environment_id text;
alter table audit add column issuer text;
alter table audit add column grant_ids text;     -- JSON array of grant IDs, for granted exchanges

-- Provider connections that need no stored secret, such as an Entra app that
-- trusts a GitHub environment. Inventory only: Portona does not enforce them.
create table federations (
  bundle text not null,              -- the environment's name, as for secrets
  name text not null,
  provider text not null,            -- entra, aws, gcp, other
  issuer text not null,              -- the OIDC issuer the provider trusts
  subject text not null,             -- the subject it trusts, by immutable ID where it can
  reference text not null,           -- where it is configured: app ID, tenant, role ARN, ...
  owner text,
  verified_at text,                  -- when someone last checked the provider side
  updated_at text not null,
  updated_by text not null,
  primary key (bundle, name)
);
