import {
  MAX_DISPATCH_HISTORY_ENTRIES,
  normalizeBranchRole,
  normalizeNodeRole,
  type BotChatInfo,
  type BotItemLinkInfo,
  type BranchNodeRole,
  type ChatAutomationInfo,
  type ChatRuntimeState,
  type DispatchHistoryEntry,
  type MindNode,
  type MindTree,
  type NodeDistillMeta,
  type NodeQueueMeta,
  type NodeRole,
  type NodeStatus,
  type TreeProgress,
  type WaitingBotItemInfo
} from './types.ts'

/**
 * Normalizes legacy node roles across an entire tree (e.g. historical `'option'` -> `'decision'`),
 * returning the exact same reference when all nodes already use canonical roles.
 */
export function normalizeTreeRoles(tree: MindTree): MindTree {
  if (!tree || !tree.nodes || typeof tree.nodes !== 'object') return tree
  let changed = false
  const nextNodes: Record<string, MindNode> = {}
  for (const [id, node] of Object.entries(tree.nodes)) {
    if (!node) continue
    const isRoot = id === tree.rootId || node.parentId === null
    const canonicalRole = normalizeNodeRole(node.role, { isRoot })
    if (node.role !== canonicalRole) {
      changed = true
      nextNodes[id] = {
        ...node,
        role: canonicalRole
      }
    } else {
      nextNodes[id] = node
    }
  }
  if (!changed) return tree
  return {
    ...tree,
    nodes: nextNodes
  }
}

let idCounter = 0

