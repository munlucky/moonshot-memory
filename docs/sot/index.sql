-- Disposable, one local database per project. Build inside a transaction.
CREATE TABLE docs (
  rid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('evidence','handoff','note','wiki','closure','relay_snapshot')),
  task_id TEXT,
  run_id TEXT,
  session_id TEXT,
  recorded_at TEXT NOT NULL,
  digest TEXT NOT NULL,
  relative_path TEXT NOT NULL UNIQUE,
  review TEXT NOT NULL CHECK(review IN ('approved','unreviewed','superseded','not_applicable'))
) STRICT;
CREATE INDEX task_scope ON docs(task_id,run_id,kind);
CREATE INDEX event_window ON docs(session_id,recorded_at,id);
CREATE TABLE refs (
  src TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK(relation IN ('evidence','previous','supersedes','proposal','closes','snapshot')),
  dst TEXT NOT NULL,
  expected_digest TEXT,
  PRIMARY KEY(src,relation,dst)
) STRICT;
-- dst may only exist on the originating PC.
CREATE INDEX incoming ON refs(dst,relation);
CREATE VIRTUAL TABLE search USING fts5(title,body,tokenize='unicode61',prefix='2 3');
PRAGMA user_version=1;
