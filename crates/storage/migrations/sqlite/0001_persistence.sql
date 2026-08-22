PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS spaces (
  space_id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  CHECK (json_valid(metadata_json))
) STRICT;

CREATE TABLE IF NOT EXISTS agent_assignments (
  space_id TEXT NOT NULL,
  agent_assignment_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (space_id, agent_assignment_id),
  FOREIGN KEY (space_id) REFERENCES spaces(space_id),
  CHECK (length(trim(display_name)) > 0),
  CHECK (json_valid(metadata_json))
) STRICT;
CREATE INDEX IF NOT EXISTS agent_assignments_by_space
  ON agent_assignments(space_id, agent_assignment_id);

CREATE TABLE IF NOT EXISTS grants (
  space_id TEXT NOT NULL,
  agent_assignment_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_version TEXT NOT NULL,
  capability TEXT NOT NULL,
  max_command_clp INTEGER NOT NULL,
  max_commands TEXT NOT NULL,
  executed_commands TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, grant_id, grant_version),
  FOREIGN KEY (space_id, agent_assignment_id)
    REFERENCES agent_assignments(space_id, agent_assignment_id),
  CHECK (capability IN ('record_sales', 'record_credit', 'record_payments', 'record_expenses')),
  CHECK (max_command_clp BETWEEN 1 AND 9007199254740991),
  CHECK (length(max_commands) > 0 AND max_commands NOT GLOB '*[^0-9]*'),
  CHECK (max_commands = '0' OR substr(max_commands, 1, 1) <> '0'),
  CHECK (length(executed_commands) > 0 AND executed_commands NOT GLOB '*[^0-9]*'),
  CHECK (executed_commands = '0' OR substr(executed_commands, 1, 1) <> '0'),
  CHECK (active IN (0, 1))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS grants_one_active_per_scope
  ON grants(space_id, agent_assignment_id) WHERE active = 1;

CREATE TABLE IF NOT EXISTS space_sequences (
  space_id TEXT PRIMARY KEY NOT NULL,
  next_sequence INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (space_id) REFERENCES spaces(space_id),
  CHECK (next_sequence > 0)
) STRICT;

CREATE TABLE IF NOT EXISTS commands (
  space_id TEXT NOT NULL,
  agent_assignment_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  command_digest TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_version TEXT NOT NULL,
  review_id TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  command_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, command_id),
  UNIQUE (space_id, agent_assignment_id, idempotency_key),
  FOREIGN KEY (space_id, agent_assignment_id, grant_id, grant_version)
    REFERENCES grants(space_id, agent_assignment_id, grant_id, grant_version),
  CHECK (command_digest GLOB 'sha256:*' AND length(command_digest) = 71),
  CHECK (json_valid(command_json)),
  CHECK (status IN ('accepted', 'denied'))
) STRICT;
CREATE INDEX IF NOT EXISTS commands_replay_lookup
  ON commands(space_id, agent_assignment_id, idempotency_key, command_digest);

