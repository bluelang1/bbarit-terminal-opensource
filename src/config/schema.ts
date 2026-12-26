/**
 * Phase 1.1: OctoConfig Schema
 *
 * Typed JSON config file schema. Replaces localStorage.
 * Persisted to ~/.config/octo/config.json.
 */

import { DEFAULT_WINDOW_PIN, readWindowPin, type WindowPinState } from '../window/windowPin';
import { keepProtectedConfig } from '../terminal/agentBoardStorage';
import { DEFAULT_AGENT_LIMITS, normalizeAgentLimits, type AgentLimits } from '../terminal/agentLimits';
import { DEFAULT_AGENT_BOARD_CONFIG, normalizeAgentBoardConfig, type AgentBoardConfig } from '../terminal/agentTasks';
import { DEFAULT_LEAD_PHRASE, agentTeamEnabled, readLeadPhrase } from '../terminal/agentTeamSwitch';
import { DEFAULT_AGENT_BUDGETS, normalizeAgentBudgets, type AgentBudgets } from '../terminal/agentBudget';
import { DEFAULT_TELEGRAM_ACCESS, normalizeTelegramAllowedChats, type TelegramAccessConfig } from '../terminal/telegramAccess';
import { DEFAULT_CHAT_ACCESS, DEFAULT_CHAT_MIRROR, normalizeAllowedChannels, normalizeMirrorChannels, type ChatAccessConfig, type ChatMirrorConfig } from '../terminal/chatAccess';

/** config.agents: relay limits plus `board` (team board lease timing, src/terminal/agentTasks.ts)
 *  and `enabled` (Settings → "Agent team in tabs", src/terminal/agentTeamSwitch.ts; default on).
 *  `budget`: the soft wrap-up budget of a child (src/terminal/agentBudget.ts; 0 = off). */
export type AgentsConfig = AgentLimits & { enabled: boolean; leadPhrase: string; budget: AgentBudgets; board: AgentBoardConfig & Record<string, unknown> };

// ───────────────────────── Sub-types ─────────────────────────

export const LATEST_OPENAI_STT_MODEL = 'gpt-4o-transcribe';

export function normalizeOpenAiSttModel(model: string | null | undefined): string {
  const trimmed = (model || '').trim();
  if (!trimmed || /^whisper-\d+$/i.test(trimmed)) return LATEST_OPENAI_STT_MODEL;
  return trimmed;
}

export type ShellType = 'powershell' | 'cmd' | 'gitbash' | 'wsl';

export interface TerminalConfig {
  fontSize: number;
  cursorBlink: boolean;
  cursorShape: 'block' | 'underline' | 'bar';
  scrollback: number;
  maxTerminalsPerRow: number;
  inputMode: 'direct' | 'ime';
  autoSaveSession: boolean;
  autoSaveFiles: boolean;
  showProjectName: boolean;
  /** Bottom terminal strip (per-terminal branch / change count). Off by default: it runs git status. */
  showTerminalStrip: boolean;
  showTelegramControls: boolean;
  shellType: ShellType;
  tmuxAutoStart: boolean;
  confirmOnClose: boolean;
  /** Extended keyboard: send kitty-style CSI-u sequences for Ctrl/Alt+Enter combos. */
  csiUKeys: boolean;
  /** JIS keyboards: physical Yen (¥) key sends a backslash. */
  jisYenToBackslash: boolean;
  /** Floating terminal: starting working directory for new tabs ('' = home). */
  floatingTermStartDir: string;
  /**
   * PTY holder on: quitting the app keeps terminals running (GOODBYE quit) instead of
   * ending them (kill_all). Unset = default true in release builds, false in dev builds
   * (docs/PTY_HOLDER_DAEMON.md 3.6, decision 9). Read by the Rust host at exit.
   */
  keepRunningOnQuit?: boolean;
  /**
   * Terminals live in the PTY holder process so they survive quitting and updates
   * (docs/PTY_HOLDER_DAEMON.md). Unset = "on" in release builds, "off" in dev builds
   * (same rule as keepRunningOnQuit). Read by the Rust host at startup.
   */
  ptyHolder?: 'on' | 'off';
}

/** Effective `terminal.keepRunningOnQuit` (dev builds need an explicit true). */
export function effectiveKeepRunningOnQuit(value: boolean | undefined, devBuild: boolean): boolean {
  return devBuild ? value === true : value !== false;
}

