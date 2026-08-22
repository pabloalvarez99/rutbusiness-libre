import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ACK_V2,
  BACKUP_BUNDLE_V2,
  CANONICALIZATION_V2,
  CHANGE_PAGE_V2,
  COMMAND_V2,
  ERROR_V2,
  ERROR_RETRYABILITY,
  EXPORT_MANIFEST_V2,
  PERSISTENCE_SCHEMA_V1,
  RECONCILIATION_REQUEST_V2,
  RECONCILIATION_V2,
  canonicalJsonV2,
  commandDigestMaterial,
  computeCommandDigestV2,
  parseAckV2,
  parseBackupBundleV2,
  parseChangePageV2,
  parseCommandV2,
  parseErrorV2,
  parseExportManifestV2,
  parseReconciliationRequestV2,
  parseReconciliationV2,
  verifyBackupBundleV2,
  verifyCommandV2,
} from "../contracts/src/types.ts";
import type { AckV2, CommandV2 } from "../contracts/src/types.ts";

type GoldenCorpus = {
  cases: Array<{
    name: string;
    valid: boolean;
    command: unknown;
    canonical: string | null;
    digest: string | null;
  }>;
  idempotency_changes: Array<{
    name: string;
    original: unknown;
    changed: unknown;
    original_digest: string;
    changed_digest: string;
  }>;
};

const corpus = JSON.parse(readFileSync(new URL("../contracts/fixtures/canonicalization.v2.json", import.meta.url), "utf8")) as GoldenCorpus;
const validCommand = corpus.cases.find((candidate) => candidate.name === "baseline")?.command as CommandV2;

function uuid(serial: number): string {
  return `0195f000-0000-7000-8000-${serial.toString().padStart(12, "0")}`;
}

function ackFor(command: CommandV2): AckV2 {
  const event = {
    event_id: uuid(8001),
    sequence: "1",
    recorded_at: "2026-02-03T14:05:07.008Z",
    server_confirmer_id: uuid(8002),
    command_id: command.command_id,
    idempotency_key: command.idempotency_key,
    command_digest: command.command_digest,
    binding: command.binding,
  };
  return {
    protocol_version: ACK_V2,
    command_protocol_version: COMMAND_V2,
    canonicalization: CANONICALIZATION_V2,
    command_id: command.command_id,
    idempotency_key: command.idempotency_key,
    command_digest: command.command_digest,
    binding: command.binding,
    server_confirmer_id: event.server_confirmer_id,
    accepted_event: event,
    receipt: {
      receipt_id: uuid(8003),
      event_id: event.event_id,
      sequence: event.sequence,
      recorded_at: event.recorded_at,
      server_confirmer_id: event.server_confirmer_id,
      command_id: event.command_id,
      idempotency_key: event.idempotency_key,
      command_digest: event.command_digest,
      binding: event.binding,
    },
  };
}

test("TypeScript accepts/rejects the same strict v2 golden corpus and pins canonical bytes", async () => {
  for (const fixture of corpus.cases) {
    if (!fixture.valid) {
      await assert.rejects(verifyCommandV2(fixture.command), undefined, fixture.name);
      continue;
    }
    const command = await verifyCommandV2(fixture.command);
    assert.equal(canonicalJsonV2(commandDigestMaterial(command) as never), fixture.canonical, fixture.name);
    assert.equal(await computeCommandDigestV2(command), fixture.digest, fixture.name);
  }
});

test("same idempotency key plus one changed material field always changes the digest", async () => {
  for (const fixture of corpus.idempotency_changes) {
    const original = await verifyCommandV2(fixture.original);
    const changed = await verifyCommandV2(fixture.changed);
    assert.equal(original.idempotency_key, changed.idempotency_key, fixture.name);
    assert.equal(original.command_digest, fixture.original_digest, fixture.name);
    assert.equal(changed.command_digest, fixture.changed_digest, fixture.name);
    assert.notEqual(original.command_digest, changed.command_digest, fixture.name);
    const changedWithOldDigest = structuredClone(changed);
    changedWithOldDigest.command_digest = original.command_digest;
    await assert.rejects(verifyCommandV2(changedWithOldDigest), /digest mismatch/, fixture.name);
  }
});

test("ACK v2 repeats every material binding and derives confirmer only on the server side", async () => {
  const command = await verifyCommandV2(validCommand);
  assert.equal(Object.hasOwn(command, "confirmed_by"), false);
  const ack = ackFor(command);
  assert.deepEqual(parseAckV2(ack, command), ack);
  const changedAmount = structuredClone(ack);
  changedAmount.receipt.binding.operation.amount_clp = "4501";
  assert.throws(() => parseAckV2(changedAmount, command), /materially bound|another command/);
  const injected = { ...structuredClone(command), confirmed_by: uuid(9999) };
  assert.throws(() => parseCommandV2(injected), /unknown fields/);
});

