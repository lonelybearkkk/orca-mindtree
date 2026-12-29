export type BranchNodeRole = 'explore' | 'decision' | 'implement'

export type NodeRole = 'root' | BranchNodeRole

export type LegacyNodeRole = 'option'

export const BRANCH_ROLE_ORDER: readonly BranchNodeRole[] = [
  'explore',
  'decision',
  'implement'
] as const

export type NodeStatus = 'todo' | 'chatting' | 'queued' | 'waiting' | 'decided' | 'rejected'

export type NodeQueueSource = 'automation' | 'item' | 'both'

export interface NodeQueueMeta {
  nextRunAt?: number
  reason?: string
  source?: NodeQueueSource
  timedOut?: boolean
}

export type ViewMode = 'mindmap' | 'outline'

export type DistillStatus = 'idle' | 'distilling' | 'error'

export interface NodeDistillMeta {
  sourceVersion?: string
  subtreeSourceVersion?: string
  lastAutoText?: string
  pendingAutoConclusion?: string
  pendingSourceVersion?: string
  pendingSubtreeSourceVersion?: string
  status?: DistillStatus
  updatedAt?: number
  errorMessage?: string
}

export interface ChatHistoryMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface ChatHistoryResult {
  messages: ChatHistoryMessage[]
  limited: boolean
  state?: string
}

export interface DispatchHistoryEntry {
  dispatchedAt: number
  instruction?: string
  refNodeIds?: string[]
}

export const MAX_DISPATCH_HISTORY_ENTRIES = 15

export interface MindNode {
  id: string
  parentId: string | null
  role: NodeRole
  status: NodeStatus
  title: string
  prompt?: string
  optionSplit?: boolean
  conclusion: string
  rejectReason: string
  botName?: string
  botId?: string
  chatId?: string
  chatTitle?: string
  chatClosed?: boolean
  lastSaid?: string
  lastAsked?: string
  lastActivityAt?: number
  dispatchedAt?: number
  dispatchBaselineVersion?: string
  dispatchCount?: number
  dispatchHistory?: DispatchHistoryEntry[]
  dispatchRefNodeIds?: string[]
  distillMeta?: NodeDistillMeta
  queueMeta?: NodeQueueMeta
  createdAt: number
  updatedAt: number
  childrenOrder: string[]
}

export interface MergeRecord {
  mergedAt: number
  summary: string
  nodeIds: string[]
  chatId?: string
  botName?: string
}

export interface MindTree {
  id: string
  title: string
  rootId: string
  rootBotName: string
  rootChatId?: string
  rootChatTitle?: string
  nodes: Record<string, MindNode>
  merges: MergeRecord[]
  createdAt: number
  updatedAt: number
}

export interface UserPrefs {
  viewMode: ViewMode
  closeChildChatOnDecide: boolean
  autoCloseDefaultMigrated?: boolean
  activeTreeId?: string
}

/**
 * Normalizes persisted `UserPrefs` and performs the one-time Scheme-1 default migration:
 * - Legacy stored states without `autoCloseDefaultMigrated: true` that had the old default `false`
 *   are migrated once to `defaultCloseOnDecide` (`true` unless the user explicitly set the plugin
 *   setting `closeChildChatOnDecide` to `false`).
 * - Once `autoCloseDefaultMigrated === true`, any user choice (`true` or `false`) is preserved forever.
 */
