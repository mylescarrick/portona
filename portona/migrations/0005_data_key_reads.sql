-- M3 phase 3: when the backfill found every `secrets` row of a live
-- environment copied to secrets_v2. From then on, exchanges take each value
-- from its data-keyed copy while that copy still matches the `secrets` row's
-- version and IV, and from `secrets` otherwise. `secrets` stays complete, so
-- earlier releases ignore this column.
alter table environments add column data_key_reads_at text;
