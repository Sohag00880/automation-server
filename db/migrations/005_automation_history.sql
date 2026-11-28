CREATE TABLE automation_runs (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'stopped', 'failed', 'interrupted')),
  total INTEGER NOT NULL DEFAULT 0,
  processed INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX automation_runs_owner_idx ON automation_runs(owner_id, started_at DESC, id);
CREATE TABLE automation_run_accounts (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
  account_id UUID NOT NULL,
  site_id UUID NOT NULL,
  site_name TEXT NOT NULL,
  username TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('completed', 'login-required', 'failed', 'skipped', 'stopped')),
  message TEXT NOT NULL,
  position INTEGER NOT NULL,
  finished_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(run_id, position)
);
