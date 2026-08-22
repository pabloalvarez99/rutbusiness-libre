CREATE SCHEMA IF NOT EXISTS rutbusiness;
REVOKE ALL ON SCHEMA rutbusiness FROM PUBLIC;
GRANT USAGE ON SCHEMA rutbusiness TO rutbusiness_app;

CREATE OR REPLACE FUNCTION rutbusiness.current_space_id() RETURNS uuid
LANGUAGE sql STABLE SET search_path = ''
AS $$ SELECT NULLIF(current_setting('rutbusiness.space_id', true), '')::uuid $$;
CREATE OR REPLACE FUNCTION rutbusiness.current_agent_assignment_id() RETURNS uuid
LANGUAGE sql STABLE SET search_path = ''
AS $$ SELECT NULLIF(current_setting('rutbusiness.agent_assignment_id', true), '')::uuid $$;
REVOKE ALL ON FUNCTION rutbusiness.current_space_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION rutbusiness.current_agent_assignment_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rutbusiness.current_space_id() TO rutbusiness_app;
GRANT EXECUTE ON FUNCTION rutbusiness.current_agent_assignment_id() TO rutbusiness_app;

CREATE TABLE IF NOT EXISTS rutbusiness.spaces (
  space_id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  created_at timestamptz NOT NULL,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE IF NOT EXISTS rutbusiness.agent_assignments (
  space_id uuid NOT NULL REFERENCES rutbusiness.spaces(space_id),
  agent_assignment_id uuid NOT NULL,
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  created_at timestamptz NOT NULL,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (space_id, agent_assignment_id)
);
CREATE INDEX IF NOT EXISTS agent_assignments_by_space
  ON rutbusiness.agent_assignments(space_id, agent_assignment_id);

CREATE TABLE IF NOT EXISTS rutbusiness.grants (
  space_id uuid NOT NULL,
  agent_assignment_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  grant_version numeric(20,0) NOT NULL CHECK (grant_version BETWEEN 1 AND 18446744073709551615),
  capability text NOT NULL CHECK (capability IN ('record_sales', 'record_credit', 'record_payments', 'record_expenses')),
  max_command_clp bigint NOT NULL CHECK (max_command_clp BETWEEN 1 AND 9007199254740991),
  max_commands numeric(20,0) NOT NULL CHECK (max_commands BETWEEN 1 AND 18446744073709551615),
  executed_commands numeric(20,0) NOT NULL CHECK (executed_commands BETWEEN 0 AND max_commands),
  active boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, grant_id, grant_version),
  FOREIGN KEY (space_id, agent_assignment_id)
    REFERENCES rutbusiness.agent_assignments(space_id, agent_assignment_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS grants_one_active_per_scope
  ON rutbusiness.grants(space_id, agent_assignment_id) WHERE active;
CREATE TABLE IF NOT EXISTS rutbusiness.space_sequences (
  space_id uuid PRIMARY KEY REFERENCES rutbusiness.spaces(space_id),
  next_sequence bigint NOT NULL DEFAULT 1 CHECK (next_sequence > 0)
);

CREATE TABLE IF NOT EXISTS rutbusiness.commands (
  space_id uuid NOT NULL,
  agent_assignment_id uuid NOT NULL,
  command_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  command_digest text NOT NULL CHECK (command_digest ~ '^sha256:[0-9a-f]{64}$'),
  grant_id uuid NOT NULL,
  grant_version numeric(20,0) NOT NULL,
  review_id uuid NOT NULL,
  reviewed_at timestamptz NOT NULL,
  command_json jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('accepted', 'denied')),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, command_id),
  UNIQUE (space_id, agent_assignment_id, idempotency_key),
  FOREIGN KEY (space_id, agent_assignment_id, grant_id, grant_version)
    REFERENCES rutbusiness.grants(space_id, agent_assignment_id, grant_id, grant_version)
);
CREATE INDEX IF NOT EXISTS commands_replay_lookup
  ON rutbusiness.commands(space_id, agent_assignment_id, idempotency_key, command_digest);