export function normalizeUserPrefs(
  rawPrefs: Partial<UserPrefs> | undefined,
  defaultCloseOnDecide: boolean
): UserPrefs {
  const viewMode: ViewMode = rawPrefs?.viewMode === 'outline' ? 'outline' : 'mindmap'
  const activeTreeId =
    typeof rawPrefs?.activeTreeId === 'string' ? rawPrefs.activeTreeId : undefined
  const alreadyMigrated = rawPrefs?.autoCloseDefaultMigrated === true

  let closeChildChatOnDecide: boolean
  if (alreadyMigrated) {
    closeChildChatOnDecide =
      typeof rawPrefs?.closeChildChatOnDecide === 'boolean'
        ? rawPrefs.closeChildChatOnDecide
        : defaultCloseOnDecide
  } else if (rawPrefs?.closeChildChatOnDecide === true) {
    closeChildChatOnDecide = true
  } else {
    closeChildChatOnDecide = defaultCloseOnDecide
  }

  return {
    viewMode,
    closeChildChatOnDecide,
    autoCloseDefaultMigrated: true,
    ...(activeTreeId !== undefined ? { activeTreeId } : {})
  }
}

export type ConcreteAiAssistBackend = 'agy' | 'codex' | 'claude' | 'gemini'

export type AiAssistBackend = 'auto' | ConcreteAiAssistBackend

export const AI_ASSIST_BACKEND_ORDER: readonly ConcreteAiAssistBackend[] = [
  'claude',
  'agy',
  'codex',
  'gemini'
] as const

export function normalizeAiAssistBackend(raw: unknown): AiAssistBackend {
  if (typeof raw !== 'string') return 'auto'
  const clean = raw.trim().toLowerCase()
  if (clean === 'agy' || clean === 'antigravity') return 'agy'
  if (clean === 'codex') return 'codex'
  if (clean === 'claude' || clean === 'claude-code') return 'claude'
  if (clean === 'gemini' || clean === 'gemini-cli') return 'gemini'
  return 'auto'
}

export interface MindTreeSettings {
  closeChildChatOnDecide: boolean
  enableLocalAiAssist: boolean
  aiAssistBackend?: AiAssistBackend
}

export interface StoredMindTreeState {
  version: 1
  trees: MindTree[]
  prefs: UserPrefs
}

export interface BotInfo {
  id: string
  name: string
  agent?: string
  paused?: boolean
  specialty?: string
  chatCount?: number
}

export interface BotChatTurnInfo {
  state: 'open' | 'settled' | string
  at?: number
  outcome?: 'success' | 'failure' | 'cancellation' | string
}

export interface BotChatInfo {
  id: string
  title: string
  lastActivityAt: number
  lastAsked?: string
  lastSaid?: string
  lastTurn?: BotChatTurnInfo
  home?: boolean
  self?: boolean
  closed?: boolean
  reason?: string
}

export interface WorktreeAgentInfo {
  orcaSessionId: string
  paneKey: string
  parentPaneKey?: string | null
  state: string
}

export interface ChatRuntimeState {
  agentActive: boolean
  hasActiveChildWorker: boolean
  rawState?: string
}

export interface ChatAutomationInfo {
  id: string
  name: string
  enabled: boolean
  onceBy?: number
  lastRunAt?: number
  chatId: string
}

export interface BotItemLinkInfo {
  kind: string
  ref?: string
  name?: string
  active?: boolean
  wakesAt?: number
  state?: string
  settledAt?: number | null
}

export interface WaitingBotItemInfo {
  uid?: string
  number?: number
  title?: string
  chatId: string
  waitText?: string
  waitAt?: number
  links?: BotItemLinkInfo[]
}

export interface SplitCandidate {
  title: string
  role: BranchNodeRole
  prompt: string
}

export interface ParentOptionCandidate {
  title: string
  summary: string
  suggestedRole?: BranchNodeRole
}

export type OptionExtractSourceType =
  | 'custom'
  | 'history'
  | 'live_last_said'
  | 'cached_last_said'
  | 'conclusion'
  | 'empty'

export interface ExtractParentOptionsResult {
  options: ParentOptionCandidate[]
  sourceType: OptionExtractSourceType
  sourcePreview: string
  usedEngine: 'ai' | 'heuristic'
  backendUsed?: ConcreteAiAssistBackend
  cached: boolean
  warning?: string
}

