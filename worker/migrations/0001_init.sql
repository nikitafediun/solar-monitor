-- solar-monitor D1 schema (stage 1).
-- One row per poll. Field names come from real Deye responses
-- (docs/DEYE_API_NOTES.md); API name -> column name is in src/parse.ts.

CREATE TABLE readings (
    id INTEGER PRIMARY KEY,
    station_id INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL,            -- unix seconds, when the Worker asked
    station_time INTEGER,                   -- station/latest lastUpdateTime, unix seconds
    device_time INTEGER,                    -- device/latest collectionTime, unix seconds
    device_state INTEGER,                   -- 1 online, 2 alert, 3 offline (per Deye docs)

    -- station/latest (watts, SOC in %)
    generation_power REAL,
    consumption_power REAL,
    grid_power REAL,
    purchase_power REAL,
    wire_power REAL,
    charge_power REAL,
    discharge_power REAL,
    battery_power REAL,
    battery_soc REAL,
    irradiate_intensity REAL,

    -- device/latest, inverter data points
    inv_soc REAL,                           -- SOC (%)
    inv_battery_power REAL,                 -- BatteryPower (W)
    battery_voltage REAL,                   -- BatteryVoltage (V)
    battery_rated_ah REAL,                  -- BatteryRatedCapacity (Ah)
    inv_load_power REAL,                    -- TotalConsumptionPower (W)
    inv_pv_power REAL,                      -- TotalDCInputPower (W)
    inv_grid_power REAL,                    -- TotalGridPower (W)
    grid_relay TEXT,                        -- GridRelayStatus ("Break" = no grid)
    gen_voltage REAL,                       -- GenVoltage (V)
    gen_frequency REAL,                     -- GeneratorFrequency (Hz)
    pv_today_kwh REAL,                      -- PVDailyPowerGenerationActive
    load_today_kwh REAL,                    -- DailyConsumption
    grid_in_today_kwh REAL,                 -- DailyEnergyPurchased
    grid_out_today_kwh REAL,                -- DailyGridFeedIn
    battery_in_today_kwh REAL,              -- DailyChargingEnergy
    battery_out_today_kwh REAL,             -- DailyDischargingEnergy
    gen_today_kwh REAL,                     -- DailyProductionGenerator
    gen_runtime_today_h REAL,               -- GenDailyRunTime (meaning unclear, see DECISIONS.md)

    -- raw responses, cleared after 30 days to stay under the 500 MB database limit
    station_raw TEXT,
    device_raw TEXT,

    UNIQUE (station_id, station_time, device_time)
);

-- Small key/value cache: Deye token, station/device inventory, later alert state.
CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Deye API calls per UTC day and endpoint (quota tracking).
CREATE TABLE api_calls (
    day TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (day, endpoint)
);
