-- M3 phase 0: which ID each environment name has had. Rows are added when a
-- configured environment is first used and retired only by an explicit,
-- reviewed step (portona-ledger), never deleted. IDs are never reused.
create table environments (
  id text primary key not null,      -- "env_…", from the configuration
  name text not null,                -- "app/environment"
  first_seen_at text not null,
  retired_at text                    -- set when the name's secrets were let go
);

-- One live row per name. A partial index, because SQLite treats NULLs in a
-- unique constraint as distinct.
create unique index live_environment_name on environments (name) where retired_at is null;
