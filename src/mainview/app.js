import { formatReplyPreviewInline, renderReplyPreviewHtml } from './replyPreview.js'

const BRANCH_ROLE_ORDER = ['explore', 'decision', 'implement']

const ROLE_META = {
  root: {
    icon: '🎯',
    label: '主线',
    shortLabel: '主线',
    description: '顶层主线目标',
    badgeClass: 'is-role-root',
    titlePlaceholder: '输入主线目标…',
    promptPlaceholder: ''
  },
  explore: {
    icon: '🔍',
    label: '问明白',
    shortLabel: '问明白',
    description: '搞懂问题、查原因、摸现状，不拍板不改代码',
    badgeClass: 'is-role-explore',
    titlePlaceholder: '例如：搞清楚刷新令牌为什么会并发冲突',
    promptPlaceholder: '说明要查清的事实、原因或边界条件（仅调研不改代码）…'
  },
  decision: {
    icon: '⚖️',
    label: '定方案',
    shortLabel: '定方案',
    description: '列选项、比优劣、给推荐，拍板定方向',
    badgeClass: 'is-role-decision',
    titlePlaceholder: '例如：离线消息存储选 Redis Stream、MySQL 还是 Kafka',
    promptPlaceholder: '说明决策目标、对比维度、候选方向或约束条件…'
  },
  implement: {
    icon: '🛠️',
    label: '改功能',
    shortLabel: '改功能',
    description: '方向已定，直接动手改代码并汇报验证结果',
    badgeClass: 'is-role-implement',
    titlePlaceholder: '例如：实现 SSE 推流接口与灰度降级开关',
    promptPlaceholder: '说明基于已定方案要修改的模块、改动目标与验证要求…'
  }
}

function normalizeRole(role, isRoot = false) {
  if (isRoot) return 'root'
  if (role === 'explore' || role === 'decision' || role === 'implement') return role
  if (role === 'root') return 'root'
  // Legacy 'option' (备选方案) and any unknown value map smoothly to 'decision' (定方案)
  return 'decision'
}

function getRoleMeta(role, isRoot = false) {
  return ROLE_META[normalizeRole(role, isRoot)]
}

const STATUS_META = {
  todo: { dot: '⚪', label: '待聊' },
  chatting: { dot: '🔵', label: '聊着呢' },
  queued: { dot: '⏳', label: '等待执行' },
  waiting: { dot: '🟡', label: '等你拍板' },
  decided: { dot: '🟢', label: '已定案' },
  rejected: { dot: '⚫', label: '已否决' }
}

const IS_BROWSER = typeof window !== 'undefined' && typeof document !== 'undefined'
const urlParams = IS_BROWSER ? new URLSearchParams(window.location.search) : new URLSearchParams()
const authToken = urlParams.get('token') || ''
const initialTreeParam = urlParams.get('tree') || ''
const initialThemeParam = urlParams.get('theme') || ''
const loadedAssetVersion = IS_BROWSER
  ? document.querySelector('meta[name="mt-asset-version"]')?.getAttribute('content')?.trim() ||
    urlParams.get('v') ||
    ''
  : ''
let pendingReloadVersion = null
let assetReloadScheduled = false

const state = {
  trees: [],
  layouts: {},
  prefs: {
    viewMode: 'mindmap',
    closeChildChatOnDecide: true,
    autoCloseDefaultMigrated: true,
    activeTreeId: undefined
  },
  settings: {
    closeChildChatOnDecide: true,
    enableLocalAiAssist: true,
    aiAssistBackend: 'auto'
  },
  activeTreeId: null,
  selectedNodeId: null,
  drawerOpen: true,
  popoverOpen: false,
  decisionMenuOpen: false,
  contextMenuOpen: false,
  contextMenuNodeId: null,
  decisionActionBusy: false,
  searchQuery: '',
  botsCache: [],
  pollingBusy: false,
  lastInteractionAt: Date.now()
}

const canvas = {
  x: 40,
  y: 40,
  scale: 1,
  panning: false,
  startClientX: 0,
  startClientY: 0,
  startX: 0,
  startY: 0,
  moved: false,
  pointerId: null,
  handPan: false,
  suppressClickUntil: 0
}

let spaceHeld = false
const nodeLocator = { treeId: null, results: [], index: 0, restoreFocus: null }

const DRAG_REPARENT_THRESHOLD_PX = 6

const dragReparent = {
  phase: 'idle', // 'idle' | 'pending' | 'dragging'
  pointerId: null,
  viewMode: null, // 'mindmap' | 'outline'
  treeId: null,
  nodeId: null,
  sourceEl: null,
  startClientX: 0,
  startClientY: 0,
  ghostEl: null,
  ghostSubEl: null,
  excludedIds: null,
  currentParentId: null,
  lastClientX: 0,
  lastClientY: 0,
  hoveredTargetId: null,
  hoveredTargetValid: false,
  hoveredInvalidReason: '',
  hoveredEl: null,
  suppressClickUntil: 0
}

let deferredServerState = null
let reparentBusy = false

let needsAutoFit = true
let userAdjustedViewport = false
let newlyAddedNodeIds = new Set()
let newlyAddedTimer = null
let activeModalCleanup = null
let viewportInitializedTreeId = null
let pendingViewportAdjust = null
let pendingFocusNode = null
let mindmapRafId = null
let canvasPanAnimRaf = null
let canvasFocusDelayTimer = null
let toastTimer = null
let pollTimer = null
let pollIntervalMs = null
let lastRefreshFinishedAt = 0
let nodePatchTimer = null
let pendingNodePatch = null
let eventSource = null

export const VIEWPORT_PAN_MARGIN_PX = 40
export const VIEWPORT_PAN_DURATION_MS = 200
export const NODE_FOCUS_MIN_READABLE_SCALE = 0.9
export const NODE_FOCUS_PREFERRED_SCALE = 1.0
export const NODE_FOCUS_MAX_COMFORT_SCALE = 1.35
export const NODE_FOCUS_CONVERGE_SCALE = 1.15
export const NODE_FOCUS_DURATION_MS = 280
export const NODE_FOCUS_DBLCLICK_DELAY_MS = 120
export const NODE_FOCUS_CONTEXT_PADDING_PX = 48

export function normalizeCanvasWheel({ deltaX = 0, deltaY = 0, deltaMode = 0, shiftKey = false }, viewportHeight) {
  const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? viewportHeight : 1
  let dx = deltaX * unit
  let dy = deltaY * unit
  if (shiftKey && dx === 0) {
    dx = dy
    dy = 0
  }
  return { dx, dy }
}

export function computeCanvasWheelViewport({ x, y, scale, event, viewportHeight, anchorX, anchorY }) {
  const { dx, dy } = normalizeCanvasWheel(event, viewportHeight)
  if (!event.ctrlKey && !event.metaKey) return { x: x - dx, y: y - dy, scale }
  // Zoom uses the vertical delta even when Shift is held; fractional trackpad deltas stay fractional.
  const zoomDy = normalizeCanvasWheel({ ...event, shiftKey: false }, viewportHeight).dy
  const nextScale = Math.max(0.35, Math.min(2, scale * Math.exp(-Math.max(-120, Math.min(120, zoomDy)) * 0.008)))
  const ratio = nextScale / scale
  return { x: anchorX - (anchorX - x) * ratio, y: anchorY - (anchorY - y) * ratio, scale: nextScale }
}

export function isCanvasInputTarget(target) {
  return Boolean(target?.isContentEditable || target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))
}

export function canNavigateCanvas({ viewMode, target, modalOpen = false, menuOpen = false, locatorOpen = false, dragging = false }) {
  return viewMode === 'mindmap' && !isCanvasInputTarget(target) && !modalOpen && !menuOpen && !locatorOpen && !dragging
}

export function shouldStartHandPan({ button, spaceHeld: held }) {
  return button === 1 || (button === 0 && held)
}

export function getArrowNavigationTarget(tree, selectedId, key) {
  if (!tree) return null
  const node = tree.nodes[selectedId]
  if (!node) return tree.nodes[tree.rootId]?.id || null
  if (key === 'ArrowLeft') return tree.nodes[node.parentId]?.id || node.id
  if (key === 'ArrowRight') return node.childrenOrder.find((id) => tree.nodes[id]) || node.id
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return node.id
  const siblings = (tree.nodes[node.parentId]?.childrenOrder || [tree.rootId]).filter((id) => tree.nodes[id])
  const index = siblings.indexOf(node.id)
  if (index < 0) return node.id
  return siblings[Math.max(0, Math.min(siblings.length - 1, index + (key === 'ArrowUp' ? -1 : 1)))]
}

export function getCruiseTargets(tree) {
  if (!tree) return { status: null, nodeIds: [] }
  const progress = getTreeProgress(tree)
  const ordered = getDepthFirstNodes(tree).map(({ node }) => node)
  const waiting = ordered.filter((node) => node.status === 'waiting')
  if (progress.waiting || waiting.length) return { status: 'waiting', nodeIds: waiting.map((node) => node.id) }
  // The persisted status is "chatting" (the UI's running/聊着呢 state); do not change server types.
  return { status: 'chatting', nodeIds: ordered.filter((node) => node.status === 'chatting').map((node) => node.id) }
}

export function getNextCruiseTarget(nodeIds, selectedId) {
  return nodeIds.length ? nodeIds[(nodeIds.indexOf(selectedId) + 1) % nodeIds.length] : null
}

function fuzzyContains(text, query) {
  let index = 0
  for (const char of query) {
    index = text.indexOf(char, index)
    if (index < 0) return false
    index += char.length
  }
  return true
}

export function searchCurrentTreeNodes(tree, query = '') {
  if (!tree) return []
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return getDepthFirstNodes(tree).flatMap(({ node, depth }) => {
    const fields = [node.title || '', node.conclusion || '', formatReplyPreviewInline(node.lastSaid || '')]
    if (!tokens.every((token) => fields.some((text) => fuzzyContains(text.toLocaleLowerCase(), token)))) return []
    const ancestors = []
    const visited = new Set([node.id])
    let parent = tree.nodes[node.parentId]
    while (parent && !visited.has(parent.id)) {
      visited.add(parent.id)
      ancestors.unshift(parent.title || '未命名节点')
      parent = tree.nodes[parent.parentId]
    }
    const snippet = tokens.length
      ? fields.find((text) => tokens.some((token) => fuzzyContains(text.toLocaleLowerCase(), token))) || ''
      : fields[1] || fields[2]
    const hitIndex = tokens.length ? snippet.toLocaleLowerCase().indexOf(tokens[0]) : 0
    const start = Math.max(0, hitIndex - 18)
    return [{ node, depth, path: ancestors.slice(-3).join(' / ') || '主线', snippet: `${start ? '…' : ''}${snippet.slice(start, start + 100)}${snippet.length > start + 100 ? '…' : ''}` }]
  })
}

export function computeMinimalAxisPan({
  unionMin,
  unionMax,
  primaryMin,
  primaryMax,
  currentOffset,
  scale,
  safeStart,
  safeEnd
}) {
  if (!(scale > 0) || !(safeEnd > safeStart)) return 0

  const safeSpan = safeEnd - safeStart
  const uStart = currentOffset + unionMin * scale
  const uEnd = currentOffset + unionMax * scale
  const uSpan = uEnd - uStart

  // All newly added nodes already sit comfortably inside the viewport safe zone.
  if (uStart >= safeStart && uEnd <= safeEnd) return 0

  // Entire newly added group fits in the viewport at current scale: shift by the minimum delta.
  if (uSpan <= safeSpan) {
    if (uStart < safeStart) return safeStart - uStart
    if (uEnd > safeEnd) return safeEnd - uEnd
    return 0
  }

  // High zoom: viewport cannot fit all added nodes simultaneously.
  // Never reduce scale; prioritize exposing the first newly added node cleanly.
  const pStart = currentOffset + primaryMin * scale
  const pEnd = currentOffset + primaryMax * scale
  const pSpan = pEnd - pStart

  if (pStart >= safeStart && pEnd <= safeEnd) return 0
  if (pSpan <= safeSpan) {
    if (pStart < safeStart) return safeStart - pStart
    if (pEnd > safeEnd) return safeEnd - pEnd
    return 0
  }

  // Even a single card exceeds safeSpan at extreme zoom: align its leading edge into view.
  return safeStart - pStart
}

export function resolveAddedNodeIds({ prevNodeIds, currentNodeIds, explicitNewNodeIds = [] }) {
  const currentSet = new Set(currentNodeIds || [])
  const prevSet = prevNodeIds instanceof Set ? prevNodeIds : new Set(prevNodeIds || [])
  const result = []
  const seen = new Set()

  for (const id of explicitNewNodeIds || []) {
    if (id && currentSet.has(id) && !seen.has(id)) {
      seen.add(id)
      result.push(id)
    }
  }
  for (const id of currentNodeIds || []) {
    if (id && !prevSet.has(id) && !seen.has(id)) {
      seen.add(id)
      result.push(id)
    }
  }
  return result
}

export function computeViewportAdjustment({
  canvasX,
  canvasY,
  scale,
  viewportWidth,
  viewportHeight,
  prevAnchorPos = null,
  nextAnchorPos = null,
  newNodeRects = [],
  mode = 'add',
  margin = VIEWPORT_PAN_MARGIN_PX
}) {
  // Step 1: Compensate parent/anchor displacement so the watched parent card never jumps.
  let compensatedFloatX = canvasX
  let compensatedFloatY = canvasY
  if (prevAnchorPos && nextAnchorPos) {
    const dx = nextAnchorPos.x - prevAnchorPos.x
    const dy = nextAnchorPos.y - prevAnchorPos.y
    compensatedFloatX = canvasX - dx * scale
    compensatedFloatY = canvasY - dy * scale
  }
  const compensatedX = Math.round(compensatedFloatX)
  const compensatedY = Math.round(compensatedFloatY)

  // Step 2: For newly added nodes, gently pan the minimal distance only if out of safe bounds.
  if (
    mode !== 'add' ||
    !Array.isArray(newNodeRects) ||
    newNodeRects.length === 0 ||
    !(viewportWidth > 0) ||
    !(viewportHeight > 0) ||
    !(scale > 0)
  ) {
    return {
      compensatedX,
      compensatedY,
      targetX: compensatedX,
      targetY: compensatedY,
      scale,
      panX: 0,
      panY: 0,
      shouldAnimate: false
    }
  }

  const padX = Math.min(margin, Math.floor(viewportWidth * 0.12))
  const padY = Math.min(margin, Math.floor(viewportHeight * 0.12))
  const safeLeft = padX
  const safeRight = viewportWidth - padX
  const safeTop = padY
  const safeBottom = viewportHeight - padY

  let unionMinX = Infinity
  let unionMaxX = -Infinity
  let unionMinY = Infinity
  let unionMaxY = -Infinity
  for (const r of newNodeRects) {
    if (r.x < unionMinX) unionMinX = r.x
    if (r.x + r.w > unionMaxX) unionMaxX = r.x + r.w
    if (r.y < unionMinY) unionMinY = r.y
    if (r.y + r.h > unionMaxY) unionMaxY = r.y + r.h
  }

  const primary = newNodeRects[0]
  const rawPanX = computeMinimalAxisPan({
    unionMin: unionMinX,
    unionMax: unionMaxX,
    primaryMin: primary.x,
    primaryMax: primary.x + primary.w,
    currentOffset: compensatedFloatX,
    scale,
    safeStart: safeLeft,
    safeEnd: safeRight
  })
  const rawPanY = computeMinimalAxisPan({
    unionMin: unionMinY,
    unionMax: unionMaxY,
    primaryMin: primary.y,
    primaryMax: primary.y + primary.h,
    currentOffset: compensatedFloatY,
    scale,
    safeStart: safeTop,
    safeEnd: safeBottom
  })

  const targetX = Math.round(compensatedFloatX + rawPanX)
  const targetY = Math.round(compensatedFloatY + rawPanY)
  const panX = targetX - compensatedX
  const panY = targetY - compensatedY

  return {
    compensatedX,
    compensatedY,
    targetX,
    targetY,
    scale,
    panX,
    panY,
    shouldAnimate: Math.abs(panX) >= 1 || Math.abs(panY) >= 1
  }
}

export function shouldAutoFitViewportOnResize({
  viewMode,
  activeTreeId,
  viewportInitializedTreeId: initializedTreeId,
  userAdjustedViewport: userAdjusted,
  viewportWidth,
  viewportHeight
}) {
  if (viewMode === 'outline') return false
  if (!activeTreeId) return false
  if (!(viewportWidth > 0) || !(viewportHeight > 0)) return false
  if (userAdjusted) return false
  if (initializedTreeId === activeTreeId) return false
  return true
}

export function shouldAutoFitOnSwitchToMindmap({
  activeTreeId,
  viewportInitializedTreeId: initializedTreeId
}) {
  if (!activeTreeId) return false
  return initializedTreeId !== activeTreeId
}

export function computeNodeFocusViewport({
  canvasX,
  canvasY,
  scale,
  viewportWidth,
  viewportHeight,
  rightOcclusionPx = 0,
  nodeRect,
  parentRect = null,
  childRects = [],
  minReadableScale = NODE_FOCUS_MIN_READABLE_SCALE,
  preferredScale = NODE_FOCUS_PREFERRED_SCALE,
  maxComfortScale = NODE_FOCUS_MAX_COMFORT_SCALE,
  convergeScale = NODE_FOCUS_CONVERGE_SCALE,
  contextPadding = NODE_FOCUS_CONTEXT_PADDING_PX
}) {
  const safeOcclusion = Math.max(0, Number(rightOcclusionPx) || 0)
  const effectiveWidth = Math.max(0, (Number(viewportWidth) || 0) - safeOcclusion)
  const effectiveHeight = Math.max(0, Number(viewportHeight) || 0)
  const hasNodeRect = Boolean(nodeRect && nodeRect.w > 0 && nodeRect.h > 0)
  const anchorX = hasNodeRect ? nodeRect.x + nodeRect.w / 2 : 0
  const anchorY = hasNodeRect ? nodeRect.y + nodeRect.h / 2 : 0

  if (!hasNodeRect || !(effectiveWidth > 0) || !(effectiveHeight > 0) || !(scale > 0)) {
    return {
      targetX: Math.round(canvasX || 0),
      targetY: Math.round(canvasY || 0),
      targetScale: scale,
      effectiveWidth,
      effectiveHeight,
      anchorX,
      anchorY,
      shouldAnimate: false,
      scaleChanged: false
    }
  }

  const floorScale = Math.max(0.5, Number(minReadableScale) || NODE_FOCUS_MIN_READABLE_SCALE)
  const idealScale = Math.max(floorScale, Number(preferredScale) || NODE_FOCUS_PREFERRED_SCALE)
  const comfortMax = Math.max(idealScale, Number(maxComfortScale) || NODE_FOCUS_MAX_COMFORT_SCALE)
  const overZoomTarget = Math.max(
    floorScale,
    Math.min(comfortMax, Number(convergeScale) || NODE_FOCUS_CONVERGE_SCALE)
  )

  let targetScale = Number(scale.toFixed(2))

  if (scale < floorScale - 0.001) {
    // Canvas was zoomed out below readable floor: zoom up into [floorScale, idealScale]
    // using only immediate local context (parent + self + nearest children), never full subtree.
    const validParent = parentRect && parentRect.w > 0 && parentRect.h > 0 ? parentRect : null
    const validChildren = Array.isArray(childRects)
      ? childRects.filter((r) => r && r.w > 0 && r.h > 0)
      : []

    let ctxMinX = nodeRect.x
    let ctxMaxX = nodeRect.x + nodeRect.w
    if (validParent) {
      ctxMinX = Math.min(ctxMinX, validParent.x)
      ctxMaxX = Math.max(ctxMaxX, validParent.x + validParent.w)
    }
    for (const child of validChildren) {
      ctxMinX = Math.min(ctxMinX, child.x)
      ctxMaxX = Math.max(ctxMaxX, child.x + child.w)
    }

    let ctxMinY = nodeRect.y
    let ctxMaxY = nodeRect.y + nodeRect.h
    if (validChildren.length > 0) {
      const nearestChildren = [...validChildren]
        .sort((a, b) => Math.abs(a.y + a.h / 2 - anchorY) - Math.abs(b.y + b.h / 2 - anchorY))
        .slice(0, 2)
      for (const child of nearestChildren) {
        ctxMinY = Math.min(ctxMinY, child.y)
        ctxMaxY = Math.max(ctxMaxY, child.y + child.h)
      }
    }

    const spanX = Math.max(nodeRect.w, ctxMaxX - ctxMinX)
    const spanY = Math.max(nodeRect.h, Math.min(ctxMaxY - ctxMinY, nodeRect.h * 2.4))
    const padX = Math.min(contextPadding, Math.floor(effectiveWidth * 0.1))
    const padY = Math.min(contextPadding, Math.floor(effectiveHeight * 0.1))
    const availW = Math.max(120, effectiveWidth - padX * 2)
    const availH = Math.max(100, effectiveHeight - padY * 2)
    const contextFitScale = Math.min(availW / spanX, availH / spanY)

    targetScale = Number(Math.max(floorScale, Math.min(idealScale, contextFitScale)).toFixed(2))
  } else if (scale > comfortMax + 0.001) {
    // Canvas was zoomed in too closely to see immediate neighbors: gently converge into comfort range.
    targetScale = Number(overZoomTarget.toFixed(2))
  }

  // Center the clicked node inside the true visible canvas area (excluding right inspector drawer).
  const centerX = effectiveWidth / 2
  const centerY = effectiveHeight / 2
  const targetX = Math.round(centerX - anchorX * targetScale)
  const targetY = Math.round(centerY - anchorY * targetScale)

  const scaleChanged = Math.abs(targetScale - scale) >= 0.005
  const movedEnough = Math.abs(targetX - canvasX) >= 2 || Math.abs(targetY - canvasY) >= 2

  return {
    targetX,
    targetY,
    targetScale,
    effectiveWidth,
    effectiveHeight,
    anchorX,
    anchorY,
    shouldAnimate: scaleChanged || movedEnough,
    scaleChanged
  }
}

export function formatFinalizeCloseToast(baseText, closeResult) {
  if (!closeResult) return baseText
  if (closeResult.closed) {
    return closeResult.alreadyClosed
      ? `${baseText}（子聊窗先前已自动关闭）`
      : `${baseText}并顺手关闭子聊窗`
  }
  const reason = typeof closeResult.reason === 'string' ? closeResult.reason.trim() : ''
  if (closeResult.refused) {
    if (!reason || /looking at/i.test(reason)) {
      return `${baseText}（子聊窗正在查看，已为你保留）`
    }
    if (/open items?/i.test(reason)) {
      return `${baseText}（子聊窗仍有未关闭事项，已暂留）`
    }
    if (/running workers|unread mail|unanswered request/i.test(reason)) {
      return `${baseText}（子聊窗还有运行中任务或未读消息，已暂留）`
    }
    if (/working|message waiting|waits for an answer/i.test(reason)) {
      return `${baseText}（子聊窗仍在运行或等待回复，已暂留）`
    }
    if (/home chat/i.test(reason)) {
      return `${baseText}（这是 Bot 主聊窗，已按 Orca 规则保留）`
    }
    if (/chat you are asking from/i.test(reason)) {
      return `${baseText}（这是当前所在聊窗，已为你保留）`
    }
    if (/teammate/i.test(reason)) {
      return `${baseText}（该聊窗正被协作成员使用，已为你保留）`
    }
    if (/group chat/i.test(reason)) {
      return `${baseText}（该聊窗属于群聊，已为你保留）`
    }
    if (/another app|slack/i.test(reason)) {
      return `${baseText}（该聊窗关联外部应用对话，已为你保留）`
    }
    if (/automation/i.test(reason)) {
      return `${baseText}（该聊窗绑定了自动化任务，已为你保留）`
    }
    if (/it is a worker/i.test(reason)) {
      return `${baseText}（这是后台助手聊窗，已为你保留）`
    }
    if (/try again\.?$|cannot tell yet|changed while|could not read|could not close/i.test(reason)) {
      return `${baseText}（子聊窗状态刚变化，暂未自动收起，可稍后手动关闭）`
    }
    return `${baseText}（子聊窗仍在使用，已为你保留：${reason}）`
  }
  if (reason) {
    if (/has no such chat|has no chat|no such chat|chat.*not found|找不到.*聊窗/i.test(reason)) {
      return `${baseText}（未在对应 Bot 下找到该子聊窗，可能已换绑或移除）`
    }
    if (/no bot named/i.test(reason)) {
      return `${baseText}（未找到对应的 Bot，暂未关闭子聊窗）`
    }
    if (/cannot close chats on this computer|readOnly/i.test(reason)) {
      return `${baseText}（当前 Orca 为只读状态，暂无法关闭子聊窗）`
    }
    if (/cannot close chats yet|incompatible_runtime/i.test(reason)) {
      return `${baseText}（当前 Orca 版本暂不支持自动关闭子聊窗）`
    }
    if (/Command failed:/i.test(reason)) {
      return `${baseText}（子聊窗未能自动关闭，可稍后手动关闭）`
    }
    return `${baseText}（子聊窗关闭失败：${reason}）`
  }
  return baseText
}

export const MAX_DISPATCH_REF_SESSIONS = 8

const INVALID_DISPATCH_CHAT_ID_PREFIX_RE =
  /^(?:new$|msg_|task_|run_|ctx_|term_|bot:|dispatch:|run:|plugin:|@)/i

const PLACEHOLDER_CONCLUSION_RE =
  /(?:目前还在推进中，暂未形成明确结论|暂未读取到明确结论，可等对话完成后再提炼)/

export function normalizeDispatchChatId(raw) {
  let clean = String(raw ?? '').trim()
  if (clean.startsWith('chat:')) clean = clean.slice('chat:'.length)
  if (clean.startsWith('orca_session_id:')) clean = clean.slice('orca_session_id:'.length)
  return clean
}

export function isValidDispatchChatId(raw) {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed) || INVALID_DISPATCH_CHAT_ID_PREFIX_RE.test(trimmed)) {
    return false
  }
  const normalized = normalizeDispatchChatId(trimmed)
  if (!normalized || /\s/.test(normalized) || INVALID_DISPATCH_CHAT_ID_PREFIX_RE.test(normalized)) {
    return false
  }
  return true
}

const CLI_CAPABLE_REFERENCE_BOT_AGENTS = new Set([
  'claude',
  'codex',
  'antigravity',
  'agy',
  'gemini',
  'opencode',
  'devin'
])

export function isNonCliReferenceBotAgent(agent) {
  if (typeof agent !== 'string') return false
  const clean = agent.trim().toLowerCase()
  if (!clean) return false
  return !CLI_CAPABLE_REFERENCE_BOT_AGENTS.has(clean)
}

export function getDispatchNodeEffectiveChatId(tree, node) {
  if (!tree || !node) return ''
  const raw = node.chatId || (node.id === tree.rootId ? tree.rootChatId : '')
  return typeof raw === 'string' ? raw : ''
}

export function buildDispatchReferenceTreeRows(tree, options = {}) {
  if (!tree || !tree.nodes || !tree.rootId || !tree.nodes[tree.rootId]) {
    return { rows: [], totalSelectableCount: 0, expandableIds: [], updatedSelectableIds: [] }
  }

  const targetSet = new Set(Array.isArray(options.targetNodeIds) ? options.targetNodeIds : [])
  const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
  const onlyWithChat = Boolean(options.onlyWithChat)
  const collapsedSet =
    options.collapsedIds instanceof Set
      ? options.collapsedIds
      : new Set(Array.isArray(options.collapsedIds) ? options.collapsedIds : [])
  const targetBotName =
    typeof options.targetBotName === 'string' ? options.targetBotName.trim() : ''
  const lastDispatchedAt =
    typeof options.lastDispatchedAt === 'number' && options.lastDispatchedAt > 0
      ? options.lastDispatchedAt
      : 0
  const prevRefSet =
    options.prevRefNodeIds instanceof Set
      ? options.prevRefNodeIds
      : new Set(Array.isArray(options.prevRefNodeIds) ? options.prevRefNodeIds : [])

  // Build defensive extra-children map in case any node has parentId not listed in childrenOrder
  const extraChildrenByParent = new Map()
  for (const candidate of Object.values(tree.nodes)) {
    if (!candidate || !candidate.parentId) continue
    const parent = tree.nodes[candidate.parentId]
    if (parent && !(parent.childrenOrder || []).includes(candidate.id)) {
      const list = extraChildrenByParent.get(candidate.parentId) || []
      list.push(candidate.id)
      extraChildrenByParent.set(candidate.parentId, list)
    }
  }
  for (const list of extraChildrenByParent.values()) {
    list.sort()
  }

  const visited = new Set()
  let totalSelectableCount = 0
  const updatedSelectableIds = []

  function buildNode(id, depth, ancestorTitles) {
    if (!id || visited.has(id)) return null
    const node = tree.nodes[id]
    if (!node) return null
    visited.add(id)

    const isRoot = id === tree.rootId || node.parentId === null
    const title = (node.title && String(node.title).trim()) || '未命名节点'
    const pathTitles = [...ancestorTitles, title]
    const path = pathTitles.join(' → ')
    const rawChatId = getDispatchNodeEffectiveChatId(tree, node)
    const hasValidChat = isValidDispatchChatId(rawChatId)
    const normalizedChatId = hasValidChat ? normalizeDispatchChatId(rawChatId) : ''
    const botName =
      (node.botName && String(node.botName).trim()) ||
      (isRoot && tree.rootBotName ? String(tree.rootBotName).trim() : '')
    const isTarget = targetSet.has(id)
    const selectable = !isTarget && hasValidChat
    const wasPreviouslySelected = selectable && prevRefSet.has(id)
    const isUpdatedSinceLastDispatch =
      selectable &&
      lastDispatchedAt > 0 &&
      typeof node.lastActivityAt === 'number' &&
      node.lastActivityAt > lastDispatchedAt
    if (selectable) totalSelectableCount += 1
    if (isUpdatedSinceLastDispatch) updatedSelectableIds.push(id)

    const rawConclusion = typeof node.conclusion === 'string' ? node.conclusion.trim() : ''
    const hasConclusion = Boolean(rawConclusion && !PLACEHOLDER_CONCLUSION_RE.test(rawConclusion))
    const chatClosed = Boolean(node.chatClosed)
    const isCrossBot = Boolean(botName && targetBotName && botName !== targetBotName)

    const orderedChildren = [...(node.childrenOrder || []), ...(extraChildrenByParent.get(id) || [])]
    const children = []
    for (const cid of orderedChildren) {
      const childEntry = buildNode(cid, depth + 1, pathTitles)
      if (childEntry) children.push(childEntry)
    }

    const matchesQuery =
      !query ||
      title.toLowerCase().includes(query) ||
      botName.toLowerCase().includes(query) ||
      path.toLowerCase().includes(query) ||
      normalizedChatId.toLowerCase().includes(query)
    const matchesOnlyChat = !onlyWithChat || hasValidChat
    const selfMatches = matchesQuery && matchesOnlyChat
    const hasMatchingDescendant = children.some((c) => c.visible)
    const visible = selfMatches || hasMatchingDescendant
    const isAncestorContextOnly = !selfMatches && hasMatchingDescendant

    return {
      node,
      isRoot,
      depth,
      title,
      path,
      botName,
      chatId: normalizedChatId,
      hasValidChat,
      isTarget,
      selectable,
      wasPreviouslySelected,
      isUpdatedSinceLastDispatch,
      hasConclusion,
      chatClosed,
      isCrossBot,
      children,
      selfMatches,
      hasMatchingDescendant,
      visible,
      isAncestorContextOnly
    }
  }

  const rootEntry = buildNode(tree.rootId, 0, [])
  if (!rootEntry) {
    return { rows: [], totalSelectableCount: 0, expandableIds: [], updatedSelectableIds: [] }
  }

  const rows = []
  const expandableIds = []

  function flatten(entry) {
    if (!entry.visible) return
    const visibleChildren = entry.children.filter((c) => c.visible)
    const hasVisibleChildren = visibleChildren.length > 0
    if (hasVisibleChildren) {
      expandableIds.push(entry.node.id)
    }
    // When searching, auto-expand every ancestor that leads to a matching descendant
    const autoExpanded = Boolean(query && entry.hasMatchingDescendant)
    const isExpanded = hasVisibleChildren ? autoExpanded || !collapsedSet.has(entry.node.id) : false

    rows.push({
      node: entry.node,
      isRoot: entry.isRoot,
      depth: entry.depth,
      title: entry.title,
      path: entry.path,
      botName: entry.botName,
      chatId: entry.chatId,
      hasValidChat: entry.hasValidChat,
      isTarget: entry.isTarget,
      selectable: entry.selectable,
      wasPreviouslySelected: entry.wasPreviouslySelected,
      isUpdatedSinceLastDispatch: entry.isUpdatedSinceLastDispatch,
      hasConclusion: entry.hasConclusion,
      chatClosed: entry.chatClosed,
      isCrossBot: entry.isCrossBot,
      hasVisibleChildren,
      isExpanded,
      matchedSelf: entry.selfMatches,
      isAncestorContextOnly: entry.isAncestorContextOnly
    })

    if (hasVisibleChildren && isExpanded) {
      for (const child of visibleChildren) {
        flatten(child)
      }
    }
  }

  flatten(rootEntry)
  return { rows, totalSelectableCount, expandableIds, updatedSelectableIds }
}

