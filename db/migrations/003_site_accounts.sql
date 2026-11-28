CREATE TABLE site_accounts (
  id UUID PRIMARY KEY,
  site_id UUID NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  username VARCHAR(160) NOT NULL CHECK (length(trim(username)) > 0),
  last_opened_at TIMESTAMPTZ,
  last_saved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (site_id, username)
);
CREATE INDEX site_accounts_site_idx ON site_accounts(site_id, created_at);
