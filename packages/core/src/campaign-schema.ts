export const campaignSchema = `
CREATE TABLE campaigns (
 id TEXT PRIMARY KEY, objective TEXT NOT NULL, repo TEXT NOT NULL, base TEXT NOT NULL,
 baseSha TEXT NOT NULL, handoff TEXT NOT NULL, maxActive INTEGER NOT NULL, maxTasks INTEGER NOT NULL,
 maxRepairs INTEGER NOT NULL, profile TEXT, paused INTEGER NOT NULL DEFAULT 1, sealed INTEGER NOT NULL DEFAULT 0,
 revision INTEGER NOT NULL DEFAULT 0, updatedAt TEXT NOT NULL, owner TEXT, expires INTEGER, drift INTEGER DEFAULT 0
);
CREATE TABLE campaign_tasks (
 campaign TEXT NOT NULL REFERENCES campaigns(id), key TEXT NOT NULL, task TEXT NOT NULL, agent TEXT NOT NULL,
 runId TEXT UNIQUE REFERENCES runs(id) ON DELETE SET NULL, phase TEXT NOT NULL DEFAULT 'queued',
 repairs INTEGER NOT NULL DEFAULT 0, checked TEXT, error TEXT, PRIMARY KEY(campaign,key)
);
CREATE TABLE campaign_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, campaign TEXT NOT NULL REFERENCES campaigns(id),
 kind TEXT NOT NULL, message TEXT NOT NULL, time TEXT NOT NULL
);
CREATE INDEX campaign_event_order ON campaign_events(campaign,id);
CREATE TABLE campaign_acks (
 subscriber TEXT NOT NULL, event INTEGER NOT NULL REFERENCES campaign_events(id), PRIMARY KEY(subscriber,event)
);
CREATE TABLE campaign_reviews (
 runId TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, headSha TEXT NOT NULL, baseSha TEXT NOT NULL,
 reviewer TEXT NOT NULL, win TEXT NOT NULL, risk TEXT NOT NULL, recommendation TEXT NOT NULL,
 findings TEXT NOT NULL, complete INTEGER NOT NULL, PRIMARY KEY(runId,headSha,baseSha,reviewer)
);
CREATE TRIGGER campaign_time AFTER INSERT ON campaign_events BEGIN
 UPDATE campaigns SET updatedAt=NEW.time,revision=NEW.id WHERE id=NEW.campaign;
END;
CREATE TRIGGER campaign_attempt AFTER UPDATE OF status,result_sha,worktree_path,pr_url,sync_health ON attempts
WHEN EXISTS(SELECT 1 FROM campaign_tasks WHERE runId=NEW.run_id AND phase!='abandoned')
AND (NEW.status != OLD.status OR NEW.result_sha IS NOT OLD.result_sha OR NEW.worktree_path IS NOT OLD.worktree_path
 OR NEW.pr_url IS NOT OLD.pr_url OR (json_extract(NEW.sync_health,'$.phase')='needs_input'
 AND json_extract(OLD.sync_health,'$.phase') IS NOT 'needs_input')
 OR (json_extract(OLD.sync_health,'$.phase')='needs_input' AND json_extract(NEW.sync_health,'$.phase') IS NOT 'needs_input'))
BEGIN
 UPDATE campaign_tasks SET phase=CASE
   WHEN NEW.status='done' THEN 'done'
   WHEN NEW.status='queued' THEN phase
   WHEN phase='submitting' AND NEW.status='stale' THEN 'uncertain'
   WHEN NEW.status='running' AND json_extract(NEW.sync_health,'$.phase')='needs_input' THEN 'needs_input'
   WHEN NEW.status='running' THEN 'running'
   WHEN phase='submitting' AND NEW.status='failed' THEN 'uncertain'
   ELSE NEW.status END, checked=CASE WHEN NEW.result_sha IS NOT OLD.result_sha THEN NULL ELSE checked END, error=CASE WHEN NEW.status='done' THEN NULL ELSE error END
 WHERE runId=NEW.run_id;
 INSERT INTO campaign_events(campaign,kind,message,time)
 SELECT campaign, CASE WHEN NEW.pr_url IS NOT OLD.pr_url THEN 'shipped'
 WHEN NEW.worktree_path IS NOT OLD.worktree_path THEN 'checkout'
 WHEN json_extract(NEW.sync_health,'$.phase')='needs_input' THEN 'needs_input'
 ELSE phase END, key || ' (' || NEW.run_id || ') ' || phase, NEW.updated_at
 FROM campaign_tasks WHERE runId=NEW.run_id;
END;
CREATE TRIGGER campaign_verification_start AFTER INSERT ON verification_jobs
BEGIN
 INSERT INTO campaign_events(campaign,kind,message,time)
 SELECT t.campaign,'verification.running',t.key || ' ' || NEW.mode,NEW.started
 FROM attempts a JOIN campaign_tasks t ON t.runId=a.run_id WHERE a.id=NEW.attempt_id;
END;
CREATE TRIGGER campaign_verification AFTER UPDATE OF status ON verification_jobs
WHEN OLD.status != NEW.status
BEGIN
 INSERT INTO campaign_events(campaign,kind,message,time)
 SELECT t.campaign,'verification.' || NEW.status,t.key || ' ' || NEW.mode || ' ' || NEW.status,NEW.finished
 FROM attempts a JOIN campaign_tasks t ON t.runId=a.run_id WHERE a.id=NEW.attempt_id;
END;
CREATE TRIGGER campaign_history BEFORE DELETE ON runs BEGIN
 UPDATE campaign_tasks SET phase='archived' WHERE runId=OLD.id;
END;`;
