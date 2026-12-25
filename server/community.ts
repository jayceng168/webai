import "dotenv/config";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import type { Candidate } from "./scoring.js";
import { promptVersion } from "./catalog.js";
export type User = { id: number; name: string; admin: number };
export type Photo = {
  id: string;
  owner: number;
  visible: number;
  title: string;
  created: number;
  image: Buffer;
  thumb: Buffer;
  proof: string;
  accuracy_public: number;
};
const ephemeral =
  !!process.env.NODE_TEST_CONTEXT && !process.env.DETECTIVE_TEST_DIR;
const dataDirectory = resolve(
  process.env.DETECTIVE_TEST_DIR || process.env.DATA_DIR || "data",
);
if (!ephemeral) mkdirSync(dataDirectory, { recursive: true });
export const db = new Database(
  ephemeral ? ":memory:" : join(dataDirectory, "site.sqlite"),
);
db.pragma("journal_mode=WAL");
db.pragma("foreign_keys=ON");
db.pragma("secure_delete=ON");
db.pragma("busy_timeout=5000");
db.exec(
  [
    "CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT NOT NULL,login TEXT NOT NULL UNIQUE,password TEXT NOT NULL,admin INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,expires INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY,owner INTEGER NOT NULL REFERENCES users(id),title TEXT NOT NULL,visible INTEGER NOT NULL,created INTEGER NOT NULL,image BLOB NOT NULL,thumb BLOB NOT NULL,proof TEXT NOT NULL,accuracy_public INTEGER NOT NULL DEFAULT 0,single_public INTEGER NOT NULL DEFAULT 0,accuracy_single_public INTEGER NOT NULL DEFAULT 0,speed_public INTEGER NOT NULL DEFAULT 0)",
    "CREATE INDEX IF NOT EXISTS owned ON photos(owner,created)",
    "CREATE INDEX IF NOT EXISTS published ON photos(visible,created)",
    "CREATE TABLE IF NOT EXISTS results(id INTEGER PRIMARY KEY,photo TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,provider TEXT NOT NULL,model TEXT NOT NULL,candidates TEXT NOT NULL,created INTEGER NOT NULL,duration_ms INTEGER CHECK(duration_ms>0),prompt_version TEXT NOT NULL DEFAULT 'geo-v1',thinking_setting TEXT NOT NULL DEFAULT 'default',thinking_choice TEXT NOT NULL DEFAULT 'auto',UNIQUE(photo,uid,provider,model))",
    "CREATE INDEX IF NOT EXISTS results_public ON results(photo,created)",
    "CREATE TABLE IF NOT EXISTS stars(photo TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,PRIMARY KEY(photo,uid))",
    "CREATE TABLE IF NOT EXISTS reports(photo TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,reason TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(photo,uid))",
  ].join(";"),
);
export function prepareCommunityDatabase(database: Database.Database) {
  const resultColumns = database.pragma("table_info(results)") as {
    name: string;
  }[];
  if (resultColumns.length && !resultColumns.some((column) => column.name === "prompt_version"))
    database.exec(
      "ALTER TABLE results ADD COLUMN prompt_version TEXT NOT NULL DEFAULT 'geo-v1'",
    );
  if (resultColumns.length && !resultColumns.some(c => c.name === "duration_ms"))
    database.exec("ALTER TABLE results ADD COLUMN duration_ms INTEGER CHECK(duration_ms>0)");
  if (resultColumns.length && !resultColumns.some(c => c.name === "thinking_setting"))
    database.exec("ALTER TABLE results ADD COLUMN thinking_setting TEXT NOT NULL DEFAULT 'default'");
  if (resultColumns.length && !resultColumns.some(c => c.name === "thinking_choice"))
    database.exec("ALTER TABLE results ADD COLUMN thinking_choice TEXT NOT NULL DEFAULT 'auto'");
  // Keep the original UNIQUE(photo,uid,provider,model) row as the participation
  // and vote anchor. Retries append to it, so no old results need rebuilding.
  if (resultColumns.length) database.exec(`
    CREATE TABLE IF NOT EXISTS result_repeats(
      result INTEGER NOT NULL REFERENCES results(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL CHECK(attempt>=2), candidates TEXT NOT NULL,
      created INTEGER NOT NULL, prompt_version TEXT NOT NULL,
      duration_ms INTEGER NOT NULL CHECK(duration_ms>0), thinking_setting TEXT NOT NULL DEFAULT 'default', thinking_choice TEXT NOT NULL DEFAULT 'auto',
      PRIMARY KEY(result,attempt)
    ) WITHOUT ROWID;
  `);
  const repeatColumns = database.pragma("table_info(result_repeats)") as { name: string }[];
  if (repeatColumns.length && !repeatColumns.some(c => c.name === "thinking_setting"))
    database.exec("ALTER TABLE result_repeats ADD COLUMN thinking_setting TEXT NOT NULL DEFAULT 'default'");
  if (repeatColumns.length && !repeatColumns.some(c => c.name === "thinking_choice"))
    database.exec("ALTER TABLE result_repeats ADD COLUMN thinking_choice TEXT NOT NULL DEFAULT 'auto'");
  database.exec("DROP VIEW IF EXISTS model_attempts");
  database.exec(`CREATE VIEW model_attempts AS
    SELECT id,photo,uid,provider,model,1 AS attempt,candidates,created,prompt_version,duration_ms,thinking_setting,thinking_choice FROM results
    UNION ALL
    SELECT r.id,r.photo,r.uid,r.provider,r.model,t.attempt,t.candidates,t.created,t.prompt_version,t.duration_ms,t.thinking_setting,t.thinking_choice
    FROM results r JOIN result_repeats t ON t.result=r.id`);
  const photoColumns = database.pragma("table_info(photos)") as {
    name: string;
  }[];
  if (
    photoColumns.length &&
    !photoColumns.some((c) => c.name === "accuracy_public")
  )
    database.exec(
      "ALTER TABLE photos ADD COLUMN accuracy_public INTEGER NOT NULL DEFAULT 0",
    );
  const freshPhotoColumns = database.pragma("table_info(photos)") as {name:string}[];
  if (freshPhotoColumns.length && !freshPhotoColumns.some(c => c.name === "single_public"))
    database.exec("ALTER TABLE photos ADD COLUMN single_public INTEGER NOT NULL DEFAULT 0");
  if (freshPhotoColumns.length && !freshPhotoColumns.some(c => c.name === "accuracy_single_public"))
    database.exec("ALTER TABLE photos ADD COLUMN accuracy_single_public INTEGER NOT NULL DEFAULT 0");
  if (freshPhotoColumns.length && !freshPhotoColumns.some(c => c.name === "speed_public"))
    database.exec("ALTER TABLE photos ADD COLUMN speed_public INTEGER NOT NULL DEFAULT 0");
  // Existing approvals were for aggregates only. The two global scopes can
  // be renewed independently. Single-photo permissions remain independent.
  for (const field of ["accuracy_small", "speed_small", "single_speed_small"]) {
    if (freshPhotoColumns.length && !freshPhotoColumns.some(c=>c.name===field))
      database.exec(`ALTER TABLE photos ADD COLUMN ${field} INTEGER NOT NULL DEFAULT 0 CHECK(${field} IN (0,1))`);
  }
  database.exec(`CREATE TABLE IF NOT EXISTS solo_timing(
    photo TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY(photo,uid)
  ) WITHOUT ROWID`);
  const oldVotes = database.pragma("table_info(model_votes)") as {
    name: string;
    pk: number;
  }[];
  const primary = oldVotes
    .filter((c) => c.pk)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name)
    .join(",");
  const migrate = oldVotes.length > 0 && primary !== "photo,uid,provider,model";
  database.transaction(() => {
    if (migrate)
      database.exec("ALTER TABLE model_votes RENAME TO previous_votes");
    database.exec(
      "CREATE TABLE IF NOT EXISTS model_votes(photo TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,provider TEXT NOT NULL,model TEXT NOT NULL,vote INTEGER NOT NULL CHECK(vote IN (-1,1)),created INTEGER NOT NULL,PRIMARY KEY(photo,uid,provider,model))",
    );
    if (migrate) {
      const compatible = [
        "photo",
        "uid",
        "provider",
        "model",
        "vote",
        "created",
      ].every((n) => oldVotes.some((c) => c.name === n));
      if (!compatible) throw Error("无法迁移原有投票数据，请核对数据表字段。");
      database.exec(
        "INSERT INTO model_votes(photo,uid,provider,model,vote,created) SELECT photo,uid,provider,model,vote,created FROM previous_votes",
      );
      database.exec("DROP TABLE previous_votes");
      database.exec("DROP INDEX IF EXISTS votes_public");
    }
    database.exec(
      "CREATE INDEX IF NOT EXISTS votes_by_model ON model_votes(provider,model,created)",
    );
  })();
  database.exec(
    "CREATE TABLE IF NOT EXISTS accuracy_samples(photo TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,provider TEXT NOT NULL,model TEXT NOT NULL,score REAL NOT NULL CHECK(score>=0 AND score<=100),best REAL NOT NULL DEFAULT 0 CHECK(best>=0 AND best<=100),attempts INTEGER NOT NULL DEFAULT 1 CHECK(attempts>0),created INTEGER NOT NULL,PRIMARY KEY(photo,provider,model))",
  );
  const accuracyColumns = database.pragma("table_info(accuracy_samples)") as {
    name: string;
  }[];
  if (!accuracyColumns.some((c) => c.name === "best"))
    database.exec(
      "ALTER TABLE accuracy_samples ADD COLUMN best REAL NOT NULL DEFAULT 0 CHECK(best>=0 AND best<=100)",
    );
  // Older samples only stored the first prediction, never a lower best score.
  database.exec("UPDATE accuracy_samples SET best=score WHERE best<score");
  if (!accuracyColumns.some((c) => c.name === "attempts"))
    database.exec(
      "ALTER TABLE accuracy_samples ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1 CHECK(attempts>0)",
    );
  // Frozen with the exact attempts from which the owner scored this snapshot.
  if (!accuracyColumns.some(c => c.name === "median_ms"))
    database.exec("ALTER TABLE accuracy_samples ADD COLUMN median_ms REAL CHECK(median_ms>0)");
  if (!accuracyColumns.some(c => c.name === "timed_attempts"))
    database.exec("ALTER TABLE accuracy_samples ADD COLUMN timed_attempts INTEGER NOT NULL DEFAULT 0 CHECK(timed_attempts>=0)");
  if (!accuracyColumns.some(c => c.name === "timed_score"))
    database.exec("ALTER TABLE accuracy_samples ADD COLUMN timed_score REAL CHECK(timed_score>=0 AND timed_score<=100)");
  if (!accuracyColumns.some(c => c.name === "timed_people")) {
    // Before multiple attempts were supported, every timed row was a different account.
    database.transaction(() => {
      database.exec("ALTER TABLE accuracy_samples ADD COLUMN timed_people INTEGER NOT NULL DEFAULT 0 CHECK(timed_people>=0)");
      database.exec("UPDATE accuracy_samples SET timed_people=timed_attempts");
    })();
  }
  if (!accuracyColumns.some(c => c.name === "needs_refresh"))
    database.exec("ALTER TABLE accuracy_samples ADD COLUMN needs_refresh INTEGER NOT NULL DEFAULT 0");
  database.exec(
    "CREATE INDEX IF NOT EXISTS accuracy_by_model ON accuracy_samples(provider,model,created)",
  );
}
prepareCommunityDatabase(db);
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function accessiblePhoto(id: string, user?: User) {
  return db
    .prepare(
      "SELECT id FROM photos WHERE id=? AND (visible=1 OR owner=? OR ?=1)",
    )
    .get(id, user?.id ?? 0, user?.admin ?? 0) as Pick<Photo, "id"> | undefined;
}
export function challengeImage(id: string, user: User) {
  return db
    .prepare<
      [string, number, number],
      { image: Buffer; orientation: number }
    >("SELECT image,orientation FROM photos WHERE id=? AND (visible=1 OR owner=? OR ?=1)")
    .get(id, user.id, user.admin);
}
export function removeScores(id: string) {
  db.transaction(() => {
    db.prepare("UPDATE photos SET accuracy_public=0,accuracy_small=0,accuracy_single_public=0 WHERE id=?").run(id);
    // Speed publication is an independent opt-in and is revoked separately.
    db.prepare("DELETE FROM accuracy_samples WHERE photo=?").run(id);
  })();
}
export function latestRun(
  photo: string,
  uid: number,
  provider: string,
  model: string,
) {
  const row = db
    .prepare<
      [string, number, string, string],
      {
        candidates: string;
        created: number;
        vote: 1 | -1 | null;
        promptVersion: string;
        durationMs: number | null;
        thinkingSetting: string;
        thinkingChoice: string;
        attempts: number;
      }
    >(`SELECT r.candidates,r.created,v.vote,r.prompt_version AS promptVersion,r.duration_ms AS durationMs,r.thinking_setting AS thinkingSetting,r.thinking_choice AS thinkingChoice,r.attempt AS attempts
       FROM model_attempts r LEFT JOIN model_votes v USING(photo,uid,provider,model)
       WHERE r.photo=? AND r.uid=? AND r.provider=? AND r.model=? ORDER BY r.attempt DESC LIMIT 1`)
    .get(photo, uid, provider, model);
  if (row)
    return {
      candidates: JSON.parse(row.candidates) as Candidate[],
      attempts: row.attempts,
      promptVersion: row.promptVersion,
      durationMs: row.durationMs,
      thinkingSetting: row.thinkingSetting,
      thinkingChoice: row.thinkingChoice,
      created: row.created,
      vote: row.vote,
      ownRun: 1,
    };
}
export function saveRun(
  photo: Pick<Photo, "id">,
  user: User,
  provider: string,
  model: string,
  candidates: Candidate[],
  durationMs: number,
  expectedAttempts = 0,
  thinkingSetting = "default",
  thinkingChoice = "auto",
) {
  const identity = [photo.id, user.id, provider, model] as const;
  const values = [JSON.stringify(candidates.slice(0, 3)), Date.now(), promptVersion, durationMs, thinkingSetting, thinkingChoice] as const;
  return db.transaction(() => {
    const recorded = expectedAttempts === 0
      ? db.prepare(`INSERT INTO results(photo,uid,provider,model,candidates,created,prompt_version,duration_ms,thinking_setting,thinking_choice)
          VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(photo,uid,provider,model) DO NOTHING`).run(...identity,...values).changes
      : db.prepare(`INSERT INTO result_repeats(result,attempt,candidates,created,prompt_version,duration_ms,thinking_setting,thinking_choice)
          SELECT id,?,?,?,?,?,?,? FROM results WHERE photo=? AND uid=? AND provider=? AND model=?
          AND coalesce((SELECT max(attempt) FROM result_repeats WHERE result=results.id),1)=?`)
          .run(expectedAttempts + 1, ...values, ...identity, expectedAttempts).changes;
    // Automatic scores are derived from the saved attempts on every read;
    // no stored snapshot needs to be invalidated here.
    return { recorded: !!recorded, ...latestRun(...identity)! };
  }).immediate();
}