/**
 * Effective `terminal.ptyHolder`; mirrors `pty_holder_wanted`. `defaultOn` is the host's
 * answer for an unset (or unknown) value (`pty_backend_info.defaultOn`: release builds on,
 * debug builds off). Always off on Windows: there is no holder there.
 */
export function effectivePtyHolder(value: string | undefined, defaultOn: boolean, windows = false): boolean {
  if (windows) return false;
  if (value === 'on') return true;
  if (value === 'off') return false;
  return defaultOn;
}

/**
 * `telegramAllowedChats` and the other access fields: src/terminal/telegramAccess.ts.
 * `discordAllowedChannels` / `slackAllowedChannels` and `discordMirrorChannels` /
 * `slackMirrorChannels`: src/terminal/chatAccess.ts.
 */
export interface AgentConfig extends TelegramAccessConfig, ChatAccessConfig, ChatMirrorConfig {
  claudeMode: 'normal' | 'auto-accept' | 'bypass-permissions';
  claudeFlags: string[];
  claudeModel: string;
  codexMode: 'normal' | 'auto-edit' | 'full-auto' | 'yolo';
  codexWebSearch: boolean;
  codexFlags: string[];
  codexModel: string;
  cursorMode: 'normal' | 'force';
  cursorFlags: string[];
  cursorModel: string;
  kimiMode: 'normal' | 'yolo';
  kimiFlags: string[];
  geminiModel: string;
  geminiFlags: string[];
  qwenMode: 'normal' | 'yolo';
  qwenModel: string;
  qwenFlags: string[];
  reasonixFlags: string[];
  bbaritLanguage: 'ko' | 'en' | 'ja' | 'zh' | 'auto';
  bbaritPersona: string;
  bbaritFlags: string[];
  resumeLastSession: boolean;
  /** Model limit fallback (docs/MODEL_LIMIT_FALLBACK.md). */
  claudeLimitFallback: boolean;
  claudeLimitPrimaryModel: string;
  claudeLimitFallbackModel: string;
  /** Usage file written by the user's status line; '' = not used. */
  claudeLimitUsageFile: string;
  playSoundWhenDone: boolean;
  playOsNotifySound: boolean;
  osNotifySoundName: string;
  useModifierToSend: boolean;
  alwaysAllowToolActions: boolean;
  notifyWhenWaiting: 'primary_screen' | 'all_screens' | 'never';
  notifyOnTaskComplete: boolean;
  telegramEnabled: boolean;
  telegramMirrorCommands: boolean;
  telegramMirrorOutput: boolean;
  telegramRemoteControl: boolean;
  discordEnabled: boolean;
  discordMirrorCommands: boolean;
  discordMirrorOutput: boolean;
  discordRemoteControl: boolean;
  slackEnabled: boolean;
  slackMirrorCommands: boolean;
  slackMirrorOutput: boolean;
  slackRemoteControl: boolean;
}

export interface EditorConfig {
  fontSize: number;
  wordWrap: boolean;
  minimap: boolean;
  renderWhitespace: 'none' | 'selection' | 'all';
  vimMode: boolean;
  emmet: boolean;
}

export interface SttConfig {
  language: string;
  model: string;
  micDeviceId: string;
  autoEnter: boolean;
  prompt: string;
  silenceGate: boolean;
  hallucinationFilter: boolean;
  minDurationMs: number;
  minRms: number;
  disableProcessing: boolean;
  boost: number;
  useLocalWhisper: boolean;
  localWhisperModel: string;
}

export interface OllamaConfig {
  url: string;
  model: string;
}

/** Desktop pet (top-level `pet` in config.json). Rust reads `enabled` too (pet.rs pet_enabled). */
export interface PetConfig {
  /** Only an explicit `false` turns the pet off. */
  enabled: boolean;
  /** Bundled pack id (`octo`) or a user pack folder under ~/.config/octo/characters. */
  character: string;
  mode: 'walk' | 'stay';
  weather: PetWeatherConfig;
}

/** A city from the Open-Meteo geocoding search (Settings), used when location is unavailable. */
export interface PetWeatherCity {
  name: string;
  admin1?: string;
  country?: string;
  lat: number;
  lon: number;
}

/** `pet.weather`. Off by default; pet/weather.rs `weather_enabled` also needs an explicit true. */
export interface PetWeatherConfig {
  enabled: boolean;
  city: PetWeatherCity | null;
}

