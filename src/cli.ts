import { execFile as execFileCb } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { sanitizeChatHistoryMessage } from './core/distill.ts'
import {
  BRANCH_ROLE_ORDER,
  getRoleMeta,
  isValidChatId,
  normalizeChatId,
  ROLE_META,
  type BotChatInfo,
  type BotInfo,
  type BotItemLinkInfo,
  type ChatAutomationInfo,
  type ChatHistoryMessage,
  type ChatHistoryResult,
  type ChatRuntimeState,
  type MindNode,
  type MindTree,
  type WaitingBotItemInfo,
  type WorktreeAgentInfo
} from './core/types.ts'

const execFileAsync = promisify(execFileCb)

export interface ExecFileResult {
  stdout: string
  stderr: string
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv }
) => Promise<ExecFileResult>

export interface SendNewChatResult {
  chatId?: string
  chatTitle: string
  raw: unknown
}

export interface ActiveWorktreeInfo {
  worktreeId: string
  selector: string
  displayName?: string
  workspaceKind?: string
  botName?: string
  hostId?: string
  environmentId?: string
  environmentName?: string
  isActive?: boolean
  isArchived?: boolean
  isPairedServer?: boolean
}

export const PAIRED_SERVER_BROWSER_ERR_RE =
  /配对服务器|paired server|server['’]s browser tabs|该服务器的浏览器标签页/i

export function isPairedServerBrowserError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return PAIRED_SERVER_BROWSER_ERR_RE.test(msg)
}

export function isPairedServerWorktree(info: {
  hostId?: string | null
  environmentId?: string | null
  addressEnvironment?: string | null
}): boolean {
  const envId = info.environmentId?.trim() || ''
  if (envId && envId !== 'local') return true

  const addrEnv = info.addressEnvironment?.trim() || ''
  if (addrEnv && addrEnv !== 'local') return true

  const hostId = info.hostId?.trim() || ''
  if (!hostId || hostId === 'local') return false
  // SSH targets run through the local desktop runtime (no --environment flag);
  // paired servers and WSL hosts use non-local hostIds such as runtime:/wsl:/relayed-wsl:.
  if (hostId.startsWith('ssh:')) return false
  return true
}

export function isLocalDesktopWorktree(
  info: Pick<ActiveWorktreeInfo, 'hostId' | 'environmentId' | 'isPairedServer'>
): boolean {
  if (info.isPairedServer) return false
  const envId = info.environmentId?.trim() || ''
  if (envId && envId !== 'local') return false
  const hostId = info.hostId?.trim() || ''
  if (hostId && hostId !== 'local') return false
  return true
}

export function rankLocalFallbackWorktrees(
  worktrees: readonly ActiveWorktreeInfo[],
  preferredBotName?: string
): ActiveWorktreeInfo[] {
  const cleanPreferred = preferredBotName?.trim() || ''
  const localOnly = worktrees.filter((w) => !w.isArchived && isLocalDesktopWorktree(w))
  const tierOf = (w: ActiveWorktreeInfo): number => {
    if (
      cleanPreferred &&
      (w.botName === cleanPreferred ||
        (w.worktreeId.startsWith('folder:') && w.displayName === cleanPreferred))
    ) {
      return 0
    }
    if (w.botName) return 1
    if (!w.worktreeId.startsWith('folder:')) return 2
    return 3
  }
  return localOnly
    .map((w, idx) => ({ w, idx, tier: tierOf(w) }))
    .sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.idx - b.idx))
    .map((item) => item.w)
}

export interface BrowserTabInfo {
  browserPageId: string
  index: number
  url: string
  title: string
  active: boolean
  worktreeId?: string
  loaded?: boolean
}

export interface CloseChatResult {
  closed: boolean
  alreadyClosed?: boolean
  refused?: boolean
  reason?: string
}

export interface OrcaCli {
  listBots(): Promise<BotInfo[]>
  listChats(botName: string, includeClosed?: boolean): Promise<BotChatInfo[]>
  listChatRuntimeStates?(): Promise<Record<string, ChatRuntimeState>>
  listAutomations?(): Promise<ChatAutomationInfo[]>
  listWaitingBotItems?(botName: string): Promise<WaitingBotItemInfo[]>
  readChatHistory?(
    chatId: string,
    options?: { limit?: number; maxChars?: number }
  ): Promise<ChatHistoryResult>
  openChat(botName: string, chatId: string, focus?: boolean): Promise<void>
  closeChat(botName: string, chatId: string): Promise<CloseChatResult>
  sendToNewChat(botName: string, subject: string, body: string): Promise<SendNewChatResult>
  sendToExistingChat(
    botName: string,
    chatId: string,
    subject: string,
    body: string
  ): Promise<{ raw: unknown }>
  getActiveWorktree(): Promise<ActiveWorktreeInfo | null>
  listWorktrees?(options?: { environment?: string }): Promise<ActiveWorktreeInfo[]>
  activateWorktree?(worktreeId: string): Promise<boolean>
  listBrowserTabs(worktreeSelector?: string): Promise<BrowserTabInfo[]>
  createBrowserTab(
    url: string,
    options?: { worktreeSelector?: string; focus?: boolean; fallbackToActive?: boolean }
  ): Promise<{ browserPageId?: string }>
  switchBrowserTab(
    pageId: string,
    options?: { worktreeSelector?: string; focus?: boolean }
  ): Promise<void>
  navigateBrowserTab(
    pageId: string,
    url: string,
    options?: { worktreeSelector?: string }
  ): Promise<void>
}

const DEFAULT_TIMEOUT_MS = 25_000
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024
export const MINDTREE_SENDER_HANDLE = 'plugin:mindtree'

function sanitizeSubject(subject: string): string {
  return subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 140) || '脉络任务'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    if (platform === 'win32') return true
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function getEnvPathKey(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    const matched = Object.keys(env).find((key) => key.toLowerCase() === 'path')
    return matched ?? 'Path'
  }
  return 'PATH'
}

export function getEnvPathValue(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    const merged: string[] = []
    const seen = new Set<string>()
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() !== 'path' || !value) continue
      for (const part of value.split(';')) {
        const trimmed = part.trim()
        if (!trimmed) continue
        const norm = trimmed.toLowerCase()
        if (!seen.has(norm)) {
          seen.add(norm)
          merged.push(trimmed)
        }
      }
    }
    return merged.join(';')
  }
  const key = getEnvPathKey(env, platform)
  return env[key] ?? env.PATH ?? env.Path ?? ''
}

export function findExecutableInEnv(
  names: readonly string[],
  options?: {
    env?: NodeJS.ProcessEnv
    extraCandidates?: readonly string[]
    platform?: NodeJS.Platform
  }
): string | null {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const pathApi = platform === 'win32' ? path.win32 : path.posix

  for (const candidate of options?.extraCandidates ?? []) {
    if (candidate && isExecutableFile(candidate, platform)) {
      return candidate
    }
  }

  const delimiter = platform === 'win32' ? ';' : ':'
  const pathDirs = getEnvPathValue(env, platform)
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)

  for (const dir of pathDirs) {
    for (const name of names) {
      const fullPath = pathApi.join(dir, name)
      if (isExecutableFile(fullPath, platform)) {
        return fullPath
      }
    }
  }

  return null
}