export function generateId(prefix = 'mt'): string {
  idCounter += 1
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}_${rand}`
}

export interface CreateTreeInput {
  id?: string
  title: string
  rootBotName: string
  rootChatId?: string
  rootChatTitle?: string
  rootLastSaid?: string
  rootLastActivityAt?: number
  now?: number
}

export function createTree(input: CreateTreeInput): MindTree {
  const now = input.now ?? Date.now()
  const treeId = input.id ?? generateId('tree')
  const rootId = generateId('node')
  const cleanTitle = input.title.trim() || '未命名脉络'

  const rootNode: MindNode = {
    id: rootId,
    parentId: null,
    role: 'root',
    status: 'todo',
    title: cleanTitle,
    conclusion: '',
    rejectReason: '',
    botName: input.rootBotName,
    ...(input.rootChatId !== undefined ? { chatId: input.rootChatId } : {}),
    ...(input.rootChatTitle !== undefined ? { chatTitle: input.rootChatTitle } : {}),
    ...(input.rootLastSaid !== undefined ? { lastSaid: input.rootLastSaid } : {}),
    ...(input.rootLastActivityAt !== undefined ? { lastActivityAt: input.rootLastActivityAt } : {}),
    createdAt: now,
    updatedAt: now,
    childrenOrder: []
  }

  return {
    id: treeId,
    title: cleanTitle,
    rootId,
    rootBotName: input.rootBotName,
    ...(input.rootChatId !== undefined ? { rootChatId: input.rootChatId } : {}),
    ...(input.rootChatTitle !== undefined ? { rootChatTitle: input.rootChatTitle } : {}),
    nodes: { [rootId]: rootNode },
    merges: [],
    createdAt: now,
    updatedAt: now
  }
}

export interface AddChildInput {
  id?: string
  role: BranchNodeRole | string
  title: string
  prompt?: string
  optionSplit?: boolean
  botName?: string
  status?: NodeStatus
  now?: number
}

export interface AddChildResult {
  tree: MindTree
  node: MindNode
  unlockedAncestorIds: string[]
}

/**
 * Computes the default pending status for a non-root node:
 * - `waiting` if the node already has a bound `chatId`
 * - `todo` if the node has no `chatId`
 */
export function getDefaultNodeStatus(node: Pick<MindNode, 'chatId'>): 'waiting' | 'todo' {
  return node.chatId && node.chatId.trim() ? 'waiting' : 'todo'
}

/**
 * Non-destructively restores any terminal (`decided` / `rejected`) non-root ancestor along
 * `startParentId -> ... -> root` back to its default pending status (`waiting` or `todo`).
 * Returns the IDs of ancestors that were unlocked.
 */
function unlockTerminalAncestorsInMap(
  nodes: Record<string, MindNode>,
  rootId: string,
  startParentId: string | null | undefined,
  now: number
): string[] {
  const unlockedAncestorIds: string[] = []
  const visited = new Set<string>()
  let curId: string | null = startParentId ?? null
  while (curId && !visited.has(curId)) {
    visited.add(curId)
    const curNode: MindNode | undefined = nodes[curId]
    if (!curNode) break
    const isRoot = curId === rootId || curNode.role === 'root' || curNode.parentId === null
    if (!isRoot && isTerminalNodeStatus(curNode.status)) {
      nodes[curId] = {
        ...curNode,
        status: getDefaultNodeStatus(curNode),
        updatedAt: now
      }
      unlockedAncestorIds.push(curId)
    }
    curId = curNode.parentId
  }
  return unlockedAncestorIds
}

export function addChildNode(
  tree: MindTree,
  parentId: string,
  input: AddChildInput
): AddChildResult {
  const parent = tree.nodes[parentId]
  if (!parent) {
    throw new Error(`找不到父节点: ${parentId}`)
  }
  const now = input.now ?? Date.now()
  const nodeId = input.id ?? generateId('node')
  const normalizedRole = normalizeBranchRole(input.role)
  const childStatus: NodeStatus = input.status ?? 'todo'
  const node: MindNode = {
    id: nodeId,
    parentId,
    role: normalizedRole,
    status: childStatus,
    title: input.title.trim() || '新分叉',
    prompt: input.prompt?.trim() ?? '',
    ...(input.optionSplit ? { optionSplit: true } : {}),
    conclusion: '',
    rejectReason: '',
    botName: input.botName ?? parent.botName ?? tree.rootBotName,
    createdAt: now,
    updatedAt: now,
    childrenOrder: []
  }

  const nextNodes: Record<string, MindNode> = {
    ...tree.nodes,
    [parentId]: {
      ...parent,
      childrenOrder: [...parent.childrenOrder, nodeId],
      updatedAt: now
    },
    [nodeId]: node
  }

  // Adding a non-terminal child invalidates any locked/rejected state along the ancestor chain;
  // restore terminal ancestors back to their default pending status non-destructively.
  const unlockedAncestorIds = !isTerminalNodeStatus(childStatus)
    ? unlockTerminalAncestorsInMap(nextNodes, tree.rootId, parentId, now)
    : []

  return {
    node,
    unlockedAncestorIds,
    tree: {
      ...tree,
      updatedAt: now,
      nodes: nextNodes
    }
  }
}

export const DECIDE_CHILDREN_INCOMPLETE_MESSAGE =
  '子节点没有完成锁定，需要完成锁定之后才能锁定当前节点的方案'

export const REJECT_CHILDREN_INCOMPLETE_MESSAGE =
  '子节点没有完成锁定或否决，需要所有子节点完成锁定或否决后才能否决当前节点的方案'

export type TerminalDecisionAction = 'decide' | 'reject'

export interface NodeTerminalCheckResult {
  allowed: boolean
  incompleteDescendants: MindNode[]
  message?: string
}

export function isTerminalNodeStatus(status: NodeStatus): boolean {
  return status === 'decided' || status === 'rejected'
}

/**
 * Returns all descendant nodes of `nodeId` (in deterministic DFS order) that have not yet
 * reached a terminal decision state (`decided` or `rejected`).
 */
export function getIncompleteDescendantNodes(tree: MindTree, nodeId: string): MindNode[] {
  const start = tree.nodes[nodeId]
  if (!start) return []

  const incomplete: MindNode[] = []
  const visited = new Set<string>([nodeId])

  const extraChildrenByParent = new Map<string, string[]>()
  for (const node of Object.values(tree.nodes)) {
    if (!node || !node.parentId) continue
    const parent = tree.nodes[node.parentId]
    if (parent && !parent.childrenOrder.includes(node.id)) {
      const list = extraChildrenByParent.get(node.parentId) ?? []
      list.push(node.id)
      extraChildrenByParent.set(node.parentId, list)
    }
  }

  function walk(parentId: string): void {
    const parent = tree.nodes[parentId]
    if (!parent) return
    const orderedIds = parent.childrenOrder ?? []
    const extraIds = extraChildrenByParent.get(parentId) ?? []
    for (const cid of [...orderedIds, ...extraIds]) {
      if (!cid || visited.has(cid)) continue
      const child = tree.nodes[cid]
      if (!child) continue
      visited.add(cid)
      if (!isTerminalNodeStatus(child.status)) {
        incomplete.push(child)
      }
      walk(cid)
    }
  }

  walk(nodeId)
  return incomplete
}

/**
 * Validates whether `nodeId` is allowed to enter a terminal decision state (`decided` / `rejected`):
 * - Leaf nodes (no descendants) are always allowed.
 * - Non-leaf nodes are allowed ONLY when every descendant is already `decided` or `rejected`.
 */
export function validateNodeCanFinalize(
  tree: MindTree,
  nodeId: string,
  action: TerminalDecisionAction
): NodeTerminalCheckResult {
  const incompleteDescendants = getIncompleteDescendantNodes(tree, nodeId)
  if (incompleteDescendants.length === 0) {
    return { allowed: true, incompleteDescendants: [] }
  }

  const coreMessage =
    action === 'decide'
      ? DECIDE_CHILDREN_INCOMPLETE_MESSAGE
      : REJECT_CHILDREN_INCOMPLETE_MESSAGE
  const previewNames = incompleteDescendants
    .slice(0, 3)
    .map((n) => `「${n.title || '未命名节点'}」`)
    .join('、')
  const suffix =
    incompleteDescendants.length > 3
      ? `（还有 ${incompleteDescendants.length} 个未完成子节点：${previewNames} 等）`
      : `（还有 ${incompleteDescendants.length} 个未完成子节点：${previewNames}）`

  return {
    allowed: false,
    incompleteDescendants,
    message: `${coreMessage}${suffix}`
  }
}

export function updateNode(
  tree: MindTree,
  nodeId: string,
  patch: Partial<
    Pick<
      MindNode,
      | 'title'
      | 'role'
      | 'status'
      | 'prompt'
      | 'conclusion'
      | 'rejectReason'
      | 'botName'
      | 'botId'
      | 'chatId'
      | 'chatTitle'
      | 'chatClosed'
      | 'lastSaid'
      | 'lastAsked'
      | 'lastActivityAt'
      | 'dispatchedAt'
      | 'dispatchBaselineVersion'
      | 'dispatchCount'
      | 'dispatchHistory'
      | 'dispatchRefNodeIds'
      | 'distillMeta'
      | 'queueMeta'
    >
  >,
  now = Date.now()
): MindTree {
  const existing = tree.nodes[nodeId]
  if (!existing) return tree

  if (patch.status === 'decided' || patch.status === 'rejected') {
    const check = validateNodeCanFinalize(
      tree,
      nodeId,
      patch.status === 'decided' ? 'decide' : 'reject'
    )
    if (!check.allowed) {
      throw new Error(check.message)
    }
  }

  const nextRole: NodeRole =
    existing.parentId === null
      ? 'root'
      : normalizeBranchRole(patch.role !== undefined ? patch.role : existing.role)

  const nextNode: MindNode = {
    ...existing,
    ...patch,
    // Root role cannot be changed away from root; branch roles normalize legacy values
    role: nextRole,
    updatedAt: now
  }

  const shouldClearQueueMeta =
    ('queueMeta' in patch && patch.queueMeta === undefined) ||
    (!('queueMeta' in patch) &&
      (patch.status === 'decided' || patch.status === 'rejected' || patch.status === 'chatting'))
  if (shouldClearQueueMeta) {
    delete nextNode.queueMeta
  }

  const shouldClearDispatchBaseline =
    ('dispatchBaselineVersion' in patch && !patch.dispatchBaselineVersion) ||
    (!('dispatchBaselineVersion' in patch) &&
      (patch.status === 'waiting' ||
        patch.status === 'decided' ||
        patch.status === 'rejected' ||
        patch.status === 'todo'))
  if (shouldClearDispatchBaseline) {
    delete nextNode.dispatchBaselineVersion
  }

  if ('dispatchRefNodeIds' in patch && patch.dispatchRefNodeIds === undefined) {
    delete nextNode.dispatchRefNodeIds
  }

  const nextTree: MindTree = {
    ...tree,
    updatedAt: now,
    nodes: {
      ...tree.nodes,
      [nodeId]: nextNode
    }
  }

  if (nodeId === tree.rootId) {
    if (patch.title !== undefined && patch.title.trim()) {
      nextTree.title = patch.title.trim()
      nextNode.title = patch.title.trim()
    }
    if (patch.botName !== undefined) {
      nextTree.rootBotName = patch.botName
    }
    if (patch.chatId !== undefined) {
      nextTree.rootChatId = patch.chatId
    }
    if (patch.chatTitle !== undefined) {
      nextTree.rootChatTitle = patch.chatTitle
    }
  }

  return nextTree
}

export function renameTree(tree: MindTree, nextTitle: string, now = Date.now()): MindTree {
  const clean = nextTitle.trim()
  if (!clean) return tree
  return updateNode(tree, tree.rootId, { title: clean }, now)
}

export function deleteNodeSubtree(tree: MindTree, nodeId: string, now = Date.now()): MindTree {
  if (nodeId === tree.rootId) {
    throw new Error('不能删除主线根节点')
  }
  const target = tree.nodes[nodeId]
  if (!target) return tree

  const toRemove = new Set<string>()
  const stack = [nodeId]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (toRemove.has(cur)) continue
    toRemove.add(cur)
    const node = tree.nodes[cur]
    if (node) {
      for (const cid of node.childrenOrder) stack.push(cid)
    }
  }

  const nextNodes: Record<string, MindNode> = {}
  for (const [id, node] of Object.entries(tree.nodes)) {
    if (toRemove.has(id)) continue
    if (id === target.parentId) {
      nextNodes[id] = {
        ...node,
        childrenOrder: node.childrenOrder.filter((cid) => cid !== nodeId),
        updatedAt: now
      }
    } else {
      nextNodes[id] = node
    }
  }

  return {
    ...tree,
    updatedAt: now,
    nodes: nextNodes
  }
}

export function getDescendantIds(tree: MindTree, nodeId: string): Set<string> {
  const descendants = new Set<string>()
  const start = tree.nodes[nodeId]
  if (!start) return descendants

  const stack = [...start.childrenOrder]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (cur === nodeId || descendants.has(cur)) continue
    const node = tree.nodes[cur]
    if (!node) continue
    descendants.add(cur)
    for (const cid of node.childrenOrder) {
      stack.push(cid)
    }
  }
  return descendants
}

/**
 * Atomically moves a non-root node (along with its entire descendant subtree) under `newParentId`.
 * Rejects moving the root node, attaching a node to itself, or attaching to any descendant (cycle guard).
 * Moving a node to its existing parent is an idempotent no-op.
 */
export function reparentNode(
  tree: MindTree,
  nodeId: string,
  newParentId: string,
  now = Date.now()
): MindTree {
  const node = tree.nodes[nodeId]
  if (!node) {
    throw new Error(`找不到要移动的分叉节点: ${nodeId}`)
  }
  if (nodeId === tree.rootId || node.role === 'root' || node.parentId === null) {
    throw new Error('不能移动主线根节点')
  }
  const newParent = tree.nodes[newParentId]
  if (!newParent) {
    throw new Error(`找不到目标父节点: ${newParentId}`)
  }
  if (nodeId === newParentId) {
    throw new Error('不能将节点挂到自身下')
  }

  const descendants = getDescendantIds(tree, nodeId)
  if (descendants.has(newParentId) || getAncestors(tree, newParentId).some((a) => a.id === nodeId)) {
    throw new Error('不能将节点挂到其子孙节点下')
  }

  if (node.parentId === newParentId && newParent.childrenOrder.includes(nodeId)) {
    return tree
  }

  const nextNodes: Record<string, MindNode> = { ...tree.nodes }

  if (node.parentId && node.parentId !== newParentId) {
    const oldParent = tree.nodes[node.parentId]
    if (oldParent) {
      nextNodes[oldParent.id] = {
        ...oldParent,
        childrenOrder: oldParent.childrenOrder.filter((cid) => cid !== nodeId),
        updatedAt: now
      }
    }
  }

  const nextNewChildren = newParent.childrenOrder.includes(nodeId)
    ? newParent.childrenOrder
    : [...newParent.childrenOrder, nodeId]

  nextNodes[newParentId] = {
    ...newParent,
    childrenOrder: nextNewChildren,
    updatedAt: now
  }

  nextNodes[nodeId] = {
    ...node,
    parentId: newParentId,
    updatedAt: now
  }

  return {
    ...tree,
    updatedAt: now,
    nodes: nextNodes
  }
}

/**
 * Computes a deterministic, runtime-independent version fingerprint for a chat snapshot
 * using `lastTurn.at || lastActivityAt` and a dual-32-bit FNV-1a digest of `lastSaid`.
 * Captures fast multi-turn follow-ups even when polling misses the intermediate `chatting` state.
 */
export function computeChatSourceVersion(
  chat: Pick<BotChatInfo, 'lastActivityAt' | 'lastSaid' | 'lastTurn'>
): string {
  const cleanSaid = (chat.lastSaid ?? '').replace(/\r\n/g, '\n').trim()
  const turnAt = typeof chat.lastTurn?.at === 'number' && chat.lastTurn.at > 0 ? chat.lastTurn.at : 0
  const activityAt =
    typeof chat.lastActivityAt === 'number' && chat.lastActivityAt > 0 ? chat.lastActivityAt : 0
  const ts = turnAt || activityAt
  if (!ts && !cleanSaid) return ''

  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < cleanSaid.length; i += 1) {
    const ch = cleanSaid.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= ch ^ ((i + 1) & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  const digest = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
  return `v1:${ts}:${cleanSaid.length}:${digest}`
}

/**
 * Freezes auto-distillation on terminal nodes (`decided` / `rejected`): clears any pending
 * candidate or transient distilling/error state while preserving `sourceVersion` & `lastAutoText`
 * so resetting back to `waiting` keeps the historical baseline.
 */
export function freezeDistillMeta(
  meta: NodeDistillMeta | undefined,
  now?: number
): NodeDistillMeta | undefined {
  if (!meta) return undefined
  const next: NodeDistillMeta = {
    ...(meta.sourceVersion ? { sourceVersion: meta.sourceVersion } : {}),
    ...(meta.subtreeSourceVersion ? { subtreeSourceVersion: meta.subtreeSourceVersion } : {}),
    ...(meta.lastAutoText !== undefined ? { lastAutoText: meta.lastAutoText } : {}),
    status: 'idle',
    ...(now !== undefined ? { updatedAt: now } : meta.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {})
  }
  return next
}

export function decideNode(
  tree: MindTree,
  nodeId: string,
  conclusion: string,
  now = Date.now()
): MindTree {
  const node = tree.nodes[nodeId]
  if (!node) return tree
  const check = validateNodeCanFinalize(tree, nodeId, 'decide')
  if (!check.allowed) {
    throw new Error(check.message)
  }
  const frozenMeta = freezeDistillMeta(node.distillMeta, now)
  return updateNode(
    tree,
    nodeId,
    {
      status: 'decided',
      conclusion: conclusion.trim() || node.conclusion || node.title,
      rejectReason: '',
      queueMeta: undefined,
      ...(frozenMeta ? { distillMeta: frozenMeta } : {})
    },
    now
  )
}

export function rejectNode(
  tree: MindTree,
  nodeId: string,
  rejectReason: string,
  now = Date.now()
): MindTree {
  const node = tree.nodes[nodeId]
  if (!node || node.id === tree.rootId) return tree
  const check = validateNodeCanFinalize(tree, nodeId, 'reject')
  if (!check.allowed) {
    throw new Error(check.message)
  }
  const frozenMeta = freezeDistillMeta(node.distillMeta, now)
  return updateNode(
    tree,
    nodeId,
    {
      status: 'rejected',
      rejectReason: rejectReason.trim(),
      queueMeta: undefined,
      ...(frozenMeta ? { distillMeta: frozenMeta } : {})
    },
    now
  )
}

/**
 * Resets a non-root node's status back to its default pending state:
 * - `waiting` if the node already has a bound `chatId`
 * - `todo` if the node has no `chatId`
 * Strictly non-destructive: keeps conclusion drafts, rejectReason, chatId, lastSaid, prompt,
 * chatClosed, and sibling option statuses intact.
 */
export function resetNodeStatus(
  tree: MindTree,
  nodeId: string,
  now = Date.now()
): MindTree {
  const node = tree.nodes[nodeId]
  if (!node) {
    throw new Error(`找不到要恢复默认状态的节点: ${nodeId}`)
  }
  if (nodeId === tree.rootId || node.role === 'root' || node.parentId === null) {
    throw new Error('主线根节点不支持恢复默认状态')
  }

  const defaultStatus: NodeStatus = getDefaultNodeStatus(node)
  if (node.status === defaultStatus && !node.queueMeta) {
    return tree
  }

  return updateNode(tree, nodeId, { status: defaultStatus, queueMeta: undefined }, now)
}

export function markNodeDispatched(
  tree: MindTree,
  nodeId: string,
  info: {
    botName: string
    botId?: string
    chatId?: string
    chatTitle?: string
    dispatchedAt?: number
    dispatchRefNodeIds?: string[]
    isFollowUp?: boolean
    followUpInstruction?: string
    dispatchBaselineVersion?: string
  }
): MindTree {
  const now = info.dispatchedAt ?? Date.now()
  const existing = tree.nodes[nodeId]
  if (!existing) return tree

  const resetMeta: NodeDistillMeta | undefined = existing.distillMeta
    ? {
        ...(existing.distillMeta.subtreeSourceVersion
          ? { subtreeSourceVersion: existing.distillMeta.subtreeSourceVersion }
          : {}),
        ...(existing.distillMeta.lastAutoText !== undefined
          ? { lastAutoText: existing.distillMeta.lastAutoText }
          : {}),
        status: 'idle',
        updatedAt: now
      }
    : undefined

  const cleanRefIds = Array.isArray(info.dispatchRefNodeIds)
    ? info.dispatchRefNodeIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : undefined
  const cleanInstruction =
    typeof info.followUpInstruction === 'string' && info.followUpInstruction.trim()
      ? info.followUpInstruction.trim()
      : undefined
  const cleanBotId =
    typeof info.botId === 'string' && info.botId.trim() ? info.botId.trim() : existing.botId
  const cleanBaseline =
    typeof info.dispatchBaselineVersion === 'string' && info.dispatchBaselineVersion.trim()
      ? info.dispatchBaselineVersion.trim()
      : undefined

  const prevCount =
    typeof existing.dispatchCount === 'number' && existing.dispatchCount > 0
      ? existing.dispatchCount
      : existing.chatId && existing.chatId.trim()
        ? 1
        : 0
  const nextDispatchCount = prevCount + 1

  const prevHistory = Array.isArray(existing.dispatchHistory) ? existing.dispatchHistory : []
  const newHistoryEntry: DispatchHistoryEntry = {
    dispatchedAt: now,
    ...(cleanInstruction ? { instruction: cleanInstruction } : {}),
    ...(cleanRefIds && cleanRefIds.length > 0 ? { refNodeIds: cleanRefIds } : {})
  }
  const nextDispatchHistory = [...prevHistory, newHistoryEntry].slice(-MAX_DISPATCH_HISTORY_ENTRIES)

  const refIdsPatch = info.isFollowUp
    ? { dispatchRefNodeIds: cleanRefIds && cleanRefIds.length > 0 ? cleanRefIds : undefined }
    : cleanRefIds && cleanRefIds.length > 0
      ? { dispatchRefNodeIds: cleanRefIds }
      : {}

  const updatedTree = updateNode(
    tree,
    nodeId,
    {
      botName: info.botName,
      ...(cleanBotId ? { botId: cleanBotId } : {}),
      chatId: info.chatId ?? existing.chatId,
      chatTitle: info.chatTitle ?? existing.chatTitle,
      chatClosed: false,
      status: 'chatting',
      dispatchedAt: now,
      dispatchBaselineVersion: cleanBaseline,
      dispatchCount: nextDispatchCount,
      dispatchHistory: nextDispatchHistory,
      ...refIdsPatch,
      queueMeta: undefined,
      ...(resetMeta ? { distillMeta: resetMeta } : {})
    },
    now
  )

  // Re-dispatching an existing node (or unlocking a terminal node into `chatting`) invalidates any
  // terminal (`decided` / `rejected`) ancestor along the parent chain, aligning with `addChildNode`.
  const shouldUnlockAncestors =
    (Boolean(info.isFollowUp) || isTerminalNodeStatus(existing.status)) &&
    nodeId !== updatedTree.rootId &&
    Boolean(existing.parentId)
  if (shouldUnlockAncestors) {
    const nextNodes: Record<string, MindNode> = { ...updatedTree.nodes }
    const unlockedAncestors = unlockTerminalAncestorsInMap(
      nextNodes,
      updatedTree.rootId,
      existing.parentId,
      now
    )
    if (unlockedAncestors.length > 0) {
      return {
        ...updatedTree,
        updatedAt: now,
        nodes: nextNodes
      }
    }
  }

  return updatedTree
}

export interface AutoDistillApplyResult {
  tree: MindTree
  applied: 'overwritten' | 'pending' | 'skipped'
}

/**
 * Returns true if a node is eligible to receive background auto-distillation:
 * allows unlocked `waiting` nodes, `todo` pure parent nodes, and `root` nodes,
 * while strictly excluding terminal (`decided` / `rejected`), active (`chatting`),
 * and queued (`queued`) nodes.
 */
export function isAutoDistillEligibleNode(tree: MindTree, node: MindNode | undefined): boolean {
  if (!node) return false
  if (
    node.status === 'decided' ||
    node.status === 'rejected' ||
    node.status === 'chatting' ||
    node.status === 'queued'
  ) {
    return false
  }
  return node.id === tree.rootId || node.status === 'waiting' || node.status === 'todo'
}

/**
 * Applies a background auto-distilled conclusion to an eligible unlocked node (`waiting`,
 * `todo` pure parent, or `root`) with Scheme-1A manual-edit protection:
 * - If `conclusion` is empty or matches `lastAutoText`, overwrites `conclusion` directly.
 * - If the user manually edited `conclusion` (`conclusion !== lastAutoText`), preserves
 *   `conclusion` untouched and stores the candidate in `distillMeta.pendingAutoConclusion`.
 * - If the node is locked (`decided` / `rejected`) or `chatting`, skips safely.
 */
export function applyAutoDistillResult(
  tree: MindTree,
  nodeId: string,
  input: {
    conclusion: string
    sourceVersion?: string
    subtreeSourceVersion?: string
    now?: number
  }
): AutoDistillApplyResult {
  const node = tree.nodes[nodeId]
  const cleanConclusion = input.conclusion.trim()
  if (!node || !cleanConclusion) {
    return { tree, applied: 'skipped' }
  }
  const now = input.now ?? Date.now()
  if (!isAutoDistillEligibleNode(tree, node)) {
    if (node.distillMeta?.status === 'distilling') {
      const nextMeta: NodeDistillMeta = {
        ...node.distillMeta,
        status: 'idle',
        updatedAt: now
      }
      return {
        tree: updateNode(tree, nodeId, { distillMeta: nextMeta }, now),
        applied: 'skipped'
      }
    }
    return { tree, applied: 'skipped' }
  }

  const nextSourceVersion = input.sourceVersion || node.distillMeta?.sourceVersion
  const nextSubtreeVersion =
    input.subtreeSourceVersion !== undefined
      ? input.subtreeSourceVersion
      : node.distillMeta?.subtreeSourceVersion

  const currentConclusion = node.conclusion.trim()
  const lastAuto = node.distillMeta?.lastAutoText?.trim() ?? ''
  const isUserEdited = currentConclusion.length > 0 && currentConclusion !== lastAuto

  if (!isUserEdited) {
    const nextMeta: NodeDistillMeta = {
      ...(nextSourceVersion ? { sourceVersion: nextSourceVersion } : {}),
      ...(nextSubtreeVersion ? { subtreeSourceVersion: nextSubtreeVersion } : {}),
      lastAutoText: cleanConclusion,
      status: 'idle',
      updatedAt: now
    }
    return {
      tree: updateNode(
        tree,
        nodeId,
        {
          conclusion: cleanConclusion,
          distillMeta: nextMeta
        },
        now
      ),
      applied: 'overwritten'
    }
  }

  // User manually edited conclusion: protect their text and stage candidate as pending
  const nextMeta: NodeDistillMeta = {
    ...(nextSourceVersion ? { sourceVersion: nextSourceVersion } : {}),
    ...(nextSubtreeVersion ? { subtreeSourceVersion: nextSubtreeVersion } : {}),
    ...(node.distillMeta?.lastAutoText !== undefined
      ? { lastAutoText: node.distillMeta.lastAutoText }
      : {}),
    pendingAutoConclusion: cleanConclusion,
    ...(nextSourceVersion ? { pendingSourceVersion: nextSourceVersion } : {}),
    ...(nextSubtreeVersion ? { pendingSubtreeSourceVersion: nextSubtreeVersion } : {}),
    status: 'idle',
    updatedAt: now
  }
  return {
    tree: updateNode(tree, nodeId, { distillMeta: nextMeta }, now),
    applied: 'pending'
  }
}

/**
 * Applies a user-initiated manual distillation ("✨ 提炼定论"): actively overwrites
 * `conclusion`, syncs `lastAutoText`, `sourceVersion` & `subtreeSourceVersion`,
 * and clears any pending banner.
 */
export function applyManualDistillResult(
  tree: MindTree,
  nodeId: string,
  input: {
    conclusion: string
    sourceVersion?: string
    subtreeSourceVersion?: string
    lastSaid?: string
    now?: number
  }
): MindTree {
  const node = tree.nodes[nodeId]
  const cleanConclusion = input.conclusion.trim()
  if (!node || !cleanConclusion) return tree
  const now = input.now ?? Date.now()
  const nextSourceVersion = input.sourceVersion || node.distillMeta?.sourceVersion
  const nextSubtreeVersion =
    input.subtreeSourceVersion !== undefined
      ? input.subtreeSourceVersion
      : node.distillMeta?.subtreeSourceVersion
  const nextMeta: NodeDistillMeta = {
    ...(nextSourceVersion ? { sourceVersion: nextSourceVersion } : {}),
    ...(nextSubtreeVersion ? { subtreeSourceVersion: nextSubtreeVersion } : {}),
    lastAutoText: cleanConclusion,
    status: 'idle',
    updatedAt: now
  }
  return updateNode(
    tree,
    nodeId,
    {
      conclusion: cleanConclusion,
      ...(input.lastSaid ? { lastSaid: input.lastSaid } : {}),
      distillMeta: nextMeta
    },
    now
  )
}

/**
 * Adopts `distillMeta.pendingAutoConclusion` into `node.conclusion`, syncing `lastAutoText`,
 * `sourceVersion` & `subtreeSourceVersion`, and clearing the pending banner.
 */
export function acceptPendingConclusion(
  tree: MindTree,
  nodeId: string,
  now = Date.now()
): MindTree {
  const node = tree.nodes[nodeId]
  const pending = node?.distillMeta?.pendingAutoConclusion?.trim()
  if (!node || !pending) return tree
  const nextSourceVersion = node.distillMeta?.pendingSourceVersion || node.distillMeta?.sourceVersion
  const nextSubtreeVersion =
    node.distillMeta?.pendingSubtreeSourceVersion !== undefined
      ? node.distillMeta.pendingSubtreeSourceVersion
      : node.distillMeta?.subtreeSourceVersion
  const nextMeta: NodeDistillMeta = {
    ...(nextSourceVersion ? { sourceVersion: nextSourceVersion } : {}),
    ...(nextSubtreeVersion ? { subtreeSourceVersion: nextSubtreeVersion } : {}),
    lastAutoText: pending,
    status: 'idle',
    updatedAt: now
  }
  return updateNode(
    tree,
    nodeId,
    {
      conclusion: pending,
      distillMeta: nextMeta
    },
    now
  )
}

/**
 * Dismisses `distillMeta.pendingAutoConclusion` while keeping the user's hand-edited `conclusion`.
 */
export function dismissPendingConclusion(
  tree: MindTree,
  nodeId: string,
  now = Date.now()
): MindTree {
  const node = tree.nodes[nodeId]
  if (!node || !node.distillMeta?.pendingAutoConclusion) return tree
  const nextMeta: NodeDistillMeta = {
    ...(node.distillMeta.sourceVersion ? { sourceVersion: node.distillMeta.sourceVersion } : {}),
    ...(node.distillMeta.subtreeSourceVersion
      ? { subtreeSourceVersion: node.distillMeta.subtreeSourceVersion }
      : {}),
    ...(node.distillMeta.lastAutoText !== undefined
      ? { lastAutoText: node.distillMeta.lastAutoText }
      : {}),
    status: 'idle',
    updatedAt: now
  }
  return updateNode(tree, nodeId, { distillMeta: nextMeta }, now)
}

export const AUTOMATION_ONCE_GRACE_MS = 180_000

const TERMINAL_DISPATCH_LINK_STATES = new Set([
  'completed',
  'done',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'stopped',
  'abandoned',
  'rejected',
  'expired',
  'settled',
  'timeout',
  'timed_out'
])

export interface ChatQueueSignals {
  automations?: readonly ChatAutomationInfo[]
  waitingItemsByBot?: Record<string, readonly WaitingBotItemInfo[]>
}

export interface ChatQueueEvaluation {
  isQueued: boolean
  queueMeta?: NodeQueueMeta
  timedOutMeta?: NodeQueueMeta
}

function compactQueueReason(raw?: string, maxChars = 160): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1).trimEnd()}…` : clean
}