export const DEFAULT_PET_CONFIG: PetConfig = {
  enabled: true,
  character: 'octo',
  mode: 'walk',
  weather: { enabled: false, city: null },
};

function plainObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function cleanLabel(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : undefined;
}

function normalizeCity(raw: unknown): PetWeatherCity | null {
  const c = plainObject(raw);
  const name = cleanLabel(c.name, 200);
  const lat = c.lat;
  const lon = c.lon;
  if (!name || typeof lat !== 'number' || typeof lon !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const city: PetWeatherCity = { name, lat, lon };
  const admin1 = cleanLabel(c.admin1, 200);
  const country = cleanLabel(c.country, 200);
  if (admin1) city.admin1 = admin1;
  if (country) city.country = country;
  return city;
}

/** Fill and sanitize `pet` from untrusted config JSON. Mirrors pet.rs `pet_enabled`. */
export function normalizePetConfig(raw: unknown): PetConfig {
  const r = plainObject(raw);
  const w = plainObject(r.weather);
  return {
    enabled: r.enabled !== false,
    character: typeof r.character === 'string' && r.character.trim() ? r.character.trim() : DEFAULT_PET_CONFIG.character,
    mode: r.mode === 'stay' ? 'stay' : 'walk',
    weather: { enabled: w.enabled === true, city: normalizeCity(w.city) },
  };
}

/** Keyboard hint mode look (src/hints). Placement is fixed; these only change style and size. */
export const HINT_STYLES = ['raised', 'flat', 'dark', 'byKind'] as const;
export const HINT_SIZES = ['small', 'normal'] as const;
export type HintStyle = typeof HINT_STYLES[number];
export type HintSize = typeof HINT_SIZES[number];
export interface HintsConfig {
  style: HintStyle;
  size: HintSize;
}
export const DEFAULT_HINTS_CONFIG: HintsConfig = { style: 'raised', size: 'small' };

export function normalizeHintsConfig(raw: unknown): HintsConfig {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    style: (HINT_STYLES as readonly unknown[]).includes(v.style) ? v.style as HintStyle : DEFAULT_HINTS_CONFIG.style,
    size: (HINT_SIZES as readonly unknown[]).includes(v.size) ? v.size as HintSize : DEFAULT_HINTS_CONFIG.size,
  };
}

export interface NoteTemplate {
  id: string;
  name: string;
  content: string;
}

export interface OperationRulesConfig {
  activeRules: string[];
  customRules: string;
}

export interface LayoutConfig {
  viewMode: 'default' | 'terminal';
  terminalHeight: number;
  sidebarWidth: number;
}

export interface QuickCommand {
  id: string;
  name: string;
  command: string;
  icon: string;
  /** 'global' (default) shows everywhere; 'project' only in its projectRoot. */
  scope?: 'global' | 'project';
  projectRoot?: string;
}

/** Imported/custom terminal color theme (Ghostty/Warp import or user-defined). */
export interface CustomTheme {
  id: string;
  name: string;
  source: 'ghostty' | 'warp' | 'custom';
  bg: string;
  text: string;
  accent: string;
  /** ANSI 16-color palette (#RRGGBB × 16). */
  ansi?: string[];
  cursor?: string;
  selectionBg?: string;
}

export interface SSHConnection {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  identityFile?: string;
}

export interface ShannonConfig {
  installPath: string;       // Shannon install path
  defaultOutputPath: string; // Report output path
  pollIntervalMs: number;    // Status polling interval (default 5000)
}

export interface EasterEggMedia {
  type: 'default' | 'image' | 'video';
  path: string;
}

export interface GatewayConfig {
  port: number;              // Gateway server port (default 3848)
  host: string;              // Gateway server host (default 127.0.0.1)
  autoStart: boolean;        // Auto-start Gateway on app launch
  password?: string;         // Secretary gateway access password — when set, external chat requires it in addition to the token URL
}

export interface RecentProject {
  path: string;
  name: string;
  lastOpened: string;
}

// ───────────────────────── MCP Server Types ─────────────────────────

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  autoStart?: boolean;
  useWithCli?: 'claude' | 'codex' | 'both' | 'none';
}

// ───────────────────────── Skill Types ─────────────────────────

export type SkillCliType = 'shell' | 'claude' | 'codex' | 'cursor' | 'opencode' | 'kimi' | 'gemini' | 'ollama' | 'qwen' | 'pi' | 'reasonix' | 'bbarit';
export type SkillCategory = 'dev' | 'git' | 'ai' | 'ops' | 'custom';

