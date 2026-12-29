import {
  cleanAssistantMessageForDistill,
  isPlaceholderConclusionBody,
  trimSentenceCleanly
} from './distill.ts'
import { getAncestors, getDepthFirstNodes } from './tree.ts'
import {
  isValidChatId,
  normalizeChatId,
  normalizeNodeRole,
  ROLE_META,
  type MergeDraftItem,
  type MindNode,
  type MindTree,
  type NodeRole
} from './types.ts'

export interface DispatchPayload {
  subject: string
  body: string
}

export interface DispatchReferenceSession {
  node: MindNode
  chatId: string
  lineagePath: string
  botName?: string
  chatClosed: boolean
}

export const MAX_DISPATCH_ROOT_BACKGROUND_ITEMS = 4
export const MAX_DISPATCH_ROOT_BACKGROUND_CHARS = 360
export const MAX_DISPATCH_LOCKED_ITEMS = 12
export const MAX_DISPATCH_LOCKED_CHARS = 2400
export const MAX_DISPATCH_LOCKED_NODE_POINTS = 4
export const MAX_DISPATCH_LOCKED_NODE_ROLLUP_CHARS = 480
export const MAX_DISPATCH_PARENT_BRIEF_CHARS = 320
export const MAX_DISPATCH_PARALLEL_SIBLINGS = 8
export const MAX_DISPATCH_REFERENCE_SESSIONS = 8

const NUMBERED_POINT_LINE_RE = /^\d+[.)、．](?!\d)\s*\S/
const SUBTREE_SCOPED_POINT_LINE_RE =
  /^\d+[.)、．](?!\d)\s*(?:[\u4e00-\u9fff]{2,4}[：:])?\s*(?:已否决)?[「【]([^」】]+)[」】]/