CREATE TABLE IF NOT EXISTS rutbusiness.economic_events (
  space_id uuid NOT NULL,
  agent_assignment_id uuid NOT NULL,
  event_id uuid NOT NULL,
  sequence bigint NOT NULL CHECK (sequence > 0),
  command_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  command_digest text NOT NULL CHECK (command_digest ~ '^sha256:[0-9a-f]{64}$'),
  proposal_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  grant_version numeric(20,0) NOT NULL,
  capability text NOT NULL CHECK (capability IN ('record_sales', 'record_credit', 'record_payments', 'record_expenses')),
  budget_max_command_clp bigint NOT NULL CHECK (budget_max_command_clp BETWEEN 1 AND 9007199254740991),
  budget_max_commands numeric(20,0) NOT NULL,
  budget_executed_commands numeric(20,0) NOT NULL,
  kind text NOT NULL CHECK (kind IN ('sale', 'credit', 'payment', 'expense')),
  amount_clp bigint NOT NULL CHECK (amount_clp BETWEEN 1 AND 9007199254740991),
  description text NOT NULL,
  person text,
  payment_method text CHECK (payment_method IS NULL OR payment_method IN ('efectivo', 'transferencia', 'otro')),
  review_id uuid NOT NULL,
  reviewed_at timestamptz NOT NULL,
  server_confirmer_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL,
  compensates_event_id uuid,
  PRIMARY KEY (space_id, agent_assignment_id, event_id),
  UNIQUE (space_id, sequence),
  UNIQUE (space_id, agent_assignment_id, command_id),
  FOREIGN KEY (space_id, agent_assignment_id, command_id)
    REFERENCES rutbusiness.commands(space_id, agent_assignment_id, command_id),
  FOREIGN KEY (space_id, agent_assignment_id, compensates_event_id)
    REFERENCES rutbusiness.economic_events(space_id, agent_assignment_id, event_id),
  CHECK ((kind = 'credit' AND payment_method IS NULL) OR
         (kind <> 'credit' AND payment_method IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS economic_events_scope_order
  ON rutbusiness.economic_events(space_id, agent_assignment_id, sequence);

CREATE TABLE IF NOT EXISTS rutbusiness.receipts (
  space_id uuid NOT NULL,
  agent_assignment_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  event_id uuid NOT NULL,
  sequence bigint NOT NULL,
  command_id uuid NOT NULL,
  command_digest text NOT NULL,
  receipt_json jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, receipt_id),
  UNIQUE (space_id, agent_assignment_id, command_id),
  FOREIGN KEY (space_id, agent_assignment_id, event_id)
    REFERENCES rutbusiness.economic_events(space_id, agent_assignment_id, event_id)
);
CREATE INDEX IF NOT EXISTS receipts_by_command
  ON rutbusiness.receipts(space_id, agent_assignment_id, command_id);

CREATE TABLE IF NOT EXISTS rutbusiness.command_acks (
  space_id uuid NOT NULL,
  agent_assignment_id uuid NOT NULL,
  command_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  command_digest text NOT NULL,
  sequence bigint NOT NULL,
  ack_json jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, command_id),
  UNIQUE (space_id, agent_assignment_id, idempotency_key),
  FOREIGN KEY (space_id, agent_assignment_id, command_id)
    REFERENCES rutbusiness.commands(space_id, agent_assignment_id, command_id)
);

CREATE TABLE IF NOT EXISTS rutbusiness.change_feed (
  space_id uuid NOT NULL,
  agent_assignment_id uuid NOT NULL,
  sequence bigint NOT NULL,
  change_type text NOT NULL CHECK (change_type = 'financial_accepted'),
  event_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  command_id uuid NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (space_id, sequence),
  UNIQUE (space_id, agent_assignment_id, sequence),
  FOREIGN KEY (space_id, agent_assignment_id, event_id)
    REFERENCES rutbusiness.economic_events(space_id, agent_assignment_id, event_id),
  FOREIGN KEY (space_id, agent_assignment_id, receipt_id)
    REFERENCES rutbusiness.receipts(space_id, agent_assignment_id, receipt_id),
  FOREIGN KEY (space_id, agent_assignment_id, command_id)
    REFERENCES rutbusiness.command_acks(space_id, agent_assignment_id, command_id)
);
CREATE INDEX IF NOT EXISTS change_feed_scope_page
  ON rutbusiness.change_feed(space_id, agent_assignment_id, sequence);

CREATE TABLE IF NOT EXISTS rutbusiness.consumer_acks (
  space_id uuid NOT NULL,
  agent_assignment_id uuid NOT NULL,
  consumer_id uuid NOT NULL,
  last_sequence bigint NOT NULL CHECK (last_sequence > 0),
  acknowledged_at timestamptz NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, consumer_id),
  FOREIGN KEY (space_id, agent_assignment_id, last_sequence)
    REFERENCES rutbusiness.change_feed(space_id, agent_assignment_id, sequence)
);