export function resolveDispatchTarget(tree, targetNodeId) {
  if (!tree || !targetNodeId || !tree.nodes || !tree.nodes[targetNodeId]) {
    return {
      ok: false,
      reason: 'missing',
      message: '请先选中一个要派发的分叉节点'
    }
  }
  const node = tree.nodes[targetNodeId]
  if (node.id === tree.rootId || node.role === 'root') {
    return {
      ok: false,
      reason: 'root',
      node,
      message: '主线根节点本身即为主会话，请先选中一个具体分叉节点再派发'
    }
  }
  const defaultBotName = (node.botName && String(node.botName).trim()) || tree.rootBotName || ''
  if (node.chatId && String(node.chatId).trim()) {
    const prevCount =
      typeof node.dispatchCount === 'number' && node.dispatchCount > 0 ? node.dispatchCount : 1
    return {
      ok: true,
      mode: 'followup',
      node,
      nodeIds: [node.id],
      defaultBotName,
      isTerminal: node.status === 'decided' || node.status === 'rejected',
      isBusy: node.status === 'chatting' || node.status === 'queued',
      chatClosed: Boolean(node.chatClosed),
      dispatchRound: prevCount + 1
    }
  }
  if (node.status === 'decided') {
    return {
      ok: false,
      reason: 'decided',
      node,
      message: `当前节点「${node.title}」已锁定定案，如需派发请先恢复默认状态`
    }
  }
  if (node.status === 'rejected') {
    return {
      ok: false,
      reason: 'rejected',
      node,
      message: `当前节点「${node.title}」已否决，如需派发请先恢复默认状态`
    }
  }
  return {
    ok: true,
    mode: 'initial',
    node,
    nodeIds: [node.id],
    defaultBotName,
    isTerminal: false,
    isBusy: false,
    chatClosed: false,
    dispatchRound: 1
  }
}

export function sanitizeDispatchReferenceNodeIds(tree, excludeNodeIds, referenceNodeIds) {
  if (!tree || !tree.nodes || !Array.isArray(referenceNodeIds) || referenceNodeIds.length === 0) {
    return []
  }
  const excludeSet = new Set(Array.isArray(excludeNodeIds) ? excludeNodeIds : [excludeNodeIds])
  const out = []
  const seenChatIds = new Set()
  for (const rawId of referenceNodeIds) {
    if (typeof rawId !== 'string') continue
    const id = rawId.trim()
    if (!id || excludeSet.has(id)) continue
    const node = tree.nodes[id]
    if (!node) continue
    const rawChatId = getDispatchNodeEffectiveChatId(tree, node)
    if (!isValidDispatchChatId(rawChatId)) continue
    const cleanChatId = normalizeDispatchChatId(rawChatId)
    if (seenChatIds.has(cleanChatId)) continue
    seenChatIds.add(cleanChatId)
    out.push(id)
    if (out.length >= MAX_DISPATCH_REF_SESSIONS) break
  }
  return out
}

export function buildDispatchRequestPayload(
  tree,
  targetNodeId,
  targetBotName,
  referenceNodeIds,
  options = {}
) {
  const resolved = resolveDispatchTarget(tree, targetNodeId)
  if (!resolved.ok) return resolved
  const bot =
    resolved.mode === 'followup'
      ? resolved.defaultBotName
      : (typeof targetBotName === 'string' && targetBotName.trim()) || resolved.defaultBotName
  const cleanRefIds = sanitizeDispatchReferenceNodeIds(tree, [resolved.node.id], referenceNodeIds)
  const cleanInstruction =
    resolved.mode === 'followup' && typeof options?.followUpInstruction === 'string'
      ? options.followUpInstruction.trim()
      : ''
  return {
    ok: true,
    mode: resolved.mode,
    node: resolved.node,
    body: {
      treeId: tree.id,
      nodeIds: [resolved.node.id],
      targetBotName: bot,
      ...(cleanRefIds.length > 0 ? { referenceNodeIds: cleanRefIds } : {}),
      ...(cleanInstruction ? { followUpInstruction: cleanInstruction } : {})
    }
  }
}

export function renderDispatchReferenceTree(doc, container, rows, options = {}) {
  container.innerHTML = ''
  const selectedSet =
    options.selectedIds instanceof Set
      ? options.selectedIds
      : new Set(Array.isArray(options.selectedIds) ? options.selectedIds : [])
  const totalSelectableCount =
    typeof options.totalSelectableCount === 'number' ? options.totalSelectableCount : 0
  const hasFilter = Boolean((options.query && String(options.query).trim()) || options.onlyWithChat)

  if (!rows || rows.length === 0) {
    const empty = doc.createElement('div')
    empty.className = 'mv-dispatch-ref-empty'
    empty.textContent = hasFilter
      ? '没有匹配当前筛选条件的节点，可清空搜索词或取消「仅看有会话」'
      : '当前脉络暂无可附带的其他节点会话'
    container.appendChild(empty)
    return
  }

  for (const row of rows) {
    const item = doc.createElement('div')
    const classes = ['mv-ref-tree-row']
    if (row.isTarget) classes.push('is-current')
    else if (!row.hasValidChat) classes.push('is-no-chat')
    if (row.isAncestorContextOnly) classes.push('is-ancestor-only')
    if (row.isUpdatedSinceLastDispatch) classes.push('is-updated-row')
    if (selectedSet.has(row.node.id)) classes.push('is-selected')
    item.className = classes.join(' ')
    item.dataset.nodeId = row.node.id
    item.dataset.depth = String(row.depth)
    item.style.paddingLeft = `${8 + row.depth * 16}px`
    if (typeof item.setAttribute === 'function') {
      item.setAttribute('role', 'treeitem')
      if (row.hasVisibleChildren) {
        item.setAttribute('aria-expanded', String(row.isExpanded))
      }
    }

    if (row.hasVisibleChildren) {
      const toggleBtn = doc.createElement('button')
      toggleBtn.type = 'button'
      toggleBtn.className = 'mv-ref-tree-toggle'
      toggleBtn.dataset.toggleNodeId = row.node.id
      toggleBtn.textContent = row.isExpanded ? '▾' : '▸'
      toggleBtn.title = row.isExpanded ? '收起子节点' : '展开子节点'
      item.appendChild(toggleBtn)
    } else {
      const spacer = doc.createElement('span')
      spacer.className = 'mv-ref-tree-spacer'
      spacer.textContent = ''
      item.appendChild(spacer)
    }

    const chk = doc.createElement('input')
    chk.type = 'checkbox'
    chk.className = 'mv-ref-tree-checkbox'
    chk.dataset.refNodeId = row.node.id
    chk.checked = selectedSet.has(row.node.id)
    chk.disabled = !row.selectable
    item.appendChild(chk)

    const roleMeta = getRoleMeta(row.node.role, row.isRoot)
    const main = doc.createElement('div')
    main.className = 'mv-ref-tree-main'
    main.title = row.path

    const iconSpan = doc.createElement('span')
    iconSpan.className = 'mv-ref-tree-role-icon'
    iconSpan.textContent = roleMeta.icon
    main.appendChild(iconSpan)

    const titleSpan = doc.createElement('span')
    titleSpan.className = 'mv-ref-tree-title'
    titleSpan.textContent = row.title
    main.appendChild(titleSpan)
    item.appendChild(main)

    const badges = doc.createElement('div')
    badges.className = 'mv-ref-tree-badges'
    if (row.isTarget) {
      const curBadge = doc.createElement('span')
      curBadge.className = 'mv-ref-badge is-current'
      curBadge.textContent = '当前'
      badges.appendChild(curBadge)
    } else if (!row.hasValidChat) {
      const noChatBadge = doc.createElement('span')
      noChatBadge.className = 'mv-ref-badge is-no-chat'
      noChatBadge.textContent = '无会话'
      badges.appendChild(noChatBadge)
    } else {
      if (row.wasPreviouslySelected && row.isUpdatedSinceLastDispatch) {
        const comboBadge = doc.createElement('span')
        comboBadge.className = 'mv-ref-badge is-prev-updated'
        comboBadge.textContent = '🆕 上次已选·有更新'
        comboBadge.title = '上次派发已勾选过此参考会话，且之后产生了新对话'
        badges.appendChild(comboBadge)
      } else if (row.isUpdatedSinceLastDispatch) {
        const updBadge = doc.createElement('span')
        updBadge.className = 'mv-ref-badge is-updated'
        updBadge.textContent = '🆕 有更新'
        updBadge.title = '该节点在上次派发后产生了新对话'
        badges.appendChild(updBadge)
      } else if (row.wasPreviouslySelected) {
        const prevBadge = doc.createElement('span')
        prevBadge.className = 'mv-ref-badge is-prev-selected'
        prevBadge.textContent = '上次已选'
        prevBadge.title = '上次派发曾附带此参考会话'
        badges.appendChild(prevBadge)
      }
      if (row.botName) {
        const botBadge = doc.createElement('span')
        botBadge.className = row.isCrossBot ? 'mv-ref-badge is-bot is-cross-bot' : 'mv-ref-badge is-bot'
        botBadge.textContent = row.isCrossBot ? `跨Bot·${row.botName}` : row.botName
        botBadge.title = row.isCrossBot ? `跨 Bot 会话：${row.botName}` : `所属 Bot：${row.botName}`
        badges.appendChild(botBadge)
      }
      const statusBadge = doc.createElement('span')
      statusBadge.className = row.chatClosed ? 'mv-ref-badge is-closed' : 'mv-ref-badge is-open'
      statusBadge.textContent = row.chatClosed ? '已关闭' : '打开中'
      badges.appendChild(statusBadge)
      if (row.hasConclusion) {
        const concBadge = doc.createElement('span')
        concBadge.className = 'mv-ref-badge is-has-conclusion'
        concBadge.textContent = '已含定论'
        badges.appendChild(concBadge)
      }
    }
    item.appendChild(badges)
    container.appendChild(item)
  }

  if (totalSelectableCount === 0 && !hasFilter) {
    const hint = doc.createElement('div')
    hint.className = 'mv-dispatch-ref-footnote'
    hint.textContent = '当前暂无其他带有效会话的节点可勾选（派发或绑定主线聊窗后即可作为参考附带）'
    container.appendChild(hint)
  }
}

export function createDispatchModalElements(doc, tree, targetNodes, defaultBotName, options = {}) {
  const isSingle = targetNodes.length === 1
  const primaryNode = targetNodes[0]
  const targetNodeIds = targetNodes.map((n) => n.id)
  const fallbackBot = defaultBotName || tree.rootBotName || ''
  const isFollowUp =
    options?.mode === 'followup' ||
    (isSingle &&
      options?.mode !== 'initial' &&
      Boolean(primaryNode?.chatId && String(primaryNode.chatId).trim()))
  const prevDispatchCount =
    typeof primaryNode?.dispatchCount === 'number' && primaryNode.dispatchCount > 0
      ? primaryNode.dispatchCount
      : primaryNode?.chatId && String(primaryNode.chatId).trim()
        ? 1
        : 0
  const nextDispatchRound = isFollowUp ? Math.max(2, prevDispatchCount + 1) : 1

  const wrap = doc.createElement('div')
  wrap.className = isFollowUp ? 'mv-dispatch-grid is-followup' : 'mv-dispatch-grid'

  // Left Column (~52%): compact target + bot selector (+ optional follow-up input) on top, full-height reference session tree below
  const leftCol = doc.createElement('div')
  leftCol.className = 'mv-dispatch-col-left'

  const topCompact = doc.createElement('div')
  topCompact.className = 'mv-dispatch-top-compact'

  const followupNotice = doc.createElement('div')
  followupNotice.className = 'mv-dispatch-notice-stack'
  followupNotice.hidden = true
  if (isFollowUp) {
    topCompact.appendChild(followupNotice)
  }

  const targetField = doc.createElement('div')
  targetField.className = 'mv-field'
  targetField.innerHTML = `<label class="mv-label">${
    isFollowUp
      ? `继续派发节点（第 ${nextDispatchRound} 轮 · 复用原会话）`
      : isSingle
        ? '当前派发节点'
        : `本次新建待派发子分叉（${targetNodes.length} 个）`
  }</label>`

  const targetList = doc.createElement('div')
  targetList.className = 'mv-dispatch-target-list'
  for (const node of targetNodes) {
    const card = doc.createElement('div')
    card.className = 'mv-dispatch-target-card'
    card.dataset.nodeId = node.id
    const nodeRoleMeta = getRoleMeta(node.role, false)
    const chatStateHtml = isFollowUp
      ? `<div class="mv-dispatch-target-meta">${
          node.chatClosed
            ? '原聊窗：已关闭（发送时自动恢复原历史并续发）'
            : '原聊窗：打开中（在已有会话中追加执行）'
        }</div>`
      : ''
    card.innerHTML =
      `<div class="mv-dispatch-target-head">` +
      `<span class="mv-role-pill ${nodeRoleMeta.badgeClass}">${nodeRoleMeta.icon} ${nodeRoleMeta.shortLabel}</span>` +
      `<span>${escapeHtml(node.title)}</span></div>` +
      chatStateHtml +
      (node.prompt ? `<div class="mv-muted mv-dispatch-target-prompt">${escapeHtml(node.prompt)}</div>` : '')
    targetList.appendChild(card)
  }
  targetField.appendChild(targetList)

  const botField = doc.createElement('div')
  botField.className = 'mv-field'
  botField.innerHTML = `<label class="mv-label">${
    isFollowUp
      ? '原会话所属 Bot（已锁定，继续在原聊窗执行）'
      : '派发目标 Bot（默认继承主线，支持跨 Bot 派发）'
  }</label>`
  const botSelect = doc.createElement('select')
  botSelect.className = 'mv-select'
  botSelect.disabled = isFollowUp
  botSelect.innerHTML = `<option value="${escapeHtml(fallbackBot)}">${escapeHtml(fallbackBot)}${
    isFollowUp ? '（原会话已锁定）' : fallbackBot === tree.rootBotName ? '（主线默认）' : ''
  }</option>`
  botField.appendChild(botSelect)

  const botHint = doc.createElement('div')
  botHint.className = 'mv-dispatch-bot-hint'
  botHint.hidden = true
  botField.appendChild(botHint)

  let followupField = null
  let followupTextarea = null
  if (isFollowUp) {
    followupField = doc.createElement('div')
    followupField.className = 'mv-field'
    const fLabel = doc.createElement('label')
    fLabel.className = 'mv-label'
    fLabel.textContent = '📝 本轮追加要求 / 补充说明（可选）'
    followupTextarea = doc.createElement('textarea')
    followupTextarea.className = 'mv-textarea mv-dispatch-followup-input'
    followupTextarea.rows = 2
    followupTextarea.placeholder =
      '说明本轮想让 Bot 结合最新参考上下文具体核查、补充或改动什么（留空则默认让 Bot 结合勾选的参考会话与已锁定定论继续推进）…'
    followupField.append(fLabel, followupTextarea)
    topCompact.append(targetField, botField, followupField)
  } else {
    topCompact.append(targetField, botField)
  }

  // Reference sessions tree panel (full height in left column)
  const refPanel = doc.createElement('div')
  refPanel.className = 'mv-dispatch-ref-panel'

  const refHead = doc.createElement('div')
  refHead.className = 'mv-dispatch-ref-head'
  const refTitleWrap = doc.createElement('div')
  refTitleWrap.className = 'mv-dispatch-ref-title-wrap'
  const refTitle = doc.createElement('label')
  refTitle.className = 'mv-label'
  refTitle.textContent = '📎 附带参考会话（按父子层级多选，可选）'
  refTitleWrap.appendChild(refTitle)

  const refCountPill = doc.createElement('span')
  refCountPill.className = 'mv-pill mv-pill-muted mv-dispatch-ref-count'
  refCountPill.textContent = `0 / ${MAX_DISPATCH_REF_SESSIONS}`
  refHead.append(refTitleWrap, refCountPill)

  const refToolbar = doc.createElement('div')
  refToolbar.className = 'mv-dispatch-ref-toolbar'

  const refSearchInput = doc.createElement('input')
  refSearchInput.type = 'search'
  refSearchInput.className = 'mv-input mv-dispatch-ref-search'
  refSearchInput.placeholder = '搜索节点标题、Bot 或路径…'
  refSearchInput.autocomplete = 'off'

  const refControls = doc.createElement('div')
  refControls.className = 'mv-dispatch-ref-controls'

  const onlyChatLabel = doc.createElement('label')
  onlyChatLabel.className = 'mv-dispatch-ref-filter'
  const onlyChatCheckbox = doc.createElement('input')
  onlyChatCheckbox.type = 'checkbox'
  onlyChatCheckbox.className = 'mv-ref-only-chat-chk'
  const onlyChatSpan = doc.createElement('span')
  onlyChatSpan.textContent = '仅看有会话'
  onlyChatLabel.append(onlyChatCheckbox, onlyChatSpan)

  const refActionsRight = doc.createElement('div')
  refActionsRight.className = 'mv-dispatch-ref-actions'

  let btnSelectUpdatedRefs = null
  if (isFollowUp) {
    btnSelectUpdatedRefs = doc.createElement('button')
    btnSelectUpdatedRefs.type = 'button'
    btnSelectUpdatedRefs.className = 'mv-link-btn mv-dispatch-ref-btn mv-dispatch-ref-updated-btn'
    btnSelectUpdatedRefs.textContent = '✨ 一键勾选有更新'
    btnSelectUpdatedRefs.disabled = true
    refActionsRight.appendChild(btnSelectUpdatedRefs)
  }

  const btnExpandToggle = doc.createElement('button')
  btnExpandToggle.type = 'button'
  btnExpandToggle.className = 'mv-link-btn mv-dispatch-ref-btn'
  btnExpandToggle.textContent = '全部收起'

  const btnClearRefs = doc.createElement('button')
  btnClearRefs.type = 'button'
  btnClearRefs.className = 'mv-link-btn mv-dispatch-ref-btn'
  btnClearRefs.textContent = '清空'
  btnClearRefs.disabled = true

  refActionsRight.append(btnExpandToggle, btnClearRefs)
  refControls.append(onlyChatLabel, refActionsRight)
  refToolbar.append(refSearchInput, refControls)

  const refChipsBar = doc.createElement('div')
  refChipsBar.className = 'mv-dispatch-ref-chips'
  refChipsBar.hidden = true

  const refTreeBox = doc.createElement('div')
  refTreeBox.className = 'mv-dispatch-ref-tree'
  if (typeof refTreeBox.setAttribute === 'function') {
    refTreeBox.setAttribute('role', 'tree')
    refTreeBox.setAttribute('aria-label', '附带参考会话层级树')
  }

  const initialTreeData = buildDispatchReferenceTreeRows(tree, {
    targetNodeIds,
    targetBotName: fallbackBot,
    ...(isFollowUp
      ? {
          lastDispatchedAt: primaryNode?.dispatchedAt,
          prevRefNodeIds: primaryNode?.dispatchRefNodeIds
        }
      : {})
  })
  renderDispatchReferenceTree(doc, refTreeBox, initialTreeData.rows, {
    selectedIds: new Set(),
    totalSelectableCount: initialTreeData.totalSelectableCount
  })
  if (initialTreeData.expandableIds.length === 0) {
    btnExpandToggle.disabled = true
  }
  if (btnSelectUpdatedRefs) {
    const updCount = initialTreeData.updatedSelectableIds.length
    btnSelectUpdatedRefs.textContent =
      updCount > 0 ? `✨ 一键勾选有更新 (${updCount})` : '✨ 暂无新更新'
    btnSelectUpdatedRefs.disabled = updCount === 0
  }

  refPanel.append(refHead, refToolbar, refChipsBar, refTreeBox)
  leftCol.append(topCompact, refPanel)

  // Right Column (~48%): full-height context preview
  const rightCol = doc.createElement('div')
  rightCol.className = 'mv-dispatch-col-right'

  const previewField = doc.createElement('div')
  previewField.className = 'mv-field mv-dispatch-preview-field'

  const previewHead = doc.createElement('div')
  previewHead.className = 'mv-dispatch-preview-head'
  const previewLabel = doc.createElement('label')
  previewLabel.className = 'mv-label'
  previewLabel.textContent = isFollowUp
    ? '本次「追加派发」消息预览（发往原会话）'
    : isSingle
      ? '自动拼接的「前情提要」预览'
      : '自动拼接的「前情提要」预览（首张新建分叉）'
  const previewStats = doc.createElement('span')
  previewStats.className = 'mv-dispatch-preview-stats'
  previewStats.textContent = '0 字 · 附带 0 个会话'
  previewHead.append(previewLabel, previewStats)

  const previewBox = doc.createElement('div')
  previewBox.className = 'mv-preview-box'
  previewBox.textContent = isFollowUp ? '正在生成追加派发消息预览…' : '正在生成前情提要预览…'

  const emptyGuardHint = doc.createElement('div')
  emptyGuardHint.className = 'mv-dispatch-empty-guard'
  emptyGuardHint.hidden = true

  previewField.append(previewHead, previewBox, emptyGuardHint)
  rightCol.appendChild(previewField)

  wrap.append(leftCol, rightCol)

  return {
    wrap,
    leftCol,
    rightCol,
    followupNotice,
    targetField,
    botField,
    botSelect,
    botHint,
    followupField,
    followupTextarea,
    refPanel,
    refCountPill,
    refSearchInput,
    onlyChatCheckbox,
    btnSelectUpdatedRefs,
    btnExpandToggle,
    btnClearRefs,
    refChipsBar,
    refTreeBox,
    previewField,
    previewStats,
    previewBox,
    emptyGuardHint,
    primaryNode,
    isFollowUp,
    nextDispatchRound
  }
}

function byId(id) {
  const el = document.getElementById(id)
  if (!el) throw new Error(`Missing DOM element #${id}`)
  return el
}

const dom = IS_BROWSER
  ? {
  btnTreePicker: byId('btn-tree-picker'),
  activeTreeTitle: byId('active-tree-title'),
  activeTreeProgress: byId('active-tree-progress'),
  treePopover: byId('tree-popover'),
  popoverSearchInput: byId('popover-search-input'),
  btnPopoverClear: byId('btn-popover-clear'),
  popoverSubtitle: byId('popover-subtitle'),
  popoverList: byId('popover-list'),
  btnNewTree: byId('btn-new-tree'),

  btnViewMindmap: byId('btn-view-mindmap'),
  btnViewOutline: byId('btn-view-outline'),
  btnRefresh: byId('btn-refresh'),
  btnTheme: byId('btn-theme'),
  btnToggleDrawer: byId('btn-toggle-drawer'),

  emptyState: byId('empty-state'),
  btnEmptyNew: byId('btn-empty-new'),
  btnEmptyDemo: byId('btn-empty-demo'),

  mindmapView: byId('mindmap-view'),
  mindmapViewport: byId('mindmap-viewport'),
  mindmapStage: byId('mindmap-stage'),
  mindmapSvg: document.getElementById('mindmap-svg'),
  mindmapNodes: byId('mindmap-nodes'),
  mergeRibbon: byId('merge-ribbon'),
  syncDot: byId('sync-dot'),
  syncText: byId('sync-text'),
  btnZoomOut: byId('btn-zoom-out'),
  zoomLabel: byId('zoom-label'),
  btnZoomIn: byId('btn-zoom-in'),
  btnZoom100: byId('btn-zoom-100'),
  btnZoomFit: byId('btn-zoom-fit'),
  btnCruise: byId('btn-cruise'),
  btnNodeLocator: byId('btn-node-locator'),
  nodeLocatorBackdrop: byId('node-locator-backdrop'),
  nodeLocatorDialog: byId('node-locator-dialog'),
  nodeLocatorInput: byId('node-locator-input'),
  nodeLocatorList: byId('node-locator-list'),
  nodeLocatorCount: byId('node-locator-count'),

  outlineView: byId('outline-view'),
  outlineList: byId('outline-list'),

  inspector: byId('inspector'),
  inspRoleBadge: byId('insp-role-badge'),
  inspStatusPill: byId('insp-status-pill'),
  btnDrawerCollapse: byId('btn-drawer-collapse'),
  inspChatChip: byId('insp-chat-chip'),
  btnInspJump: byId('btn-insp-jump'),
  btnInspDispatch: byId('btn-insp-dispatch'),
  inspQueueBanner: byId('insp-queue-banner'),
  inspQueueHead: byId('insp-queue-head'),
  inspQueueReason: byId('insp-queue-reason'),
  inspTitle: byId('insp-title'),
  inspRole: byId('insp-role'),
  inspParentWrap: byId('insp-parent-wrap'),
  inspParent: byId('insp-parent'),
  inspParentHint: byId('insp-parent-hint'),
  inspPromptWrap: byId('insp-prompt-wrap'),
  inspPrompt: byId('insp-prompt'),
  inspLastSaidWrap: byId('insp-last-said-wrap'),
  inspReplyTime: byId('insp-reply-time'),
  inspLastSaid: byId('insp-last-said'),
  inspConclusion: byId('insp-conclusion'),
  inspConclusionCount: byId('insp-conclusion-count'),
  inspDistillStatus: byId('insp-distill-status'),
  inspPendingBanner: byId('insp-pending-banner'),
  inspPendingPreview: byId('insp-pending-preview'),
  btnInspPendingAccept: byId('btn-insp-pending-accept'),
  btnInspPendingDismiss: byId('btn-insp-pending-dismiss'),
  btnInspDistill: byId('btn-insp-distill'),
  inspRejectWrap: byId('insp-reject-wrap'),
  inspRejectReason: byId('insp-reject-reason'),
  inspDecisionSection: byId('insp-decision-section'),
  btnInspDecide: byId('btn-insp-decide'),
  btnInspReject: byId('btn-insp-reject'),
  btnInspDecisionMore: byId('btn-insp-decision-more'),
  inspDecisionMenu: byId('insp-decision-menu'),
  btnInspResetStatus: byId('btn-insp-reset-status'),
  inspResetStatusHint: byId('insp-reset-status-hint'),
  closeChatPrefWrap: byId('close-chat-pref-wrap'),
  chkCloseOnDecide: byId('chk-close-on-decide'),
  btnInspAddChild: byId('btn-insp-add-child'),
  btnInspDelete: byId('btn-insp-delete'),

  nodeContextMenu: byId('node-context-menu'),
  modalBackdrop: byId('modal-backdrop'),
  modalDialog: byId('modal-dialog'),
  toast: byId('toast')
  }
  : {}