function splitNonEmptyLines(raw: string): string[] {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

function truncateTextHard(text: string, maxChars: number): string {
  const s = text.trim()
  if (s.length <= maxChars) return s
  if (maxChars <= 1) return s.slice(0, Math.max(0, maxChars))

  let candidate = trimSentenceCleanly(s, Math.max(12, maxChars - 1))
  if (candidate.length > maxChars && maxChars > 16) {
    candidate = trimSentenceCleanly(s, Math.max(12, maxChars - 13))
  }
  if (candidate.length <= maxChars) {
    if (candidate.endsWith('…')) return candidate
    const withoutTailPunct = candidate.replace(/[，,；;：:、。！？!?]+$/, '').trimEnd()
    if (withoutTailPunct.length > 0 && withoutTailPunct.length + 1 <= maxChars) {
      return `${withoutTailPunct}…`
    }
    return candidate.length + 1 <= maxChars ? `${candidate}…` : `${candidate.slice(0, maxChars - 1).trimEnd()}…`
  }
  return `${s.slice(0, maxChars - 1).trimEnd()}…`
}

function collectNonRootNodeTitleSet(tree: MindTree): Set<string> {
  const titles = new Set<string>()
  for (const candidate of Object.values(tree.nodes)) {
    if (!candidate || candidate.id === tree.rootId) continue
    const title = candidate.title?.trim().toLowerCase()
    if (title) titles.add(title)
  }
  return titles
}

function isAutoSubtreeRollupConclusion(
  tree: MindTree,
  root: MindNode,
  trimmed: string,
  lines: readonly string[]
): boolean {
  const hasSubtreeVersion = Boolean(root.distillMeta?.subtreeSourceVersion?.trim())
  const lastAuto = root.distillMeta?.lastAutoText?.trim() ?? ''

  // 1. Definite metadata match: root.conclusion is an unmodified subtree distillation rollup.
  if (hasSubtreeVersion && lastAuto && trimmed === lastAuto) {
    return true
  }

  const numberedLines = lines.filter((line) => NUMBERED_POINT_LINE_RE.test(line))
  if (numberedLines.length === 0) {
    return false
  }

  // 2. Over-cap numbered list (> 4 items): single-node distillation is capped at 4 items,
  //    so 5+ numbered points on root is a multi-branch rollup ledger (including legacy trees
  //    without distillMeta or rollups slightly tweaked by hand).
  if (numberedLines.length > MAX_DISPATCH_ROOT_BACKGROUND_ITEMS) {
    return true
  }

  // 3. Explicit leaf-scoped rollup lines (`1. 改动点：「子节点标题」...`) referencing real child nodes.
  const childTitles = collectNonRootNodeTitleSet(tree)
  if (childTitles.size > 0) {
    let matchedChildScopeCount = 0
    for (const line of numberedLines) {
      const m = line.match(SUBTREE_SCOPED_POINT_LINE_RE)
      if (!m) continue
      const scope = m[1].trim().toLowerCase()
      const tailScope = scope.split(/\s*→\s*/).pop()?.trim() ?? ''
      if (childTitles.has(scope) || (tailScope && childTitles.has(tailScope))) {
        matchedChildScopeCount += 1
      }
    }
    if (hasSubtreeVersion && matchedChildScopeCount >= 1) {
      return true
    }
    if (matchedChildScopeCount >= 2) {
      return true
    }
  }

  return false
}

/**
 * Extracts concise root-level background for dispatch prompts while blocking auto-distilled
 * subtree rollup ledgers (which can contain dozens or hundreds of historical leaf conclusions
 * already governed by Scheme-2A neighbor filtering in `collectDispatchLockedLines`).
 */
function extractDispatchRootBackground(tree: MindTree, root: MindNode | undefined): string {
  const trimmed = root?.conclusion?.trim() ?? ''
  if (!root || !trimmed || isPlaceholderConclusionBody(trimmed)) {
    return ''
  }

  const lines = splitNonEmptyLines(trimmed)
  if (lines.length === 0) return ''
  if (isAutoSubtreeRollupConclusion(tree, root, trimmed, lines)) {
    return ''
  }

  if (
    lines.length <= MAX_DISPATCH_ROOT_BACKGROUND_ITEMS &&
    trimmed.length <= MAX_DISPATCH_ROOT_BACKGROUND_CHARS
  ) {
    return trimmed
  }

  const keptLines: string[] = []
  let usedChars = 0
  let truncated = lines.length > MAX_DISPATCH_ROOT_BACKGROUND_ITEMS

  for (const line of lines.slice(0, MAX_DISPATCH_ROOT_BACKGROUND_ITEMS)) {
    const sep = keptLines.length > 0 ? 1 : 0
    const remaining = MAX_DISPATCH_ROOT_BACKGROUND_CHARS - usedChars - sep
    if (remaining <= 0) {
      truncated = true
      break
    }
    if (line.length <= remaining) {
      keptLines.push(line)
      usedChars += sep + line.length
      continue
    }
    if (keptLines.length === 0 || remaining >= 24) {
      const clipped = truncateTextHard(line, remaining)
      keptLines.push(clipped)
      usedChars += sep + clipped.length
    }
    truncated = true
    break
  }

  const joined = keptLines.join('\n').trim()
  if (!joined) return ''
  if (!truncated || joined.endsWith('…')) {
    return joined
  }
  const withoutTailPunct = joined.replace(/[，,；;：:、。！？!?]+$/, '').trimEnd()
  if (withoutTailPunct.length > 0 && withoutTailPunct.length + 1 <= MAX_DISPATCH_ROOT_BACKGROUND_CHARS) {
    return `${withoutTailPunct}…`
  }
  return joined.length + 1 <= MAX_DISPATCH_ROOT_BACKGROUND_CHARS
    ? `${joined}…`
    : `${joined.slice(0, MAX_DISPATCH_ROOT_BACKGROUND_CHARS - 1).trimEnd()}…`
}

/**
 * Compresses an oversized multi-point numbered rollup conclusion (> 4 points) on a locked
 * intermediate ancestor/sibling/descendant node so a single rolled-up branch cannot dump
 * dozens of historical details or starve sibling budget in `collectDispatchLockedLines`.
 * Single-line text and normal 1~4 point conclusions are preserved verbatim.
 */
function formatDispatchLockedConclusion(conclusion: string): string {
  const lines = splitNonEmptyLines(conclusion)
  if (lines.length <= MAX_DISPATCH_LOCKED_NODE_POINTS) {
    return conclusion
  }
  const numberedLines = lines.filter((line) => NUMBERED_POINT_LINE_RE.test(line))
  if (numberedLines.length <= MAX_DISPATCH_LOCKED_NODE_POINTS) {
    return conclusion
  }

  const kept: string[] = []
  let usedChars = 0
  for (const line of numberedLines.slice(0, MAX_DISPATCH_LOCKED_NODE_POINTS)) {
    const sep = kept.length > 0 ? 1 : 0
    if (kept.length > 0 && usedChars + sep + line.length > MAX_DISPATCH_LOCKED_NODE_ROLLUP_CHARS) {
      break
    }
    const piece =
      kept.length === 0 && line.length > MAX_DISPATCH_LOCKED_NODE_ROLLUP_CHARS
        ? truncateTextHard(line, MAX_DISPATCH_LOCKED_NODE_ROLLUP_CHARS)
        : line
    kept.push(piece)
    usedChars += sep + piece.length
  }

  const omitted = numberedLines.length - kept.length
  const summary = kept.join(' ')
  return omitted > 0 ? `${summary}（其余 ${omitted} 条明细已省略）` : summary
}

function formatUndecidedParentBrief(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || isPlaceholderConclusionBody(trimmed)) return ''

  const lines = splitNonEmptyLines(trimmed)
  const numberedLines = lines.filter((line) => NUMBERED_POINT_LINE_RE.test(line))
  if (numberedLines.length > MAX_DISPATCH_LOCKED_NODE_POINTS) {
    const suffixReserve = 16
    const contentBudget = Math.max(40, MAX_DISPATCH_PARENT_BRIEF_CHARS - suffixReserve)
    const kept: string[] = []
    let usedChars = 0
    for (const line of numberedLines.slice(0, MAX_DISPATCH_LOCKED_NODE_POINTS)) {
      const sep = kept.length > 0 ? 1 : 0
      if (kept.length > 0 && usedChars + sep + line.length > contentBudget) {
        break
      }
      const piece =
        kept.length === 0 && line.length > contentBudget
          ? truncateTextHard(line, contentBudget)
          : line
      kept.push(piece)
      usedChars += sep + piece.length
    }
    const omitted = numberedLines.length - kept.length
    const base = kept.join(' ')
    const withSuffix = omitted > 0 ? `${base}（其余 ${omitted} 条已省略）` : base
    return withSuffix.length <= MAX_DISPATCH_PARENT_BRIEF_CHARS
      ? withSuffix
      : truncateTextHard(withSuffix, MAX_DISPATCH_PARENT_BRIEF_CHARS)
  }

  const singleLine = lines.join(' ').replace(/\s+/g, ' ').trim()
  return truncateTextHard(singleLine, MAX_DISPATCH_PARENT_BRIEF_CHARS)
}

