import type { JsonValue } from 'orca/host'
import { buildDemoTrees } from './core/sample.ts'
import { createTree, getSyncableNodes, normalizeTreeRoles, renameTree, searchTrees } from './core/tree.ts'
import { formatReplyPreviewInline } from './mainview/replyPreview.js'
import {
  normalizeAiAssistBackend,
  normalizeUserPrefs,
  type BotChatInfo,
  type BotInfo,
  type MindTree,
  type MindTreeSettings,
  type UserPrefs
} from './core/types.ts'
import './protocol.ts'

const STORAGE_KEY = 'mindtree.state.v1'

interface SidebarState {
  trees: MindTree[]
  prefs: UserPrefs
  settings: MindTreeSettings
  activeTreeId: string | null
  searchQuery: string
  botsCache: BotInfo[]
  mainViewConnected: number
  openingMainView: boolean
}

const state: SidebarState = {
  trees: [],
  prefs: {
    viewMode: 'mindmap',
    closeChildChatOnDecide: true,
    autoCloseDefaultMigrated: true
  },
  settings: {
    closeChildChatOnDecide: true,
    enableLocalAiAssist: true,
    aiAssistBackend: 'auto'
  },
  activeTreeId: null,
  searchQuery: '',
  botsCache: [],
  mainViewConnected: 0,
  openingMainView: false
}

let toastTimer: number | null = null
let keepaliveTimer: number | null = null
let sidebarSyncTimer: number | null = null
let sidebarSyncIntervalMs: number | null = null
let sidebarRefreshBusy = false
let lastSidebarRefreshAt = 0
let lastLocalSaveAt = 0

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id)
  if (!el) throw new Error(`Missing DOM element #${id}`)
  return el as T
}