function isSameQueueMeta(a?: NodeQueueMeta, b?: NodeQueueMeta): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.nextRunAt === b.nextRunAt &&
    a.reason === b.reason &&
    a.source === b.source &&
    Boolean(a.timedOut) === Boolean(b.timedOut)
  )
}

/**
 * Returns true if a bot item's link represents a still-active (non-timed-out) automation
 * or a non-terminal worker dispatch.
 */
export function isActiveItemLink(
  link: BotItemLinkInfo,
  options?: { now?: number; timedOutAutomationIds?: ReadonlySet<string> }
): boolean {
  const kind = (link.kind ?? '').trim().toLowerCase()
  if (kind === 'automation') {
    if (link.active !== true) return false
    if (link.ref && options?.timedOutAutomationIds?.has(link.ref)) return false
    if (
      typeof link.wakesAt === 'number' &&
      link.wakesAt > 0 &&
      typeof options?.now === 'number' &&
      options.now > link.wakesAt + AUTOMATION_ONCE_GRACE_MS
    ) {
      return false
    }
    return true
  }
  if (kind === 'dispatch') {
    if (typeof link.settledAt === 'number' && link.settledAt > 0) return false
    const st = typeof link.state === 'string' ? link.state.trim().toLowerCase() : ''
    if (!st) return false
    return !TERMINAL_DISPATCH_LINK_STATES.has(st)
  }
  return false
}