/* ==================== Helpers ==================== */

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function formatRelativeTime(ts) {
  if (!ts) return ''
  const diff = Math.max(0, Date.now() - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days === 1) return '昨天'
  if (days < 30) return `${days} 天前`
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function formatScheduleTime(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
}

function buildQueueBannerInfo(node) {
  if (!node) return null
  const meta = node.queueMeta && typeof node.queueMeta === 'object' ? node.queueMeta : null
  if (node.status === 'queued') {
    const etaStr = meta?.nextRunAt ? formatScheduleTime(meta.nextRunAt) : ''
    const headline = etaStr ? `⏰ 预计 ${etaStr} 接力` : '⏳ 正在排队等待外部接力'
    const reason = typeof meta?.reason === 'string' ? meta.reason.trim() : ''
    return { kind: 'queued', headline, reason }
  }
  if (node.status === 'waiting' && meta?.timedOut) {
    const etaStr = meta.nextRunAt ? formatScheduleTime(meta.nextRunAt) : ''
    const headline = etaStr
      ? `⚠️ 接力已超时未触发（原定 ${etaStr}），建议查看`
      : '⚠️ 接力已超时未触发，建议查看'
    const reason = typeof meta.reason === 'string' ? meta.reason.trim() : ''
    return { kind: 'timeout', headline, reason }
  }
  return null
}

function showToast(message, isError = false, durationMs) {
  dom.toast.textContent = message
  dom.toast.classList.toggle('is-error', isError)
  dom.toast.hidden = false
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  const timeout = typeof durationMs === 'number' && durationMs > 0 ? durationMs : isError ? 4200 : 2500
  toastTimer = window.setTimeout(() => {
    dom.toast.hidden = true
  }, timeout)
}

function applyTheme(mode, persist = false) {
  const isDark = mode === 'dark'
  document.documentElement.classList.toggle('dark', isDark)
  document.documentElement.classList.toggle('light', !isDark)
  dom.btnTheme.textContent = isDark ? '☀️' : '🌙'
  dom.btnTheme.title = isDark ? '切换到浅色主题' : '切换到深色主题'
  if (persist) {
    try {
      window.localStorage.setItem('mindtree.theme', mode)
    } catch {
      // ignore storage failure
    }
  }
}

function initTheme() {
  if (initialThemeParam === 'dark' || initialThemeParam === 'light') {
    applyTheme(initialThemeParam, false)
    return
  }
  let stored = null
  try {
    stored = window.localStorage.getItem('mindtree.theme')
  } catch {
    // ignore
  }
  if (stored === 'dark' || stored === 'light') {
    applyTheme(stored, false)
    return
  }
  const prefersDark =
    window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
  applyTheme(prefersDark ? 'dark' : 'light', false)
}

function getTreeProgress(tree) {
  const counts = { decided: 0, rejected: 0, waiting: 0, queued: 0, chatting: 0, todo: 0, total: 0 }
  for (const node of Object.values(tree.nodes)) {
    if (node.id === tree.rootId) continue
    counts.total += 1
    if (counts[node.status] !== undefined) counts[node.status] += 1
  }
  return counts
}

function getDepthFirstNodes(tree) {
  const out = []
  const visited = new Set()
  function walk(id, depth) {
    if (visited.has(id)) return
    const node = tree.nodes[id]
    if (!node) return
    visited.add(id)
    out.push({ node, depth })
    for (const cid of node.childrenOrder) walk(cid, depth + 1)
  }
  walk(tree.rootId, 0)
  return out
}

const DECIDE_CHILDREN_INCOMPLETE_MESSAGE =
  '子节点没有完成锁定，需要完成锁定之后才能锁定当前节点的方案'
const REJECT_CHILDREN_INCOMPLETE_MESSAGE =
  '子节点没有完成锁定或否决，需要所有子节点完成锁定或否决后才能否决当前节点的方案'

function isTerminalNodeStatus(status) {
  return status === 'decided' || status === 'rejected'
}

function getIncompleteDescendantNodesLocal(tree, nodeId) {
  const start = tree?.nodes?.[nodeId]
  if (!start) return []
  const incomplete = []
  const visited = new Set([nodeId])

  const extraChildrenByParent = new Map()
  for (const node of Object.values(tree.nodes || {})) {
    if (!node || !node.parentId) continue
    const parent = tree.nodes[node.parentId]
    if (parent && !(parent.childrenOrder || []).includes(node.id)) {
      const list = extraChildrenByParent.get(node.parentId) || []
      list.push(node.id)
      extraChildrenByParent.set(node.parentId, list)
    }
  }

  function walk(parentId) {
    const parent = tree.nodes[parentId]
    if (!parent) return
    const orderedIds = parent.childrenOrder || []
    const extraIds = extraChildrenByParent.get(parentId) || []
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

function validateNodeCanFinalizeLocal(tree, nodeId, action) {
  const incompleteDescendants = getIncompleteDescendantNodesLocal(tree, nodeId)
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

function countConclusionLines(text) {
  if (!text || typeof text !== 'string') return 0
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean).length
}

function hasUnlockedAncestorLocal(tree, nodeId) {
  if (!tree || !nodeId) return false
  const seen = new Set([nodeId])
  let cur = tree.nodes?.[nodeId]?.parentId || null
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const anc = tree.nodes?.[cur]
    if (!anc) break
    if (
      anc.status !== 'decided' &&
      anc.status !== 'rejected' &&
      anc.status !== 'chatting' &&
      anc.status !== 'queued'
    ) {
      return true
    }
    cur = anc.parentId || null
  }
  return false
}

function syncConclusionMetaUi(text) {
  const lineCount = countConclusionLines(text)
  if (dom.inspConclusionCount) {
    if (lineCount >= 4) {
      dom.inspConclusionCount.textContent = `${lineCount} 条`
      dom.inspConclusionCount.hidden = false
    } else {
      dom.inspConclusionCount.hidden = true
    }
  }
  if (dom.inspConclusion) {
    dom.inspConclusion.rows = Math.min(18, Math.max(6, lineCount + 1))
  }
}

function countEligibleSubtreeConclusionsLocal(tree, nodeId) {
  const start = tree?.nodes?.[nodeId]
  if (!start) return { decided: 0, rejected: 0, total: 0 }
  let decided = 0
  let rejected = 0
  const visited = new Set([nodeId])

  const extraChildrenByParent = new Map()
  for (const n of Object.values(tree.nodes || {})) {
    if (!n || !n.parentId) continue
    const parent = tree.nodes[n.parentId]
    if (parent && !(parent.childrenOrder || []).includes(n.id)) {
      const list = extraChildrenByParent.get(n.parentId) || []
      list.push(n.id)
      extraChildrenByParent.set(n.parentId, list)
    }
  }

  function walk(parentId) {
    const parent = tree.nodes[parentId]
    if (!parent) return
    const orderedIds = parent.childrenOrder || []
    const extraIds = extraChildrenByParent.get(parentId) || []
    for (const cid of [...orderedIds, ...extraIds]) {
      if (!cid || visited.has(cid)) continue
      const child = tree.nodes[cid]
      if (!child) continue
      visited.add(cid)
      if (child.status === 'rejected') {
        rejected += 1
        continue
      }
      if (child.status === 'decided' && (child.conclusion || '').trim().length > 0) {
        decided += 1
      }
      walk(cid)
    }
  }

  walk(nodeId)
  return { decided, rejected, total: decided + rejected }
}

function getDescendantIdsLocal(tree, nodeId) {
  const descendants = new Set()
  const start = tree?.nodes?.[nodeId]
  if (!start) return descendants
  const stack = [...(start.childrenOrder || [])]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur || cur === nodeId || descendants.has(cur)) continue
    const node = tree.nodes[cur]
    if (!node) continue
    descendants.add(cur)
    for (const cid of node.childrenOrder || []) stack.push(cid)
  }
  return descendants
}

function getReparentCandidates(tree, nodeId) {
  const excluded = getDescendantIdsLocal(tree, nodeId)
  excluded.add(nodeId)
  return getDepthFirstNodes(tree).filter(({ node }) => !excluded.has(node.id))
}

function getChattingNodes(tree) {
  return Object.values(tree.nodes).filter(
    (n) => n.id !== tree.rootId && n.status === 'chatting' && Boolean(n.chatId) && Boolean(n.botName)
  )
}

function getSyncableNodes(tree) {
  return Object.values(tree.nodes).filter(
    (n) =>
      n.id !== tree.rootId &&
      Boolean(n.chatId) &&
      Boolean(n.botName) &&
      (n.status === 'chatting' || n.status === 'queued' || n.status === 'waiting')
  )
}

function getGlobalSyncDemand() {
  let hasChatting = false
  let hasQueued = false
  let hasWaiting = false
  for (const tree of state.trees) {
    for (const node of getSyncableNodes(tree)) {
      if (node.status === 'chatting') hasChatting = true
      else if (node.status === 'queued') hasQueued = true
      else if (node.status === 'waiting') hasWaiting = true
    }
  }
  return { hasChatting, hasQueued, hasWaiting, hasAny: hasChatting || hasQueued || hasWaiting }
}

function searchTreesLocal(trees, query) {
  const q = query.trim().toLowerCase()
  const sorted = [...trees].sort((a, b) => b.updatedAt - a.updatedAt)
  const out = []
  for (const tree of sorted) {
    if (!q) {
      out.push({ tree, progress: getTreeProgress(tree), matchedSnippets: [] })
      continue
    }
    const snippets = []
    let hit =
      tree.title.toLowerCase().includes(q) ||
      (tree.rootBotName || '').toLowerCase().includes(q) ||
      (tree.rootChatTitle || '').toLowerCase().includes(q)
    for (const node of Object.values(tree.nodes)) {
      if (node.id === tree.rootId && !node.conclusion) continue
      if (node.title.toLowerCase().includes(q)) {
        hit = true
        snippets.push(`分叉：${node.title}`)
      } else if ((node.conclusion || '').toLowerCase().includes(q)) {
        hit = true
        snippets.push(`定论：${node.conclusion}`)
      } else if ((node.prompt || '').toLowerCase().includes(q)) {
        hit = true
        snippets.push(`问题：${node.prompt}`)
      } else if ((node.rejectReason || '').toLowerCase().includes(q)) {
        hit = true
        snippets.push(`否决：${node.rejectReason}`)
      } else if ((node.botName || '').toLowerCase().includes(q)) {
        hit = true
      }
    }
    if (hit) {
      out.push({ tree, progress: getTreeProgress(tree), matchedSnippets: snippets.slice(0, 2) })
    }
  }
  return out
}

function getActiveTree() {
  if (!state.activeTreeId) return null
  return state.trees.find((t) => t.id === state.activeTreeId) || null
}

function getSelectedNode(tree) {
  if (!tree) return null
  if (state.selectedNodeId && tree.nodes[state.selectedNodeId]) {
    return tree.nodes[state.selectedNodeId]
  }
  return tree.nodes[tree.rootId] || null
}

/* ==================== API Client ==================== */

function isNetworkFetchError(err) {
  if (!err) return false
  const msg = String(err.message || err)
  return (
    err instanceof TypeError ||
    /failed to fetch|load failed|networkerror|err_connection_refused|fetch failed/i.test(msg)
  )
}

async function apiRequest(path, options = {}) {
  const headers = { ...(options.headers || {}) }
  if (authToken) headers.Authorization = `Bearer ${authToken}`
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'

  const fetchOpts = {
    method: options.method || (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  }

  let res
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      res = await fetch(path, fetchOpts)
      break
    } catch (err) {
      if (attempt === 0 && isNetworkFetchError(err)) {
        await new Promise((r) => window.setTimeout(r, 900))
        continue
      }
      if (isNetworkFetchError(err)) {
        dom.syncDot.classList.add('is-offline')
        dom.syncText.textContent = '后台已断开'
        throw new Error(
          '与插件后台连接已断开（后台可能刚休眠或重启），请在右侧「脉络 · MindTree」栏点一下「在主窗口打开大视图」自动重连'
        )
      }
      throw err
    }
  }

  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
  if (!res.ok || data.ok === false) {
    const apiErr = new Error(data.error || `请求失败 (${res.status})`)
    if (data.code) apiErr.code = data.code
    throw apiErr
  }
  return data
}

function syncUrlActiveTree(treeId) {
  if (!treeId) return
  try {
    const nextUrl = new URL(window.location.href)
    if (nextUrl.searchParams.get('tree') === treeId) return
    nextUrl.searchParams.set('tree', treeId)
    window.history.replaceState(null, '', nextUrl.toString())
  } catch {
    // ignore history failure
  }
}

function triggerAssetVersionReload(nextVersion) {
  if (!nextVersion || assetReloadScheduled) return
  if (dragReparent.phase === 'dragging') {
    pendingReloadVersion = nextVersion
    return
  }
  try {
    if (window.sessionStorage.getItem('mindtree.autoReloadedVersion') === nextVersion) {
      return
    }
    window.sessionStorage.setItem('mindtree.autoReloadedVersion', nextVersion)
  } catch {
    // ignore storage restriction
  }
  assetReloadScheduled = true
  pendingReloadVersion = null
  showToast('检测到脉络插件已更新，正在自动刷新大视图…')
  void flushPendingNodePatch().finally(() => {
    window.setTimeout(() => {
      try {
        const nextUrl = new URL(window.location.href)
        nextUrl.searchParams.set('v', nextVersion)
        if (state.activeTreeId) nextUrl.searchParams.set('tree', state.activeTreeId)
        nextUrl.searchParams.set(
          'theme',
          document.documentElement.classList.contains('dark') ? 'dark' : 'light'
        )
        window.location.replace(nextUrl.toString())
      } catch {
        window.location.reload()
      }
    }, 180)
  })
}

function checkServerAssetVersion(serverVersion) {
  const next = typeof serverVersion === 'string' ? serverVersion.trim() : ''
  if (!next || !loadedAssetVersion || next === loadedAssetVersion) return
  triggerAssetVersionReload(next)
}

function applyServerState(payload, opts = {}) {
  if (!payload || !Array.isArray(payload.trees)) return
  if (payload.assetVersion) {
    checkServerAssetVersion(payload.assetVersion)
  }
  if (dragReparent.phase === 'dragging') {
    deferredServerState = { payload, opts }
    return
  }
  state.trees = [...payload.trees].sort((a, b) => b.updatedAt - a.updatedAt)
  if (payload.layouts && typeof payload.layouts === 'object') {
    state.layouts = payload.layouts
  }
  if (payload.prefs) {
    state.prefs = { ...state.prefs, ...payload.prefs }
  }
  if (payload.settings) {
    state.settings = { ...state.settings, ...payload.settings }
  }

  if (state.trees.length === 0) {
    state.activeTreeId = null
    state.selectedNodeId = null
    requestTreeAutoFit()
    render()
    ensurePollingState()
    return
  }

  const desiredId = opts.forceTreeId || state.activeTreeId || state.prefs.activeTreeId
  const found = desiredId ? state.trees.find((t) => t.id === desiredId) : null
  const target = found || state.trees[0]
  const treeSwitched = state.activeTreeId !== target.id
  state.activeTreeId = target.id
  syncUrlActiveTree(target.id)

  if (opts.selectNodeId && target.nodes[opts.selectNodeId]) {
    state.selectedNodeId = opts.selectNodeId
  } else if (treeSwitched || !state.selectedNodeId || !target.nodes[state.selectedNodeId]) {
    state.selectedNodeId = target.rootId
  }

  if (treeSwitched || opts.autoFit) {
    requestTreeAutoFit()
  } else if (opts.viewportAdjust && opts.viewportAdjust.treeId === target.id) {
    pendingFocusNode = null
    pendingViewportAdjust = opts.viewportAdjust
  }

  document.title = `脉络 · MindTree — ${target.title}`
  render()
  ensurePollingState()
}

async function flushPendingNodePatch() {
  if (nodePatchTimer !== null) {
    window.clearTimeout(nodePatchTimer)
    nodePatchTimer = null
  }
  if (!pendingNodePatch) return
  const { treeId, nodeId, patch } = pendingNodePatch
  pendingNodePatch = null
  try {
    const res = await apiRequest('/api/nodes/update', {
      body: { treeId, nodeId, patch }
    })
    applyServerState(res.state)
  } catch (err) {
    showToast(`自动保存失败：${err.message}`, true)
  }
}

function queueNodePatch(treeId, nodeId, patch) {
  if (
    pendingNodePatch &&
    pendingNodePatch.treeId === treeId &&
    pendingNodePatch.nodeId === nodeId
  ) {
    pendingNodePatch.patch = { ...pendingNodePatch.patch, ...patch }
  } else {
    if (pendingNodePatch) void flushPendingNodePatch()
    pendingNodePatch = { treeId, nodeId, patch: { ...patch } }
  }
  if (nodePatchTimer !== null) window.clearTimeout(nodePatchTimer)
  nodePatchTimer = window.setTimeout(() => {
    void flushPendingNodePatch()
  }, 260)
}

/* ==================== Canvas Transform ==================== */

function cancelCanvasPanAnimation() {
  if (canvasFocusDelayTimer !== null && IS_BROWSER) {
    window.clearTimeout(canvasFocusDelayTimer)
    canvasFocusDelayTimer = null
  }
  if (canvasPanAnimRaf !== null && IS_BROWSER) {
    window.cancelAnimationFrame(canvasPanAnimRaf)
    canvasPanAnimRaf = null
  }
}

function takeManualCanvasControl() {
  cancelCanvasPanAnimation()
  userAdjustedViewport = true
  needsAutoFit = false
  pendingViewportAdjust = null
  pendingFocusNode = null
  if (state.activeTreeId) viewportInitializedTreeId = state.activeTreeId
}

function updateHandCursor() {
  dom.mindmapViewport.classList.toggle('is-hand-tool', spaceHeld || (canvas.panning && canvas.handPan))
}

function blurInspectorInput() {
  const active = document.activeElement
  if (dom.inspector.contains(active) && isCanvasInputTarget(active)) active.blur()
}

function beginCanvasPan(e, handPan = false) {
  e.preventDefault()
  takeManualCanvasControl()
  canvas.panning = true
  canvas.pointerId = e.pointerId
  canvas.handPan = handPan
  canvas.moved = false
  canvas.startClientX = e.clientX
  canvas.startClientY = e.clientY
  canvas.startX = canvas.x
  canvas.startY = canvas.y
  if (handPan) canvas.suppressClickUntil = Infinity
  dom.mindmapViewport.classList.add('is-panning')
  updateHandCursor()
  // Capturing a normal root-card click on the viewport would retarget its click away from the card.
  if (handPan) dom.mindmapViewport.setPointerCapture(e.pointerId)
}

function endCanvasPan() {
  if (!canvas.panning) return
  const pointerId = canvas.pointerId
  if (canvas.handPan || canvas.moved) canvas.suppressClickUntil = Date.now() + 260
  canvas.panning = false
  canvas.pointerId = null
  canvas.handPan = false
  canvas.moved = false
  if (dom.mindmapViewport.hasPointerCapture(pointerId)) dom.mindmapViewport.releasePointerCapture(pointerId)
  dom.mindmapViewport.classList.remove('is-panning')
  updateHandCursor()
}

function requestTreeAutoFit() {
  cancelCanvasPanAnimation()
  pendingViewportAdjust = null
  pendingFocusNode = null
  needsAutoFit = true
  viewportInitializedTreeId = null
  userAdjustedViewport = false
}