export interface SkillConfig {
  id: string;
  name: string;
  description: string;
  emoji: string;
  command: string;
  cliType: SkillCliType;
  category: SkillCategory;
  tags?: string[];
  builtIn?: boolean;
  model?: string;
}

// ───────────────────────── Database Types ─────────────────────────

export interface DatabaseConnection {
  id: string;
  name: string;
  dbType: 'mysql' | 'postgres';
  host: string;
  port: number;
  username: string;
  database: string;
  // password is stored in KV store with key 'octo-db-pw-{id}'
}

// ───────────────────────── Project-specific Config ─────────────────────────

export interface ProjectConfig {
  shellType?: ShellType;
  envVars?: Record<string, string>;
  fontSize?: number;
}

// ───────────────────────── Main Config ─────────────────────────

export interface OctoConfig {
  version: number;
  terminal: TerminalConfig;
  agent: AgentConfig;
  editor: EditorConfig;
  stt: SttConfig;
  ollama: OllamaConfig;
  language: 'en' | 'ko' | 'ja' | 'zh' | 'fr' | 'de' | 'it' | 'es';
  keybindingPreset: 'default' | 'vscode' | 'intellij';
  operationRules: OperationRulesConfig;
  noteTemplates: NoteTemplate[];
  layout: LayoutConfig;
  memos: {
    global: string;
    perProject: Record<string, string>;
  };
  quickCommands: QuickCommand[];
  customThemes: CustomTheme[];
  sshConnections: SSHConnection[];
  recentProjects: RecentProject[];
  browserDockUrls: Record<string, string>;
  telegramOffset: number;
  discordLastMessageIds: Record<string, string>;
  shannon: ShannonConfig;
  gateway: GatewayConfig;
  skills: SkillConfig[];
  mcpServers: McpServerConfig[];
  dbConnections: DatabaseConnection[];
  projectConfigs: Record<string, ProjectConfig>;
  easterEggMedia: EasterEggMedia;
  pet: PetConfig;
  hints: HintsConfig;
  /** F6 / Shift+F6 move between screen regions (src/a11y/regions.ts); off = F6 goes to the terminal. */
  regionKeys: boolean;
  /** Window pin: always on top (main + the app's other windows, not the pet) / main follows the active desktop (src/window/windowPin.ts). */
  window: WindowPinState;
  /** Sharing a tab: the name guests see for this user; '' = "Host" (src/share/host). */
  collab: { displayName: string };
  /** Agent relay limits for `agent run` (src/terminal/agentLimits.ts) and team-board timing
   *  `agents.board` (src/terminal/agentTasks.ts); no Settings UI yet. */
  agents: AgentsConfig;
}

// ───────────────────────── Defaults ─────────────────────────

export const DEFAULT_TERMINAL_CONFIG: TerminalConfig = {
  fontSize: 14,
  cursorBlink: false,
  cursorShape: 'bar',
  scrollback: 5000,
  maxTerminalsPerRow: 3,
  inputMode: 'direct',
  autoSaveSession: true,
  autoSaveFiles: true,
  showProjectName: true,
  showTerminalStrip: false,
  showTelegramControls: false,
  shellType: 'powershell',
  tmuxAutoStart: false,
  confirmOnClose: true,
  csiUKeys: true,
  jisYenToBackslash: false,
  floatingTermStartDir: '',
};

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  claudeMode: 'bypass-permissions',
  claudeFlags: [],
  claudeModel: '',
  codexMode: 'yolo',
  codexWebSearch: false,
  codexFlags: [],
  codexModel: '',
  cursorMode: 'normal',
  cursorFlags: [],
  cursorModel: '',
  kimiMode: 'yolo',
  kimiFlags: [],
  geminiModel: '',
  geminiFlags: [],
  qwenMode: 'normal',
  qwenModel: '',
  qwenFlags: [],
  reasonixFlags: [],
  bbaritLanguage: 'ko',
  bbaritPersona: '',
  bbaritFlags: [],
  resumeLastSession: false,
  claudeLimitFallback: false,
  claudeLimitPrimaryModel: 'claude-fable-5-2',
  claudeLimitFallbackModel: 'opus',
  claudeLimitUsageFile: '~/.claude/logs/model-usage.json',
  playSoundWhenDone: false,
  playOsNotifySound: true,
  osNotifySoundName: 'Glass',
  useModifierToSend: false,
  alwaysAllowToolActions: false,
  notifyWhenWaiting: 'primary_screen',
  notifyOnTaskComplete: true,
  telegramEnabled: false,
  telegramMirrorCommands: true,
  telegramMirrorOutput: true,
  telegramRemoteControl: false,
  ...DEFAULT_TELEGRAM_ACCESS,
  discordEnabled: false,
  discordMirrorCommands: true,
  discordMirrorOutput: true,
  discordRemoteControl: false,
  slackEnabled: false,
  slackMirrorCommands: true,
  slackMirrorOutput: true,
  slackRemoteControl: false,
  ...DEFAULT_CHAT_ACCESS,
  ...DEFAULT_CHAT_MIRROR,
};