CREATE TABLE IF NOT EXISTS rutbusiness.exports (
  space_id uuid NOT NULL,
  agent_assignment_id uuid NOT NULL,
  export_id uuid NOT NULL,
  account_id uuid NOT NULL,
  root_digest text NOT NULL CHECK (root_digest ~ '^sha256:[0-9a-f]{64}$'),
  manifest_json jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'complete', 'failed')),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, export_id),
  FOREIGN KEY (space_id, agent_assignment_id)
    REFERENCES rutbusiness.agent_assignments(space_id, agent_assignment_id)
);
CREATE INDEX IF NOT EXISTS exports_scope_created
  ON rutbusiness.exports(space_id, agent_assignment_id, created_at, export_id);

CREATE OR REPLACE FUNCTION rutbusiness.reject_immutable_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION '% is immutable', TG_TABLE_NAME USING ERRCODE = '55000';
END
$$;
CREATE OR REPLACE FUNCTION rutbusiness.reject_ack_regression() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.last_sequence < OLD.last_sequence THEN
    RAISE EXCEPTION 'consumer ACK cannot move backwards' USING ERRCODE = '22000';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS commands_immutable ON rutbusiness.commands;
CREATE TRIGGER commands_immutable BEFORE UPDATE OR DELETE ON rutbusiness.commands
FOR EACH ROW EXECUTE FUNCTION rutbusiness.reject_immutable_mutation();
DROP TRIGGER IF EXISTS economic_events_immutable ON rutbusiness.economic_events;
CREATE TRIGGER economic_events_immutable BEFORE UPDATE OR DELETE ON rutbusiness.economic_events
FOR EACH ROW EXECUTE FUNCTION rutbusiness.reject_immutable_mutation();
DROP TRIGGER IF EXISTS receipts_immutable ON rutbusiness.receipts;
CREATE TRIGGER receipts_immutable BEFORE UPDATE OR DELETE ON rutbusiness.receipts
FOR EACH ROW EXECUTE FUNCTION rutbusiness.reject_immutable_mutation();
DROP TRIGGER IF EXISTS command_acks_immutable ON rutbusiness.command_acks;
CREATE TRIGGER command_acks_immutable BEFORE UPDATE OR DELETE ON rutbusiness.command_acks
FOR EACH ROW EXECUTE FUNCTION rutbusiness.reject_immutable_mutation();
DROP TRIGGER IF EXISTS change_feed_immutable ON rutbusiness.change_feed;
CREATE TRIGGER change_feed_immutable BEFORE UPDATE OR DELETE ON rutbusiness.change_feed
FOR EACH ROW EXECUTE FUNCTION rutbusiness.reject_immutable_mutation();
DROP TRIGGER IF EXISTS consumer_acks_monotonic ON rutbusiness.consumer_acks;
CREATE TRIGGER consumer_acks_monotonic BEFORE UPDATE OF last_sequence ON rutbusiness.consumer_acks
FOR EACH ROW EXECUTE FUNCTION rutbusiness.reject_ack_regression();

