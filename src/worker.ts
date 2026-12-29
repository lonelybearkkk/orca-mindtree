import crypto from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { createAiAssist, type AiAssist, type AiDistillResult } from './ai.ts'
import {
  CHAT_NOT_FOUND_REASON_RE,
  createOrcaCli,
  formatWorktreeSelector,
  isPairedServerBrowserError,
  isValidChatId,
  matchChatForNode,
  normalizeChatId,
  rankLocalFallbackWorktrees,
  type ActiveWorktreeInfo,
  type CloseChatResult,
  type OrcaCli
} from './cli.ts'
import {
  buildDistillLineageContext,
  cleanAssistantMessageForDistill,
  combineDistillSourceVersion,
  computeSubtreeSourceVersion,
  filterDistillMessages,
  findCascadeDistillAncestors,
  MAX_SUBTREE_CONTEXT_PURE_PARENT_CHARS,
  MAX_SUBTREE_CONTEXT_WITH_DIALOGUE_CHARS,
  OPTION_EXTRACT_MESSAGE_MAX_CHARS
} from './core/distill.ts'
import { extractParentOptionsHeuristic } from './core/heuristics.ts'
import {
  buildDispatchPayload,
  buildFollowUpDispatchPayload,
  resolveDispatchReferenceNodes
} from './core/prompts.ts'
import {
  applyAutoDistillResult,
  applyChatStatusRefresh,
  applyManualDistillResult,
  computeChatSourceVersion,
  getAncestors,
  getSyncableNodes,
  isAutoDistillEligibleNode,
  isTerminalNodeStatus,
  markNodeDispatched,
  normalizeTreeRoles,
  updateNode
} from './core/tree.ts'
import {
  normalizeAiAssistBackend,
  normalizeUserPrefs,
  type AiAssistBackend,
  type BotChatInfo,
  type BotInfo,
  type ChatAutomationInfo,
  type ChatHistoryMessage,
  type ChatRuntimeState,
  type ExtractParentOptionsResult,
  type MindTree,
  type MindTreeSettings,
  type NodeDistillMeta,
  type OptionExtractSourceType,
  type StoredMindTreeState,
  type UserPrefs,
  type WaitingBotItemInfo
} from './core/types.ts'
import type { DispatchNodeResult } from './protocol.ts'
import './protocol.ts'
import {
  selectReusableMindTreeTab,
  startMainViewServer,
  type FullStatePayload,
  type MainViewBackend,
  type MainViewServer,
  type MainViewServerOptions
} from './server.ts'