interface DispatchLockedItem {
  line: string
  // 4a: children of undecided siblings; 4b: children of decided siblings.
  priority: 1 | 2 | 3 | 4 | 5
}

function collectDispatchLockedLines(
  tree: MindTree,
  node: MindNode,
  ancestors: readonly MindNode[]
): string[] {
  const items: DispatchLockedItem[] = []
  const visited = new Set<string>([tree.rootId, node.id])

  function appendLocked(
    candidate: MindNode,
    priority: DispatchLockedItem['priority'],
    title = candidate.title
  ): boolean {
    const conclusion = candidate.conclusion?.trim()
    if (
      candidate.id === tree.rootId ||
      candidate.id === node.id ||
      candidate.status !== 'decided' ||
      !conclusion
    ) {
      return false
    }
    const formatted = formatDispatchLockedConclusion(conclusion)
    items.push({ line: `- 【${title}】${formatted}`, priority })
    return true
  }

  for (const ancestor of ancestors) {
    if (visited.has(ancestor.id)) continue
    visited.add(ancestor.id)
    appendLocked(ancestor, 1)
  }

  // Walk only C's subtree, stopping at the first usable locked conclusion on each branch.
  const descendants = [...(node.childrenOrder ?? [])].reverse()
  while (descendants.length > 0) {
    const id = descendants.pop()!
    if (visited.has(id)) continue
    visited.add(id)
    const child = tree.nodes[id]
    if (!child) continue
    if (!appendLocked(child, 2)) {
      descendants.push(...[...(child.childrenOrder ?? [])].reverse())
    }
  }

  const parent = node.parentId ? tree.nodes[node.parentId] : undefined
  const siblings: MindNode[] = []
  // Reserve all siblings first so a malformed child link cannot demote a sibling to a niece.
  for (const id of parent?.childrenOrder ?? []) {
    if (visited.has(id)) continue
    visited.add(id)
    const sibling = tree.nodes[id]
    if (sibling) siblings.push(sibling)
  }
  for (const sibling of siblings) {
    appendLocked(sibling, 3)
    for (const id of sibling.childrenOrder ?? []) {
      if (visited.has(id)) continue
      visited.add(id)
      const child = tree.nodes[id]
      if (child) {
        appendLocked(
          child,
          sibling.status === 'decided' ? 5 : 4,
          `${sibling.title} → ${child.title}`
        )
      }
    }
  }

  let chars = items.reduce((sum, item) => sum + item.line.length, 0) + Math.max(0, items.length - 1)
  const overBudget = () =>
    items.length > MAX_DISPATCH_LOCKED_ITEMS || chars > MAX_DISPATCH_LOCKED_CHARS
  // Fold 4b → 4a → siblings → descendants, retaining earlier entries within each class.
  // Ancestors are a prerequisite floor: their text alone may exceed these soft limits.
  for (const priority of [5, 4, 3, 2]) {
    for (let i = items.length - 1; i >= 0 && overBudget(); i -= 1) {
      if (items[i].priority !== priority) continue
      chars -= items[i].line.length + (items.length > 1 ? 1 : 0)
      items.splice(i, 1)
    }
  }
  return items.map((item) => item.line)
}