ALTER TABLE rutbusiness.spaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.spaces FORCE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.agent_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.agent_assignments FORCE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.grants FORCE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.space_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.space_sequences FORCE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.commands FORCE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.economic_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.economic_events FORCE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.command_acks ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.command_acks FORCE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.change_feed ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.change_feed FORCE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.consumer_acks ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.consumer_acks FORCE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE rutbusiness.exports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS spaces_scope ON rutbusiness.spaces;
CREATE POLICY spaces_scope ON rutbusiness.spaces TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id())
WITH CHECK (space_id = rutbusiness.current_space_id());
DROP POLICY IF EXISTS agent_assignments_scope ON rutbusiness.agent_assignments;
CREATE POLICY agent_assignments_scope ON rutbusiness.agent_assignments TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id())
WITH CHECK (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id());
DROP POLICY IF EXISTS grants_scope ON rutbusiness.grants;
CREATE POLICY grants_scope ON rutbusiness.grants TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id())
WITH CHECK (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id());
DROP POLICY IF EXISTS space_sequences_scope ON rutbusiness.space_sequences;
CREATE POLICY space_sequences_scope ON rutbusiness.space_sequences TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id())
WITH CHECK (space_id = rutbusiness.current_space_id());
DROP POLICY IF EXISTS commands_scope ON rutbusiness.commands;
CREATE POLICY commands_scope ON rutbusiness.commands TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id())
WITH CHECK (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id());
DROP POLICY IF EXISTS economic_events_scope ON rutbusiness.economic_events;
CREATE POLICY economic_events_scope ON rutbusiness.economic_events TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id())
WITH CHECK (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id());
DROP POLICY IF EXISTS receipts_scope ON rutbusiness.receipts;
CREATE POLICY receipts_scope ON rutbusiness.receipts TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id())
WITH CHECK (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id());
DROP POLICY IF EXISTS command_acks_scope ON rutbusiness.command_acks;
CREATE POLICY command_acks_scope ON rutbusiness.command_acks TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id())
WITH CHECK (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id());
DROP POLICY IF EXISTS change_feed_scope ON rutbusiness.change_feed;
CREATE POLICY change_feed_scope ON rutbusiness.change_feed TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id())
WITH CHECK (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id());
DROP POLICY IF EXISTS consumer_acks_scope ON rutbusiness.consumer_acks;
CREATE POLICY consumer_acks_scope ON rutbusiness.consumer_acks TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id())
WITH CHECK (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id());
DROP POLICY IF EXISTS exports_scope ON rutbusiness.exports;
CREATE POLICY exports_scope ON rutbusiness.exports TO rutbusiness_app
USING (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id())
WITH CHECK (space_id = rutbusiness.current_space_id() AND agent_assignment_id = rutbusiness.current_agent_assignment_id());

REVOKE ALL ON ALL TABLES IN SCHEMA rutbusiness FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA rutbusiness FROM rutbusiness_app;
GRANT SELECT ON rutbusiness.spaces, rutbusiness.agent_assignments TO rutbusiness_app;
GRANT SELECT ON rutbusiness.grants TO rutbusiness_app;
GRANT UPDATE (executed_commands, updated_at) ON rutbusiness.grants TO rutbusiness_app;
GRANT SELECT, UPDATE (next_sequence) ON rutbusiness.space_sequences TO rutbusiness_app;
GRANT SELECT, INSERT ON rutbusiness.commands, rutbusiness.economic_events,
  rutbusiness.receipts, rutbusiness.command_acks, rutbusiness.change_feed,
  rutbusiness.exports TO rutbusiness_app;
GRANT SELECT, INSERT ON rutbusiness.consumer_acks TO rutbusiness_app;
GRANT UPDATE (last_sequence, acknowledged_at) ON rutbusiness.consumer_acks TO rutbusiness_app;