CREATE TABLE IF NOT EXISTS economic_events (
  space_id TEXT NOT NULL,
  agent_assignment_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  command_digest TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_version TEXT NOT NULL,
  capability TEXT NOT NULL,
  budget_max_command_clp INTEGER NOT NULL,
  budget_max_commands TEXT NOT NULL,
  budget_executed_commands TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount_clp INTEGER NOT NULL,
  description TEXT NOT NULL,
  person TEXT,
  payment_method TEXT,
  review_id TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  server_confirmer_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  compensates_event_id TEXT,
  PRIMARY KEY (space_id, agent_assignment_id, event_id),
  UNIQUE (space_id, sequence),
  UNIQUE (space_id, agent_assignment_id, command_id),
  FOREIGN KEY (space_id, agent_assignment_id, command_id)
    REFERENCES commands(space_id, agent_assignment_id, command_id),
  FOREIGN KEY (space_id, agent_assignment_id, compensates_event_id)
    REFERENCES economic_events(space_id, agent_assignment_id, event_id),
  CHECK (sequence > 0),
  CHECK (amount_clp BETWEEN 1 AND 9007199254740991),
  CHECK (kind IN ('sale', 'credit', 'payment', 'expense')),
  CHECK (capability IN ('record_sales', 'record_credit', 'record_payments', 'record_expenses')),
  CHECK (payment_method IS NULL OR payment_method IN ('efectivo', 'transferencia', 'otro')),
  CHECK ((kind = 'credit' AND payment_method IS NULL) OR
         (kind <> 'credit' AND payment_method IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS economic_events_scope_order
  ON economic_events(space_id, agent_assignment_id, sequence);

CREATE TABLE IF NOT EXISTS receipts (
  space_id TEXT NOT NULL,
  agent_assignment_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  command_digest TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, receipt_id),
  UNIQUE (space_id, agent_assignment_id, command_id),
  FOREIGN KEY (space_id, agent_assignment_id, event_id)
    REFERENCES economic_events(space_id, agent_assignment_id, event_id),
  CHECK (json_valid(receipt_json))
) STRICT;
CREATE INDEX IF NOT EXISTS receipts_by_command
  ON receipts(space_id, agent_assignment_id, command_id);

CREATE TABLE IF NOT EXISTS command_acks (
  space_id TEXT NOT NULL,
  agent_assignment_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  command_digest TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  ack_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, command_id),
  UNIQUE (space_id, agent_assignment_id, idempotency_key),
  FOREIGN KEY (space_id, agent_assignment_id, command_id)
    REFERENCES commands(space_id, agent_assignment_id, command_id),
  CHECK (json_valid(ack_json))
) STRICT;

CREATE TABLE IF NOT EXISTS change_feed (
  space_id TEXT NOT NULL,
  agent_assignment_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  change_type TEXT NOT NULL,
  event_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (space_id, sequence),
  UNIQUE (space_id, agent_assignment_id, sequence),
  FOREIGN KEY (space_id, agent_assignment_id, event_id)
    REFERENCES economic_events(space_id, agent_assignment_id, event_id),
  FOREIGN KEY (space_id, agent_assignment_id, receipt_id)
    REFERENCES receipts(space_id, agent_assignment_id, receipt_id),
  FOREIGN KEY (space_id, agent_assignment_id, command_id)
    REFERENCES command_acks(space_id, agent_assignment_id, command_id),
  CHECK (change_type = 'financial_accepted')
) STRICT;
CREATE INDEX IF NOT EXISTS change_feed_scope_page
  ON change_feed(space_id, agent_assignment_id, sequence);

CREATE TABLE IF NOT EXISTS consumer_acks (
  space_id TEXT NOT NULL,
  agent_assignment_id TEXT NOT NULL,
  consumer_id TEXT NOT NULL,
  last_sequence INTEGER NOT NULL,
  acknowledged_at TEXT NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, consumer_id),
  FOREIGN KEY (space_id, agent_assignment_id, last_sequence)
    REFERENCES change_feed(space_id, agent_assignment_id, sequence),
  CHECK (last_sequence > 0)
) STRICT;

CREATE TABLE IF NOT EXISTS exports (
  space_id TEXT NOT NULL,
  agent_assignment_id TEXT NOT NULL,
  export_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  root_digest TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (space_id, agent_assignment_id, export_id),
  FOREIGN KEY (space_id, agent_assignment_id)
    REFERENCES agent_assignments(space_id, agent_assignment_id),
  CHECK (json_valid(manifest_json)),
  CHECK (status IN ('pending', 'complete', 'failed'))
) STRICT;
CREATE INDEX IF NOT EXISTS exports_scope_created
  ON exports(space_id, agent_assignment_id, created_at, export_id);

CREATE TRIGGER IF NOT EXISTS commands_no_update
BEFORE UPDATE ON commands BEGIN
  SELECT RAISE(ABORT, 'command idempotency records are immutable');
END;
CREATE TRIGGER IF NOT EXISTS commands_no_delete
BEFORE DELETE ON commands BEGIN
  SELECT RAISE(ABORT, 'command idempotency records are immutable');
END;
CREATE TRIGGER IF NOT EXISTS economic_events_no_update
BEFORE UPDATE ON economic_events BEGIN
  SELECT RAISE(ABORT, 'economic history is append-only');
END;
CREATE TRIGGER IF NOT EXISTS economic_events_no_delete
BEFORE DELETE ON economic_events BEGIN
  SELECT RAISE(ABORT, 'economic history is append-only');
END;
CREATE TRIGGER IF NOT EXISTS receipts_no_update
BEFORE UPDATE ON receipts BEGIN
  SELECT RAISE(ABORT, 'receipts are immutable');
END;
CREATE TRIGGER IF NOT EXISTS receipts_no_delete
BEFORE DELETE ON receipts BEGIN
  SELECT RAISE(ABORT, 'receipts are immutable');
END;
CREATE TRIGGER IF NOT EXISTS command_acks_no_update
BEFORE UPDATE ON command_acks BEGIN
  SELECT RAISE(ABORT, 'command ACKs are immutable');
END;
CREATE TRIGGER IF NOT EXISTS command_acks_no_delete
BEFORE DELETE ON command_acks BEGIN
  SELECT RAISE(ABORT, 'command ACKs are immutable');
END;
CREATE TRIGGER IF NOT EXISTS change_feed_no_update
BEFORE UPDATE ON change_feed BEGIN
  SELECT RAISE(ABORT, 'change feed is append-only');
END;
CREATE TRIGGER IF NOT EXISTS change_feed_no_delete
BEFORE DELETE ON change_feed BEGIN
  SELECT RAISE(ABORT, 'change feed is append-only');
END;
CREATE TRIGGER IF NOT EXISTS consumer_acks_monotonic
BEFORE UPDATE OF last_sequence ON consumer_acks
WHEN NEW.last_sequence < OLD.last_sequence BEGIN
  SELECT RAISE(ABORT, 'consumer ACK cannot move backwards');
END;