/**
 * Fuses Signal 1 (`orca automations list` one-shot relays) and Signal 2 (`orca bot item list
 * --status waiting`) for a single bound chat, applying the 3-minute grace/timeout fallback
 * and item anti-stale guard.
 */
export function evaluateChatQueueSignal(input: {
  chatId: string
  botName: string
  matched: Pick<BotChatInfo, 'lastActivityAt' | 'lastSaid' | 'lastTurn'>
  now: number
  queueSignals?: ChatQueueSignals
}): ChatQueueEvaluation {
  const { chatId, botName, matched, now, queueSignals } = input
  if (!queueSignals) return { isQueued: false }

  const automations = (queueSignals.automations ?? []).filter(
    (a) =>
      a.chatId === chatId &&
      a.enabled === true &&
      typeof a.onceBy === 'number' &&
      Number.isFinite(a.onceBy) &&
      a.onceBy > 0 &&
      !a.lastRunAt
  )

  const validAutos = automations
    .filter((a) => now <= a.onceBy! + AUTOMATION_ONCE_GRACE_MS)
    .sort((a, b) => a.onceBy! - b.onceBy!)
  const timedOutAutos = automations
    .filter((a) => now > a.onceBy! + AUTOMATION_ONCE_GRACE_MS)
    .sort((a, b) => b.onceBy! - a.onceBy!)
  const timedOutAutoIds = new Set(timedOutAutos.map((a) => a.id).filter(Boolean))

  const waitingItems = (queueSignals.waitingItemsByBot?.[botName] ?? []).filter(
    (item) => item.chatId === chatId
  )
  const itemHasActiveLink = (item: WaitingBotItemInfo): boolean =>
    (item.links ?? []).some((link) =>
      isActiveItemLink(link, { now, timedOutAutomationIds: timedOutAutoIds })
    )
  const sortedItems = [...waitingItems].sort((a, b) => {
    const aActive = itemHasActiveLink(a) ? 1 : 0
    const bActive = itemHasActiveLink(b) ? 1 : 0
    if (aActive !== bActive) return bActive - aActive
    return (b.waitAt ?? 0) - (a.waitAt ?? 0)
  })
  const bestItem = sortedItems[0]

  // Priority A: Valid un-triggered one-shot automation within 3-minute grace window
  const validAuto = validAutos[0]
  if (validAuto) {
    const reason = compactQueueReason(bestItem?.waitText) || compactQueueReason(validAuto.name)
    return {
      isQueued: true,
      queueMeta: {
        nextRunAt: validAuto.onceBy,
        ...(reason ? { reason } : {}),
        source: bestItem ? 'both' : 'automation'
      }
    }
  }

  // Priority B: Active non-timed-out link on a waiting item (e.g. active dispatch worker or live automation)
  if (bestItem && itemHasActiveLink(bestItem)) {
    const activeAutoLink = (bestItem.links ?? []).find(
      (link) =>
        link.kind === 'automation' &&
        isActiveItemLink(link, { now, timedOutAutomationIds: timedOutAutoIds }) &&
        typeof link.wakesAt === 'number' &&
        link.wakesAt > 0
    )
    const reason = compactQueueReason(bestItem.waitText) || compactQueueReason(bestItem.title)
    return {
      isQueued: true,
      queueMeta: {
        ...(activeAutoLink?.wakesAt ? { nextRunAt: activeAutoLink.wakesAt } : {}),
        ...(reason ? { reason } : {}),
        source: 'item'
      }
    }
  }

  const incomingSaid = matched.lastSaid?.trim() ?? ''
  const chatLatestTs = Math.max(matched.lastTurn?.at ?? 0, matched.lastActivityAt ?? 0)

  // Priority C: One-shot automation exceeded 3-minute grace without running -> fall back to waiting with timeout warning
  const timedOutAuto = timedOutAutos[0]
  if (timedOutAuto) {
    if (chatLatestTs <= timedOutAuto.onceBy! + AUTOMATION_ONCE_GRACE_MS) {
      const reason = compactQueueReason(bestItem?.waitText) || compactQueueReason(timedOutAuto.name)
      return {
        isQueued: false,
        timedOutMeta: {
          nextRunAt: timedOutAuto.onceBy,
          ...(reason ? { reason } : {}),
          source: bestItem ? 'both' : 'automation',
          timedOut: true
        }
      }
    }
    return { isQueued: false }
  }

  // Priority D: Waiting item without active link -> anti-stale guard requires no newer substantive reply after wait.at
  if (bestItem && typeof bestItem.waitAt === 'number' && bestItem.waitAt > 0) {
    const hasNewerReplyAfterWait = chatLatestTs > bestItem.waitAt && incomingSaid.length > 0
    if (!hasNewerReplyAfterWait) {
      const reason = compactQueueReason(bestItem.waitText) || compactQueueReason(bestItem.title)
      return {
        isQueued: true,
        queueMeta: {
          ...(reason ? { reason } : {}),
          source: 'item'
        }
      }
    }
  }

  return { isQueued: false }
}

