ALTER TABLE geopass_admin_config ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES geopass_organizations(id) ON DELETE CASCADE;
ALTER TABLE geopass_admin_config DROP CONSTRAINT IF EXISTS geopass_admin_config_pkey;
ALTER TABLE geopass_admin_config ADD CONSTRAINT geopass_admin_config_pkey PRIMARY KEY (organization_id, config_key);