export interface MergeDraftItem {
  nodeId: string
  role: NodeRole
  status: NodeStatus
  title: string
  conclusion: string
  rejectReason?: string
  parentTitle?: string
  defaultChecked: boolean
}

export interface TreeProgress {
  decided: number
  rejected: number
  waiting: number
  queued: number
  chatting: number
  todo: number
  total: number
}

export interface RoleMeta {
  icon: string
  label: string
  shortLabel: string
  description: string
  badgeClass: string
}

export const ROLE_META: Record<NodeRole, RoleMeta> = {
  root: {
    icon: '🎯',
    label: '主线',
    shortLabel: '主线',
    description: '顶层主线目标',
    badgeClass: 'is-role-root'
  },
  explore: {
    icon: '🔍',
    label: '问明白',
    shortLabel: '问明白',
    description: '搞懂问题 / 查原因 / 摸现状，不拍板、不动手改代码',
    badgeClass: 'is-role-explore'
  },
  decision: {
    icon: '⚖️',
    label: '定方案',
    shortLabel: '定方案',
    description: '列选项 / 比优劣 / 给推荐，拍板定方向',
    badgeClass: 'is-role-decision'
  },
  implement: {
    icon: '🛠️',
    label: '改功能',
    shortLabel: '改功能',
    description: '方向已定，直接动手改代码、修 Bug 并汇报验证结果',
    badgeClass: 'is-role-implement'
  }
}

/**
 * Normalizes any persisted or incoming branch role into one of the 3 canonical branch roles.
 * Legacy `'option'` (备选方案) and unknown values smoothly map to `'decision'` (定方案).
 */
export function normalizeBranchRole(raw: unknown): BranchNodeRole {
  if (raw === 'explore' || raw === 'decision' || raw === 'implement') {
    return raw
  }
  return 'decision'
}

/**
 * Normalizes any persisted or incoming node role string.
 * When `isRoot` is true, always returns `'root'`; when `isRoot` is false, coerces into a branch role.
 * Legacy `'option'` (备选方案) maps to `'decision'` (定方案).
 */
export function normalizeNodeRole(raw: unknown, options?: { isRoot?: boolean }): NodeRole {
  if (options?.isRoot === true) return 'root'
  if (options?.isRoot === false) return normalizeBranchRole(raw)
  if (raw === 'root') return 'root'
  return normalizeBranchRole(raw)
}

export function getRoleMeta(role: unknown, options?: { isRoot?: boolean }): RoleMeta {
  return ROLE_META[normalizeNodeRole(role, options)]
}

export const STATUS_META: Record<NodeStatus, { dot: string; label: string }> = {
  todo: { dot: '⚪', label: '待聊' },
  chatting: { dot: '🔵', label: '聊着呢' },
  queued: { dot: '⏳', label: '等待执行' },
  waiting: { dot: '🟡', label: '等你拍板' },
  decided: { dot: '🟢', label: '已定案' },
  rejected: { dot: '⚫', label: '已否决' }
}

const INVALID_CHAT_ID_PREFIX_RE =
  /^(?:new$|msg_|task_|run_|ctx_|term_|bot:|dispatch:|run:|plugin:|@)/i

export function normalizeChatId(raw: string): string {
  let clean = raw.trim()
  if (clean.startsWith('chat:')) clean = clean.slice('chat:'.length)
  if (clean.startsWith('orca_session_id:')) clean = clean.slice('orca_session_id:'.length)
  return clean
}

/**
 * Validates that a candidate string represents a real Orca bot chat ID rather than
 * an orchestration message ID (`msg_...`), task/run/dispatch ID, bot handle, or `new`.
 */
export function isValidChatId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed) || INVALID_CHAT_ID_PREFIX_RE.test(trimmed)) {
    return false
  }
  const normalized = normalizeChatId(trimmed)
  if (!normalized || /\s/.test(normalized) || INVALID_CHAT_ID_PREFIX_RE.test(normalized)) {
    return false
  }
  return true
}