export function resolveOrcaBinary(options?: {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homedir?: string
}): string {
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const home = options?.homedir ?? os.homedir()

  const fromEnv = env.ORCA_CLI_COMMAND?.trim() || env.ORCA_CLI_PATH?.trim()
  if (fromEnv) return fromEnv

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || path.win32.join(home, 'AppData', 'Local')
    const programFiles = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim() || 'C:\\Program Files'
    const found = findExecutableInEnv(['orca.exe', 'orca'], {
      env,
      platform,
      extraCandidates: [
        path.win32.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
        path.win32.join(programFiles, 'Orca', 'resources', 'bin', 'orca.exe')
      ]
    })
    return found ?? 'orca.exe'
  }

  const candidates = [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    path.posix.join(home, 'Applications/Orca.app/Contents/Resources/bin/orca'),
    '/usr/local/bin/orca',
    '/opt/homebrew/bin/orca',
    path.posix.join(home, '.local/bin/orca')
  ]
  const found = findExecutableInEnv(['orca'], {
    env,
    platform,
    extraCandidates: candidates
  })
  return found ?? 'orca'
}

export function buildAugmentedEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: { platform?: NodeJS.Platform; homedir?: string }
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform
  const home = options?.homedir ?? os.homedir()
  const delimiter = platform === 'win32' ? ';' : ':'

  const extraPaths =
    platform === 'win32'
      ? (() => {
          const localAppData =
            baseEnv.LOCALAPPDATA?.trim() || path.win32.join(home, 'AppData', 'Local')
          const appData = baseEnv.APPDATA?.trim() || path.win32.join(home, 'AppData', 'Roaming')
          const programFiles =
            baseEnv.ProgramFiles?.trim() || baseEnv.PROGRAMFILES?.trim() || 'C:\\Program Files'
          return [
            path.win32.join(localAppData, 'Programs', 'orca', 'resources', 'bin'),
            path.win32.join(localAppData, 'agy', 'bin'),
            path.win32.join(home, '.local', 'bin'),
            path.win32.join(home, '.codex', 'bin'),
            path.win32.join(appData, 'npm'),
            path.win32.join(programFiles, 'nodejs')
          ].filter((p) => existsSync(p) || options?.platform !== undefined)
        })()
      : [
          '/Applications/Orca.app/Contents/Resources/bin',
          '/Applications/Antigravity.app/Contents/Resources/app/bin',
          '/opt/homebrew/bin',
          '/usr/local/bin',
          path.posix.join(home, '.local/bin'),
          path.posix.join(home, '.antigravity/bin'),
          path.posix.join(home, '.codex/bin'),
          path.posix.join(home, '.npm-global/bin')
        ]

  const pathKey = getEnvPathKey(baseEnv, platform)
  const existing = getEnvPathValue(baseEnv, platform)
  const parts = existing.split(delimiter).filter(Boolean)
  const seen = new Set(parts.map((p) => (platform === 'win32' ? p.toLowerCase() : p)))

  for (const p of extraPaths) {
    const norm = platform === 'win32' ? p.toLowerCase() : p
    if (!seen.has(norm)) {
      seen.add(norm)
      parts.push(p)
    }
  }

  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv }
  if (platform === 'win32') {
    for (const key of Object.keys(nextEnv)) {
      if (key.toLowerCase() === 'path' && key !== pathKey) {
        delete nextEnv[key]
      }
    }
  }
  nextEnv[pathKey] = parts.join(delimiter)
  return nextEnv
}

export { isValidChatId, normalizeChatId }

export function stripChatSenderPrefix(title: string): string {
  return title.trim().replace(/^plugin:[^:\s]+:\s*/i, '').trim()
}