function prefersReducedMotion() {
  try {
    return Boolean(
      IS_BROWSER &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
  } catch {
    return false
  }
}

function applyCanvasTransform() {
  if (dom.mindmapViewport.scrollLeft !== 0) dom.mindmapViewport.scrollLeft = 0
  if (dom.mindmapViewport.scrollTop !== 0) dom.mindmapViewport.scrollTop = 0
  dom.mindmapStage.style.transform = `translate(${canvas.x}px, ${canvas.y}px) scale(${canvas.scale})`
  dom.zoomLabel.textContent = `${Math.round(canvas.scale * 100)}%`
}

function animateCanvasPanTo(targetX, targetY, durationMs = VIEWPORT_PAN_DURATION_MS) {
  cancelCanvasPanAnimation()
  const startX = canvas.x
  const startY = canvas.y
  const deltaX = targetX - startX
  const deltaY = targetY - startY

  if (
    (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1) ||
    durationMs <= 0 ||
    prefersReducedMotion()
  ) {
    canvas.x = targetX
    canvas.y = targetY
    applyCanvasTransform()
    return
  }

  let startTime = null
  const step = (now) => {
    if (startTime === null) startTime = now
    const elapsed = now - startTime
    const t = Math.min(1, Math.max(0, elapsed / durationMs))
    const eased = 1 - Math.pow(1 - t, 3)
    canvas.x = Math.round(startX + deltaX * eased)
    canvas.y = Math.round(startY + deltaY * eased)
    applyCanvasTransform()
    if (t < 1) {
      canvasPanAnimRaf = window.requestAnimationFrame(step)
    } else {
      canvasPanAnimRaf = null
    }
  }
  canvasPanAnimRaf = window.requestAnimationFrame(step)
}

function animateCanvasTransformTo({
  targetX,
  targetY,
  targetScale,
  anchorX,
  anchorY,
  durationMs = NODE_FOCUS_DURATION_MS,
  delayMs = 0
}) {
  cancelCanvasPanAnimation()

  const runAnimation = () => {
    canvasFocusDelayTimer = null
    const startX = canvas.x
    const startY = canvas.y
    const startScale = canvas.scale
    const scaleDelta = targetScale - startScale
    const deltaX = targetX - startX
    const deltaY = targetY - startY

    if (
      (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1 && Math.abs(scaleDelta) < 0.005) ||
      durationMs <= 0 ||
      prefersReducedMotion()
    ) {
      canvas.x = targetX
      canvas.y = targetY
      canvas.scale = targetScale
      applyCanvasTransform()
      return
    }

    const useAnchorLerp =
      Number.isFinite(anchorX) && Number.isFinite(anchorY) && Math.abs(scaleDelta) >= 0.005
    const startScreenX = useAnchorLerp ? startX + anchorX * startScale : 0
    const startScreenY = useAnchorLerp ? startY + anchorY * startScale : 0
    const endScreenX = useAnchorLerp ? targetX + anchorX * targetScale : 0
    const endScreenY = useAnchorLerp ? targetY + anchorY * targetScale : 0

    let startTime = null
    const step = (now) => {
      if (startTime === null) startTime = now
      const elapsed = now - startTime
      const t = Math.min(1, Math.max(0, elapsed / durationMs))
      // Ease-in-out cubic keeps the opening frames gentle (friendly to double-click) and settles smoothly.
      const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
      if (t >= 1) {
        canvas.scale = targetScale
        canvas.x = targetX
        canvas.y = targetY
        applyCanvasTransform()
        canvasPanAnimRaf = null
        return
      }
      if (useAnchorLerp) {
        const curScale = startScale + scaleDelta * eased
        const curScreenX = startScreenX + (endScreenX - startScreenX) * eased
        const curScreenY = startScreenY + (endScreenY - startScreenY) * eased
        canvas.scale = Number(curScale.toFixed(4))
        canvas.x = Math.round(curScreenX - anchorX * curScale)
        canvas.y = Math.round(curScreenY - anchorY * curScale)
      } else {
        canvas.scale = targetScale
        canvas.x = Math.round(startX + deltaX * eased)
        canvas.y = Math.round(startY + deltaY * eased)
      }
      applyCanvasTransform()
      canvasPanAnimRaf = window.requestAnimationFrame(step)
    }
    canvasPanAnimRaf = window.requestAnimationFrame(step)
  }

  if (delayMs > 0 && durationMs > 0 && !prefersReducedMotion()) {
    canvasFocusDelayTimer = window.setTimeout(runAnimation, delayMs)
  } else {
    runAnimation()
  }
}

function readNodeRect(tree, nodeId, measured = null) {
  if (!tree || !nodeId) return null
  const m = measured?.get(nodeId)
  if (m && m.w > 0 && m.h > 0) {
    return { id: nodeId, x: m.x, y: m.y, w: m.w, h: m.h }
  }
  if (IS_BROWSER && state.prefs.viewMode !== 'outline' && dom.mindmapNodes) {
    const cardEl = dom.mindmapNodes.querySelector(
      `.mv-node-card[data-node-id="${CSS.escape(nodeId)}"]`
    )
    if (cardEl && cardEl.offsetWidth > 0 && cardEl.offsetHeight > 0) {
      return {
        id: nodeId,
        x: cardEl.offsetLeft,
        y: cardEl.offsetTop,
        w: cardEl.offsetWidth,
        h: cardEl.offsetHeight
      }
    }
  }
  const layout = state.layouts[tree.id]
  const ln = layout?.nodes?.find((item) => item.id === nodeId)
  return ln ? { id: nodeId, x: ln.x, y: ln.y, w: ln.width, h: ln.height } : null
}

function measureEffectiveMindMapViewport() {
  if (!IS_BROWSER || !dom.mindmapViewport) {
    return { viewportWidth: 0, viewportHeight: 0, rightOcclusionPx: 0 }
  }
  const vpRect = dom.mindmapViewport.getBoundingClientRect()
  const viewportWidth = dom.mindmapViewport.clientWidth || vpRect.width || 0
  const viewportHeight = dom.mindmapViewport.clientHeight || vpRect.height || 0
  let rightOcclusionPx = 0
  if (dom.inspector && !dom.inspector.hidden) {
    const inspRect = dom.inspector.getBoundingClientRect()
    if (inspRect.width > 0 && inspRect.left < vpRect.right) {
      rightOcclusionPx = Math.max(0, Math.round(vpRect.right - inspRect.left))
    }
  }
  return { viewportWidth, viewportHeight, rightOcclusionPx }
}

function focusMindMapNode(tree, nodeId, opts = {}) {
  if (!IS_BROWSER || !tree || !nodeId || !tree.nodes?.[nodeId]) return false
  if (state.prefs.viewMode === 'outline') return false

  const nodeRect = readNodeRect(tree, nodeId, opts.measured || null)
  if (!nodeRect) return false

  const { viewportWidth, viewportHeight, rightOcclusionPx } = measureEffectiveMindMapViewport()
  if (!(viewportWidth > 0) || !(viewportHeight > 0)) return false

  const node = tree.nodes[nodeId]
  const parentRect = node.parentId ? readNodeRect(tree, node.parentId, opts.measured || null) : null
  const childRects = []
  for (const cid of node.childrenOrder || []) {
    const cr = readNodeRect(tree, cid, opts.measured || null)
    if (cr) childRects.push(cr)
  }

  const focusResult = computeNodeFocusViewport({
    canvasX: canvas.x,
    canvasY: canvas.y,
    scale: canvas.scale,
    viewportWidth,
    viewportHeight,
    rightOcclusionPx,
    nodeRect,
    parentRect,
    childRects
  })

  userAdjustedViewport = true
  viewportInitializedTreeId = tree.id
  needsAutoFit = false

  if (!focusResult.shouldAnimate) {
    cancelCanvasPanAnimation()
    return false
  }

  const delayMs =
    typeof opts.delayMs === 'number' ? opts.delayMs : NODE_FOCUS_DBLCLICK_DELAY_MS
  animateCanvasTransformTo({
    targetX: focusResult.targetX,
    targetY: focusResult.targetY,
    targetScale: focusResult.targetScale,
    anchorX: focusResult.anchorX,
    anchorY: focusResult.anchorY,
    durationMs: typeof opts.durationMs === 'number' ? opts.durationMs : NODE_FOCUS_DURATION_MS,
    delayMs
  })
  return true
}

function readNodeLayoutPos(treeId, nodeId) {
  if (!treeId || !nodeId) return null
  if (IS_BROWSER && state.prefs.viewMode !== 'outline' && dom.mindmapNodes) {
    const cardEl = dom.mindmapNodes.querySelector(
      `.mv-node-card[data-node-id="${CSS.escape(nodeId)}"]`
    )
    if (cardEl && cardEl.offsetWidth > 0) {
      return { x: cardEl.offsetLeft, y: cardEl.offsetTop }
    }
  }
  const layout = state.layouts[treeId]
  const ln = layout?.nodes?.find((item) => item.id === nodeId)
  return ln ? { x: ln.x, y: ln.y } : null
}

function captureViewportAnchor(tree, anchorNodeId, mode = 'add') {
  if (!tree) return null
  // If an earlier mutation on the same anchor hasn't been consumed yet (e.g. while in outline view),
  // keep its pre-mutation anchor coordinates so cumulative layout shifts are compensated accurately.
  const preservePrevPos =
    pendingViewportAdjust &&
    pendingViewportAdjust.treeId === tree.id &&
    pendingViewportAdjust.anchorNodeId === anchorNodeId &&
    pendingViewportAdjust.prevAnchorPos
  const prevAnchorPos = preservePrevPos
    ? pendingViewportAdjust.prevAnchorPos
    : readNodeLayoutPos(tree.id, anchorNodeId)

  return {
    treeId: tree.id,
    anchorNodeId: anchorNodeId || null,
    prevAnchorPos,
    prevNodeIds: new Set(Object.keys(tree.nodes || {})),
    mode
  }
}

function applyViewportAdjustment(adj, tree, layout, measured) {
  if (!adj || !tree || !layout) {
    applyCanvasTransform()
    return
  }
  cancelCanvasPanAnimation()

  const layoutMap = new Map()
  for (const ln of layout.nodes || []) {
    layoutMap.set(ln.id, ln)
  }

  const getNodeRect = (id) => {
    const m = measured?.get(id)
    if (m && m.w > 0 && m.h > 0) {
      return { id, x: m.x, y: m.y, w: m.w, h: m.h }
    }
    const ln = layoutMap.get(id)
    if (ln) {
      return { id, x: ln.x, y: ln.y, w: ln.width, h: ln.height }
    }
    return null
  }

  const nextAnchorRect = adj.anchorNodeId ? getNodeRect(adj.anchorNodeId) : null
  const nextAnchorPos = nextAnchorRect ? { x: nextAnchorRect.x, y: nextAnchorRect.y } : null

  const newNodeRects = []
  if (adj.mode === 'add') {
    const addedIds = resolveAddedNodeIds({
      prevNodeIds: adj.prevNodeIds,
      currentNodeIds: Object.keys(tree.nodes || {}),
      explicitNewNodeIds: adj.explicitNewNodeIds || []
    })
    for (const id of addedIds) {
      const rect = getNodeRect(id)
      if (rect) newNodeRects.push(rect)
    }
  }

  const vw = dom.mindmapViewport.clientWidth || 0
  const vh = dom.mindmapViewport.clientHeight || 0
  const result = computeViewportAdjustment({
    canvasX: canvas.x,
    canvasY: canvas.y,
    scale: canvas.scale,
    viewportWidth: vw,
    viewportHeight: vh,
    prevAnchorPos: adj.prevAnchorPos,
    nextAnchorPos,
    newNodeRects,
    mode: adj.mode
  })

  // Apply parent anti-jump compensation immediately without animation so the anchor card stays steady.
  canvas.x = result.compensatedX
  canvas.y = result.compensatedY
  applyCanvasTransform()

  if (result.shouldAnimate) {
    animateCanvasPanTo(result.targetX, result.targetY)
  }
}

function fitMindMapToViewport(opts = {}) {
  const tree = getActiveTree()
  if (!tree) return false
  const layout = state.layouts[tree.id]
  if (!layout || layout.nodes.length === 0) return false

  const vw = dom.mindmapViewport.clientWidth
  const vh = dom.mindmapViewport.clientHeight
  if (!(vw > 0) || !(vh > 0)) return false

  cancelCanvasPanAnimation()
  pendingFocusNode = null

  const contentW = Math.max(300, layout.bounds.width)
  const contentH = Math.max(200, layout.bounds.height)

  const scaleX = (vw - 56) / contentW
  const scaleY = (vh - 72) / contentH
  const targetScale = Math.max(0.42, Math.min(1.08, Math.min(scaleX, scaleY)))

  canvas.scale = Number(targetScale.toFixed(2))
  canvas.x = Math.round((vw - contentW * canvas.scale) / 2 - layout.bounds.minX * canvas.scale)
  canvas.y = Math.round((vh - contentH * canvas.scale) / 2 - layout.bounds.minY * canvas.scale)
  viewportInitializedTreeId = tree.id
  if (opts.manual) {
    userAdjustedViewport = true
  }
  applyCanvasTransform()
  return true
}

function highlightNewlyCreatedNodes(nodeIds) {
  if (!IS_BROWSER) return
  if (newlyAddedTimer !== null) {
    window.clearTimeout(newlyAddedTimer)
    newlyAddedTimer = null
  }
  newlyAddedNodeIds = new Set((nodeIds || []).filter(Boolean))
  if (newlyAddedNodeIds.size === 0) return

  newlyAddedTimer = window.setTimeout(() => {
    newlyAddedTimer = null
    newlyAddedNodeIds.clear()
    document.querySelectorAll('.is-newly-created').forEach((el) => {
      el.classList.remove('is-newly-created')
    })
  }, 2600)
}

/* ==================== Rendering ==================== */

function renderCanvasNavigation(tree) {
  const { status, nodeIds } = getCruiseTargets(tree)
  dom.btnCruise.hidden = nodeIds.length === 0
  dom.btnCruise.classList.toggle('is-waiting', status === 'waiting')
  dom.btnCruise.textContent = `${status === 'waiting' ? '🟡' : '🔵'} ${nodeIds.length} ${status === 'waiting' ? '等你拍板' : '聊着呢'} ▸`
  dom.btnCruise.title = '循环定位下一个节点'
}

function closeNodeLocator(restoreFocus = true) {
  if (dom.nodeLocatorBackdrop.hidden) return
  dom.nodeLocatorBackdrop.hidden = true
  dom.btnNodeLocator.setAttribute('aria-expanded', 'false')
  dom.nodeLocatorInput.removeAttribute('aria-activedescendant')
  const previous = nodeLocator.restoreFocus
  nodeLocator.restoreFocus = null
  if (restoreFocus) {
    if (previous?.isConnected) previous.focus({ preventScroll: true })
    else dom.mindmapViewport.focus({ preventScroll: true })
  }
}

function renderNodeLocator(resetIndex = false) {
  if (dom.nodeLocatorBackdrop.hidden) return
  const tree = getActiveTree()
  if (!tree || tree.id !== nodeLocator.treeId) {
    closeNodeLocator()
    return
  }
  const selectedId = resetIndex ? null : nodeLocator.results[nodeLocator.index]?.node.id
  nodeLocator.results = searchCurrentTreeNodes(tree, dom.nodeLocatorInput.value)
  nodeLocator.index = Math.max(0, nodeLocator.results.findIndex(({ node }) => node.id === selectedId))
  dom.nodeLocatorCount.textContent = `${nodeLocator.results.length} 个节点 · 仅当前脉络`
  dom.nodeLocatorList.innerHTML = ''
  nodeLocator.results.forEach(({ node, path, snippet }, index) => {
    const item = document.createElement('div')
    item.id = `node-locator-option-${index}`
    item.className = `mv-locator-item${index === nodeLocator.index ? ' is-active' : ''}`
    item.setAttribute('role', 'option')
    item.setAttribute('aria-selected', String(index === nodeLocator.index))
    const status = STATUS_META[node.status] || STATUS_META.todo
    item.innerHTML = `<div class="mv-locator-title"><span title="${status.label}">${status.dot}</span><strong>${escapeHtml(node.title || '未命名节点')}</strong><span class="mv-locator-status">${status.label}</span></div><div class="mv-locator-path">${escapeHtml(path)}</div>${snippet ? `<div class="mv-locator-snippet">${escapeHtml(snippet)}</div>` : ''}`
    item.addEventListener('pointerdown', (e) => e.preventDefault())
    item.addEventListener('click', () => chooseLocatedNode(node.id))
    dom.nodeLocatorList.appendChild(item)
  })
  if (!nodeLocator.results.length) {
    const empty = document.createElement('div')
    empty.className = 'mv-locator-empty'
    empty.textContent = '没有匹配节点，试试标题、定论或最新回复中的词。'
    dom.nodeLocatorList.appendChild(empty)
  }
  updateNodeLocatorHighlight(false)
}

function updateNodeLocatorHighlight(scroll = true) {
  const items = dom.nodeLocatorList.querySelectorAll('[role="option"]')
  items.forEach((item, index) => {
    item.classList.toggle('is-active', index === nodeLocator.index)
    item.setAttribute('aria-selected', String(index === nodeLocator.index))
  })
  const active = items[nodeLocator.index]
  if (active) {
    dom.nodeLocatorInput.setAttribute('aria-activedescendant', active.id)
    if (scroll) active.scrollIntoView({ block: 'nearest' })
  } else dom.nodeLocatorInput.removeAttribute('aria-activedescendant')
}

function openNodeLocator() {
  const tree = getActiveTree()
  if (!tree || !dom.modalBackdrop.hidden || dragReparent.phase !== 'idle' || canvas.panning) return
  if (!dom.nodeLocatorBackdrop.hidden) {
    dom.nodeLocatorInput.focus()
    return
  }
  spaceHeld = false
  updateHandCursor()
  closeNodeContextMenu()
  closeDecisionMenu()
  state.popoverOpen = false
  renderTreePopover()
  nodeLocator.restoreFocus = document.activeElement
  nodeLocator.treeId = tree.id
  dom.nodeLocatorInput.value = ''
  dom.nodeLocatorList.scrollTop = 0
  dom.nodeLocatorBackdrop.hidden = false
  dom.btnNodeLocator.setAttribute('aria-expanded', 'true')
  renderNodeLocator(true)
  dom.nodeLocatorInput.focus()
}

function chooseLocatedNode(nodeId) {
  const tree = getActiveTree()
  if (!tree || tree.id !== nodeLocator.treeId || !tree.nodes[nodeId]) return
  closeNodeLocator(false)
  if (state.prefs.viewMode === 'outline') dom.btnViewMindmap.click()
  dom.mindmapViewport.focus({ preventScroll: true })
  selectNodeInPlace(tree, nodeId, { focusCanvas: true, delayMs: 0 })
}

function renderToolbar(tree) {
  if (!tree) {
    dom.activeTreeTitle.textContent = '脉络 · MindTree'
    dom.activeTreeProgress.textContent = '未建树'
    dom.activeTreeProgress.className = 'mv-pill mv-pill-muted'
  } else {
    const progress = getTreeProgress(tree)
    dom.activeTreeTitle.textContent = tree.title
    dom.activeTreeProgress.textContent = `${progress.decided}/${progress.total} 已定案`
    dom.activeTreeProgress.className =
      progress.total > 0 && progress.decided === progress.total
        ? 'mv-pill mv-pill-decided'
        : 'mv-pill mv-pill-muted'
  }

  const isMap = state.prefs.viewMode !== 'outline'
  dom.btnViewMindmap.classList.toggle('is-active', isMap)
  dom.btnViewMindmap.setAttribute('aria-selected', String(isMap))
  dom.btnViewOutline.classList.toggle('is-active', !isMap)
  dom.btnViewOutline.setAttribute('aria-selected', String(!isMap))
  dom.btnToggleDrawer.classList.toggle('is-active', state.drawerOpen)
}

function renderTreePopover() {
  dom.btnPopoverClear.hidden = state.searchQuery.length === 0
  dom.treePopover.hidden = !state.popoverOpen
  if (!state.popoverOpen) return

  const matches = searchTreesLocal(state.trees, state.searchQuery)
  dom.popoverSubtitle.textContent = state.searchQuery.trim()
    ? `找到 ${matches.length} 棵匹配脉络 · 按最近更新倒序`
    : `全部历史脉络（${matches.length} 棵）· 按最近更新倒序`

  dom.popoverList.innerHTML = ''
  if (matches.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'mv-muted'
    empty.style.padding = '18px 10px'
    empty.style.textAlign = 'center'
    empty.textContent = state.searchQuery.trim()
      ? '没有匹配的历史脉络或定论。'
      : '还没有历史脉络，点击「＋ 新建脉络」开始。'
    dom.popoverList.appendChild(empty)
    return
  }

  for (const { tree, progress, matchedSnippets } of matches) {
    const item = document.createElement('div')
    item.className = `mv-pop-item${tree.id === state.activeTreeId ? ' is-active' : ''}`

    const top = document.createElement('div')
    top.className = 'mv-pop-item-top'

    const title = document.createElement('span')
    title.className = 'mv-pop-item-title'
    title.textContent = tree.title

    const actions = document.createElement('div')
    actions.className = 'mv-pop-item-actions'

    const btnRename = document.createElement('button')
    btnRename.type = 'button'
    btnRename.className = 'mv-icon-xs'
    btnRename.title = '重命名'
    btnRename.textContent = '✎'
    btnRename.addEventListener('click', (e) => {
      e.stopPropagation()
      state.popoverOpen = false
      renderTreePopover()
      openRenameTreeModal(tree)
    })

    const btnDel = document.createElement('button')
    btnDel.type = 'button'
    btnDel.className = 'mv-icon-xs'
    btnDel.title = '删除'
    btnDel.style.color = 'var(--mv-danger)'
    btnDel.textContent = '✕'
    btnDel.addEventListener('click', (e) => {
      e.stopPropagation()
      state.popoverOpen = false
      renderTreePopover()
      openConfirmDeleteTreeModal(tree)
    })

    actions.append(btnRename, btnDel)
    top.append(title, actions)
    item.appendChild(top)

    const meta = document.createElement('div')
    meta.className = 'mv-pop-item-meta'
    meta.innerHTML =
      `<span class="mv-pill ${progress.total > 0 && progress.decided === progress.total ? 'mv-pill-decided' : 'mv-pill-muted'}">${progress.decided}/${progress.total} 已定案</span>` +
      `<span>🤖 ${escapeHtml(tree.rootBotName || '未选 Bot')}</span>` +
      `<span>· ${escapeHtml(formatRelativeTime(tree.updatedAt))}</span>`
    item.appendChild(meta)

    for (const snip of matchedSnippets) {
      const s = document.createElement('div')
      s.className = 'mv-pop-snippet'
      s.textContent = snip
      item.appendChild(s)
    }

    item.addEventListener('click', async () => {
      state.popoverOpen = false
      const switched = state.activeTreeId !== tree.id
      state.activeTreeId = tree.id
      state.selectedNodeId = tree.rootId
      syncUrlActiveTree(tree.id)
      if (switched) {
        requestTreeAutoFit()
      }
      render()
      ensurePollingState()
      void triggerOpportunisticRefresh()
      try {
        await apiRequest('/api/prefs', { body: { activeTreeId: tree.id } })
      } catch {
        // non-fatal
      }
    })

    dom.popoverList.appendChild(item)
  }
}

function renderMindMap(tree) {
  const layout = state.layouts[tree.id]
  if (!layout) return

  const svgW = Math.max(layout.bounds.maxX + 80, 900)
  const svgH = Math.max(layout.bounds.maxY + 80, 560)
  dom.mindmapSvg.setAttribute('width', String(svgW))
  dom.mindmapSvg.setAttribute('height', String(svgH))
  dom.mindmapSvg.setAttribute('viewBox', `0 0 ${svgW} ${svgH}`)

  dom.mindmapSvg.innerHTML = layout.edges
    .map((e) => `<path class="mv-edge mv-edge-${e.childStatus}" d="${e.path}" />`)
    .join('')

  if (tree.merges.length > 0) {
    const latest = tree.merges[tree.merges.length - 1]
    dom.mergeRibbon.textContent = `📦 已合回主线 ${tree.merges.length} 次 · 最近 ${formatRelativeTime(latest.mergedAt)}`
    dom.mergeRibbon.hidden = false
  } else {
    dom.mergeRibbon.hidden = true
  }

  dom.mindmapNodes.innerHTML = ''
  const selectedId = getSelectedNode(tree)?.id ?? tree.rootId

  for (const ln of layout.nodes) {
    const node = tree.nodes[ln.id] || ln.node
    const isRootNode = node.id === tree.rootId || node.role === 'root'
    const canonicalRole = normalizeRole(node.role, isRootNode)
    const card = document.createElement('div')
    card.className = `mv-node-card status-${node.status} role-${canonicalRole}${isRootNode ? ' is-root' : ''}${node.id === selectedId ? ' is-selected' : ''}${newlyAddedNodeIds.has(node.id) ? ' is-newly-created' : ''}`
    card.style.left = `${ln.x}px`
    card.style.top = `${ln.y}px`
    card.style.width = `${ln.width}px`
    card.style.minHeight = `${ln.height}px`
    card.dataset.nodeId = node.id

    const roleMeta = ROLE_META[canonicalRole]
    const statusMeta = STATUS_META[node.status] || STATUS_META.todo
    const progress = isRootNode ? getTreeProgress(tree) : null
    const statusClass =
      isRootNode && progress && progress.total > 0 && progress.decided === progress.total
        ? 'decided'
        : node.status
    const statusInner =
      isRootNode && progress
        ? `${progress.decided}/${progress.total} 已定案`
        : node.status === 'chatting'
          ? `<span class="mv-pulse"></span>${statusMeta.label}`
          : `${statusMeta.dot} ${statusMeta.label}`

    const queueBanner = !isRootNode ? buildQueueBannerInfo(node) : null
    const queueHtml = queueBanner
      ? `<div class="mv-node-queue${queueBanner.kind === 'timeout' ? ' is-timeout' : ''}">` +
        `<span class="mv-node-queue-head">${escapeHtml(queueBanner.headline)}</span>` +
        (queueBanner.reason && queueBanner.kind === 'queued'
          ? `<span class="mv-node-queue-reason">${escapeHtml(queueBanner.reason)}</span>`
          : '') +
        `</div>`
      : ''

    let noteHtml = ''
    if (node.conclusion && node.conclusion.trim()) {
      const cleanNote = node.conclusion.trim()
      const lineCount = countConclusionLines(cleanNote)
      const displayNote =
        cleanNote.includes('\n') || cleanNote.startsWith('- ') ? cleanNote : `✓ ${cleanNote}`
      const hasMore = lineCount > 3
      const moreHtml = hasMore
        ? `<span class="mv-node-note-more">共 ${lineCount} 条 · 点开右侧查看全部</span>`
        : ''
      noteHtml = `<div class="mv-node-note${node.status === 'decided' ? ' is-decided' : ''}"><span class="mv-node-note-text${hasMore ? ' has-more' : ''}">${escapeHtml(displayNote)}</span>${moreHtml}</div>`
    } else if (node.distillMeta?.status === 'distilling') {
      noteHtml = `<div class="mv-node-note"><span class="mv-node-note-text">✨ 自动提炼核心记录中…</span></div>`
    } else if (node.status === 'rejected' && node.rejectReason && node.rejectReason.trim()) {
      noteHtml = `<div class="mv-node-note"><span class="mv-node-note-text">✕ ${escapeHtml(node.rejectReason.trim())}</span></div>`
    } else if (node.status === 'waiting' && node.lastSaid && node.lastSaid.trim()) {
      const replyCardHtml = renderReplyPreviewHtml(node.lastSaid, { variant: 'card', maxLines: 3 })
      if (replyCardHtml) {
        noteHtml = `<div class="mv-node-note mv-node-note-reply">${replyCardHtml}</div>`
      }
    }

    const botLabel = node.botName ? `🤖 ${escapeHtml(node.botName)}` : ''
    const jumpHtml =
      node.chatId && node.botName
        ? `<button class="mv-jump-mini" type="button" data-jump-node="${escapeHtml(node.id)}" title="跳回原聊窗">↗ 原聊窗</button>`
        : ''
    const dragHandleHtml =
      node.role !== 'root' ? `<span class="mv-drag-handle" aria-hidden="true">⋮⋮</span>` : ''
    if (!isRootNode) {
      card.title =
        node.chatId && node.botName
          ? '双击进入原聊窗 · 拖动到其他节点上可更换所属父节点'
          : '拖动此节点到其他节点上可更换所属父节点'
    }

    card.innerHTML =
      `<div class="mv-node-top">` +
      `<span class="mv-node-role">${dragHandleHtml}<span class="mv-role-pill ${roleMeta.badgeClass}">${roleMeta.icon} ${roleMeta.shortLabel}</span></span>` +
      `<span class="mv-status-dot mv-status-${statusClass}">${statusInner}</span>` +
      `</div>` +
      `<div class="mv-node-title">${escapeHtml(node.title)}</div>` +
      queueHtml +
      noteHtml +
      (botLabel || jumpHtml
        ? `<div class="mv-node-foot"><span class="mv-bot-tag">${botLabel}</span>${jumpHtml}</div>`
        : '') +
      `<button class="mv-node-quick-add" type="button" data-add-child="${escapeHtml(node.id)}" title="在此节点下新增分叉">＋</button>`

    card.addEventListener('click', (e) => {
      if (canvas.moved || Date.now() < dragReparent.suppressClickUntil) return
      const target = e.target
      const jumpId = target.closest('[data-jump-node]')?.dataset.jumpNode
      if (jumpId) {
        e.stopPropagation()
        void handleOpenNodeChat(tree, jumpId)
        return
      }
      const addId = target.closest('[data-add-child]')?.dataset.addChild
      if (addId) {
        e.stopPropagation()
        openAddChildModal(tree, addId)
        return
      }
      if (target.closest('button, a, input, select, textarea, label')) return
      selectNodeInPlace(tree, node.id, { focusCanvas: e.detail < 2 })
    })

    if (node.id !== tree.rootId && node.role !== 'root') {
      card.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        openNodeContextMenu(tree, node, e.clientX, e.clientY)
      })
    }

    dom.mindmapNodes.appendChild(card)
  }

  // Re-anchor Bezier edges to exact rendered DOM card midpoints for crisp alignment
  if (mindmapRafId !== null) {
    window.cancelAnimationFrame(mindmapRafId)
  }
  mindmapRafId = window.requestAnimationFrame(() => {
    mindmapRafId = null
    const measured = new Map()
    dom.mindmapNodes.querySelectorAll('.mv-node-card').forEach((el) => {
      const id = el.dataset.nodeId
      if (!id) return
      measured.set(id, {
        x: el.offsetLeft,
        y: el.offsetTop,
        w: el.offsetWidth,
        h: el.offsetHeight
      })
    })
    if (measured.size > 0) {
      const refined = []
      for (const edge of layout.edges) {
        const p = measured.get(edge.fromId)
        const c = measured.get(edge.toId)
        if (!p || !c) {
          refined.push(`<path class="mv-edge mv-edge-${edge.childStatus}" d="${edge.path}" />`)
          continue
        }
        const x1 = p.x + p.w
        const y1 = Math.round(p.y + p.h / 2)
        const x2 = c.x
        const y2 = Math.round(c.y + c.h / 2)
        const dx = Math.max(30, Math.round((x2 - x1) * 0.5))
        refined.push(
          `<path class="mv-edge mv-edge-${edge.childStatus}" d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" />`
        )
      }
      dom.mindmapSvg.innerHTML = refined.join('')
    }

    if (pendingViewportAdjust && pendingViewportAdjust.treeId === tree.id && !needsAutoFit) {
      const adj = pendingViewportAdjust
      pendingViewportAdjust = null
      pendingFocusNode = null
      applyViewportAdjustment(adj, tree, layout, measured)
    } else if (pendingFocusNode && pendingFocusNode.treeId === tree.id) {
      const focusReq = pendingFocusNode
      pendingFocusNode = null
      if (needsAutoFit) {
        if (fitMindMapToViewport()) {
          needsAutoFit = false
          pendingViewportAdjust = null
        }
      }
      if (!focusMindMapNode(tree, focusReq.nodeId, { delayMs: 0, measured })) {
        applyCanvasTransform()
      }
    } else if (needsAutoFit) {
      if (fitMindMapToViewport()) {
        needsAutoFit = false
        pendingViewportAdjust = null
      }
    } else {
      applyCanvasTransform()
    }
  })
}

function renderOutline(tree) {
  dom.outlineList.innerHTML = ''
  const selectedId = getSelectedNode(tree)?.id ?? tree.rootId
  const ordered = getDepthFirstNodes(tree)

  for (const { node, depth } of ordered) {
    const row = document.createElement('div')
    const isRootRow = node.id === tree.rootId || node.role === 'root'
    row.className = `mv-outline-row status-${node.status}${isRootRow ? ' is-root' : ''}${node.id === selectedId ? ' is-selected' : ''}${newlyAddedNodeIds.has(node.id) ? ' is-newly-created' : ''}`
    row.style.marginLeft = `${Math.min(depth, 5) * 24}px`
    row.dataset.nodeId = node.id
    if (!isRootRow) {
      row.title =
        node.chatId && node.botName
          ? '双击进入原聊窗 · 拖动到其他节点上可更换所属父节点'
          : '拖动此节点到其他节点上可更换所属父节点'
    }

    const canonicalRole = normalizeRole(node.role, isRootRow)
    const roleMeta = ROLE_META[canonicalRole]
    const statusMeta = STATUS_META[node.status] || STATUS_META.todo
    const progress = isRootRow ? getTreeProgress(tree) : null
    const statusClass =
      isRootRow && progress && progress.total > 0 && progress.decided === progress.total
        ? 'decided'
        : node.status
    const statusInner =
      isRootRow && progress
        ? `${progress.decided}/${progress.total} 已定案`
        : node.status === 'chatting'
          ? `<span class="mv-pulse"></span>${statusMeta.label}`
          : `${statusMeta.dot} ${statusMeta.label}`

    const queueBanner = !isRootRow ? buildQueueBannerInfo(node) : null
    const queueOutlineHtml = queueBanner
      ? `<div class="mv-outline-queue${queueBanner.kind === 'timeout' ? ' is-timeout' : ''}">` +
        `<span class="mv-outline-queue-head">${escapeHtml(queueBanner.headline)}</span>` +
        (queueBanner.reason
          ? `<span class="mv-outline-queue-reason">${escapeHtml(queueBanner.reason)}</span>`
          : '') +
        `</div>`
      : ''

    let detailHtml = ''
    if (node.conclusion && node.conclusion.trim()) {
      const cleanConclusion = node.conclusion.trim()
      const lineCount = countConclusionLines(cleanConclusion)
      const isBulletBlock = cleanConclusion.includes('\n') || cleanConclusion.startsWith('- ')
      const blockLabel =
        lineCount >= 4 ? `定论 / 核心记录（共 ${lineCount} 条）` : '定论 / 核心记录'
      detailHtml = isBulletBlock
        ? `<div class="mv-outline-conclusion${node.status === 'decided' ? ' is-decided' : ''}"><span class="mv-outline-conclusion-label">${blockLabel}</span>${escapeHtml(cleanConclusion)}</div>`
        : `<div class="mv-outline-conclusion${node.status === 'decided' ? ' is-decided' : ''}"><strong>定论：</strong>${escapeHtml(cleanConclusion)}</div>`
    } else if (node.distillMeta?.status === 'distilling') {
      detailHtml = `<div class="mv-outline-conclusion">✨ 自动提炼核心记录中…</div>`
    } else if (node.status === 'rejected' && node.rejectReason && node.rejectReason.trim()) {
      detailHtml = `<div class="mv-outline-conclusion"><strong>否决原因：</strong>${escapeHtml(node.rejectReason.trim())}</div>`
    } else if (node.status !== 'queued' && node.lastSaid && node.lastSaid.trim()) {
      const replyOutlineHtml = renderReplyPreviewHtml(node.lastSaid, {
        variant: 'outline',
        maxBlocks: 4,
        maxListItems: 3
      })
      if (replyOutlineHtml) {
        detailHtml = `<div class="mv-outline-conclusion mv-outline-reply"><span class="mv-outline-conclusion-label">💬 最新回复预览</span>${replyOutlineHtml}</div>`
      }
    }

    const actionsHtml =
      `<div style="display:flex;align-items:center;gap:6px;">` +
      (node.chatId && node.botName
        ? `<button class="mv-jump-mini" type="button" data-jump-node="${escapeHtml(node.id)}">↗ 进入原聊窗</button>`
        : '') +
      `<button class="mv-btn mv-btn-subtle mv-btn-sm" type="button" data-add-child="${escapeHtml(node.id)}">＋ 子分叉</button>` +
      `</div>`

    const dragHandleHtml = !isRootRow
      ? `<span class="mv-drag-handle" aria-hidden="true">⋮⋮</span>`
      : ''

    row.innerHTML =
      `<div class="mv-outline-top">` +
      `<div class="mv-outline-title-wrap">` +
      `${dragHandleHtml}` +
      `<span class="mv-role-pill ${roleMeta.badgeClass}">${roleMeta.icon} ${roleMeta.shortLabel}</span>` +
      `<span class="mv-outline-title">${escapeHtml(node.title)}</span>` +
      `</div>` +
      `<span class="mv-status-dot mv-status-${statusClass}">${statusInner}</span>` +
      `</div>` +
      queueOutlineHtml +
      detailHtml +
      `<div class="mv-outline-meta">` +
      `<span>🤖 ${escapeHtml(node.botName || tree.rootBotName || '未指定')}</span>` +
      actionsHtml +
      `</div>`

    row.addEventListener('click', (e) => {
      if (Date.now() < dragReparent.suppressClickUntil) return
      const target = e.target
      const jumpId = target.closest('[data-jump-node]')?.dataset.jumpNode
      if (jumpId) {
        e.stopPropagation()
        void handleOpenNodeChat(tree, jumpId)
        return
      }
      const addId = target.closest('[data-add-child]')?.dataset.addChild
      if (addId) {
        e.stopPropagation()
        openAddChildModal(tree, addId)
        return
      }
      if (target.closest('button, a, input, select, textarea, label')) return
      selectNodeInPlace(tree, node.id, { focusCanvas: e.detail < 2 })
    })

    if (node.id !== tree.rootId && node.role !== 'root') {
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        openNodeContextMenu(tree, node, e.clientX, e.clientY)
      })
    }

    dom.outlineList.appendChild(row)
  }
}

function closeDecisionMenu() {
  if (!state.decisionMenuOpen) return
  state.decisionMenuOpen = false
  dom.inspDecisionMenu.hidden = true
  dom.btnInspDecisionMore.classList.remove('is-active')
  dom.btnInspDecisionMore.setAttribute('aria-expanded', 'false')
}

function renderDecisionMenu(tree, node) {
  const isRoot = !tree || !node || node.id === tree.rootId || node.role === 'root'
  if (isRoot || !state.drawerOpen) {
    closeDecisionMenu()
    return
  }

  const isTerminal = node.status === 'decided' || node.status === 'rejected'
  const canReset = isTerminal || node.status === 'queued'
  const targetLabel = node.chatId && node.chatId.trim() ? '等你拍板' : '待聊'
  dom.btnInspResetStatus.disabled = !canReset || state.decisionActionBusy
  if (isTerminal) {
    dom.inspResetStatusHint.textContent = `撤回为「${targetLabel}」，保留已有草稿`
    dom.btnInspResetStatus.title = `撤回当前${node.status === 'decided' ? '定案' : '否决'}，恢复为「${targetLabel}」`
  } else if (node.status === 'queued') {
    dom.inspResetStatusHint.textContent = `退出等待执行，恢复为「${targetLabel}」`
    dom.btnInspResetStatus.title = `退出等待执行状态，恢复为「${targetLabel}」（不取消后台定时）`
  } else {
    dom.inspResetStatusHint.textContent = '当前已是默认状态'
    dom.btnInspResetStatus.title = '当前已是默认状态'
  }

  dom.inspDecisionMenu.hidden = !state.decisionMenuOpen
  dom.btnInspDecisionMore.classList.toggle('is-active', state.decisionMenuOpen)
  dom.btnInspDecisionMore.setAttribute('aria-expanded', String(state.decisionMenuOpen))
}

function closeNodeContextMenu() {
  if (!state.contextMenuOpen && dom.nodeContextMenu.hidden) return
  state.contextMenuOpen = false
  state.contextMenuNodeId = null
  dom.nodeContextMenu.hidden = true
  dom.nodeContextMenu.innerHTML = ''
}

function openNodeContextMenu(tree, node, clientX, clientY) {
  if (!tree || !node || node.id === tree.rootId || node.role === 'root') return
  closeDecisionMenu()
  if (state.popoverOpen) {
    state.popoverOpen = false
    renderTreePopover()
  }

  const latestTree = getActiveTree() || tree
  const latestNode = latestTree.nodes[node.id] || node
  const currentRole = normalizeRole(latestNode.role, false)
  const roleMeta = ROLE_META[currentRole]
  const isTerminal = latestNode.status === 'decided' || latestNode.status === 'rejected'
  const canReset = isTerminal || latestNode.status === 'queued'
  const targetLabel = latestNode.chatId && latestNode.chatId.trim() ? '等你拍板' : '待聊'

  dom.nodeContextMenu.innerHTML = ''

  const head = document.createElement('div')
  head.className = 'mv-menu-head'
  head.textContent = `${roleMeta.icon} ${latestNode.title}`
  dom.nodeContextMenu.appendChild(head)

  const roleSectionLabel = document.createElement('div')
  roleSectionLabel.className = 'mv-menu-section-label'
  roleSectionLabel.textContent = '切换节点类型'
  dom.nodeContextMenu.appendChild(roleSectionLabel)

  const roleGroup = document.createElement('div')
  roleGroup.className = 'mv-menu-role-group'
  for (const roleKey of BRANCH_ROLE_ORDER) {
    const meta = ROLE_META[roleKey]
    const btn = document.createElement('button')
    btn.type = 'button'
    const isCurrent = currentRole === roleKey
    btn.className = `mv-menu-role-btn ${meta.badgeClass}${isCurrent ? ' is-current' : ''}`
    btn.setAttribute('role', 'menuitemradio')
    btn.setAttribute('aria-checked', String(isCurrent))
    btn.disabled = isCurrent
    btn.title = meta.description
    btn.textContent = `${meta.icon} ${meta.shortLabel}`
    btn.addEventListener('click', async (e) => {
      e.stopPropagation()
      closeNodeContextMenu()
      try {
        await flushPendingNodePatch()
        const res = await apiRequest('/api/nodes/update', {
          body: { treeId: latestTree.id, nodeId: latestNode.id, patch: { role: roleKey } }
        })
        applyServerState(res.state)
        showToast(`已切换「${latestNode.title}」为 ${meta.icon} ${meta.label}`)
      } catch (err) {
        showToast(`切换类型失败：${err.message}`, true)
      }
    })
    roleGroup.appendChild(btn)
  }
  dom.nodeContextMenu.appendChild(roleGroup)

  const sepRole = document.createElement('div')
  sepRole.className = 'mv-menu-sep'
  dom.nodeContextMenu.appendChild(sepRole)

  const addChildBtn = document.createElement('button')
  addChildBtn.type = 'button'
  addChildBtn.className = 'mv-menu-item'
  addChildBtn.setAttribute('role', 'menuitem')
  addChildBtn.innerHTML = `<span class="mv-menu-item-label">＋ 新增子分叉</span>`
  addChildBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    closeNodeContextMenu()
    openAddChildModal(latestTree, latestNode.id)
  })
  dom.nodeContextMenu.appendChild(addChildBtn)

  const hasBoundChat = Boolean(latestNode.chatId && String(latestNode.chatId).trim() && latestNode.botName)
  if (hasBoundChat) {
    const followUpSub = isTerminal
      ? '自动解锁并继续在原聊窗执行'
      : latestNode.status === 'chatting' || latestNode.status === 'queued'
        ? '排队追加到原聊窗'
        : latestNode.chatClosed
          ? '自动恢复原聊窗并续发'
          : '在原会话追加上下文与要求'
    const followUpBtn = document.createElement('button')
    followUpBtn.type = 'button'
    followUpBtn.className = 'mv-menu-item'
    followUpBtn.setAttribute('role', 'menuitem')
    followUpBtn.innerHTML =
      `<span class="mv-menu-item-label">🔁 继续派发（原会话）</span>` +
      `<span class="mv-menu-item-sub">${followUpSub}</span>`
    followUpBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      closeNodeContextMenu()
      void openDispatchModal(latestTree, latestNode.id)
    })
    dom.nodeContextMenu.appendChild(followUpBtn)

    const jumpChatBtn = document.createElement('button')
    jumpChatBtn.type = 'button'
    jumpChatBtn.className = 'mv-menu-item'
    jumpChatBtn.setAttribute('role', 'menuitem')
    jumpChatBtn.innerHTML = `<span class="mv-menu-item-label">↗ 进入原聊窗</span>`
    jumpChatBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      closeNodeContextMenu()
      void handleOpenNodeChat(latestTree, latestNode.id)
    })
    dom.nodeContextMenu.appendChild(jumpChatBtn)
  } else if (!isTerminal) {
    const dispatchBtn = document.createElement('button')
    dispatchBtn.type = 'button'
    dispatchBtn.className = 'mv-menu-item'
    dispatchBtn.setAttribute('role', 'menuitem')
    dispatchBtn.innerHTML = `<span class="mv-menu-item-label">🚀 派给 Bot</span>`
    dispatchBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      closeNodeContextMenu()
      void openDispatchModal(latestTree, latestNode.id)
    })
    dom.nodeContextMenu.appendChild(dispatchBtn)
  }

  const resetBtn = document.createElement('button')
  resetBtn.type = 'button'
  resetBtn.className = 'mv-menu-item'
  resetBtn.setAttribute('role', 'menuitem')
  resetBtn.disabled = !canReset || state.decisionActionBusy
  resetBtn.title = isTerminal
    ? `撤回当前${latestNode.status === 'decided' ? '定案' : '否决'}，恢复为「${targetLabel}」`
    : latestNode.status === 'queued'
      ? `退出等待执行状态，恢复为「${targetLabel}」（不取消后台定时）`
      : '当前已是默认状态'
  resetBtn.innerHTML =
    `<span class="mv-menu-item-label">↺ 恢复默认状态</span>` +
    `<span class="mv-menu-item-sub">${isTerminal ? `撤回为「${targetLabel}」，保留草稿` : latestNode.status === 'queued' ? `退出等待执行，恢复为「${targetLabel}」` : '当前已是默认状态'}</span>`
  resetBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    closeNodeContextMenu()
    void handleResetNodeStatus(latestTree, latestNode.id)
  })
  dom.nodeContextMenu.appendChild(resetBtn)

  const sep = document.createElement('div')
  sep.className = 'mv-menu-sep'
  dom.nodeContextMenu.appendChild(sep)

  const inspectBtn = document.createElement('button')
  inspectBtn.type = 'button'
  inspectBtn.className = 'mv-menu-item'
  inspectBtn.setAttribute('role', 'menuitem')
  inspectBtn.innerHTML = `<span class="mv-menu-item-label">↗ 查看 / 编辑详情</span>`
  inspectBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    closeNodeContextMenu()
    selectNodeInPlace(latestTree, latestNode.id, { focusCanvas: true, delayMs: 0 })
  })
  dom.nodeContextMenu.appendChild(inspectBtn)

  state.contextMenuOpen = true
  state.contextMenuNodeId = latestNode.id
  dom.nodeContextMenu.hidden = false
  dom.nodeContextMenu.style.left = `${clientX}px`
  dom.nodeContextMenu.style.top = `${clientY}px`

  const rect = dom.nodeContextMenu.getBoundingClientRect()
  const margin = 10
  const clampedX = Math.max(margin, Math.min(clientX, window.innerWidth - rect.width - margin))
  const clampedY = Math.max(margin, Math.min(clientY, window.innerHeight - rect.height - margin))
  dom.nodeContextMenu.style.left = `${Math.round(clampedX)}px`
  dom.nodeContextMenu.style.top = `${Math.round(clampedY)}px`
}