function getPromptFieldLabel(role: NodeRole): string {
  switch (role) {
    case 'explore':
      return '具体要查清的问题'
    case 'implement':
      return '具体要改动 / 落地的内容'
    case 'decision':
    default:
      return '具体要决策的点'
  }
}

function getRoleTaskGuidance(
  role: NodeRole,
  options?: { isSingleOptionFocus?: boolean; nodeTitle?: string }
): string {
  if (options?.isSingleOptionFocus && role !== 'implement') {
    const titleLabel = options.nodeTitle ? `「${options.nodeTitle}」` : '当前选项'
    if (role === 'explore') {
      return `本次只聚焦查清并深挖单个候选选项${titleLabel}的原理细节、核心优缺点、适用前提与潜在风险边界，并与同级平行选项划清边界；**不拍板、不动手改代码，也不要再发散重列多套新方案**。`
    }
    return `本次只聚焦深挖单个候选选项${titleLabel}的核心优缺点、适用前提、改造成本与潜在风险，并与同级平行选项划清适用边界；**不要再重新发散列出多套新方案**。`
  }
  switch (role) {
    case 'explore':
      return '本次聚焦搞懂问题、查清原因与摸清现状/原理边界，**不拍板做最终取舍、不动手修改业务代码**。'
    case 'implement':
      return '方向已定，请以上方主线目标与已锁定定论为前提，直接动手修改代码、修复问题或落地功能，并完成必要验证。'
    case 'decision':
    default:
      return '围绕议题梳理可行方案方向（不限于 2 个选项，按需要列出 2 个或多个候选），讲清各自利弊、适用前提与风险成本，并给出明确推荐。'
  }
}

function getExpectedReplyGuidance(
  role: NodeRole,
  options?: { isSingleOptionFocus?: boolean }
): string {
  const footer =
    '（本任务由「脉络 · MindTree」插件投递，请在当前聊窗直接回复即可，无需调用 `orca orchestration reply`。）'
  if (options?.isSingleOptionFocus && role !== 'implement') {
    if (role === 'explore') {
      return [
        '## ✅ 期望回复方式',
        '请只围绕当前这一个候选选项深挖事实、优缺点、适用前提与风险边界（必要时简明对比同级平行选项的差异边界），不要发散重列多套新方案，也不要动手改业务代码；最后用 **2～3 句大白话** 总结该选项的核心利弊与适用结论。',
        footer
      ].join('\n')
    }
    return [
      '## ✅ 期望回复方式',
      '请只聚焦当前这一个候选选项，深入剖析其核心优缺点、适用前提、改造成本与潜在风险，并明确说明它相对同级平行选项的适用边界（**不要再发散重列多套新方案**）；最后用 **2～3 句大白话** 给出是否推荐采纳本选项的清晰判断，方便我定案后合回主线。',
      footer
    ].join('\n')
  }
  switch (role) {
    case 'explore':
      return [
        '## ✅ 期望回复方式',
        '请聚焦查清事实、原因或底层原理，不要动手改业务代码，也无需代替我拍板；梳理完关键依据与边界后，最后用 **2～3 句大白话** 给出明确结论，方便我基于事实再决定下一步。',
        footer
      ].join('\n')
    case 'implement':
      return [
        '## ✅ 期望回复方式',
        '请以主线已锁定定论为前提直接推进代码改动与落地验证，完成后汇报**具体改动内容、验证方式与实际效果/落地状态**，最后用 **2～3 句大白话** 总结交付结果（如有未测项或风险请一并说明）。',
        footer
      ].join('\n')
    case 'decision':
    default:
      return [
        '## ✅ 期望回复方式',
        '请围绕本分叉核心议题分析可行方向（不限于 2 个选项），说清各方向利弊、成本与推荐理由，最后用 **2～3 句大白话** 给出清晰的拍板建议，方便我定案后合回主线。',
        footer
      ].join('\n')
  }
}

