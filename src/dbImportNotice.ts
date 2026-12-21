// One-time notice about moving the SurrealDB 2.x data into the 4.x store
// (src-tauri/src/db.rs DbImportStatus, command `db_import_status`).
// A final export (written on quit / before the update restart) imports silently; a
// possibly stale import, data not moved yet, a failed import or a store reset are shown.
import type { TranslationKey } from './i18n/en';

export interface DbImportStatus {
  kind: 'none' | 'imported' | 'notMoved' | 'failed';
  oldStore: string;
  source: string | null;
  rows: number;
  inserted: number;
  finalExport: boolean | null;
  exportedAt: string | null;
  oldStoreModifiedAt: string | null;
  oldStoreNewer: boolean | null;
  corruptBackup: string | null;
  error: string | null;
  needsNotice: boolean;
}

export interface DbImportNotice {
  id: string;
  title: string;
  desc: string;
}

type Translate = (key: TranslationKey) => string;

function fill(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k] : m));
}

function localTime(iso: string | null): string {
  if (!iso) return '?';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function dbImportNotice(
  status: DbImportStatus | null | undefined,
  t: Translate,
  fmt: (iso: string | null) => string = localTime,
): DbImportNotice | null {
  if (!status || !status.needsNotice) return null;
  const vars = {
    oldStore: status.oldStore,
    exportedAt: fmt(status.exportedAt),
    modifiedAt: fmt(status.oldStoreModifiedAt),
    backup: status.corruptBackup ?? '',
    error: status.error ?? '',
  };
  if (status.corruptBackup) {
    const desc = status.kind === 'imported' ? 'db.import.reset.desc' : 'db.import.resetEmpty.desc';
    return { id: 'db-import-reset', title: t('db.import.reset.title'), desc: fill(t(desc), vars) };
  }
  switch (status.kind) {
    case 'imported': {
      const desc = status.oldStoreNewer ? 'db.import.staleNewer.desc' : 'db.import.stale.desc';
      return { id: 'db-import-stale', title: t('db.import.stale.title'), desc: fill(t(desc), vars) };
    }
    case 'notMoved':
      return { id: 'db-import-not-moved', title: t('db.import.notMoved.title'), desc: fill(t('db.import.notMoved.desc'), vars) };
    case 'failed':
      return { id: 'db-import-failed', title: t('db.import.failed.title'), desc: fill(t('db.import.failed.desc'), vars) };
    default:
      return null;
  }
}