export const DEFAULT_EDITOR_CONFIG: EditorConfig = {
  fontSize: 13,
  wordWrap: true,
  minimap: true,
  renderWhitespace: 'selection',
  vimMode: false,
  emmet: true,
};

export const DEFAULT_STT_CONFIG: SttConfig = {
  language: 'ko',
  model: LATEST_OPENAI_STT_MODEL,
  micDeviceId: '',
  autoEnter: false,
  prompt: '',
  silenceGate: true,
  hallucinationFilter: true,
  minDurationMs: 300,
  minRms: 0.004,
  disableProcessing: true,
  boost: 2,
  useLocalWhisper: true,
  localWhisperModel: 'ggml-large-v3-turbo.bin',
};

export const DEFAULT_OLLAMA_CONFIG: OllamaConfig = {
  url: 'http://localhost:11434',
  model: '',
};

export const DEFAULT_LAYOUT_CONFIG: LayoutConfig = {
  viewMode: 'default',
  terminalHeight: 450,
  sidebarWidth: 220,
};

export const DEFAULT_QUICK_COMMANDS: QuickCommand[] = [
  { id: '1', name: '다시실행해', command: '!!', icon: 'RotateCcw' },
  { id: '2', name: '컴파일해', command: 'npm run build', icon: 'Hammer' },
  { id: '3', name: '해줘', command: '', icon: 'Sparkles' },
];

export const DEFAULT_CONFIG: OctoConfig = {
  version: 2,
  terminal: { ...DEFAULT_TERMINAL_CONFIG },
  agent: { ...DEFAULT_AGENT_CONFIG },
  editor: { ...DEFAULT_EDITOR_CONFIG },
  stt: { ...DEFAULT_STT_CONFIG },
  ollama: { ...DEFAULT_OLLAMA_CONFIG },
  language: 'en',
  keybindingPreset: 'default',
  operationRules: { activeRules: [], customRules: '' },
  noteTemplates: [],
  layout: { ...DEFAULT_LAYOUT_CONFIG },
  memos: { global: '', perProject: {} },
  quickCommands: [...DEFAULT_QUICK_COMMANDS],
  customThemes: [],
  sshConnections: [],
  recentProjects: [],
  browserDockUrls: {},
  telegramOffset: 0,
  discordLastMessageIds: {},
  shannon: {
    installPath: '',
    defaultOutputPath: '',
    pollIntervalMs: 5000,
  },
  gateway: {
    port: 3848,
    host: '127.0.0.1',
    autoStart: false,
  },
  skills: [],
  mcpServers: [],
  dbConnections: [],
  projectConfigs: {},
  easterEggMedia: { type: 'default', path: '' },
  pet: { ...DEFAULT_PET_CONFIG },
  hints: { ...DEFAULT_HINTS_CONFIG },
  regionKeys: true,
  window: { ...DEFAULT_WINDOW_PIN },
  collab: { displayName: '' },
  agents: { enabled: true, leadPhrase: DEFAULT_LEAD_PHRASE, ...DEFAULT_AGENT_LIMITS, budget: { ...DEFAULT_AGENT_BUDGETS }, board:{ ...DEFAULT_AGENT_BOARD_CONFIG } },
};

// ───────────────────────── Validation & Migration ─────────────────────────

/** Deep merge: fills missing fields from defaults */
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function deepMergeRecords(
  target: Record<string, unknown>,
  defaults: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...defaults };
  for (const key of Object.keys(target)) {
    if (key === '__proto__') continue; // assigning it would add inherited settings
    const val = target[key];
    if (val === undefined || val === null) continue;
    const defVal = defaults[key];
    if (isRecord(val) && isRecord(defVal)) {
      result[key] = deepMergeRecords(val, defVal);
    } else {
      result[key] = val;
    }
  }
  return result;
}