/**
 * Resolves valid, deduplicated reference sessions attached to a dispatch (Scheme T1):
 * - Drops missing nodes, the dispatched node itself, and nodes without a valid `chatId`
 * - Deduplicates by `normalizeChatId(chatId)` preserving caller selection order
 * - Caps at `MAX_DISPATCH_REFERENCE_SESSIONS` (8)
 */
export function resolveDispatchReferenceNodes(
  tree: MindTree,
  nodeId: string,
  referenceNodeIds?: readonly string[]
): DispatchReferenceSession[] {
  if (!referenceNodeIds || referenceNodeIds.length === 0) return []
  const resolved: DispatchReferenceSession[] = []
  const seenChatIds = new Set<string>()

  for (const refId of referenceNodeIds) {
    if (typeof refId !== 'string') continue
    const cleanRefId = refId.trim()
    if (!cleanRefId || cleanRefId === nodeId) continue
    const refNode = tree.nodes[cleanRefId]
    if (!refNode) continue

    const rawChatId =
      refNode.chatId || (refNode.id === tree.rootId ? tree.rootChatId : undefined)
    if (!isValidChatId(rawChatId)) continue
    const cleanChatId = normalizeChatId(rawChatId)
    if (seenChatIds.has(cleanChatId)) continue
    seenChatIds.add(cleanChatId)

    const refAncestors = getAncestors(tree, refNode.id)
    const lineagePath = [...refAncestors.map((a) => a.title), refNode.title].join(' → ')
    const botName =
      refNode.botName?.trim() ||
      (refNode.id === tree.rootId ? tree.rootBotName?.trim() : undefined) ||
      undefined

    resolved.push({
      node: refNode,
      chatId: cleanChatId,
      lineagePath,
      ...(botName ? { botName } : {}),
      chatClosed: Boolean(refNode.chatClosed)
    })

    if (resolved.length >= MAX_DISPATCH_REFERENCE_SESSIONS) break
  }

  return resolved
}

function buildReferenceSessionsSection(
  refs: readonly DispatchReferenceSession[],
  options?: { lastDispatchedAt?: number }
): string {
  const lastDispatchedAt =
    typeof options?.lastDispatchedAt === 'number' && options.lastDispatchedAt > 0
      ? options.lastDispatchedAt
      : 0
  const lines: string[] = [
    '## 📎 附带参考会话（按需读取）',
    '如需查证关联分叉的历史讨论细节，请按需执行下方命令深读（仅作事实参考，勿整段照抄历史过程）：'
  ]
  for (const ref of refs) {
    const statusLabel = ref.chatClosed ? '已关闭' : '打开中'
    const hasNewUpdate =
      lastDispatchedAt > 0 &&
      typeof ref.node.lastActivityAt === 'number' &&
      ref.node.lastActivityAt > lastDispatchedAt
    const metaParts = [`路径：${ref.lineagePath}`]
    if (ref.botName) {
      metaParts.push(`Bot：${ref.botName}`)
    }
    metaParts.push(`会话状态：${statusLabel}`)
    if (hasNewUpdate) {
      metaParts.push('⚠️ 上次派发后有新对话，请重新读取最新进展')
    }
    metaParts.push(`会话 ID：\`orca_session_id:${ref.chatId}\``)
    lines.push(`- **${ref.node.title}**（${metaParts.join('｜')}）`)
    lines.push(`  - 读取命令：\`orca agent read orca_session_id:${ref.chatId} --limit 60 --json\``)
  }
  return lines.join('\n')
}

/**
 * Builds the focused lineage context ("前情提要") sent to a newly spawned Bot child chat
 * so the sub-discussion immediately gets root goal + locked ancestor/sibling decisions
 * + optional Scheme-T1 attached reference session IDs.
 */