async function handleResetNodeStatus(tree, nodeId) {
  if (!tree || !nodeId || nodeId === tree.rootId || state.decisionActionBusy) return
  const node = tree.nodes[nodeId]
  if (!node || node.role === 'root') return
  state.decisionActionBusy = true
  closeDecisionMenu()
  closeNodeContextMenu()
  try {
    await flushPendingNodePatch()
    const res = await apiRequest('/api/nodes/reset-status', {
      body: { treeId: tree.id, nodeId: node.id }
    })
    applyServerState(res.state)
    const nextStatus = res.node?.status || (node.chatId && node.chatId.trim() ? 'waiting' : 'todo')
    const meta = STATUS_META[nextStatus] || STATUS_META.todo
    showToast(`↺ 已恢复「${node.title}」为默认状态（${meta.dot} ${meta.label}）`)
  } catch (err) {
    showToast(`恢复默认状态失败：${err.message}`, true)
  } finally {
    state.decisionActionBusy = false
    const latestTree = getActiveTree()
    if (latestTree) renderInspector(latestTree)
  }
}

function renderInspector(tree) {
  const node = getSelectedNode(tree)
  if (!tree || !node || !state.drawerOpen) {
    closeDecisionMenu()
    dom.inspector.hidden = true
    return
  }

  dom.inspector.hidden = false
  const isRoot = node.id === tree.rootId || node.role === 'root'
  const canonicalRole = normalizeRole(node.role, isRoot)
  const roleMeta = ROLE_META[canonicalRole]
  const statusMeta = STATUS_META[node.status] || STATUS_META.todo

  dom.inspRoleBadge.textContent = `${roleMeta.icon} ${roleMeta.label}`
  dom.inspRoleBadge.className = `mv-role-pill ${roleMeta.badgeClass}`
  if (isRoot) {
    const prog = getTreeProgress(tree)
    dom.inspStatusPill.textContent = `🌿 ${prog.decided}/${prog.total} 已定案`
    dom.inspStatusPill.className = `mv-status-pill ${prog.total > 0 && prog.decided === prog.total ? 'mv-status-decided' : 'mv-status-todo'}`
  } else {
    dom.inspStatusPill.textContent = `${statusMeta.dot} ${statusMeta.label}`
    dom.inspStatusPill.className = `mv-status-pill mv-status-${node.status}`
  }

  const hasBoundChat = Boolean(node.chatId && node.botName)
  const dispatchCount =
    typeof node.dispatchCount === 'number' && node.dispatchCount > 0
      ? node.dispatchCount
      : hasBoundChat
        ? 1
        : 0
  if (node.botName) {
    const roundSuffix = hasBoundChat && dispatchCount > 1 ? ` · 第 ${dispatchCount} 轮` : ''
    const stateSuffix = hasBoundChat
      ? node.chatClosed
        ? ' · 已关闭'
        : dispatchCount > 1
          ? ''
          : ' · 已绑定聊窗'
      : ' · 未派发'
    const fullChip = `🤖 ${node.botName}${roundSuffix}${stateSuffix}`
    dom.inspChatChip.textContent = fullChip
    dom.inspChatChip.title = hasBoundChat
      ? `${node.botName} · 已派发 ${dispatchCount} 次 · ${node.chatClosed ? '原聊窗已关闭（进入或继续派发时自动恢复）' : '原聊窗打开中'}`
      : fullChip
  } else {
    dom.inspChatChip.textContent = '🤖 未指定 Bot'
    dom.inspChatChip.title = ''
  }

  const isTerminal = isTerminalNodeStatus(node.status)
  dom.btnInspJump.hidden = !hasBoundChat
  dom.btnInspJump.textContent = !isRoot && hasBoundChat ? '↗ 原聊窗' : '↗ 进入原聊窗'
  dom.btnInspJump.title = '打开并切回该节点绑定的原聊窗'

  const canFollowUp = !isRoot && hasBoundChat
  const canInitialDispatch = !isRoot && !hasBoundChat && !isTerminal
  dom.btnInspDispatch.hidden = !(canFollowUp || canInitialDispatch)
  if (canFollowUp) {
    dom.btnInspDispatch.textContent = '🔁 继续派发'
    dom.btnInspDispatch.title =
      '在当前节点原聊窗中继续派发（可附带最新参考会话与本轮追加要求，不新开会话）'
  } else {
    dom.btnInspDispatch.textContent = '🚀 派给 Bot'
    dom.btnInspDispatch.title = '为当前节点创建独立 Bot 子聊窗并派发任务'
  }

  const inspQueueInfo = !isRoot ? buildQueueBannerInfo(node) : null
  if (inspQueueInfo) {
    dom.inspQueueBanner.hidden = false
    dom.inspQueueBanner.classList.toggle('is-timeout', inspQueueInfo.kind === 'timeout')
    dom.inspQueueHead.textContent = inspQueueInfo.headline
    if (inspQueueInfo.reason) {
      dom.inspQueueReason.hidden = false
      dom.inspQueueReason.textContent = inspQueueInfo.reason
    } else {
      dom.inspQueueReason.hidden = true
      dom.inspQueueReason.textContent = ''
    }
  } else {
    dom.inspQueueBanner.hidden = true
    dom.inspQueueBanner.classList.remove('is-timeout')
    dom.inspQueueHead.textContent = ''
    dom.inspQueueReason.hidden = true
    dom.inspQueueReason.textContent = ''
  }

  if (document.activeElement !== dom.inspTitle) {
    dom.inspTitle.value = node.title
  }
  dom.inspRole.value = canonicalRole
  dom.inspRole.disabled = isRoot

  dom.inspParent.innerHTML = ''
  if (isRoot) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = '（顶层主线，无所属父节点）'
    dom.inspParent.appendChild(opt)
    dom.inspParent.value = ''
    dom.inspParent.disabled = true
    dom.inspParentHint.textContent = '主线根节点处于顶层，不可更换父节点'
    dom.inspParentHint.hidden = false
  } else {
    const candidates = getReparentCandidates(tree, node.id)
    for (const { node: cand, depth } of candidates) {
      const opt = document.createElement('option')
      opt.value = cand.id
      const candRole = getRoleMeta(cand.role, cand.id === tree.rootId)
      const indent = depth === 0 ? '' : `${'\u3000'.repeat(Math.min(depth, 6))}└ `
      opt.textContent = `${indent}${candRole.icon} ${cand.title}`
      dom.inspParent.appendChild(opt)
    }
    dom.inspParent.value = node.parentId || tree.rootId
    dom.inspParent.disabled = reparentBusy || candidates.length <= 1
    if (candidates.length <= 1) {
      dom.inspParentHint.textContent = '当前暂无其他可选父节点'
      dom.inspParentHint.hidden = false
    } else {
      dom.inspParentHint.hidden = true
    }
  }

  dom.inspPromptWrap.hidden = isRoot
  if (!isRoot) {
    dom.inspPrompt.placeholder =
      roleMeta.promptPlaceholder || '补充要查清的问题、方案约束条件，或具体要改动与验证的功能点…'
    if (document.activeElement !== dom.inspPrompt) {
      dom.inspPrompt.value = node.prompt || ''
    }
  }

  if (node.lastSaid && node.lastSaid.trim()) {
    const replyHtml = renderReplyPreviewHtml(node.lastSaid, { variant: 'drawer' })
    if (replyHtml) {
      dom.inspLastSaidWrap.hidden = false
      dom.inspLastSaid.innerHTML = replyHtml
      dom.inspReplyTime.textContent = formatRelativeTime(node.lastActivityAt)
    } else {
      dom.inspLastSaidWrap.hidden = true
      dom.inspLastSaid.innerHTML = ''
    }
  } else {
    dom.inspLastSaidWrap.hidden = true
    dom.inspLastSaid.innerHTML = ''
  }

  if (document.activeElement !== dom.inspConclusion) {
    dom.inspConclusion.value = node.conclusion || ''
  }
  syncConclusionMetaUi(dom.inspConclusion.value)
  const distillMeta = node.distillMeta || {}
  const isAutoDistilling = distillMeta.status === 'distilling'
  const isAutoDistillError = distillMeta.status === 'error'
  dom.inspDistillStatus.hidden = !isAutoDistilling && !isAutoDistillError
  dom.inspDistillStatus.classList.toggle('is-error', isAutoDistillError && !isAutoDistilling)
  if (isAutoDistilling) {
    dom.inspDistillStatus.textContent = '✨ 自动提炼中…'
    dom.inspDistillStatus.title = '正在后台静默综合提炼核心结论，完成后会自动同步更新'
  } else if (isAutoDistillError) {
    dom.inspDistillStatus.textContent = '⚠️ 自动提炼失败'
    dom.inspDistillStatus.title = `${distillMeta.errorMessage || '本机自动提炼暂不可用'}，可点右侧「✨ 提炼定论」重试`
  }

  const pendingAuto =
    typeof distillMeta.pendingAutoConclusion === 'string'
      ? distillMeta.pendingAutoConclusion.trim()
      : ''
  const showPendingBanner =
    Boolean(pendingAuto) && node.status !== 'decided' && node.status !== 'rejected'
  dom.inspPendingBanner.hidden = !showPendingBanner
  if (showPendingBanner) {
    dom.inspPendingPreview.textContent = pendingAuto
  }

  const hasOwnDialogue = hasBoundChat || Boolean(node.lastSaid && node.lastSaid.trim())
  const subtree2B = countEligibleSubtreeConclusionsLocal(tree, node.id)
  const hasSubtree2B = subtree2B.total > 0
  dom.btnInspDistill.hidden = !hasOwnDialogue && !hasSubtree2B
  if (hasOwnDialogue && hasSubtree2B) {
    dom.btnInspDistill.title =
      '按后代最底层有效子节点 1 对 1 各提炼 1 条核心结论（如有独立自身对话最多补充 1 条）'
  } else if (hasSubtree2B) {
    dom.btnInspDistill.title =
      '按后代最底层有效子节点 1 对 1 各提炼 1 条核心结论（中间层不重复累加，不设总条数上限）'
  } else {
    dom.btnInspDistill.title =
      '后台静默读取该节点对话历史，提炼 1 条极简大白话结论'
  }

  const showReject = node.status === 'rejected'
  dom.inspRejectWrap.hidden = !showReject
  if (showReject && document.activeElement !== dom.inspRejectReason) {
    dom.inspRejectReason.value = node.rejectReason || ''
  }

  dom.inspDecisionSection.hidden = isRoot
  dom.btnInspDecide.hidden = isRoot
  dom.btnInspReject.hidden = isRoot

  const isDecided = !isRoot && node.status === 'decided'
  const isRejected = !isRoot && node.status === 'rejected'
  const incompleteDescendants = isRoot ? [] : getIncompleteDescendantNodesLocal(tree, node.id)

  dom.btnInspDecide.classList.toggle('is-active-decision', isDecided)
  dom.btnInspDecide.setAttribute('aria-pressed', String(isDecided))
  dom.btnInspDecide.textContent = isDecided ? '✓ 已锁定定案' : '🟢 锁定定案'
  dom.btnInspDecide.title = isDecided
    ? '当前已锁定定案，再次点击可恢复默认状态'
    : incompleteDescendants.length > 0
      ? `还有 ${incompleteDescendants.length} 个子节点未完成锁定或否决`
      : '锁定当前分叉定论'

  dom.btnInspReject.classList.toggle('is-active-reject', isRejected)
  dom.btnInspReject.setAttribute('aria-pressed', String(isRejected))
  dom.btnInspReject.textContent = isRejected ? '✕ 已否决' : '⚫ 否决'
  dom.btnInspReject.title = isRejected
    ? '当前已否决，再次点击可恢复默认状态'
    : incompleteDescendants.length > 0
      ? `还有 ${incompleteDescendants.length} 个子节点未完成锁定或否决`
      : '标记否决当前分叉'

  renderDecisionMenu(tree, node)

  dom.closeChatPrefWrap.hidden = isRoot || !hasBoundChat
  dom.chkCloseOnDecide.checked = Boolean(state.prefs.closeChildChatOnDecide)
  dom.btnInspDelete.hidden = isRoot
}

function render() {
  const tree = getActiveTree()
  renderToolbar(tree)
  renderTreePopover()
  renderCanvasNavigation(tree)
  renderNodeLocator()

  if (!tree) {
    dom.emptyState.hidden = false
    dom.mindmapView.hidden = true
    dom.outlineView.hidden = true
    dom.inspector.hidden = true
    return
  }

  dom.emptyState.hidden = true
  const isMap = state.prefs.viewMode !== 'outline'
  dom.mindmapView.hidden = !isMap
  dom.outlineView.hidden = isMap

  if (isMap) {
    renderMindMap(tree)
  } else {
    renderOutline(tree)
  }
  renderInspector(tree)
}

/* ==================== Actions ==================== */

async function handleReparentNode(treeId, nodeId, newParentId) {
  if (!treeId || !nodeId || !newParentId || reparentBusy) return
  reparentBusy = true
  dom.inspParent.disabled = true
  try {
    await flushPendingNodePatch()
    const latestTree = state.trees.find((t) => t.id === treeId) || getActiveTree()
    const node = latestTree?.nodes?.[nodeId]
    const targetParent = latestTree?.nodes?.[newParentId]
    if (!latestTree || !node || !targetParent) return
    if (node.id === latestTree.rootId || node.role === 'root' || node.parentId === null) {
      showToast('主线根节点不能更换父节点', true)
      return
    }
    if (node.parentId === newParentId) {
      return
    }

    const res = await apiRequest('/api/nodes/reparent', {
      body: { treeId, nodeId, newParentId }
    })
    applyServerState(res.state, { selectNodeId: nodeId })
    if (res.changed !== false) {
      showToast(`已将「${node.title}」挂到「${targetParent.title}」下`)
    }
  } catch (err) {
    showToast(`更换父节点失败：${err.message}`, true)
    const active = getActiveTree()
    if (active) renderInspector(active)
  } finally {
    reparentBusy = false
    const active = getActiveTree()
    if (active) renderInspector(active)
  }
}

/* ==================== Drag & Drop Reparent (Pointer Events) ==================== */

function clearDragDropTargetHighlight() {
  if (dragReparent.hoveredEl) {
    dragReparent.hoveredEl.classList.remove('is-drop-valid', 'is-drop-invalid')
    dragReparent.hoveredEl = null
  }
  dragReparent.hoveredTargetId = null
  dragReparent.hoveredTargetValid = false
  dragReparent.hoveredInvalidReason = ''
}

function positionDragGhost(clientX, clientY) {
  if (!dragReparent.ghostEl) return
  const gx = Math.min(window.innerWidth - 230, Math.max(8, Math.round(clientX + 14)))
  const gy = Math.min(window.innerHeight - 78, Math.max(8, Math.round(clientY + 14)))
  dragReparent.ghostEl.style.transform = `translate3d(${gx}px, ${gy}px, 0)`
}

function startPendingDragReparent(e, viewMode, nodeEl) {
  const tree = getActiveTree()
  const nodeId = nodeEl?.dataset?.nodeId
  if (!tree || !nodeId || reparentBusy) return
  const node = tree.nodes[nodeId]
  if (!node || node.id === tree.rootId || node.role === 'root' || node.parentId === null) return

  dragReparent.phase = 'pending'
  dragReparent.pointerId = e.pointerId
  dragReparent.viewMode = viewMode
  dragReparent.treeId = tree.id
  dragReparent.nodeId = nodeId
  dragReparent.sourceEl = nodeEl
  dragReparent.startClientX = e.clientX
  dragReparent.startClientY = e.clientY
  dragReparent.lastClientX = e.clientX
  dragReparent.lastClientY = e.clientY
  dragReparent.currentParentId = node.parentId
  dragReparent.excludedIds = null
  clearDragDropTargetHighlight()
}

function activateDragReparent(e) {
  const tree = state.trees.find((t) => t.id === dragReparent.treeId) || getActiveTree()
  const node = tree?.nodes?.[dragReparent.nodeId]
  if (!tree || !node) {
    cancelDragReparent(false)
    return
  }

  cancelCanvasPanAnimation()
  dragReparent.phase = 'dragging'
  const descendants = getDescendantIdsLocal(tree, node.id)
  const excluded = new Set(descendants)
  excluded.add(node.id)
  dragReparent.excludedIds = excluded

  try {
    window.getSelection?.()?.removeAllRanges?.()
  } catch {
    // ignore selection clear error
  }

  const container = dragReparent.viewMode === 'outline' ? dom.outlineList : dom.mindmapNodes
  const selector = dragReparent.viewMode === 'outline' ? '.mv-outline-row[data-node-id]' : '.mv-node-card[data-node-id]'
  if (!dragReparent.sourceEl || !dragReparent.sourceEl.isConnected) {
    dragReparent.sourceEl = container.querySelector(`${selector}[data-node-id="${CSS.escape(node.id)}"]`)
  }
  document.body.classList.add('mv-reparent-dragging')
  if (dragReparent.sourceEl) {
    dragReparent.sourceEl.classList.add('is-dragging-source')
  }
  for (const descId of descendants) {
    const el = container.querySelector(`${selector}[data-node-id="${CSS.escape(descId)}"]`)
    if (el) el.classList.add('is-dragging-descendant')
  }

  const roleMeta = getRoleMeta(node.role, false)
  const ghost = document.createElement('div')
  ghost.className = 'mv-drag-ghost'
  const subCountBadge =
    descendants.size > 0
      ? `<span class="mv-pill mv-pill-muted">含 ${descendants.size} 子节点</span>`
      : ''
  ghost.innerHTML =
    `<div class="mv-drag-ghost-head">` +
    `<span class="mv-drag-ghost-title">${roleMeta.icon} ${escapeHtml(node.title)}</span>` +
    `${subCountBadge}` +
    `</div>` +
    `<div class="mv-drag-ghost-sub">拖到目标节点上松手以换挂（Esc 取消）</div>`
  document.body.appendChild(ghost)

  dragReparent.ghostEl = ghost
  dragReparent.ghostSubEl = ghost.querySelector('.mv-drag-ghost-sub')
  positionDragGhost(e.clientX, e.clientY)
}

function updateDragReparent(e) {
  if (dragReparent.phase === 'idle') return
  if (dragReparent.pointerId !== null && e.pointerId !== dragReparent.pointerId) return
  dragReparent.lastClientX = e.clientX
  dragReparent.lastClientY = e.clientY

  if (dragReparent.phase === 'pending') {
    const dist = Math.hypot(
      e.clientX - dragReparent.startClientX,
      e.clientY - dragReparent.startClientY
    )
    if (dist < DRAG_REPARENT_THRESHOLD_PX) return
    activateDragReparent(e)
  }

  if (dragReparent.phase !== 'dragging') return
  positionDragGhost(e.clientX, e.clientY)

  // Gentle edge auto-scroll in outline view for dragging across long lists
  if (dragReparent.viewMode === 'outline') {
    const rect = dom.outlineView.getBoundingClientRect()
    const edge = 48
    if (e.clientY < rect.top + edge) {
      dom.outlineView.scrollTop = Math.max(0, dom.outlineView.scrollTop - 12)
    } else if (e.clientY > rect.bottom - edge) {
      dom.outlineView.scrollTop += 12
    }
  }

  const tree = state.trees.find((t) => t.id === dragReparent.treeId) || getActiveTree()
  if (!tree) {
    cancelDragReparent(false)
    return
  }

  const selector =
    dragReparent.viewMode === 'outline'
      ? '.mv-outline-row[data-node-id]'
      : '.mv-node-card[data-node-id]'
  const hitList = document.elementsFromPoint(e.clientX, e.clientY)
  const hitEl = hitList.find((el) => el.matches && el.matches(selector)) || null
  const targetId = hitEl?.dataset?.nodeId || null

  if (hitEl !== dragReparent.hoveredEl || targetId !== dragReparent.hoveredTargetId) {
    clearDragDropTargetHighlight()

    if (hitEl && targetId && tree.nodes[targetId]) {
      const targetNode = tree.nodes[targetId]
      dragReparent.hoveredEl = hitEl
      dragReparent.hoveredTargetId = targetId

      if (targetId === dragReparent.nodeId) {
        dragReparent.hoveredTargetValid = false
        dragReparent.hoveredInvalidReason = '不能将节点挂到自身下'
        dragReparent.ghostEl?.classList.remove('is-valid', 'is-invalid')
        if (dragReparent.ghostSubEl) {
          dragReparent.ghostSubEl.textContent = '拖到其他目标节点上松手以换挂（Esc 取消）'
        }
      } else if (dragReparent.excludedIds && dragReparent.excludedIds.has(targetId)) {
        dragReparent.hoveredTargetValid = false
        dragReparent.hoveredInvalidReason = '不能将节点挂到其子孙节点下'
        hitEl.classList.add('is-drop-invalid')
        dragReparent.ghostEl?.classList.remove('is-valid')
        dragReparent.ghostEl?.classList.add('is-invalid')
        if (dragReparent.ghostSubEl) {
          dragReparent.ghostSubEl.textContent = '✕ 不能挂到自己的子孙节点下'
        }
      } else if (targetId === dragReparent.currentParentId) {
        dragReparent.hoveredTargetValid = false
        dragReparent.hoveredInvalidReason = ''
        dragReparent.ghostEl?.classList.remove('is-valid', 'is-invalid')
        if (dragReparent.ghostSubEl) {
          dragReparent.ghostSubEl.textContent = `已在「${targetNode.title}」下（松手取消）`
        }
      } else {
        dragReparent.hoveredTargetValid = true
        dragReparent.hoveredInvalidReason = ''
        hitEl.classList.add('is-drop-valid')
        dragReparent.ghostEl?.classList.remove('is-invalid')
        dragReparent.ghostEl?.classList.add('is-valid')
        if (dragReparent.ghostSubEl) {
          dragReparent.ghostSubEl.textContent = `✓ 松手挂到「${targetNode.title}」下`
        }
      }
    } else {
      dragReparent.ghostEl?.classList.remove('is-valid', 'is-invalid')
      if (dragReparent.ghostSubEl) {
        dragReparent.ghostSubEl.textContent = '拖到目标节点上松手以换挂（Esc 取消）'
      }
    }
  }
}

function cleanupDragReparent() {
  document.body.classList.remove('mv-reparent-dragging')
  clearDragDropTargetHighlight()

  if (dragReparent.sourceEl) {
    dragReparent.sourceEl.classList.remove('is-dragging-source')
  }
  document
    .querySelectorAll('.is-dragging-source, .is-dragging-descendant, .is-drop-valid, .is-drop-invalid')
    .forEach((el) => {
      el.classList.remove(
        'is-dragging-source',
        'is-dragging-descendant',
        'is-drop-valid',
        'is-drop-invalid'
      )
    })

  if (dragReparent.ghostEl) {
    dragReparent.ghostEl.remove()
  }

  dragReparent.phase = 'idle'
  dragReparent.pointerId = null
  dragReparent.viewMode = null
  dragReparent.treeId = null
  dragReparent.nodeId = null
  dragReparent.sourceEl = null
  dragReparent.ghostEl = null
  dragReparent.ghostSubEl = null
  dragReparent.excludedIds = null
  dragReparent.currentParentId = null

  if (deferredServerState) {
    const pending = deferredServerState
    deferredServerState = null
    applyServerState(pending.payload, pending.opts)
  }

  if (pendingReloadVersion) {
    const ver = pendingReloadVersion
    pendingReloadVersion = null
    triggerAssetVersionReload(ver)
  }
}

function cancelDragReparent(notify = false) {
  const wasDragging = dragReparent.phase === 'dragging'
  if (dragReparent.phase === 'idle') return
  if (wasDragging) {
    dragReparent.suppressClickUntil = Date.now() + 260
  }
  cleanupDragReparent()
  if (wasDragging && notify) {
    showToast('已取消换父拖拽')
  }
}

function finishDragReparent(e) {
  if (dragReparent.phase === 'idle') return
  if (e && dragReparent.pointerId !== null && e.pointerId !== dragReparent.pointerId) return

  if (dragReparent.phase === 'pending') {
    // Displacement did not exceed threshold -> let regular click select the node
    cleanupDragReparent()
    return
  }

  const treeId = dragReparent.treeId
  const nodeId = dragReparent.nodeId
  const targetId = dragReparent.hoveredTargetId
  const isValid = dragReparent.hoveredTargetValid
  const invalidReason = dragReparent.hoveredInvalidReason
  const currentParentId = dragReparent.currentParentId

  dragReparent.suppressClickUntil = Date.now() + 260
  cleanupDragReparent()

  if (isValid && treeId && nodeId && targetId) {
    void handleReparentNode(treeId, nodeId, targetId)
  } else if (
    !isValid &&
    targetId &&
    invalidReason &&
    targetId !== nodeId &&
    targetId !== currentParentId
  ) {
    showToast(invalidReason, true)
  }
}

async function ensureBotsLoaded() {
  if (state.botsCache.length > 0) return state.botsCache
  try {
    const res = await apiRequest('/api/bots')
    state.botsCache = res.bots || []
    return state.botsCache
  } catch (err) {
    showToast(`获取 Bot 列表失败：${err.message}`, true)
    return []
  }
}

const DBLCLICK_IGNORE_SELECTOR =
  'button, [data-jump-node], [data-add-child], .mv-drag-handle, input, select, textarea, a, label'
const openingChatKeys = new Set()

function selectNodeInPlace(tree, nodeId, opts = {}) {
  if (!tree || !nodeId || !tree.nodes[nodeId]) return
  const shouldFocus = Boolean(opts.focusCanvas)
  const alreadySelectedAndOpen = state.selectedNodeId === nodeId && state.drawerOpen

  if (!alreadySelectedAndOpen) {
    const wasDrawerOpen = state.drawerOpen
    state.selectedNodeId = nodeId
    state.drawerOpen = true

    if (!wasDrawerOpen) {
      dom.btnToggleDrawer.classList.toggle('is-active', true)
    }

    const container = state.prefs.viewMode === 'outline' ? dom.outlineList : dom.mindmapNodes
    const selector = state.prefs.viewMode === 'outline' ? '.mv-outline-row' : '.mv-node-card'
    container.querySelectorAll(`${selector}.is-selected`).forEach((el) => {
      if (el.dataset.nodeId !== nodeId) el.classList.remove('is-selected')
    })
    const nextEl = container.querySelector(`${selector}[data-node-id="${CSS.escape(nodeId)}"]`)
    if (nextEl) nextEl.classList.add('is-selected')

    renderInspector(tree)
  }

  if (shouldFocus) {
    if (state.prefs.viewMode === 'outline') {
      pendingFocusNode = { treeId: tree.id, nodeId }
    } else {
      pendingFocusNode = null
      focusMindMapNode(tree, nodeId, { delayMs: opts.delayMs })
    }
  }
}

function handleNodeElementDblClick(e, itemSelector) {
  if (canvas.moved || Date.now() < dragReparent.suppressClickUntil) return
  if (dragReparent.phase !== 'idle') return
  const target = e.target
  if (!(target instanceof Element)) return
  if (target.closest(DBLCLICK_IGNORE_SELECTOR)) return

  const itemEl = target.closest(itemSelector)
  const nodeId = itemEl?.dataset?.nodeId
  if (!nodeId) return

  const tree = getActiveTree()
  const node = tree?.nodes?.[nodeId]
  if (!tree || !node) return

  cancelCanvasPanAnimation()
  e.preventDefault()
  e.stopPropagation()
  try {
    window.getSelection?.()?.removeAllRanges?.()
  } catch {
    // ignore selection clear error
  }

  const isRootNode = node.id === tree.rootId || node.role === 'root'
  if (isRootNode) {
    if (node.chatId && node.botName) {
      showToast('主线根节点请点击「↗ 原聊窗」按钮进入主聊窗')
    } else {
      showToast('主线根节点尚未绑定主聊窗')
    }
    return
  }

  if (!node.chatId || !node.botName) {
    showToast('该分叉尚未绑定聊窗，请先点击「🚀 派给 Bot」派发')
    return
  }

  void handleOpenNodeChat(tree, node.id)
}

async function handleOpenNodeChat(tree, nodeId) {
  const node = tree.nodes[nodeId]
  if (!node?.chatId || !node.botName) {
    showToast('该节点尚未绑定聊窗', true)
    return
  }
  const openKey = `${tree.id}::${node.id}`
  if (openingChatKeys.has(openKey)) return
  openingChatKeys.add(openKey)
  try {
    const openRes = await apiRequest('/api/chats/open', {
      body: {
        botName: node.botName,
        chatId: node.chatId,
        focus: true,
        treeId: tree.id,
        nodeId: node.id
      }
    })
    if (openRes && openRes.state) {
      applyServerState(openRes.state)
    } else if (node.chatClosed) {
      const res = await apiRequest('/api/nodes/update', {
        body: { treeId: tree.id, nodeId: node.id, patch: { chatClosed: false } }
      })
      applyServerState(res.state)
    }
    showToast(
      openRes && openRes.healed
        ? `已自动修复聊窗链接并切回「${node.botName}」原聊窗`
        : `已切回「${node.botName}」原聊窗`
    )
  } catch (err) {
    showToast(`进入原聊窗失败：${err.message}`, true)
  } finally {
    openingChatKeys.delete(openKey)
  }
}

