-- Lifetime battery counters. The inverter's DailyChargingEnergy misses
-- charging from the grid, so today's charge/discharge is worked out as
-- lifetime counter now − at local midnight (src/energy.ts).
-- Adding nullable columns does not touch existing rows, and the code
-- running before this migration simply ignores them.
ALTER TABLE readings ADD COLUMN battery_charge_total_kwh REAL;     -- TotalChargeEnergy
ALTER TABLE readings ADD COLUMN battery_discharge_total_kwh REAL;  -- TotalDischargeEnergy

-- Backfill from the raw JSON that is still kept (last 30 days), so the
-- figures are right from the first day. `value` is always a string in
-- Deye responses; anything that is not a plain number stays NULL.
UPDATE readings SET
  battery_charge_total_kwh = (
    SELECT CAST(json_extract(p.value, '$.value') AS REAL)
    FROM json_each(readings.device_raw, '$.dataList') AS p
    WHERE json_extract(p.value, '$.key') = 'TotalChargeEnergy'
      AND trim(json_extract(p.value, '$.value')) GLOB '[0-9]*'
  ),
  battery_discharge_total_kwh = (
    SELECT CAST(json_extract(p.value, '$.value') AS REAL)
    FROM json_each(readings.device_raw, '$.dataList') AS p
    WHERE json_extract(p.value, '$.key') = 'TotalDischargeEnergy'
      AND trim(json_extract(p.value, '$.value')) GLOB '[0-9]*'
  )
WHERE device_raw IS NOT NULL AND json_valid(device_raw);
