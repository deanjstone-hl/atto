-- BYD's own recent energy consumption figure from getEnergyConsumption (atto/35).
-- Set by the collector's ingest only; null when the endpoint returned no figure or failed,
-- and for every row written before this migration.

alter table range_observations add column byd_consumption_kwh_per_100km real
  check (byd_consumption_kwh_per_100km is null or byd_consumption_kwh_per_100km >= 0);