async function handleDistillConclusion() {
  const tree = getActiveTree()
  const node = getSelectedNode(tree)
  if (!tree || !node) return

  dom.btnInspDistill.disabled = true
  dom.btnInspDistill.textContent = '✨ 提炼中…'
  try {
    // Flush any debounced conclusion edit first so incremental distillation merges onto the latest text
    await flushPendingNodePatch()
    const res = await apiRequest('/api/distill', {
      body: { treeId: tree.id, nodeId: node.id }
    })
    const hasBoundChat = Boolean(node.chatId && node.botName)
    const hasOwnDialogue = hasBoundChat || Boolean(node.lastSaid && node.lastSaid.trim())
    const hasSubtree2B = countEligibleSubtreeConclusionsLocal(tree, node.id).total > 0
    if (typeof res.conclusion === 'string' && res.conclusion.trim()) {
      dom.inspConclusion.value = res.conclusion
    }
    applyServerState(res.state)
    if (hasSubtree2B && !hasOwnDialogue) {
      showToast(
        res.source === 'ai'
          ? '✨ AI 已综合后代子树定案归纳核心结论，可随时手改'
          : '✨ 已综合后代子树定案提炼核心结论，可随时手改'
      )
    } else if (hasSubtree2B && hasOwnDialogue) {
      showToast(
        res.source === 'ai'
          ? '✨ AI 已综合当前对话与子树定案重炼核心结论，可随时手改'
          : '✨ 已综合当前对话与子树定案提炼核心结论，可随时手改'
      )
    } else {
      showToast(
        res.source === 'ai'
          ? '✨ AI 已基于全量对话重炼核心结论，可随时手改'
          : '✨ 已基于对话内容提炼核心结论，可随时手改'
      )
    }
  } catch (err) {
    showToast(`提炼定论失败：${err.message}`, true)
  } finally {
    dom.btnInspDistill.disabled = false
    dom.btnInspDistill.textContent = '✨ 提炼定论'
  }
}

async function handlePendingConclusionAction(action) {
  const tree = getActiveTree()
  const node = getSelectedNode(tree)
  if (!tree || !node) return

  dom.btnInspPendingAccept.disabled = true
  dom.btnInspPendingDismiss.disabled = true
  try {
    if (
      action === 'accept' &&
      pendingNodePatch &&
      pendingNodePatch.treeId === tree.id &&
      pendingNodePatch.nodeId === node.id &&
      'conclusion' in pendingNodePatch.patch
    ) {
      delete pendingNodePatch.patch.conclusion
      if (Object.keys(pendingNodePatch.patch).length === 0) {
        if (nodePatchTimer !== null) {
          window.clearTimeout(nodePatchTimer)
          nodePatchTimer = null
        }
        pendingNodePatch = null
      }
    }
    await flushPendingNodePatch()

    const res = await apiRequest('/api/nodes/pending-conclusion', {
      body: { treeId: tree.id, nodeId: node.id, action }
    })
    if (action === 'accept' && res.node && typeof res.node.conclusion === 'string') {
      dom.inspConclusion.value = res.node.conclusion
    }
    applyServerState(res.state)
    showToast(
      action === 'accept'
        ? '✨ 已覆盖采用新版核心记录'
        : '已忽略新版提炼，保留你的手改内容'
    )
  } catch (err) {
    showToast(`处理新版核心记录失败：${err.message}`, true)
  } finally {
    dom.btnInspPendingAccept.disabled = false
    dom.btnInspPendingDismiss.disabled = false
  }
}

async function handleRefresh(silent = false) {
  const demand = getGlobalSyncDemand()
  if (state.pollingBusy) return
  state.pollingBusy = true
  dom.btnRefresh.disabled = true
  try {
    if (demand.hasAny || !silent) {
      const res = await apiRequest('/api/refresh', { body: { all: true } })
      lastRefreshFinishedAt = Date.now()
      dom.syncDot.classList.remove('is-offline')
      dom.syncText.textContent = '已实时同步'
      applyServerState(res.state)
      const waitingIds = Array.isArray(res.waitingNodeIds) ? res.waitingNodeIds : []
      const queuedIds = Array.isArray(res.queuedNodeIds) ? res.queuedNodeIds : []
      const timedOutIds = Array.isArray(res.timedOutNodeIds) ? res.timedOutNodeIds : []
      const autoClosedIds = Array.isArray(res.autoClosedNodeIds) ? res.autoClosedNodeIds : []
      const chattingIds = Array.isArray(res.chattingNodeIds) ? res.chattingNodeIds : []
      const changedIds = Array.isArray(res.changedNodeIds) ? res.changedNodeIds : []
      if (waitingIds.length > 0) {
        showToast(
          autoClosedIds.length > 0
            ? `🟡 ${waitingIds.length} 个分叉已回复完成，等你拍板（已自动收起 ${autoClosedIds.length} 个子聊窗）`
            : `🟡 ${waitingIds.length} 个分叉已回复完成，等你拍板`
        )
      } else if (timedOutIds.length > 0) {
        showToast(`⚠️ ${timedOutIds.length} 个分叉接力已超时未触发，建议查看`, false, 4200)
      } else if (queuedIds.length > 0) {
        showToast(`⏳ ${queuedIds.length} 个分叉已进入等待执行`)
      } else if (chattingIds.length > 0) {
        showToast(`🔵 ${chattingIds.length} 个分叉已重新开始执行`)
      } else if (changedIds.length > 0) {
        showToast(`🟡 ${changedIds.length} 个分叉状态已更新`)
      } else if (!silent) {
        showToast(demand.hasAny ? '已同步全部节点最新状态' : '已刷新最新脉络数据')
      }
    }
  } catch (err) {
    console.warn('[MindTree] 刷新节点状态失败:', err)
    if (!silent) {
      showToast(`刷新失败：${err.message}`, true)
    } else if (isNetworkFetchError(err)) {
      dom.syncDot.classList.add('is-offline')
      dom.syncText.textContent = '后台已断开'
    }
  } finally {
    state.pollingBusy = false
    dom.btnRefresh.disabled = false
  }
}

function triggerOpportunisticRefresh(minIntervalMs = 3_000) {
  if (document.visibilityState === 'hidden') return
  if (state.pollingBusy) return
  if (!getGlobalSyncDemand().hasAny) return
  if (Date.now() - lastRefreshFinishedAt < minIntervalMs) return
  void handleRefresh(true)
}

function ensurePollingState() {
  const { hasChatting, hasQueued, hasWaiting } = getGlobalSyncDemand()
  const desiredMs = hasChatting || hasQueued ? 10_000 : hasWaiting ? 30_000 : null

  if (desiredMs === null) {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer)
      pollTimer = null
      pollIntervalMs = null
    }
    return
  }

  if (pollTimer !== null && pollIntervalMs === desiredMs) return
  if (pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }

  pollIntervalMs = desiredMs
  pollTimer = window.setInterval(() => {
    if (document.visibilityState === 'hidden') return
    void handleRefresh(true)
  }, desiredMs)
}

/* ==================== Modals ==================== */

function closeModal() {
  if (typeof activeModalCleanup === 'function') {
    const fn = activeModalCleanup
    activeModalCleanup = null
    try {
      fn()
    } catch {
      // ignore modal cleanup error
    }
  }
  dom.modalBackdrop.hidden = true
  dom.modalDialog.classList.remove('is-wide', 'is-dispatch-wide')
  dom.modalDialog.innerHTML = ''
}

function openModal(title, bodyNode, footerNodes) {
  closeNodeLocator(false)
  spaceHeld = false
  updateHandCursor()
  if (typeof activeModalCleanup === 'function') {
    const fn = activeModalCleanup
    activeModalCleanup = null
    try {
      fn()
    } catch {
      // ignore
    }
  }
  dom.modalDialog.classList.remove('is-wide', 'is-dispatch-wide')
  dom.modalDialog.innerHTML = ''

  const head = document.createElement('div')
  head.className = 'mv-modal-head'
  const h3 = document.createElement('h3')
  h3.className = 'mv-modal-title'
  h3.textContent = title
  const btnX = document.createElement('button')
  btnX.type = 'button'
  btnX.className = 'mv-icon-xs'
  btnX.textContent = '✕'
  btnX.addEventListener('click', closeModal)
  head.append(h3, btnX)

  const body = document.createElement('div')
  body.className = 'mv-modal-body'
  body.appendChild(bodyNode)

  const foot = document.createElement('div')
  foot.className = 'mv-modal-foot'
  for (const n of footerNodes) foot.appendChild(n)

  dom.modalDialog.append(head, body, foot)
  dom.modalBackdrop.hidden = false
}

async function openNewTreeModal() {
  const wrap = document.createElement('div')
  wrap.style.display = 'flex'
  wrap.style.flexDirection = 'column'
  wrap.style.gap = '12px'

  const botField = document.createElement('div')
  botField.className = 'mv-field'
  botField.innerHTML = `<label class="mv-label">选择主线 Bot</label>`
  const botSelect = document.createElement('select')
  botSelect.className = 'mv-select'
  botSelect.innerHTML = `<option value="">正在读取本机 Bot 列表…</option>`
  botField.appendChild(botSelect)

  const chatField = document.createElement('div')
  chatField.className = 'mv-field'
  chatField.innerHTML = `<label class="mv-label">绑定主会话聊窗（含已关闭，按最近活跃置顶）</label>`
  const chatListEl = document.createElement('div')
  chatListEl.className = 'mv-chat-list'
  chatListEl.innerHTML = `<div class="mv-muted" style="padding:10px;">请选择 Bot 以加载聊窗…</div>`
  chatField.appendChild(chatListEl)

  const titleField = document.createElement('div')
  titleField.className = 'mv-field'
  titleField.innerHTML = `<label class="mv-label">脉络主线主题</label>`
  const titleInput = document.createElement('input')
  titleInput.className = 'mv-input'
  titleInput.placeholder = '输入本次要拆解拍板的方案主题…'
  titleField.appendChild(titleInput)

  wrap.append(botField, chatField, titleField)

  let selectedChat = null

  const btnCancel = document.createElement('button')
  btnCancel.type = 'button'
  btnCancel.className = 'mv-btn mv-btn-subtle'
  btnCancel.textContent = '取消'
  btnCancel.addEventListener('click', closeModal)

  const btnCreate = document.createElement('button')
  btnCreate.type = 'button'
  btnCreate.className = 'mv-btn mv-btn-primary'
  btnCreate.textContent = '创建脉络'
  btnCreate.addEventListener('click', async () => {
    const rootBotName = botSelect.value.trim()
    const title = titleInput.value.trim() || selectedChat?.title || '未命名脉络'
    if (!rootBotName) {
      showToast('请先选择一个 Bot', true)
      return
    }
    btnCreate.disabled = true
    try {
      const res = await apiRequest('/api/trees/create', {
        body: {
          title,
          rootBotName,
          rootChatId: selectedChat?.id,
          rootChatTitle: selectedChat?.title,
          rootLastSaid: selectedChat?.lastSaid,
          rootLastActivityAt: selectedChat?.lastActivityAt
        }
      })
      applyServerState(res.state, { forceTreeId: res.tree.id, autoFit: true })
      closeModal()
      showToast(`已创建脉络「${res.tree.title}」`)
    } catch (err) {
      showToast(`创建失败：${err.message}`, true)
      btnCreate.disabled = false
    }
  })

  openModal('新建决策脉络', wrap, [btnCancel, btnCreate])

  const loadChats = async (botName) => {
    selectedChat = null
    chatListEl.innerHTML = `<div class="mv-muted" style="padding:10px;">正在加载「${escapeHtml(botName)}」聊窗…</div>`
    try {
      const res = await apiRequest(
        `/api/chats?botName=${encodeURIComponent(botName)}&includeClosed=1`
      )
      chatListEl.innerHTML = ''

      const unboundBtn = document.createElement('button')
      unboundBtn.type = 'button'
      unboundBtn.className = 'mv-chat-option is-selected'
      unboundBtn.innerHTML =
        `<div class="mv-chat-option-top"><span class="mv-chat-option-title">＋ 暂不绑定已有聊窗（直接输入主题）</span></div>` +
        `<div class="mv-chat-option-sub">合回主线时自动开启新主聊窗，随时也可单独派发分叉</div>`
      unboundBtn.addEventListener('click', () => {
        selectedChat = null
        chatListEl.querySelectorAll('.mv-chat-option').forEach((el) => el.classList.remove('is-selected'))
        unboundBtn.classList.add('is-selected')
      })
      chatListEl.appendChild(unboundBtn)

      for (const chat of (res.chats || []).slice(0, 35)) {
        const opt = document.createElement('button')
        opt.type = 'button'
        opt.className = 'mv-chat-option'
        const badge = chat.closed ? '已关闭' : chat.home ? 'Home' : '进行中'
        const chatSummary =
          formatReplyPreviewInline(chat.lastSaid || chat.lastAsked || '', 90) || '暂无摘要'
        opt.innerHTML =
          `<div class="mv-chat-option-top">` +
          `<span class="mv-chat-option-title">${escapeHtml(chat.title)}</span>` +
          `<span class="mv-pill mv-pill-muted">${badge} · ${escapeHtml(formatRelativeTime(chat.lastActivityAt))}</span>` +
          `</div>` +
          `<div class="mv-chat-option-sub">${escapeHtml(chatSummary)}</div>`
        opt.addEventListener('click', () => {
          selectedChat = chat
          chatListEl.querySelectorAll('.mv-chat-option').forEach((el) => el.classList.remove('is-selected'))
          opt.classList.add('is-selected')
          if (!titleInput.value.trim()) titleInput.value = chat.title
        })
        chatListEl.appendChild(opt)
      }
    } catch (err) {
      chatListEl.innerHTML = `<div class="mv-muted" style="padding:10px;color:var(--mv-danger);">加载聊窗失败：${escapeHtml(err.message)}</div>`
    }
  }

  const bots = await ensureBotsLoaded()
  botSelect.innerHTML = ''
  if (bots.length === 0) {
    botSelect.innerHTML = `<option value="">未检测到本地 Bot</option>`
    chatListEl.innerHTML = `<div class="mv-muted" style="padding:10px;">请先在 Orca 中创建一个 Bot，再绑定聊窗。</div>`
  } else {
    for (const b of bots) {
      const opt = document.createElement('option')
      opt.value = b.name
      opt.textContent = `${b.name}${b.chatCount !== undefined ? `（${b.chatCount} 聊窗）` : ''}`
      botSelect.appendChild(opt)
    }
  }
  botSelect.addEventListener('change', () => {
    if (botSelect.value) void loadChats(botSelect.value)
  })
  if (botSelect.value) void loadChats(botSelect.value)
}

const DEFAULT_OPTION_FOLLOWUP_TEMPLATE =
  '请聚焦该选项，深入分析核心优缺点、适用前提、改造成本与主要风险'

const OPTION_SOURCE_LABELS = {
  history: '来自父聊窗最新回复',
  live_last_said: '来自父节点实时回复',
  cached_last_said: '来自父节点缓存回复',
  conclusion: '来自父节点核心记录',
  custom: '来自粘贴原文',
  empty: '父节点暂无回复'
}

function openAddChildModal(tree, parentId) {
  const parent = tree.nodes[parentId]
  if (!parent) return

  const wrap = document.createElement('div')
  wrap.className = 'mv-add-child-wrap'

  // Orthogonal top mode switch: Single Node (default) vs Multi-Option Split
  const modeTabs = document.createElement('div')
  modeTabs.className = 'mv-mode-tabs'
  modeTabs.setAttribute('role', 'tablist')
  modeTabs.setAttribute('aria-label', '创建子节点模式')

  const tabSingle = document.createElement('button')
  tabSingle.type = 'button'
  tabSingle.className = 'mv-mode-tab is-active'
  tabSingle.setAttribute('role', 'tab')
  tabSingle.setAttribute('aria-selected', 'true')
  tabSingle.dataset.mode = 'single'
  tabSingle.textContent = '单个节点'

  const tabMulti = document.createElement('button')
  tabMulti.type = 'button'
  tabMulti.className = 'mv-mode-tab'
  tabMulti.setAttribute('role', 'tab')
  tabMulti.setAttribute('aria-selected', 'false')
  tabMulti.dataset.mode = 'multi'
  tabMulti.textContent = '✨ 按父节点选项拆多个'

  modeTabs.append(tabSingle, tabMulti)

  /* ---------- Mode 1: Single Node (100% preserved default behavior) ---------- */
  const singlePane = document.createElement('div')
  singlePane.className = 'mv-mode-pane'

  let selectedRole = 'explore'

  const roleField = document.createElement('div')
  roleField.className = 'mv-field'
  roleField.innerHTML = `<label class="mv-label">分叉类型（挂在「${escapeHtml(parent.title)}」下）</label>`
  const rolePicker = document.createElement('div')
  rolePicker.className = 'mv-role-picker'
  rolePicker.setAttribute('role', 'radiogroup')
  rolePicker.setAttribute('aria-label', '选择分叉类型')
  roleField.appendChild(rolePicker)

  const titleField = document.createElement('div')
  titleField.className = 'mv-field'
  titleField.innerHTML = `<label class="mv-label">分叉标题</label>`
  const titleInput = document.createElement('input')
  titleInput.className = 'mv-input'
  titleField.appendChild(titleInput)

  const promptField = document.createElement('div')
  promptField.className = 'mv-field'
  promptField.innerHTML = `<label class="mv-label">具体任务说明（可选，派发时自动附带）</label>`
  const promptInput = document.createElement('textarea')
  promptInput.className = 'mv-textarea'
  promptInput.rows = 3
  promptField.appendChild(promptInput)

  const roleOptionEls = new Map()
  const applySelectedRole = (nextRole) => {
    selectedRole = normalizeRole(nextRole, false)
    const meta = ROLE_META[selectedRole]
    for (const [key, btn] of roleOptionEls.entries()) {
      const isSel = key === selectedRole
      btn.classList.toggle('is-selected', isSel)
      btn.setAttribute('aria-checked', String(isSel))
    }
    titleInput.placeholder = meta.titlePlaceholder
    promptInput.placeholder = meta.promptPlaceholder
  }

  for (const roleKey of BRANCH_ROLE_ORDER) {
    const meta = ROLE_META[roleKey]
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `mv-role-option ${meta.badgeClass}`
    btn.setAttribute('role', 'radio')
    btn.setAttribute('aria-checked', 'false')
    btn.dataset.role = roleKey
    btn.innerHTML =
      `<span class="mv-role-option-head">${meta.icon} ${meta.label}</span>` +
      `<span class="mv-role-option-desc">${escapeHtml(meta.description)}</span>`
    btn.addEventListener('click', () => applySelectedRole(roleKey))
    roleOptionEls.set(roleKey, btn)
    rolePicker.appendChild(btn)
  }
  applySelectedRole(selectedRole)

  singlePane.append(roleField, titleField, promptField)

  /* ---------- Mode 2: Multi-Option Split from Parent Node ---------- */
  const multiPane = document.createElement('div')
  multiPane.className = 'mv-mode-pane'
  multiPane.hidden = true

  let modalClosed = false
  let activeMode = 'single'
  let multiLoadedOnce = false
  let multiBusy = false
  let extractSeq = 0
  let unifiedRole = 'decision'
  let sourceExpanded = false
  let optionRows = []
  let latestWarning = ''
  let latestSourceType = 'empty'
  let latestEngine = 'heuristic'
  let latestCached = false

  // Status + Source Toggle Bar
  const statusBar = document.createElement('div')
  statusBar.className = 'mv-option-status-bar'

  const statusLeft = document.createElement('div')
  statusLeft.className = 'mv-option-status-left'
  const statusText = document.createElement('span')
  statusText.className = 'mv-option-status-text'
  statusText.textContent = `挂在「${parent.title}」下 · 点击即可识别父节点回复中的多个选项`
  statusLeft.appendChild(statusText)

  const statusActions = document.createElement('div')
  statusActions.className = 'mv-option-status-actions'

  const btnFastHeuristic = document.createElement('button')
  btnFastHeuristic.type = 'button'
  btnFastHeuristic.className = 'mv-btn mv-btn-subtle mv-btn-xs'
  btnFastHeuristic.textContent = '⚡ 改用本地规则快速识别'
  btnFastHeuristic.hidden = true

  const btnToggleSource = document.createElement('button')
  btnToggleSource.type = 'button'
  btnToggleSource.className = 'mv-link-btn mv-option-source-toggle'
  btnToggleSource.textContent = '查看 / 粘贴原文重抽 ▾'

  statusActions.append(btnFastHeuristic, btnToggleSource)
  statusBar.append(statusLeft, statusActions)

  // Collapsible Source / Paste Text Panel
  const sourcePanel = document.createElement('div')
  sourcePanel.className = 'mv-option-source-panel'
  sourcePanel.hidden = true

  const sourceLabel = document.createElement('label')
  sourceLabel.className = 'mv-label'
  sourceLabel.textContent = '父节点原文 / 粘贴方案文本（可自由修改后重新识别）'

  const sourceTextarea = document.createElement('textarea')
  sourceTextarea.className = 'mv-textarea'
  sourceTextarea.rows = 3
  sourceTextarea.placeholder =
    '默认自动读取父节点最新 AI 回复；也可直接粘贴包含多个方案/建议的文本片段后点击重新识别…'

  const sourcePanelActions = document.createElement('div')
  sourcePanelActions.className = 'mv-option-source-actions'

  const btnReExtractAuto = document.createElement('button')
  btnReExtractAuto.type = 'button'
  btnReExtractAuto.className = 'mv-btn mv-btn-subtle mv-btn-xs'
  btnReExtractAuto.textContent = '↻ 按上方文本重新识别'

  const btnReExtractHeuristic = document.createElement('button')
  btnReExtractHeuristic.type = 'button'
  btnReExtractHeuristic.className = 'mv-btn mv-btn-subtle mv-btn-xs'
  btnReExtractHeuristic.textContent = '⚡ 仅用本地规则识别'

  sourcePanelActions.append(btnReExtractAuto, btnReExtractHeuristic)
  sourcePanel.append(sourceLabel, sourceTextarea, sourcePanelActions)

  // Unified Role + Follow-up Template Panel
  const unifiedPanel = document.createElement('div')
  unifiedPanel.className = 'mv-unified-panel'

  const unifiedRoleRow = document.createElement('div')
  unifiedRoleRow.className = 'mv-unified-role-row'
  const unifiedRoleLabel = document.createElement('span')
  unifiedRoleLabel.className = 'mv-label'
  unifiedRoleLabel.textContent = '统一节点类型'

  const unifiedRoleGroup = document.createElement('div')
  unifiedRoleGroup.className = 'mv-unified-role-group'
  unifiedRoleGroup.setAttribute('role', 'radiogroup')
  unifiedRoleGroup.setAttribute('aria-label', '统一设置所有候选选项节点类型')

  const unifiedRoleBtns = new Map()
  const applyUnifiedRole = (nextRole, applyToRows = true) => {
    unifiedRole = normalizeRole(nextRole, false)
    for (const [key, btn] of unifiedRoleBtns.entries()) {
      const isSel = key === unifiedRole
      btn.classList.toggle('is-selected', isSel)
      btn.setAttribute('aria-checked', String(isSel))
    }
    if (applyToRows && optionRows.length > 0) {
      optionRows.forEach((row) => {
        row.role = unifiedRole
      })
      renderOptionCards()
    }
  }

  for (const roleKey of BRANCH_ROLE_ORDER) {
    const meta = ROLE_META[roleKey]
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `mv-unified-role-btn ${meta.badgeClass}`
    btn.setAttribute('role', 'radio')
    btn.setAttribute('aria-checked', 'false')
    btn.dataset.unifiedRole = roleKey
    btn.title = meta.description
    btn.textContent = `${meta.icon} ${meta.shortLabel}`
    btn.addEventListener('click', () => applyUnifiedRole(roleKey, true))
    unifiedRoleBtns.set(roleKey, btn)
    unifiedRoleGroup.appendChild(btn)
  }

  unifiedRoleRow.append(unifiedRoleLabel, unifiedRoleGroup)

  const unifiedRoleHint = document.createElement('div')
  unifiedRoleHint.className = 'mv-muted'
  unifiedRoleHint.textContent =
    '多选项默认「⚖️ 定方案」（自动带同级方案对比与合回否决理由）；点上方可一键统一切换，也可在单张卡片右侧单独改。'

  const templateField = document.createElement('div')
  templateField.className = 'mv-field'
  const templateLabel = document.createElement('label')
  templateLabel.className = 'mv-label'
  templateLabel.textContent = '统一追问模板（落树时自动拼入每个子节点任务说明，可留空）'
  const templateInput = document.createElement('textarea')
  templateInput.className = 'mv-textarea'
  templateInput.rows = 2
  templateInput.value = DEFAULT_OPTION_FOLLOWUP_TEMPLATE
  templateInput.placeholder = '例如：请聚焦该选项，深入分析核心优缺点、适用前提、改造成本与主要风险'
  templateField.append(templateLabel, templateInput)

  unifiedPanel.append(unifiedRoleRow, unifiedRoleHint, templateField)

  // Warning Banner + List Toolbar
  const warningBanner = document.createElement('div')
  warningBanner.className = 'mv-option-warning'
  warningBanner.hidden = true

  const listToolbar = document.createElement('div')
  listToolbar.className = 'mv-option-list-toolbar'

  const selectAllLabel = document.createElement('label')
  selectAllLabel.className = 'mv-checkbox-row'
  const chkSelectAll = document.createElement('input')
  chkSelectAll.type = 'checkbox'
  const selectAllText = document.createElement('span')
  selectAllText.textContent = '全选'
  selectAllLabel.append(chkSelectAll, selectAllText)

  const countText = document.createElement('span')
  countText.className = 'mv-muted'
  countText.textContent = '已选 0 / 0 项'

  const listToolbarLeft = document.createElement('div')
  listToolbarLeft.className = 'mv-option-toolbar-left'
  listToolbarLeft.append(selectAllLabel, countText)

  const overLimitWarn = document.createElement('span')
  overLimitWarn.className = 'mv-option-limit-warn'
  overLimitWarn.textContent = '⚠️ 超过 6 项会增加锁定父节点与聊窗管理负担'
  overLimitWarn.hidden = true

  listToolbar.append(listToolbarLeft, overLimitWarn)

  // Scrollable Option Cards Container
  const cardsListEl = document.createElement('div')
  cardsListEl.className = 'mv-option-cards-list'

  const addRowFoot = document.createElement('div')
  addRowFoot.className = 'mv-option-add-foot'
  const btnManualAddOption = document.createElement('button')
  btnManualAddOption.type = 'button'
  btnManualAddOption.className = 'mv-btn mv-btn-subtle mv-btn-sm'
  btnManualAddOption.textContent = '＋ 手动补一条选项'
  addRowFoot.appendChild(btnManualAddOption)

  multiPane.append(
    statusBar,
    sourcePanel,
    unifiedPanel,
    warningBanner,
    listToolbar,
    cardsListEl,
    addRowFoot
  )

  wrap.append(modeTabs, singlePane, multiPane)

  /* ---------- Footer Buttons (switched cleanly by active mode) ---------- */
  const btnCancel = document.createElement('button')
  btnCancel.type = 'button'
  btnCancel.className = 'mv-btn mv-btn-subtle'
  btnCancel.textContent = '取消'
  btnCancel.addEventListener('click', closeModal)

  const btnAddSingle = document.createElement('button')
  btnAddSingle.type = 'button'
  btnAddSingle.className = 'mv-btn mv-btn-primary'
  btnAddSingle.textContent = '添加分叉'

  const btnMultiCreateAndDispatch = document.createElement('button')
  btnMultiCreateAndDispatch.type = 'button'
  btnMultiCreateAndDispatch.className = 'mv-btn mv-btn-accent'
  btnMultiCreateAndDispatch.textContent = '🚀 生成并派发…'
  btnMultiCreateAndDispatch.hidden = true

  const btnMultiCreate = document.createElement('button')
  btnMultiCreate.type = 'button'
  btnMultiCreate.className = 'mv-btn mv-btn-primary'
  btnMultiCreate.textContent = '生成 0 个待聊节点'
  btnMultiCreate.hidden = true

  const setSourceExpanded = (expanded) => {
    sourceExpanded = Boolean(expanded)
    sourcePanel.hidden = !sourceExpanded
    btnToggleSource.textContent = sourceExpanded
      ? '收起原文粘贴区 ▴'
      : '查看 / 粘贴原文重抽 ▾'
  }

  btnToggleSource.addEventListener('click', () => setSourceExpanded(!sourceExpanded))

  const getValidCheckedRows = () =>
    optionRows.filter((row) => row.checked && row.title.trim().length > 0)

  const syncMultiControls = () => {
    const total = optionRows.length
    const checkedAll = optionRows.filter((r) => r.checked).length
    const validChecked = getValidCheckedRows().length

    chkSelectAll.disabled = total === 0
    chkSelectAll.checked = total > 0 && checkedAll === total
    chkSelectAll.indeterminate = checkedAll > 0 && checkedAll < total
    countText.textContent = `已选 ${validChecked} / ${total} 项`
    overLimitWarn.hidden = validChecked <= 6

    btnMultiCreate.textContent = `生成 ${validChecked} 个待聊节点`
    btnMultiCreate.disabled = multiBusy || validChecked === 0
    btnMultiCreateAndDispatch.disabled = multiBusy || validChecked === 0
  }

  chkSelectAll.addEventListener('change', () => {
    const next = chkSelectAll.checked
    optionRows.forEach((row) => {
      row.checked = next
    })
    renderOptionCards()
  })

  const renderOptionCards = (focusIdx = -1) => {
    cardsListEl.innerHTML = ''
    if (latestWarning) {
      warningBanner.textContent = latestWarning
      warningBanner.hidden = false
    } else {
      warningBanner.hidden = true
    }

    if (optionRows.length === 0) {
      const emptyBox = document.createElement('div')
      emptyBox.className = 'mv-option-empty'
      emptyBox.innerHTML =
        `<div class="mv-option-empty-title">暂无待创建的选项卡片</div>` +
        `<div class="mv-muted">可在上方粘贴包含多个方案的文本后点击「重新识别」，或直接点击下方手动补充选项。</div>`
      cardsListEl.appendChild(emptyBox)
      syncMultiControls()
      return
    }

    optionRows.forEach((item, idx) => {
      const card = document.createElement('div')
      card.className = `mv-check-card mv-option-card${item.checked ? '' : ' is-unchecked'}`

      const chk = document.createElement('input')
      chk.type = 'checkbox'
      chk.checked = item.checked
      chk.setAttribute('aria-label', `勾选选项 ${idx + 1}`)
      chk.addEventListener('change', () => {
        optionRows[idx].checked = chk.checked
        card.classList.toggle('is-unchecked', !chk.checked)
        syncMultiControls()
      })

      const body = document.createElement('div')
      body.className = 'mv-check-card-body'

      const row = document.createElement('div')
      row.className = 'mv-form-row mv-option-form-row'

      const tInput = document.createElement('input')
      tInput.className = 'mv-input'
      tInput.type = 'text'
      tInput.maxLength = 28
      tInput.value = item.title
      tInput.placeholder = '输入选项标题（建议 ≤24 字）'
      tInput.addEventListener('input', () => {
        optionRows[idx].title = tInput.value
        syncMultiControls()
      })

      const rSel = document.createElement('select')
      rSel.className = 'mv-select'
      rSel.setAttribute('aria-label', `选项 ${idx + 1} 节点类型`)
      rSel.innerHTML = BRANCH_ROLE_ORDER.map(
        (key) => `<option value="${key}">${ROLE_META[key].icon} ${ROLE_META[key].shortLabel}</option>`
      ).join('')
      rSel.value = normalizeRole(item.role, false)
      rSel.addEventListener('change', () => {
        optionRows[idx].role = normalizeRole(rSel.value, false)
      })

      const btnDelRow = document.createElement('button')
      btnDelRow.type = 'button'
      btnDelRow.className = 'mv-icon-xs mv-option-del-btn'
      btnDelRow.title = '移除此选项'
      btnDelRow.setAttribute('aria-label', `移除选项 ${idx + 1}`)
      btnDelRow.textContent = '✕'
      btnDelRow.addEventListener('click', () => {
        optionRows.splice(idx, 1)
        renderOptionCards()
      })

      row.append(tInput, rSel, btnDelRow)

      const sInput = document.createElement('input')
      sInput.className = 'mv-input mv-option-summary-input'
      sInput.type = 'text'
      sInput.value = item.summary
      sInput.placeholder = '该选项核心做法 / 专属补充说明（可选，落树时自动与统一追问模板合并）'
      sInput.addEventListener('input', () => {
        optionRows[idx].summary = sInput.value
      })

      body.append(row, sInput)
      card.append(chk, body)
      cardsListEl.appendChild(card)

      if (idx === focusIdx) {
        window.requestAnimationFrame(() => tInput.focus())
      }
    })

    syncMultiControls()
  }

  const addBlankOptionRow = () => {
    optionRows.push({
      title: '',
      summary: '',
      role: unifiedRole,
      checked: true
    })
    const newIdx = optionRows.length - 1
    renderOptionCards(newIdx)
    cardsListEl.scrollTop = cardsListEl.scrollHeight
  }

  btnManualAddOption.addEventListener('click', addBlankOptionRow)

  const renderStatusLine = () => {
    const engineBadge =
      latestEngine === 'ai' ? '✨ 静默 AI 识别' : '⚡ 本地规则识别'
    const sourceLabelText = OPTION_SOURCE_LABELS[latestSourceType] || '来自父节点内容'
    const cacheTag = latestCached ? ' · 缓存秒出' : ''
    statusText.textContent = `${engineBadge}${cacheTag} · ${sourceLabelText}（识别到 ${optionRows.length} 个选项）`
  }

  const runOptionExtract = async ({ customText, mode = 'auto' } = {}) => {
    const seq = ++extractSeq
    multiBusy = true
    btnFastHeuristic.hidden = mode === 'heuristic'
    btnReExtractAuto.disabled = true
    btnReExtractHeuristic.disabled = true
    statusText.textContent =
      mode === 'heuristic'
        ? `⚡ 正在用本地规则快速识别「${parent.title}」的并列选项…`
        : `⏳ 正在后台静默分析父节点「${parent.title}」的回复选项…`
    syncMultiControls()

    try {
      const res = await apiRequest('/api/nodes/extract-options', {
        body: {
          treeId: tree.id,
          parentId,
          ...(typeof customText === 'string' && customText.trim()
            ? { customText: customText.trim() }
            : {}),
          mode
        }
      })
      if (modalClosed || seq !== extractSeq) return

      multiLoadedOnce = true
      latestSourceType = res.sourceType || 'empty'
      latestEngine = res.usedEngine || 'heuristic'
      latestCached = Boolean(res.cached)
      latestWarning = typeof res.warning === 'string' ? res.warning : ''

      if (!customText && typeof res.sourcePreview === 'string' && res.sourcePreview.trim()) {
        sourceTextarea.value = res.sourcePreview
      }

      const rawOptions = Array.isArray(res.options) ? res.options : []
      optionRows = rawOptions.map((opt) => ({
        title: typeof opt.title === 'string' ? opt.title : '',
        summary: typeof opt.summary === 'string' ? opt.summary : '',
        role: unifiedRole,
        checked: true
      }))

      if (optionRows.length < 2 || latestSourceType === 'empty') {
        setSourceExpanded(true)
      } else if (customText) {
        setSourceExpanded(false)
      }
      renderStatusLine()
      renderOptionCards()
    } catch (err) {
      if (modalClosed || seq !== extractSeq) return
      latestWarning = `选项识别失败：${err.message}（可手动粘贴原文重抽或直接手动添加选项）`
      statusText.textContent = '识别出错，已切换为手动兜底'
      setSourceExpanded(true)
      renderOptionCards()
    } finally {
      if (!modalClosed && seq === extractSeq) {
        multiBusy = false
        btnFastHeuristic.hidden = true
        btnReExtractAuto.disabled = false
        btnReExtractHeuristic.disabled = false
        syncMultiControls()
      }
    }
  }

  btnFastHeuristic.addEventListener('click', () => {
    const pasted = sourceTextarea.value.trim()
    void runOptionExtract({
      customText: sourceExpanded && pasted ? pasted : undefined,
      mode: 'heuristic'
    })
  })

  btnReExtractAuto.addEventListener('click', () => {
    void runOptionExtract({ customText: sourceTextarea.value.trim(), mode: 'auto' })
  })

  btnReExtractHeuristic.addEventListener('click', () => {
    void runOptionExtract({ customText: sourceTextarea.value.trim(), mode: 'heuristic' })
  })

  const buildMergedOptionPrompt = (summary, template) => {
    const cleanSummary = (summary || '').trim()
    const cleanTemplate = (template || '').trim()
    if (cleanSummary && cleanTemplate) {
      return `选项要点：${cleanSummary}\n追问目标：${cleanTemplate}`
    }
    return cleanSummary || cleanTemplate
  }

  const submitMultiOptions = async (openDispatchAfter) => {
    const picked = getValidCheckedRows()
    if (picked.length === 0) {
      showToast('请至少勾选并填写一个有效选项标题', true)
      return
    }
    multiBusy = true
    btnMultiCreate.disabled = true
    btnMultiCreateAndDispatch.disabled = true
    const tpl = templateInput.value.trim()

    try {
      await flushPendingNodePatch()
      const latestTreeBefore = state.trees.find((t) => t.id === tree.id) || tree
      const anchorSnapshot = captureViewportAnchor(latestTreeBefore, parentId, 'add')
      const res = await apiRequest('/api/nodes/add-batch', {
        body: {
          treeId: tree.id,
          parentId,
          items: picked.map((row) => ({
            role: normalizeRole(row.role, false),
            title: row.title.trim(),
            prompt: buildMergedOptionPrompt(row.summary, tpl),
            optionSplit: true
          }))
        }
      })

      const createdNodes = Array.isArray(res.nodes) ? res.nodes : []
      const createdIds = createdNodes.map((n) => n.id).filter(Boolean)
      const firstCreatedId = createdIds[0] || parentId

      highlightNewlyCreatedNodes(createdIds)
      state.drawerOpen = true
      // Unified with main viewport preservation (Item 382): never trigger autoFit reset,
      // compensate parent anti-jump and gently pan only as needed at current scale.
      applyServerState(res.state, {
        selectNodeId: firstCreatedId,
        viewportAdjust: anchorSnapshot
          ? {
              ...anchorSnapshot,
              explicitNewNodeIds: createdIds
            }
          : undefined
      })
      closeModal()

      if (state.prefs.viewMode === 'outline' && createdIds[0]) {
        window.requestAnimationFrame(() => {
          const rowEl = dom.outlineList?.querySelector(
            `.mv-outline-row[data-node-id="${CSS.escape(createdIds[0])}"]`
          )
          rowEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        })
      }

      const updatedTree = getActiveTree()
      const unlockedIds = Array.isArray(res.unlockedAncestorIds) ? res.unlockedAncestorIds : []
      const primaryUnlockedName =
        unlockedIds.length > 0 ? updatedTree?.nodes?.[unlockedIds[0]]?.title || parent.title : ''
      const unlockNotice =
        unlockedIds.length === 1
          ? `上级「${primaryUnlockedName}」已自动恢复为默认状态`
          : unlockedIds.length > 1
            ? `「${primaryUnlockedName}」等 ${unlockedIds.length} 个上级节点已自动恢复为默认状态`
            : ''
      if (openDispatchAfter && updatedTree && createdIds.length > 0) {
        showToast(
          unlockNotice
            ? `✨ 已创建 ${createdIds.length} 个子分叉，${unlockNotice}；请确认目标 Bot 后派发`
            : `✨ 已创建 ${createdIds.length} 个子分叉，请确认目标 Bot 后派发`
        )
        void openCreatedNodesDispatchModal(updatedTree, createdIds)
      } else {
        showToast(
          unlockNotice
            ? `✨ 已创建 ${createdIds.length} 个子分叉，${unlockNotice}`
            : `✨ 已在「${parent.title}」下创建 ${createdIds.length} 个待聊分叉（选中节点后可在右侧点击「🚀 派给 Bot」深聊）`
        )
      }
    } catch (err) {
      showToast(`批量创建子分叉失败：${err.message}`, true)
      multiBusy = false
      syncMultiControls()
    }
  }

  btnMultiCreate.addEventListener('click', () => void submitMultiOptions(false))
  btnMultiCreateAndDispatch.addEventListener('click', () => void submitMultiOptions(true))

  const submitSingle = async () => {
    const title = titleInput.value.trim()
    if (!title) {
      showToast('请输入分叉标题', true)
      return
    }
    btnAddSingle.disabled = true
    try {
      await flushPendingNodePatch()
      const latestTree = state.trees.find((t) => t.id === tree.id) || tree
      const anchorSnapshot = captureViewportAnchor(latestTree, parentId, 'add')
      const res = await apiRequest('/api/nodes/add', {
        body: {
          treeId: tree.id,
          parentId,
          role: selectedRole,
          title,
          prompt: promptInput.value.trim()
        }
      })
      state.drawerOpen = true
      applyServerState(res.state, {
        selectNodeId: res.node.id,
        viewportAdjust: anchorSnapshot
          ? {
              ...anchorSnapshot,
              explicitNewNodeIds: res.node?.id ? [res.node.id] : []
            }
          : undefined
      })
      closeModal()
      const unlockedIds = Array.isArray(res.unlockedAncestorIds) ? res.unlockedAncestorIds : []
      if (unlockedIds.length > 0) {
        const refreshedTree = getActiveTree()
        const primaryName = refreshedTree?.nodes?.[unlockedIds[0]]?.title || parent.title
        showToast(
          unlockedIds.length === 1
            ? `已新增子分叉，上级「${primaryName}」已自动恢复为默认状态`
            : `已新增子分叉，「${primaryName}」等 ${unlockedIds.length} 个上级节点已自动恢复为默认状态`
        )
      }
    } catch (err) {
      showToast(`添加分叉失败：${err.message}`, true)
      btnAddSingle.disabled = false
    }
  }

  btnAddSingle.addEventListener('click', () => void submitSingle())
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && activeMode === 'single') void submitSingle()
  })

  const switchMode = (nextMode) => {
    activeMode = nextMode === 'multi' ? 'multi' : 'single'
    const isMulti = activeMode === 'multi'
    tabSingle.classList.toggle('is-active', !isMulti)
    tabSingle.setAttribute('aria-selected', String(!isMulti))
    tabMulti.classList.toggle('is-active', isMulti)
    tabMulti.setAttribute('aria-selected', String(isMulti))

    singlePane.hidden = isMulti
    multiPane.hidden = !isMulti

    btnAddSingle.hidden = isMulti
    btnMultiCreate.hidden = !isMulti
    btnMultiCreateAndDispatch.hidden = !isMulti
    dom.modalDialog.classList.toggle('is-wide', isMulti)

    if (isMulti) {
      if (!multiLoadedOnce && !multiBusy) {
        void runOptionExtract({ mode: 'auto' })
      } else {
        syncMultiControls()
      }
    } else {
      window.requestAnimationFrame(() => titleInput.focus())
    }
  }

  tabSingle.addEventListener('click', () => switchMode('single'))
  tabMulti.addEventListener('click', () => switchMode('multi'))

  applyUnifiedRole('decision', false)
  openModal('新增子分叉', wrap, [
    btnCancel,
    btnAddSingle,
    btnMultiCreateAndDispatch,
    btnMultiCreate
  ])
  activeModalCleanup = () => {
    modalClosed = true
    extractSeq += 1
  }
  window.requestAnimationFrame(() => titleInput.focus())
}

