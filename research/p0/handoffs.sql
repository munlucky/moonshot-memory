-- akitaonrails/ai-memory c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0
-- crates/ai-memory-store/src/{ops,reader}.rs
-- Manual handoff, Unattributed, state filter enabled, limit 12.
-- MIT License
--
-- Copyright (c) 2026 Fabio Akita
--
-- Permission is hereby granted, free of charge, to any person obtaining a copy
-- of this software and associated documentation files (the "Software"), to deal
-- in the Software without restriction, including without limitation the rights
-- to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
-- copies of the Software, and to permit persons to whom the Software is
-- furnished to do so, subject to the following conditions:
--
-- The above copyright notice and this permission notice shall be included in all
-- copies or substantial portions of the Software.
--
-- THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
-- IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
-- FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
-- AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
-- LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
-- OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
-- SOFTWARE.

INSERT INTO handoffs
(id, workspace_id, project_id, from_session_id, from_agent, to_agent, cwd, summary,
open_questions, next_steps, files_touched, state, created_at, owner_user, manual)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'open', ?12, ?13, ?14);

SELECT id, workspace_id, project_id, from_session_id, from_agent, to_agent,
cwd, summary, open_questions, next_steps, files_touched, state,
created_at, accepted_by, accepted_at, accepted_by_session,
owner_user, accepted_by_user, manual
FROM handoffs
WHERE workspace_id = ?1 AND project_id = ?2 AND state = ?3 AND owner_user IS NULL
ORDER BY created_at DESC
LIMIT 12;

UPDATE handoffs SET state = 'expired'
WHERE id = ?1 AND workspace_id = ?2 AND project_id = ?3
AND state = 'open' AND owner_user IS NULL;
