create table secrets (
  bundle text not null,
  name text not null,
  version integer not null,
  key_id text not null,
  iv blob not null,
  ciphertext blob not null,
  updated_at text not null,
  updated_by text not null,
  primary key (bundle, name)
);

create table audit (
  id integer primary key,
  at text not null,
  actor text not null,       -- token sub, or the admin's Access email
  thread_id text,
  action text not null,      -- exchange, set, delete
  bundle text not null,
  names text not null,       -- JSON array of names, never values
  outcome text not null,     -- ok, or the refusal reason
  jti text
);

create table used_jti (
  jti text primary key,
  expires_at integer not null
);