export interface DistillCandidate {
  nodeId: string
  sourceVersion: string
}

export interface ChatStatusRefreshResult {
  tree: MindTree
  changedNodeIds: string[]
  waitingNodeIds: string[]
  queuedNodeIds: string[]
  timedOutNodeIds: string[]
  chattingNodeIds: string[]
  distillCandidates: DistillCandidate[]
}

/**
 * Refreshes bound nodes using latest read-only `orca bot chats` snapshots, optional
 * `orca worktree ps` runtime activity (including active child workers), and optional
 * dual queue signals (`automations list` + `bot item list --status waiting`).
 *
 * State transition rules (only for non-root `chatting` / `queued` / `waiting` nodes;
 * `todo`, `decided`, and `rejected` statuses are NEVER overwritten):
 * - Priority 1 — Active (`lastTurn.state === 'open'`, own agent working, or active descendant worker):
 *   strictly overrides `queued` -> stays/flips to `chatting` and clears `queueMeta`.
 * - Priority 2 — Queued (valid un-triggered one-shot automation within 3min grace, or waiting item
 *   passing anti-stale guard) while `!isBusy`: enters/stays `queued` with `queueMeta`; NEVER enters
 *   `waitingNodeIds` or `distillCandidates`.
 * - Priority 3 — Idle & not queued: `chatting` flips to `waiting` once settled/replied; `queued`
 *   flips to `waiting` (attaching `timedOut: true` if a one-shot relay exceeded 3min grace without firing).
 */