const dom = {
  treeCountPill: byId<HTMLSpanElement>('tree-count-pill'),
  btnOpenMainView: byId<HTMLButtonElement>('btn-open-mainview'),
  btnNewTree: byId<HTMLButtonElement>('btn-new-tree'),
  searchInput: byId<HTMLInputElement>('search-input'),
  btnSearchClear: byId<HTMLButtonElement>('btn-search-clear'),
  listSubtitle: byId<HTMLDivElement>('list-subtitle'),
  emptyState: byId<HTMLElement>('empty-state'),
  btnEmptyNew: byId<HTMLButtonElement>('btn-empty-new'),
  btnEmptyDemo: byId<HTMLButtonElement>('btn-empty-demo'),
  noMatchState: byId<HTMLDivElement>('no-match-state'),
  treeList: byId<HTMLDivElement>('tree-list'),
  connDot: byId<HTMLSpanElement>('conn-dot'),
  connLabel: byId<HTMLSpanElement>('conn-label'),
  btnFootDemo: byId<HTMLButtonElement>('btn-foot-demo'),
  btnFootNew: byId<HTMLButtonElement>('btn-foot-new'),
  modalBackdrop: byId<HTMLDivElement>('modal-backdrop'),
  modalDialog: byId<HTMLDivElement>('modal-dialog'),
  toast: byId<HTMLDivElement>('toast')
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function cleanForIpc<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function formatRelativeTime(ts?: number): string {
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

function getCurrentTheme(): 'light' | 'dark' {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

function showToast(message: string, isError = false, durationMs?: number): void {
  dom.toast.textContent = message
  dom.toast.classList.toggle('is-error', isError)
  dom.toast.hidden = false
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(
    () => {
      dom.toast.hidden = true
    },
    durationMs ?? (isError ? 5000 : 2400)
  )
}

function applyLoadedState(loaded: {
  trees: MindTree[]
  prefs?: Partial<UserPrefs>
  settings?: Partial<MindTreeSettings>
}): void {
  state.trees = [...loaded.trees].map(normalizeTreeRoles).sort((a, b) => b.updatedAt - a.updatedAt)
  if (loaded.settings) {
    state.settings = {
      closeChildChatOnDecide:
        typeof loaded.settings.closeChildChatOnDecide === 'boolean'
          ? loaded.settings.closeChildChatOnDecide
          : state.settings.closeChildChatOnDecide,
      enableLocalAiAssist:
        typeof loaded.settings.enableLocalAiAssist === 'boolean'
          ? loaded.settings.enableLocalAiAssist
          : state.settings.enableLocalAiAssist,
      aiAssistBackend:
        loaded.settings.aiAssistBackend !== undefined
          ? normalizeAiAssistBackend(loaded.settings.aiAssistBackend)
          : state.settings.aiAssistBackend ?? 'auto'
    }
  }
  if (loaded.prefs) {
    state.prefs = normalizeUserPrefs(loaded.prefs, state.settings.closeChildChatOnDecide)
  } else if (loaded.settings) {
    state.prefs = normalizeUserPrefs(
      {
        viewMode: state.prefs.viewMode,
        ...(state.prefs.activeTreeId ? { activeTreeId: state.prefs.activeTreeId } : {})
      },
      state.settings.closeChildChatOnDecide
    )
  }
  const preferred = state.prefs.activeTreeId ?? state.activeTreeId
  if (preferred && state.trees.some((t) => t.id === preferred)) {
    state.activeTreeId = preferred
  } else {
    state.activeTreeId = state.trees[0]?.id ?? null
  }
}

async function hydrateFromStorage(): Promise<void> {
  const [rawState, closeDefault, aiEnabled, aiBackend] = await Promise.all([
    orca.storage.get(STORAGE_KEY).catch(() => null),
    orca.settings.get('closeChildChatOnDecide').catch(() => true),
    orca.settings.get('enableLocalAiAssist').catch(() => true),
    orca.settings.get('aiAssistBackend').catch(() => 'auto')
  ])

  const settings: MindTreeSettings = {
    closeChildChatOnDecide: typeof closeDefault === 'boolean' ? closeDefault : true,
    enableLocalAiAssist: typeof aiEnabled === 'boolean' ? aiEnabled : true,
    aiAssistBackend: normalizeAiAssistBackend(aiBackend)
  }

  if (rawState && typeof rawState === 'object') {
    const obj = rawState as { trees?: MindTree[]; prefs?: Partial<UserPrefs> }
    applyLoadedState({
      trees: Array.isArray(obj.trees) ? obj.trees : [],
      prefs: obj.prefs,
      settings
    })
  } else {
    applyLoadedState({ trees: [], settings })
  }
}

async function persistState(): Promise<void> {
  if (state.activeTreeId) {
    state.prefs.activeTreeId = state.activeTreeId
  } else {
    delete state.prefs.activeTreeId
  }
  const sortedTrees = [...state.trees].sort((a, b) => b.updatedAt - a.updatedAt)
  state.trees = sortedTrees
  lastLocalSaveAt = Date.now()
  const cleanTrees = cleanForIpc(sortedTrees)
  const cleanPrefs = cleanForIpc(state.prefs)

  try {
    await orca.plugin.request('mindtree.saveState', {
      trees: cleanTrees,
      prefs: cleanPrefs
    })
  } catch {
    // Fallback to direct storage write (e.g. during static panel checks without worker)
    await orca.storage.set(
      STORAGE_KEY,
      cleanForIpc({ version: 1 as const, trees: cleanTrees, prefs: cleanPrefs }) as unknown as JsonValue
    )
  }
}

async function openMainView(treeId?: string): Promise<void> {
  if (state.openingMainView) return
  state.openingMainView = true
  dom.btnOpenMainView.disabled = true

  const targetId = treeId ?? state.activeTreeId ?? state.trees[0]?.id
  if (targetId) {
    state.activeTreeId = targetId
    render()
  }

  try {
    const res = await orca.plugin.request('mindtree.openMainView', {
      ...(targetId ? { treeId: targetId } : {}),
      theme: getCurrentTheme()
    })
    if (res.fallbackWorkspaceName) {
      showToast(
        res.fallbackWorkspaceActivated
          ? `当前工作区在配对服务器上，已切换到本地工作区「${res.fallbackWorkspaceName}」${res.reused ? '的大视图' : '并打开大视图'}`
          : `当前工作区在配对服务器上，大视图已打开在本地工作区「${res.fallbackWorkspaceName}」，请切换到该本地工作区查看`,
        false,
        4200
      )
    } else {
      showToast(res.reused ? '已切换到主窗口大视图' : '已在当前主窗口打开大视图')
    }
  } catch (err) {
    showToast(`打开主窗口大视图失败：${err instanceof Error ? err.message : String(err)}`, true)
  } finally {
    state.openingMainView = false
    dom.btnOpenMainView.disabled = false
  }
}

async function ensureBotsLoaded(): Promise<BotInfo[]> {
  if (state.botsCache.length > 0) return state.botsCache
  try {
    const res = await orca.plugin.request('mindtree.listBots')
    state.botsCache = res.bots
    return res.bots
  } catch (err) {
    showToast(`获取 Bot 列表失败：${err instanceof Error ? err.message : String(err)}`, true)
    return []
  }
}

function getSidebarSyncDemand(): { hasChatting: boolean; hasQueued: boolean; hasWaiting: boolean } {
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
  return { hasChatting, hasQueued, hasWaiting }
}

async function requestSidebarStatusRefresh(minIntervalMs = 5_000): Promise<void> {
  if (sidebarRefreshBusy) return
  const demand = getSidebarSyncDemand()
  if (!demand.hasChatting && !demand.hasQueued && !demand.hasWaiting) return
  if (Date.now() - lastSidebarRefreshAt < minIntervalMs) return
  sidebarRefreshBusy = true
  try {
    const res = await orca.plugin.request('mindtree.refreshChatting', {})
    lastSidebarRefreshAt = Date.now()
    if (res.changedNodeIds && res.changedNodeIds.length > 0) {
      await hydrateFromStorage()
      render()
    }
  } catch {
    // Ignore transient worker wake-up failure in static preview or sleeping worker
  } finally {
    sidebarRefreshBusy = false
  }
}

function ensureSidebarSyncTimer(): void {
  const { hasChatting, hasQueued, hasWaiting } = getSidebarSyncDemand()
  const desiredMs = hasChatting || hasQueued ? 15_000 : hasWaiting ? 45_000 : null

  if (desiredMs === null) {
    if (sidebarSyncTimer !== null) {
      window.clearInterval(sidebarSyncTimer)
      sidebarSyncTimer = null
      sidebarSyncIntervalMs = null
    }
    return
  }

  if (sidebarSyncTimer !== null && sidebarSyncIntervalMs === desiredMs) return
  if (sidebarSyncTimer !== null) {
    window.clearInterval(sidebarSyncTimer)
    sidebarSyncTimer = null
  }

  sidebarSyncIntervalMs = desiredMs
  sidebarSyncTimer = window.setInterval(() => {
    if (document.visibilityState === 'hidden') return
    void requestSidebarStatusRefresh(5_000)
  }, desiredMs)
}

function ensureWorkerKeepalive(): void {
  const shouldKeepAlive = state.mainViewConnected > 0
  if (shouldKeepAlive && keepaliveTimer === null) {
    keepaliveTimer = window.setInterval(() => {
      if (state.mainViewConnected <= 0) {
        if (keepaliveTimer !== null) {
          window.clearInterval(keepaliveTimer)
          keepaliveTimer = null
        }
        return
      }
      void orca.plugin
        .request('mindtree.getMainViewStatus')
        .then((status) => {
          state.mainViewConnected = status.connectedClients
          renderConnectionStatus()
          void requestSidebarStatusRefresh(10_000)
        })
        .catch(() => {
          // Ignore transient wake-up failure; next interval or manual click will recover
        })
    }, 45_000)
  } else if (!shouldKeepAlive && keepaliveTimer !== null) {
    window.clearInterval(keepaliveTimer)
    keepaliveTimer = null
  }
}

function renderConnectionStatus(): void {
  const online = state.mainViewConnected > 0
  dom.connDot.classList.toggle('is-online', online)
  dom.connLabel.textContent = online
    ? `主视图已同步（${state.mainViewConnected}）`
    : '大视图待打开'
  ensureWorkerKeepalive()
  ensureSidebarSyncTimer()
}

function render(): void {
  dom.treeCountPill.textContent = `${state.trees.length} 棵`
  dom.btnSearchClear.hidden = state.searchQuery.length === 0
  dom.btnFootDemo.hidden = state.trees.length > 0
  renderConnectionStatus()

  if (state.trees.length === 0) {
    dom.emptyState.hidden = false
    dom.noMatchState.hidden = true
    dom.treeList.innerHTML = ''
    dom.listSubtitle.textContent = '暂无历史脉络'
    return
  }

  dom.emptyState.hidden = true
  const matches = searchTrees(state.trees, state.searchQuery)
  dom.listSubtitle.textContent = state.searchQuery.trim()
    ? `找到 ${matches.length} 棵匹配脉络 · 按最近更新倒序`
    : `全部历史脉络 · 按最近更新倒序`

  dom.noMatchState.hidden = matches.length > 0
  dom.treeList.innerHTML = ''

  for (const match of matches) {
    const { tree, progress, matchedSnippets } = match
    const card = document.createElement('div')
    card.className = `mt-tree-card${tree.id === state.activeTreeId ? ' is-active' : ''}`
    card.setAttribute('role', 'listitem')
    card.tabIndex = 0
    card.title = '单击在主窗口大视图中打开此脉络'

    const top = document.createElement('div')
    top.className = 'mt-tree-card-top'

    const titleEl = document.createElement('span')
    titleEl.className = 'mt-tree-card-title'
    titleEl.textContent = tree.title

    const actions = document.createElement('div')
    actions.className = 'mt-tree-card-actions'

    const btnRename = document.createElement('button')
    btnRename.type = 'button'
    btnRename.className = 'mt-card-icon-btn'
    btnRename.title = '重命名脉络'
    btnRename.textContent = '✎'
    btnRename.addEventListener('click', (e) => {
      e.stopPropagation()
      openRenameTreeModal(tree)
    })

    const btnDelete = document.createElement('button')
    btnDelete.type = 'button'
    btnDelete.className = 'mt-card-icon-btn is-danger'
    btnDelete.title = '删除脉络'
    btnDelete.textContent = '✕'
    btnDelete.addEventListener('click', (e) => {
      e.stopPropagation()
      openConfirmDeleteTreeModal(tree)
    })

    actions.append(btnRename, btnDelete)
    top.append(titleEl, actions)
    card.appendChild(top)

    const meta = document.createElement('div')
    meta.className = 'mt-tree-card-meta'

    const allDone = progress.total > 0 && progress.decided === progress.total
    const pillClass = allDone ? 'mt-pill-decided' : 'mt-pill-muted'
    const parts: string[] = [
      `<span class="mt-pill ${pillClass}">${progress.decided}/${progress.total} 已定案</span>`
    ]
    if (progress.waiting > 0) {
      parts.push(`<span class="mt-pill mt-pill-waiting">🟡 ${progress.waiting} 待拍板</span>`)
    }
    if (progress.queued > 0) {
      parts.push(`<span class="mt-pill mt-pill-queued">⏳ ${progress.queued} 等待执行</span>`)
    }
    if (progress.waiting === 0 && progress.queued === 0 && progress.chatting > 0) {
      parts.push(`<span class="mt-pill mt-pill-chatting">🔵 ${progress.chatting} 聊着呢</span>`)
    }
    parts.push(
      `<span class="mt-tree-card-bot">🤖 ${escapeHtml(tree.rootBotName || '未选 Bot')}</span>`
    )
    parts.push(`<span>· ${escapeHtml(formatRelativeTime(tree.updatedAt))}</span>`)

    meta.innerHTML = parts.join('')
    card.appendChild(meta)

    for (const snippet of matchedSnippets) {
      const snip = document.createElement('div')
      snip.className = 'mt-tree-card-snippet'
      snip.textContent = snippet
      card.appendChild(snip)
    }

    card.addEventListener('click', () => {
      void openMainView(tree.id)
    })
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        void openMainView(tree.id)
      }
    })

    dom.treeList.appendChild(card)
  }
}

