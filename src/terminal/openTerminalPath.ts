// Cmd/Ctrl+클릭된 터미널 경로의 공통 라우팅. 메인 창(App)과 에이전트 세션 창이
// 같은 규칙을 쓴다: 바이너리/미디어는 OS 기본 앱으로, 그 외는 앱 내 에디터로.

/**
 * Types the system's default application may open. Mirrors `DEFAULT_APP_EXTENSIONS` in
 * src-tauri/src/terminal_path.rs, which enforces it and says why other types are left out.
 */
export const DEFAULT_APP_EXTS: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tif', 'tiff', 'heic', 'heif', 'avif',
  'pdf',
  'mp4', 'm4v', 'mov', 'avi', 'mkv', 'webm',
  'mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'aif', 'aiff',
  'docx', 'xlsx', 'pptx',
]);

/** Cmd/Ctrl+click shows these in the main window's own viewer; the menu also offers the default app. */
const IN_APP_VIEWER_EXTS: ReadonlySet<string> = new Set(['tif', 'tiff', 'avif', 'aac', 'ogg']);

/** Cmd/Ctrl+click does not open these in the app. Those outside DEFAULT_APP_EXTS are refused with a message. */
export const OS_OPEN_EXTS: ReadonlySet<string> = new Set([
  ...[...DEFAULT_APP_EXTS].filter((ext) => !IN_APP_VIEWER_EXTS.has(ext)),
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'rar', '7z', 'dmg',
  'exe', 'dll', 'so', 'dylib', 'woff', 'woff2', 'ttf', 'otf',
  'xls', 'doc', 'ppt', 'psd', 'sketch', 'fig',
]);

function extensionOf(path: string): string {
  const base = path.split(/[\\/]/).pop() || path;
  return base.includes('.') ? (base.split('.').pop() || '').toLowerCase() : '';
}

export function opensWithDefaultApp(path: string): boolean {
  return DEFAULT_APP_EXTS.has(extensionOf(path));
}

export interface TerminalClickTarget {
  path: string;
  line: number;
  osOpen: boolean;
}

export function resolveTerminalClickPath(raw: string, workDir?: string, line?: number): TerminalClickTarget | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  const wd = (workDir || '').replace(/\/+$/, '');
  const isAbsolute = trimmed.startsWith('/') || trimmed.startsWith('~') || /^[A-Za-z]:[\\/]/.test(trimmed);
  const resolved = isAbsolute ? trimmed : (wd ? `${wd}/${trimmed}` : trimmed);
  return {
    path: resolved,
    line: Math.max(1, Number(line) || 1),
    osOpen: OS_OPEN_EXTS.has(extensionOf(resolved)),
  };
}
