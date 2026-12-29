import type { MindNode, MindTree } from '../core/types.ts'

export interface NavigationNode {
  id: string
  parentId: string | null
  childrenOrder: string[]
  title?: string
  status?: string
  conclusion?: string
  lastSaid?: string
}

export interface NavigationTree {
  rootId: string
  nodes: Record<string, NavigationNode>
}

export interface CanvasWheelEvent {
  deltaX?: number
  deltaY?: number
  deltaMode?: number
  shiftKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
}

export function normalizeCanvasWheel(event: CanvasWheelEvent, viewportHeight: number): { dx: number; dy: number }
export function computeCanvasWheelViewport(input: {
  x: number; y: number; scale: number; event: CanvasWheelEvent; viewportHeight: number; anchorX: number; anchorY: number
}): { x: number; y: number; scale: number }
export function isCanvasInputTarget(target: unknown): boolean
export function canNavigateCanvas(input: {
  viewMode: string; target: unknown; modalOpen?: boolean; menuOpen?: boolean; locatorOpen?: boolean; dragging?: boolean
}): boolean
export function shouldStartHandPan(input: { button: number; spaceHeld: boolean }): boolean
export function getArrowNavigationTarget(tree: NavigationTree | null, selectedId: string | null, key: string): string | null
export function getCruiseTargets(tree: NavigationTree | null): { status: string | null; nodeIds: string[] }
export function getNextCruiseTarget(nodeIds: string[], selectedId: string | null): string | null
export function searchCurrentTreeNodes(tree: NavigationTree | null, query?: string): {
  node: NavigationNode; depth: number; path: string; snippet: string
}[]

export const VIEWPORT_PAN_MARGIN_PX: number
export const VIEWPORT_PAN_DURATION_MS: number
export const NODE_FOCUS_MIN_READABLE_SCALE: number
export const NODE_FOCUS_PREFERRED_SCALE: number
export const NODE_FOCUS_MAX_COMFORT_SCALE: number
export const NODE_FOCUS_CONVERGE_SCALE: number
export const NODE_FOCUS_DURATION_MS: number
export const NODE_FOCUS_DBLCLICK_DELAY_MS: number
export const NODE_FOCUS_CONTEXT_PADDING_PX: number

export interface AxisPanInput {
  unionMin: number
  unionMax: number
  primaryMin: number
  primaryMax: number
  currentOffset: number
  scale: number
  safeStart: number
  safeEnd: number
}

export interface NodeRect {
  id?: string
  x: number
  y: number
  w: number
  h: number
}

export interface ViewportAdjustmentInput {
  canvasX: number
  canvasY: number
  scale: number
  viewportWidth: number
  viewportHeight: number
  prevAnchorPos?: { x: number; y: number } | null
  nextAnchorPos?: { x: number; y: number } | null
  newNodeRects?: NodeRect[]
  mode?: 'add' | 'delete'
  margin?: number
}

export interface ViewportAdjustmentResult {
  compensatedX: number
  compensatedY: number
  targetX: number
  targetY: number
  scale: number
  panX: number
  panY: number
  shouldAnimate: boolean
}

export function computeMinimalAxisPan(input: AxisPanInput): number

export function resolveAddedNodeIds(input: {
  prevNodeIds: Iterable<string>
  currentNodeIds: Iterable<string>
  explicitNewNodeIds?: Iterable<string>
}): string[]

export function computeViewportAdjustment(input: ViewportAdjustmentInput): ViewportAdjustmentResult

export function shouldAutoFitViewportOnResize(input: {
  viewMode: string
  activeTreeId: string | null
  viewportInitializedTreeId: string | null
  userAdjustedViewport: boolean
  viewportWidth: number
  viewportHeight: number
}): boolean

export function shouldAutoFitOnSwitchToMindmap(input: {
  activeTreeId: string | null
  viewportInitializedTreeId: string | null
}): boolean

export interface NodeFocusViewportInput {
  canvasX: number
  canvasY: number
  scale: number
  viewportWidth: number
  viewportHeight: number
  rightOcclusionPx?: number
  nodeRect: NodeRect
  parentRect?: NodeRect | null
  childRects?: NodeRect[]
  minReadableScale?: number
  preferredScale?: number
  maxComfortScale?: number
  convergeScale?: number
  contextPadding?: number
}

export interface NodeFocusViewportResult {
  targetX: number
  targetY: number
  targetScale: number
  effectiveWidth: number
  effectiveHeight: number
  anchorX: number
  anchorY: number
  shouldAnimate: boolean
  scaleChanged: boolean
}

export function computeNodeFocusViewport(input: NodeFocusViewportInput): NodeFocusViewportResult

export const MAX_DISPATCH_REF_SESSIONS: number

export function normalizeDispatchChatId(raw: unknown): string
export function isValidDispatchChatId(raw: unknown): boolean
export function isNonCliReferenceBotAgent(agent: unknown): boolean
export function getDispatchNodeEffectiveChatId(tree: MindTree | null | undefined, node: MindNode | null | undefined): string