/* ---------------- Modals ---------------- */

function closeModal(): void {
  dom.modalBackdrop.hidden = true
  dom.modalDialog.innerHTML = ''
}

function openModal(title: string, bodyNode: HTMLElement, footerNodes: HTMLElement[]): void {
  dom.modalDialog.innerHTML = ''

  const head = document.createElement('div')
  head.className = 'mt-modal-head'
  const h3 = document.createElement('h3')
  h3.className = 'mt-modal-title'
  h3.textContent = title
  const btnX = document.createElement('button')
  btnX.type = 'button'
  btnX.className = 'mt-ghost-btn'
  btnX.textContent = '✕'
  btnX.addEventListener('click', closeModal)
  head.append(h3, btnX)

  const body = document.createElement('div')
  body.className = 'mt-modal-body'
  body.appendChild(bodyNode)

  const foot = document.createElement('div')
  foot.className = 'mt-modal-foot'
  for (const n of footerNodes) foot.appendChild(n)

  dom.modalDialog.append(head, body, foot)
  dom.modalBackdrop.hidden = false
}

async function openNewTreeModal(): Promise<void> {
  const wrap = document.createElement('div')
  wrap.style.display = 'flex'
  wrap.style.flexDirection = 'column'
  wrap.style.gap = '9px'

  const botField = document.createElement('div')
  botField.className = 'mt-field'
  botField.innerHTML = `<label class="mt-label">选择主线 Bot</label>`
  const botSelect = document.createElement('select')
  botSelect.className = 'mt-select'
  botSelect.innerHTML = `<option value="">正在读取本机 Bot 列表…</option>`
  botField.appendChild(botSelect)

  const chatField = document.createElement('div')
  chatField.className = 'mt-field'
  chatField.innerHTML = `<label class="mt-label">绑定主会话聊窗（可选，含已关闭）</label>`
  const chatListEl = document.createElement('div')
  chatListEl.className = 'mt-chat-list'
  chatListEl.innerHTML = `<div class="mt-muted-text" style="padding:8px;">请选择 Bot 以加载聊窗…</div>`
  chatField.appendChild(chatListEl)

  const titleField = document.createElement('div')
  titleField.className = 'mt-field'
  titleField.innerHTML = `<label class="mt-label">脉络主线主题</label>`
  const titleInput = document.createElement('input')
  titleInput.className = 'mt-input'
  titleInput.placeholder = '输入本次要拆解拍板的方案主题…'
  titleField.appendChild(titleInput)

  wrap.append(botField, chatField, titleField)

  let selectedChat: BotChatInfo | null = null

  const btnCancel = document.createElement('button')
  btnCancel.type = 'button'
  btnCancel.className = 'mt-btn-sm'
  btnCancel.textContent = '取消'
  btnCancel.addEventListener('click', closeModal)

  const btnCreate = document.createElement('button')
  btnCreate.type = 'button'
  btnCreate.className = 'mt-btn-sm mt-btn-primary'
  btnCreate.textContent = '创建并打开大视图'
  btnCreate.addEventListener('click', async () => {
    const botName = botSelect.value.trim()
    const title = titleInput.value.trim() || selectedChat?.title || '未命名脉络'
    if (!botName) {
      showToast('请先选择一个 Bot', true)
      return
    }
    const created = createTree({
      title,
      rootBotName: botName,
      rootChatId: selectedChat?.id,
      rootChatTitle: selectedChat?.title,
      rootLastSaid: selectedChat?.lastSaid,
      rootLastActivityAt: selectedChat?.lastActivityAt
    })
    state.trees = [created, ...state.trees]
    state.activeTreeId = created.id
    render()
    closeModal()
    await persistState()
    await openMainView(created.id)
  })

  openModal('新建决策脉络', wrap, [btnCancel, btnCreate])

  const loadChatsForBot = async (botName: string) => {
    selectedChat = null
    chatListEl.innerHTML = `<div class="mt-muted-text" style="padding:8px;">正在加载「${escapeHtml(botName)}」聊窗…</div>`
    try {
      const res = await orca.plugin.request('mindtree.listChats', {
        botName,
        includeClosed: true
      })
      chatListEl.innerHTML = ''

      const unboundBtn = document.createElement('button')
      unboundBtn.type = 'button'
      unboundBtn.className = 'mt-chat-option is-selected'
      unboundBtn.innerHTML =
        `<div class="mt-chat-option-top"><span class="mt-chat-option-title">＋ 暂不绑定已有聊窗</span></div>` +
        `<div class="mt-chat-option-sub">直接输入主题，合回主线时自动开启新主聊窗</div>`
      unboundBtn.addEventListener('click', () => {
        selectedChat = null
        chatListEl.querySelectorAll('.mt-chat-option').forEach((el) => el.classList.remove('is-selected'))
        unboundBtn.classList.add('is-selected')
      })
      chatListEl.appendChild(unboundBtn)

      for (const chat of res.chats.slice(0, 30)) {
        const opt = document.createElement('button')
        opt.type = 'button'
        opt.className = 'mt-chat-option'
        const badge = chat.closed ? '已关闭' : chat.home ? 'Home' : '进行中'
        const previewSummary =
          formatReplyPreviewInline(chat.lastSaid || chat.lastAsked || '', 72) || '暂无摘要'
        opt.innerHTML =
          `<div class="mt-chat-option-top">` +
          `<span class="mt-chat-option-title">${escapeHtml(chat.title)}</span>` +
          `<span class="mt-pill mt-pill-muted">${badge} · ${escapeHtml(formatRelativeTime(chat.lastActivityAt))}</span>` +
          `</div>` +
          `<div class="mt-chat-option-sub">${escapeHtml(previewSummary)}</div>`
        opt.addEventListener('click', () => {
          selectedChat = chat
          chatListEl.querySelectorAll('.mt-chat-option').forEach((el) => el.classList.remove('is-selected'))
          opt.classList.add('is-selected')
          if (!titleInput.value.trim()) {
            titleInput.value = chat.title
          }
        })
        chatListEl.appendChild(opt)
      }
    } catch (err) {
      chatListEl.innerHTML = `<div class="mt-muted-text" style="padding:8px;color:var(--mt-destructive);">加载聊窗失败：${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`
    }
  }

  const bots = await ensureBotsLoaded()
  botSelect.innerHTML = ''
  if (bots.length === 0) {
    botSelect.innerHTML = `<option value="">未检测到本地 Bot</option>`
    chatListEl.innerHTML = `<div class="mt-muted-text" style="padding:8px;">请先在 Orca 中创建一个 Bot，再绑定聊窗。</div>`
  } else {
    for (const b of bots) {
      const opt = document.createElement('option')
      opt.value = b.name
      opt.textContent = `${b.name}${b.chatCount !== undefined ? `（${b.chatCount} 聊窗）` : ''}`
      botSelect.appendChild(opt)
    }
  }
  botSelect.addEventListener('change', () => {
    if (botSelect.value) void loadChatsForBot(botSelect.value)
  })
  if (botSelect.value) {
    void loadChatsForBot(botSelect.value)
  }
}