const STORAGE_KEY = 'mindtree.state.v1'
const SERVER_BINDING_KEY = 'mindtree.serverBinding.v1'
const MINDTREE_TAB_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/mindtree(?:[/?#]|$)/
const CHAT_NOT_FOUND_ERR_RE = CHAT_NOT_FOUND_REASON_RE

function collectUsedChatIds(tree: MindTree, excludeNodeId: string): Set<string> {
  const used = new Set<string>()
  for (const n of Object.values(tree.nodes)) {
    if (n.id === excludeNodeId) continue
    if (n.chatId && isValidChatId(n.chatId)) {
      used.add(normalizeChatId(n.chatId))
    }
  }
  return used
}

function findTargetNodeRef(
  trees: readonly MindTree[],
  query: { botName: string; chatId: string; treeId?: string; nodeId?: string }
): { treeIdx: number; nodeId: string } | null {
  if (query.treeId && query.nodeId) {
    const idx = trees.findIndex((t) => t.id === query.treeId)
    if (idx >= 0 && trees[idx].nodes[query.nodeId]) {
      return { treeIdx: idx, nodeId: query.nodeId }
    }
  }

  const needle = normalizeChatId(query.chatId)
  if (!needle) return null

  for (let i = 0; i < trees.length; i += 1) {
    const tree = trees[i]
    for (const node of Object.values(tree.nodes)) {
      const nodeBot = node.botName || (node.id === tree.rootId ? tree.rootBotName : undefined)
      if (nodeBot === query.botName && node.chatId && normalizeChatId(node.chatId) === needle) {
        return { treeIdx: i, nodeId: node.id }
      }
    }
    if (
      tree.rootBotName === query.botName &&
      tree.rootChatId &&
      normalizeChatId(tree.rootChatId) === needle
    ) {
      return { treeIdx: i, nodeId: tree.rootId }
    }
  }

  return null
}

interface StoredServerBinding {
  port: number
  token: string
}

const DEFAULT_PREFS: UserPrefs = {
  viewMode: 'mindmap',
  closeChildChatOnDecide: true,
  autoCloseDefaultMigrated: true
}

export interface BackgroundSyncOptions {
  enabled?: boolean
  chattingIntervalMs?: number
  queuedIntervalMs?: number
  waitingIntervalMs?: number
}

export interface WorkerDeps {
  cli?: OrcaCli
  ai?: AiAssist
  now?: () => number
  startServer?: (backend: MainViewBackend, options?: MainViewServerOptions) => Promise<MainViewServer>
  backgroundSync?: BackgroundSyncOptions
  autoDistill?: {
    enabled?: boolean
    maxConcurrency?: number
    cascadeDebounceMs?: number
  }
}

export interface RefreshChattingResult {
  tree?: MindTree
  trees?: MindTree[]
  changedNodeIds: string[]
  waitingNodeIds: string[]
  queuedNodeIds?: string[]
  timedOutNodeIds?: string[]
  chattingNodeIds: string[]
  distillQueuedNodeIds?: string[]
  autoClosedNodeIds?: string[]
}

export interface RegisteredWorkerHandle {
  reattachExistingTabs(): Promise<number>
  ensureServerRunning(): Promise<void>
  syncAllNow(): Promise<RefreshChattingResult>
  waitForIdleDistills(): Promise<void>
  dispose(): Promise<void>
}

function normalizeStoredState(raw: unknown, defaultCloseOnDecide: boolean): StoredMindTreeState {
  if (!raw || typeof raw !== 'object') {
    return {
      version: 1,
      trees: [],
      prefs: {
        ...DEFAULT_PREFS,
        closeChildChatOnDecide: defaultCloseOnDecide,
        autoCloseDefaultMigrated: true
      }
    }
  }
  const obj = raw as Partial<StoredMindTreeState>
  const trees = Array.isArray(obj.trees) ? (obj.trees as MindTree[]).map(normalizeTreeRoles) : []
  const rawPrefs = obj.prefs && typeof obj.prefs === 'object' ? (obj.prefs as Partial<UserPrefs>) : undefined
  return {
    version: 1,
    trees: [...trees].sort((a, b) => b.updatedAt - a.updatedAt),
    prefs: normalizeUserPrefs(rawPrefs, defaultCloseOnDecide)
  }
}

async function readSettings(orca: OrcaWorkerApi): Promise<MindTreeSettings> {
  try {
    const closeChild = await orca.settings.get('closeChildChatOnDecide')
    const enableAi = await orca.settings.get('enableLocalAiAssist')
    const aiBackend = await orca.settings.get('aiAssistBackend').catch(() => 'auto')
    return {
      closeChildChatOnDecide: typeof closeChild === 'boolean' ? closeChild : true,
      enableLocalAiAssist: typeof enableAi === 'boolean' ? enableAi : true,
      aiAssistBackend: normalizeAiAssistBackend(aiBackend)
    }
  } catch {
    return {
      closeChildChatOnDecide: true,
      enableLocalAiAssist: true,
      aiAssistBackend: 'auto'
    }
  }
}

async function loadStoredState(
  orca: OrcaWorkerApi,
  settings: MindTreeSettings
): Promise<StoredMindTreeState> {
  const raw = await orca.storage.get(STORAGE_KEY)
  return normalizeStoredState(raw, settings.closeChildChatOnDecide)
}

function toCleanJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let activeWorkerHandle: RegisteredWorkerHandle | null = null

export function registerWorkerHandlers(
  orca: OrcaWorkerApi,
  deps: WorkerDeps = {}
): RegisteredWorkerHandle {
  const cli = deps.cli ?? createOrcaCli()
  const ai = deps.ai ?? createAiAssist()
  const nowFn = deps.now ?? (() => Date.now())
  const serverStarter =
    deps.startServer ?? ((b: MainViewBackend, opts?: MainViewServerOptions) => startMainViewServer(b, opts))

  let mainViewServer: MainViewServer | null = null
  let serverStartPromise: Promise<MainViewServer> | null = null
  let openMainViewQueue: Promise<unknown> = Promise.resolve()
  let statePatchQueue: Promise<unknown> = Promise.resolve()
  let lastInternalWriteAt = 0
  let disposed = false

  function serializeStatePatch<T>(fn: () => Promise<T>): Promise<T> {
    const next = statePatchQueue.then(fn, fn)
    statePatchQueue = next.catch(() => undefined)
    return next
  }

  const bgSyncEnabled = deps.backgroundSync?.enabled ?? true
  const bgChattingIntervalMs = Math.max(10, deps.backgroundSync?.chattingIntervalMs ?? 10_000)
  const bgQueuedIntervalMs = Math.max(10, deps.backgroundSync?.queuedIntervalMs ?? bgChattingIntervalMs)
  const bgWaitingIntervalMs = Math.max(10, deps.backgroundSync?.waitingIntervalMs ?? 30_000)
  const autoDistillEnabled = deps.autoDistill?.enabled ?? true
  const maxDistillConcurrency = Math.max(1, Math.min(2, deps.autoDistill?.maxConcurrency ?? 2))
  const cascadeDebounceMs = Math.max(10, deps.autoDistill?.cascadeDebounceMs ?? 1_200)
  let bgSyncTimer: ReturnType<typeof setTimeout> | null = null
  let bgSyncCurrentIntervalMs: number | null = null
  let activeAllRefresh: Promise<RefreshChattingResult> | null = null

  interface AutoDistillTask {
    treeId: string
    nodeId: string
    chatSourceVersion: string
    subtreeSourceVersion: string
    combinedVersion: string
    trigger: 'chat' | 'cascade'
  }

  interface PendingCascadeBatch {
    timer: ReturnType<typeof setTimeout>
    /** Maps ancestorId -> its pre-burst subtreeSourceVersion baseline */
    baselines: Map<string, string>
  }

  const distillKey = (treeId: string, nodeId: string): string => `${treeId}::${nodeId}`
  const inFlightDistillVersions = new Map<string, string>()
  const runningDistillKeys = new Set<string>()
  const failedDistillVersions = new Map<string, string>()
  const pendingCascades = new Map<string, PendingCascadeBatch>()
  const distillQueue: AutoDistillTask[] = []
  let runningDistillCount = 0
  const idleDistillWaiters: Array<() => void> = []

  function clearAllPendingCascades(): void {
    for (const batch of pendingCascades.values()) {
      clearTimeout(batch.timer)
    }
    pendingCascades.clear()
  }

  function resolveIdleDistillWaitersIfDone(): void {
    if (runningDistillCount === 0 && distillQueue.length === 0 && idleDistillWaiters.length > 0) {
      const waiters = idleDistillWaiters.splice(0, idleDistillWaiters.length)
      for (const resolve of waiters) resolve()
    }
  }

  function waitForIdleDistills(): Promise<void> {
    if (runningDistillCount === 0 && distillQueue.length === 0) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      idleDistillWaiters.push(resolve)
    })
  }

  async function readHistorySilently(
    chatId: string | undefined,
    nodeTitle: string
  ): Promise<{ messages?: ChatHistoryMessage[]; limited: boolean }> {
    if (!chatId || !isValidChatId(chatId) || !cli.readChatHistory) {
      return { limited: false }
    }
    try {
      const history = await cli.readChatHistory(chatId, {
        limit: 100,
        maxChars: Number.POSITIVE_INFINITY
      })
      return { messages: history.messages, limited: history.limited }
    } catch (err) {
      if (!disposed) {
        orca.log(
          `静默读取分叉「${nodeTitle}」对话历史失败，降级使用最新回复：${err instanceof Error ? err.message : String(err)}`
        )
      }
      return { limited: false }
    }
  }

  /**
   * Single unified distillation pipeline shared by BOTH background auto-distill (chat & cascade)
   * and user-triggered manual distill (`✨ 提炼定论` / `POST /api/distill`).
   * Strictly reads ONLY the target node's own chat history (zero N+1 child history reads) and
   * builds the in-memory 1A + 2B + 3A lineage snapshot from persisted `MindTree` fields.
   */
  async function runUnifiedDistill(params: {
    tree: MindTree
    nodeId: string
    nodeTitle: string
    nodePrompt?: string
    chatId?: string
    lastSaid: string
    previousConclusion?: string
    enableAi: boolean
    aiBackend?: AiAssistBackend
    allowHeuristicFallback: boolean
    shouldAbort?: () => boolean
  }): Promise<AiDistillResult | null> {
    const { messages, limited } = await readHistorySilently(params.chatId, params.nodeTitle)
    if (disposed || params.shouldAbort?.()) {
      return null
    }

    const cleanedMessages = filterDistillMessages(messages, Number.POSITIVE_INFINITY)
    const cleanedLastSaid = cleanAssistantMessageForDistill(params.lastSaid)
    const hasOwnDialogue = cleanedMessages.length > 0 || cleanedLastSaid.length >= 6
    const lineage = buildDistillLineageContext(params.tree, params.nodeId, {
      subtreeBudgetChars: hasOwnDialogue
        ? MAX_SUBTREE_CONTEXT_WITH_DIALOGUE_CHARS
        : MAX_SUBTREE_CONTEXT_PURE_PARENT_CHARS
    })

    return ai.distillConclusion({
      nodeTitle: params.nodeTitle,
      nodePrompt: params.nodePrompt,
      lastSaid: params.lastSaid.trim(),
      messages,
      limited,
      previousConclusion: params.previousConclusion,
      lineage,
      enableAi: params.enableAi,
      backend: params.aiBackend,
      allowHeuristicFallback: params.allowHeuristicFallback
    })
  }

  async function runAutoDistillTask(task: AutoDistillTask): Promise<void> {
    const key = distillKey(task.treeId, task.nodeId)
    if (disposed) return

    try {
      const settings = await readSettings(orca)
      const state = await loadStoredState(orca, settings)
      if (disposed) return

      const tree = state.trees.find((t) => t.id === task.treeId)
      const node = tree?.nodes[task.nodeId]
      const clearStaleDistilling = async (): Promise<void> => {
        await serializeStatePatch(async () => {
          if (disposed) return
          const curSettings = await readSettings(orca)
          const curState = await loadStoredState(orca, curSettings)
          const idx = curState.trees.findIndex((t) => t.id === task.treeId)
          if (idx < 0) return
          const curTree = curState.trees[idx]
          const curNode = curTree.nodes[task.nodeId]
          if (!curNode || curNode.distillMeta?.status !== 'distilling') return
          const now = nowFn()
          const nextTrees = [...curState.trees]
          nextTrees[idx] = updateNode(
            curTree,
            task.nodeId,
            {
              distillMeta: {
                ...curNode.distillMeta,
                status: 'idle',
                updatedAt: now
              }
            },
            now
          )
          await saveFullState(nextTrees, curState.prefs, { skipCascadeDiff: true })
        })
      }

      if (!tree || !node || !isAutoDistillEligibleNode(tree, node)) {
        await clearStaleDistilling()
        return
      }

      if (inFlightDistillVersions.get(key) !== task.combinedVersion) {
        return
      }

      const effectiveChatId =
        node.chatId && isValidChatId(node.chatId)
          ? normalizeChatId(node.chatId)
          : node.id === tree.rootId && tree.rootChatId && isValidChatId(tree.rootChatId)
            ? normalizeChatId(tree.rootChatId)
            : undefined
      const liveSubtreeVersion = computeSubtreeSourceVersion(tree, task.nodeId)
      const hasAnyInput =
        Boolean(effectiveChatId) || Boolean(node.lastSaid?.trim()) || Boolean(liveSubtreeVersion)
      if (!hasAnyInput) {
        await clearStaleDistilling()
        return
      }

      const currentConclusion = node.conclusion.trim()
      const lastAuto = node.distillMeta?.lastAutoText?.trim() ?? ''
      const hasExistingConclusion = currentConclusion.length > 0
      const isUserEdited = hasExistingConclusion && currentConclusion !== lastAuto
      const allowHeuristicFallback =
        task.trigger === 'cascade'
          ? !hasExistingConclusion || !settings.enableLocalAiAssist || !isUserEdited
          : !hasExistingConclusion || !settings.enableLocalAiAssist

      const distilled = await runUnifiedDistill({
        tree,
        nodeId: task.nodeId,
        nodeTitle: node.title,
        nodePrompt: node.prompt,
        chatId: effectiveChatId,
        lastSaid: node.lastSaid ?? '',
        previousConclusion: currentConclusion || undefined,
        enableAi: settings.enableLocalAiAssist,
        aiBackend: settings.aiAssistBackend,
        allowHeuristicFallback,
        shouldAbort: () => inFlightDistillVersions.get(key) !== task.combinedVersion
      })

      if (!distilled || disposed || inFlightDistillVersions.get(key) !== task.combinedVersion) {
        return
      }

      // Reload fresh state inside serialized patch lock so concurrent auto-close / auto-distill writes never clobber each other
      await serializeStatePatch(async () => {
        if (disposed) return
        const latestSettings = await readSettings(orca)
        const latestState = await loadStoredState(orca, latestSettings)
        if (disposed) return

        const latestIdx = latestState.trees.findIndex((t) => t.id === task.treeId)
        if (latestIdx < 0) return
        const latestTree = latestState.trees[latestIdx]
        const latestNode = latestTree.nodes[task.nodeId]
        if (!latestNode) return

        const now = nowFn()

        // Guard: node was locked/rejected/resumed chatting while we were distilling
        if (!isAutoDistillEligibleNode(latestTree, latestNode)) {
          if (latestNode.distillMeta?.status === 'distilling') {
            const nextTrees = [...latestState.trees]
            nextTrees[latestIdx] = updateNode(
              latestTree,
              task.nodeId,
              {
                distillMeta: {
                  ...latestNode.distillMeta,
                  status: 'idle',
                  updatedAt: now
                }
              },
              now
            )
            await saveFullState(nextTrees, latestState.prefs, { skipCascadeDiff: true })
          }
          return
        }

        // Guard: subtree changed again while we were distilling -> drop stale result
        const postSubtreeVersion = computeSubtreeSourceVersion(latestTree, task.nodeId)
        if (postSubtreeVersion !== liveSubtreeVersion) {
          const hasQueuedFollowup = distillQueue.some(
            (item) => item.treeId === task.treeId && item.nodeId === task.nodeId
          )
          if (!hasQueuedFollowup && latestNode.distillMeta?.status === 'distilling') {
            const nextTrees = [...latestState.trees]
            nextTrees[latestIdx] = updateNode(
              latestTree,
              task.nodeId,
              {
                distillMeta: {
                  ...latestNode.distillMeta,
                  status: 'idle',
                  updatedAt: now
                }
              },
              now
            )
            await saveFullState(nextTrees, latestState.prefs, { skipCascadeDiff: true })
          }
          return
        }

        // Guard: user manually distilled or newer turn already settled this exact version
        const metaChat = latestNode.distillMeta?.sourceVersion ?? ''
        const metaSubtree = latestNode.distillMeta?.subtreeSourceVersion ?? ''
        if (
          latestNode.distillMeta?.status === 'idle' &&
          (!task.chatSourceVersion || metaChat === task.chatSourceVersion) &&
          metaSubtree === liveSubtreeVersion
        ) {
          return
        }
        const latestLiveChatVersion = computeChatSourceVersion({
          lastActivityAt: latestNode.lastActivityAt ?? 0,
          lastSaid: latestNode.lastSaid
        })
        if (
          inFlightDistillVersions.get(key) !== task.combinedVersion ||
          (task.chatSourceVersion &&
            latestNode.distillMeta?.sourceVersion &&
            latestNode.distillMeta.sourceVersion !== task.chatSourceVersion &&
            latestNode.distillMeta.sourceVersion === latestLiveChatVersion)
        ) {
          return
        }

        const cleanConclusion = distilled.conclusion.trim()
        if (!cleanConclusion) {
          // AI unavailable/timed out while node already has content: NEVER overwrite old conclusion
          failedDistillVersions.set(key, task.combinedVersion)
          const reason = distilled.error || '自动提炼暂不可用，已保留原核心记录'
          orca.log(`分叉「${latestNode.title}」自动提炼跳过覆盖：${reason}`)
          const nextMeta: NodeDistillMeta = {
            ...(latestNode.distillMeta ?? {}),
            status: 'error',
            updatedAt: now,
            errorMessage: reason
          }
          const nextTrees = [...latestState.trees]
          nextTrees[latestIdx] = updateNode(latestTree, task.nodeId, { distillMeta: nextMeta }, now)
          await saveFullState(nextTrees, latestState.prefs, { skipCascadeDiff: true })
          return
        }

        failedDistillVersions.delete(key)
        const applied = applyAutoDistillResult(latestTree, task.nodeId, {
          conclusion: cleanConclusion,
          sourceVersion: task.chatSourceVersion || undefined,
          subtreeSourceVersion: liveSubtreeVersion,
          now
        })
        if (applied.tree !== latestTree) {
          const nextTrees = [...latestState.trees]
          nextTrees[latestIdx] = applied.tree
          await saveFullState(nextTrees, latestState.prefs, { skipCascadeDiff: true })
          const sourceLabel =
            distilled.source === 'ai' && distilled.backendUsed
              ? `ai:${distilled.backendUsed}`
              : distilled.source
          const fallbackHint =
            distilled.source === 'heuristic' && distilled.aiFailed && distilled.error
              ? `（AI 不可用已降级本地兜底：${distilled.error}）`
              : `（${sourceLabel}）`
          orca.log(
            applied.applied === 'pending'
              ? `节点「${latestNode.title}」已提炼出新版核心记录（检测到手改，已暂存待确认）`
              : `节点「${latestNode.title}」已自动合并更新核心记录${fallbackHint}`
          )
        }
      })
    } catch (err) {
      if (!disposed) {
        failedDistillVersions.set(key, task.combinedVersion)
        orca.log(
          `后台自动提炼节点失败（${task.nodeId}）：${err instanceof Error ? err.message : String(err)}`
        )
        try {
          await serializeStatePatch(async () => {
            if (disposed) return
            const latestSettings = await readSettings(orca)
            const latestState = await loadStoredState(orca, latestSettings)
            const idx = latestState.trees.findIndex((t) => t.id === task.treeId)
            if (idx >= 0) {
              const node = latestState.trees[idx].nodes[task.nodeId]
              if (node && node.distillMeta?.status === 'distilling') {
                const now = nowFn()
                const nextTrees = [...latestState.trees]
                nextTrees[idx] = updateNode(
                  latestState.trees[idx],
                  task.nodeId,
                  {
                    distillMeta: {
                      ...node.distillMeta,
                      status: 'error',
                      updatedAt: now,
                      errorMessage: err instanceof Error ? err.message : String(err)
                    }
                  },
                  now
                )
                await saveFullState(nextTrees, latestState.prefs, { skipCascadeDiff: true })
              }
            }
          })
        } catch {
          // ignore secondary persistence error
        }
      }
    } finally {
      runningDistillKeys.delete(key)
      const stillQueued = distillQueue.some(
        (item) => item.treeId === task.treeId && item.nodeId === task.nodeId
      )
      if (!stillQueued && inFlightDistillVersions.get(key) === task.combinedVersion) {
        inFlightDistillVersions.delete(key)
      }
      runningDistillCount = Math.max(0, runningDistillCount - 1)
      drainDistillQueue()
      resolveIdleDistillWaitersIfDone()
    }
  }

  function drainDistillQueue(): void {
    if (disposed) {
      distillQueue.length = 0
      inFlightDistillVersions.clear()
      runningDistillKeys.clear()
      resolveIdleDistillWaitersIfDone()
      return
    }
    while (runningDistillCount < maxDistillConcurrency && distillQueue.length > 0) {
      const nextIdx = distillQueue.findIndex(
        (item) => !runningDistillKeys.has(distillKey(item.treeId, item.nodeId))
      )
      if (nextIdx < 0) break
      const [next] = distillQueue.splice(nextIdx, 1)
      const nextKey = distillKey(next.treeId, next.nodeId)
      runningDistillKeys.add(nextKey)
      runningDistillCount += 1
      void runAutoDistillTask(next)
    }
  }

  function enqueueAutoDistill(task: AutoDistillTask): boolean {
    if (!autoDistillEnabled || disposed) return false
    const key = distillKey(task.treeId, task.nodeId)
    if (inFlightDistillVersions.get(key) === task.combinedVersion) {
      return false
    }
    if (failedDistillVersions.get(key) === task.combinedVersion) {
      return false
    }

    inFlightDistillVersions.set(key, task.combinedVersion)
    const existingIdx = distillQueue.findIndex(
      (q) => q.treeId === task.treeId && q.nodeId === task.nodeId
    )
    if (existingIdx >= 0) {
      distillQueue[existingIdx] = task
    } else {
      distillQueue.push(task)
    }
    drainDistillQueue()
    return true
  }

  async function flushCascadeBatch(
    treeId: string,
    baselines: ReadonlyMap<string, string>
  ): Promise<void> {
    if (!autoDistillEnabled || disposed || baselines.size === 0) return
    try {
      const tasksToEnqueue = await serializeStatePatch(async (): Promise<AutoDistillTask[]> => {
        if (disposed) return []
        const settings = await readSettings(orca)
        const state = await loadStoredState(orca, settings)
        if (disposed) return []

        const idx = state.trees.findIndex((t) => t.id === treeId)
        if (idx < 0) return []
        const origTree = state.trees[idx]
        let stagedTree = origTree
        const now = nowFn()

        // Sort affected ancestors strictly bottom-up (deepest first, root last)
        const sortedEntries = Array.from(baselines.entries())
          .filter(([nodeId]) => Boolean(origTree.nodes[nodeId]))
          .sort(
            ([idA], [idB]) =>
              getAncestors(origTree, idB).length - getAncestors(origTree, idA).length
          )

        const pendingTasks: AutoDistillTask[] = []

        for (const [nodeId, burstBaseline] of sortedEntries) {
          const node = stagedTree.nodes[nodeId]
          if (!node || !isAutoDistillEligibleNode(stagedTree, node)) continue

          const liveSubtreeVer = computeSubtreeSourceVersion(stagedTree, nodeId)
          if (liveSubtreeVer === burstBaseline) continue
          if (
            node.distillMeta?.subtreeSourceVersion !== undefined &&
            node.distillMeta.subtreeSourceVersion === liveSubtreeVer
          ) {
            continue
          }

          const boundChatId =
            node.chatId || (node.id === stagedTree.rootId ? stagedTree.rootChatId : undefined)
          const hasOwnInput =
            Boolean(boundChatId && isValidChatId(boundChatId)) || Boolean(node.lastSaid?.trim())
          if (!hasOwnInput && !liveSubtreeVer) {
            // Pure parent whose last 2B descendant was unlocked: skip rather than overwriting with empty text
            continue
          }

          const chatVer = node.distillMeta?.sourceVersion ?? ''
          const combinedVersion = combineDistillSourceVersion(chatVer, liveSubtreeVer)
          if (!combinedVersion) continue

          const key = distillKey(stagedTree.id, nodeId)
          if (
            inFlightDistillVersions.get(key) === combinedVersion ||
            failedDistillVersions.get(key) === combinedVersion
          ) {
            continue
          }

          const stagedMeta: NodeDistillMeta = {
            ...(node.distillMeta ?? {}),
            status: 'distilling',
            updatedAt: now
          }
          delete stagedMeta.errorMessage
          stagedTree = {
            ...stagedTree,
            nodes: {
              ...stagedTree.nodes,
              [nodeId]: {
                ...node,
                distillMeta: stagedMeta
              }
            }
          }
          pendingTasks.push({
            treeId: stagedTree.id,
            nodeId,
            chatSourceVersion: chatVer,
            subtreeSourceVersion: liveSubtreeVer,
            combinedVersion,
            trigger: 'cascade'
          })
        }

        if (pendingTasks.length === 0) return []

        if (stagedTree !== origTree) {
          const nextTrees = [...state.trees]
          nextTrees[idx] = stagedTree
          await saveFullState(nextTrees, state.prefs, { skipCascadeDiff: true })
        }

        return pendingTasks
      })

      for (const task of tasksToEnqueue) {
        enqueueAutoDistill(task)
      }
    } catch (err) {
      if (!disposed) {
        orca.log(
          `级联自动提炼父节点失败（${treeId}）：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  }

  function scheduleCascadeDistill(
    treeId: string,
    prevTree: MindTree,
    ancestorIds: readonly string[]
  ): void {
    if (!autoDistillEnabled || disposed || ancestorIds.length === 0) return

    let batch = pendingCascades.get(treeId)
    if (batch) {
      clearTimeout(batch.timer)
    } else {
      batch = {
        timer: setTimeout(() => undefined, 0),
        baselines: new Map()
      }
      clearTimeout(batch.timer)
      pendingCascades.set(treeId, batch)
    }

    for (const ancestorId of ancestorIds) {
      if (!batch.baselines.has(ancestorId)) {
        const baseVer = prevTree.nodes[ancestorId]
          ? computeSubtreeSourceVersion(prevTree, ancestorId)
          : ''
        batch.baselines.set(ancestorId, baseVer)
      }
    }

    const activeBatch = batch
    activeBatch.timer = setTimeout(() => {
      if (pendingCascades.get(treeId) === activeBatch) {
        pendingCascades.delete(treeId)
      }
      void flushCascadeBatch(treeId, activeBatch.baselines)
    }, cascadeDebounceMs)
    activeBatch.timer.unref?.()
  }

  function clearBackgroundSyncTimer(): void {
    if (bgSyncTimer !== null) {
      clearTimeout(bgSyncTimer)
      bgSyncTimer = null
    }
    bgSyncCurrentIntervalMs = null
  }

  function computeNextSyncIntervalMs(trees: readonly MindTree[]): number | null {
    let hasQueued = false
    let hasWaiting = false
    for (const tree of trees) {
      for (const node of getSyncableNodes(tree)) {
        if (node.status === 'chatting') return bgChattingIntervalMs
        if (node.status === 'queued') hasQueued = true
        if (node.status === 'waiting') hasWaiting = true
      }
    }
    if (hasQueued) return bgQueuedIntervalMs
    return hasWaiting ? bgWaitingIntervalMs : null
  }

  function scheduleBackgroundSync(trees: readonly MindTree[]): void {
    if (!bgSyncEnabled || disposed) return
    const nextInterval = computeNextSyncIntervalMs(trees)
    if (nextInterval === null) {
      clearBackgroundSyncTimer()
      return
    }
    if (bgSyncTimer !== null && bgSyncCurrentIntervalMs === nextInterval) {
      return
    }
    clearBackgroundSyncTimer()
    bgSyncCurrentIntervalMs = nextInterval
    bgSyncTimer = setTimeout(() => {
      bgSyncTimer = null
      bgSyncCurrentIntervalMs = null
      if (disposed) return
      void refreshChatting()
        .catch((err) => {
          if (!disposed) {
            orca.log(`后台同步节点状态失败：${err instanceof Error ? err.message : String(err)}`)
          }
        })
        .finally(() => {
          if (disposed) return
          void loadFullState()
            .then((latest) => {
              if (!disposed) scheduleBackgroundSync(latest.trees)
            })
            .catch(() => undefined)
        })
    }, nextInterval)
    bgSyncTimer.unref?.()
  }

  async function safeListChatRuntimeStates(): Promise<Record<string, ChatRuntimeState>> {
    if (!cli.listChatRuntimeStates) return {}
    try {
      return await cli.listChatRuntimeStates()
    } catch (err) {
      if (!disposed) {
        orca.log(
          `读取 worktree 运行态失败，降级为仅依据聊窗快照判定：${err instanceof Error ? err.message : String(err)}`
        )
      }
      return {}
    }
  }

  async function safeListAutomations(): Promise<ChatAutomationInfo[]> {
    if (!cli.listAutomations) return []
    try {
      return await cli.listAutomations()
    } catch (err) {
      if (!disposed) {
        orca.log(
          `读取 Orca 自动化列表失败，降级忽略定时接力信号：${err instanceof Error ? err.message : String(err)}`
        )
      }
      return []
    }
  }

  async function safeListWaitingBotItems(botName: string): Promise<WaitingBotItemInfo[]> {
    if (!cli.listWaitingBotItems) return []
    try {
      return await cli.listWaitingBotItems(botName)
    } catch (err) {
      if (!disposed) {
        orca.log(
          `读取 ${botName} 等待事项失败，降级忽略 item waiting 信号：${err instanceof Error ? err.message : String(err)}`
        )
      }
      return []
    }
  }

  async function loadFullState(): Promise<FullStatePayload> {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    scheduleBackgroundSync(state.trees)
    return toCleanJson({
      trees: state.trees,
      prefs: state.prefs,
      settings
    })
  }

  async function saveFullState(
    trees: MindTree[],
    prefs: UserPrefs,
    options?: { skipCascadeDiff?: boolean }
  ): Promise<FullStatePayload> {
    const settings = await readSettings(orca)
    const shouldDiffCascade = autoDistillEnabled && !disposed && !options?.skipCascadeDiff
    let prevTreesById: Map<string, MindTree> | null = null
    if (shouldDiffCascade) {
      try {
        const prevState = await loadStoredState(orca, settings)
        prevTreesById = new Map(prevState.trees.map((t) => [t.id, t]))
      } catch {
        prevTreesById = null
      }
    }

    const normalizedPrefs: UserPrefs = {
      viewMode: prefs.viewMode === 'outline' ? 'outline' : 'mindmap',
      closeChildChatOnDecide:
        typeof prefs.closeChildChatOnDecide === 'boolean'
          ? prefs.closeChildChatOnDecide
          : settings.closeChildChatOnDecide,
      autoCloseDefaultMigrated: true,
      ...(typeof prefs.activeTreeId === 'string' ? { activeTreeId: prefs.activeTreeId } : {})
    }
    const sorted: StoredMindTreeState = toCleanJson({
      version: 1,
      trees: [...trees].map(normalizeTreeRoles).sort((a, b) => b.updatedAt - a.updatedAt),
      prefs: normalizedPrefs
    })
    if (disposed) {
      return { trees: sorted.trees, prefs: sorted.prefs, settings }
    }
    lastInternalWriteAt = Date.now()
    await orca.storage.set(STORAGE_KEY, sorted as unknown as Parameters<typeof orca.storage.set>[1])

    const fullPayload: FullStatePayload = {
      trees: sorted.trees,
      prefs: sorted.prefs,
      settings
    }

    const eventPayload: { activeTreeId?: string; updatedAt: number } = { updatedAt: nowFn() }
    if (sorted.prefs.activeTreeId) {
      eventPayload.activeTreeId = sorted.prefs.activeTreeId
    }
    orca.panels.post('mindtree.stateChanged', eventPayload)
    mainViewServer?.broadcastState(fullPayload)
    scheduleBackgroundSync(sorted.trees)

    if (prevTreesById && prevTreesById.size > 0) {
      for (const nextTree of sorted.trees) {
        const prevTree = prevTreesById.get(nextTree.id)
        if (!prevTree) continue
        const affectedAncestors = findCascadeDistillAncestors(prevTree, nextTree)
        if (affectedAncestors.length > 0) {
          scheduleCascadeDistill(nextTree.id, prevTree, affectedAncestors)
        }
      }
    }

    return fullPayload
  }

  interface HealCandidate {
    state: StoredMindTreeState
    treeIdx: number
    nodeId: string
    matched: BotChatInfo
  }

  async function findHealCandidate(query: {
    botName: string
    chatId: string
    treeId?: string
    nodeId?: string
  }): Promise<HealCandidate | null> {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const ref = findTargetNodeRef(state.trees, query)
    if (!ref) return null

    const chats = await cli.listChats(query.botName, true)
    const tree = state.trees[ref.treeIdx]
    const node = tree.nodes[ref.nodeId]
    if (!node) return null

    const matched = matchChatForNode({
      node,
      tree,
      chats,
      usedChatIds: collectUsedChatIds(tree, node.id)
    })
    if (!matched || !isValidChatId(matched.id)) return null

    return { state, treeIdx: ref.treeIdx, nodeId: ref.nodeId, matched }
  }

  async function persistHealedNodeChat(
    candidate: HealCandidate,
    options?: { markOpen?: boolean; markClosed?: boolean }
  ): Promise<MindTree> {
    const tree = candidate.state.trees[candidate.treeIdx]
    const node = tree.nodes[candidate.nodeId]
    const oldChatId = node?.chatId
    const chatClosed = options?.markOpen
      ? false
      : options?.markClosed !== undefined
        ? options.markClosed
        : Boolean(candidate.matched.closed)

    const now = nowFn()
    let updatedTree = updateNode(
      tree,
      candidate.nodeId,
      {
        chatId: candidate.matched.id,
        chatTitle: candidate.matched.title || node?.chatTitle,
        chatClosed
      },
      now
    )

    const botName = node?.botName || (candidate.nodeId === tree.rootId ? tree.rootBotName : undefined)
    if (botName) {
      const [runtimeMap, automations, waitingItems] = await Promise.all([
        safeListChatRuntimeStates(),
        safeListAutomations(),
        safeListWaitingBotItems(botName)
      ])
      const refreshed = applyChatStatusRefresh(
        updatedTree,
        { [botName]: [candidate.matched] },
        now,
        runtimeMap,
        { automations, waitingItemsByBot: { [botName]: waitingItems } }
      )
      updatedTree = refreshed.tree
      if (options?.markOpen || options?.markClosed !== undefined) {
        updatedTree = updateNode(updatedTree, candidate.nodeId, { chatClosed }, now)
      }
    }

    const nextTrees = [...candidate.state.trees]
    nextTrees[candidate.treeIdx] = updatedTree
    await saveFullState(nextTrees, candidate.state.prefs)
    orca.log(
      `已自愈节点「${node?.title ?? candidate.nodeId}」的聊窗 ID：${oldChatId ?? '无'} -> ${candidate.matched.id}`
    )
    return updatedTree
  }

  async function clearNodeChatClosedIfNeeded(query: {
    botName: string
    chatId: string
    treeId?: string
    nodeId?: string
  }): Promise<boolean> {
    if (disposed) return false
    return serializeStatePatch(async () => {
      if (disposed) return false
      try {
        const settings = await readSettings(orca)
        const state = await loadStoredState(orca, settings)
        if (disposed) return false
        const ref = findTargetNodeRef(state.trees, query)
        if (!ref) return false
        const tree = state.trees[ref.treeIdx]
        const node = tree.nodes[ref.nodeId]
        if (!node || node.chatClosed !== true) return false
        const nextTrees = [...state.trees]
        nextTrees[ref.treeIdx] = updateNode(tree, ref.nodeId, { chatClosed: false }, nowFn())
        await saveFullState(nextTrees, state.prefs, { skipCascadeDiff: true })
        return true
      } catch {
        return false
      }
    })
  }

  async function openChatWithHeal(
    botName: string,
    chatId: string,
    focus = true,
    context?: { treeId?: string; nodeId?: string }
  ): Promise<{ chatId: string; healed: boolean; stateUpdated?: boolean }> {
    if (!isValidChatId(chatId)) {
      const candidate = await findHealCandidate({
        botName,
        chatId,
        treeId: context?.treeId,
        nodeId: context?.nodeId
      })
      if (!candidate) {
        throw new Error(
          `该节点记录的聊窗 ID（${chatId}）不是有效聊窗，且未在「${botName}」的历史聊窗中匹配到原聊窗。`
        )
      }
      await cli.openChat(botName, candidate.matched.id, focus)
      await persistHealedNodeChat(candidate, { markOpen: true })
      return { chatId: candidate.matched.id, healed: true, stateUpdated: true }
    }

    const cleanId = normalizeChatId(chatId)
    try {
      await cli.openChat(botName, cleanId, focus)
      const stateUpdated = await clearNodeChatClosedIfNeeded({
        botName,
        chatId: cleanId,
        treeId: context?.treeId,
        nodeId: context?.nodeId
      })
      return { chatId: cleanId, healed: false, ...(stateUpdated ? { stateUpdated: true } : {}) }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (CHAT_NOT_FOUND_ERR_RE.test(msg)) {
        const candidate = await findHealCandidate({
          botName,
          chatId: cleanId,
          treeId: context?.treeId,
          nodeId: context?.nodeId
        })
        if (candidate && candidate.matched.id !== cleanId) {
          await cli.openChat(botName, candidate.matched.id, focus)
          await persistHealedNodeChat(candidate, { markOpen: true })
          return { chatId: candidate.matched.id, healed: true, stateUpdated: true }
        }
      }
      throw err
    }
  }

  async function closeChatWithHeal(
    botName: string,
    chatId: string,
    context?: { treeId?: string; nodeId?: string }
  ): Promise<CloseChatResult & { chatId?: string }> {
    const closeCandidate = async (
      candidate: HealCandidate
    ): Promise<CloseChatResult & { chatId: string }> => {
      if (candidate.matched.closed) {
        await persistHealedNodeChat(candidate, { markClosed: true })
        return { closed: true, alreadyClosed: true, chatId: candidate.matched.id }
      }
      const res = await cli.closeChat(botName, candidate.matched.id)
      await persistHealedNodeChat(candidate, { markClosed: res.closed })
      return { ...res, chatId: candidate.matched.id }
    }

    if (!isValidChatId(chatId)) {
      const candidate = await findHealCandidate({
        botName,
        chatId,
        treeId: context?.treeId,
        nodeId: context?.nodeId
      })
      if (!candidate) {
        throw new Error(
          `该节点记录的聊窗 ID（${chatId}）不是有效聊窗，且未在「${botName}」的历史聊窗中匹配到原聊窗。`
        )
      }
      return closeCandidate(candidate)
    }

    const cleanId = normalizeChatId(chatId)
    try {
      return await cli.closeChat(botName, cleanId)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (CHAT_NOT_FOUND_ERR_RE.test(msg)) {
        const candidate = await findHealCandidate({
          botName,
          chatId: cleanId,
          treeId: context?.treeId,
          nodeId: context?.nodeId
        })
        if (candidate && candidate.matched.id !== cleanId) {
          return closeCandidate(candidate)
        }
      }
      throw err
    }
  }

  async function splitBranches(treeId: string, sourceText?: string) {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const tree = state.trees.find((t) => t.id === treeId)
    if (!tree) {
      throw new Error('找不到对应的决策树，请刷新后重试。')
    }

    let textToAnalyze = sourceText?.trim() ?? ''
    if (!textToAnalyze && tree.rootChatId && tree.rootBotName) {
      try {
        const chats = await cli.listChats(tree.rootBotName, true)
        const cleanRootChatId = isValidChatId(tree.rootChatId)
          ? normalizeChatId(tree.rootChatId)
          : undefined
        let matched = cleanRootChatId ? chats.find((c) => c.id === cleanRootChatId) : undefined
        if (!matched && !cleanRootChatId && tree.nodes[tree.rootId]) {
          matched = matchChatForNode({
            node: tree.nodes[tree.rootId],
            tree,
            chats,
            usedChatIds: collectUsedChatIds(tree, tree.rootId)
          })
        }
        if (matched?.lastSaid?.trim()) {
          textToAnalyze = matched.lastSaid.trim()
        }
      } catch (err) {
        orca.log(
          `读取主会话最新回复失败，将使用缓存文本：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
    if (!textToAnalyze) {
      const rootNode = tree.nodes[tree.rootId]
      textToAnalyze = rootNode?.lastSaid?.trim() || rootNode?.conclusion?.trim() || tree.title
    }

    const result = await ai.splitFirstLevel({
      rootTitle: tree.title,
      sourceText: textToAnalyze,
      enableAi: settings.enableLocalAiAssist,
      backend: settings.aiAssistBackend
    })

    return toCleanJson({
      candidates: result.candidates,
      source: result.source,
      ...(result.backendUsed ? { backendUsed: result.backendUsed } : {}),
      contextPreview: textToAnalyze.slice(0, 320)
    })
  }

  const OPTION_CACHE_TTL_MS = 5 * 60_000
  const OPTION_CACHE_MAX_ENTRIES = 60
  const parentOptionsCache = new Map<
    string,
    { expiresAt: number; result: ExtractParentOptionsResult }
  >()
  const botDispatchQueues = new Map<string, Promise<unknown>>()

  function enqueueForBot<T>(botName: string, task: () => Promise<T>): Promise<T> {
    const prev = botDispatchQueues.get(botName) ?? Promise.resolve()
    const next = prev.then(task, task)
    const cleanup = next.finally(() => {
      if (botDispatchQueues.get(botName) === cleanup) {
        botDispatchQueues.delete(botName)
      }
    })
    botDispatchQueues.set(botName, cleanup)
    return next
  }

  async function extractParentOptions(input: {
    treeId: string
    parentId: string
    customText?: string
    mode?: 'auto' | 'heuristic'
  }): Promise<ExtractParentOptionsResult> {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const tree = state.trees.find((t) => t.id === input.treeId)
    if (!tree) {
      throw new Error('找不到对应的决策树，请刷新后重试。')
    }
    const parent = tree.nodes[input.parentId]
    if (!parent) {
      throw new Error('找不到指定的父节点，请刷新后重试。')
    }

    const mode: 'auto' | 'heuristic' = input.mode === 'heuristic' ? 'heuristic' : 'auto'
    const customTrimmed = input.customText?.trim() ?? ''

    let sourceText = ''
    let sourceType: OptionExtractSourceType = 'empty'

    if (customTrimmed) {
      sourceText = customTrimmed
      sourceType = 'custom'
    } else {
      const boundBotName =
        parent.botName || (parent.id === tree.rootId ? tree.rootBotName : undefined)
      const boundChatId =
        parent.chatId || (parent.id === tree.rootId ? tree.rootChatId : undefined)

      let effectiveChatId =
        boundChatId && isValidChatId(boundChatId) ? normalizeChatId(boundChatId) : undefined
      let liveMatchedChat: BotChatInfo | undefined

      if (!effectiveChatId && boundBotName && boundChatId) {
        try {
          const chats = await cli.listChats(boundBotName, true)
          liveMatchedChat = matchChatForNode({
            node: parent,
            tree,
            chats,
            usedChatIds: collectUsedChatIds(tree, parent.id)
          })
          if (liveMatchedChat && isValidChatId(liveMatchedChat.id)) {
            effectiveChatId = liveMatchedChat.id
          }
        } catch {
          // ignore lookup failure, proceed to fallbacks
        }
      }

      // Priority 1: Live chat history (relaxed 8000-char per-message budget so middle options are never truncated)
      if (effectiveChatId && cli.readChatHistory) {
        try {
          const history = await cli.readChatHistory(effectiveChatId, {
            limit: 20,
            maxChars: OPTION_EXTRACT_MESSAGE_MAX_CHARS
          })
          for (let i = history.messages.length - 1; i >= 0; i -= 1) {
            const msg = history.messages[i]
            if (msg.role !== 'assistant') continue
            const cleaned = cleanAssistantMessageForDistill(msg.text)
            if (cleaned.length >= 6) {
              sourceText = cleaned
              sourceType = 'history'
              break
            }
          }
        } catch (err) {
          if (!disposed) {
            orca.log(
              `提取父节点「${parent.title}」选项时读取聊窗历史失败，降级使用最新回复：${err instanceof Error ? err.message : String(err)}`
            )
          }
        }
      }

      // Priority 2: Live listChats lastSaid
      if (!sourceText && boundBotName && boundChatId) {
        try {
          if (!liveMatchedChat) {
            const chats = await cli.listChats(boundBotName, true)
            liveMatchedChat = effectiveChatId
              ? chats.find((c) => c.id === effectiveChatId)
              : matchChatForNode({
                  node: parent,
                  tree,
                  chats,
                  usedChatIds: collectUsedChatIds(tree, parent.id)
                })
          }
          if (liveMatchedChat?.lastSaid?.trim()) {
            const cleaned = cleanAssistantMessageForDistill(liveMatchedChat.lastSaid)
            if (cleaned.length >= 6) {
              sourceText = cleaned
              sourceType = 'live_last_said'
            }
          }
        } catch {
          // fall through to cached fields
        }
      }

      // Priority 3: Cached parent.lastSaid
      if (!sourceText && parent.lastSaid?.trim()) {
        const cleaned = cleanAssistantMessageForDistill(parent.lastSaid)
        if (cleaned.length >= 6) {
          sourceText = cleaned
          sourceType = 'cached_last_said'
        }
      }

      // Priority 4: parent.conclusion
      if (!sourceText && parent.conclusion?.trim()) {
        sourceText = parent.conclusion.trim()
        sourceType = 'conclusion'
      }
    }

    if (!sourceText) {
      return toCleanJson({
        options: [],
        sourceType: 'empty',
        sourcePreview: '',
        usedEngine: 'heuristic',
        cached: false,
        warning:
          '父节点还没有 AI 回复或核心记录，可等回复完成后再来，或在下方粘贴方案文本 / 手动补充选项。'
      })
    }

    const sourceHash = crypto.createHash('sha256').update(sourceText).digest('hex').slice(0, 16)
    const aiBackend = normalizeAiAssistBackend(settings.aiAssistBackend)
    const cacheKey = `${tree.id}::${parent.id}::${mode}:${settings.enableLocalAiAssist ? 1 : 0}:${aiBackend}::${sourceHash}`
    const now = nowFn()
    const cachedEntry = parentOptionsCache.get(cacheKey)
    if (cachedEntry && cachedEntry.expiresAt > now) {
      return toCleanJson({
        ...cachedEntry.result,
        sourceType,
        cached: true
      })
    }

    const extracted = ai.extractParentOptions
      ? await ai.extractParentOptions({
          parentTitle: parent.title,
          sourceText,
          enableAi: settings.enableLocalAiAssist,
          mode,
          backend: aiBackend
        })
      : {
          options: extractParentOptionsHeuristic(sourceText),
          usedEngine: 'heuristic' as const
        }

    const warning =
      extracted.options.length === 0
        ? '未在父节点回复中识别到明确的并列选项，可展开下方原文粘贴片段重抽，或直接手动补充选项。'
        : extracted.options.length === 1
          ? '仅识别到 1 个候选选项，建议展开原文微调重抽，或手动补充其他对比选项。'
          : undefined

    const freshResult: ExtractParentOptionsResult = {
      options: extracted.options,
      sourceType,
      sourcePreview: sourceText.slice(0, 2400),
      usedEngine: extracted.usedEngine,
      ...('backendUsed' in extracted && extracted.backendUsed
        ? { backendUsed: extracted.backendUsed }
        : {}),
      cached: false,
      ...(warning ? { warning } : {})
    }

    if (parentOptionsCache.size >= OPTION_CACHE_MAX_ENTRIES) {
      const oldestKey = parentOptionsCache.keys().next().value
      if (oldestKey) parentOptionsCache.delete(oldestKey)
    }
    parentOptionsCache.set(cacheKey, {
      expiresAt: now + OPTION_CACHE_TTL_MS,
      result: freshResult
    })

    return toCleanJson(freshResult)
  }

  async function dispatchNodes(
    treeId: string,
    nodeIds: string[],
    targetBotName: string,
    referenceNodeIds?: string[],
    options?: { followUpInstruction?: string }
  ) {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const treeIdx = state.trees.findIndex((t) => t.id === treeId)
    if (treeIdx < 0) {
      throw new Error('找不到对应的决策树，无法派发。')
    }
    const baseTree = state.trees[treeIdx]
    const explicitBot = targetBotName.trim()
    const defaultBot = explicitBot || baseTree.rootBotName
    if (!defaultBot) {
      throw new Error('请先选择要派发的目标 Bot。')
    }

    const validNodeIds = nodeIds.filter((id) => Boolean(baseTree.nodes[id]) && id !== baseTree.rootId)
    const rawRefIds = Array.isArray(referenceNodeIds)
      ? referenceNodeIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : undefined
    const cleanFollowUpInstruction =
      typeof options?.followUpInstruction === 'string' && options.followUpInstruction.trim()
        ? options.followUpInstruction.trim()
        : undefined

    // Snapshot reachable bots once so we can persist `botId` and detect missing/renamed bots on follow-up
    let knownBots: BotInfo[] = []
    try {
      const listed = await cli.listBots()
      if (Array.isArray(listed)) knownBots = listed
    } catch {
      knownBots = []
    }
    const botByName = new Map<string, BotInfo>()
    const botById = new Map<string, BotInfo>()
    for (const b of knownBots) {
      if (b?.name) botByName.set(b.name, b)
      if (b?.id) botById.set(b.id, b)
    }

    const resultByNodeId = new Map<string, DispatchNodeResult>()
    const resolvedRefIdsByNodeId = new Map<string, string[]>()
    const resolvedMetaByNodeId = new Map<
      string,
      {
        botId?: string
        isFollowUp: boolean
        baselineVersion?: string
        followUpInstruction?: string
      }
    >()

    // Group dispatches by target bot: same-Bot sends run strictly serially to prevent
    // concurrent `sendToNewChat` `beforeIds` snapshot races and chatId cross-binding;
    // different bots still dispatch in parallel.
    const groupsByBot = new Map<string, Array<{ nodeId: string; isFollowUp: boolean; botId?: string }>>()
    for (const nodeId of validNodeIds) {
      const node = baseTree.nodes[nodeId]
      const hasExistingChat = Boolean(node?.chatId && node.chatId.trim())
      if (hasExistingChat) {
        const boundBot = node.botName?.trim() || baseTree.rootBotName || explicitBot
        if (!boundBot) {
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: '',
            isFollowUp: true,
            error: '该节点缺少原会话所属 Bot 信息，无法在原会话中继续派发（不会新开会话）。'
          })
          continue
        }

        let effectiveBot = boundBot
        let resolvedBotInfo: BotInfo | undefined
        if (knownBots.length > 0) {
          resolvedBotInfo = botByName.get(boundBot)
          if (!resolvedBotInfo && node.botId) {
            resolvedBotInfo = botById.get(node.botId)
            if (resolvedBotInfo) {
              effectiveBot = resolvedBotInfo.name
            }
          }
          if (!resolvedBotInfo) {
            resultByNodeId.set(nodeId, {
              nodeId,
              ok: false,
              botName: boundBot,
              isFollowUp: true,
              error: `原绑定 Bot「${boundBot}」已不存在或已改名，无法在原会话中继续派发（不会新开会话）。`
            })
            continue
          }
        }

        if (explicitBot && explicitBot !== boundBot && explicitBot !== effectiveBot) {
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: effectiveBot,
            isFollowUp: true,
            error: `原会话归属于 Bot「${effectiveBot}」，不可切换为「${explicitBot}」续发（避免新开会话）。`
          })
          continue
        }

        const list = groupsByBot.get(effectiveBot) ?? []
        list.push({
          nodeId,
          isFollowUp: true,
          botId: resolvedBotInfo?.id ?? node.botId
        })
        groupsByBot.set(effectiveBot, list)
      } else {
        const bot = explicitBot || node?.botName?.trim() || defaultBot
        const resolvedBotInfo = botByName.get(bot)
        const list = groupsByBot.get(bot) ?? []
        list.push({
          nodeId,
          isFollowUp: false,
          botId: resolvedBotInfo?.id ?? node?.botId
        })
        groupsByBot.set(bot, list)
      }
    }

    await Promise.all(
      Array.from(groupsByBot.entries()).map(([bot, entriesForBot]) =>
        enqueueForBot(bot, async () => {
          for (const entry of entriesForBot) {
            const { nodeId, isFollowUp, botId } = entry
            try {
              const node = baseTree.nodes[nodeId]
              const resolvedRefs = resolveDispatchReferenceNodes(baseTree, nodeId, rawRefIds)
              const effectiveRefIds = resolvedRefs.map((ref) => ref.node.id)

              if (isFollowUp && node) {
                const rawChatId = node.chatId?.trim() ?? ''
                let resolvedChatId = isValidChatId(rawChatId) ? normalizeChatId(rawChatId) : ''
                let resolvedChatTitle = node.chatTitle || node.title
                let healed = false
                let liveChats: BotChatInfo[] | null = null

                const loadLiveChatsOnce = async (): Promise<BotChatInfo[]> => {
                  if (liveChats !== null) return liveChats
                  liveChats = await cli.listChats(bot, true)
                  return liveChats
                }

                const healExistingChat = async (excludeChatId?: string): Promise<BotChatInfo | undefined> => {
                  const chats = await loadLiveChatsOnce()
                  const matched = matchChatForNode({
                    node,
                    tree: baseTree,
                    chats,
                    usedChatIds: collectUsedChatIds(baseTree, node.id)
                  })
                  if (!matched || !isValidChatId(matched.id)) return undefined
                  const cleanMatched = normalizeChatId(matched.id)
                  if (excludeChatId && cleanMatched === excludeChatId) return undefined
                  return matched
                }

                let matchedSnapshot: BotChatInfo | undefined
                if (!resolvedChatId) {
                  const candidate = await healExistingChat()
                  if (!candidate) {
                    throw new Error(
                      `该节点记录的原聊窗 ID（${rawChatId}）无效，且未在「${bot}」历史聊窗中匹配到原会话，已停止续发（不会新开会话）。`
                    )
                  }
                  resolvedChatId = normalizeChatId(candidate.id)
                  resolvedChatTitle = candidate.title || resolvedChatTitle
                  matchedSnapshot = candidate
                  healed = true
                } else {
                  try {
                    const chats = await loadLiveChatsOnce()
                    matchedSnapshot = chats.find((c) => normalizeChatId(c.id) === resolvedChatId)
                    if (matchedSnapshot?.title) {
                      resolvedChatTitle = matchedSnapshot.title
                    }
                  } catch {
                    // Proceed to send directly using persisted chatId; CLI will report real errors
                  }
                }

                const payload = buildFollowUpDispatchPayload(baseTree, nodeId, {
                  targetBotName: bot,
                  referenceNodeIds: effectiveRefIds,
                  followUpInstruction: cleanFollowUpInstruction
                })

                try {
                  await cli.sendToExistingChat(bot, resolvedChatId, payload.subject, payload.body)
                } catch (sendErr) {
                  const msg = sendErr instanceof Error ? sendErr.message : String(sendErr)
                  if (CHAT_NOT_FOUND_ERR_RE.test(msg)) {
                    const candidate = await healExistingChat(resolvedChatId)
                    if (candidate) {
                      resolvedChatId = normalizeChatId(candidate.id)
                      resolvedChatTitle = candidate.title || resolvedChatTitle
                      matchedSnapshot = candidate
                      healed = true
                      await cli.sendToExistingChat(bot, resolvedChatId, payload.subject, payload.body)
                    } else {
                      throw new Error(
                        `原会话（${resolvedChatId}）不存在或已不可恢复，已停止续发（不会新开会话）：${msg}`
                      )
                    }
                  } else {
                    throw sendErr
                  }
                }

                const baselineVersion =
                  (matchedSnapshot ? computeChatSourceVersion(matchedSnapshot) : '') ||
                  computeChatSourceVersion({
                    lastActivityAt: node.lastActivityAt ?? 0,
                    lastSaid: node.lastSaid
                  }) ||
                  node.distillMeta?.sourceVersion ||
                  undefined

                resolvedRefIdsByNodeId.set(nodeId, effectiveRefIds)
                resolvedMetaByNodeId.set(nodeId, {
                  ...(botId ? { botId } : {}),
                  isFollowUp: true,
                  ...(baselineVersion ? { baselineVersion } : {}),
                  ...(cleanFollowUpInstruction
                    ? { followUpInstruction: cleanFollowUpInstruction }
                    : {})
                })
                resultByNodeId.set(nodeId, {
                  nodeId,
                  ok: true,
                  chatId: resolvedChatId,
                  chatTitle: resolvedChatTitle,
                  botName: bot,
                  isFollowUp: true,
                  ...(healed ? { healed: true } : {})
                })
              } else {
                const payload = buildDispatchPayload(baseTree, nodeId, bot, effectiveRefIds)
                const res = await cli.sendToNewChat(bot, payload.subject, payload.body)
                if (!res.chatId || !isValidChatId(res.chatId)) {
                  throw new Error(
                    `已发送派发消息，但未获取到有效聊窗 ID（收到：${String(res.chatId ?? '空')}）`
                  )
                }
                if (effectiveRefIds.length > 0) {
                  resolvedRefIdsByNodeId.set(nodeId, effectiveRefIds)
                }
                resolvedMetaByNodeId.set(nodeId, {
                  ...(botId ? { botId } : {}),
                  isFollowUp: false
                })
                resultByNodeId.set(nodeId, {
                  nodeId,
                  ok: true,
                  chatId: normalizeChatId(res.chatId),
                  chatTitle: res.chatTitle,
                  botName: bot,
                  isFollowUp: false
                })
              }
            } catch (error) {
              resultByNodeId.set(nodeId, {
                nodeId,
                ok: false,
                botName: bot,
                isFollowUp,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          }
        })
      )
    )

    const settled: DispatchNodeResult[] = validNodeIds
      .map((id) => resultByNodeId.get(id))
      .filter((item): item is DispatchNodeResult => Boolean(item))

    // Reload latest state before writing back so edits during serial dispatch are preserved
    const latestSettings = await readSettings(orca)
    const latestState = await loadStoredState(orca, latestSettings)
    const latestIdx = latestState.trees.findIndex((t) => t.id === treeId)
    const writeTrees = latestIdx >= 0 ? [...latestState.trees] : [...state.trees]
    const writeIdx = latestIdx >= 0 ? latestIdx : treeIdx
    const writePrefs = latestIdx >= 0 ? latestState.prefs : state.prefs

    let updatedTree = writeTrees[writeIdx] ?? baseTree
    const now = nowFn()
    for (const item of settled) {
      if (!item.ok) continue
      const node = updatedTree.nodes[item.nodeId]
      if (!node) continue
      const attachedRefIds = resolvedRefIdsByNodeId.get(item.nodeId)
      const meta = resolvedMetaByNodeId.get(item.nodeId)
      const beforeTerminalAncestors = getAncestors(updatedTree, item.nodeId)
        .filter((anc) => anc.id !== updatedTree.rootId && isTerminalNodeStatus(anc.status))
        .map((anc) => anc.id)

      updatedTree = markNodeDispatched(updatedTree, item.nodeId, {
        botName: item.botName,
        ...(meta?.botId ? { botId: meta.botId } : {}),
        chatId: item.chatId,
        chatTitle: item.chatTitle || node.chatTitle || node.title,
        dispatchedAt: now,
        isFollowUp: Boolean(meta?.isFollowUp),
        ...(meta?.baselineVersion ? { dispatchBaselineVersion: meta.baselineVersion } : {}),
        ...(meta?.followUpInstruction ? { followUpInstruction: meta.followUpInstruction } : {}),
        ...(attachedRefIds !== undefined ? { dispatchRefNodeIds: attachedRefIds } : {})
      })

      const unlockedAncestorIds = beforeTerminalAncestors.filter((ancId) => {
        const afterAnc = updatedTree.nodes[ancId]
        return Boolean(afterAnc && !isTerminalNodeStatus(afterAnc.status))
      })
      if (unlockedAncestorIds.length > 0) {
        item.unlockedAncestorIds = unlockedAncestorIds
      }
      const latestDispatchedNode = updatedTree.nodes[item.nodeId]
      if (latestDispatchedNode?.dispatchCount !== undefined) {
        item.dispatchCount = latestDispatchedNode.dispatchCount
      }
      failedDistillVersions.delete(distillKey(treeId, item.nodeId))
    }

    writeTrees[writeIdx] = updatedTree
    await saveFullState(writeTrees, writePrefs)

    return toCleanJson({
      tree: updatedTree,
      results: settled
    })
  }

  function healDirtyNodeChatIds(
    tree: MindTree,
    chatsByBot: Record<string, BotChatInfo[]>,
    now: number
  ): MindTree {
    let healedTree = tree
    for (const node of Object.values(tree.nodes)) {
      if (!node.botName || !node.chatId || isValidChatId(node.chatId)) continue
      const chats = chatsByBot[node.botName]
      if (!chats) continue
      const matched = matchChatForNode({
        node,
        tree: healedTree,
        chats,
        usedChatIds: collectUsedChatIds(healedTree, node.id)
      })
      if (matched && isValidChatId(matched.id)) {
        orca.log(`刷新时自愈节点「${node.title}」的聊窗 ID：${node.chatId} -> ${matched.id}`)
        healedTree = updateNode(
          healedTree,
          node.id,
          {
            chatId: matched.id,
            chatTitle: matched.title || node.chatTitle
          },
          now
        )
      }
    }
    return healedTree
  }

  async function executeRefreshTrees(targetTreeId?: string): Promise<RefreshChattingResult> {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    if (disposed) {
      return { trees: state.trees, changedNodeIds: [], waitingNodeIds: [], chattingNodeIds: [] }
    }

    let targetIndices: number[]
    if (targetTreeId) {
      const idx = state.trees.findIndex((t) => t.id === targetTreeId)
      if (idx < 0) {
        throw new Error('找不到对应的决策树。')
      }
      targetIndices = [idx]
    } else {
      targetIndices = state.trees.map((_t, idx) => idx)
    }

    const botNameSet = new Set<string>()
    const indicesWithWork: number[] = []
    for (const idx of targetIndices) {
      const tree = state.trees[idx]
      const syncable = getSyncableNodes(tree)
      if (syncable.length === 0) continue
      indicesWithWork.push(idx)
      for (const n of syncable) {
        if (n.botName) botNameSet.add(n.botName)
      }
    }

    if (indicesWithWork.length === 0) {
      scheduleBackgroundSync(state.trees)
      return toCleanJson({
        ...(targetTreeId ? { tree: state.trees[targetIndices[0]] } : {}),
        trees: state.trees,
        changedNodeIds: [],
        waitingNodeIds: [],
        chattingNodeIds: []
      })
    }

    const chatsByBot: Record<string, BotChatInfo[]> = {}
    const waitingItemsByBot: Record<string, WaitingBotItemInfo[]> = {}
    const uniqueBots = Array.from(botNameSet)
    const [runtimeMap, automations] = await Promise.all([
      safeListChatRuntimeStates(),
      safeListAutomations(),
      ...uniqueBots.map(async (botName) => {
        try {
          chatsByBot[botName] = await cli.listChats(botName, true)
        } catch (err) {
          if (!disposed) {
            orca.log(
              `刷新 ${botName} 聊窗状态失败：${err instanceof Error ? err.message : String(err)}`
            )
          }
        }
      }),
      ...uniqueBots.map(async (botName) => {
        waitingItemsByBot[botName] = await safeListWaitingBotItems(botName)
      })
    ])

    if (disposed) {
      return { trees: state.trees, changedNodeIds: [], waitingNodeIds: [], chattingNodeIds: [] }
    }

    const now = nowFn()
    let finalTrees = [...state.trees]
    let anyMutated = false
    const allChanged: string[] = []
    const allWaiting: string[] = []
    const allQueued: string[] = []
    const allTimedOut: string[] = []
    const allChatting: string[] = []
    const queueSignals = { automations, waitingItemsByBot }
    const pendingEnqueue: AutoDistillTask[] = []
    const pendingAutoClose: Array<{
      treeId: string
      nodeId: string
      botName: string
      chatId: string
      nodeTitle: string
    }> = []

    for (const idx of indicesWithWork) {
      const origTree = state.trees[idx]
      let workingTree = healDirtyNodeChatIds(origTree, chatsByBot, now)

      // Self-heal stale `distilling` badges left behind by a prior worker restart
      for (const node of Object.values(workingTree.nodes)) {
        if (
          node.distillMeta?.status === 'distilling' &&
          !inFlightDistillVersions.has(distillKey(workingTree.id, node.id))
        ) {
          workingTree = {
            ...workingTree,
            nodes: {
              ...workingTree.nodes,
              [node.id]: {
                ...node,
                distillMeta: {
                  ...node.distillMeta,
                  status: 'idle'
                }
              }
            }
          }
        }
      }

      const res = applyChatStatusRefresh(workingTree, chatsByBot, now, runtimeMap, queueSignals)
      let stagedTree = res.tree

      if (autoDistillEnabled && res.distillCandidates.length > 0) {
        for (const cand of res.distillCandidates) {
          const subtreeVer = computeSubtreeSourceVersion(stagedTree, cand.nodeId)
          const combinedVersion = combineDistillSourceVersion(cand.sourceVersion, subtreeVer)
          const key = distillKey(stagedTree.id, cand.nodeId)
          if (
            inFlightDistillVersions.get(key) === combinedVersion ||
            failedDistillVersions.get(key) === combinedVersion
          ) {
            continue
          }
          const targetNode = stagedTree.nodes[cand.nodeId]
          if (!targetNode || targetNode.status !== 'waiting') continue

          const stagedMeta: NodeDistillMeta = {
            ...(targetNode.distillMeta ?? {}),
            status: 'distilling',
            updatedAt: now
          }
          delete stagedMeta.errorMessage
          stagedTree = {
            ...stagedTree,
            nodes: {
              ...stagedTree.nodes,
              [cand.nodeId]: {
                ...targetNode,
                distillMeta: stagedMeta
              }
            }
          }
          pendingEnqueue.push({
            treeId: stagedTree.id,
            nodeId: cand.nodeId,
            chatSourceVersion: cand.sourceVersion,
            subtreeSourceVersion: subtreeVer,
            combinedVersion,
            trigger: 'chat'
          })
        }
      }

      if (state.prefs.closeChildChatOnDecide && res.waitingNodeIds.length > 0) {
        for (const waitingId of res.waitingNodeIds) {
          const waitingNode = stagedTree.nodes[waitingId]
          if (
            !waitingNode ||
            waitingNode.status !== 'waiting' ||
            waitingNode.queueMeta?.timedOut === true ||
            waitingNode.id === stagedTree.rootId ||
            !waitingNode.botName ||
            !waitingNode.chatId ||
            waitingNode.chatClosed === true
          ) {
            continue
          }
          pendingAutoClose.push({
            treeId: stagedTree.id,
            nodeId: waitingNode.id,
            botName: waitingNode.botName,
            chatId: waitingNode.chatId,
            nodeTitle: waitingNode.title
          })
        }
      }

      if (stagedTree !== origTree) {
        finalTrees[idx] = stagedTree
        anyMutated = true
      }
      if (res.changedNodeIds.length > 0) allChanged.push(...res.changedNodeIds)
      if (res.waitingNodeIds.length > 0) allWaiting.push(...res.waitingNodeIds)
      if (res.queuedNodeIds.length > 0) allQueued.push(...res.queuedNodeIds)
      if (res.timedOutNodeIds.length > 0) allTimedOut.push(...res.timedOutNodeIds)
      if (res.chattingNodeIds.length > 0) allChatting.push(...res.chattingNodeIds)
    }

    // Phase 1: persist status transitions & `distilling` indicators immediately without blocking
    if (anyMutated) {
      const savedPhase1 = await saveFullState(finalTrees, state.prefs, { skipCascadeDiff: true })
      finalTrees = savedPhase1.trees
    } else {
      scheduleBackgroundSync(finalTrees)
    }

    // Phase 2: kick off background rate-limited distillation tasks asynchronously
    const queuedNodeIds: string[] = []
    for (const task of pendingEnqueue) {
      if (enqueueAutoDistill(task)) {
        queuedNodeIds.push(task.nodeId)
      }
    }

    // Phase 3: auto-close child chats for nodes that just flipped `chatting -> waiting`
    // Runs strictly after Phase 1 & Phase 2 so status updates, latestReply, and auto-distill are never blocked.
    const autoClosedNodeIds: string[] = []
    if (pendingAutoClose.length > 0 && !disposed) {
      const closeOutcomes = await Promise.all(
        pendingAutoClose.map(async (item) => {
          try {
            const closeRes = await closeChatWithHeal(item.botName, item.chatId, {
              treeId: item.treeId,
              nodeId: item.nodeId
            })
            if (!closeRes.closed && !disposed) {
              orca.log(
                `分叉「${item.nodeTitle}」已完结，Orca 保留子聊窗为打开状态：${closeRes.reason ?? '正在使用中'}`
              )
            }
            return { item, closeRes }
          } catch (err) {
            if (!disposed) {
              orca.log(
                `分叉「${item.nodeTitle}」完结后自动收起子聊窗失败（已静默降级）：${err instanceof Error ? err.message : String(err)}`
              )
            }
            return { item, closeRes: null }
          }
        })
      )

      const closedEntries = closeOutcomes.filter(
        (
          entry
        ): entry is {
          item: (typeof pendingAutoClose)[number]
          closeRes: CloseChatResult & { chatId?: string }
        } => Boolean(entry.closeRes?.closed)
      )

      if (closedEntries.length > 0 && !disposed) {
        await serializeStatePatch(async () => {
          if (disposed) return
          const latestSettings = await readSettings(orca)
          const latestState = await loadStoredState(orca, latestSettings)
          if (disposed) return

          const patchedTrees = [...latestState.trees]
          let closeMutated = false
          const closeNow = nowFn()

          for (const { item, closeRes } of closedEntries) {
            const tIdx = patchedTrees.findIndex((t) => t.id === item.treeId)
            if (tIdx < 0) continue
            const liveTree = patchedTrees[tIdx]
            const liveNode = liveTree.nodes[item.nodeId]
            if (
              !liveNode ||
              liveNode.status === 'chatting' ||
              liveNode.status === 'queued' ||
              !liveNode.chatId
            ) {
              continue
            }
            const expectedChatId = normalizeChatId(closeRes.chatId ?? item.chatId)
            if (!closeRes.chatId && normalizeChatId(liveNode.chatId) !== expectedChatId) continue

            autoClosedNodeIds.push(item.nodeId)
            const needsPatch =
              liveNode.chatClosed !== true ||
              Boolean(closeRes.chatId && liveNode.chatId !== closeRes.chatId)
            if (needsPatch) {
              patchedTrees[tIdx] = updateNode(
                liveTree,
                item.nodeId,
                {
                  chatClosed: true,
                  ...(closeRes.chatId ? { chatId: closeRes.chatId } : {})
                },
                closeNow
              )
              closeMutated = true
            }
          }

          if (closeMutated) {
            const savedPhase3 = await saveFullState(patchedTrees, latestState.prefs, {
              skipCascadeDiff: true
            })
            finalTrees = savedPhase3.trees
          } else {
            finalTrees = patchedTrees
          }
        })
      }
    }

    const resolvedTree = targetTreeId ? finalTrees.find((t) => t.id === targetTreeId) : undefined
    return toCleanJson({
      ...(resolvedTree ? { tree: resolvedTree } : {}),
      trees: finalTrees,
      changedNodeIds: allChanged,
      waitingNodeIds: allWaiting,
      ...(allQueued.length > 0 ? { queuedNodeIds: allQueued } : {}),
      ...(allTimedOut.length > 0 ? { timedOutNodeIds: allTimedOut } : {}),
      chattingNodeIds: allChatting,
      ...(queuedNodeIds.length > 0 ? { distillQueuedNodeIds: queuedNodeIds } : {}),
      ...(autoClosedNodeIds.length > 0 ? { autoClosedNodeIds } : {})
    })
  }

  async function refreshChatting(treeId?: string): Promise<RefreshChattingResult> {
    const cleanTreeId = treeId?.trim() || undefined
    if (!cleanTreeId) {
      if (activeAllRefresh) return activeAllRefresh
      const p = executeRefreshTrees(undefined).finally(() => {
        if (activeAllRefresh === p) activeAllRefresh = null
      })
      activeAllRefresh = p
      return p
    }
    if (activeAllRefresh) {
      await activeAllRefresh.catch(() => undefined)
    }
    return executeRefreshTrees(cleanTreeId)
  }

  async function distillConclusion(treeId: string, nodeId: string) {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const treeIdx = state.trees.findIndex((t) => t.id === treeId)
    if (treeIdx < 0) {
      throw new Error('找不到对应的决策树。')
    }
    const tree = state.trees[treeIdx]
    const node = tree.nodes[nodeId]
    if (!node) {
      throw new Error('找不到该分叉节点。')
    }

    let workingTree = tree
    let lastSaid = node.lastSaid?.trim() ?? ''
    const boundBotName = node.botName || (node.id === tree.rootId ? tree.rootBotName : undefined)
    const boundChatId = node.chatId || (node.id === tree.rootId ? tree.rootChatId : undefined)
    let effectiveChatId =
      boundChatId && isValidChatId(boundChatId) ? normalizeChatId(boundChatId) : undefined
    let sourceVersion = node.distillMeta?.sourceVersion

    if (boundBotName && boundChatId) {
      try {
        const chats = await cli.listChats(boundBotName, true)
        const cleanId = isValidChatId(boundChatId) ? normalizeChatId(boundChatId) : undefined
        let matched = cleanId ? chats.find((c) => c.id === cleanId) : undefined
        let healed = false
        if (!matched && !cleanId) {
          matched = matchChatForNode({
            node,
            tree: workingTree,
            chats,
            usedChatIds: collectUsedChatIds(workingTree, node.id)
          })
          if (matched && isValidChatId(matched.id)) {
            healed = true
          }
        }
        if (matched) {
          effectiveChatId = matched.id
          const computedVer = computeChatSourceVersion(matched)
          if (computedVer) sourceVersion = computedVer
        }
        if (matched && (matched.lastSaid?.trim() || healed || matched.lastTurn)) {
          if (matched.lastSaid?.trim()) {
            lastSaid = matched.lastSaid.trim()
          }
          const now = nowFn()
          let updatedTree = healed
            ? updateNode(
                workingTree,
                nodeId,
                {
                  chatId: matched.id,
                  chatTitle: matched.title || node.chatTitle
                },
                now
              )
            : workingTree
          const [runtimeMap, automations, waitingItems] = await Promise.all([
            safeListChatRuntimeStates(),
            safeListAutomations(),
            safeListWaitingBotItems(boundBotName)
          ])
          const refreshed = applyChatStatusRefresh(
            updatedTree,
            { [boundBotName]: [matched] },
            now,
            runtimeMap,
            { automations, waitingItemsByBot: { [boundBotName]: waitingItems } }
          )
          updatedTree = refreshed.tree
          if (updatedTree !== workingTree) {
            workingTree = updatedTree
            const nextTrees = [...state.trees]
            nextTrees[treeIdx] = updatedTree
            await saveFullState(nextTrees, state.prefs, { skipCascadeDiff: true })
          }
        }
      } catch (err) {
        orca.log(
          `读取分叉子聊窗最新回复失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    const existingConclusion = workingTree.nodes[nodeId]?.conclusion.trim() || undefined
    const distilled = await runUnifiedDistill({
      tree: workingTree,
      nodeId,
      nodeTitle: node.title,
      nodePrompt: node.prompt,
      chatId: effectiveChatId,
      lastSaid,
      previousConclusion: existingConclusion,
      enableAi: settings.enableLocalAiAssist,
      aiBackend: settings.aiAssistBackend,
      allowHeuristicFallback: true
    })
    if (!distilled) {
      throw new Error('插件正在关闭，提炼已中止。')
    }

    const key = distillKey(treeId, nodeId)
    failedDistillVersions.delete(key)

    const finalConclusion = distilled.conclusion.trim() || existingConclusion || ''

    // Persist manual distillation result: save incrementally merged conclusion, sync lastAutoText & subtree fingerprint, clear pending
    const latestSettings = await readSettings(orca)
    const latestState = await loadStoredState(orca, latestSettings)
    const latestIdx = latestState.trees.findIndex((t) => t.id === treeId)
    if (finalConclusion && latestIdx >= 0 && latestState.trees[latestIdx].nodes[nodeId]) {
      const now = nowFn()
      const latestTree = latestState.trees[latestIdx]
      const subtreeSourceVersion = computeSubtreeSourceVersion(latestTree, nodeId)
      const nextTrees = [...latestState.trees]
      nextTrees[latestIdx] = applyManualDistillResult(latestTree, nodeId, {
        conclusion: finalConclusion,
        sourceVersion,
        subtreeSourceVersion,
        lastSaid: lastSaid || undefined,
        now
      })
      await saveFullState(nextTrees, latestState.prefs)
    }

    return toCleanJson({
      conclusion: finalConclusion,
      source: distilled.source,
      ...(distilled.backendUsed ? { backendUsed: distilled.backendUsed } : {}),
      lastSaid
    })
  }

  async function mergeToMain(treeId: string, nodeIds: string[], summaryText: string) {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const treeIdx = state.trees.findIndex((t) => t.id === treeId)
    if (treeIdx < 0) {
      throw new Error('找不到对应的决策树，无法合回主线。')
    }
    const tree = state.trees[treeIdx]
    const cleanSummary = summaryText.trim()
    if (!cleanSummary) {
      throw new Error('汇总文案不能为空。')
    }
    const botName = tree.rootBotName.trim()
    if (!botName) {
      throw new Error('该脉络尚未指定主线 Bot，请先在主线节点绑定 Bot。')
    }

    const subject = `[脉络合回 #${tree.merges.length + 1}] ${tree.title}`.slice(0, 90)
    let resolvedChatId = tree.rootChatId
    let resolvedChatTitle = tree.rootChatTitle

    const healRootChat = async (): Promise<BotChatInfo | undefined> => {
      const rootNode = tree.nodes[tree.rootId]
      if (!rootNode) return undefined
      const chats = await cli.listChats(botName, true)
      return matchChatForNode({
        node: rootNode,
        tree,
        chats,
        usedChatIds: collectUsedChatIds(tree, tree.rootId)
      })
    }

    if (resolvedChatId) {
      if (!isValidChatId(resolvedChatId)) {
        const matched = await healRootChat()
        if (!matched || !isValidChatId(matched.id)) {
          throw new Error(
            `主线绑定的聊窗 ID（${resolvedChatId}）无效，且未在「${botName}」的历史聊窗中找到对应主聊窗，请重新绑定后再合回。`
          )
        }
        resolvedChatId = matched.id
        resolvedChatTitle = matched.title || resolvedChatTitle
        await cli.sendToExistingChat(botName, resolvedChatId, subject, cleanSummary)
      } else {
        resolvedChatId = normalizeChatId(resolvedChatId)
        try {
          await cli.sendToExistingChat(botName, resolvedChatId, subject, cleanSummary)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (CHAT_NOT_FOUND_ERR_RE.test(msg)) {
            const matched = await healRootChat()
            if (matched && isValidChatId(matched.id) && matched.id !== resolvedChatId) {
              resolvedChatId = matched.id
              resolvedChatTitle = matched.title || resolvedChatTitle
              await cli.sendToExistingChat(botName, resolvedChatId, subject, cleanSummary)
            } else {
              throw err
            }
          } else {
            throw err
          }
        }
      }
    } else {
      const created = await cli.sendToNewChat(botName, subject, cleanSummary)
      if (!created.chatId || !isValidChatId(created.chatId)) {
        throw new Error(
          `已向「${botName}」发送合回内容，但未获取到有效主聊窗 ID（收到：${String(created.chatId ?? '空')}）`
        )
      }
      resolvedChatId = normalizeChatId(created.chatId)
      resolvedChatTitle = created.chatTitle || resolvedChatTitle
    }

    const now = nowFn()
    let updatedTree: MindTree = {
      ...tree,
      rootChatId: resolvedChatId ?? tree.rootChatId,
      ...(resolvedChatTitle ? { rootChatTitle: resolvedChatTitle } : {}),
      merges: [
        ...tree.merges,
        {
          mergedAt: now,
          summary: cleanSummary,
          nodeIds: [...nodeIds],
          chatId: resolvedChatId,
          botName
        }
      ],
      updatedAt: now
    }
    if (resolvedChatId && resolvedChatId !== tree.rootChatId) {
      updatedTree = updateNode(
        updatedTree,
        updatedTree.rootId,
        { chatId: resolvedChatId, chatTitle: resolvedChatTitle || tree.title },
        now
      )
    }

    const nextTrees = [...state.trees]
    nextTrees[treeIdx] = updatedTree
    await saveFullState(nextTrees, state.prefs)

    return toCleanJson({
      tree: updatedTree,
      chatId: resolvedChatId,
      botName
    })
  }

  function updateStatusBar(connectedClients: number, running: boolean): void {
    const text = running
      ? connectedClients > 0
        ? `脉络: 已连接`
        : `脉络: 在线`
      : `脉络: 启动中`
    const tone = running ? (connectedClients > 0 ? 'success' : 'neutral') : 'warning'
    const tooltip = running
      ? connectedClients > 0
        ? `脉络 · MindTree 后台常驻运行中（已连接 ${connectedClients} 个大视图页签），点击切换大视图`
        : `脉络 · MindTree 后台常驻运行中，点击在主窗口打开大视图`
      : `脉络 · MindTree 后台正在启动…`
    try {
      const hostCall = (
        orca as unknown as {
          host?: { call?: (method: string, params: Record<string, unknown>) => Promise<unknown> }
        }
      ).host?.call
      if (typeof hostCall === 'function') {
        void hostCall('statusBar.update', {
          id: 'mindtree-status',
          text,
          tone,
          tooltip
        }).catch(() => undefined)
      }
    } catch {
      // Ignore in test hosts without statusBar service
    }
  }

  const backend: MainViewBackend = {
    loadState: loadFullState,
    saveState: saveFullState,
    listBots: () => cli.listBots(),
    listChats: (botName, includeClosed) => cli.listChats(botName, includeClosed ?? true),
    openChat: (botName, chatId, focus, context) =>
      openChatWithHeal(botName, chatId, focus ?? true, context),
    closeChat: (botName, chatId, context) => closeChatWithHeal(botName, chatId, context),
    splitBranches,
    extractParentOptions,
    dispatchNodes,
    refreshChatting,
    distillConclusion,
    mergeToMain,
    onClientCountChange: (connectedClients) => {
      const running = Boolean(mainViewServer)
      orca.panels.post('mindtree.mainViewStatus', {
        running,
        connectedClients
      })
      updateStatusBar(connectedClients, running)
    },
    onHeartbeat: (connectedClients) => {
      const running = Boolean(mainViewServer)
      orca.panels.post('mindtree.mainViewStatus', {
        running,
        connectedClients
      })
      updateStatusBar(connectedClients, running)
    },
    log: (msg) => orca.log(msg)
  }

  async function readServerBinding(): Promise<StoredServerBinding | null> {
    try {
      const raw = await orca.storage.get(SERVER_BINDING_KEY)
      if (!raw || typeof raw !== 'object') return null
      const obj = raw as Record<string, unknown>
      if (
        typeof obj.port === 'number' &&
        Number.isInteger(obj.port) &&
        obj.port >= 1024 &&
        obj.port <= 65535 &&
        typeof obj.token === 'string' &&
        obj.token.length >= 24
      ) {
        return { port: obj.port, token: obj.token }
      }
      return null
    } catch {
      return null
    }
  }

  async function writeServerBinding(binding: StoredServerBinding): Promise<void> {
    try {
      await orca.storage.set(
        SERVER_BINDING_KEY,
        toCleanJson(binding) as unknown as Parameters<typeof orca.storage.set>[1]
      )
    } catch {
      // non-fatal
    }
  }

  async function ensureMainViewServer(): Promise<MainViewServer> {
    if (mainViewServer) return mainViewServer
    if (!serverStartPromise) {
      serverStartPromise = (async () => {
        const saved = await readServerBinding()
        const srv = await serverStarter(backend, {
          preferredPort: saved?.port,
          token: saved?.token
        })
        if (disposed) {
          await srv.close().catch(() => undefined)
          throw new Error('MindTree worker already disposed')
        }
        mainViewServer = srv
        if (!saved || saved.port !== srv.port || saved.token !== srv.token) {
          await writeServerBinding({ port: srv.port, token: srv.token })
        }
        const connected = srv.getConnectedClientCount()
        orca.panels.post('mindtree.mainViewStatus', {
          running: true,
          connectedClients: connected
        })
        updateStatusBar(connected, true)
        return srv
      })().finally(() => {
        serverStartPromise = null
      })
    }
    return serverStartPromise
  }

  /**
   * Detects any MindTree browser tabs that were already open before this worker started/restarted,
   * spins up the local HTTP+SSE server immediately, and heals any stale-port/stale-token tabs
   * in-place without stealing focus.
   */
  async function reattachExistingTabs(): Promise<number> {
    let tabs: Awaited<ReturnType<OrcaCli['listBrowserTabs']>> = []
    try {
      tabs = await cli.listBrowserTabs('all')
    } catch {
      return 0
    }
    const mindTreeTabs = tabs.filter(
      (t) => MINDTREE_TAB_URL_RE.test(t.url) || t.title.includes('脉络 · MindTree')
    )
    if (mindTreeTabs.length === 0) return 0

    const server = await ensureMainViewServer()
    const livePrefix = `${server.baseUrl}/mindtree`
    let healed = 0

    for (const tab of mindTreeTabs) {
      let needsNavigate = !tab.url.startsWith(livePrefix)
      let treeId: string | undefined
      let theme: 'light' | 'dark' | undefined
      try {
        const parsed = new URL(tab.url)
        const existingToken = parsed.searchParams.get('token')
        if (existingToken !== server.token) needsNavigate = true
        const existingVersion = parsed.searchParams.get('v')
        if (existingVersion !== server.assetVersion) needsNavigate = true
        const tParam = parsed.searchParams.get('tree')?.trim()
        if (tParam) treeId = tParam
        const thParam = parsed.searchParams.get('theme')
        if (thParam === 'light' || thParam === 'dark') theme = thParam
      } catch {
        needsNavigate = true
      }

      if (needsNavigate) {
        try {
          const targetUrl = server.buildUrl({ treeId, theme })
          await cli.navigateBrowserTab(tab.browserPageId, targetUrl, {
            worktreeSelector: tab.worktreeId ? formatWorktreeSelector(tab.worktreeId) : undefined
          })
          healed += 1
        } catch (err) {
          orca.log(
            `自动重连旧脉络大视图页签失败：${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
    }
    return healed
  }

  function hasCurrentAssetVersion(tabUrl: string, expectedVersion: string): boolean {
    try {
      const parsed = new URL(tabUrl)
      return parsed.searchParams.get('v') === expectedVersion
    } catch {
      return false
    }
  }

  async function activateWorkspaceById(targetWorktreeId: string): Promise<boolean> {
    if (orca.grantedCapabilities?.includes('workspace:write') && orca.host?.has?.('workspace.open')) {
      try {
        await orca.host.call('workspace.open', { workspaceId: targetWorktreeId })
        return true
      } catch {
        // Fall through to CLI activation
      }
    }
    if (cli.activateWorktree) {
      try {
        return await cli.activateWorktree(targetWorktreeId)
      } catch (err) {
        orca.log(
          `跨工作区切换大视图所在工作区失败（${targetWorktreeId}）：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
    return false
  }

  function buildPairedServerUnavailableError(
    activeWs: ActiveWorktreeInfo | null,
    detail?: string
  ): Error {
    const wsLabel = activeWs?.displayName?.trim() ? `「${activeWs.displayName.trim()}」` : ''
    const envName = activeWs?.environmentName?.trim()
    const envLabel = envName && envName !== 'local' ? `（${envName}）` : ''
    const suffix = detail ? `（${detail}）` : ''
    return new Error(
      `当前工作区${wsLabel}运行在配对服务器${envLabel}上，本地大视图无法直接打开在配对服务器工作区；请先在 Orca 中切换到任意本地工作区后再打开大视图${suffix}`
    )
  }

  async function openMainViewInLocalFallback(params: {
    targetUrl: string
    activeWs: ActiveWorktreeInfo | null
    initialWorktrees: readonly ActiveWorktreeInfo[]
    preferredBotName?: string
  }): Promise<{
    ok: true
    url: string
    reused: false
    browserPageId?: string
    fallbackWorkspaceName: string
    fallbackWorkspaceActivated: boolean
  }> {
    const excludeActiveId = params.activeWs?.worktreeId
    const filterCandidates = (rows: readonly ActiveWorktreeInfo[]) =>
      rankLocalFallbackWorktrees(
        excludeActiveId ? rows.filter((w) => w.worktreeId !== excludeActiveId) : rows,
        params.preferredBotName
      )

    let candidates = filterCandidates(params.initialWorktrees)
    if (candidates.length === 0 && cli.listWorktrees) {
      const localRows = await cli.listWorktrees({ environment: 'local' })
      candidates = filterCandidates(localRows)
    }
    if (candidates.length === 0) {
      throw buildPairedServerUnavailableError(params.activeWs, '未找到可用的本地工作区')
    }

    const maxAttempts = Math.min(candidates.length, 3)
    const attemptedCreateIds = new Set<string>()
    let lastError: unknown = null

    for (let i = 0; i < maxAttempts; i += 1) {
      const candidate = candidates[i]
      const activated = await activateWorkspaceById(candidate.worktreeId)
      if (!activated) continue
      attemptedCreateIds.add(candidate.worktreeId)
      try {
        const created = await cli.createBrowserTab(params.targetUrl, {
          worktreeSelector: candidate.selector,
          focus: true,
          fallbackToActive: true
        })
        return {
          ok: true as const,
          url: params.targetUrl,
          reused: false as const,
          ...(created.browserPageId ? { browserPageId: created.browserPageId } : {}),
          fallbackWorkspaceName: candidate.displayName || candidate.botName || candidate.worktreeId,
          fallbackWorkspaceActivated: true
        }
      } catch (err) {
        lastError = err
        orca.log(
          `在本地工作区「${candidate.displayName || candidate.worktreeId}」打开大视图失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    // No candidate could be activated programmatically; still try creating the tab in a local workspace
    // without falling back to the remote active workspace.
    for (let i = 0; i < maxAttempts; i += 1) {
      const candidate = candidates[i]
      if (attemptedCreateIds.has(candidate.worktreeId)) continue
      try {
        const created = await cli.createBrowserTab(params.targetUrl, {
          worktreeSelector: candidate.selector,
          focus: true,
          fallbackToActive: false
        })
        return {
          ok: true as const,
          url: params.targetUrl,
          reused: false as const,
          ...(created.browserPageId ? { browserPageId: created.browserPageId } : {}),
          fallbackWorkspaceName: candidate.displayName || candidate.botName || candidate.worktreeId,
          fallbackWorkspaceActivated: false
        }
      } catch (err) {
        lastError = err
      }
    }

    const detail =
      lastError && !isPairedServerBrowserError(lastError)
        ? lastError instanceof Error
          ? lastError.message
          : String(lastError)
        : undefined
    throw buildPairedServerUnavailableError(params.activeWs, detail)
  }

  async function openMainViewSerialized(input?: {
    treeId?: string
    theme?: 'light' | 'dark'
  }): Promise<{
    ok: true
    url: string
    reused: boolean
    browserPageId?: string
    fallbackWorkspaceName?: string
    fallbackWorkspaceActivated?: boolean
  }> {
    const server = await ensureMainViewServer()
    const current = await loadFullState()

    let resolvedTreeId = input?.treeId?.trim() || current.prefs.activeTreeId || current.trees[0]?.id
    if (resolvedTreeId && !current.trees.some((t) => t.id === resolvedTreeId)) {
      resolvedTreeId = current.trees[0]?.id
    }
    const resolvedTree = resolvedTreeId
      ? current.trees.find((t) => t.id === resolvedTreeId)
      : current.trees[0]

    if (resolvedTreeId && current.prefs.activeTreeId !== resolvedTreeId) {
      await saveFullState(current.trees, {
        ...current.prefs,
        activeTreeId: resolvedTreeId
      })
    }

    const targetUrl = server.buildUrl({
      treeId: resolvedTreeId,
      theme: input?.theme
    })

    const allWorktrees = cli.listWorktrees ? await cli.listWorktrees() : []
    const activeWs = cli.listWorktrees
      ? (allWorktrees.find((w) => w.isActive === true) ?? null)
      : await cli.getActiveWorktree()
    const worktreeSelector = activeWs?.selector
    const activeIsPairedServer = Boolean(activeWs?.isPairedServer)

    let tabs = [] as Awaited<ReturnType<OrcaCli['listBrowserTabs']>>
    try {
      tabs = await cli.listBrowserTabs('all')
    } catch {
      if (worktreeSelector && !activeIsPairedServer) {
        try {
          tabs = await cli.listBrowserTabs(worktreeSelector)
        } catch {
          tabs = []
        }
      }
    }

    const pairedWorktreeIds = new Set(
      allWorktrees.filter((w) => w.isPairedServer).map((w) => w.worktreeId)
    )
    const reusableTabs =
      pairedWorktreeIds.size > 0
        ? tabs.filter((t) => !t.worktreeId || !pairedWorktreeIds.has(t.worktreeId))
        : tabs

    const match = selectReusableMindTreeTab(
      reusableTabs,
      server.baseUrl,
      activeWs?.worktreeId,
      resolvedTreeId
    )
    if (match) {
      const pageId = match.tab.browserPageId
      const targetWorktreeId = match.tab.worktreeId?.trim() || undefined
      const targetWorktreeSelector = targetWorktreeId
        ? formatWorktreeSelector(targetWorktreeId)
        : worktreeSelector
      const needsWorkspaceSwitch = Boolean(
        targetWorktreeId && activeWs?.worktreeId && targetWorktreeId !== activeWs.worktreeId
      )

      let switchedWorkspace = false
      if (needsWorkspaceSwitch && targetWorktreeId) {
        switchedWorkspace = await activateWorkspaceById(targetWorktreeId)
      }

      if (
        match.isLiveCurrentServer &&
        match.tab.loaded !== false &&
        hasCurrentAssetVersion(match.tab.url, server.assetVersion)
      ) {
        server.broadcastFocusTree({
          treeId: resolvedTreeId,
          theme: input?.theme
        })
        await cli.switchBrowserTab(pageId, { worktreeSelector: targetWorktreeSelector, focus: true })
      } else {
        await cli.navigateBrowserTab(pageId, targetUrl, { worktreeSelector: targetWorktreeSelector })
        await cli.switchBrowserTab(pageId, { worktreeSelector: targetWorktreeSelector, focus: true })
      }
      const reusedWs = targetWorktreeId
        ? allWorktrees.find((w) => w.worktreeId === targetWorktreeId)
        : undefined
      return {
        ok: true as const,
        url: targetUrl,
        reused: true,
        browserPageId: pageId,
        ...(activeIsPairedServer && targetWorktreeId
          ? {
              fallbackWorkspaceName: reusedWs?.displayName || reusedWs?.botName || targetWorktreeId,
              fallbackWorkspaceActivated: switchedWorkspace
            }
          : {})
      }
    }

    if (activeIsPairedServer) {
      return openMainViewInLocalFallback({
        targetUrl,
        activeWs,
        initialWorktrees: allWorktrees,
        preferredBotName: resolvedTree?.rootBotName
      })
    }

    try {
      const created = await cli.createBrowserTab(targetUrl, {
        worktreeSelector,
        focus: true
      })
      return {
        ok: true as const,
        url: targetUrl,
        reused: false,
        ...(created.browserPageId ? { browserPageId: created.browserPageId } : {})
      }
    } catch (err) {
      if (isPairedServerBrowserError(err)) {
        return openMainViewInLocalFallback({
          targetUrl,
          activeWs,
          initialWorktrees: allWorktrees,
          preferredBotName: resolvedTree?.rootBotName
        })
      }
      throw err
    }
  }

  function openMainView(input?: { treeId?: string; theme?: 'light' | 'dark' }) {
    const next = openMainViewQueue.then(
      () => openMainViewSerialized(input),
      () => openMainViewSerialized(input)
    )
    openMainViewQueue = next.catch(() => undefined)
    return next
  }

  // Propagate direct panel/external storage writes to connected MainView SSE clients
  const storageSub = orca.storage.onDidChange(({ key }) => {
    if (key !== STORAGE_KEY) return
    if (Date.now() - lastInternalWriteAt < 180) return
    if (!mainViewServer || mainViewServer.getConnectedClientCount() === 0) return
    void loadFullState()
      .then((payload) => mainViewServer?.broadcastState(payload))
      .catch(() => undefined)
  })

  // Command palette entry: 脉络 · 在主窗口打开大视图
  const cmdSub = orca.commands.register('mindtree.openMainView', async () => {
    const res = await openMainView()
    if (res.fallbackWorkspaceName) {
      return res.fallbackWorkspaceActivated
        ? `当前工作区在配对服务器上，已切换到本地工作区「${res.fallbackWorkspaceName}」${res.reused ? '中的「脉络 · MindTree」大视图' : '并打开「脉络 · MindTree」大视图'}`
        : `当前工作区在配对服务器上，大视图已打开在本地工作区「${res.fallbackWorkspaceName}」，请切换到该本地工作区查看`
    }
    return res.reused ? '已切换到主窗口中的「脉络 · MindTree」大视图' : '已在当前主窗口打开「脉络 · MindTree」大视图'
  })

  // Panel RPC handlers
  const panelSubs = [
    orca.panels.handle('mindtree.loadState', () => loadFullState()),
    orca.panels.handle('mindtree.saveState', async ({ trees, prefs }) => {
      await saveFullState(trees, prefs)
      return { ok: true as const }
    }),
    orca.panels.handle('mindtree.listBots', async () => {
      const bots = await cli.listBots()
      return toCleanJson({ bots })
    }),
    orca.panels.handle('mindtree.listChats', async ({ botName, includeClosed }) => {
      const chats = await cli.listChats(botName, includeClosed ?? true)
      return toCleanJson({ botName, chats })
    }),
    orca.panels.handle('mindtree.openChat', async ({ botName, chatId, focus, treeId, nodeId }) => {
      const res = await openChatWithHeal(botName, chatId, focus ?? true, { treeId, nodeId })
      return toCleanJson({ ok: true as const, chatId: res.chatId, healed: res.healed })
    }),
    orca.panels.handle('mindtree.closeChat', async ({ botName, chatId, treeId, nodeId }) => {
      return toCleanJson(await closeChatWithHeal(botName, chatId, { treeId, nodeId }))
    }),
    orca.panels.handle('mindtree.splitBranches', ({ treeId, sourceText }) =>
      splitBranches(treeId, sourceText)
    ),
    orca.panels.handle('mindtree.extractParentOptions', (input) => extractParentOptions(input)),
    orca.panels.handle(
      'mindtree.dispatchNodes',
      ({ treeId, nodeIds, targetBotName, referenceNodeIds, followUpInstruction }) =>
        followUpInstruction !== undefined
          ? dispatchNodes(treeId, nodeIds, targetBotName, referenceNodeIds, { followUpInstruction })
          : dispatchNodes(treeId, nodeIds, targetBotName, referenceNodeIds)
    ),
    orca.panels.handle('mindtree.refreshChatting', (input) => refreshChatting(input?.treeId)),
    orca.panels.handle('mindtree.distillConclusion', ({ treeId, nodeId }) =>
      distillConclusion(treeId, nodeId)
    ),
    orca.panels.handle('mindtree.mergeToMain', ({ treeId, nodeIds, summaryText }) =>
      mergeToMain(treeId, nodeIds, summaryText)
    ),
    orca.panels.handle('mindtree.openMainView', (input) => openMainView(input ?? undefined)),
    orca.panels.handle('mindtree.getMainViewStatus', async () => {
      if (!mainViewServer) {
        await reattachExistingTabs().catch(() => 0)
      }
      return {
        running: Boolean(mainViewServer),
        connectedClients: mainViewServer?.getConnectedClientCount() ?? 0,
        ...(mainViewServer ? { url: mainViewServer.buildUrl() } : {})
      }
    })
  ]

  const handle: RegisteredWorkerHandle = {
    reattachExistingTabs,
    ensureServerRunning: () => ensureMainViewServer().then(() => undefined),
    syncAllNow: () => refreshChatting(),
    waitForIdleDistills,
    async dispose(): Promise<void> {
      disposed = true
      clearAllPendingCascades()
      parentOptionsCache.clear()
      distillQueue.length = 0
      inFlightDistillVersions.clear()
      runningDistillKeys.clear()
      failedDistillVersions.clear()
      resolveIdleDistillWaitersIfDone()
      clearBackgroundSyncTimer()
      storageSub.dispose()
      cmdSub.dispose()
      for (const s of panelSubs) s.dispose()
      if (mainViewServer) {
        const srv = mainViewServer
        mainViewServer = null
        await srv.close()
      }
    }
  }

  activeWorkerHandle = handle
  return handle
}

export default function activate(orca: OrcaWorkerApi): void {
  const handle = registerWorkerHandlers(orca)
  void handle
    .ensureServerRunning()
    .then(() => handle.reattachExistingTabs())
    .catch(() => undefined)
  void handle.syncAllNow().catch(() => undefined)
}

export async function deactivate(): Promise<void> {
  const handle = activeWorkerHandle
  activeWorkerHandle = null
  if (handle) {
    await handle.dispose()
  }
}
