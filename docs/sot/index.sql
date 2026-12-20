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
  review TEXT NOT NULL CHECK(review IN ('approved','unreviewed','superseded','not_applicable')),
  check_label_hash TEXT
) STRICT;
CREATE INDEX check_history ON docs(task_id,check_label_hash,recorded_at DESC) WHERE check_label_hash IS NOT NULL;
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

-- local session extension v1 (also applied separately to existing v1 databases)
CREATE TABLE IF NOT EXISTS session_segments (
  segment_id TEXT PRIMARY KEY,
  host TEXT NOT NULL CHECK(host IN ('codex','claude','agy','qwen')),
  session_key TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  UNIQUE(segment_id,host,session_key)
) STRICT;
CREATE TABLE IF NOT EXISTS session_events (
  host TEXT NOT NULL,
  session_key TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK(seq>=0),
  event_key TEXT NOT NULL,
  segment_id TEXT NOT NULL,
  byte_start INTEGER NOT NULL CHECK(byte_start>=0),
  byte_length INTEGER NOT NULL CHECK(byte_length>0),
  task_id TEXT,
  PRIMARY KEY(host,session_key,seq),
  UNIQUE(host,session_key,event_key),
  UNIQUE(segment_id,byte_start),
  FOREIGN KEY(segment_id,host,session_key)
    REFERENCES session_segments(segment_id,host,session_key) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS session_task ON session_events(task_id,host,session_key,seq);
CREATE INDEX IF NOT EXISTS session_sequence ON session_events(session_key,seq);
CREATE INDEX IF NOT EXISTS segments_by_session ON session_segments(session_key,segment_id);
CREATE TABLE IF NOT EXISTS episodes (
  episode_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  input_digest TEXT NOT NULL CHECK(length(input_digest)=64),
  extractor_version TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS episode_task ON episodes(task_id);
-- Keep incoming links discoverable even when a source is missing.
CREATE TABLE IF NOT EXISTS session_refs (
  owner_kind TEXT NOT NULL CHECK(owner_kind IN ('episode','evidence','note')),
  owner_id TEXT NOT NULL,
  segment_id TEXT NOT NULL,
  first_seq INTEGER NOT NULL CHECK(first_seq>=0),
  last_seq INTEGER NOT NULL CHECK(last_seq>=first_seq),
  expected_digest TEXT NOT NULL CHECK(length(expected_digest)=64),
  PRIMARY KEY(owner_kind,owner_id,segment_id,first_seq,last_seq)
) STRICT;
CREATE INDEX IF NOT EXISTS session_incoming ON session_refs(segment_id,first_seq,last_seq);
