/** Control-plane migration policy (#736): the pure planner's
 * fail-closed rules and the schema's secret-free surface — the checks
 * that run WITHOUT a database. The database-backed migration runs are
 * in state-postgres.test.ts (DSN-gated). */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CONTROL_PLANE_MIGRATIONS,
  pendingMigrations,
} from "../src/state/index.js";

test("migration list is contiguous from 1", () => {
  assert.ok(CONTROL_PLANE_MIGRATIONS.length >= 1);
  CONTROL_PLANE_MIGRATIONS.forEach((migration, index) => {
    assert.equal(migration.version, index + 1);
    assert.ok(migration.statements.length >= 1);
    for (const statement of migration.statements) {
      assert.equal(typeof statement, "string");
      assert.ok(statement.trim().length > 0);
    }
  });
});

test("pendingMigrations from empty applies every migration in order", () => {
  const pending = pendingMigrations(new Set());
  assert.deepEqual(
    pending.map((m) => m.version),
    CONTROL_PLANE_MIGRATIONS.map((m) => m.version),
  );
});

test("pendingMigrations from current is empty", () => {
  const all = new Set(CONTROL_PLANE_MIGRATIONS.map((m) => m.version));
  assert.deepEqual(pendingMigrations(all), []);
});

test("pendingMigrations from a partial prefix applies only the tail", (t) => {
  if (CONTROL_PLANE_MIGRATIONS.length < 2) {
    // Meaningful only once the list has more than one migration.
    t.skip("migration list has a single entry: no partial prefix exists yet");
    return;
  }
  assert.deepEqual(
    pendingMigrations(new Set([1])).map((m) => m.version),
    CONTROL_PLANE_MIGRATIONS.map((m) => m.version).filter((v) => v > 1),
  );
});

test("pendingMigrations refuses a database ahead of this build", () => {
  assert.throws(() => pendingMigrations(new Set([999])), /ahead of this build/);
  assert.throws(
    () => pendingMigrations(new Set([CONTROL_PLANE_MIGRATIONS.length + 1])),
    /ahead of this build/,
  );
});

test("pendingMigrations refuses a non-prefix applied set", (t) => {
  // A hole below an applied version means broken schema history. The
  // example needs at least THREE versions: with fewer, {1, 3} is
  // "ahead of this build" instead of a hole at 2.
  if (CONTROL_PLANE_MIGRATIONS.length < 3) {
    t.skip("migration list shorter than three: no hole example exists yet");
    return;
  }
  assert.throws(() => pendingMigrations(new Set([1, 3])), /not a prefix/);
});

const COLUMN_FORBIDDEN_PATTERN = /^(.*(secret|password|credential|bearer|authorization|api_?key|auth_?token).*|token|access_token|refresh_token)$/i;
const COLUMN_CONSTRAINT_KEYWORDS = new Set([
  "primary", "unique", "check", "foreign", "constraint", "exclude",
]);

/** Extract column names from one CREATE TABLE statement: any line
 * whose first token is followed by a type token. Constraint lines
 * (PRIMARY KEY / CHECK / ...) are skipped by keyword. Deliberately
 * type-agnostic (any column definition shape counts) so a new column
 * type cannot silently drop a column out of the scan. */
function columnNamesOf(statement: string): string[] {
  const names: string[] = [];
  for (const line of statement.split("\n")) {
    const match = /^\s+([a-z_0-9]+)\s+(\w+)/.exec(line);
    if (match === null) continue;
    if (COLUMN_CONSTRAINT_KEYWORDS.has(match[2]!.toLowerCase())) continue;
    names.push(match[1]!);
  }
  return names;
}

test("schema columns carry no secret-bearing names", () => {
  // The #736 "do not persist" rule enforced against the DDL itself:
  // no column in any migration is a credential/secret-shaped name, so
  // the schema cannot even hold the material the contract forbids.
  for (const migration of CONTROL_PLANE_MIGRATIONS) {
    for (const statement of migration.statements) {
      if (!statement.includes("CREATE TABLE")) continue;
      for (const name of columnNamesOf(statement)) {
        assert.equal(
          COLUMN_FORBIDDEN_PATTERN.test(name),
          false,
          `forbidden secret-shaped column in schema: ${name}`,
        );
      }
    }
  }
});

/** Column name introduced by an `ALTER TABLE ... ADD COLUMN` statement
 * ("" when the statement adds none). */
function addedColumnNameOf(statement: string): string {
  const match = /^\s*ALTER TABLE \w+ ADD COLUMN ([a-z_0-9]+)\b/.exec(statement);
  return match === null ? "" : match[1]!;
}

test("added columns carry no secret-bearing names either", () => {
  // The same scan has to cover additive DDL: a later migration could
  // otherwise smuggle a credential-shaped column in via ADD COLUMN.
  for (const migration of CONTROL_PLANE_MIGRATIONS) {
    for (const statement of migration.statements) {
      const name = addedColumnNameOf(statement);
      if (name === "") continue;
      assert.equal(
        COLUMN_FORBIDDEN_PATTERN.test(name),
        false,
        `forbidden secret-shaped added column: ${name}`,
      );
    }
  }
  // Boundary case: the ADD COLUMN form is actually scanned, not silently
  // skipped because it is not a CREATE TABLE.
  assert.equal(addedColumnNameOf("ALTER TABLE cp_runs ADD COLUMN api_key text"), "api_key");
});