export function applyChatStatusRefresh(
  tree: MindTree,
  chatsByBot: Record<string, BotChatInfo[]>,
  now = Date.now(),
  runtimeByChatId?: Record<string, ChatRuntimeState>,
  queueSignals?: ChatQueueSignals
): ChatStatusRefreshResult {
  let mutated = false
  const changedNodeIds: string[] = []
  const waitingNodeIds: string[] = []
  const queuedNodeIds: string[] = []
  const timedOutNodeIds: string[] = []
  const chattingNodeIds: string[] = []
  const distillCandidates: DistillCandidate[] = []
  const nextNodes: Record<string, MindNode> = { ...tree.nodes }

  for (const node of Object.values(tree.nodes)) {
    if (!node.chatId || !node.botName) continue
    const chats = chatsByBot[node.botName]
    if (!chats) continue
    const cleanNodeChatId = node.chatId
      .trim()
      .replace(/^chat:/, '')
      .replace(/^orca_session_id:/, '')
    const matched = chats.find((c) => c.id === node.chatId || c.id === cleanNodeChatId)
    if (!matched) continue

    const incomingSaid = matched.lastSaid?.trim() ?? ''
    const incomingActivity = matched.lastActivityAt ?? 0
    const prevSaid = node.lastSaid?.trim() ?? ''
    const dispatchedAt = node.dispatchedAt ?? 0
    const baselineTs = Math.max(node.lastActivityAt ?? 0, dispatchedAt)

    const isManagedBranch =
      node.id !== tree.rootId &&
      (node.status === 'chatting' || node.status === 'queued' || node.status === 'waiting')

    const runtime = runtimeByChatId?.[cleanNodeChatId] ?? runtimeByChatId?.[matched.id]
    const turnState = matched.lastTurn?.state?.toLowerCase()
    const turnOpen = turnState === 'open'
    const turnSettled = turnState === 'settled'
    const runtimeBusy = Boolean(runtime?.agentActive || runtime?.hasActiveChildWorker)
    const isBusy = turnOpen || runtimeBusy

    const queueEval: ChatQueueEvaluation =
      isManagedBranch && !isBusy
        ? evaluateChatQueueSignal({
            chatId: matched.id || cleanNodeChatId,
            botName: node.botName,
            matched,
            now,
            queueSignals
          })
        : { isQueued: false }

    let nextStatus: NodeStatus = node.status
    let nextQueueMeta: NodeQueueMeta | undefined = node.queueMeta
    const incomingVersion = computeChatSourceVersion(matched)
    const dispatchBaseline = node.dispatchBaselineVersion?.trim() || ''

    if (isManagedBranch) {
      if (isBusy) {
        nextStatus = 'chatting'
        nextQueueMeta = undefined
      } else if (queueEval.isQueued) {
        nextStatus = 'queued'
        nextQueueMeta = queueEval.queueMeta
      } else if (node.status === 'chatting') {
        const turnAt = matched.lastTurn?.at ?? incomingActivity
        if (dispatchBaseline) {
          // Follow-up dispatch guard: never treat the pre-dispatch settled turn / previous `lastSaid`
          // as completion of the new round; require a version change plus a fresh turn or reply.
          const hasFreshVersion = Boolean(incomingVersion) && incomingVersion !== dispatchBaseline
          const hasTurnAfterDispatch = dispatchedAt > 0 && turnAt >= dispatchedAt - 5_000
          const hasActivityAfterDispatch = dispatchedAt > 0 && incomingActivity > dispatchedAt
          const hasDistinctReply = incomingSaid.length > 0 && incomingSaid !== prevSaid
          const hasNewReply =
            incomingSaid.length > 0 &&
            hasFreshVersion &&
            (hasDistinctReply || hasActivityAfterDispatch || hasTurnAfterDispatch)
          const isSettledReady =
            turnSettled &&
            hasFreshVersion &&
            (hasTurnAfterDispatch || hasDistinctReply || hasActivityAfterDispatch)

          if (isSettledReady || hasNewReply) {
            nextStatus = 'waiting'
            nextQueueMeta = queueEval.timedOutMeta
          } else {
            nextQueueMeta = undefined
          }
        } else {
          const hasNewReply =
            incomingSaid.length > 0 &&
            (incomingSaid !== prevSaid || incomingActivity > baselineTs)
          const isSettledReady =
            turnSettled &&
            (incomingSaid.length > 0 || (dispatchedAt > 0 && turnAt >= dispatchedAt - 5_000))
          const isHealedStuck =
            !turnState &&
            incomingSaid.length > 0 &&
            prevSaid.length > 0 &&
            incomingSaid === prevSaid &&
            (dispatchedAt === 0 || incomingActivity >= dispatchedAt - 5_000)

          if (isSettledReady || hasNewReply || isHealedStuck) {
            nextStatus = 'waiting'
            nextQueueMeta = queueEval.timedOutMeta
          } else {
            nextQueueMeta = undefined
          }
        }
      } else if (node.status === 'queued') {
        nextStatus = 'waiting'
        nextQueueMeta = queueEval.timedOutMeta
      } else if (node.status === 'waiting') {
        if (queueEval.timedOutMeta) {
          nextQueueMeta = queueEval.timedOutMeta
        } else if (node.queueMeta?.timedOut) {
          // Preserve timeout reminder on `waiting` until node re-enters `chatting` or terminal state
          nextQueueMeta = node.queueMeta
        } else {
          nextQueueMeta = undefined
        }
      }
    }

    const statusChanged = nextStatus !== node.status
    const isTimeoutFallback =
      nextStatus === 'waiting' &&
      nextQueueMeta?.timedOut === true &&
      (node.status === 'queued' || !node.queueMeta?.timedOut)
    let nextDistillMeta = node.distillMeta
    let distillMetaChanged = false

    // Evaluate auto-distill trigger & cold-start baseline seeding for active `waiting` branches
    // Strictly excludes `queued` nodes and avoids false auto-distill on timeout fallback without a fresh reply
    if (isManagedBranch && nextStatus === 'waiting' && !isBusy) {
      const hasContent = Boolean(incomingVersion) && (incomingSaid.length > 0 || turnSettled)
      if (hasContent) {
        const prevVersion = node.distillMeta?.sourceVersion
        const pendingVersion = node.distillMeta?.pendingSourceVersion
        const alreadyHandled =
          incomingVersion === prevVersion || incomingVersion === pendingVersion
        const flippedToWaitingNormally =
          statusChanged && nextStatus === 'waiting' && nextQueueMeta?.timedOut !== true
        const hasFreshReplyOnWaiting =
          incomingSaid.length > 0 &&
          ((prevSaid.length > 0 && incomingSaid !== prevSaid) ||
            ((node.lastActivityAt ?? 0) > 0 && incomingActivity > (node.lastActivityAt ?? 0)))

        if (!alreadyHandled) {
          const shouldTrigger =
            flippedToWaitingNormally ||
            Boolean(prevVersion && incomingVersion !== prevVersion) ||
            (!node.conclusion.trim() && hasFreshReplyOnWaiting) ||
            hasFreshReplyOnWaiting

          if (shouldTrigger) {
            distillCandidates.push({ nodeId: node.id, sourceVersion: incomingVersion })
          } else if (!prevVersion) {
            // Cold-start storm guard: seed baseline version on legacy `waiting` nodes without distilling
            nextDistillMeta = {
              ...(node.distillMeta ?? {}),
              sourceVersion: incomingVersion,
              status: node.distillMeta?.status ?? 'idle'
            }
            distillMetaChanged = true
          }
        }
      }
    }

    const queueMetaChanged = !isSameQueueMeta(node.queueMeta, nextQueueMeta)
    const metaChanged =
      (incomingSaid.length > 0 && incomingSaid !== prevSaid) ||
      (incomingActivity > 0 && incomingActivity !== (node.lastActivityAt ?? 0)) ||
      Boolean(matched.closed) !== Boolean(node.chatClosed) ||
      Boolean(matched.title && matched.title !== node.chatTitle) ||
      distillMetaChanged ||
      queueMetaChanged

    if (statusChanged || metaChanged) {
      mutated = true
      if (statusChanged) {
        changedNodeIds.push(node.id)
        if (nextStatus === 'waiting') {
          if (nextQueueMeta?.timedOut === true) {
            timedOutNodeIds.push(node.id)
          } else {
            waitingNodeIds.push(node.id)
          }
        } else if (nextStatus === 'queued') {
          queuedNodeIds.push(node.id)
        } else if (nextStatus === 'chatting') {
          chattingNodeIds.push(node.id)
        }
      } else if (isTimeoutFallback) {
        timedOutNodeIds.push(node.id)
      }

      const updatedNode: MindNode = {
        ...node,
        status: nextStatus,
        lastSaid: incomingSaid || node.lastSaid,
        lastAsked: matched.lastAsked ?? node.lastAsked,
        lastActivityAt: incomingActivity || node.lastActivityAt,
        chatClosed: Boolean(matched.closed),
        chatTitle: matched.title || node.chatTitle,
        ...(nextDistillMeta ? { distillMeta: nextDistillMeta } : {}),
        ...(nextQueueMeta ? { queueMeta: nextQueueMeta } : {}),
        updatedAt: statusChanged ? now : node.updatedAt
      }
      if (!nextQueueMeta) {
        delete updatedNode.queueMeta
      }
      if (nextStatus !== 'chatting') {
        delete updatedNode.dispatchBaselineVersion
      }
      nextNodes[node.id] = updatedNode
    }
  }

  if (!mutated) {
    return {
      tree,
      changedNodeIds: [],
      waitingNodeIds: [],
      queuedNodeIds: [],
      timedOutNodeIds: [],
      chattingNodeIds: [],
      distillCandidates
    }
  }

  return {
    changedNodeIds,
    waitingNodeIds,
    queuedNodeIds,
    timedOutNodeIds,
    chattingNodeIds,
    distillCandidates,
    tree: {
      ...tree,
      updatedAt: changedNodeIds.length > 0 ? now : tree.updatedAt,
      nodes: nextNodes
    }
  }
}