export function stripMindTreeSubjectPrefix(title: string): string {
  return stripChatSenderPrefix(title)
    .replace(/^\[脉络(?:·续派\s*#\d+|·[^\]\s]+|合回\s*#\d+)\]\s*/, '')
    .trim()
}

export interface NodeChatMatchInput {
  node: Pick<MindNode, 'id' | 'role' | 'title' | 'chatTitle' | 'dispatchedAt'>
  tree: Pick<MindTree, 'rootId' | 'title' | 'rootChatTitle'>
  chats: readonly BotChatInfo[]
  usedChatIds?: ReadonlySet<string>
  senderHandle?: string
}

/**
 * Safely matches a MindTree node to its real Orca bot chat from `orca bot chats --all`.
 * Used for self-healing historical nodes whose persisted `chatId` was polluted (e.g. `msg_...`)
 * or no longer resolves. Returns `undefined` if no high-confidence match exists.
 */
export function matchChatForNode(input: NodeChatMatchInput): BotChatInfo | undefined {
  const { node, tree, chats, usedChatIds } = input
  const senderHandle = input.senderHandle?.trim() || MINDTREE_SENDER_HANDLE
  const senderPrefixLower = `${senderHandle.toLowerCase()}:`
  const isRoot = node.id === tree.rootId

  const nodeTitle = node.title.trim()
  const nodeChatTitle = node.chatTitle?.trim() ?? ''
  const rootChatTitle = tree.rootChatTitle?.trim() ?? ''
  const treeTitle = tree.title.trim()

  const candidates = chats.filter((c) => {
    if (!isValidChatId(c.id)) return false
    if (!isRoot && c.home) return false
    return true
  })
  if (candidates.length === 0) return undefined

  const isMindTreePrefixed = (c: BotChatInfo): boolean => {
    const t = c.title.trim()
    if (t.toLowerCase().startsWith(senderPrefixLower)) return true
    if (/^\[脉络(?:·|合回)/.test(stripChatSenderPrefix(t))) return true
    if (c.lastAsked && c.lastAsked.includes(senderHandle)) return true
    return false
  }

  const roleMeta = getRoleMeta(node.role, { isRoot })
  const expectedSubject = isRoot
    ? ''
    : `[脉络·${roleMeta.shortLabel}] ${nodeTitle}`.slice(0, 90)
  // Include both canonical 3 prefixes and legacy historical prefixes (`拍板`, `方案`) for self-healing
  const allRoleShortLabels = [
    ...BRANCH_ROLE_ORDER.map((r) => ROLE_META[r].shortLabel),
    '拍板',
    '方案'
  ]
  const allRoleSubjects = isRoot
    ? []
    : allRoleShortLabels.map((label) => `[脉络·${label}] ${nodeTitle}`.slice(0, 90))

  const scored: Array<{ chat: BotChatInfo; tier: number }> = []

  for (const chat of candidates) {
    const rawTitle = chat.title.trim()
    const noSender = stripChatSenderPrefix(rawTitle)
    const strippedBody = stripMindTreeSubjectPrefix(rawTitle)
    const prefixed = isMindTreePrefixed(chat)

    let tier = 0

    if (!isRoot) {
      if (
        (expectedSubject && noSender === expectedSubject) ||
        (nodeChatTitle &&
          /^\[脉络(?:·|合回)/.test(stripChatSenderPrefix(nodeChatTitle)) &&
          noSender === stripChatSenderPrefix(nodeChatTitle))
      ) {
        tier = 1
      } else if (
        allRoleSubjects.includes(noSender) ||
        (prefixed && nodeTitle.length > 0 && strippedBody === nodeTitle) ||
        (prefixed &&
          nodeChatTitle.length > 0 &&
          strippedBody === stripMindTreeSubjectPrefix(nodeChatTitle)) ||
        (expectedSubject && Boolean(chat.lastAsked?.includes(`Subject: ${expectedSubject}`)))
      ) {
        tier = 2
      } else if (
        prefixed &&
        nodeTitle.length >= 6 &&
        strippedBody.length >= 6 &&
        (strippedBody.startsWith(nodeTitle.slice(0, 20)) || nodeTitle.startsWith(strippedBody))
      ) {
        tier = 3
      } else if (
        (nodeChatTitle.length >= 4 && rawTitle === nodeChatTitle) ||
        (nodeTitle.length >= 4 && rawTitle === nodeTitle)
      ) {
        tier = 4
      }
    } else {
      if (
        (rootChatTitle && rawTitle === rootChatTitle) ||
        (nodeChatTitle && rawTitle === nodeChatTitle) ||
        (treeTitle && (rawTitle === treeTitle || noSender === treeTitle))
      ) {
        tier = 1
      } else if (prefixed && treeTitle.length > 0 && strippedBody === treeTitle) {
        tier = 2
      } else if (
        prefixed &&
        treeTitle.length >= 6 &&
        strippedBody.length >= 6 &&
        (strippedBody.startsWith(treeTitle.slice(0, 20)) || treeTitle.startsWith(strippedBody))
      ) {
        tier = 3
      }
    }

    if (tier > 0) {
      scored.push({ chat, tier })
    }
  }

  if (scored.length === 0) return undefined

  const dispatchedAt = node.dispatchedAt
  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    const aUsed = usedChatIds?.has(a.chat.id) ? 1 : 0
    const bUsed = usedChatIds?.has(b.chat.id) ? 1 : 0
    if (aUsed !== bUsed) return aUsed - bUsed
    if (typeof dispatchedAt === 'number' && dispatchedAt > 0) {
      const aAfter = a.chat.lastActivityAt >= dispatchedAt - 15_000 ? 0 : 1
      const bAfter = b.chat.lastActivityAt >= dispatchedAt - 15_000 ? 0 : 1
      if (aAfter !== bAfter) return aAfter - bAfter
    }
    if (isRoot && rootChatTitle !== 'Home') {
      const aHome = a.chat.home ? 1 : 0
      const bHome = b.chat.home ? 1 : 0
      if (aHome !== bHome) return aHome - bHome
    }
    return b.chat.lastActivityAt - a.chat.lastActivityAt
  })

  return scored[0].chat
}

/**
 * Converts a `worktreeId` returned by `orca worktree ps --json` into a valid `--worktree` selector.
 * Bot & folder workspaces already carry the `folder:` prefix; Git worktrees (`<repo>::<path>`)
 * require the `id:` prefix.
 */
const ACTIVE_AGENT_STATES = new Set(['working', 'running', 'in_progress'])

/**
 * Returns true only for states representing an actively executing agent/worker.
 * Terminal or human-input states (`done`, `waiting`, `blocked`, `idle`, `exited`, etc.)
 * are NOT active execution states.
 */
export function isActiveAgentState(state: unknown): boolean {
  if (typeof state !== 'string') return false
  return ACTIVE_AGENT_STATES.has(state.trim().toLowerCase())
}

/**
 * Builds a per-chat runtime activity map from `orca worktree ps --json` agent entries,
 * tracking both the chat's own execution state and whether any direct or descendant
 * child worker (`parentPaneKey` chain) is still actively running.
 */
export function computeChatRuntimeMap(
  agents: readonly WorktreeAgentInfo[]
): Record<string, ChatRuntimeState> {
  const childrenByParent = new Map<string, WorktreeAgentInfo[]>()
  for (const agent of agents) {
    const parent = agent.parentPaneKey?.trim()
    if (!parent) continue
    const list = childrenByParent.get(parent)
    if (list) list.push(agent)
    else childrenByParent.set(parent, [agent])
  }

  const hasActiveDescendant = (rootPaneKey: string): boolean => {
    const visited = new Set<string>([rootPaneKey])
    const queue = [...(childrenByParent.get(rootPaneKey) ?? [])]
    while (queue.length > 0) {
      const child = queue.shift()!
      if (isActiveAgentState(child.state)) return true
      const key = child.paneKey.trim()
      if (!key || visited.has(key)) continue
      visited.add(key)
      const grandChildren = childrenByParent.get(key)
      if (grandChildren) queue.push(...grandChildren)
    }
    return false
  }

  const map: Record<string, ChatRuntimeState> = {}
  for (const agent of agents) {
    const cleanId = normalizeChatId(agent.orcaSessionId)
    if (!cleanId) continue
    const ownActive = isActiveAgentState(agent.state)
    const childActive = agent.paneKey ? hasActiveDescendant(agent.paneKey.trim()) : false
    const prev = map[cleanId]
    if (prev) {
      prev.agentActive = prev.agentActive || ownActive
      prev.hasActiveChildWorker = prev.hasActiveChildWorker || childActive
      if (ownActive) prev.rawState = agent.state
    } else {
      map[cleanId] = {
        agentActive: ownActive,
        hasActiveChildWorker: childActive,
        rawState: agent.state
      }
    }
  }

  return map
}

/**
 * Parses `orca automations list --json` output into normalized chat-bound automation entries.
 * Only retains entries carrying a valid `bot.chat.sessionId`; malformed entries are skipped safely.
 */
export function parseAutomationsListOutput(parsed: unknown): ChatAutomationInfo[] {
  if (!parsed || typeof parsed !== 'object') return []
  const root = parsed as { result?: { automations?: unknown }; automations?: unknown }
  const rawList = Array.isArray(root.result?.automations)
    ? root.result!.automations
    : Array.isArray(root.automations)
      ? root.automations
      : []

  const out: ChatAutomationInfo[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const botObj = obj.bot && typeof obj.bot === 'object' ? (obj.bot as Record<string, unknown>) : null
    const chatObj =
      botObj?.chat && typeof botObj.chat === 'object'
        ? (botObj.chat as Record<string, unknown>)
        : null
    const rawSessionId = chatObj?.sessionId
    if (!isValidChatId(rawSessionId)) continue

    const onceObj =
      obj.once && typeof obj.once === 'object' ? (obj.once as Record<string, unknown>) : null
    const onceBy =
      onceObj && typeof onceObj.by === 'number' && Number.isFinite(onceObj.by) && onceObj.by > 0
        ? onceObj.by
        : undefined
    const lastRunAt =
      typeof obj.lastRunAt === 'number' && Number.isFinite(obj.lastRunAt) && obj.lastRunAt > 0
        ? obj.lastRunAt
        : undefined

    out.push({
      id: typeof obj.id === 'string' ? obj.id.trim() : '',
      name: typeof obj.name === 'string' ? obj.name.trim() : '',
      enabled: obj.enabled === true,
      ...(onceBy !== undefined ? { onceBy } : {}),
      ...(lastRunAt !== undefined ? { lastRunAt } : {}),
      chatId: normalizeChatId(rawSessionId)
    })
  }
  return out
}

/**
 * Parses `orca bot item list --bot <name> --status waiting --json` output into normalized waiting items.
 * Retains only waiting items carrying a valid `chat.id`; malformed entries are skipped safely.
 */
export function parseWaitingBotItemsOutput(parsed: unknown): WaitingBotItemInfo[] {
  if (!parsed || typeof parsed !== 'object') return []
  const root = parsed as { result?: { items?: unknown }; items?: unknown }
  const rawList = Array.isArray(root.result?.items)
    ? root.result!.items
    : Array.isArray(root.items)
      ? root.items
      : []

  const out: WaitingBotItemInfo[] = []
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue
    const obj = raw as Record<string, unknown>
    if (typeof obj.status === 'string' && obj.status.trim().toLowerCase() !== 'waiting') {
      continue
    }
    const chatObj =
      obj.chat && typeof obj.chat === 'object' ? (obj.chat as Record<string, unknown>) : null
    const rawChatId = chatObj?.id
    if (!isValidChatId(rawChatId)) continue

    const waitObj =
      obj.wait && typeof obj.wait === 'object' ? (obj.wait as Record<string, unknown>) : null
    const waitText =
      waitObj && typeof waitObj.text === 'string' && waitObj.text.trim()
        ? waitObj.text.trim()
        : undefined
    const waitAt =
      waitObj && typeof waitObj.at === 'number' && Number.isFinite(waitObj.at) && waitObj.at > 0
        ? waitObj.at
        : undefined

    const rawLinks = Array.isArray(obj.links) ? obj.links : []
    const links: BotItemLinkInfo[] = []
    for (const rawLink of rawLinks) {
      if (!rawLink || typeof rawLink !== 'object') continue
      const linkObj = rawLink as Record<string, unknown>
      if (typeof linkObj.kind !== 'string' || !linkObj.kind.trim()) continue
      links.push({
        kind: linkObj.kind.trim().toLowerCase(),
        ...(typeof linkObj.ref === 'string' && linkObj.ref.trim()
          ? { ref: linkObj.ref.trim() }
          : {}),
        ...(typeof linkObj.name === 'string' && linkObj.name.trim()
          ? { name: linkObj.name.trim() }
          : {}),
        ...(typeof linkObj.active === 'boolean' ? { active: linkObj.active } : {}),
        ...(typeof linkObj.wakesAt === 'number' &&
        Number.isFinite(linkObj.wakesAt) &&
        linkObj.wakesAt > 0
          ? { wakesAt: linkObj.wakesAt }
          : {}),
        ...(typeof linkObj.state === 'string' && linkObj.state.trim()
          ? { state: linkObj.state.trim() }
          : {}),
        ...(typeof linkObj.settledAt === 'number' && Number.isFinite(linkObj.settledAt)
          ? { settledAt: linkObj.settledAt }
          : linkObj.settledAt === null
            ? { settledAt: null }
            : {})
      })
    }

    out.push({
      ...(typeof obj.uid === 'string' && obj.uid.trim() ? { uid: obj.uid.trim() } : {}),
      ...(typeof obj.number === 'number' && Number.isFinite(obj.number)
        ? { number: obj.number }
        : {}),
      ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title.trim() } : {}),
      chatId: normalizeChatId(rawChatId),
      ...(waitText !== undefined ? { waitText } : {}),
      ...(waitAt !== undefined ? { waitAt } : {}),
      ...(links.length > 0 ? { links } : {})
    })
  }
  return out
}

