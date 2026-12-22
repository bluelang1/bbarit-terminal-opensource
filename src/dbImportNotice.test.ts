import { describe, expect, it } from 'vitest';
import { dbImportNotice, type DbImportStatus } from './dbImportNotice';
import { en } from './i18n/en';
import { ko } from './i18n/ko';

const base: DbImportStatus = {
  kind: 'imported',
  oldStore: '/home/u/.config/octo/bbarit.db',
  source: '/home/u/.config/octo/bbarit.db.export/bbarit-dump.json',
  rows: 10,
  inserted: 10,
  replaced: 0,
  replacedFile: null,
  finalExport: false,
  finalFlag: true,
  exportedAt: '2026-12-01T00:00:00Z',
  oldStoreModifiedAt: '2026-12-01T01:00:00Z',
  oldStoreNewer: false,
  refusedNewer: null,
  corruptBackup: null,
  error: null,
  needsNotice: true,
};
const tEn = (k: keyof typeof en) => en[k];
const fmt = (iso: string | null) => iso ?? '?';

describe('dbImportNotice', () => {
  it('stays silent when the backend says no notice (final export, done, fresh install)', () => {
    expect(dbImportNotice({ ...base, finalExport: true, needsNotice: false }, tEn, fmt)).toBeNull();
    expect(dbImportNotice({ ...base, kind: 'none', needsNotice: false }, tEn, fmt)).toBeNull();
    expect(dbImportNotice(null, tEn, fmt)).toBeNull();
  });

  it('says a non-final import may be stale, with the backup time and old store path', () => {
    const n = dbImportNotice(base, tEn, fmt)!;
    expect(n.id).toBe('db-import-stale');
    expect(n.desc).toContain('2026-12-01T00:00:00Z');
    expect(n.desc).toContain(base.oldStore);
    expect(n.desc).not.toMatch(/\{\w+\}/);
  });

  it('mentions a newer refused dump, also after a final import', () => {
    const stale = dbImportNotice({ ...base, refusedNewer: '2026-12-02T00:00:00Z' }, tEn, fmt)!;
    expect(stale.id).toBe('db-import-stale');
    expect(stale.desc).toContain('2026-12-02T00:00:00Z');
    expect(stale.desc).toContain('bbarit-dump.refused.json');
    const fin = dbImportNotice({ ...base, finalExport: true, refusedNewer: '2026-12-02T00:00:00Z' }, tEn, fmt)!;
    expect(fin.id).toBe('db-import-refused');
    expect(fin.desc).toContain('2026-12-02T00:00:00Z');
    expect(dbImportNotice({ ...base, finalExport: true }, tEn, fmt)).toBeNull();
  });

  it('names the later change time when the old store changed after the backup', () => {
    const n = dbImportNotice({ ...base, oldStoreNewer: true }, tEn, fmt)!;
    expect(n.desc).toContain('2026-12-01T01:00:00Z');
    expect(n.desc).toContain('2026-12-01T00:00:00Z');
  });

  it('reports data not moved yet and failures', () => {
    const notMoved = dbImportNotice({ ...base, kind: 'notMoved', exportedAt: null }, tEn, fmt)!;
    expect(notMoved.id).toBe('db-import-not-moved');
    expect(notMoved.desc).toContain(base.oldStore);
    const failed = dbImportNotice({ ...base, kind: 'failed', error: 'boom' }, tEn, fmt)!;
    expect(failed.id).toBe('db-import-failed');
    expect(failed.desc).toContain('boom');
  });

  it('reports a store reset before anything else', () => {
    const reset = dbImportNotice({ ...base, finalExport: true, corruptBackup: '/x/bbarit.v4.db.corrupt-1.bak' }, tEn, fmt)!;
    expect(reset.id).toBe('db-import-reset');
    expect(reset.desc).toContain('/x/bbarit.v4.db.corrupt-1.bak');
    expect(reset.desc).toContain('2026-12-01T00:00:00Z');
    const empty = dbImportNotice({ ...base, kind: 'none', corruptBackup: '/x/b.bak' }, tEn, fmt)!;
    expect(empty.desc).not.toContain('2026-12-01');
  });

  it('has Korean text for every key, with the same placeholders', () => {
    const keys = Object.keys(en).filter((k) => k.startsWith('db.import.')) as (keyof typeof en)[];
    expect(keys.length).toBe(12);
    for (const k of keys) {
      const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
      expect(ko[k], k).toBeTruthy();
      expect(ph(ko[k]), k).toEqual(ph(en[k]));
    }
  });
});
