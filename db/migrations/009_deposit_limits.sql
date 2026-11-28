CREATE TABLE deposit_limit_sites (
  site_id UUID PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX account_ledger_deposit_date ON account_ledger(account_id, entry_date DESC) WHERE kind='deposit';
