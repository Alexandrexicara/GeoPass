CREATE TABLE IF NOT EXISTS geopass_manual_releases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  station_id TEXT NOT NULL REFERENCES stations(id),
  reason TEXT NOT NULL,
  balance_verified_cents BIGINT NOT NULL CHECK (balance_verified_cents > 0),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','USED','EXPIRED','CANCELLED')),
  created_by TEXT NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_geopass_manual_releases_lookup
  ON geopass_manual_releases (device_id, station_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_geopass_manual_releases_created
  ON geopass_manual_releases (created_at DESC);
