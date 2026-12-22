// One-time notice about moving the SurrealDB 2.x data into the 4.x store
// (src-tauri/src/db.rs DbImportStatus, command `db_import_status`).
// A final export (written on quit / before the update restart) imports silently; a
// possibly stale import, data not moved yet, a failed import, a store reset, or settings /
// skills the backup replaced (old values kept in replacedFile) are shown.
import type { TranslationKey } from './i18n/en';

export interface DbImportStatus {
  kind: 'none' | 'imported' | 'notMoved' | 'failed';
  oldStore: string;
  source: string | null;
  rows: number;
  inserted: number;
  /** kv_store / skills_my rows the backup's rows replaced (same key), saved first. */
  replaced: number;
  /** `<new store>.replaced-<UTC time>.json` holding those rows, or null. */
  replacedFile: string | null;
  /** Final only when the 1.1.73 sidecar bbarit-dump.final names the dump's exportedAt. */
  finalExport: boolean;
  /** The dump's JSON `final` key, information only. */
  finalFlag: boolean | null;
  exportedAt: string | null;
  oldStoreModifiedAt: string | null;
  oldStoreNewer: boolean | null;
  /** exportedAt of a newer refused zero-row dump (reported, never imported). */
  refusedNewer: string | null;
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
    refusedAt: fmt(status.refusedNewer),
    count: String(status.replaced),
    replacedFile: status.replacedFile ?? '?',
  };
  // A newer dump the previous version refused (its store read as empty) is never imported.
  const refusedNote = status.kind === 'imported' && status.refusedNewer
    ? ` ${fill(t('db.import.refused.note'), vars)}`
    : '';
  // Settings / skills changed in the new store before the import were put back to the
  // backup's values; the values they had are kept in replacedFile.
  const replacedNote = status.kind === 'imported' && status.replaced > 0
    ? ` ${fill(t('db.import.replaced.note'), vars)}`
    : '';
  const notes = refusedNote + replacedNote;
  if (status.corruptBackup) {
    const desc = status.kind === 'imported' ? 'db.import.reset.desc' : 'db.import.resetEmpty.desc';
    return { id: 'db-import-reset', title: t('db.import.reset.title'), desc: fill(t(desc), vars) + notes };
  }
  switch (status.kind) {
    case 'imported': {
      if (status.finalExport) {
        // Current backup; only a refused dump or replaced rows are worth a word.
        if (refusedNote) {
          return { id: 'db-import-refused', title: t('db.import.refused.title'), desc: notes.trim() };
        }
        return replacedNote
          ? { id: 'db-import-replaced', title: t('db.import.replaced.title'), desc: replacedNote.trim() }
          : null;
      }
      const desc = status.oldStoreNewer ? 'db.import.staleNewer.desc' : 'db.import.stale.desc';
      return { id: 'db-import-stale', title: t('db.import.stale.title'), desc: fill(t(desc), vars) + notes };
    }
    case 'notMoved':
      return { id: 'db-import-not-moved', title: t('db.import.notMoved.title'), desc: fill(t('db.import.notMoved.desc'), vars) };
    case 'failed':
      return { id: 'db-import-failed', title: t('db.import.failed.title'), desc: fill(t('db.import.failed.desc'), vars) };
    default:
      return null;
  }
}