export function getTreeProgress(tree: MindTree): TreeProgress {
  const counts: TreeProgress = {
    decided: 0,
    rejected: 0,
    waiting: 0,
    queued: 0,
    chatting: 0,
    todo: 0,
    total: 0
  }
  for (const node of Object.values(tree.nodes)) {
    if (node.id === tree.rootId) continue
    counts.total += 1
    if (counts[node.status] !== undefined) {
      counts[node.status] += 1
    }
  }
  return counts
}

export interface TreeSearchMatch {
  tree: MindTree
  progress: TreeProgress
  matchedSnippets: string[]
}

/**
 * Searches trees across tree title, all node titles, conclusions, prompts, reject reasons,
 * and bot names. Results are ALWAYS strictly sorted by `updatedAt` descending.
 */
export function searchTrees(trees: readonly MindTree[], query: string): TreeSearchMatch[] {
  const q = query.trim().toLowerCase()
  const sorted = [...trees].sort((a, b) => b.updatedAt - a.updatedAt)

  const results: TreeSearchMatch[] = []
  for (const tree of sorted) {
    if (!q) {
      results.push({
        tree,
        progress: getTreeProgress(tree),
        matchedSnippets: []
      })
      continue
    }

    const snippets: string[] = []
    let hit = false

    if (
      tree.title.toLowerCase().includes(q) ||
      tree.rootBotName.toLowerCase().includes(q) ||
      (tree.rootChatTitle ?? '').toLowerCase().includes(q)
    ) {
      hit = true
    }

    for (const node of Object.values(tree.nodes)) {
      if (node.id === tree.rootId && !node.conclusion) continue
      if (node.title.toLowerCase().includes(q)) {
        hit = true
        snippets.push(`分叉：${node.title}`)
      } else if (node.conclusion.toLowerCase().includes(q)) {
        hit = true
        snippets.push(`定论：${node.conclusion}`)
      } else if ((node.prompt ?? '').toLowerCase().includes(q)) {
        hit = true
        snippets.push(`问题：${node.prompt}`)
      } else if (node.rejectReason.toLowerCase().includes(q)) {
        hit = true
        snippets.push(`否决：${node.rejectReason}`)
      } else if ((node.botName ?? '').toLowerCase().includes(q)) {
        hit = true
      }
    }

    if (hit) {
      results.push({
        tree,
        progress: getTreeProgress(tree),
        matchedSnippets: snippets.slice(0, 2)
      })
    }
  }

  return results
}

