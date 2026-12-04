CREATE TABLE IF NOT EXISTS geopass_organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_name TEXT NOT NULL,
  document_number TEXT NOT NULL UNIQUE,
  contact_name TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  admin_code TEXT NOT NULL UNIQUE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE geopass_admin_users ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES geopass_organizations(id);
ALTER TABLE geopass_admin_users ADD COLUMN IF NOT EXISTS admin_code TEXT;
ALTER TABLE stations ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES geopass_organizations(id);
CREATE INDEX IF NOT EXISTS geopass_admin_users_org_idx ON geopass_admin_users(organization_id);
CREATE INDEX IF NOT EXISTS geopass_stations_org_idx ON stations(organization_id);