test("typed errors have stable code retryability and reject unknown fields", () => {
  for (const [code, retryable] of Object.entries(ERROR_RETRYABILITY)) {
    const error = {
      protocol_version: ERROR_V2,
      request_protocol_version: COMMAND_V2,
      command_id: validCommand.command_id,
      idempotency_key: validCommand.idempotency_key,
      code,
      retryable,
      message: "Falla estable",
    };
    assert.equal(parseErrorV2(error).code, code);
    assert.throws(() => parseErrorV2({ ...error, retryable: !retryable }), /retryable/);
  }
  assert.throws(() => parseErrorV2({
    protocol_version: ERROR_V2,
    request_protocol_version: null,
    command_id: null,
    idempotency_key: null,
    code: "internal_error",
    retryable: true,
    message: "Falla",
    ignored: true,
  }), /unknown fields/);
});

test("change, reconciliation, and export foundations are closed and sequence-bound", async () => {
  const ack = ackFor(validCommand);
  const changePage = {
    protocol_version: CHANGE_PAGE_V2,
    space_id: validCommand.binding.space_id,
    from_sequence: "0",
    next_cursor: null,
    has_more: false,
    changes: [{ change_type: "financial_accepted", sequence: "1", event: ack.accepted_event, receipt: ack.receipt }],
  };
  assert.equal(parseChangePageV2(changePage).changes.length, 1);
  assert.throws(() => parseChangePageV2({ ...changePage, silently_merge: true }), /unknown fields/);

  const entry = {
    sequence: "1",
    event_id: ack.accepted_event.event_id,
    command_id: validCommand.command_id,
    command_digest: validCommand.command_digest,
  };
  const request = { protocol_version: RECONCILIATION_REQUEST_V2, space_id: validCommand.binding.space_id, accepted: [entry] };
  assert.equal(parseReconciliationRequestV2(request).accepted.length, 1);
  const inSync = {
    protocol_version: RECONCILIATION_V2,
    space_id: validCommand.binding.space_id,
    status: "in_sync",
    remote_sequence: "1",
    missing_on_client: [],
    unknown_to_server: [],
  };
  assert.equal(parseReconciliationV2(inSync).status, "in_sync");
  assert.throws(() => parseReconciliationV2({ ...inSync, status: "diverged" }), /contradicts/);

  const manifest = {
    protocol_version: EXPORT_MANIFEST_V2,
    canonicalization: CANONICALIZATION_V2,
    export_id: uuid(9001),
    account_id: uuid(9002),
    space_id: validCommand.binding.space_id,
    created_at: "2026-02-03T14:05:08.009Z",
    contract_version: COMMAND_V2,
    schema_version: PERSISTENCE_SCHEMA_V1,
    sequence_start: "0",
    sequence_end: "0",
    next_sequence: "1",
    total_records: "0",
    files: [{ path: "ledger/events.ndjson", media_type: "application/x-ndjson", bytes: "0", records: "0", sha256: `sha256:${"0".repeat(64)}` }],
    root_digest: `sha256:${"1".repeat(64)}`,
  };
  assert.equal(parseExportManifestV2(manifest).files[0].path, "ledger/events.ndjson");
  assert.throws(() => parseExportManifestV2({ ...manifest, files: [...manifest.files, { ...manifest.files[0] }] }), /sorted/);
  const bundle = { protocol_version: BACKUP_BUNDLE_V2, manifest, files: [{ path: "ledger/events.ndjson", content: "" }] };
  assert.equal(parseBackupBundleV2(bundle).files.length, 1);
  await assert.rejects(verifyBackupBundleV2(bundle), /digest mismatch/);
  const goldenBundle = JSON.parse(readFileSync(new URL("../contracts/fixtures/backup-bundle.v2.json", import.meta.url), "utf8")) as unknown;
  assert.deepEqual(await verifyBackupBundleV2(goldenBundle), goldenBundle);
  assert.throws(() => parseBackupBundleV2({ ...(goldenBundle as object), required_future_field: true }), /unknown fields/);
});

test("JSON Schema and OpenAPI documents are machine-readable and explicitly foundation-only", () => {
  const schema = JSON.parse(readFileSync(new URL("../contracts/schema/contracts.v2.schema.json", import.meta.url), "utf8")) as { $schema: string; $defs: Record<string, unknown> };
  const openapi = JSON.parse(readFileSync(new URL("../contracts/openapi.v2.json", import.meta.url), "utf8")) as { openapi: string; info: Record<string, unknown> };
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  for (const name of ["CommandV2", "AckV2", "ErrorV2", "ChangePageV2", "ReconciliationV2", "ExportManifestV2", "BackupBundleV2"]) assert.ok(schema.$defs[name]);
  assert.equal(openapi.openapi, "3.1.0");
  assert.equal(openapi.info["x-contract-foundation-only"], true);
});
