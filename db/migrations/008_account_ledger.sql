CREATE TABLE account_ledger (
  id UUID PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES site_accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('deposit', 'withdrawal')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  entry_date DATE NOT NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX account_ledger_account_date ON account_ledger(account_id, entry_date);
