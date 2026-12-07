-- Dashboard and /today read time ranges; without an index every query scans
-- the whole table (288 new rows a day). One extra row write per reading.
CREATE INDEX IF NOT EXISTS readings_fetched_at ON readings (fetched_at);