export function buildDispatchPayload(
  tree: MindTree,
  nodeId: string,
  targetBotName?: string,
  referenceNodeIds?: readonly string[]
): DispatchPayload {
  const node = tree.nodes[nodeId]
  if (!node) {
    throw new Error(`找不到要派发的节点: ${nodeId}`)
  }

  const root = tree.nodes[tree.rootId]
  const ancestors = getAncestors(tree, nodeId)
  const lockedLines = collectDispatchLockedLines(tree, node, ancestors)

  const role = normalizeNodeRole(node.role, { isRoot: node.id === tree.rootId })
  const roleInfo = ROLE_META[role]
  const directParent = node.parentId ? tree.nodes[node.parentId] : undefined

  // Parallel sibling candidate branches (non-implement) provide comparison context:
  // - For option-split children, include non-implement siblings even under root.
  // - For normal non-implement children under a non-root parent, include non-implement siblings.
  const parallelCandidateSiblings: MindNode[] = []
  if (role !== 'implement' && directParent) {
    const allowUnderRoot = Boolean(node.optionSplit)
    if (allowUnderRoot || directParent.id !== tree.rootId) {
      const siblingNodes = (directParent.childrenOrder ?? [])
        .filter((cid) => cid !== node.id)
        .map((cid) => tree.nodes[cid])
        .filter((sib): sib is MindNode => {
          if (!sib) return false
          return normalizeNodeRole(sib.role, { isRoot: sib.id === tree.rootId }) !== 'implement'
        })
      if (allowUnderRoot && directParent.id === tree.rootId) {
        const optionSplitSibs = siblingNodes.filter((s) => Boolean(s.optionSplit))
        parallelCandidateSiblings.push(
          ...(optionSplitSibs.length > 0 ? optionSplitSibs : siblingNodes)
        )
      } else {
        parallelCandidateSiblings.push(...siblingNodes)
      }
    }
  }

  // Undecided non-root direct parent provides pending background context
  let undecidedParentBrief = ''
  if (
    directParent &&
    directParent.id !== tree.rootId &&
    directParent.status !== 'decided' &&
    directParent.status !== 'rejected'
  ) {
    const fromConclusion = directParent.conclusion?.trim()
    if (fromConclusion) {
      undecidedParentBrief = formatUndecidedParentBrief(fromConclusion)
    }
    if (!undecidedParentBrief && directParent.lastSaid?.trim()) {
      const cleanedParentReply = cleanAssistantMessageForDistill(directParent.lastSaid)
      const briefBase = (cleanedParentReply || directParent.lastSaid.trim())
        .replace(/\s+/g, ' ')
        .trim()
      undecidedParentBrief = truncateTextHard(briefBase, MAX_DISPATCH_PARENT_BRIEF_CHARS)
    }
  }

  const isSingleOptionFocus = Boolean(node.optionSplit) && role !== 'implement'

  const subject = `[脉络·${roleInfo.shortLabel}] ${node.title}`.slice(0, 90)
  const rootBackground = extractDispatchRootBackground(tree, root)

  const sections: string[] = []
  sections.push(`# 前情提要（来自「脉络 · MindTree」决策树）`)
  sections.push(
    `**🎯 主线目标**：${tree.title}` +
      (rootBackground ? `\n**主线背景**：${rootBackground}` : '') +
      (targetBotName && targetBotName !== tree.rootBotName
        ? `\n**协作来源**：由主线（${tree.rootBotName}）跨 Bot 派发给你（${targetBotName}）专项推进`
        : '')
  )

  if (lockedLines.length > 0) {
    sections.push(`## 🔒 已有已锁定定论（请以此为前提，无需推翻）\n${lockedLines.join('\n')}`)
  }

  if (undecidedParentBrief && directParent) {
    sections.push(
      [
        '## 🧩 父节点待定背景（仅作参考，尚未拍板）',
        `- **父议题**：${directParent.title}`,
        `- **背景摘要**：${undecidedParentBrief}`
      ].join('\n')
    )
  }

  const lineagePath = [...ancestors.map((a) => a.title), node.title].join(' → ')
  const questionBlock: string[] = [
    `## 📌 本次分叉任务（${roleInfo.icon} ${roleInfo.label}）`,
    `- **脉络路径**：${lineagePath}`,
    `- **核心议题**：${node.title}`,
    `- **任务定位**：${getRoleTaskGuidance(role, { isSingleOptionFocus, nodeTitle: node.title })}`
  ]
  if (node.prompt?.trim()) {
    questionBlock.push(`- **${getPromptFieldLabel(role)}**：${node.prompt.trim()}`)
  }
  if (parallelCandidateSiblings.length > 0) {
    const siblingNote = isSingleOptionFocus
      ? '请聚焦本选项自身的优缺点、适用前提、成本与风险，并与上述平行选项划清适用边界，不要发散重列所有方案'
      : '请重点讲清本方向的独特优势、适用前提与主要取舍'
    const visibleSiblings = parallelCandidateSiblings.slice(0, MAX_DISPATCH_PARALLEL_SIBLINGS)
    const siblingTitles = visibleSiblings.map((s) => `「${s.title}」`).join('、')
    const overflowNote =
      parallelCandidateSiblings.length > MAX_DISPATCH_PARALLEL_SIBLINGS
        ? ` 等共 ${parallelCandidateSiblings.length} 个`
        : ''
    questionBlock.push(
      `- **同级平行方案参考**：${siblingTitles}${overflowNote}（${siblingNote}）`
    )
  }
  sections.push(questionBlock.join('\n'))

  const referenceSessions = resolveDispatchReferenceNodes(tree, nodeId, referenceNodeIds)
  if (referenceSessions.length > 0) {
    sections.push(buildReferenceSessionsSection(referenceSessions))
  }

  sections.push(getExpectedReplyGuidance(role, { isSingleOptionFocus }))

  return {
    subject,
    body: sections.join('\n\n')
  }
}