function openRenameTreeModal(tree: MindTree): void {
  const input = document.createElement('input')
  input.className = 'mt-input'
  input.value = tree.title

  const btnCancel = document.createElement('button')
  btnCancel.type = 'button'
  btnCancel.className = 'mt-btn-sm'
  btnCancel.textContent = '取消'
  btnCancel.addEventListener('click', closeModal)

  const submit = async () => {
    const next = input.value.trim()
    if (!next) return
    state.trees = state.trees.map((t) => (t.id === tree.id ? renameTree(t, next) : t))
    render()
    closeModal()
    await persistState()
    showToast('已重命名脉络')
  }

  const btnOk = document.createElement('button')
  btnOk.type = 'button'
  btnOk.className = 'mt-btn-sm mt-btn-primary'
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

function openConfirmDeleteTreeModal(tree: MindTree): void {
  const msg = document.createElement('div')
  msg.className = 'mt-muted-text'
  msg.style.color = 'var(--mt-fg)'
  msg.textContent = `确定要删除脉络「${tree.title}」吗？原 Bot 聊窗历史不会被删除。`

  const btnCancel = document.createElement('button')
  btnCancel.type = 'button'
  btnCancel.className = 'mt-btn-sm'
  btnCancel.textContent = '取消'
  btnCancel.addEventListener('click', closeModal)

  const btnDel = document.createElement('button')
  btnDel.type = 'button'
  btnDel.className = 'mt-btn-sm mt-btn-danger'
  btnDel.textContent = '确认删除'
  btnDel.addEventListener('click', async () => {
    state.trees = state.trees.filter((t) => t.id !== tree.id)
    if (state.activeTreeId === tree.id) {
      state.activeTreeId = state.trees[0]?.id ?? null
    }
    render()
    closeModal()
    await persistState()
    showToast('已删除该脉络')
  })

  openModal('删除脉络', msg, [btnCancel, btnDel])
}

async function handleLoadDemo(): Promise<void> {
  const demos = buildDemoTrees()
  const existingIds = new Set(state.trees.map((t) => t.id))
  const unique = demos.filter((d) => !existingIds.has(d.id))
  state.trees = [...unique, ...state.trees]
  state.activeTreeId = unique[0]?.id ?? demos[0].id
  render()
  await persistState()
  showToast('已加载示例脉络，点击任意卡片可在主窗口打开大视图')
}

function wireEvents(): void {
  dom.btnOpenMainView.addEventListener('click', () => void openMainView())
  dom.btnNewTree.addEventListener('click', () => void openNewTreeModal())
  dom.btnEmptyNew.addEventListener('click', () => void openNewTreeModal())
  dom.btnFootNew.addEventListener('click', () => void openNewTreeModal())
  dom.btnEmptyDemo.addEventListener('click', () => void handleLoadDemo())
  dom.btnFootDemo.addEventListener('click', () => void handleLoadDemo())

  dom.searchInput.addEventListener('input', () => {
    state.searchQuery = dom.searchInput.value
    render()
  })

  dom.btnSearchClear.addEventListener('click', () => {
    state.searchQuery = ''
    dom.searchInput.value = ''
    render()
  })

  dom.modalBackdrop.addEventListener('click', (e) => {
    if (e.target === dom.modalBackdrop) closeModal()
  })

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !dom.modalBackdrop.hidden) {
      closeModal()
    }
  })

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void requestSidebarStatusRefresh(3_000)
    }
  })

  window.addEventListener('focus', () => {
    void requestSidebarStatusRefresh(3_000)
  })
}

