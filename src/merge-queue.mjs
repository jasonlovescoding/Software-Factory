import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export function createMergeQueue(commonDirectory,branch) {
  const db=new DatabaseSync(join(commonDirectory,'factory-merge-queue.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS merge_queue(
      seq INTEGER PRIMARY KEY, branch TEXT NOT NULL, id TEXT NOT NULL, revision TEXT NOT NULL,
      UNIQUE(branch,id)
    );
    CREATE TABLE IF NOT EXISTS merge_receipts(
      branch TEXT NOT NULL, revision TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(branch,revision)
    )`);
  function enqueue(id,revision) {
    db.prepare('INSERT OR IGNORE INTO merge_queue(branch,id,revision) VALUES(?,?,?)').run(branch,id,revision);
    const registered=db.prepare('SELECT revision FROM merge_queue WHERE branch=? AND id=?').get(branch,id);
    if (registered?.revision!==revision) throw new Error('合入队列候选版本不匹配');
  }
  const head=()=>db.prepare('SELECT id, revision FROM merge_queue WHERE branch=? ORDER BY seq LIMIT 1').get(branch);
  function guard(id,operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (head()?.id!==id) throw new Error('此 Feature 尚未轮到合入');
      const value=operation();
      db.exec('COMMIT');
      return value;
    } catch(error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const remove=id=>db.prepare('DELETE FROM merge_queue WHERE branch=? AND id=?').run(branch,id);
  function complete(id,revision,summary) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT OR IGNORE INTO merge_receipts VALUES(?,?,?)').run(branch,revision,JSON.stringify(summary));
      remove(id);
      db.exec('COMMIT');
    } catch(error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function receipt(revision) {
    const record=db.prepare('SELECT body FROM merge_receipts WHERE branch=? AND revision=?').get(branch,revision);
    return record ? JSON.parse(record.body) : undefined;
  }
  return {enqueue,head,guard,remove,complete,receipt,close:()=>db.close()};
}
