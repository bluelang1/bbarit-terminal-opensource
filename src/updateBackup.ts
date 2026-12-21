/**
 * Data backup before an update is installed (src-tauri/src/db_export.rs).
 *
 * The next release moves to a new storage engine and can only import the backup this build
 * writes, so handleUpdate runs it before `downloadAndInstall` and stops the update when it
 * fails: the current build is then still installed and nothing is lost.
 */
export type InvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Runs the backup; resolves to null when it was written, otherwise to the error text. */
export async function backupBeforeUpdate(invoke: InvokeFn): Promise<string | null> {
  try {
    await invoke('db_export_before_update');
    return null;
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e ?? '');
    return text.trim() || 'unknown error';
  }
}

export function formatUpdateBackupError(error: string, lang: 'ko' | 'en'): { title: string; message: string } {
  if (lang === 'ko') {
    return {
      title: '업데이트를 멈췄습니다',
      message:
        `업데이트 전에 데이터 백업을 만들지 못해 업데이트를 설치하지 않았습니다. ` +
        `지금 버전과 데이터는 그대로입니다. 잠시 뒤 다시 시도해 주세요.\n\n원인: ${error}`,
    };
  }
  return {
    title: 'Update stopped',
    message:
      `The data backup could not be made before the update, so the update was not installed. ` +
      `This version and your data are unchanged. Please try again in a moment.\n\nReason: ${error}`,
  };
}