test("the column scan flags a secret-shaped column when one appears", () => {
  // Adversarial-boundary rule: the scan is fed the boundary token
  // itself. A synthetic migration statement carrying api_key/token
  // columns MUST be flagged — a scan that passes hostile input would
  // be a scan that passes nothing.
  const hostile = `CREATE TABLE cp_hostile (
  ok_column text NOT NULL,
  api_key text NOT NULL,
  model_token bigint NOT NULL,
  PRIMARY KEY (ok_column),
  CHECK (length(api_key) = 0)
)`;
  const names = columnNamesOf(hostile);
  assert.ok(names.includes("api_key"));
  assert.ok(names.includes("model_token"));
  assert.ok(names.includes("ok_column"));
  // Constraint lines (PRIMARY KEY / CHECK) introduce no column names:
  // neither the leading keyword nor the referenced identifier inside
  // the parens reads as a column.
  assert.ok(!names.includes("primary"));
  assert.ok(!names.includes("check"));
  assert.ok(!names.includes("length"));
  assert.equal(names.some((name) => COLUMN_FORBIDDEN_PATTERN.test(name)), true);
});

test("migration 2 creates cp_review_checkpoints with its only PRIMARY KEY on scope_key", () => {
  const migration = CONTROL_PLANE_MIGRATIONS.find((m) => m.version === 2);
  assert.notEqual(migration, undefined, "migration 2 (#1854 checkpoints) exists");
  const createStatements = (migration as { statements: readonly string[] }).statements.filter(
    (statement) => statement.includes("CREATE TABLE cp_review_checkpoints"),
  );
  assert.equal(createStatements.length, 1, "exactly one cp_review_checkpoints CREATE TABLE");
  const table = createStatements[0]!;
  assert.equal((table.match(/PRIMARY KEY/g) ?? []).length, 1);
  const pkLine = table.split("\n").find((line) => line.includes("PRIMARY KEY"));
  assert.notEqual(pkLine, undefined);
  assert.match(pkLine!, /^\s*scope_key\s+text\s+PRIMARY KEY\b/);
});

test("migration 3 adds the cp_runs forge scope columns nullable", () => {
  const migration = CONTROL_PLANE_MIGRATIONS.find((m) => m.version === 3);
  assert.notEqual(migration, undefined, "migration 3 (#1854 run forge scope) exists");
  const statements = (migration as { statements: readonly string[] }).statements;
  for (const column of [
    "platform",
    "installation_id",
    "repo_full_name",
    "pr_number",
    "base_sha",
  ]) {
    const added = statements.filter(
      (statement) => addedColumnNameOf(statement) === column,
    );
    assert.equal(added.length, 1, `exactly one ADD COLUMN ${column}`);
    assert.match(added[0]!, /^ALTER TABLE cp_runs ADD COLUMN /);
    // Nullable: a pre-existing row must stay loadable (unbound), so the
    // additive DDL may not force a value onto it.
    assert.ok(!/NOT NULL|DEFAULT/i.test(added[0]!), `${column} must stay nullable`);
  }
});

test("migration 4 creates cp_investigation_evidence keyed on evidence_id", () => {
  const migration = CONTROL_PLANE_MIGRATIONS.find((m) => m.version === 4);
  assert.notEqual(migration, undefined, "migration 4 (#1871 evidence ledger) exists");
  const statements = (migration as { statements: readonly string[] }).statements;
  const createStatements = statements.filter((statement) =>
    statement.includes("CREATE TABLE cp_investigation_evidence"),
  );
  assert.equal(createStatements.length, 1, "exactly one cp_investigation_evidence CREATE TABLE");
  const table = createStatements[0]!;
  assert.equal((table.match(/PRIMARY KEY/g) ?? []).length, 1);
  const pkLine = table.split("\n").find((line) => line.includes("PRIMARY KEY"));
  assert.notEqual(pkLine, undefined);
  // One entry per evidenceId: the idempotency identity is the table's
  // only key, so a replay can never add a second row.
  assert.match(pkLine!, /^\s*evidence_id\s+text\s+PRIMARY KEY\b/);
  // The ledger's two access paths are the per-run listing and the
  // operator's age purge, so both projections stay NOT NULL (a row
  // without them is a row no listing can find) and each is indexed.
  for (const column of ["run_id", "recorded_at_ms"]) {
    assert.match(table, new RegExp(`^\\s+${column}\\s+(text|bigint)\\s+NOT NULL`, "m"));
    const indexed = statements.filter((statement) =>
      new RegExp(`CREATE INDEX \\w+ ON cp_investigation_evidence \\(${column}\\)`).test(statement),
    );
    assert.equal(indexed.length, 1, `exactly one index on ${column}`);
  }
});