export interface DispatchReferenceTreeRow {
  node: MindNode
  isRoot: boolean
  depth: number
  title: string
  path: string
  botName: string
  chatId: string
  hasValidChat: boolean
  isTarget: boolean
  selectable: boolean
  wasPreviouslySelected: boolean
  isUpdatedSinceLastDispatch: boolean
  hasConclusion: boolean
  chatClosed: boolean
  isCrossBot: boolean
  hasVisibleChildren: boolean
  isExpanded: boolean
  matchedSelf: boolean
  isAncestorContextOnly: boolean
}

export interface DispatchReferenceTreeResult {
  rows: DispatchReferenceTreeRow[]
  totalSelectableCount: number
  expandableIds: string[]
  updatedSelectableIds: string[]
}

export function buildDispatchReferenceTreeRows(
  tree: MindTree | null | undefined,
  options?: {
    targetNodeIds?: string[]
    query?: string
    onlyWithChat?: boolean
    collapsedIds?: Set<string> | string[]
    selectedIds?: Set<string> | string[]
    targetBotName?: string
    lastDispatchedAt?: number
    prevRefNodeIds?: Set<string> | string[]
  }
): DispatchReferenceTreeResult

export function sanitizeDispatchReferenceNodeIds(
  tree: MindTree | null | undefined,
  excludeNodeIds: string | string[],
  referenceNodeIds?: string[]
): string[]

export type DispatchTargetResolution =
  | {
      ok: true
      mode: 'initial' | 'followup'
      node: MindNode
      nodeIds: [string]
      defaultBotName: string
      isTerminal: boolean
      isBusy: boolean
      chatClosed: boolean
      dispatchRound: number
    }
  | {
      ok: false
      reason: 'missing' | 'root' | 'decided' | 'rejected'
      message: string
      node?: MindNode
    }

export type DispatchRequestPayloadResult =
  | {
      ok: true
      mode: 'initial' | 'followup'
      node: MindNode
      body: {
        treeId: string
        nodeIds: [string]
        targetBotName: string
        referenceNodeIds?: string[]
        followUpInstruction?: string
      }
    }
  | {
      ok: false
      reason: 'missing' | 'root' | 'decided' | 'rejected'
      message: string
      node?: MindNode
    }

export function resolveDispatchTarget(
  tree: MindTree | null | undefined,
  targetNodeId: string | null | undefined
): DispatchTargetResolution

export function buildDispatchRequestPayload(
  tree: MindTree | null | undefined,
  targetNodeId: string | null | undefined,
  targetBotName?: string,
  referenceNodeIds?: string[],
  options?: { followUpInstruction?: string }
): DispatchRequestPayloadResult

export interface DispatchModalDocElementLike {
  tagName?: string
  className: string
  innerHTML: string
  textContent: string | null
  style: Record<string, string>
  dataset: Record<string, string>
  value?: string
  type?: string
  rows?: number
  hidden?: boolean
  disabled?: boolean
  checked?: boolean
  placeholder?: string
  autocomplete?: string
  title?: string
  setAttribute?: (name: string, value: string) => void
  append(...nodes: DispatchModalDocElementLike[]): void
  appendChild(node: DispatchModalDocElementLike): DispatchModalDocElementLike
}

export interface DispatchModalDocumentLike {
  createElement(tag: string): DispatchModalDocElementLike
}

export function renderDispatchReferenceTree(
  doc: DispatchModalDocumentLike,
  container: DispatchModalDocElementLike,
  rows: DispatchReferenceTreeRow[],
  options?: {
    selectedIds?: Set<string> | string[]
    totalSelectableCount?: number
    query?: string
    onlyWithChat?: boolean
  }
): void

export function createDispatchModalElements(
  doc: DispatchModalDocumentLike,
  tree: MindTree,
  targetNodes: MindNode[],
  defaultBotName?: string,
  options?: { mode?: 'initial' | 'followup' }
): {
  wrap: DispatchModalDocElementLike
  leftCol: DispatchModalDocElementLike
  rightCol: DispatchModalDocElementLike
  followupNotice: DispatchModalDocElementLike
  targetField: DispatchModalDocElementLike
  botField: DispatchModalDocElementLike
  botSelect: DispatchModalDocElementLike
  botHint: DispatchModalDocElementLike
  followupField: DispatchModalDocElementLike | null
  followupTextarea: DispatchModalDocElementLike | null
  refPanel: DispatchModalDocElementLike
  refCountPill: DispatchModalDocElementLike
  refSearchInput: DispatchModalDocElementLike
  onlyChatCheckbox: DispatchModalDocElementLike
  btnSelectUpdatedRefs: DispatchModalDocElementLike | null
  btnExpandToggle: DispatchModalDocElementLike
  btnClearRefs: DispatchModalDocElementLike
  refChipsBar: DispatchModalDocElementLike
  refTreeBox: DispatchModalDocElementLike
  previewField: DispatchModalDocElementLike
  previewStats: DispatchModalDocElementLike
  previewBox: DispatchModalDocElementLike
  emptyGuardHint: DispatchModalDocElementLike
  primaryNode: MindNode
  isFollowUp: boolean
  nextDispatchRound: number
}

export interface FinalizeCloseResultLike {
  closed: boolean
  alreadyClosed?: boolean
  refused?: boolean
  reason?: string
}

export function formatFinalizeCloseToast(
  baseText: string,
  closeResult?: FinalizeCloseResultLike | null
): string