export function formatWorktreeSelector(worktreeId: string): string {
  const clean = worktreeId.trim()
  if (!clean) return clean
  if (/^(folder:|id:|identity:|path:|name:|branch:|issue:)/.test(clean)) {
    return clean
  }
  return `id:${clean}`
}

export { sanitizeChatHistoryMessage }

function parseJsonSafe(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    // Handle CLI output that might have leading log lines before the JSON block
    const firstBrace = trimmed.indexOf('{')
    const lastBrace = trimmed.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
    }
    throw new Error(`Orca CLI 返回了无法解析的输出：${trimmed.slice(0, 160)}`)
  }
}

function extractCliError(parsed: unknown, fallback: string): string {
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (typeof obj.error === 'string' && obj.error.trim()) {
      return obj.error.trim()
    }
    if (obj.error && typeof obj.error === 'object') {
      const errObj = obj.error as Record<string, unknown>
      if (typeof errObj.message === 'string' && errObj.message.trim()) {
        return errObj.message.trim()
      }
    }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      return obj.message.trim()
    }
  }
  return fallback
}

/**
 * Extracts a newly created chat ID from any known `orca orchestration send --json` receipt shape.
 * Never returns message IDs (`msg_...`), bot handles, or generic non-chat `.id` fields.
 */
export function extractChatIdFromSendReceipt(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined
  const root = parsed as Record<string, unknown>
  const result =
    root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : root
  const dataObj =
    root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : undefined

  const pickChatId = (val: unknown): string | undefined => {
    if (!isValidChatId(val)) return undefined
    return normalizeChatId(val)
  }

  const pickPrefixedHandle = (val: unknown): string | undefined => {
    if (typeof val !== 'string') return undefined
    const trimmed = val.trim()
    if (!/^(chat:|orca_session_id:)/.test(trimmed)) return undefined
    return pickChatId(trimmed)
  }

  const directKeys = [
    'chatId',
    'chat_id',
    'botChatId',
    'bot_chat_id',
    'targetChatId',
    'target_chat_id',
    'recipientChatId',
    'recipient_chat_id',
    'recipientSessionId',
    'recipient_session_id',
    'toChatId',
    'to_chat_id',
    'sessionId',
    'session_id',
    'toSessionId'
  ]
  for (const container of [result, dataObj, root]) {
    if (!container) continue
    for (const key of directKeys) {
      const id = pickChatId(container[key])
      if (id) return id
    }
  }

  // Only objects explicitly representing a chat may contribute their generic `id` field
  const chatObjects = [result.chat, dataObj?.chat]
  for (const nested of chatObjects) {
    if (!nested || typeof nested !== 'object') continue
    const obj = nested as Record<string, unknown>
    for (const key of ['id', ...directKeys]) {
      const id = pickChatId(obj[key])
      if (id) return id
    }
  }

  // Non-chat nested objects (e.g. `result.message` whose `.id` is `msg_...`): NEVER read `.id`
  const nonChatNestedObjects = [
    result.message,
    result.recipient,
    result.delivery,
    result.receipt,
    result.target,
    result.bot,
    dataObj?.message,
    dataObj?.delivery
  ]
  for (const nested of nonChatNestedObjects) {
    if (!nested || typeof nested !== 'object') continue
    const obj = nested as Record<string, unknown>
    for (const key of directKeys) {
      const id = pickChatId(obj[key])
      if (id) return id
    }
    for (const handleKey of ['to_handle', 'toHandle', 'to']) {
      const id = pickPrefixedHandle(obj[handleKey])
      if (id) return id
    }
  }

  for (const container of [result, dataObj]) {
    if (!container) continue
    for (const handleKey of ['to_handle', 'toHandle', 'to']) {
      const id = pickPrefixedHandle(container[handleKey])
      if (id) return id
    }
  }

  return undefined
}

