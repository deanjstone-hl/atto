-- The charge in progress, with the power and the time left (atto/34). Each poll of an open charge
-- now also carries the charge power (kW), the minutes left and where those minutes came from:
-- `byd` when the car sent its own time to full, `estimate` when the collector worked it out from
-- the power, the battery capacity and the charge still to add. All three are null for a poll
-- that had nothing to work them from, and for every row written before this migration.

alter table charge_progress add column power_kw real check (power_kw is null or power_kw >= 0);
alter table charge_progress add column time_left_minutes integer
  check (time_left_minutes is null or time_left_minutes >= 0);
alter table charge_progress add column time_left_source text
  check (time_left_source is null or time_left_source in ('byd', 'estimate'));
