ALTER TABLE sites ADD COLUMN period_hours SMALLINT CHECK (period_hours IN (1, 2));
ALTER TABLE sites ADD COLUMN next_run_at TIMESTAMPTZ;
CREATE TABLE automation_schedules (
  owner_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  timezone TEXT NOT NULL DEFAULT 'Asia/Dhaka' CHECK (timezone = 'Asia/Dhaka')
);
CREATE TABLE automation_period_jobs (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  site_ids UUID[] NOT NULL,
  scheduled_for TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running'))
);
ALTER TABLE automation_runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'now' CHECK (mode IN ('now', 'period'));
ALTER TABLE automation_runs ADD COLUMN scheduled_for TIMESTAMPTZ;
CREATE INDEX sites_period_due_idx ON sites(owner_id, next_run_at) WHERE period_hours IS NOT NULL;