export function getAncestors(tree: MindTree, nodeId: string): MindNode[] {
  const chain: MindNode[] = []
  const seen = new Set<string>()
  let cur = tree.nodes[nodeId]?.parentId ?? null
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const node = tree.nodes[cur]
    if (!node) break
    chain.unshift(node)
    cur = node.parentId
  }
  return chain
}

export function getDepthFirstNodes(tree: MindTree): Array<{ node: MindNode; depth: number }> {
  const out: Array<{ node: MindNode; depth: number }> = []
  const visited = new Set<string>()

  function walk(id: string, depth: number): void {
    if (visited.has(id)) return
    const node = tree.nodes[id]
    if (!node) return
    visited.add(id)
    out.push({ node, depth })
    for (const cid of node.childrenOrder) {
      walk(cid, depth + 1)
    }
  }

  walk(tree.rootId, 0)
  return out
}

export function getChattingNodes(tree: MindTree): MindNode[] {
  return Object.values(tree.nodes).filter(
    (n) => n.id !== tree.rootId && n.status === 'chatting' && Boolean(n.chatId)
  )
}

export function getSyncableNodes(tree: MindTree): MindNode[] {
  return Object.values(tree.nodes).filter(
    (n) =>
      n.id !== tree.rootId &&
      Boolean(n.chatId) &&
      Boolean(n.botName) &&
      (n.status === 'chatting' || n.status === 'queued' || n.status === 'waiting')
  )
}