async function openFixedNodesDispatchModal(latestTree, targetNodes, defaultBotName, options = {}) {
  const isSingle = targetNodes.length === 1
  const fixedNodeIds = targetNodes.map((n) => n.id)
  const fallbackBot = defaultBotName || latestTree.rootBotName
  const {
    wrap,
    followupNotice,
    botSelect,
    botHint,
    followupTextarea,
    refCountPill,
    refSearchInput,
    onlyChatCheckbox,
    btnSelectUpdatedRefs,
    btnExpandToggle,
    btnClearRefs,
    refChipsBar,
    refTreeBox,
    previewStats,
    previewBox,
    emptyGuardHint,
    primaryNode,
    isFollowUp,
    nextDispatchRound
  } = createDispatchModalElements(document, latestTree, targetNodes, fallbackBot, options)

  // Always start blank on every modal open (zero pre-selection)
  const selectedRefIds = []
  const collapsedIds = new Set()
  let searchQuery = ''
  let onlyWithChat = false
  let loadedBots = Array.isArray(state.botsCache) ? [...state.botsCache] : []
  let botsLoadedFromServer = false
  let botMissingBlocked = false
  let emptySendArmed = false
  let previewSeq = 0
  let previewDebounceTimer = null
  let modalClosed = false
  let lastExpandableIds = []
  let lastUpdatedSelectableIds = []

  const getCurrentTargetBot = () => (isFollowUp ? fallbackBot : botSelect.value || fallbackBot)
  const getFollowUpInstruction = () =>
    followupTextarea && typeof followupTextarea.value === 'string'
      ? followupTextarea.value.trim()
      : ''

  const defaultSendLabel = isFollowUp ? '🔁 发送到原会话' : '🚀 立即派发'

  const resetEmptySendGuard = () => {
    emptySendArmed = false
    if (emptyGuardHint) {
      emptyGuardHint.hidden = true
      emptyGuardHint.textContent = ''
    }
    if (!botMissingBlocked && btnSend && !btnSend.dataset.sending) {
      btnSend.textContent = defaultSendLabel
    }
  }

  const updateNoticeAndBotGuard = () => {
    const selectedName = getCurrentTargetBot()
    const botMeta =
      loadedBots.find((b) => b.name === selectedName) ||
      (isFollowUp && primaryNode?.botId
        ? loadedBots.find((b) => b.id === primaryNode.botId)
        : undefined)
    const agent = botMeta && typeof botMeta.agent === 'string' ? botMeta.agent.trim() : ''
    if (isNonCliReferenceBotAgent(agent)) {
      botHint.textContent = `💡 提示：该 Bot（${agent}）可能不支持自动命令行读取参考会话。`
      botHint.hidden = false
    } else {
      botHint.textContent = ''
      botHint.hidden = true
    }

    if (!isFollowUp || !followupNotice) {
      botMissingBlocked = false
      return
    }

    const notices = []
    const isMissingBot =
      botsLoadedFromServer && loadedBots.length > 0 && Boolean(selectedName) && !botMeta
    botMissingBlocked = isMissingBot

    if (isMissingBot) {
      notices.push({
        tone: 'danger',
        text: `❌ 原绑定 Bot「${selectedName}」已不存在或已改名，无法向原会话继续派发（已阻断，不会新开会话）。`
      })
    } else if (botMeta && botMeta.paused) {
      notices.push({
        tone: 'warn',
        text: `⏸️ 原会话所属 Bot「${botMeta.name}」当前处于暂停状态，消息送达后可能暂不会自动执行。`
      })
    }

    if (primaryNode.status === 'decided' || primaryNode.status === 'rejected') {
      const statusText = primaryNode.status === 'decided' ? '已锁定定案' : '已否决'
      notices.push({
        tone: 'unlock',
        text: `🔓 当前节点为「${statusText}」，发送后将自动解除本节点（及已锁定上级）的锁定状态，并切回「聊着呢」继续执行。`
      })
    } else if (primaryNode.status === 'chatting' || primaryNode.status === 'queued') {
      notices.push({
        tone: 'warn',
        text: '⏳ 原会话当前正在运行/排队中，本轮消息将排队在当前轮次之后执行。'
      })
    }

    followupNotice.innerHTML = ''
    followupNotice.hidden = notices.length === 0
    for (const item of notices) {
      const bar = document.createElement('div')
      bar.className = `mv-dispatch-notice is-${item.tone}`
      bar.textContent = item.text
      followupNotice.appendChild(bar)
    }

    if (btnSend && !btnSend.dataset.sending) {
      btnSend.disabled = botMissingBlocked
    }
  }

  const getToggleTargetIds = (expandableIds) => {
    const nonRoot = expandableIds.filter((id) => id !== latestTree.rootId)
    return nonRoot.length > 0 ? nonRoot : expandableIds
  }

  const syncRefHeaderAndChips = () => {
    const count = selectedRefIds.length
    refCountPill.textContent = `${count} / ${MAX_DISPATCH_REF_SESSIONS}`
    refCountPill.className =
      count >= MAX_DISPATCH_REF_SESSIONS
        ? 'mv-pill mv-dispatch-ref-count is-limit'
        : count > 0
          ? 'mv-pill mv-dispatch-ref-count is-active'
          : 'mv-pill mv-pill-muted mv-dispatch-ref-count'
    btnClearRefs.disabled = count === 0

    refChipsBar.innerHTML = ''
    refChipsBar.hidden = count === 0
    for (const refId of selectedRefIds) {
      const refNode = latestTree.nodes[refId]
      if (!refNode) continue
      const chip = document.createElement('span')
      chip.className = 'mv-ref-chip'
      chip.dataset.refNodeId = refId
      const chipText = document.createElement('span')
      chipText.className = 'mv-ref-chip-label'
      chipText.textContent = refNode.title
      chipText.title = refNode.title
      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'mv-ref-chip-remove'
      removeBtn.dataset.removeRefNodeId = refId
      removeBtn.textContent = '×'
      removeBtn.title = `移除参考会话「${refNode.title}」`
      removeBtn.setAttribute('aria-label', `移除参考会话 ${refNode.title}`)
      chip.append(chipText, removeBtn)
      refChipsBar.appendChild(chip)
    }
  }

  const syncRefTree = () => {
    const treeData = buildDispatchReferenceTreeRows(latestTree, {
      targetNodeIds: fixedNodeIds,
      query: searchQuery,
      onlyWithChat,
      collapsedIds,
      selectedIds: new Set(selectedRefIds),
      targetBotName: getCurrentTargetBot(),
      ...(isFollowUp
        ? {
            lastDispatchedAt: primaryNode?.dispatchedAt,
            prevRefNodeIds: primaryNode?.dispatchRefNodeIds
          }
        : {})
    })
    lastExpandableIds = treeData.expandableIds
    lastUpdatedSelectableIds = treeData.updatedSelectableIds || []
    renderDispatchReferenceTree(document, refTreeBox, treeData.rows, {
      selectedIds: new Set(selectedRefIds),
      totalSelectableCount: treeData.totalSelectableCount,
      query: searchQuery,
      onlyWithChat
    })

    if (btnSelectUpdatedRefs) {
      const remainingUpdated = lastUpdatedSelectableIds.filter((id) => !selectedRefIds.includes(id))
      if (lastUpdatedSelectableIds.length === 0) {
        btnSelectUpdatedRefs.textContent = '✨ 暂无新更新'
        btnSelectUpdatedRefs.disabled = true
      } else if (remainingUpdated.length === 0) {
        btnSelectUpdatedRefs.textContent = `✓ 已全选更新 (${lastUpdatedSelectableIds.length})`
        btnSelectUpdatedRefs.disabled = true
      } else {
        btnSelectUpdatedRefs.textContent = `✨ 一键勾选有更新 (${remainingUpdated.length})`
        btnSelectUpdatedRefs.disabled = selectedRefIds.length >= MAX_DISPATCH_REF_SESSIONS
      }
    }

    const toggleTargets = getToggleTargetIds(lastExpandableIds)
    const hasSearch = Boolean(searchQuery.trim())
    btnExpandToggle.disabled = toggleTargets.length === 0 || hasSearch
    const anyCollapsed =
      collapsedIds.has(latestTree.rootId) || toggleTargets.some((id) => collapsedIds.has(id))
    btnExpandToggle.textContent = anyCollapsed ? '全部展开' : '全部收起'
  }

  const updatePreview = async () => {
    const mySeq = ++previewSeq
    const refSnapshot = [...selectedRefIds]
    const targetBot = getCurrentTargetBot()
    const instructionSnapshot = getFollowUpInstruction()
    try {
      const p = await apiRequest('/api/dispatch/preview', {
        body: {
          treeId: latestTree.id,
          nodeId: primaryNode.id,
          targetBotName: targetBot,
          mode: isFollowUp ? 'followup' : 'initial',
          ...(refSnapshot.length > 0 ? { referenceNodeIds: refSnapshot } : {}),
          ...(isFollowUp && instructionSnapshot
            ? { followUpInstruction: instructionSnapshot }
            : {})
        }
      })
      if (modalClosed || mySeq !== previewSeq) return
      const fullPreview = `标题：${p.subject}\n\n${p.body}`
      previewBox.textContent = fullPreview
      previewStats.textContent = `${fullPreview.length} 字 · 附带 ${refSnapshot.length} 个会话`
    } catch (err) {
      if (modalClosed || mySeq !== previewSeq) return
      previewBox.textContent = `预览生成失败：${err.message}`
      previewStats.textContent = `0 字 · 附带 ${refSnapshot.length} 个会话`
    }
  }

  const schedulePreviewUpdate = (delayMs = 250) => {
    if (previewDebounceTimer !== null) {
      window.clearTimeout(previewDebounceTimer)
    }
    previewDebounceTimer = window.setTimeout(() => {
      previewDebounceTimer = null
      if (!modalClosed) void updatePreview()
    }, delayMs)
  }

  const toggleRefSelection = (refNodeId, desiredChecked, opts = {}) => {
    const existingIdx = selectedRefIds.indexOf(refNodeId)
    const shouldCheck = typeof desiredChecked === 'boolean' ? desiredChecked : existingIdx < 0

    if (!shouldCheck) {
      if (existingIdx >= 0) {
        selectedRefIds.splice(existingIdx, 1)
        resetEmptySendGuard()
        if (!opts.silent) {
          syncRefHeaderAndChips()
          syncRefTree()
          void updatePreview()
        }
      }
      return true
    }

    if (existingIdx >= 0) return true

    const refNode = latestTree.nodes[refNodeId]
    const rawChatId = getDispatchNodeEffectiveChatId(latestTree, refNode)
    if (!refNode || fixedNodeIds.includes(refNodeId) || !isValidDispatchChatId(rawChatId)) {
      if (!opts.silent) syncRefTree()
      return false
    }

    const cleanChatId = normalizeDispatchChatId(rawChatId)
    const duplicateNodeId = selectedRefIds.find((id) => {
      const n = latestTree.nodes[id]
      const cid = getDispatchNodeEffectiveChatId(latestTree, n)
      return isValidDispatchChatId(cid) && normalizeDispatchChatId(cid) === cleanChatId
    })
    if (duplicateNodeId) {
      if (!opts.silent) {
        const dupTitle = latestTree.nodes[duplicateNodeId]?.title || '已选节点'
        showToast(`该会话已通过「${dupTitle}」附带，无需重复选择`)
        syncRefTree()
      }
      return false
    }

    if (selectedRefIds.length >= MAX_DISPATCH_REF_SESSIONS) {
      if (!opts.silent) {
        showToast(`最多附带 ${MAX_DISPATCH_REF_SESSIONS} 个参考会话`, true)
        syncRefTree()
      }
      return false
    }

    selectedRefIds.push(refNodeId)
    resetEmptySendGuard()
    if (!opts.silent) {
      syncRefHeaderAndChips()
      syncRefTree()
      void updatePreview()
    }
    return true
  }

  refTreeBox.addEventListener('click', (e) => {
    const toggleBtn = e.target.closest?.('button.mv-ref-tree-toggle')
    if (toggleBtn) {
      e.stopPropagation()
      const toggleId = toggleBtn.dataset.toggleNodeId
      if (!toggleId) return
      if (collapsedIds.has(toggleId)) collapsedIds.delete(toggleId)
      else collapsedIds.add(toggleId)
      syncRefTree()
      return
    }

    if (e.target.closest?.('input.mv-ref-tree-checkbox')) {
      return
    }

    const row = e.target.closest?.('.mv-ref-tree-row')
    if (!row) return
    const refId = row.dataset.nodeId
    if (!refId) return
    const chk = row.querySelector('input.mv-ref-tree-checkbox')
    if (!chk || chk.disabled) return
    toggleRefSelection(refId, !chk.checked)
  })

  refTreeBox.addEventListener('change', (e) => {
    const chk = e.target.closest?.('input.mv-ref-tree-checkbox')
    if (!chk || chk.disabled) return
    const refId = chk.dataset.refNodeId
    if (!refId) return
    toggleRefSelection(refId, chk.checked)
  })

  refChipsBar.addEventListener('click', (e) => {
    const removeBtn = e.target.closest?.('button.mv-ref-chip-remove')
    if (!removeBtn) return
    const refId = removeBtn.dataset.removeRefNodeId
    if (refId) toggleRefSelection(refId, false)
  })

  refSearchInput.addEventListener('input', () => {
    searchQuery = refSearchInput.value || ''
    syncRefTree()
  })

  onlyChatCheckbox.addEventListener('change', () => {
    onlyWithChat = Boolean(onlyChatCheckbox.checked)
    syncRefTree()
  })

  if (btnSelectUpdatedRefs) {
    btnSelectUpdatedRefs.addEventListener('click', () => {
      let addedCount = 0
      let hitLimit = false
      for (const id of lastUpdatedSelectableIds) {
        if (selectedRefIds.includes(id)) continue
        if (selectedRefIds.length >= MAX_DISPATCH_REF_SESSIONS) {
          hitLimit = true
          break
        }
        if (toggleRefSelection(id, true, { silent: true })) {
          addedCount += 1
        }
      }
      if (addedCount > 0) {
        syncRefHeaderAndChips()
        syncRefTree()
        void updatePreview()
        showToast(
          hitLimit
            ? `已勾选 ${addedCount} 个有更新参考会话（已达上限 ${MAX_DISPATCH_REF_SESSIONS} 个）`
            : `已一键勾选 ${addedCount} 个有更新的参考会话`
        )
      } else if (hitLimit) {
        showToast(`最多附带 ${MAX_DISPATCH_REF_SESSIONS} 个参考会话`, true)
      }
    })
  }

  btnExpandToggle.addEventListener('click', () => {
    const toggleTargets = getToggleTargetIds(lastExpandableIds)
    if (toggleTargets.length === 0) return
    const anyCollapsed =
      collapsedIds.has(latestTree.rootId) || toggleTargets.some((id) => collapsedIds.has(id))
    if (anyCollapsed) {
      collapsedIds.clear()
    } else {
      for (const id of toggleTargets) {
        collapsedIds.add(id)
      }
    }
    syncRefTree()
  })

  btnClearRefs.addEventListener('click', () => {
    if (selectedRefIds.length === 0) return
    selectedRefIds.length = 0
    resetEmptySendGuard()
    syncRefHeaderAndChips()
    syncRefTree()
    void updatePreview()
  })

  if (followupTextarea) {
    followupTextarea.addEventListener('input', () => {
      resetEmptySendGuard()
      schedulePreviewUpdate(250)
    })
  }

  botSelect.addEventListener('change', () => {
    updateNoticeAndBotGuard()
    syncRefTree()
    void updatePreview()
  })

  const btnCancel = document.createElement('button')
  btnCancel.type = 'button'
  btnCancel.className = 'mv-btn mv-btn-subtle'
  btnCancel.textContent = '取消'
  btnCancel.addEventListener('click', closeModal)

  const btnSend = document.createElement('button')
  btnSend.type = 'button'
  btnSend.className = 'mv-btn mv-btn-primary'
  btnSend.textContent = defaultSendLabel
  btnSend.addEventListener('click', async () => {
    if (botMissingBlocked) {
      showToast(`原绑定 Bot「${getCurrentTargetBot()}」已不存在或已改名，无法继续派发`, true)
      return
    }

    const instruction = getFollowUpInstruction()
    if (isFollowUp && !instruction && selectedRefIds.length === 0 && !emptySendArmed) {
      emptySendArmed = true
      if (emptyGuardHint) {
        emptyGuardHint.textContent =
          '💡 未填写本轮追加要求且未勾选新参考会话：如确认仅按最新已锁定定论继续推进，请再次点击下方确认按钮。'
        emptyGuardHint.hidden = false
      }
      btnSend.textContent = '🔁 确认发送（无追加说明）'
      return
    }

    btnSend.dataset.sending = '1'
    btnSend.disabled = true
    btnSend.textContent = isFollowUp
      ? '⏳ 正在发送到原会话…'
      : fixedNodeIds.length > 1
        ? `⏳ 正在顺序派发 ${fixedNodeIds.length} 个子聊窗…`
        : '派发中…'
    try {
      const targetBot = getCurrentTargetBot()
      const attachedRefIds = sanitizeDispatchReferenceNodeIds(
        latestTree,
        fixedNodeIds,
        selectedRefIds
      )
      const payload = isSingle
        ? buildDispatchRequestPayload(latestTree, primaryNode.id, targetBot, attachedRefIds, {
            followUpInstruction: instruction
          })
        : {
            ok: true,
            body: {
              treeId: latestTree.id,
              nodeIds: fixedNodeIds,
              targetBotName: targetBot,
              ...(attachedRefIds.length > 0 ? { referenceNodeIds: attachedRefIds } : {})
            }
          }
      if (!payload.ok) {
        showToast(payload.message, true)
        delete btnSend.dataset.sending
        btnSend.disabled = botMissingBlocked
        btnSend.textContent = defaultSendLabel
        return
      }
      const res = await apiRequest('/api/dispatch', { body: payload.body })
      applyServerState(res.state)
      const okItems = res.results.filter((r) => r.ok)
      const okCount = okItems.length
      const failItems = res.results.filter((r) => !r.ok)
      closeModal()
      const refSuffix =
        attachedRefIds.length > 0 ? `（附带 ${attachedRefIds.length} 个参考会话）` : ''
      if (failItems.length === 0) {
        if (isFollowUp && isSingle) {
          const singleRes = okItems[0]
          const unlockedCount = Array.isArray(singleRes?.unlockedAncestorIds)
            ? singleRes.unlockedAncestorIds.length
            : 0
          const unlockSuffix =
            unlockedCount > 0 ? `，已自动解锁 ${unlockedCount} 个上级节点` : ''
          const roundLabel = singleRes?.dispatchCount || nextDispatchRound
          showToast(
            `🔁 已在原会话继续派发「${primaryNode.title}」（第 ${roundLabel} 轮）给「${singleRes?.botName || targetBot}」${refSuffix}${unlockSuffix}`
          )
        } else {
          showToast(
            isSingle
              ? `🚀 已派发「${primaryNode.title}」给「${targetBot}」${refSuffix}`
              : `🚀 已派发 ${okCount} 个子聊窗给「${targetBot}」${refSuffix}`
          )
        }
      } else if (isSingle) {
        showToast(`${isFollowUp ? '继续派发' : '派发'}失败：${failItems[0].error || '未知错误'}`, true)
      } else {
        showToast(`成功 ${okCount} 个，失败 ${failItems.length} 个：${failItems[0].error || ''}`, true)
      }
    } catch (err) {
      showToast(`${isFollowUp ? '继续派发' : '派发'}失败：${err.message}`, true)
      delete btnSend.dataset.sending
      btnSend.disabled = botMissingBlocked
      btnSend.textContent = defaultSendLabel
    }
  })

  openModal(
    isFollowUp
      ? '🔁 继续派发当前节点（原会话）'
      : isSingle
        ? '🚀 派发当前节点给 Bot'
        : '🚀 派发新建子分叉到独立 Bot 聊窗',
    wrap,
    [btnCancel, btnSend]
  )
  dom.modalDialog.classList.add('is-dispatch-wide')
  activeModalCleanup = () => {
    modalClosed = true
    previewSeq += 1
    if (previewDebounceTimer !== null) {
      window.clearTimeout(previewDebounceTimer)
      previewDebounceTimer = null
    }
  }

  syncRefHeaderAndChips()
  syncRefTree()
  updateNoticeAndBotGuard()
  void updatePreview()

  const bots = await ensureBotsLoaded()
  if (modalClosed) return
  loadedBots = Array.isArray(bots) ? bots : []
  botsLoadedFromServer = true
  if (loadedBots.length > 0) {
    if (isFollowUp) {
      const matchedBot =
        loadedBots.find((b) => b.name === fallbackBot) ||
        (primaryNode?.botId ? loadedBots.find((b) => b.id === primaryNode.botId) : undefined)
      botSelect.innerHTML = ''
      const opt = document.createElement('option')
      opt.value = matchedBot ? matchedBot.name : fallbackBot
      opt.textContent = matchedBot
        ? `${matchedBot.name}（原会话已锁定${matchedBot.paused ? ' · 已暂停' : ''}）`
        : `${fallbackBot}（已不存在或已改名）`
      opt.selected = true
      botSelect.appendChild(opt)
      botSelect.disabled = true
    } else {
      const preferredBot = loadedBots.some((b) => b.name === fallbackBot)
        ? fallbackBot
        : latestTree.rootBotName
      botSelect.innerHTML = ''
      for (const b of loadedBots) {
        const opt = document.createElement('option')
        opt.value = b.name
        opt.textContent = b.name === latestTree.rootBotName ? `${b.name}（主线默认）` : b.name
        if (b.name === preferredBot) opt.selected = true
        botSelect.appendChild(opt)
      }
    }
    updateNoticeAndBotGuard()
    syncRefTree()
    void updatePreview()
  }
}

