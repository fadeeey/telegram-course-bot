import { createHash, createHmac, randomUUID } from 'node:crypto';
import { migrate, requireThat } from './ui.mjs';

export function progressRevision(legalDocuments) {
  const bundle = legalDocuments?.();
  if (!['approved', 'draft'].includes(bundle?.status) || typeof bundle.documents?.consent !== 'string') return;
  const parts = bundle.documents.consent.split(/^## (?=\d+\. )/m).filter(text => text.startsWith('2. '));
  const section = parts[0];
  if (parts.length !== 1 || section.split('\n')[0].trim() !== '2. Согласие спортсмена на предоставление сводки и уведомлений о прогрессе родителю' ||
      !section.includes('Мне исполнилось 14 лет.')) return;
  return createHash('sha256').update(JSON.stringify(['progress-summary-v1', section.trim()])).digest('hex');
}

export function createProgressSharing(store, access, legalDocuments) {
  const { one, run, tx, now } = store;
  migrate(store, 'progress-sharing-1', `
    ALTER TABLE family_links ADD COLUMN link_id TEXT;
    UPDATE family_links SET link_id=lower(hex(randomblob(16)));
    CREATE TRIGGER family_link_created AFTER INSERT ON family_links BEGIN
      UPDATE family_links SET link_id=lower(hex(randomblob(16))) WHERE enrollment_id=NEW.enrollment_id;
    END;
    CREATE TRIGGER family_link_changed AFTER UPDATE OF active,account_id,role ON family_links BEGIN
      UPDATE family_links SET link_id=lower(hex(randomblob(16))) WHERE enrollment_id=NEW.enrollment_id;
    END;
    CREATE TABLE progress_decisions(
      id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL, link_id TEXT NOT NULL,
      athlete_id INTEGER NOT NULL, parent_id INTEGER NOT NULL, decision TEXT NOT NULL,
      document_hash TEXT, decided_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX progress_by_link ON progress_decisions(link_id);
  `);
  const exists = name => one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",name);
  function retire(enrollmentId) {
    if (exists('outbox')) run(`UPDATE outbox SET status='cancelled' WHERE kind IN ('parent-progress','parent-report')
      AND status='pending' AND json_extract(data,'$.enrollment_id')=?`,enrollmentId);
    if (exists('parent_notification_events')) run("UPDATE parent_notification_events SET state='discarded' WHERE enrollment_id=? AND state='pending'",enrollmentId);
  }
  function state(id) {
    const member = access(id);
    if (!member || !['parent','athlete'].includes(member.role)) return;
    const linkId = one('SELECT link_id FROM family_links WHERE enrollment_id=? AND active=1',member.id)?.link_id;
    if (!linkId) return;
    const athleteId = member.buyer_role === 'athlete' ? member.buyer_id : member.athlete_id;
    const parentId = member.buyer_role === 'parent' ? member.buyer_id : member.parent_id;
    if (!athleteId || !parentId || athleteId === parentId) return;
    const athlete = access(athleteId), parent = access(parentId);
    if (athlete?.role !== 'athlete' || parent?.role !== 'parent' || athlete.id !== member.id || parent.id !== member.id) return;
    const last = one(`SELECT * FROM progress_decisions WHERE link_id=? AND athlete_id=? AND parent_id=?
      AND enrollment_id=? ORDER BY rowid DESC LIMIT 1`,linkId,athleteId,parentId,member.id);
    const under14 = one("SELECT 1 FROM events WHERE dedupe_key=? AND type='progress_under14'",'progress-under14:'+athleteId);
    const age = under14 ? 'under14' : last?.decision === 'allow14plus' ? '14plus' : 'unknown';
    const documentHash = progressRevision(legalDocuments);
    const canGrant = Boolean(documentHash && !under14);
    const granted = last?.decision === 'allow14plus';
    const revision = createHmac('sha256',store.secret)
      .update(JSON.stringify(['progress-ui-v2',linkId,athleteId,parentId,last?.id,documentHash,age])).digest('hex').slice(0,24);
    return { enrollmentId:member.id,linkId,athleteId,parentId,age,canGrant,granted,revision,documentHash,
      allowed:granted && canGrant && last.document_hash === documentHash,
      decisionId:last?.id, decidedAt:last?.decided_at };
  }
  const canView = id => {
    const current = state(id);
    return Boolean(current?.parentId === id && current.allowed);
  };
  function decide(id,revision,decision) {
    return tx(()=>{
      const current = state(id);
      requireThat(current?.athleteId === id && revision === current.revision,'Экран устарел. Откройте семейный доступ заново.');
      requireThat(['allow14plus','under14','decline','revoke'].includes(decision),'Неизвестное решение.');
      if (decision === 'allow14plus') requireThat(current.canGrant && !current.allowed,'Сейчас открыть сводку нельзя.');
      if (decision === 'revoke') requireThat(current.granted,'Сводка уже закрыта.');
      // A replacement parent must not reset an athlete's own age declaration.
      if (decision === 'under14') store.event('progress_under14',id,{},'progress-under14:'+id);
      run('INSERT INTO progress_decisions VALUES(?,?,?,?,?,?,?,?)',randomUUID(),current.enrollmentId,
        current.linkId,id,current.parentId,decision,current.documentHash ?? null,now());
      retire(current.enrollmentId);
      return state(id);
    });
  }
  return {state,canView,decide,retire};
}