async function withTempBodyFile<T>(body: string, run: (filePath: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orca-mindtree-'))
  const filePath = path.join(dir, 'body.txt')
  try {
    await writeFile(filePath, body, { encoding: 'utf8', mode: 0o600 })
    return await run(filePath)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {
      // ignore cleanup failure
    })
  }
}

export const CHAT_NOT_FOUND_REASON_RE =
  /\bhas no such chat\b|\bhas no chat\b|\bno such chat\b|\bchat\b.*\bnot found\b|找不到.*聊窗/i

export const TRANSIENT_CLOSE_REFUSAL_RE =
  /\btry again\.?$|cannot tell yet whether it is working|changed while it was being closed|could not read its items|agent stopped, but orca could not close/i

export function createOrcaCli(options?: {
  binary?: string
  execFile?: ExecFileFn
  timeoutMs?: number
  senderHandle?: string
  lookupRetryDelayMs?: number
  closeRetryDelayMs?: number
}): OrcaCli {
  const binary = options?.binary ?? resolveOrcaBinary()
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const senderHandle = options?.senderHandle?.trim() || MINDTREE_SENDER_HANDLE
  const lookupRetryDelayMs = options?.lookupRetryDelayMs ?? 350
  const closeRetryDelayMs = options?.closeRetryDelayMs ?? 350
  const runExec: ExecFileFn =
    options?.execFile ??
    (async (file, args, opts) => {
      const res = await execFileAsync(file, [...args], {
        timeout: opts.timeout,
        maxBuffer: opts.maxBuffer,
        env: opts.env,
        encoding: 'utf8',
        windowsHide: true
      })
      return { stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
    })

  async function callOrcaJson(
    args: readonly string[],
    opts?: { allowNonZeroOkJson?: boolean }
  ): Promise<unknown> {
    const env = buildAugmentedEnv()
    try {
      const { stdout, stderr } = await runExec(binary, args, {
        timeout: timeoutMs,
        maxBuffer: DEFAULT_MAX_BUFFER,
        env
      })
      const parsed = parseJsonSafe(stdout)
      if (parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).ok === false) {
        throw new Error(extractCliError(parsed, stderr.trim() || 'Orca CLI 执行失败'))
      }
      return parsed
    } catch (error) {
      const err = error as {
        stdout?: string
        stderr?: string
        message?: string
        code?: string | number
        killed?: boolean
        signal?: string
      }
      if (err.stdout) {
        try {
          const parsed = parseJsonSafe(err.stdout)
          if (
            opts?.allowNonZeroOkJson &&
            parsed &&
            typeof parsed === 'object' &&
            (parsed as Record<string, unknown>).ok === true
          ) {
            return parsed
          }
          const msg = extractCliError(parsed, '')
          if (msg) throw new Error(msg)
        } catch (nested) {
          if (nested instanceof Error && !nested.message.startsWith('Orca CLI 返回了无法解析')) {
            throw nested
          }
        }
      }
      if (err.code === 'ENOENT') {
        throw new Error(`未找到 Orca 命令行工具（${binary}），请确认 Orca 已正确安装。`)
      }
      const stderrText = err.stderr?.trim()
      if (stderrText) {
        throw new Error(`调用 Orca 失败：${stderrText}`)
      }
      if (err.killed || err.signal === 'SIGTERM' || err.signal === 'SIGKILL') {
        throw new Error('调用 Orca 超时或被中断，请稍后重试。')
      }
      const rawMsg = err.message?.trim() || '未知错误'
      if (/^Command failed:/i.test(rawMsg)) {
        const exitSuffix = typeof err.code === 'number' ? `（退出码 ${err.code}）` : ''
        throw new Error(`Orca 命令执行未成功${exitSuffix}，请稍后重试。`)
      }
      throw new Error(`调用 Orca 失败：${rawMsg}`)
    }
  }

  async function listBots(): Promise<BotInfo[]> {
    const parsed = (await callOrcaJson(['bot', 'list', '--json'])) as {
      result?: { bots?: Array<Record<string, unknown>> }
    } | null
    const rawBots = parsed?.result?.bots ?? []
    return rawBots
      .filter((b) => typeof b.name === 'string' && b.name.trim().length > 0)
      .map((b) => ({
        id: String(b.id ?? b.name),
        name: String(b.name),
        agent: typeof b.agent === 'string' ? b.agent : undefined,
        paused: Boolean(b.paused),
        specialty: typeof b.specialty === 'string' ? b.specialty : undefined,
        chatCount:
          b.chats && typeof b.chats === 'object' && typeof (b.chats as { count?: unknown }).count === 'number'
            ? (b.chats as { count: number }).count
            : undefined
      }))
  }

  async function listChats(botName: string, includeClosed = true): Promise<BotChatInfo[]> {
    const args = ['bot', 'chats', '--bot', botName]
    if (includeClosed) args.push('--all')
    args.push('--json')
    const parsed = (await callOrcaJson(args)) as {
      result?: { chats?: Array<Record<string, unknown>> }
    } | null
    const rawChats = parsed?.result?.chats ?? []
    const chats: BotChatInfo[] = rawChats
      .filter((c) => typeof c.id === 'string' && c.id.trim().length > 0)
      .map((c) => {
        const rawTurn =
          c.lastTurn && typeof c.lastTurn === 'object'
            ? (c.lastTurn as Record<string, unknown>)
            : null
        const lastTurn =
          rawTurn && typeof rawTurn.state === 'string'
            ? {
                state: rawTurn.state,
                ...(typeof rawTurn.at === 'number' ? { at: rawTurn.at } : {}),
                ...(typeof rawTurn.outcome === 'string' ? { outcome: rawTurn.outcome } : {})
              }
            : undefined
        return {
          id: normalizeChatId(String(c.id)),
          title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : '未命名聊窗',
          lastActivityAt: typeof c.lastActivityAt === 'number' ? c.lastActivityAt : 0,
          lastAsked: typeof c.lastAsked === 'string' ? c.lastAsked : undefined,
          lastSaid: typeof c.lastSaid === 'string' ? c.lastSaid : undefined,
          ...(lastTurn ? { lastTurn } : {}),
          home: Boolean(c.home),
          self: Boolean(c.self),
          closed: Boolean(c.closed),
          reason: typeof c.reason === 'string' ? c.reason : undefined
        }
      })
    return chats.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  }

  async function listChatRuntimeStates(): Promise<Record<string, ChatRuntimeState>> {
    const parsed = (await callOrcaJson(['worktree', 'ps', '--json'])) as {
      result?: { worktrees?: Array<{ agents?: Array<Record<string, unknown>> }> }
    } | null
    const worktrees = parsed?.result?.worktrees ?? []
    const agents: WorktreeAgentInfo[] = []
    for (const wt of worktrees) {
      if (!Array.isArray(wt?.agents)) continue
      for (const raw of wt.agents) {
        if (!raw || typeof raw !== 'object') continue
        const sessionId = typeof raw.orcaSessionId === 'string' ? raw.orcaSessionId.trim() : ''
        const paneKey = typeof raw.paneKey === 'string' ? raw.paneKey.trim() : ''
        if (!sessionId && !paneKey) continue
        agents.push({
          orcaSessionId: sessionId,
          paneKey,
          parentPaneKey: typeof raw.parentPaneKey === 'string' ? raw.parentPaneKey : null,
          state: typeof raw.state === 'string' ? raw.state : ''
        })
      }
    }
    return computeChatRuntimeMap(agents)
  }

  async function listAutomations(): Promise<ChatAutomationInfo[]> {
    const parsed = await callOrcaJson(['automations', 'list', '--json'])
    return parseAutomationsListOutput(parsed)
  }

  async function listWaitingBotItems(botName: string): Promise<WaitingBotItemInfo[]> {
    const cleanBot = botName.trim()
    if (!cleanBot) return []
    const parsed = await callOrcaJson([
      'bot',
      'item',
      'list',
      '--bot',
      cleanBot,
      '--status',
      'waiting',
      '--json'
    ])
    return parseWaitingBotItemsOutput(parsed)
  }

  async function readChatHistory(
    chatId: string,
    opts?: { limit?: number; maxChars?: number }
  ): Promise<ChatHistoryResult> {
    if (!isValidChatId(chatId)) {
      throw new Error(`无效的聊窗 ID（${chatId}），无法读取对话历史。`)
    }
    const cleanId = normalizeChatId(chatId)
    const rawLimit = opts?.limit ?? 100
    const limit = Math.max(1, Math.min(100, Math.floor(rawLimit)))
    const parsed = (await callOrcaJson([
      'agent',
      'read',
      `orca_session_id:${cleanId}`,
      '--limit',
      String(limit),
      '--json'
    ])) as {
      result?: {
        entries?: Array<Record<string, unknown>>
        limited?: unknown
        state?: unknown
      }
    } | null

    const rawEntries = Array.isArray(parsed?.result?.entries) ? parsed.result.entries : []
    const messages: ChatHistoryMessage[] = []
    for (const entry of rawEntries) {
      if (!entry || typeof entry !== 'object') continue
      if (entry.kind !== 'message') continue
      if (entry.role !== 'user' && entry.role !== 'assistant') continue
      const rawText = typeof entry.text === 'string' ? entry.text : ''
      if (!rawText.trim()) continue
      const cleaned = sanitizeChatHistoryMessage(entry.role, rawText, opts?.maxChars)
      if (!cleaned) continue
      messages.push({ role: entry.role, text: cleaned })
    }

    return {
      messages,
      limited: Boolean(parsed?.result?.limited),
      ...(typeof parsed?.result?.state === 'string' ? { state: parsed.result.state } : {})
    }
  }

  async function openChat(botName: string, chatId: string, focus = true): Promise<void> {
    if (!isValidChatId(chatId)) {
      throw new Error(`无效的聊窗 ID（${chatId}），无法打开原聊窗。`)
    }
    const args = ['bot', 'chats', 'open', normalizeChatId(chatId), '--bot', botName]
    if (focus) args.push('--focus')
    args.push('--json')
    await callOrcaJson(args)
  }

  const ALREADY_CLOSED_RE = /\balready\s+closed\b|聊窗已关闭|已经关闭/i

  async function closeChat(botName: string, chatId: string): Promise<CloseChatResult> {
    if (!isValidChatId(chatId)) {
      throw new Error(`无效的聊窗 ID（${chatId}），无法关闭聊窗。`)
    }
    const cleanId = normalizeChatId(chatId)

    const attemptCloseOnce = async (): Promise<CloseChatResult> => {
      let parsed: {
        result?: {
          chats?: Array<{ chatId?: string; id?: string; status?: string; reason?: string }>
          closed?: string[] | boolean
          alreadyClosed?: string[] | boolean
          keptOpen?: Array<{ chatId?: string; id?: string; reason?: string }>
          skipped?: Array<{ chatId?: string; id?: string; reason?: string }>
        }
      } | null
      try {
        // Orca CLI exits with code 1 while emitting `{ ok: true, result: { chats: [...] } }` on stdout
        // whenever any requested chat has `status: "refused"`. Opt in to reading that structured JSON.
        parsed = (await callOrcaJson(
          ['bot', 'chats', 'close', cleanId, '--bot', botName, '--json'],
          { allowNonZeroOkJson: true }
        )) as typeof parsed
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (ALREADY_CLOSED_RE.test(msg)) {
          return { closed: true, alreadyClosed: true }
        }
        throw err
      }

      const result = parsed?.result
      const chatRows = Array.isArray(result?.chats) ? result.chats : []
      const matchedChat =
        chatRows.find((item) => {
          const rawId = item.chatId ?? item.id
          return Boolean(rawId && normalizeChatId(rawId) === cleanId)
        }) ?? (chatRows.length === 1 && !chatRows[0].chatId && !chatRows[0].id ? chatRows[0] : undefined)

      if (matchedChat) {
        const status =
          typeof matchedChat.status === 'string' ? matchedChat.status.trim().toLowerCase() : ''
        const reason = typeof matchedChat.reason === 'string' ? matchedChat.reason.trim() : ''
        if (
          status === 'already_closed' ||
          status === 'alreadyclosed' ||
          status === 'already-closed' ||
          (reason && ALREADY_CLOSED_RE.test(reason))
        ) {
          return { closed: true, alreadyClosed: true }
        }
        if (status === 'refused' || status === 'skipped') {
          if (reason && CHAT_NOT_FOUND_REASON_RE.test(reason)) {
            throw new Error(reason)
          }
          return {
            closed: false,
            refused: true,
            reason: reason || '该聊窗正在使用中，Orca 保留为打开状态'
          }
        }
        if (status === 'error' || status === 'failed' || status === 'not_found') {
          throw new Error(reason || `关闭聊窗失败（status=${status}）`)
        }
        if (status === 'closed' || status === 'ok') {
          return { closed: true }
        }
      }

      if (
        result?.alreadyClosed === true ||
        (Array.isArray(result?.alreadyClosed) &&
          result.alreadyClosed.some((id) => typeof id === 'string' && normalizeChatId(id) === cleanId))
      ) {
        return { closed: true, alreadyClosed: true }
      }

      const kept = [...(result?.keptOpen ?? []), ...(result?.skipped ?? [])]
      const keptMatch = kept.find((item) => {
        const rawId = item.chatId ?? item.id
        return Boolean(rawId && normalizeChatId(rawId) === cleanId)
      })
      if (keptMatch) {
        const reason = typeof keptMatch.reason === 'string' ? keptMatch.reason.trim() : ''
        if (reason && ALREADY_CLOSED_RE.test(reason)) {
          return { closed: true, alreadyClosed: true }
        }
        if (reason && CHAT_NOT_FOUND_REASON_RE.test(reason)) {
          throw new Error(reason)
        }
        return {
          closed: false,
          refused: true,
          reason: reason || '该聊窗正在使用中，Orca 保留为打开状态'
        }
      }
      return { closed: true }
    }

    const first = await attemptCloseOnce()
    if (
      !first.closed &&
      first.refused &&
      first.reason &&
      TRANSIENT_CLOSE_REFUSAL_RE.test(first.reason)
    ) {
      if (closeRetryDelayMs > 0) {
        await sleep(closeRetryDelayMs)
      }
      return attemptCloseOnce()
    }
    return first
  }

  async function sendToNewChat(
    botName: string,
    subject: string,
    body: string
  ): Promise<SendNewChatResult> {
    const cleanSubject = sanitizeSubject(subject)
    const beforeTs = Date.now()
    let beforeIds = new Set<string>()
    try {
      const existing = await listChats(botName, false)
      beforeIds = new Set(existing.map((c) => c.id))
    } catch {
      // Proceed even if pre-snapshot fails; receipt may directly include chatId
    }

    const receipt = await withTempBodyFile(body, async (bodyFile) =>
      callOrcaJson([
        'orchestration',
        'send',
        '--from',
        senderHandle,
        '--to',
        `bot:${botName}`,
        '--chat',
        'new',
        '--type',
        'handoff',
        '--subject',
        cleanSubject,
        '--body-file',
        bodyFile,
        '--json',
        '--full'
      ])
    )

    let chatId = extractChatIdFromSendReceipt(receipt)
    let chatTitle = cleanSubject

    if (!chatId) {
      const findCreatedChat = async (includeClosed: boolean): Promise<BotChatInfo | undefined> => {
        const after = await listChats(botName, includeClosed)
        const validNonHome = after.filter((c) => !c.home && isValidChatId(c.id))
        const newlyCreated = validNonHome.filter((c) => !beforeIds.has(c.id))
        const candidates = newlyCreated.length > 0 ? newlyCreated : validNonHome
        const needleLong = cleanSubject.slice(0, 24)
        const needleShort = cleanSubject.slice(0, 14)

        const byExact = candidates.find((c) => {
          const stripped = stripChatSenderPrefix(c.title)
          return (
            c.title === cleanSubject ||
            stripped === cleanSubject ||
            c.title.endsWith(cleanSubject)
          )
        })
        const byLong =
          needleLong.length >= 10
            ? candidates.find((c) => stripChatSenderPrefix(c.title).includes(needleLong))
            : undefined
        const byShort =
          needleShort.length >= 10
            ? candidates.find((c) => stripChatSenderPrefix(c.title).includes(needleShort))
            : undefined
        const byAsked = candidates.find(
          (c) => Boolean(c.lastAsked) && c.lastAsked!.includes(cleanSubject)
        )
        const byRecent = newlyCreated.find((c) => c.lastActivityAt >= beforeTs - 10_000)
        return byExact ?? byLong ?? byShort ?? byAsked ?? byRecent ?? newlyCreated[0]
      }

      const retryDelays =
        lookupRetryDelayMs > 0 ? [0, lookupRetryDelayMs, lookupRetryDelayMs * 2] : [0]
      for (let i = 0; i < retryDelays.length; i += 1) {
        if (retryDelays[i] > 0) {
          await sleep(retryDelays[i])
        }
        try {
          const includeClosed = i === retryDelays.length - 1
          const matched = await findCreatedChat(includeClosed)
          if (matched && isValidChatId(matched.id)) {
            chatId = matched.id
            chatTitle = matched.title || cleanSubject
            break
          }
        } catch {
          // Retry on next attempt if available
        }
      }
    }

    if (!chatId || !isValidChatId(chatId)) {
      throw new Error(
        `已向「${botName}」发送新分叉消息，但未能从 Orca 聊窗列表回查到真实聊窗 ID（已拒绝保存无效消息 ID），请稍后刷新并在 Bot 聊窗列表中确认。`
      )
    }

    return { chatId, chatTitle, raw: receipt }
  }

  async function sendToExistingChat(
    botName: string,
    chatId: string,
    subject: string,
    body: string
  ): Promise<{ raw: unknown }> {
    if (!isValidChatId(chatId)) {
      throw new Error(`无效的聊窗 ID（${chatId}），无法向该聊窗发送消息。`)
    }
    const cleanId = normalizeChatId(chatId)
    const cleanSubject = sanitizeSubject(subject)
    // Check if the target chat is currently closed; if so, reopen it first before mailing
    try {
      const chats = await listChats(botName, true)
      const target = chats.find((c) => c.id === cleanId)
      if (target?.closed) {
        await openChat(botName, cleanId, false)
      }
    } catch {
      // Fall through and let send attempt directly
    }

    const sendOnce = () =>
      withTempBodyFile(body, async (bodyFile) =>
        callOrcaJson([
          'orchestration',
          'send',
          '--from',
          senderHandle,
          '--to',
          `bot:${botName}`,
          '--chat',
          cleanId,
          '--type',
          'handoff',
          '--subject',
          cleanSubject,
          '--body-file',
          bodyFile,
          '--json',
          '--full'
        ])
      )

    try {
      const raw = await sendOnce()
      return { raw }
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr)
      if (/closed|not open|inactive|关闭/i.test(msg)) {
        await openChat(botName, cleanId, false)
        const raw = await sendOnce()
        return { raw }
      }
      throw firstErr
    }
  }

  function parseWorktreeRow(row: Record<string, unknown>): ActiveWorktreeInfo | null {
    if (typeof row.worktreeId !== 'string') return null
    const worktreeId = row.worktreeId.trim()
    if (!worktreeId) return null

    const envObj =
      row.environment && typeof row.environment === 'object'
        ? (row.environment as Record<string, unknown>)
        : null
    const addrObj =
      row.address && typeof row.address === 'object'
        ? (row.address as Record<string, unknown>)
        : null

    const hostId =
      typeof row.hostId === 'string' && row.hostId.trim() ? row.hostId.trim() : undefined
    const addressEnvironment =
      typeof addrObj?.environment === 'string' && addrObj.environment.trim()
        ? addrObj.environment.trim()
        : undefined
    const environmentId =
      typeof envObj?.id === 'string' && envObj.id.trim() ? envObj.id.trim() : addressEnvironment
    const environmentName =
      typeof envObj?.name === 'string' && envObj.name.trim() ? envObj.name.trim() : environmentId
    const botName = typeof row.bot === 'string' && row.bot.trim() ? row.bot.trim() : undefined

    return {
      worktreeId,
      selector: formatWorktreeSelector(worktreeId),
      displayName: typeof row.displayName === 'string' ? row.displayName : undefined,
      workspaceKind: typeof row.workspaceKind === 'string' ? row.workspaceKind : undefined,
      ...(botName ? { botName } : {}),
      ...(hostId ? { hostId } : {}),
      ...(environmentId ? { environmentId } : {}),
      ...(environmentName ? { environmentName } : {}),
      isActive: row.isActive === true,
      isArchived: row.isArchived === true,
      isPairedServer: isPairedServerWorktree({ hostId, environmentId, addressEnvironment })
    }
  }

  async function listWorktrees(options?: { environment?: string }): Promise<ActiveWorktreeInfo[]> {
    try {
      const args = ['worktree', 'ps']
      if (options?.environment?.trim()) {
        args.push('--environment', options.environment.trim())
      }
      args.push('--json')
      const parsed = (await callOrcaJson(args)) as {
        result?: { worktrees?: Array<Record<string, unknown>> }
      } | null
      const rows = parsed?.result?.worktrees ?? []
      const results: ActiveWorktreeInfo[] = []
      for (const row of rows) {
        const info = parseWorktreeRow(row)
        if (info) results.push(info)
      }
      return results
    } catch {
      return []
    }
  }

  async function getActiveWorktree(): Promise<ActiveWorktreeInfo | null> {
    const rows = await listWorktrees()
    return rows.find((w) => w.isActive === true) ?? null
  }

  async function activateWorktree(worktreeId: string): Promise<boolean> {
    const cleanId = worktreeId.trim()
    if (!cleanId) return false
    const selector = formatWorktreeSelector(cleanId)

    // Git worktrees can be activated directly via `orca worktree activate`
    if (!cleanId.startsWith('folder:')) {
      try {
        await callOrcaJson(['worktree', 'activate', '--worktree', selector, '--json'])
        return true
      } catch {
        return false
      }
    }

    // Folder / Bot workspaces cannot use `orca worktree activate`; locate via `worktree ps`
    try {
      let rows = await listWorktrees()
      let row = rows.find((w) => w.worktreeId === cleanId)
      if (!row) {
        rows = await listWorktrees({ environment: 'local' })
        row = rows.find((w) => w.worktreeId === cleanId)
      }
      if (row?.isActive === true) return true

      // 1. Bot folder workspace: focus an already-open chat (or home chat) to switch active workspace
      const botName = row?.botName?.trim() || row?.displayName?.trim() || ''
      if (botName) {
        try {
          const openChats = await listChats(botName, false)
          const preferredOpen = openChats.find((c) => c.home) ?? openChats[0]
          if (preferredOpen && isValidChatId(preferredOpen.id)) {
            await openChat(botName, preferredOpen.id, true)
            return true
          }
          const allChats = await listChats(botName, true)
          const homeChat = allChats.find((c) => c.home && isValidChatId(c.id))
          if (homeChat) {
            await openChat(botName, homeChat.id, true)
            return true
          }
        } catch {
          // Not a bot folder workspace or bot has no chats; fall through to terminal fallback
        }
      }

      // 2. Non-bot folder workspace fallback: focus any open terminal in that workspace
      try {
        const termRes = (await callOrcaJson([
          'terminal',
          'list',
          '--worktree',
          selector,
          '--json'
        ])) as {
          result?: {
            terminals?: Array<{ handle?: unknown; id?: unknown; terminalId?: unknown }>
          }
        } | null
        const firstTerm = (termRes?.result?.terminals ?? []).find((t) => {
          const handle = t.handle ?? t.terminalId ?? t.id
          return typeof handle === 'string' && handle.trim().length > 0
        })
        const handle = firstTerm
          ? String(firstTerm.handle ?? firstTerm.terminalId ?? firstTerm.id).trim()
          : ''
        if (handle) {
          await callOrcaJson(['terminal', 'switch', '--terminal', handle, '--json'])
          return true
        }
      } catch {
        // Ignore fallback failure
      }
    } catch {
      return false
    }

    return false
  }

  async function listBrowserTabs(worktreeSelector?: string): Promise<BrowserTabInfo[]> {
    const args = ['browser', 'tab', 'list', '--worktree', worktreeSelector || 'all', '--json']
    const parsed = (await callOrcaJson(args)) as {
      result?: { tabs?: Array<Record<string, unknown>> }
    } | null
    const rawTabs = parsed?.result?.tabs ?? []
    return rawTabs
      .filter((t) => typeof t.browserPageId === 'string' && t.browserPageId.trim().length > 0)
      .map((t, idx) => ({
        browserPageId: String(t.browserPageId),
        index: typeof t.index === 'number' ? t.index : idx,
        url: typeof t.url === 'string' ? t.url : '',
        title: typeof t.title === 'string' ? t.title : '',
        active: Boolean(t.active),
        worktreeId: typeof t.worktreeId === 'string' ? t.worktreeId : undefined,
        loaded: typeof t.loaded === 'boolean' ? t.loaded : undefined
      }))
  }

  async function createBrowserTab(
    url: string,
    opts?: { worktreeSelector?: string; focus?: boolean; fallbackToActive?: boolean }
  ): Promise<{ browserPageId?: string }> {
    const buildArgs = (includeWorktree: boolean): string[] => {
      const args = ['browser', 'tab', 'create', '--url', url]
      if (includeWorktree && opts?.worktreeSelector) {
        args.push('--worktree', opts.worktreeSelector)
      }
      if (opts?.focus !== false) {
        args.push('--focus')
      }
      args.push('--json')
      return args
    }

    let parsed: { result?: { browserPageId?: unknown } } | null
    try {
      parsed = (await callOrcaJson(buildArgs(Boolean(opts?.worktreeSelector)))) as {
        result?: { browserPageId?: unknown }
      } | null
    } catch (err) {
      if (!opts?.worktreeSelector || opts.fallbackToActive === false) throw err
      // Fallback: omit --worktree so Orca opens the tab in the currently focused desktop workspace
      parsed = (await callOrcaJson(buildArgs(false))) as {
        result?: { browserPageId?: unknown }
      } | null
    }

    const pageId = parsed?.result?.browserPageId
    return {
      browserPageId: typeof pageId === 'string' && pageId.trim() ? pageId.trim() : undefined
    }
  }

  async function switchBrowserTab(
    pageId: string,
    opts?: { worktreeSelector?: string; focus?: boolean }
  ): Promise<void> {
    const args = ['browser', 'tab', 'switch', '--page', pageId]
    if (opts?.worktreeSelector) {
      args.push('--worktree', opts.worktreeSelector)
    }
    if (opts?.focus !== false) {
      args.push('--focus')
    }
    args.push('--json')
    try {
      await callOrcaJson(args)
    } catch (err) {
      if (!opts?.worktreeSelector) throw err
      const fallbackArgs = ['browser', 'tab', 'switch', '--page', pageId]
      if (opts?.focus !== false) fallbackArgs.push('--focus')
      fallbackArgs.push('--json')
      await callOrcaJson(fallbackArgs)
    }
  }

  async function navigateBrowserTab(
    pageId: string,
    url: string,
    opts?: { worktreeSelector?: string }
  ): Promise<void> {
    const args = ['browser', 'goto', '--page', pageId, '--url', url]
    if (opts?.worktreeSelector) {
      args.push('--worktree', opts.worktreeSelector)
    }
    args.push('--json')
    try {
      await callOrcaJson(args)
    } catch (err) {
      if (!opts?.worktreeSelector) throw err
      await callOrcaJson(['browser', 'goto', '--page', pageId, '--url', url, '--json'])
    }
  }

  return {
    listBots,
    listChats,
    listChatRuntimeStates,
    listAutomations,
    listWaitingBotItems,
    readChatHistory,
    openChat,
    closeChat,
    sendToNewChat,
    sendToExistingChat,
    getActiveWorktree,
    listWorktrees,
    activateWorktree,
    listBrowserTabs,
    createBrowserTab,
    switchBrowserTab,
    navigateBrowserTab
  }
}
