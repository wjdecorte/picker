-- The latest scheduler check, kept in the database so it survives container replacement.
CREATE TABLE scheduler_checks (
  id integer PRIMARY KEY CHECK (id = 1),
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  outcome text NOT NULL DEFAULT '',
  error text NOT NULL DEFAULT '',
  error_at timestamptz
);