export interface FollowUpDispatchOptions {
  targetBotName?: string
  referenceNodeIds?: readonly string[]
  followUpInstruction?: string
  dispatchRound?: number
}

/**
 * Builds a lightweight incremental follow-up payload for re-dispatching an already-bound node
 * inside its existing Bot chat without re-dumping the full initial "前情提要" background.
 */
export function buildFollowUpDispatchPayload(
  tree: MindTree,
  nodeId: string,
  options?: FollowUpDispatchOptions
): DispatchPayload {
  const node = tree.nodes[nodeId]
  if (!node) {
    throw new Error(`找不到要继续派发的节点: ${nodeId}`)
  }

  const ancestors = getAncestors(tree, nodeId)
  const lockedLines = collectDispatchLockedLines(tree, node, ancestors)
  const role = normalizeNodeRole(node.role, { isRoot: node.id === tree.rootId })
  const roleInfo = ROLE_META[role]

  const prevCount =
    typeof node.dispatchCount === 'number' && node.dispatchCount > 0
      ? node.dispatchCount
      : node.chatId && node.chatId.trim()
        ? 1
        : 0
  const round =
    typeof options?.dispatchRound === 'number' && options.dispatchRound >= 2
      ? Math.floor(options.dispatchRound)
      : Math.max(2, prevCount + 1)

  const subject = `[脉络·续派 #${round}] ${node.title}`.slice(0, 90)
  const referenceSessions = resolveDispatchReferenceNodes(tree, nodeId, options?.referenceNodeIds)
  const cleanInstruction = options?.followUpInstruction?.trim() ?? ''

  const sections: string[] = []
  sections.push(
    [
      `# 🔁 脉络追加派发（第 ${round} 轮 · 继续原会话）`,
      `基于当前聊窗已有讨论继续推进分叉「**${node.title}**」（${roleInfo.icon} ${roleInfo.label}），无需重复之前已经讲过的内容。`
    ].join('\n')
  )

  const instructionText =
    cleanInstruction ||
    (referenceSessions.length > 0
      ? '请结合下方本次附带的最新参考会话与已锁定定论，补充核查并更新当前分叉的结论或改动。'
      : '请结合当前最新已锁定定论与原会话既有上下文，继续推进并补充当前分叉的结论或改动。')
  sections.push(['## 📝 本轮追加要求', instructionText].join('\n'))

  if (referenceSessions.length > 0) {
    sections.push(
      buildReferenceSessionsSection(referenceSessions, {
        lastDispatchedAt: node.dispatchedAt
      })
    )
  }

  if (lockedLines.length > 0) {
    sections.push(`## 🔒 已有已锁定定论（请以此为前提，无需推翻）\n${lockedLines.join('\n')}`)
  }

  sections.push(
    [
      '## ✅ 期望回复方式',
      '请直接基于原会话已有上下文输出本轮增量分析、改动与验证结果，最后用 **2～3 句大白话** 总结更新后的核心结论。',
      '（本任务由「脉络 · MindTree」插件追加投递，请在当前聊窗直接回复即可，无需调用 `orca orchestration reply`。）'
    ].join('\n')
  )

  return {
    subject,
    body: sections.join('\n\n')
  }
}