function deepMerge<T extends object>(target: Partial<T>, defaults: T): T {
  const result = { ...defaults } as T;
  for (const key of Object.keys(target) as (keyof T)[]) {
    if (key === '__proto__') continue; // assigning it would add inherited settings
    const val = target[key];
    if (val === undefined || val === null) continue;
    const defVal = defaults[key];
    if (isRecord(val) && isRecord(defVal)) {
      result[key] = deepMergeRecords(val, defVal) as unknown as T[keyof T];
    } else {
      result[key] = val as T[keyof T];
    }
  }
  return result;
}

/** Validate and fill missing fields with defaults */
export function validateConfig(raw: unknown): OctoConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_CONFIG };
  const input = raw as Partial<OctoConfig>;
  const terminal = deepMerge(input.terminal ?? {}, DEFAULT_TERMINAL_CONFIG);

  // v2: Telegram controls are opt-in. Older configs may have inherited the old
  // visible default, so hide them once during migration.
  if ((input.version ?? 0) < 2) {
    terminal.showTelegramControls = false;
  }

  const agent = deepMerge(input.agent ?? {}, DEFAULT_AGENT_CONFIG);

  return {
    version: DEFAULT_CONFIG.version,
    terminal,
    // The chats linked before the allowlist existed live in the projects, not here: App.tsx moves
    // them once (migrateTelegramAccess), marked by telegramAccessMigrated instead of `version`.
    agent: {
      ...agent,
      telegramAllowedChats: normalizeTelegramAllowedChats(agent.telegramAllowedChats),
      telegramAllowGroups: agent.telegramAllowGroups === true,
      telegramAccessMigrated: agent.telegramAccessMigrated === true,
      telegramReviewMigratedChats: agent.telegramReviewMigratedChats === true,
      telegramRemoteTurnedOff: agent.telegramRemoteTurnedOff === true,
      discordAllowedChannels: normalizeAllowedChannels('discord', agent.discordAllowedChannels),
      slackAllowedChannels: normalizeAllowedChannels('slack', agent.slackAllowedChannels),
      discordMirrorChannels: normalizeMirrorChannels('discord', agent.discordMirrorChannels),
      slackMirrorChannels: normalizeMirrorChannels('slack', agent.slackMirrorChannels),
    },
    editor: deepMerge(input.editor ?? {}, DEFAULT_EDITOR_CONFIG),
    stt: deepMerge(input.stt ?? {}, DEFAULT_STT_CONFIG),
    ollama: deepMerge(input.ollama ?? {}, DEFAULT_OLLAMA_CONFIG),
    language: input.language ?? DEFAULT_CONFIG.language,
    keybindingPreset: input.keybindingPreset ?? DEFAULT_CONFIG.keybindingPreset,
    operationRules: deepMerge(input.operationRules ?? {}, DEFAULT_CONFIG.operationRules),
    noteTemplates: Array.isArray(input.noteTemplates) ? input.noteTemplates : [],
    layout: deepMerge(input.layout ?? {}, DEFAULT_LAYOUT_CONFIG),
    memos: {
      global: input.memos?.global ?? '',
      perProject: input.memos?.perProject ?? {},
    },
    quickCommands: (Array.isArray(input.quickCommands) && input.quickCommands.length > 0) ? input.quickCommands : [...DEFAULT_QUICK_COMMANDS],
    customThemes: Array.isArray(input.customThemes) ? input.customThemes : [],
    sshConnections: Array.isArray(input.sshConnections) ? input.sshConnections : [],
    recentProjects: Array.isArray(input.recentProjects) ? input.recentProjects : [],
    browserDockUrls: input.browserDockUrls ?? {},
    telegramOffset: input.telegramOffset ?? 0,
    discordLastMessageIds: input.discordLastMessageIds ?? {},
    shannon: deepMerge(input.shannon ?? {}, DEFAULT_CONFIG.shannon),
    gateway: deepMerge(input.gateway ?? {}, DEFAULT_CONFIG.gateway),
    skills: Array.isArray(input.skills) ? input.skills : [],
    mcpServers: Array.isArray(input.mcpServers) ? input.mcpServers : [],
    dbConnections: Array.isArray(input.dbConnections) ? input.dbConnections : [],
    projectConfigs: (input.projectConfigs && typeof input.projectConfigs === 'object') ? input.projectConfigs : {},
    easterEggMedia: input.easterEggMedia && typeof input.easterEggMedia === 'object'
      ? { type: input.easterEggMedia.type || 'default', path: input.easterEggMedia.path || '' }
      : { type: 'default', path: '' },
    pet: normalizePetConfig(input.pet),
    hints: normalizeHintsConfig(input.hints),
    regionKeys: input.regionKeys !== false,
    window: readWindowPin(input.window),
    collab: { displayName: typeof input.collab?.displayName === 'string' ? input.collab.displayName : '' },
    agents: {
      enabled: agentTeamEnabled(input.agents),
      leadPhrase: readLeadPhrase(input.agents),
      ...normalizeAgentLimits(input.agents),
      budget: normalizeAgentBudgets((input.agents as { budget?: unknown } | undefined)?.budget),
      board: normalizeAgentBoardConfig((input.agents as { board?: unknown } | undefined)?.board),
    },
  };
}