async function init(): Promise<void> {
  wireEvents()

  orca.on('theme', ({ colorScheme }) => {
    document.documentElement.classList.toggle('dark', colorScheme === 'dark')
    document.documentElement.classList.toggle('light', colorScheme === 'light')
  })

  const syncFromExternal = async () => {
    if (Date.now() - lastLocalSaveAt < 300) return
    try {
      await hydrateFromStorage()
      render()
    } catch {
      // ignore transient sync error
    }
  }

  orca.storage.onDidChange(({ key }) => {
    if (key === STORAGE_KEY) void syncFromExternal()
  })
  orca.plugin.on('mindtree.stateChanged', () => {
    void syncFromExternal()
  })
  orca.plugin.on('mindtree.mainViewStatus', ({ connectedClients }) => {
    state.mainViewConnected = connectedClients
    renderConnectionStatus()
  })

  try {
    await hydrateFromStorage()
  } catch (err) {
    showToast(`加载历史存档失败：${err instanceof Error ? err.message : String(err)}`, true)
  }

  render()

  try {
    const status = await orca.plugin.request('mindtree.getMainViewStatus')
    state.mainViewConnected = status.connectedClients
    renderConnectionStatus()
    void requestSidebarStatusRefresh(0)
  } catch {
    // Worker may be inactive in static check preview
  }
}

void init()