async function openDispatchModal(tree, targetNodeId) {
  await flushPendingNodePatch()
  const latestTree = getActiveTree() || tree
  const effectiveNodeId = targetNodeId ?? getSelectedNode(latestTree)?.id
  const resolved = resolveDispatchTarget(latestTree, effectiveNodeId)
  if (!resolved.ok) {
    showToast(resolved.message)
    return
  }
  await openFixedNodesDispatchModal(latestTree, [resolved.node], resolved.defaultBotName, {
    mode: resolved.mode
  })
}

async function openCreatedNodesDispatchModal(tree, createdNodeIds) {
  await flushPendingNodePatch()
  const latestTree = getActiveTree() || tree
  const uniqueIds = Array.from(new Set((createdNodeIds || []).filter(Boolean)))
  if (uniqueIds.length <= 1) {
    return openDispatchModal(latestTree, uniqueIds[0])
  }
  const targets = uniqueIds
    .map((id) => resolveDispatchTarget(latestTree, id))
    .filter((r) => r.ok)
    .map((r) => r.node)
  if (targets.length === 0) {
    showToast('当前没有可派发的新建子分叉节点')
    return
  }
  const defaultBot =
    targets.length === 1
      ? (targets[0].botName && targets[0].botName.trim()) || latestTree.rootBotName
      : latestTree.rootBotName
  await openFixedNodesDispatchModal(latestTree, targets, defaultBot)
}

function openRenameTreeModal(tree) {
  const input = document.createElement('input')
  input.className = 'mv-input'
  input.value = tree.title

  const btnCancel = document.createElement('button')
  btnCancel.type = 'button'
  btnCancel.className = 'mv-btn mv-btn-subtle'
  btnCancel.textContent = '取消'
  btnCancel.addEventListener('click', closeModal)

  const submit = async () => {
    const next = input.value.trim()
    if (!next) return
    btnOk.disabled = true
    try {
      const res = await apiRequest('/api/trees/rename', {
        body: { treeId: tree.id, title: next }
      })
      applyServerState(res.state)
      closeModal()
      showToast('已重命名脉络')
    } catch (err) {
      showToast(`重命名失败：${err.message}`, true)
      btnOk.disabled = false
    }
  }

  const btnOk = document.createElement('button')
  btnOk.type = 'button'
  btnOk.className = 'mv-btn mv-btn-primary'
  btnOk.textContent = '保存名称'
  btnOk.addEventListener('click', () => void submit())
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void submit()
  })

  openModal('重命名脉络', input, [btnCancel, btnOk])
  window.requestAnimationFrame(() => {
    input.focus()
    input.select()
  })
}

function openConfirmDeleteTreeModal(tree) {
  const msg = document.createElement('div')
  msg.textContent = `确定要删除脉络「${tree.title}」吗？原 Bot 聊窗历史不会被删除。`

  const btnCancel = document.createElement('button')
  btnCancel.type = 'button'
  btnCancel.className = 'mv-btn mv-btn-subtle'
  btnCancel.textContent = '取消'
  btnCancel.addEventListener('click', closeModal)

  const btnDel = document.createElement('button')
  btnDel.type = 'button'
  btnDel.className = 'mv-btn mv-btn-danger'
  btnDel.style.borderColor = 'var(--mv-danger)'
  btnDel.textContent = '确认删除'
  btnDel.addEventListener('click', async () => {
    btnDel.disabled = true
    try {
      const res = await apiRequest('/api/trees/delete', { body: { treeId: tree.id } })
      applyServerState(res.state, { autoFit: true })
      closeModal()
      showToast('已删除该脉络')
    } catch (err) {
      showToast(`删除失败：${err.message}`, true)
      btnDel.disabled = false
    }
  })

  openModal('删除脉络', msg, [btnCancel, btnDel])
}

/* ==================== Live SSE Sync ==================== */

function connectSse() {
  if (eventSource) {
    try {
      eventSource.close()
    } catch {
      // ignore
    }
  }
  const url = authToken
    ? `/api/events?token=${encodeURIComponent(authToken)}`
    : '/api/events'
  const es = new EventSource(url)
  eventSource = es

  es.addEventListener('connected', (evt) => {
    dom.syncDot.classList.remove('is-offline')
    dom.syncText.textContent = '已实时同步'
    try {
      const payload = JSON.parse(evt.data)
      if (payload?.assetVersion) {
        checkServerAssetVersion(payload.assetVersion)
      }
    } catch {
      // ignore malformed connected event
    }
    void triggerOpportunisticRefresh()
  })

  es.addEventListener('state', (evt) => {
    try {
      const payload = JSON.parse(evt.data)
      applyServerState(payload)
    } catch {
      // ignore malformed event
    }
  })

  es.addEventListener('focusTree', (evt) => {
    try {
      const payload = JSON.parse(evt.data)
      if (payload.theme === 'dark' || payload.theme === 'light') {
        applyTheme(payload.theme, false)
      }
      if (payload.treeId && state.trees.some((t) => t.id === payload.treeId)) {
        const switched = state.activeTreeId !== payload.treeId
        state.activeTreeId = payload.treeId
        syncUrlActiveTree(payload.treeId)
        if (switched) {
          const target = state.trees.find((t) => t.id === payload.treeId)
          state.selectedNodeId = target?.rootId || null
          requestTreeAutoFit()
        }
        render()
        ensurePollingState()
        void triggerOpportunisticRefresh()
      }
    } catch {
      // ignore
    }
  })

  es.onerror = () => {
    dom.syncDot.classList.add('is-offline')
    dom.syncText.textContent = '等待重连…'
  }
}

/* ==================== Event Wiring ==================== */

function wireEvents() {
  const bump = () => {
    state.lastInteractionAt = Date.now()
  }
  window.addEventListener('pointerdown', bump, { passive: true })

  document.addEventListener('visibilitychange', () => {
    spaceHeld = false
    if (document.visibilityState !== 'visible') endCanvasPan()
    updateHandCursor()
    if (document.visibilityState === 'visible') {
      bump()
      void triggerOpportunisticRefresh()
    }
  })

  window.addEventListener('focus', () => {
    bump()
    void triggerOpportunisticRefresh()
  })

  window.addEventListener('keydown', (e) => {
    bump()
    if (e.isComposing) return
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k' && dom.modalBackdrop.hidden) {
      if (getActiveTree()) {
        e.preventDefault()
        openNodeLocator()
      }
      return
    }
    if (!dom.nodeLocatorBackdrop.hidden) {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeNodeLocator()
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault()
        nodeLocator.index = Math.max(0, Math.min(nodeLocator.results.length - 1, nodeLocator.index + (e.key === 'ArrowUp' ? -1 : 1)))
        updateNodeLocatorHighlight()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        const result = nodeLocator.results[nodeLocator.index]
        if (result) chooseLocatedNode(result.node.id)
      } else if (e.key === 'Tab') {
        e.preventDefault()
        dom.nodeLocatorInput.focus()
      }
      return
    }
    const navigationAllowed = canNavigateCanvas({
      viewMode: state.prefs.viewMode,
      target: e.target,
      modalOpen: !dom.modalBackdrop.hidden,
      menuOpen: state.contextMenuOpen || state.decisionMenuOpen || state.popoverOpen,
      locatorOpen: !dom.nodeLocatorBackdrop.hidden,
      dragging: dragReparent.phase !== 'idle' || canvas.panning
    })
    if (e.code === 'Space' && (spaceHeld || navigationAllowed) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      spaceHeld = true
      updateHandCursor()
      return
    }
    if (navigationAllowed && !e.ctrlKey && !e.metaKey && !e.altKey && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      const tree = getActiveTree()
      if (tree) {
        e.preventDefault()
        selectNodeInPlace(tree, getArrowNavigationTarget(tree, state.selectedNodeId, e.key), { focusCanvas: true, delayMs: 0 })
      }
      return
    }
    if (e.key === 'Escape') {
      if (dragReparent.phase === 'dragging') {
        e.preventDefault()
        cancelDragReparent(true)
        return
      }
      if (!dom.modalBackdrop.hidden) closeModal()
      else if (state.contextMenuOpen) closeNodeContextMenu()
      else if (state.decisionMenuOpen) closeDecisionMenu()
      else if (state.popoverOpen) {
        state.popoverOpen = false
        renderTreePopover()
      }
    }
  })

  window.addEventListener('keyup', (e) => {
    if (e.code !== 'Space') return
    if (spaceHeld) e.preventDefault()
    spaceHeld = false
    updateHandCursor()
  })

  dom.btnNodeLocator.addEventListener('click', openNodeLocator)
  dom.nodeLocatorInput.addEventListener('input', () => {
    renderNodeLocator(true)
    dom.nodeLocatorList.scrollTop = 0
  })
  dom.nodeLocatorBackdrop.addEventListener('pointerdown', (e) => {
    if (e.target === dom.nodeLocatorBackdrop) {
      e.preventDefault()
      closeNodeLocator()
    }
  })
  dom.btnCruise.addEventListener('click', () => {
    const tree = getActiveTree()
    const nextId = getNextCruiseTarget(getCruiseTargets(tree).nodeIds, state.selectedNodeId)
    if (tree && nextId) {
      blurInspectorInput()
      selectNodeInPlace(tree, nextId, { focusCanvas: true, delayMs: 0 })
    }
  })

  document.addEventListener('click', (e) => {
    if (
      state.popoverOpen &&
      !dom.treePopover.contains(e.target) &&
      !dom.btnTreePicker.contains(e.target)
    ) {
      state.popoverOpen = false
      renderTreePopover()
    }
    if (
      state.decisionMenuOpen &&
      !dom.inspDecisionMenu.contains(e.target) &&
      !dom.btnInspDecisionMore.contains(e.target)
    ) {
      closeDecisionMenu()
    }
    if (state.contextMenuOpen && !dom.nodeContextMenu.contains(e.target)) {
      closeNodeContextMenu()
    }
  })

  window.addEventListener('resize', () => {
    closeNodeContextMenu()
    closeDecisionMenu()
  })

  dom.outlineView.addEventListener(
    'scroll',
    () => {
      if (state.contextMenuOpen) closeNodeContextMenu()
    },
    { passive: true }
  )

  // Toolbar
  dom.btnTreePicker.addEventListener('click', () => {
    state.popoverOpen = !state.popoverOpen
    renderTreePopover()
    if (state.popoverOpen) {
      window.requestAnimationFrame(() => dom.popoverSearchInput.focus())
    }
  })
  dom.popoverSearchInput.addEventListener('input', () => {
    state.searchQuery = dom.popoverSearchInput.value
    renderTreePopover()
  })
  dom.btnPopoverClear.addEventListener('click', () => {
    state.searchQuery = ''
    dom.popoverSearchInput.value = ''
    renderTreePopover()
  })
  dom.btnNewTree.addEventListener('click', () => void openNewTreeModal())
  dom.btnEmptyNew.addEventListener('click', () => void openNewTreeModal())
  dom.btnEmptyDemo.addEventListener('click', async () => {
    try {
      const res = await apiRequest('/api/trees/demo', { body: {} })
      applyServerState(res.state, { autoFit: true })
      showToast('已加载示例决策脉络')
    } catch (err) {
      showToast(`加载示例失败：${err.message}`, true)
    }
  })

  const switchView = async (mode) => {
    spaceHeld = false
    endCanvasPan()
    updateHandCursor()
    state.prefs.viewMode = mode
    if (
      mode === 'mindmap' &&
      shouldAutoFitOnSwitchToMindmap({
        activeTreeId: state.activeTreeId,
        viewportInitializedTreeId
      })
    ) {
      needsAutoFit = true
    }
    render()
    try {
      await apiRequest('/api/prefs', { body: { viewMode: mode } })
    } catch {
      // non-fatal
    }
  }
  dom.btnViewMindmap.addEventListener('click', () => void switchView('mindmap'))
  dom.btnViewOutline.addEventListener('click', () => void switchView('outline'))
  dom.btnRefresh.addEventListener('click', () => void handleRefresh(false))

  dom.btnTheme.addEventListener('click', () => {
    const next = document.documentElement.classList.contains('dark') ? 'light' : 'dark'
    applyTheme(next, true)
  })

  dom.btnToggleDrawer.addEventListener('click', () => {
    state.drawerOpen = !state.drawerOpen
    render()
  })
  dom.btnDrawerCollapse.addEventListener('click', () => {
    state.drawerOpen = false
    render()
  })

  // Canvas Pan & Zoom + Node Reparent Drag
  dom.mindmapViewport.addEventListener('pointerdown', (e) => {
    // Hand/middle-button takes priority even over buttons inside a card.
    if (shouldStartHandPan({ button: e.button, spaceHeld }) && dragReparent.phase === 'idle' && !canvas.panning) {
      blurInspectorInput()
      beginCanvasPan(e, true)
      return
    }
    if (e.button !== 0 || canvas.panning || dragReparent.phase !== 'idle') return
    blurInspectorInput()
    if (state.contextMenuOpen && !dom.nodeContextMenu.contains(e.target)) closeNodeContextMenu()
    if (e.target.closest('button, input, select, textarea, a, label')) return
    const cardEl = e.target.closest('.mv-node-card[data-node-id]')
    if (cardEl && !cardEl.classList.contains('is-root')) {
      startPendingDragReparent(e, 'mindmap', cardEl)
      return
    }
    beginCanvasPan(e)
  })

  const suppressHandClick = (e) => {
    if (spaceHeld || (canvas.panning && canvas.handPan) || Date.now() < canvas.suppressClickUntil) {
      e.preventDefault()
      e.stopImmediatePropagation()
    }
  }
  dom.mindmapViewport.addEventListener('click', suppressHandClick, true)
  dom.mindmapViewport.addEventListener('dblclick', suppressHandClick, true)
  dom.mindmapViewport.addEventListener('auxclick', (e) => {
    if (e.button === 1) e.preventDefault()
  })

  dom.outlineList.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    if (e.target.closest('button, input, select, textarea, a, label')) return
    const rowEl = e.target.closest('.mv-outline-row[data-node-id]')
    if (rowEl && !rowEl.classList.contains('is-root')) {
      startPendingDragReparent(e, 'outline', rowEl)
    }
  })

  // Double-click child node card/row -> jump directly to its original Bot chat
  dom.mindmapNodes.addEventListener('dblclick', (e) => {
    handleNodeElementDblClick(e, '.mv-node-card[data-node-id]')
  })
  dom.outlineList.addEventListener('dblclick', (e) => {
    handleNodeElementDblClick(e, '.mv-outline-row[data-node-id]')
  })

  document.addEventListener('selectstart', (e) => {
    if (dragReparent.phase !== 'idle') e.preventDefault()
  })

  document.addEventListener('dragstart', (e) => {
    if (dragReparent.phase !== 'idle') e.preventDefault()
  })

  window.addEventListener('pointermove', (e) => {
    if (dragReparent.phase !== 'idle') {
      updateDragReparent(e)
      return
    }
    if (!canvas.panning || e.pointerId !== canvas.pointerId) return
    const dx = e.clientX - canvas.startClientX
    const dy = e.clientY - canvas.startClientY
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) canvas.moved = true
    canvas.x = canvas.startX + dx
    canvas.y = canvas.startY + dy
    applyCanvasTransform()
  })

  window.addEventListener('pointerup', (e) => {
    if (dragReparent.phase !== 'idle') {
      finishDragReparent(e)
      return
    }
    if (e.pointerId === canvas.pointerId) endCanvasPan()
  })

  window.addEventListener('pointercancel', (e) => {
    if (dragReparent.phase !== 'idle' && e.pointerId === dragReparent.pointerId) cancelDragReparent(false)
    if (e.pointerId === canvas.pointerId) endCanvasPan()
  })
  dom.mindmapViewport.addEventListener('lostpointercapture', (e) => {
    if (e.pointerId === canvas.pointerId) endCanvasPan()
  })

  window.addEventListener('blur', () => {
    spaceHeld = false
    endCanvasPan()
    updateHandCursor()
    if (dragReparent.phase !== 'idle') cancelDragReparent(false)
  })

  dom.mindmapViewport.addEventListener(
    'wheel',
    (e) => {
      if (state.prefs.viewMode !== 'mindmap' || !dom.nodeLocatorBackdrop.hidden || !dom.modalBackdrop.hidden) return
      e.preventDefault()
      takeManualCanvasControl()
      if (state.contextMenuOpen) closeNodeContextMenu()
      const rect = dom.mindmapViewport.getBoundingClientRect()
      const next = computeCanvasWheelViewport({
        ...canvas,
        event: { deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey },
        viewportHeight: dom.mindmapViewport.clientHeight,
        anchorX: e.clientX - rect.left,
        anchorY: e.clientY - rect.top
      })
      if (canvas.panning) {
        canvas.startX += next.x - canvas.x
        canvas.startY += next.y - canvas.y
      }
      Object.assign(canvas, next)
      applyCanvasTransform()
      if (dragReparent.phase === 'dragging' && dragReparent.viewMode === 'mindmap') {
        updateDragReparent({ pointerId: dragReparent.pointerId, clientX: dragReparent.lastClientX, clientY: dragReparent.lastClientY })
      }
    },
    { passive: false }
  )

  dom.btnZoomIn.addEventListener('click', () => {
    cancelCanvasPanAnimation()
    canvas.scale = Number(Math.min(2, canvas.scale + 0.12).toFixed(2))
    userAdjustedViewport = true
    if (state.activeTreeId) viewportInitializedTreeId = state.activeTreeId
    applyCanvasTransform()
  })
  dom.btnZoomOut.addEventListener('click', () => {
    cancelCanvasPanAnimation()
    canvas.scale = Number(Math.max(0.35, canvas.scale - 0.12).toFixed(2))
    userAdjustedViewport = true
    if (state.activeTreeId) viewportInitializedTreeId = state.activeTreeId
    applyCanvasTransform()
  })
  dom.btnZoom100.addEventListener('click', () => {
    cancelCanvasPanAnimation()
    canvas.scale = 1
    userAdjustedViewport = true
    if (state.activeTreeId) viewportInitializedTreeId = state.activeTreeId
    applyCanvasTransform()
  })
  dom.btnZoomFit.addEventListener('click', () => {
    if (fitMindMapToViewport({ manual: true })) {
      needsAutoFit = false
      pendingViewportAdjust = null
    }
  })

  // Ensure initial auto-fit runs once after stylesheets & layout settle if viewport was 0-sized before
  window.addEventListener('load', () => {
    if (
      shouldAutoFitViewportOnResize({
        viewMode: state.prefs.viewMode,
        activeTreeId: state.activeTreeId,
        viewportInitializedTreeId,
        userAdjustedViewport,
        viewportWidth: dom.mindmapViewport.clientWidth,
        viewportHeight: dom.mindmapViewport.clientHeight
      })
    ) {
      if (fitMindMapToViewport()) {
        needsAutoFit = false
        pendingViewportAdjust = null
      }
    }
  })

  if (typeof ResizeObserver !== 'undefined') {
    let resizeRaf = null
    const ro = new ResizeObserver(() => {
      if (
        !shouldAutoFitViewportOnResize({
          viewMode: state.prefs.viewMode,
          activeTreeId: state.activeTreeId,
          viewportInitializedTreeId,
          userAdjustedViewport,
          viewportWidth: dom.mindmapViewport.clientWidth,
          viewportHeight: dom.mindmapViewport.clientHeight
        })
      ) {
        return
      }
      if (resizeRaf !== null) window.cancelAnimationFrame(resizeRaf)
      resizeRaf = window.requestAnimationFrame(() => {
        resizeRaf = null
        if (
          shouldAutoFitViewportOnResize({
            viewMode: state.prefs.viewMode,
            activeTreeId: state.activeTreeId,
            viewportInitializedTreeId,
            userAdjustedViewport,
            viewportWidth: dom.mindmapViewport.clientWidth,
            viewportHeight: dom.mindmapViewport.clientHeight
          })
        ) {
          if (fitMindMapToViewport()) {
            needsAutoFit = false
            pendingViewportAdjust = null
          }
        }
      })
    })
    ro.observe(dom.mindmapViewport)
  }

  // Right Inspector Live Edits & Actions
  dom.btnInspJump.addEventListener('click', () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (tree && node) void handleOpenNodeChat(tree, node.id)
  })
  dom.btnInspDispatch.addEventListener('click', () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (tree && node) void openDispatchModal(tree, node.id)
  })

  dom.inspTitle.addEventListener('input', () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (!tree || !node) return
    node.title = dom.inspTitle.value
    if (node.id === tree.rootId && dom.inspTitle.value.trim()) {
      tree.title = dom.inspTitle.value.trim()
      dom.activeTreeTitle.textContent = tree.title
    }
    const cardTitle = dom.mindmapNodes.querySelector(
      `.mv-node-card[data-node-id="${CSS.escape(node.id)}"] .mv-node-title`
    )
    if (cardTitle) cardTitle.textContent = node.title
    queueNodePatch(tree.id, node.id, { title: dom.inspTitle.value })
  })

  dom.inspRole.addEventListener('change', async () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (!tree || !node || node.id === tree.rootId) return
    try {
      const res = await apiRequest('/api/nodes/update', {
        body: { treeId: tree.id, nodeId: node.id, patch: { role: dom.inspRole.value } }
      })
      applyServerState(res.state)
    } catch (err) {
      showToast(`更新类型失败：${err.message}`, true)
    }
  })

  dom.inspParent.addEventListener('change', async () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    const nextParentId = dom.inspParent.value
    if (!tree || !node || node.id === tree.rootId || !nextParentId) return
    await handleReparentNode(tree.id, node.id, nextParentId)
  })

  dom.inspPrompt.addEventListener('input', () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (!tree || !node || node.id === tree.rootId) return
    node.prompt = dom.inspPrompt.value
    queueNodePatch(tree.id, node.id, { prompt: dom.inspPrompt.value })
  })

  dom.inspConclusion.addEventListener('input', () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (!tree || !node) return
    node.conclusion = dom.inspConclusion.value
    syncConclusionMetaUi(dom.inspConclusion.value)
    queueNodePatch(tree.id, node.id, { conclusion: dom.inspConclusion.value })
  })

  dom.inspRejectReason.addEventListener('input', () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (!tree || !node) return
    node.rejectReason = dom.inspRejectReason.value
    queueNodePatch(tree.id, node.id, { rejectReason: dom.inspRejectReason.value })
  })

  dom.btnInspDistill.addEventListener('click', () => void handleDistillConclusion())
  dom.btnInspPendingAccept.addEventListener('click', () => void handlePendingConclusionAction('accept'))
  dom.btnInspPendingDismiss.addEventListener('click', () => void handlePendingConclusionAction('dismiss'))

  dom.btnInspDecide.addEventListener('click', async () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (!tree || !node || node.id === tree.rootId || state.decisionActionBusy) return
    if (node.status === 'decided') {
      await handleResetNodeStatus(tree, node.id)
      return
    }
    const finalizeCheck = validateNodeCanFinalizeLocal(tree, node.id, 'decide')
    if (!finalizeCheck.allowed) {
      closeDecisionMenu()
      showToast(finalizeCheck.message, true)
      return
    }
    const wasQueued = node.status === 'queued'
    state.decisionActionBusy = true
    closeDecisionMenu()
    await flushPendingNodePatch()
    try {
      const res = await apiRequest('/api/nodes/decide', {
        body: {
          treeId: tree.id,
          nodeId: node.id,
          conclusion: dom.inspConclusion.value,
          closeChildChat: Boolean(state.prefs.closeChildChatOnDecide)
        }
      })
      applyServerState(res.state)
      const cascadeHint = hasUnlockedAncestorLocal(getActiveTree() || tree, node.id)
        ? '，将自动更新上级结论'
        : ''
      const baseMsg = formatFinalizeCloseToast(
        `🟢 已锁定「${node.title}」定论${cascadeHint}`,
        res.closeResult
      )
      showToast(
        wasQueued
          ? `${baseMsg}；不会自动取消 Orca 后台定时接力，如需取消请到自动化列表处理`
          : baseMsg,
        false,
        wasQueued ? 4800 : undefined
      )
    } catch (err) {
      if (err && err.code === 'INCOMPLETE_CHILDREN') {
        showToast(err.message, true)
      } else {
        showToast(`锁定定论失败：${err.message}`, true)
      }
    } finally {
      state.decisionActionBusy = false
    }
  })

  dom.btnInspReject.addEventListener('click', async () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (!tree || !node || node.id === tree.rootId || state.decisionActionBusy) return
    if (node.status === 'rejected') {
      await handleResetNodeStatus(tree, node.id)
      return
    }
    const finalizeCheck = validateNodeCanFinalizeLocal(tree, node.id, 'reject')
    if (!finalizeCheck.allowed) {
      closeDecisionMenu()
      showToast(finalizeCheck.message, true)
      return
    }
    const wasQueued = node.status === 'queued'
    state.decisionActionBusy = true
    closeDecisionMenu()
    await flushPendingNodePatch()
    try {
      const res = await apiRequest('/api/nodes/reject', {
        body: {
          treeId: tree.id,
          nodeId: node.id,
          rejectReason: dom.inspRejectReason.value || '暂不采用',
          closeChildChat: Boolean(state.prefs.closeChildChatOnDecide)
        }
      })
      applyServerState(res.state)
      const cascadeHint = hasUnlockedAncestorLocal(getActiveTree() || tree, node.id)
        ? '，将自动更新上级结论'
        : ''
      const baseMsg = formatFinalizeCloseToast(
        `⚫ 已标记否决「${node.title}」${cascadeHint}`,
        res.closeResult
      )
      showToast(
        wasQueued
          ? `${baseMsg}；不会自动取消 Orca 后台定时接力，如需取消请到自动化列表处理`
          : baseMsg,
        false,
        wasQueued ? 4800 : undefined
      )
    } catch (err) {
      if (err && err.code === 'INCOMPLETE_CHILDREN') {
        showToast(err.message, true)
      } else {
        showToast(`否决失败：${err.message}`, true)
      }
    } finally {
      state.decisionActionBusy = false
    }
  })

  dom.btnInspDecisionMore.addEventListener('click', (e) => {
    e.stopPropagation()
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (!tree || !node || node.id === tree.rootId) return
    closeNodeContextMenu()
    if (state.popoverOpen) {
      state.popoverOpen = false
      renderTreePopover()
    }
    state.decisionMenuOpen = !state.decisionMenuOpen
    renderDecisionMenu(tree, node)
  })

  dom.btnInspResetStatus.addEventListener('click', (e) => {
    e.stopPropagation()
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (!tree || !node || node.id === tree.rootId) return
    if (node.status !== 'decided' && node.status !== 'rejected') return
    void handleResetNodeStatus(tree, node.id)
  })

  dom.chkCloseOnDecide.addEventListener('change', async () => {
    state.prefs.closeChildChatOnDecide = dom.chkCloseOnDecide.checked
    try {
      const res = await apiRequest('/api/prefs', {
        body: { closeChildChatOnDecide: dom.chkCloseOnDecide.checked }
      })
      if (res && Array.isArray(res.trees)) {
        applyServerState(res)
      }
    } catch {
      // non-fatal
    }
  })

  dom.btnInspAddChild.addEventListener('click', () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (tree && node) openAddChildModal(tree, node.id)
  })

  dom.btnInspDelete.addEventListener('click', async () => {
    const tree = getActiveTree()
    const node = getSelectedNode(tree)
    if (!tree || !node || node.id === tree.rootId) return
    const parentId = node.parentId || tree.rootId
    const anchorSnapshot = captureViewportAnchor(tree, parentId, 'delete')
    try {
      const res = await apiRequest('/api/nodes/delete', {
        body: { treeId: tree.id, nodeId: node.id }
      })
      applyServerState(res.state, {
        selectNodeId: parentId,
        viewportAdjust: anchorSnapshot || undefined
      })
      showToast(`已删除「${node.title}」`)
    } catch (err) {
      showToast(`删除失败：${err.message}`, true)
    }
  })

  dom.modalBackdrop.addEventListener('click', (e) => {
    if (e.target === dom.modalBackdrop) closeModal()
  })
}

async function init() {
  initTheme()
  wireEvents()

  try {
    const initial = await apiRequest('/api/state')
    applyServerState(initial, { forceTreeId: initialTreeParam || undefined, autoFit: true })
    void triggerOpportunisticRefresh(0)
  } catch (err) {
    showToast(`加载脉络数据失败：${err.message}`, true)
  }

  connectSse()
}

if (IS_BROWSER) {
  void init()
}