/** Migrate from localStorage to OctoConfig (KV store backed) */
export async function migrateFromLocalStorage(): Promise<OctoConfig> {
  const { kvGet, kvGetMany } = await import('../hooks/useKV');
  const config: Record<string, unknown> = { ...DEFAULT_CONFIG };

  try {
    // Batch-fetch all known keys via kvGetMany
    const knownKeys = [
      'octo-terminal-settings',
      'octo-agent-settings',
      'octo-editor-settings',
      'octo-view-mode',
      'octo-terminal-height',
      'octo-sidebar-width',
      'octo-memo',
      'octo-project-memos',
      'octo-quick-commands',
      'octo-ssh-connections',
      'octo-recent-projects',
      'octo-telegram-offset',
      'octo-stt-language',
      'octo-stt-model',
      'octo-stt-mic-device-id',
      'octo-stt-auto-enter',
      'octo-stt-prompt',
      'octo-stt-silence-gate',
      'octo-stt-hallucination-filter',
      'octo-stt-min-duration-ms',
      'octo-stt-min-rms',
      'octo-stt-disable-processing',
      'octo-stt-boost',
      'octo-stt-use-local-whisper',
      'octo-stt-local-whisper-model',
      'octo-ollama-url',
      'octo-ollama-model',
      'octo-keybinding-preset',
      'octo-operation-rules',
      'octo-note-templates',
    ];
    const kv = await kvGetMany(knownKeys);

    // Terminal settings
    const ts = kv['octo-terminal-settings'];
    if (ts) (config as any).terminal = { ...DEFAULT_TERMINAL_CONFIG, ...JSON.parse(ts) };

    // Agent settings
    const as_ = kv['octo-agent-settings'];
    if (as_) (config as any).agent = { ...DEFAULT_AGENT_CONFIG, ...JSON.parse(as_) };

    // Editor settings
    const es = kv['octo-editor-settings'];
    if (es) (config as any).editor = { ...DEFAULT_EDITOR_CONFIG, ...JSON.parse(es) };

    // Layout
    const vh = kv['octo-view-mode'];
    if (vh === 'terminal') (config as any).layout = { ...(config as any).layout, viewMode: 'terminal' };

    const th = kv['octo-terminal-height'];
    if (th) (config as any).layout = { ...(config as any).layout, terminalHeight: parseInt(th, 10) || 450 };

    const sw = kv['octo-sidebar-width'];
    if (sw) (config as any).layout = { ...(config as any).layout, sidebarWidth: parseInt(sw, 10) || 220 };

    // Memos
    const memoGlobal = kv['octo-memo'] || '';
    let memoPerProject: Record<string, string> = {};
    try { const pm = kv['octo-project-memos']; if (pm) memoPerProject = JSON.parse(pm); } catch { /* skip */ }
    (config as any).memos = { global: memoGlobal, perProject: memoPerProject };

    // Quick commands
    const qc = kv['octo-quick-commands'];
    if (qc) {
      const parsed = JSON.parse(qc);
      if (Array.isArray(parsed) && parsed.length > 0) (config as any).quickCommands = parsed;
    }

    // SSH connections
    const ssh = kv['octo-ssh-connections'];
    if (ssh) (config as any).sshConnections = JSON.parse(ssh);

    // Recent projects
    const rp = kv['octo-recent-projects'];
    if (rp) (config as any).recentProjects = JSON.parse(rp);

    // Telegram offset
    const to = kv['octo-telegram-offset'];
    if (to) (config as any).telegramOffset = parseInt(to, 10) || 0;

    // STT settings
    const sttConfig: Partial<SttConfig> = {};
    const sttLang = kv['octo-stt-language'];
    if (sttLang) sttConfig.language = sttLang.trim();
    const sttModel = kv['octo-stt-model'];
    if (sttModel) sttConfig.model = normalizeOpenAiSttModel(sttModel);
    const sttMic = kv['octo-stt-mic-device-id'];
    if (sttMic) sttConfig.micDeviceId = sttMic.trim();
    const sttAE = kv['octo-stt-auto-enter'];
    if (sttAE) sttConfig.autoEnter = sttAE.trim() === '1' || sttAE.trim().toLowerCase() === 'true';
    const sttPr = kv['octo-stt-prompt'];
    if (sttPr) sttConfig.prompt = sttPr.trim();
    const sttSG = kv['octo-stt-silence-gate'];
    if (sttSG) sttConfig.silenceGate = sttSG.trim() === '1' || sttSG.trim().toLowerCase() === 'true';
    const sttHF = kv['octo-stt-hallucination-filter'];
    if (sttHF) sttConfig.hallucinationFilter = sttHF.trim() === '1' || sttHF.trim().toLowerCase() === 'true';
    const sttMD = kv['octo-stt-min-duration-ms'];
    if (sttMD) { const v = parseInt(sttMD.trim(), 10); if (Number.isFinite(v)) sttConfig.minDurationMs = Math.min(5000, Math.max(0, v)); }
    const sttMR = kv['octo-stt-min-rms'];
    if (sttMR) { const v = parseFloat(sttMR.trim()); if (Number.isFinite(v)) sttConfig.minRms = Math.min(0.2, Math.max(0, v)); }
    const sttDP = kv['octo-stt-disable-processing'];
    if (sttDP) sttConfig.disableProcessing = sttDP.trim() === '1' || sttDP.trim().toLowerCase() === 'true';
    const sttB = kv['octo-stt-boost'];
    if (sttB) { const v = parseFloat(sttB.trim()); if (Number.isFinite(v)) sttConfig.boost = Math.min(8, Math.max(1, v)); }
    sttConfig.useLocalWhisper = true;
    const sttLWM = kv['octo-stt-local-whisper-model'];
    if (sttLWM) sttConfig.localWhisperModel = sttLWM.trim();
    if (Object.keys(sttConfig).length > 0) {
      (config as any).stt = { ...DEFAULT_STT_CONFIG, ...sttConfig };
    }

    // Ollama settings
    const ollamaUrl = kv['octo-ollama-url'];
    const ollamaModel = kv['octo-ollama-model'];
    if (ollamaUrl || ollamaModel) {
      (config as any).ollama = {
        url: ollamaUrl?.trim() || DEFAULT_OLLAMA_CONFIG.url,
        model: ollamaModel?.trim() || DEFAULT_OLLAMA_CONFIG.model,
      };
    }

    // Keybinding preset
    const kbPreset = kv['octo-keybinding-preset'];
    if (kbPreset === 'vscode' || kbPreset === 'intellij') {
      (config as any).keybindingPreset = kbPreset;
    }

    // Operation rules
    const opRules = kv['octo-operation-rules'];
    if (opRules) {
      try {
        const parsed = JSON.parse(opRules);
        (config as any).operationRules = {
          activeRules: parsed.activeRules || [],
          customRules: parsed.customRules || '',
        };
      } catch { /* skip */ }
    }

    // Note templates
    const noteT = kv['octo-note-templates'];
    if (noteT) {
      try { (config as any).noteTemplates = JSON.parse(noteT); } catch { /* skip */ }
    }

    // Browser dock URLs (dynamic keys — discover from localStorage, fetch via kvGet)
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith('octo-pi-browser-config:')) {
        const clientName = key.replace('octo-pi-browser-config:', '');
        try {
          const raw = await kvGet(key);
          const val = JSON.parse(raw || '{}');
          if (val.url) (config as any).browserDockUrls[clientName] = val.url;
        } catch { /* skip */ }
      }
    }
  } catch {
    // Migration failure → use defaults
  }

  // Programs other than the app can write this store, so the settings only the user may change
  // (who may control this computer, …) are never taken from it: they start from the defaults.
  return validateConfig(keepProtectedConfig<unknown>(DEFAULT_CONFIG, config));
}