/**
 * Collects mergeable decided conclusions in DFS order.
 * Defaults `decision` (定方案) and `implement` (改功能) cards to checked, leaving pure `explore`
 * (问明白) cards unchecked by default so users can opt them in if needed.
 * Legacy `'option'` roles are normalized to `'decision'`.
 */
export function buildMergeItems(tree: MindTree): MergeDraftItem[] {
  const items: MergeDraftItem[] = []
  for (const { node } of getDepthFirstNodes(tree)) {
    if (node.id === tree.rootId) continue
    if (node.status !== 'decided') continue
    const role = normalizeNodeRole(node.role, { isRoot: false })
    const parent = node.parentId ? tree.nodes[node.parentId] : undefined
    items.push({
      nodeId: node.id,
      role,
      status: node.status,
      title: node.title,
      conclusion: node.conclusion.trim() || node.title,
      parentTitle: parent && parent.id !== tree.rootId ? parent.title : undefined,
      defaultChecked: role === 'decision' || role === 'implement'
    })
  }
  return items
}

/**
 * Formats the final human-readable summary sent back to the main Bot chat.
 * Groups decided items by the 3 branch roles (`定方案`, `改功能`, `问明白`) and attaches
 * rejected sibling comparison notes under non-root parents when present (including legacy trees).
 */
export function formatMergeSummary(tree: MindTree, selectedNodeIds: readonly string[]): string {
  const selectedSet = new Set(selectedNodeIds)
  const ordered = getDepthFirstNodes(tree)
    .map((entry) => entry.node)
    .filter((n) => n.id !== tree.rootId && selectedSet.has(n.id) && n.status === 'decided')

  const decisions: MindNode[] = []
  const implementsList: MindNode[] = []
  const explores: MindNode[] = []

  for (const node of ordered) {
    const role = normalizeNodeRole(node.role, { isRoot: false })
    if (role === 'implement') implementsList.push(node)
    else if (role === 'explore') explores.push(node)
    else decisions.push(node)
  }

  const mergeIndex = tree.merges.length + 1
  const lines: string[] = [
    `# 📦 脉络阶段性定案汇总（第 ${mergeIndex} 次合回）`,
    `围绕主线「**${tree.title}**」，我已通过独立分叉聊窗推进并确认以下结论，请基于这些定论继续推进主线：`
  ]

  if (decisions.length > 0) {
    lines.push('', '## ⚖️ 已定方案')
    const reportedRejectedParents = new Set<string>()
    for (const d of decisions) {
      const parent = d.parentId ? tree.nodes[d.parentId] : undefined
      const topicPrefix = parent && parent.id !== tree.rootId ? `【${parent.title}】` : ''
      lines.push(`- ${topicPrefix}**${d.title}**：${d.conclusion.trim() || '已确认'}`)

      if (parent && parent.id !== tree.rootId && !reportedRejectedParents.has(parent.id)) {
        const rejectedSiblings = parent.childrenOrder
          .map((cid) => tree.nodes[cid])
          .filter((sib): sib is MindNode => {
            if (!sib || sib.status !== 'rejected') return false
            return normalizeNodeRole(sib.role, { isRoot: false }) === 'decision'
          })
        if (rejectedSiblings.length > 0) {
          reportedRejectedParents.add(parent.id)
          for (const rej of rejectedSiblings) {
            const reason = rej.rejectReason.trim() || '未采纳'
            lines.push(`  - *已否决「${rej.title}」*：${reason}`)
          }
        }
      }
    }
  }

  if (implementsList.length > 0) {
    lines.push('', '## 🛠️ 已落地改动')
    for (const imp of implementsList) {
      const parent = imp.parentId ? tree.nodes[imp.parentId] : undefined
      const topicPrefix = parent && parent.id !== tree.rootId ? `【${parent.title}】` : ''
      lines.push(`- ${topicPrefix}**${imp.title}**：${imp.conclusion.trim() || '已完成改动与验证'}`)
    }
  }

  if (explores.length > 0) {
    lines.push('', '## 🔍 补充调研结论')
    for (const ex of explores) {
      lines.push(`- **${ex.title}**：${ex.conclusion.trim() || '已明确'}`)
    }
  }

  if (decisions.length === 0 && implementsList.length === 0 && explores.length === 0) {
    lines.push('', '（尚未勾选具体定论条目，请在上方补充要同步给主线的拍板结论。）')
  }

  lines.push('', '---', '以上定论已锁定，请结合这些结果更新或继续推进下一步工作。')
  return lines.join('\n')
}
