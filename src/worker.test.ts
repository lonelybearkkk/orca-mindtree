import type { JsonValue } from 'orca/host'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { createAiAssist, type AiAssist } from './ai.ts'
import { createOrcaCli, type ActiveWorktreeInfo, type BrowserTabInfo, type OrcaCli } from './cli.ts'
import { buildDemoTrees } from './core/sample.ts'
import type { ChatRuntimeState, MindTree } from './core/types.ts'
import {
  addChildNode,
  createTree,
  decideNode,
  markNodeDispatched,
  rejectNode,
  resetNodeStatus,
  updateNode
} from './core/tree.ts'
import { registerWorkerHandlers, type RegisteredWorkerHandle } from './worker.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol.ts'

function createMockCli(): OrcaCli & {
  opened: Array<{ botName: string; chatId: string; focus?: boolean }>
  closed: Array<{ botName: string; chatId: string }>
  sentNew: Array<{ botName: string; subject: string; body: string }>
  sentExisting: Array<{ botName: string; chatId: string; subject: string; body: string }>
  activeWorktree: ActiveWorktreeInfo | null
  activatedWorktrees: string[]
  listBrowserTabsQueries: Array<string | undefined>
  browserTabs: BrowserTabInfo[]
  createdTabs: Array<{ url: string; worktreeSelector?: string; focus?: boolean }>
  switchedTabs: Array<{ pageId: string; worktreeSelector?: string; focus?: boolean }>
  navigatedTabs: Array<{ pageId: string; url: string; worktreeSelector?: string }>
  callOrder: string[]
} {
  let seq = 1
  let pageSeq = 1
  const state = {
    opened: [] as Array<{ botName: string; chatId: string; focus?: boolean }>,
    closed: [] as Array<{ botName: string; chatId: string }>,
    sentNew: [] as Array<{ botName: string; subject: string; body: string }>,
    sentExisting: [] as Array<{ botName: string; chatId: string; subject: string; body: string }>,
    activeWorktree: {
      worktreeId: 'folder:bot-tech-lead',
      selector: 'folder:bot-tech-lead',
      displayName: '架构助手',
      workspaceKind: 'folder-workspace'
    } as ActiveWorktreeInfo | null,
    activatedWorktrees: [] as string[],
    listBrowserTabsQueries: [] as Array<string | undefined>,
    browserTabs: [] as BrowserTabInfo[],
    createdTabs: [] as Array<{ url: string; worktreeSelector?: string; focus?: boolean }>,
    switchedTabs: [] as Array<{ pageId: string; worktreeSelector?: string; focus?: boolean }>,
    navigatedTabs: [] as Array<{ pageId: string; url: string; worktreeSelector?: string }>,
    callOrder: [] as string[],
    async listBots() {
      return [
        { id: 'b1', name: '架构助手', agent: 'claude', chatCount: 12 },
        { id: 'b2', name: '前端助手', agent: 'claude', chatCount: 3 }
      ]
    },
    async listChats(botName: string) {
      if (botName === '架构助手') {
        return [
          {
            id: 'root-chat-1',
            title: '实时推送架构探讨',
            lastActivityAt: 9000,
            lastSaid:
              '- **通道选型**：WebSocket vs SSE 对比\n- **消息落盘**：Redis Stream 还是 MySQL？',
            closed: false
          },
          {
            id: 'child-chat-1',
            title: '[脉络·拍板] 通道选型',
            lastActivityAt: 9500,
            lastSaid: '结论：推荐采用 SSE 单向流，网关改造小且断线续传原生支持。',
            closed: false
          }
        ]
      }
      return []
    },
    async openChat(botName: string, chatId: string, focus?: boolean) {
      state.opened.push({ botName, chatId, focus })
    },
    async closeChat(botName: string, chatId: string) {
      state.closed.push({ botName, chatId })
      return { closed: true }
    },
    async sendToNewChat(botName: string, subject: string, body: string) {
      state.sentNew.push({ botName, subject, body })
      const chatId = `child-chat-${seq++}`
      return { chatId, chatTitle: subject, raw: { ok: true } }
    },
    async sendToExistingChat(botName: string, chatId: string, subject: string, body: string) {
      state.sentExisting.push({ botName, chatId, subject, body })
      return { raw: { ok: true } }
    },
    async getActiveWorktree() {
      return state.activeWorktree
    },
    async activateWorktree(worktreeId: string) {
      state.activatedWorktrees.push(worktreeId)
      state.callOrder.push(`activate:${worktreeId}`)
      return true
    },
    async listBrowserTabs(worktreeSelector?: string) {
      state.listBrowserTabsQueries.push(worktreeSelector)
      return [...state.browserTabs]
    },
    async createBrowserTab(
      url: string,
      options?: { worktreeSelector?: string; focus?: boolean }
    ) {
      const browserPageId = `page-${pageSeq++}`
      state.createdTabs.push({ url, ...options })
      state.callOrder.push(`create:${browserPageId}`)
      state.browserTabs.push({
        browserPageId,
        index: state.browserTabs.length,
        url,
        title: '脉络 · MindTree',
        active: true,
        worktreeId: state.activeWorktree?.worktreeId,
        loaded: true
      })
      return { browserPageId }
    },
    async switchBrowserTab(
      pageId: string,
      options?: { worktreeSelector?: string; focus?: boolean }
    ) {
      state.switchedTabs.push({ pageId, ...options })
      state.callOrder.push(`switch:${pageId}`)
    },
    async navigateBrowserTab(
      pageId: string,
      url: string,
      options?: { worktreeSelector?: string }
    ) {
      state.navigatedTabs.push({ pageId, url, ...options })
      const found = state.browserTabs.find((t) => t.browserPageId === pageId)
      if (found) {
        found.url = url
        found.loaded = true
      }
    }
  }
  return state
}

const mockAi: AiAssist = {
  async splitFirstLevel({ sourceText }) {
    return {
      source: 'ai',
      candidates: [
        { title: '通道协议选型', role: 'decision', prompt: `分析：${sourceText.slice(0, 20)}` },
        { title: '离线消息持久化', role: 'decision', prompt: '对比 Redis 与 MySQL' }
      ]
    }
  },
  async distillConclusion({ lastSaid }) {
    return {
      source: 'ai',
      conclusion: `AI 提炼：${lastSaid.slice(0, 40)}`
    }
  }
}

describe('MindTree Worker 端到端请求协议', () => {
  test('20 个最底层叶子各含多条改动自动级联与手动提炼 100% 一致：严格 1 叶子 = 1 条（20 条不截断），手写父结论仅暂存候选', async () => {
    let tree = createTree({ id: 'tree_full_40', title: '20 叶子 1 对 1 级联验收', rootBotName: '架构助手', now: 1000 })
    tree = addChildNode(tree, tree.rootId, {
      id: 'p_40', role: 'implement', title: '全量父节点', now: 1100
    }).tree
    const primaryMarkers: string[] = []
    const allMarkers: string[] = []
    for (let i = 0; i < 20; i += 1) {
      tree = addChildNode(tree, 'p_40', {
        id: `leaf_40_${i}`, role: 'implement', title: `子模块${i + 1}`, now: 1200 + i
      }).tree
      const points = [1, 2].map((point) => {
        const marker = `第${i + 1}模块第${point}项接口参数校验已完成`
        allMarkers.push(marker)
        if (point === 1) primaryMarkers.push(marker)
        return `${point}. 改动点：${marker}。`
      }).join('\n')
      if (i < 19) tree = decideNode(tree, `leaf_40_${i}`, points, 1300 + i)
    }
    tree = updateNode(tree, 'p_40', {
      status: 'waiting', botName: '架构助手', chatId: 'chat-full-parent'
    }, 1500)
    const cli = createMockCli()
    const historyOptions: Array<{ limit?: number; maxChars?: number } | undefined> = []
    const withHistory: OrcaCli = {
      ...cli,
      async readChatHistory(_id, options) {
        historyOptions.push(options)
        return { messages: [], limited: false }
      }
    }
    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: false },
      storage: { 'mindtree.state.v1': JSON.parse(JSON.stringify({
        version: 1, trees: [tree], prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false }
      })) as JsonValue }
    })
    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker({
      default(orca: OrcaWorkerApi) {
        handle = registerWorkerHandlers(orca, {
          cli: withHistory,
          ai: createAiAssist({ invokeModel: async () => { throw new Error('AI 禁用不应调用模型') } }),
          backgroundSync: { enabled: false },
          autoDistill: { enabled: true, maxConcurrency: 2, cascadeDebounceMs: 20 }
        })
      },
      async deactivate() { await handle?.dispose() }
    }, { host })
    try {
      const before = await worker.request('mindtree.loadState')
      const completed = decideNode(before.trees[0], 'leaf_40_19',
        `1. 改动点：${allMarkers[38]}。\n2. 改动点：${allMarkers[39]}。`, 1600)
      await worker.request('mindtree.saveState', { trees: [completed], prefs: before.prefs })
      await new Promise((r) => setTimeout(r, 80))
      await handle!.waitForIdleDistills()
      const autoState = await worker.request('mindtree.loadState')
      const autoTree = autoState.trees[0]
      const autoText = autoTree.nodes['p_40'].conclusion
      assert.equal(autoText.split('\n').length, 20, '20 个底层叶子严格 1 对 1 输出 20 条（非 40 条，也不被 3~4 条截断）')
      assert.equal(
        autoTree.nodes[autoTree.rootId].conclusion.split('\n').length,
        20,
        '主线根节点跳过中间层 p_40，同样精确按 20 个最底层叶子 1 对 1 输出 20 条'
      )
      for (const marker of primaryMarkers) {
        assert.ok(autoText.includes(marker), `自动级联缺少核心叶子结论：${marker}`)
        assert.ok(autoTree.nodes[autoTree.rootId].conclusion.includes(marker), `主线级联缺少核心叶子结论：${marker}`)
      }
      const manual = await worker.request('mindtree.distillConclusion', {
        treeId: tree.id, nodeId: 'p_40'
      })
      assert.equal(manual.conclusion, autoText)
      assert.ok(historyOptions.length >= 2)
      assert.ok(historyOptions.every((options) => options?.limit === 100 && options?.maxChars === Number.POSITIVE_INFINITY))

      // Disabling AI must not turn local fallback into an overwrite of a hand-written parent.
      const fresh = await worker.request('mindtree.loadState')
      let edited = updateNode(fresh.trees[0], 'p_40', { conclusion: '主人亲手写的父结论。' }, 1700)
      edited = resetNodeStatus(edited, 'leaf_40_19', 1701)
      await worker.request('mindtree.saveState', { trees: [edited], prefs: fresh.prefs })
      await new Promise((r) => setTimeout(r, 80))
      await handle!.waitForIdleDistills()
      const protectedState = await worker.request('mindtree.loadState')
      const protectedParent = protectedState.trees[0].nodes['p_40']
      assert.equal(protectedParent.conclusion, '主人亲手写的父结论。')
      const pendingLines = protectedParent.distillMeta?.pendingAutoConclusion?.split('\n') ?? []
      assert.equal(
        pendingLines.length,
        19,
        '纯父节点暂存候选必须严格收敛为当前 19 个已锁定底层叶子各 1 条（不叠加无归属旧条），同时手改正文保持受保护不覆写'
      )
      assert.ok(
        !(protectedParent.distillMeta?.pendingAutoConclusion ?? '').includes('主人亲手写的父结论'),
        '纯父节点候选严格按当前有效叶子 1 对 1 收口，用户保留手写正文只需点忽略即可'
      )
    } finally {
      await worker.deactivate()
    }
  })

  test('完整闭环：存读树、拆叉、跨 Bot 批量派发、状态刷新、AI 提炼、跳窗/关窗、多次合回主线', async () => {
    const cli = createMockCli()
    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true }
    })

    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          registerWorkerHandlers(orca, { cli, ai: mockAi, now: () => 9999 })
        }
      },
      { host }
    )

    // 1. Initial load is empty
    const initial = await worker.request('mindtree.loadState')
    assert.deepEqual(initial.trees, [])
    assert.equal(initial.prefs.viewMode, 'mindmap')

    // 2. Save a tree with 2 todo children
    let tree = createTree({
      id: 't1',
      title: '实时推送架构',
      rootBotName: '架构助手',
      rootChatId: 'root-chat-1',
      now: 1000
    })
    const c1 = addChildNode(tree, tree.rootId, { role: 'decision', title: '通道选型', now: 1100 })
    tree = c1.tree
    const c2 = addChildNode(tree, tree.rootId, { role: 'explore', title: '重连机制', now: 1200 })
    tree = c2.tree

    await worker.request('mindtree.saveState', {
      trees: [tree],
      prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
    })

    // 3. Split branches reads root chat silently (zero send calls!)
    const splitRes = await worker.request('mindtree.splitBranches', { treeId: 't1' })
    assert.equal(splitRes.source, 'ai')
    assert.equal(splitRes.candidates.length, 2)
    assert.equal(cli.sentExisting.length, 0, '拆叉严禁向原聊窗发任何消息')

    // 4. Batch dispatch to another Bot
    const dispRes = await worker.request('mindtree.dispatchNodes', {
      treeId: 't1',
      nodeIds: [c1.node.id, c2.node.id],
      targetBotName: '架构助手'
    })
    assert.equal(dispRes.results.filter((r) => r.ok).length, 2)
    assert.equal(dispRes.tree.nodes[c1.node.id].status, 'chatting')
    assert.equal(dispRes.tree.nodes[c1.node.id].chatId, 'child-chat-1')
    assert.equal(cli.sentNew.length, 2)

    // 5. Refresh chatting flips node with new reply to waiting
    const refRes = await worker.request('mindtree.refreshChatting', { treeId: 't1' })
    assert.deepEqual(refRes.changedNodeIds, [c1.node.id])
    assert.ok(refRes.tree)
    assert.equal(refRes.tree.nodes[c1.node.id].status, 'waiting')

    // 6. Distill conclusion reads child chat silently
    const distRes = await worker.request('mindtree.distillConclusion', {
      treeId: 't1',
      nodeId: c1.node.id
    })
    assert.equal(distRes.source, 'ai')
    assert.match(distRes.conclusion, /SSE 单向流/)

    // 7. Open & close chat
    await worker.request('mindtree.openChat', { botName: '架构助手', chatId: 'child-chat-1', focus: true })
    await worker.request('mindtree.closeChat', { botName: '架构助手', chatId: 'child-chat-1' })
    assert.equal(cli.opened.length, 1)
    assert.equal(cli.closed.length, 1)

    // 8. Lock decision & merge to main twice
    const decidedTree = decideNode(refRes.tree, c1.node.id, '主通道选 SSE', 9999)
    await worker.request('mindtree.saveState', {
      trees: [decidedTree],
      prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: 't1' }
    })

    const m1 = await worker.request('mindtree.mergeToMain', {
      treeId: 't1',
      nodeIds: [c1.node.id],
      summaryText: '第一次合回：采用 SSE。'
    })
    assert.equal(m1.tree.merges.length, 1)
    assert.equal(cli.sentExisting.length, 1)

    const m2 = await worker.request('mindtree.mergeToMain', {
      treeId: 't1',
      nodeIds: [c1.node.id],
      summaryText: '第二次补丁合回：补充重连策略。'
    })
    assert.equal(m2.tree.merges.length, 2)
    assert.equal(cli.sentExisting.length, 2)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('check.ts 预设的三态场景均可被 Worker 正常读取与校验，且旧 option 历史树加载时自动平滑映射为定方案', async () => {
    const demoTrees = buildDemoTrees(1_798_372_800_000)
    const rawDemoWithLegacy = JSON.parse(JSON.stringify(demoTrees)) as Array<{
      id: string
      nodes: Record<string, { role: string; conclusion: string; chatId?: string }>
    }>
    rawDemoWithLegacy[0].nodes['demo_n_opt_sse'].role = 'option'
    rawDemoWithLegacy[0].nodes['demo_n_opt_ws'].role = 'option'
    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: rawDemoWithLegacy,
            prefs: {
              viewMode: 'outline',
              closeChildChatOnDecide: true,
              activeTreeId: demoTrees[0].id
            }
          })
        ) as JsonValue
      }
    })
    const worker = await mountWorker(await import('./worker.ts'), { host })
    const state = await worker.request('mindtree.loadState')
    assert.equal(state.trees.length, 2)
    assert.equal(state.prefs.viewMode, 'outline')
    assert.equal(state.prefs.closeChildChatOnDecide, true)
    assert.equal(state.trees[0].nodes['demo_n_opt_sse'].role, 'decision')
    assert.equal(state.trees[0].nodes['demo_n_opt_ws'].role, 'decision')
    assert.equal(state.trees[0].nodes['demo_n_gray'].role, 'implement')
    assert.equal(state.trees[0].nodes['demo_n_reconnect'].role, 'explore')
    assert.ok(state.trees[0].nodes['demo_n_opt_sse'].conclusion.includes('SSE'))
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('openMainView 留在当前 Bot 聊窗主窗口创建页签，重复点击直接复用切换绝不堆叠重复页签', async () => {
    const cli = createMockCli()
    const demoTrees = buildDemoTrees(1_798_372_800_000)
    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: demoTrees,
            prefs: {
              viewMode: 'mindmap',
              closeChildChatOnDecide: false,
              activeTreeId: demoTrees[0].id
            }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, { cli, ai: mockAi, now: () => 9999 })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // First click creates a single tab in the active Bot workspace
      const first = await worker.request('mindtree.openMainView', {
        treeId: demoTrees[0].id,
        theme: 'light'
      })
      assert.equal(first.ok, true)
      assert.equal(first.reused, false)
      assert.equal(first.browserPageId, 'page-1')
      assert.equal(cli.createdTabs.length, 1)
      assert.equal(cli.createdTabs[0].worktreeSelector, 'folder:bot-tech-lead')
      assert.equal(cli.createdTabs[0].focus, true)
      assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/mindtree\?token=/)

      // Second click with a different tree reuses the existing tab instead of creating a duplicate
      const second = await worker.request('mindtree.openMainView', {
        treeId: demoTrees[1].id,
        theme: 'dark'
      })
      assert.equal(second.ok, true)
      assert.equal(second.reused, true)
      assert.equal(second.browserPageId, 'page-1')
      assert.equal(cli.createdTabs.length, 1, '重复打开绝不能新建第二个标签页')
      assert.equal(cli.switchedTabs.length, 1)
      assert.equal(cli.switchedTabs[0].pageId, 'page-1')

      // Stale tab from an old worker port gets navigated in-place and focused
      cli.browserTabs = [
        {
          browserPageId: 'stale-page-9',
          index: 0,
          url: 'http://127.0.0.1:19999/mindtree?token=expired',
          title: '脉络 · MindTree',
          active: false,
          worktreeId: 'folder:bot-tech-lead',
          loaded: true
        }
      ]
      const third = await worker.request('mindtree.openMainView', { treeId: demoTrees[0].id })
      assert.equal(third.reused, true)
      assert.equal(third.browserPageId, 'stale-page-9')
      assert.equal(cli.navigatedTabs.length, 1)
      assert.equal(cli.navigatedTabs[0].pageId, 'stale-page-9')
      assert.equal(cli.createdTabs.length, 1)

      // Command palette entry opens/reuses the main view as well
      const cmdMsg = await worker.command('mindtree.openMainView')
      assert.match(String(cmdMsg), /脉络 · MindTree/)
      assert.equal(cli.createdTabs.length, 1)
    } finally {
      await worker.deactivate()
    }
  })

  test('worker 重启后自动检测旧端口残留的脉络大视图页签并原地重连，保留原 tree 与 theme 参数', async () => {
    const cli = createMockCli()
    cli.browserTabs = [
      {
        browserPageId: 'stale-open-tab',
        index: 0,
        url: 'http://127.0.0.1:55168/mindtree?token=dead-token&tree=demo_arch_tree&theme=dark',
        title: '脉络 · MindTree — 旧页签',
        active: true,
        worktreeId: 'folder:bot-tech-lead',
        loaded: true
      }
    ]
    const host = mockHost({
      storage: {}
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, { cli, ai: mockAi, now: () => 9999 })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      const status = await worker.request('mindtree.getMainViewStatus')
      assert.equal(status.running, true)
      assert.equal(cli.navigatedTabs.length, 1)
      assert.equal(cli.navigatedTabs[0].pageId, 'stale-open-tab')
      assert.match(cli.navigatedTabs[0].url, /tree=demo_arch_tree/)
      assert.match(cli.navigatedTabs[0].url, /theme=dark/)
      assert.equal(/dead-token/.test(cli.navigatedTabs[0].url), false)
    } finally {
      await worker.deactivate()
    }
  })

  test('插件升级复用相同端口与令牌但前端资源版本变化时，reattachExistingTabs 与 openMainView 均自动刷新旧缓存页签', async () => {
    const cli = createMockCli()
    const reusedToken = 'ReusedTokenValueThatIsAtLeast32CharsLong1234'
    const host = mockHost({
      storage: {
        'mindtree.serverBinding.v1': {
          port: 0,
          token: reusedToken
        }
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            now: () => 9999,
            backgroundSync: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      await handle!.ensureServerRunning()
      const status = await worker.request('mindtree.getMainViewStatus')
      assert.equal(status.running, true)
      assert.ok(status.url)
      const current = new URL(status.url)
      const currentVersion = current.searchParams.get('v')
      assert.ok(currentVersion)

      // Simulate an already-open tab with the EXACT same port + token, but missing/old ?v=
      cli.browserTabs = [
        {
          browserPageId: 'cached-same-port-tab',
          index: 0,
          url: `${current.origin}/mindtree?token=${encodeURIComponent(current.searchParams.get('token')!)}&tree=demo_arch_tree&theme=dark`,
          title: '脉络 · MindTree — 旧前端缓存页签',
          active: true,
          worktreeId: 'folder:bot-tech-lead',
          loaded: true
        }
      ]

      const healed = await handle!.reattachExistingTabs()
      assert.equal(healed, 1)
      assert.equal(cli.navigatedTabs.length, 1)
      assert.equal(cli.navigatedTabs[0].pageId, 'cached-same-port-tab')
      assert.ok(cli.navigatedTabs[0].url.includes(`v=${currentVersion}`))
      assert.match(cli.navigatedTabs[0].url, /tree=demo_arch_tree/)
      assert.match(cli.navigatedTabs[0].url, /theme=dark/)

      // Re-running reattach when version already matches must be a no-op
      const healedAgain = await handle!.reattachExistingTabs()
      assert.equal(healedAgain, 0)
      assert.equal(cli.navigatedTabs.length, 1)

      // Simulate stale ?v=oldhash when user clicks openMainView -> navigates in-place instead of silent reuse
      cli.browserTabs[0].url = `${current.origin}/mindtree?token=${encodeURIComponent(current.searchParams.get('token')!)}&v=oldhash0000&tree=demo_arch_tree`
      const opened = await worker.request('mindtree.openMainView', { treeId: 'demo_arch_tree' })
      assert.equal(opened.reused, true)
      assert.equal(cli.navigatedTabs.length, 2)
      assert.ok(cli.navigatedTabs[1].url.includes(`v=${currentVersion}`))
    } finally {
      await worker.deactivate()
    }
  })

  test('历史脏数据自愈：节点 chatId 为 msg_... 时，进入原聊窗/刷新/提炼/合回主线均可自动回查真实聊窗并原地修正且零数据丢失', async () => {
    const cli = createMockCli()
    const realRootUuid = '4e023849-b4eb-4192-a5c6-b7dc435b6b6f'
    const realOpenFailUuid = '1100dd4b-1465-45da-8c4e-08a8463a7751'
    const realDispatchErrUuid = '29b3b448-2334-417b-9858-da1e51ccaf16'

    cli.listChats = async (botName: string) => {
      if (botName !== '架构助手') return []
      return [
        {
          id: realOpenFailUuid,
          title: 'plugin:mindtree: [脉络·拍板] 进入原聊窗失败',
          lastActivityAt: 20000,
          lastSaid: '已定位 msg_ 误提取问题，正在修复。',
          home: false,
          closed: false
        },
        {
          id: realDispatchErrUuid,
          title: 'plugin:mindtree: [脉络·问明白] 分叉派发bot报错',
          lastActivityAt: 19000,
          lastSaid: '结论：派发通道已畅通，可正常回传结论。',
          home: false,
          closed: true
        },
        {
          id: realRootUuid,
          title: 'Orca 决策树式 AI 交互',
          lastActivityAt: 18000,
          lastSaid: '主线内容',
          home: false,
          closed: false
        },
        {
          id: '0b69b0c3-f806-4978-a761-1c367e43afe7',
          title: 'Home',
          lastActivityAt: 25000,
          home: true,
          closed: false
        }
      ]
    }

    // Build a tree matching the real polluted storage shape + an untouched second tree
    let tree = createTree({
      id: 'tree_real',
      title: 'Orca 决策树式 AI 交互',
      rootBotName: '架构助手',
      rootChatId: 'msg_root_dirty_999',
      rootChatTitle: 'Orca 决策树式 AI 交互',
      now: 1000
    })
    const n1 = addChildNode(tree, tree.rootId, {
      id: 'node_open_fail',
      role: 'decision',
      title: '进入原聊窗失败',
      prompt: '修复 has no chat msg_...',
      now: 1100
    })
    tree = markNodeDispatched(n1.tree, n1.node.id, {
      botName: '架构助手',
      chatId: 'msg_69d00f614f63',
      chatTitle: '进入原聊窗失败',
      dispatchedAt: 1200
    })
    const n2 = addChildNode(tree, tree.rootId, {
      id: 'node_dispatch_err',
      role: 'explore',
      title: '分叉派发bot报错',
      prompt: '确认是否能正常派发',
      now: 1300
    })
    tree = markNodeDispatched(n2.tree, n2.node.id, {
      botName: '架构助手',
      chatId: 'msg_51a75cbf57d4',
      chatTitle: '分叉派发bot报错',
      dispatchedAt: 1400
    })
    const untouchedTree = createTree({
      id: 'tree_other',
      title: '另一棵无关决策树',
      rootBotName: '架构助手',
      now: 900
    })

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree, untouchedTree],
            prefs: {
              viewMode: 'mindmap',
              closeChildChatOnDecide: false,
              activeTreeId: 'tree_real'
            }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, { cli, ai: mockAi, now: () => 30000 })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Open dirty node WITHOUT treeId/nodeId -> heals in-place and opens real UUID
      const openRes = await worker.request('mindtree.openChat', {
        botName: '架构助手',
        chatId: 'msg_69d00f614f63',
        focus: true
      })
      assert.equal(openRes.ok, true)
      assert.equal(openRes.healed, true)
      assert.equal(openRes.chatId, realOpenFailUuid)
      assert.equal(cli.opened.length, 1)
      assert.equal(cli.opened[0].chatId, realOpenFailUuid)

      const afterOpen = await worker.request('mindtree.loadState')
      assert.equal(afterOpen.trees.length, 2, '自愈绝不能丢失其他决策树')
      const healedTree1 = afterOpen.trees.find((t) => t.id === 'tree_real')!
      assert.equal(healedTree1.nodes['node_open_fail'].chatId, realOpenFailUuid)
      assert.equal(
        healedTree1.nodes['node_open_fail'].chatTitle,
        'plugin:mindtree: [脉络·拍板] 进入原聊窗失败'
      )
      assert.equal(healedTree1.nodes['node_open_fail'].prompt, '修复 has no chat msg_...')

      // 2. Refresh chatting heals remaining dirty node `msg_51a75cbf57d4` and flips it to waiting
      const refRes = await worker.request('mindtree.refreshChatting', { treeId: 'tree_real' })
      assert.ok(refRes.tree)
      assert.equal(refRes.tree.nodes['node_dispatch_err'].chatId, realDispatchErrUuid)
      assert.equal(refRes.tree.nodes['node_dispatch_err'].status, 'waiting')
      assert.ok(refRes.changedNodeIds.includes('node_dispatch_err'))

      // 3. Merge to main with dirty rootChatId heals rootChatId and sends to real root UUID
      const mergeRes = await worker.request('mindtree.mergeToMain', {
        treeId: 'tree_real',
        nodeIds: ['node_open_fail'],
        summaryText: '已修复 msg_ 误存问题'
      })
      assert.equal(mergeRes.chatId, realRootUuid)
      assert.equal(mergeRes.tree.rootChatId, realRootUuid)
      assert.equal(mergeRes.tree.nodes[mergeRes.tree.rootId].chatId, realRootUuid)
      assert.equal(cli.sentExisting.length, 1)
      assert.equal(cli.sentExisting[0].chatId, realRootUuid)

      // 4. Unmatchable dirty msg_... returns clear error without corrupting state
      await assert.rejects(
        () =>
          worker.request('mindtree.openChat', {
            botName: '架构助手',
            chatId: 'msg_nonexistent000'
          }),
        /不是有效聊窗/
      )
    } finally {
      await worker.deactivate()
    }
  })

  test('MainView HTTP POST /api/chats/open 打开脏 msg_... 节点时自动自愈并返回最新 state', async () => {
    const cli = createMockCli()
    const realUuid = '1100dd4b-1465-45da-8c4e-08a8463a7751'
    cli.listChats = async () => [
      {
        id: realUuid,
        title: 'plugin:mindtree: [脉络·拍板] 进入原聊窗失败',
        lastActivityAt: 20000,
        home: false,
        closed: false
      }
    ]

    let tree = createTree({
      id: 'tree_http_heal',
      title: '测试自愈',
      rootBotName: '架构助手',
      now: 1000
    })
    const n1 = addChildNode(tree, tree.rootId, {
      id: 'node_dirty_http',
      role: 'decision',
      title: '进入原聊窗失败',
      now: 1100
    })
    tree = markNodeDispatched(n1.tree, n1.node.id, {
      botName: '架构助手',
      chatId: 'msg_69d00f614f63',
      chatTitle: '进入原聊窗失败',
      dispatchedAt: 1200
    })

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, { cli, ai: mockAi, now: () => 30000 })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      const opened = await worker.request('mindtree.openMainView', { treeId: tree.id })
      const parsedUrl = new URL(opened.url)
      const token = parsedUrl.searchParams.get('token')!
      const baseUrl = `${parsedUrl.protocol}//${parsedUrl.host}`

      const res = await fetch(`${baseUrl}/api/chats/open`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          botName: '架构助手',
          chatId: 'msg_69d00f614f63',
          focus: true,
          treeId: tree.id,
          nodeId: 'node_dirty_http'
        })
      })
      assert.equal(res.status, 200)
      const json = (await res.json()) as {
        ok: boolean
        healed?: boolean
        chatId?: string
        state?: { trees: Array<{ id: string; nodes: Record<string, { chatId?: string }> }> }
      }
      assert.equal(json.ok, true)
      assert.equal(json.healed, true)
      assert.equal(json.chatId, realUuid)
      assert.equal(
        json.state?.trees.find((t) => t.id === tree.id)?.nodes['node_dirty_http'].chatId,
        realUuid
      )
      assert.equal(cli.opened[0]?.chatId, realUuid)
    } finally {
      await worker.deactivate()
    }
  })

  test('persistHealedNodeChat 与 distillConclusion 同步刷新状态不锁死，且 worktree ps 异常优雅降级', async () => {
    const cli = createMockCli()
    const realUuid1 = '1100dd4b-1465-45da-8c4e-08a8463a7751'
    const realUuid2 = '29b3b448-2334-417b-9858-da1e51ccaf16'

    cli.listChats = async () => [
      {
        id: realUuid1,
        title: 'plugin:mindtree: [脉络·拍板] 进入原聊窗失败',
        lastActivityAt: 20000,
        lastSaid: '已修复完成，请主人确认。',
        lastTurn: { state: 'settled', at: 20000, outcome: 'success' },
        home: false,
        closed: false
      },
      {
        id: realUuid2,
        title: 'plugin:mindtree: [脉络·问明白] 分叉派发bot报错',
        lastActivityAt: 21000,
        lastSaid: '派发已通，请拍板。',
        lastTurn: { state: 'settled', at: 21000, outcome: 'success' },
        home: false,
        closed: false
      }
    ]
    // Simulate worktree ps failure -> must gracefully degrade to bot chats snapshot without throwing
    cli.listChatRuntimeStates = async () => {
      throw new Error('worktree ps temporary timeout')
    }

    let tree = createTree({
      id: 'tree_no_lock',
      title: '自愈与提炼防锁死测试',
      rootBotName: '架构助手',
      now: 1000
    })
    const n1 = addChildNode(tree, tree.rootId, {
      id: 'node_heal',
      role: 'decision',
      title: '进入原聊窗失败',
      now: 1100
    })
    tree = markNodeDispatched(n1.tree, n1.node.id, {
      botName: '架构助手',
      chatId: 'msg_dirty_heal_1',
      chatTitle: '进入原聊窗失败',
      dispatchedAt: 1200
    })
    const n2 = addChildNode(tree, tree.rootId, {
      id: 'node_distill',
      role: 'explore',
      title: '分叉派发bot报错',
      now: 1300
    })
    tree = markNodeDispatched(n2.tree, n2.node.id, {
      botName: '架构助手',
      chatId: realUuid2,
      chatTitle: '分叉派发bot报错',
      dispatchedAt: 1400
    })

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            now: () => 30000,
            backgroundSync: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. openChat triggers persistHealedNodeChat -> heals UUID AND flips chatting -> waiting (NOT locked)
      const openRes = await worker.request('mindtree.openChat', {
        botName: '架构助手',
        chatId: 'msg_dirty_heal_1',
        treeId: tree.id,
        nodeId: 'node_heal'
      })
      assert.equal(openRes.healed, true)
      const afterHeal = await worker.request('mindtree.loadState')
      assert.equal(afterHeal.trees[0].nodes['node_heal'].chatId, realUuid1)
      assert.equal(afterHeal.trees[0].nodes['node_heal'].status, 'waiting')

      // 2. distillConclusion updates lastSaid AND flips chatting -> waiting (NOT locked)
      const distRes = await worker.request('mindtree.distillConclusion', {
        treeId: tree.id,
        nodeId: 'node_distill'
      })
      assert.match(distRes.conclusion, /派发已通/)
      const afterDistill = await worker.request('mindtree.loadState')
      assert.equal(afterDistill.trees[0].nodes['node_distill'].status, 'waiting')
    } finally {
      await worker.deactivate()
    }
  })

  test('后台定时调度器与全树同步：子 Worker 活跃时保持 chatting，结束后自动翻 waiting，追问后自动回翻 chatting', async () => {
    const cli = createMockCli()
    let phase: 'worker_running' | 'settled' | 'followup' = 'worker_running'

    cli.listChats = async (botName: string) => {
      if (botName !== '架构助手') return []
      if (phase === 'worker_running') {
        return [
          {
            id: 'chat-a',
            title: '[脉络·拍板] 分叉 A',
            lastActivityAt: 5000,
            lastSaid: '🚀 已派出子 Worker 去执行。',
            lastTurn: { state: 'settled', at: 5000, outcome: 'success' },
            closed: false
          },
          {
            id: 'chat-b',
            title: '[脉络·拍板] 分叉 B',
            lastActivityAt: 5100,
            lastSaid: '已完成审查，请拍板。',
            lastTurn: { state: 'settled', at: 5100, outcome: 'success' },
            closed: false
          }
        ]
      }
      if (phase === 'settled') {
        return [
          {
            id: 'chat-a',
            title: '[脉络·拍板] 分叉 A',
            lastActivityAt: 6000,
            lastSaid: '✅ 全部搞定，等你拍板。',
            lastTurn: { state: 'settled', at: 6000, outcome: 'success' },
            closed: false
          },
          {
            id: 'chat-b',
            title: '[脉络·拍板] 分叉 B',
            lastActivityAt: 5100,
            lastSaid: '已完成审查，请拍板。',
            lastTurn: { state: 'settled', at: 5100, outcome: 'success' },
            closed: false
          }
        ]
      }
      return [
        {
          id: 'chat-a',
          title: '[脉络·拍板] 分叉 A',
          lastActivityAt: 7000,
          lastSaid: '✅ 全部搞定，等你拍板。',
          lastTurn: { state: 'open', at: 7000 },
          closed: false
        },
        {
          id: 'chat-b',
          title: '[脉络·拍板] 分叉 B',
          lastActivityAt: 5100,
          lastSaid: '已完成审查，请拍板。',
          lastTurn: { state: 'settled', at: 5100, outcome: 'success' },
          closed: false
        }
      ]
    }

    cli.listChatRuntimeStates = async () => {
      if (phase === 'worker_running') {
        return {
          'chat-a': { agentActive: false, hasActiveChildWorker: true, rawState: 'done' },
          'chat-b': { agentActive: false, hasActiveChildWorker: false, rawState: 'done' }
        }
      }
      if (phase === 'settled') {
        return {
          'chat-a': { agentActive: false, hasActiveChildWorker: false, rawState: 'done' },
          'chat-b': { agentActive: false, hasActiveChildWorker: false, rawState: 'done' }
        }
      }
      return {
        'chat-a': { agentActive: true, hasActiveChildWorker: false, rawState: 'working' },
        'chat-b': { agentActive: false, hasActiveChildWorker: false, rawState: 'done' }
      }
    }

    let t1 = createTree({ id: 'tree_1', title: '树 1', rootBotName: '架构助手', now: 1000 })
    const a = addChildNode(t1, t1.rootId, { id: 'node_a', role: 'decision', title: '分叉 A', now: 1100 })
    t1 = markNodeDispatched(a.tree, a.node.id, {
      botName: '架构助手',
      chatId: 'chat-a',
      dispatchedAt: 2000
    })

    let t2 = createTree({ id: 'tree_2', title: '树 2', rootBotName: '架构助手', now: 1200 })
    const b = addChildNode(t2, t2.rootId, { id: 'node_b', role: 'decision', title: '分叉 B', now: 1300 })
    t2 = markNodeDispatched(b.tree, b.node.id, {
      botName: '架构助手',
      chatId: 'chat-b',
      dispatchedAt: 2100
    })

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [t1, t2],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: 'tree_1' }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            now: () => 9000,
            backgroundSync: {
              enabled: true,
              chattingIntervalMs: 30,
              waitingIntervalMs: 40
            }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // Full-tree refresh without treeId updates BOTH trees:
      // node_a stays chatting (active child worker), node_b flips to waiting
      const r1 = await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual(r1.waitingNodeIds, ['node_b'])
      const s1 = await worker.request('mindtree.loadState')
      assert.equal(s1.trees.find((t) => t.id === 'tree_1')!.nodes['node_a'].status, 'chatting')
      assert.equal(s1.trees.find((t) => t.id === 'tree_2')!.nodes['node_b'].status, 'waiting')

      // Child worker finishes -> background scheduler automatically flips node_a to waiting
      phase = 'settled'
      await new Promise((r) => setTimeout(r, 90))
      const s2 = await worker.request('mindtree.loadState')
      assert.equal(s2.trees.find((t) => t.id === 'tree_1')!.nodes['node_a'].status, 'waiting')

      // Owner sends follow-up in chat-a -> background waiting scheduler automatically flips node_a back to chatting
      phase = 'followup'
      await new Promise((r) => setTimeout(r, 110))
      const s3 = await worker.request('mindtree.loadState')
      assert.equal(s3.trees.find((t) => t.id === 'tree_1')!.nodes['node_a'].status, 'chatting')
    } finally {
      await worker.deactivate()
    }
  })

  test('两阶段无阻塞自动提炼：阶段1秒落盘 distilling，阶段2全量历史重炼、手改保护、并发精准 patch 与 AI 失败不冲坏旧内容', async () => {
    let round = 1
    let releaseDistill!: () => void
    let distillStarted!: () => void
    let aiMode: 'ok' | 'fail' = 'ok'
    const historyReadCalls: string[] = []
    const aiInputs: Array<{ msgCount: number; limited?: boolean; allowFallback?: boolean }> = []

    const cli = createMockCli()
    cli.listChats = async () => [
      {
        id: 'chat-auto-1',
        title: 'plugin:mindtree: [脉络·拍板] 自动提炼验证',
        lastActivityAt: round === 1 ? 10_000 : round === 2 ? 20_000 : 30_000,
        lastSaid:
          round === 1
            ? '第一轮回复：建议采用 1A 方案。'
            : round === 2
              ? '第二轮追问：补充了手改冲突提示条细节。'
              : '第三轮追问：AI 暂时不可用测试。',
        lastTurn: {
          state: 'settled',
          at: round === 1 ? 10_000 : round === 2 ? 20_000 : 30_000,
          outcome: 'success'
        }
      }
    ]
    cli.readChatHistory = async (chatId) => {
      historyReadCalls.push(chatId)
      return {
        limited: round === 2,
        state: 'done',
        messages: [
          { role: 'user', text: '讨论自动提炼方案' },
          { role: 'assistant', text: `第 ${round} 轮全量对话结论。` }
        ]
      }
    }

    let gatePromise = new Promise<void>((r) => {
      releaseDistill = r
    })
    let startedPromise = new Promise<void>((r) => {
      distillStarted = r
    })

    const gatedAi: AiAssist = {
      splitFirstLevel: mockAi.splitFirstLevel,
      async distillConclusion(params) {
        aiInputs.push({
          msgCount: params.messages?.length ?? 0,
          limited: params.limited,
          allowFallback: params.allowHeuristicFallback
        })
        if (round === 1) {
          distillStarted()
          await gatePromise
        }
        if (aiMode === 'fail') {
          return {
            conclusion: '',
            source: 'heuristic',
            aiFailed: true,
            error: '模拟 AI 超时'
          }
        }
        return {
          source: 'ai',
          conclusion: `- 第 ${round} 轮自动要点 A\n- 第 ${round} 轮自动要点 B`
        }
      }
    }

    let tree = createTree({ id: 'tree_auto', title: '自动提炼测试树', rootBotName: '架构助手', now: 1000 })
    const b1 = addChildNode(tree, tree.rootId, { id: 'node_auto', role: 'decision', title: '自动提炼验证', now: 1100 })
    const b2 = addChildNode(b1.tree, tree.rootId, { id: 'node_other', role: 'explore', title: '并发编辑节点', now: 1200 })
    tree = markNodeDispatched(b2.tree, 'node_auto', {
      botName: '架构助手',
      chatId: 'chat-auto-1',
      dispatchedAt: 5000
    })

    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: 'tree_auto' }
          })
        )
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: gatedAi,
            now: () => 50_000,
            backgroundSync: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // Phase 1: refreshChatting returns IMMEDIATELY with status='waiting' & distillMeta.status='distilling'
      const r1 = await worker.request('mindtree.refreshChatting', { treeId: 'tree_auto' })
      assert.deepEqual(r1.waitingNodeIds, ['node_auto'])
      assert.equal(r1.tree!.nodes['node_auto'].status, 'waiting')
      assert.equal(r1.tree!.nodes['node_auto'].distillMeta?.status, 'distilling')

      // Wait until background distill actually starts, then simulate concurrent user edit on ANOTHER node
      await startedPromise
      const midState = await worker.request('mindtree.loadState')
      const midTree = midState.trees[0]
      midTree.nodes['node_other'].title = '主人并发修改后的标题'
      await worker.request('mindtree.saveState', { trees: [midTree], prefs: midState.prefs })

      // Release Phase 2 AI completion
      releaseDistill()
      await handle!.waitForIdleDistills()

      const afterR1 = await worker.request('mindtree.loadState')
      const n1 = afterR1.trees[0].nodes['node_auto']
      assert.equal(n1.conclusion, '- 第 1 轮自动要点 A\n- 第 1 轮自动要点 B')
      assert.equal(n1.distillMeta?.status, 'idle')
      assert.equal(n1.distillMeta?.lastAutoText, '- 第 1 轮自动要点 A\n- 第 1 轮自动要点 B')
      assert.equal(
        afterR1.trees[0].nodes['node_other'].title,
        '主人并发修改后的标题',
        '阶段 2 写回必须重新 loadStoredState 精确 patch，绝不覆盖其他节点并发修改'
      )
      assert.equal(historyReadCalls.length, 1)
      assert.equal(aiInputs[0].msgCount, 2)
      assert.equal(aiInputs[0].allowFallback, true)

      // User manually edits conclusion -> round 2 follow-up (waiting -> waiting) stages pendingAutoConclusion
      const editedTree = afterR1.trees[0]
      editedTree.nodes['node_auto'].conclusion = '- 主人亲手改写的核心记录'
      await worker.request('mindtree.saveState', { trees: [editedTree], prefs: afterR1.prefs })

      round = 2
      await worker.request('mindtree.refreshChatting', { treeId: 'tree_auto' })
      await handle!.waitForIdleDistills()

      const afterR2 = await worker.request('mindtree.loadState')
      const n2 = afterR2.trees[0].nodes['node_auto']
      assert.equal(n2.conclusion, '- 主人亲手改写的核心记录', '严禁覆盖主人手改内容')
      assert.equal(n2.distillMeta?.pendingAutoConclusion, '- 第 2 轮自动要点 A\n- 第 2 轮自动要点 B')
      assert.equal(aiInputs[1].limited, true)
      assert.equal(aiInputs[1].allowFallback, false)

      // Round 3: AI fails while node already has conclusion -> NEVER overwrite old conclusion!
      round = 3
      aiMode = 'fail'
      await worker.request('mindtree.refreshChatting', { treeId: 'tree_auto' })
      await handle!.waitForIdleDistills()

      const afterR3 = await worker.request('mindtree.loadState')
      const n3 = afterR3.trees[0].nodes['node_auto']
      assert.equal(n3.conclusion, '- 主人亲手改写的核心记录', 'AI 失败时严禁冲坏已有核心记录')
      assert.equal(n3.distillMeta?.status, 'error')
      assert.match(n3.distillMeta?.errorMessage ?? '', /模拟 AI 超时/)
    } finally {
      await worker.deactivate()
    }
  })

  test('后台提炼队列严格限制并发上限为 2，且提炼中途被锁定定案的节点绝不写回覆盖', async () => {
    let activeCalls = 0
    let peakActiveCalls = 0
    const resolvers: Array<() => void> = []

    const cli = createMockCli()
    cli.listChats = async () => [
      {
        id: 'chat-q1',
        title: '分叉1',
        lastActivityAt: 10_000,
        lastSaid: '分叉1回复',
        lastTurn: { state: 'settled', at: 10_000, outcome: 'success' }
      },
      {
        id: 'chat-q2',
        title: '分叉2',
        lastActivityAt: 10_001,
        lastSaid: '分叉2回复',
        lastTurn: { state: 'settled', at: 10_001, outcome: 'success' }
      },
      {
        id: 'chat-q3',
        title: '分叉3',
        lastActivityAt: 10_002,
        lastSaid: '分叉3回复',
        lastTurn: { state: 'settled', at: 10_002, outcome: 'success' }
      }
    ]

    const slowAi: AiAssist = {
      splitFirstLevel: mockAi.splitFirstLevel,
      async distillConclusion({ nodeTitle }) {
        activeCalls += 1
        peakActiveCalls = Math.max(peakActiveCalls, activeCalls)
        await new Promise<void>((r) => {
          resolvers.push(r)
        })
        activeCalls -= 1
        return {
          source: 'ai',
          conclusion: `- ${nodeTitle}自动提炼要点`
        }
      }
    }

    let tree = createTree({ id: 'tree_q', title: '并发队列测试', rootBotName: '架构助手', now: 1000 })
    for (const i of [1, 2, 3]) {
      const added = addChildNode(tree, tree.rootId, {
        id: `n_q${i}`,
        role: 'decision',
        title: `分叉${i}`,
        now: 1000 + i
      })
      tree = markNodeDispatched(added.tree, `n_q${i}`, {
        botName: '架构助手',
        chatId: `chat-q${i}`,
        dispatchedAt: 5000
      })
    }

    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: 'tree_q' }
          })
        )
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: slowAi,
            now: () => 60_000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: true, maxConcurrency: 2 }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      await worker.request('mindtree.refreshChatting', { treeId: 'tree_q' })
      // Wait a tick for first 2 tasks to enter slowAi
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(peakActiveCalls, 2, '同时运行的提炼任务不得超过并发上限 2')

      // Lock n_q1 as decided while its distillation is still in-flight
      const cur = await worker.request('mindtree.loadState')
      const locked = decideNode(cur.trees[0], 'n_q1', '主人中途拍板锁定', 61_000)
      await worker.request('mindtree.saveState', { trees: [locked], prefs: cur.prefs })

      // Release all tasks progressively
      while (resolvers.length > 0) {
        const fn = resolvers.shift()!
        fn()
        await new Promise((r) => setTimeout(r, 15))
      }
      await handle!.waitForIdleDistills()

      assert.equal(peakActiveCalls, 2)
      const finalState = await worker.request('mindtree.loadState')
      const finalTree = finalState.trees[0]
      assert.equal(finalTree.nodes['n_q1'].status, 'decided')
      assert.equal(finalTree.nodes['n_q1'].conclusion, '主人中途拍板锁定', '中途锁定定案的节点严禁被旧提炼结果覆盖')
      assert.equal(finalTree.nodes['n_q1'].distillMeta?.pendingAutoConclusion, undefined)
      assert.equal(finalTree.nodes['n_q2'].conclusion, '- 分叉2自动提炼要点')
      assert.equal(finalTree.nodes['n_q3'].conclusion, '- 分叉3自动提炼要点')
    } finally {
      await worker.deactivate()
    }
  })

  test('自动提炼与手动提炼走完全统一的清洗、Prompt、后处理与兜底链路，产出一致的极简大白话核心结论', async () => {
    const noisyHistory = [
      { role: 'user' as const, text: '帮我决定分叉类型要不要合并。' },
      { role: 'assistant' as const, text: '🚀 **已派出**：去分析分叉类型是否重叠，完成后回来汇报。' },
      {
        role: 'user' as const,
        text: '──── From: structworker_abc (worker_done) ────\nSubject: 完成调研\n改了 src/core/types.ts，48 条单测全绿，main 分支未提交。'
      },
      {
        role: 'assistant' as const,
        text: '任务已经回报完成，我先核验一下详细的验收证据，确认无误就马上整理成大白话向你汇报。'
      },
      {
        role: 'assistant' as const,
        text: [
          '💡 **直接说结论**：「拍板」和「备选方案」定位重叠，合并成一类最省心。',
          '',
          '### ✨ 最终方案',
          '- **收成三种类型**：分叉类型统一收成「问明白 / 定方案 / 改功能」这 3 种，开分叉时不用再纠结怎么选。',
          '- **历史兼容**：已有旧节点的展示逻辑平滑兼容，不用手动迁移。',
          '',
          '### 📍 改动落点',
          '`orca-mindtree` 主工作区 / `main` 分支，暂未提交推送。',
          '',
          '### 🧪 测得怎样',
          '共通过 48 条单测，validate/check 全绿。',
          '',
          '📎 需要看改动文件清单或技术细节，随时告诉我。'
        ].join('\n')
      }
    ]

    const cli = createMockCli()
    cli.listChats = async () => [
      {
        id: 'chat-unified-1',
        title: 'plugin:mindtree: [脉络·拍板] 分叉类型精简',
        lastActivityAt: 80_000,
        lastSaid: noisyHistory[noisyHistory.length - 1].text,
        lastTurn: { state: 'settled', at: 80_000, outcome: 'success' }
      }
    ]
    cli.readChatHistory = async () => ({
      limited: false,
      state: 'done',
      messages: noisyHistory
    })

    const capturedPrompts: string[] = []
    let aiAvailable = true
    const realAi = createAiAssist({
      invokeModel: async (prompt) => {
        capturedPrompts.push(prompt)
        if (!aiAvailable) return null
        return [
          '以下是核心结论：',
          '- 已派发任务完成调研。',
          '- **定论**：「拍板」和「备选方案」重复，决定合并精简。',
          '- 分叉类型统一收成「问明白 / 定方案 / 改功能」三种，开叉更省心。',
          '- 旧节点平滑兼容，不需要手动迁移。',
          '- 修改了 src/core/types.ts，48 条单测全部通过。'
        ].join('\n')
      }
    })

    let tree = createTree({ id: 'tree_unified', title: '统一提炼口径验证', rootBotName: '架构助手', now: 1000 })
    const b1 = addChildNode(tree, tree.rootId, {
      id: 'node_unified',
      role: 'decision',
      title: '分叉类型精简',
      prompt: '确认拍板与备选方案是否合并',
      now: 1100
    })
    tree = markNodeDispatched(b1.tree, 'node_unified', {
      botName: '架构助手',
      chatId: 'chat-unified-1',
      dispatchedAt: 5000
    })

    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: 'tree_unified' }
          })
        )
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: realAi,
            now: () => 90_000,
            backgroundSync: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Trigger auto-distill via refreshChatting (from empty conclusion -> fresh mode)
      await worker.request('mindtree.refreshChatting', { treeId: 'tree_unified' })
      await handle!.waitForIdleDistills()
      const afterAuto = await worker.request('mindtree.loadState')
      const autoConclusion = afterAuto.trees[0].nodes['node_unified'].conclusion

      // 2. Clear conclusion back to empty and trigger manual distill -> exact same prompt & output as auto-distill
      const clearedTree = updateNode(
        afterAuto.trees[0],
        'node_unified',
        { conclusion: '' },
        90_100
      )
      await worker.request('mindtree.saveState', { trees: [clearedTree], prefs: afterAuto.prefs })
      const manualFreshRes = await worker.request('mindtree.distillConclusion', {
        treeId: 'tree_unified',
        nodeId: 'node_unified'
      })
      assert.equal(capturedPrompts.length, 2)
      assert.equal(
        capturedPrompts[0],
        capturedPrompts[1],
        '相同起点状态下自动提炼与手动提炼发给模型的 Prompt 必须完全一致'
      )
      assert.equal(
        autoConclusion,
        manualFreshRes.conclusion,
        '自动提炼与手动提炼最终落盘的核心记录必须完全一致'
      )

      // 3. Trigger manual distill again on the already-populated node -> enters incremental merge mode & stays idempotent
      const manualRepeatRes = await worker.request('mindtree.distillConclusion', {
        treeId: 'tree_unified',
        nodeId: 'node_unified'
      })
      assert.equal(capturedPrompts.length, 3)
      assert.match(capturedPrompts[2], /增量合并模式/)
      assert.match(capturedPrompts[2], /问明白 \/ 定方案 \/ 改功能/)
      assert.equal(
        manualRepeatRes.conclusion,
        autoConclusion,
        '已有定论时重复点击手动提炼必须幂等去重，不得重复追加'
      )

      const lines = autoConclusion.split('\n').filter(Boolean)
      assert.equal(lines.length, 1, `单节点自动/手动提炼必须严格为 1 条，实际：${autoConclusion}`)
      assert.ok(!/^\d+[.)、．]\s*/.test(lines[0]), `单节点不应带序号前缀：${lines[0]}`)
      assert.ok(!/^(?:结论|定论|方案|改动点|原因|背景|留意)[：:]/.test(lines[0]), `单节点不应带标签前缀：${lines[0]}`)
      assert.ok(!autoConclusion.includes('已派发'))
      assert.ok(!autoConclusion.includes('已派出'))
      assert.ok(!autoConclusion.includes('src/core/types.ts'))
      assert.ok(!autoConclusion.includes('48 条单测'))
      assert.ok(!autoConclusion.includes('改动文件清单'))
      assert.match(autoConclusion, /问明白 \/ 定方案 \/ 改功能/)

      // 4. Also verify heuristic fallback path via worker preserves existing conclusions, stays strictly 1 line & idempotent
      aiAvailable = false
      const fallbackRes = await worker.request('mindtree.distillConclusion', {
        treeId: 'tree_unified',
        nodeId: 'node_unified'
      })
      assert.equal(fallbackRes.source, 'heuristic')
      const fallbackLines = fallbackRes.conclusion.split('\n').filter(Boolean)
      assert.equal(fallbackLines.length, 1, `单节点本地兜底提炼必须严格为 1 条，实际：${fallbackRes.conclusion}`)
      assert.ok(!/^\d+[.)、．]\s*/.test(fallbackLines[0]), `单节点本地兜底不应带序号前缀：${fallbackLines[0]}`)
      assert.ok(!/^(?:结论|定论|方案|改动点|原因|背景|留意)[：:]/.test(fallbackLines[0]), `单节点本地兜底不应带标签前缀：${fallbackLines[0]}`)
      assert.match(fallbackRes.conclusion, /问明白 \/ 定方案 \/ 改功能/)
      const fallbackRepeatRes = await worker.request('mindtree.distillConclusion', {
        treeId: 'tree_unified',
        nodeId: 'node_unified'
      })
      assert.equal(
        fallbackRepeatRes.conclusion,
        fallbackRes.conclusion,
        '本地兜底连续重复提炼必须幂等'
      )
    } finally {
      await worker.deactivate()
    }
  })

  test('1A + 2B + 3A 端到端级联重炼：防抖合并、自底向上顺序、零子节点 N+1 读史、手改保护、放行纯父与主线根、绝不触发冷启动风暴', async () => {
    const cli = createMockCli()
    const historyReadIds: string[] = []
    cli.readChatHistory = async (chatId) => {
      historyReadIds.push(chatId)
      return {
        limited: false,
        state: 'done',
        messages: [{ role: 'assistant', text: `聊窗 ${chatId} 的回复内容。` }]
      }
    }
    cli.listChats = async () => [
      {
        id: 'chat-existing-wait',
        title: '历史等待子节点',
        lastActivityAt: 2000,
        lastSaid: '历史存量回复',
        lastTurn: { state: 'settled', at: 2000, outcome: 'success' }
      }
    ]

    const distilledOrder: Array<{
      nodeTitle: string
      hasParent: boolean
      descendantCount: number
      decidedCount: number
      rejectedCount: number
    }> = []

    const realAi = createAiAssist({
      invokeModel: async (prompt) => {
        const titleMatch = prompt.match(/当前分叉议题：([^\n]+)/)
        const title = titleMatch ? titleMatch[1].trim() : 'unknown'
        return [
          `1. 结论：已综合「${title}」后代子树已确认定案。`,
          '2. 方案：采用 SSE 单向流与 Redis Stream 热缓冲。'
        ].join('\n')
      }
    })
    const spyAi: AiAssist = {
      splitFirstLevel: realAi.splitFirstLevel,
      async distillConclusion(params) {
        distilledOrder.push({
          nodeTitle: params.nodeTitle,
          hasParent: Boolean(params.lineage?.parentContext),
          descendantCount: params.lineage?.descendants.length ?? 0,
          decidedCount: params.lineage?.totalDecidedCount ?? 0,
          rejectedCount: params.lineage?.totalRejectedCount ?? 0
        })
        return realAi.distillConclusion(params)
      }
    }

    // Build a legacy tree that ALREADY has 1 decided child + 1 waiting child at cold start
    let tree = createTree({
      id: 'tree_cascade',
      title: '消息平台总架构',
      rootBotName: '架构助手',
      now: 1000
    })
    const pPure = addChildNode(tree, tree.rootId, {
      id: 'p_pure',
      role: 'decision',
      title: '传输与存储纯父节点',
      now: 1100
    })
    const cLegacyDec = addChildNode(pPure.tree, 'p_pure', {
      id: 'c_legacy_dec',
      role: 'decision',
      title: '历史已定案子项',
      now: 1110
    })
    const cWait = addChildNode(cLegacyDec.tree, 'p_pure', {
      id: 'c_wait',
      role: 'decision',
      title: '待拍板子项',
      now: 1120
    })
    const c1 = addChildNode(cWait.tree, 'p_pure', {
      id: 'c_new_1',
      role: 'decision',
      title: '推送协议选型',
      now: 1130
    })
    const c2 = addChildNode(c1.tree, 'p_pure', {
      id: 'c_new_2',
      role: 'decision',
      title: '长轮询备选',
      now: 1140
    })
    tree = decideNode(c2.tree, 'c_legacy_dec', '1. 方案：热消息采用 Redis Stream 缓冲。', 1150)
    tree = updateNode(
      tree,
      'c_wait',
      {
        status: 'waiting',
        botName: '架构助手',
        chatId: 'chat-existing-wait',
        lastSaid: '历史存量回复',
        lastActivityAt: 2000
      },
      1160
    )
    // Pre-populate root with a hand-edited conclusion to verify 1A manual-edit protection on root
    tree = updateNode(
      tree,
      tree.rootId,
      { conclusion: '1. 结论：主人亲手写的主线定论（受保护）。' },
      1170
    )

    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: 'tree_cascade' }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: spyAi,
            now: () => 50_000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: true, maxConcurrency: 1, cascadeDebounceMs: 45 }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Cold-start refresh on legacy tree with pre-decided child MUST NOT trigger any cascade storm
      await worker.request('mindtree.refreshChatting', { treeId: 'tree_cascade' })
      await new Promise((r) => setTimeout(r, 80))
      await handle!.waitForIdleDistills()
      assert.equal(distilledOrder.length, 0, '冷启动历史老树绝不能触发全树重炼风暴')

      // 2. Editing unlocked waiting draft MUST NOT trigger parent cascade (strict 1A, NOT 1C)
      const s0 = await worker.request('mindtree.loadState')
      const draftTree = updateNode(s0.trees[0], 'c_wait', { conclusion: '1. 结论：未锁定草稿。' }, 51_000)
      await worker.request('mindtree.saveState', { trees: [draftTree], prefs: s0.prefs })
      await new Promise((r) => setTimeout(r, 80))
      await handle!.waitForIdleDistills()
      assert.equal(distilledOrder.length, 0, '未锁定子节点草稿变化绝不能触发父节点级联重炼')

      // 3. Rapid burst: decide c_new_1 AND reject c_new_2 within debounce window -> coalesced into ONE run per ancestor, strictly bottom-up (p_pure -> root)
      const s1 = await worker.request('mindtree.loadState')
      const tDec1 = decideNode(s1.trees[0], 'c_new_1', '1. 方案：推送主通道确定用 SSE 单向流。', 52_000)
      await worker.request('mindtree.saveState', { trees: [tDec1], prefs: s1.prefs })
      await new Promise((r) => setTimeout(r, 15))
      const tRej2 = rejectNode(tDec1, 'c_new_2', '轮询空请求开销太高', 52_015)
      await worker.request('mindtree.saveState', { trees: [tRej2], prefs: s1.prefs })

      // Wait for debounce + sequential queue execution
      await new Promise((r) => setTimeout(r, 90))
      await handle!.waitForIdleDistills()

      assert.equal(distilledOrder.length, 2, '两次快速连续变更应防抖合并，每个受影响祖先只跑 1 次')
      assert.deepEqual(
        distilledOrder.map((d) => d.nodeTitle),
        ['传输与存储纯父节点', '消息平台总架构'],
        '必须严格按自底向上顺序入队执行（纯父节点 -> 主线根节点）'
      )
      assert.equal(distilledOrder[0].hasParent, true)
      assert.equal(distilledOrder[0].decidedCount, 2)
      assert.equal(distilledOrder[0].rejectedCount, 1)
      assert.equal(distilledOrder[1].hasParent, false)
      assert.equal(
        historyReadIds.length,
        0,
        '纯父节点与未绑聊窗的根节点综合提炼绝不对任何子节点发起 N+1 次 readChatHistory'
      )

      const sAfterCascade = await worker.request('mindtree.loadState')
      const cascadedTree = sAfterCascade.trees[0]
      // Pure parent `todo` node had empty conclusion -> silently overwritten!
      assert.match(cascadedTree.nodes['p_pure'].conclusion, /已综合「传输与存储纯父节点」/)
      assert.equal(cascadedTree.nodes['p_pure'].distillMeta?.status, 'idle')
      assert.ok(cascadedTree.nodes['p_pure'].distillMeta?.subtreeSourceVersion?.startsWith('st1:3:'))

      // Root node had manual conclusion -> protected! Candidate staged in pendingAutoConclusion!
      assert.equal(
        cascadedTree.nodes[cascadedTree.rootId].conclusion,
        '1. 结论：主人亲手写的主线定论（受保护）。',
        '主线根节点手改过必须受 1A 保护，严禁直接覆写'
      )
      assert.match(
        cascadedTree.nodes[cascadedTree.rootId].distillMeta?.pendingAutoConclusion ?? '',
        /已综合「消息平台总架构」/
      )

      // 4. Manual distill on pure `todo` parent without chat works through the exact same unified pipeline
      const manualPure = await worker.request('mindtree.distillConclusion', {
        treeId: 'tree_cascade',
        nodeId: 'p_pure'
      })
      assert.equal(manualPure.source, 'ai')
      assert.match(manualPure.conclusion, /传输与存储纯父节点/)
      assert.equal(historyReadIds.length, 0, '手动提炼纯父节点同样绝不读取子节点聊窗历史')

      // 5. Resetting a decided child back to todo triggers debounced cascade again
      const beforeResetCount = distilledOrder.length
      const sBeforeReset = await worker.request('mindtree.loadState')
      const tReset = resetNodeStatus(sBeforeReset.trees[0], 'c_new_1', 55_000)
      await worker.request('mindtree.saveState', { trees: [tReset], prefs: sBeforeReset.prefs })
      await new Promise((r) => setTimeout(r, 90))
      await handle!.waitForIdleDistills()
      assert.equal(distilledOrder.length, beforeResetCount + 2)
      assert.equal(distilledOrder[distilledOrder.length - 2].decidedCount, 1)
    } finally {
      await worker.deactivate()
    }
  })

  test('方案一默认值与一次性迁移：新用户默认 true，老数据无标记+false 一次迁为 true（尊重 settings=false），已标记后手动改 false 永久不回弹', async () => {
    const cli = createMockCli()

    // 1. 全新空存储 + 未配置 setting -> 默认 true 且打上 autoCloseDefaultMigrated=true
    const freshHost = mockHost()
    let freshHandle: RegisteredWorkerHandle | null = null
    const freshWorker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          freshHandle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: false }
          })
        },
        async deactivate() {
          await freshHandle?.dispose()
        }
      },
      { host: freshHost }
    )
    try {
      const loaded = await freshWorker.request('mindtree.loadState')
      assert.equal(loaded.settings.closeChildChatOnDecide, true)
      assert.equal(loaded.prefs.closeChildChatOnDecide, true)
      assert.equal(loaded.prefs.autoCloseDefaultMigrated, true)
    } finally {
      await freshWorker.deactivate()
    }

    // 2. 老用户存量数据（无 autoCloseDefaultMigrated 标记，prefs.closeChildChatOnDecide=false），插件 settings 为默认/true -> 自动一次性迁为 true
    const legacyHost = mockHost({
      settings: { closeChildChatOnDecide: true, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': {
          version: 1,
          trees: [],
          prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false }
        }
      }
    })
    let legacyHandle: RegisteredWorkerHandle | null = null
    const legacyWorker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          legacyHandle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: false }
          })
        },
        async deactivate() {
          await legacyHandle?.dispose()
        }
      },
      { host: legacyHost }
    )
    try {
      const migrated = await legacyWorker.request('mindtree.loadState')
      assert.equal(migrated.prefs.closeChildChatOnDecide, true)
      assert.equal(migrated.prefs.autoCloseDefaultMigrated, true)

      // 通过真实 MainView HTTP POST /api/prefs 手动取消勾选（设为 false）-> 永久保持 false 且保留标记
      const opened = await legacyWorker.request('mindtree.openMainView', {})
      const parsedUrl = new URL(opened.url)
      const token = parsedUrl.searchParams.get('token')!
      const baseUrl = `${parsedUrl.protocol}//${parsedUrl.host}`
      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      }

      const offRes = await fetch(`${baseUrl}/api/prefs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ closeChildChatOnDecide: false })
      })
      assert.equal(offRes.status, 200)
      const offJson = (await offRes.json()) as {
        prefs: { closeChildChatOnDecide: boolean; autoCloseDefaultMigrated?: boolean }
      }
      assert.equal(offJson.prefs.closeChildChatOnDecide, false)
      assert.equal(offJson.prefs.autoCloseDefaultMigrated, true)

      // 再次读取（模拟重载）-> 绝不回弹为 true
      const afterOff = await legacyWorker.request('mindtree.loadState')
      assert.equal(afterOff.prefs.closeChildChatOnDecide, false)
      assert.equal(afterOff.prefs.autoCloseDefaultMigrated, true)

      // 再次通过 /api/prefs 手动勾回 true -> 保留标记并生效
      const onRes = await fetch(`${baseUrl}/api/prefs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ closeChildChatOnDecide: true })
      })
      assert.equal(onRes.status, 200)
      const afterOn = await legacyWorker.request('mindtree.loadState')
      assert.equal(afterOn.prefs.closeChildChatOnDecide, true)
      assert.equal(afterOn.prefs.autoCloseDefaultMigrated, true)
    } finally {
      await legacyWorker.deactivate()
    }

    // 3. 老数据无标记 + false，但用户在插件 settings 中显式设为 false -> 尊重插件设置，不强改
    const settingFalseHost = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': {
          version: 1,
          trees: [],
          prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false }
        }
      }
    })
    let settingFalseHandle: RegisteredWorkerHandle | null = null
    const settingFalseWorker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          settingFalseHandle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: false }
          })
        },
        async deactivate() {
          await settingFalseHandle?.dispose()
        }
      },
      { host: settingFalseHost }
    )
    try {
      const loaded = await settingFalseWorker.request('mindtree.loadState')
      assert.equal(loaded.settings.closeChildChatOnDecide, false)
      assert.equal(loaded.prefs.closeChildChatOnDecide, false)
      assert.equal(loaded.prefs.autoCloseDefaultMigrated, true)
    } finally {
      await settingFalseWorker.deactivate()
    }

    // 4. 已带 autoCloseDefaultMigrated=true 且 closeChildChatOnDecide=false -> 永久保持 false
    const optedOutHost = mockHost({
      settings: { closeChildChatOnDecide: true, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': {
          version: 1,
          trees: [],
          prefs: {
            viewMode: 'mindmap',
            closeChildChatOnDecide: false,
            autoCloseDefaultMigrated: true
          }
        }
      }
    })
    let optedOutHandle: RegisteredWorkerHandle | null = null
    const optedOutWorker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          optedOutHandle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: false }
          })
        },
        async deactivate() {
          await optedOutHandle?.dispose()
        }
      },
      { host: optedOutHost }
    )
    try {
      const loaded = await optedOutWorker.request('mindtree.loadState')
      assert.equal(loaded.settings.closeChildChatOnDecide, true)
      assert.equal(loaded.prefs.closeChildChatOnDecide, false)
      assert.equal(loaded.prefs.autoCloseDefaultMigrated, true)
    } finally {
      await optedOutWorker.deactivate()
    }
  })

  test('时机一全闭环：chatting→waiting 自动收窗、不阻断提炼、refused/异常降级且后续轮询不骚扰、二轮追问再次自动收窗、严格隔离自愈与手动提炼', async () => {
    const cli = createMockCli()
    const closeCalls: string[] = []
    let closeBehavior: Record<string, 'ok' | 'refused' | 'throw'> = {
      '11111111-1111-4111-8111-111111111111': 'ok',
      '22222222-2222-4222-8222-222222222222': 'refused',
      '33333333-3333-4333-8333-333333333333': 'throw',
      '44444444-4444-4444-8444-444444444444': 'ok'
    }

    let phase: 'round1_done' | 'poll_again' | 'round2_followup' | 'round2_done' = 'round1_done'
    cli.listChats = async () => [
      {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'plugin:mindtree: [脉络·拍板] 节点1-正常收起',
        lastActivityAt: phase === 'round1_done' || phase === 'poll_again' ? 10_000 : phase === 'round2_followup' ? 20_000 : 30_000,
        lastSaid:
          phase === 'round2_done' ? '第二轮追问已答复完成，请拍板。' : '第一轮已完成，推荐方案 A。',
        lastTurn:
          phase === 'round2_followup'
            ? { state: 'open', at: 20_000 }
            : { state: 'settled', at: phase === 'round2_done' ? 30_000 : 10_000, outcome: 'success' },
        closed: phase === 'poll_again'
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        title: 'plugin:mindtree: [脉络·拍板] 节点2-正在查看被拒',
        lastActivityAt: 10_100,
        lastSaid: '已完成，但主人正看着聊窗。',
        lastTurn: { state: 'settled', at: 10_100, outcome: 'success' },
        closed: false
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        title: 'plugin:mindtree: [脉络·拍板] 节点3-关窗抛异常',
        lastActivityAt: 10_200,
        lastSaid: '已完成，但关窗 CLI 异常。',
        lastTurn: { state: 'settled', at: 10_200, outcome: 'success' },
        closed: false
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        title: 'plugin:mindtree: [脉络·拍板] 节点4-本就已关闭',
        lastActivityAt: 10_300,
        lastSaid: '已完成且聊窗原本已关闭。',
        lastTurn: { state: 'settled', at: 10_300, outcome: 'success' },
        closed: true
      },
      {
        id: '55555555-5555-4555-8555-555555555555',
        title: 'plugin:mindtree: [脉络·问明白] 节点5-隔离测试',
        lastActivityAt: 10_400,
        lastSaid: '用于测试自愈与手动提炼隔离。',
        lastTurn: { state: 'settled', at: 10_400, outcome: 'success' },
        closed: false
      }
    ]

    cli.closeChat = async (botName, chatId) => {
      closeCalls.push(chatId)
      cli.closed.push({ botName, chatId })
      const behavior = closeBehavior[chatId] ?? 'ok'
      if (behavior === 'refused') {
        return { closed: false, refused: true, reason: 'someone is looking at it' }
      }
      if (behavior === 'throw') {
        throw new Error('simulated close CLI failure')
      }
      return { closed: true }
    }

    let tree = createTree({
      id: 'tree_auto_close',
      title: '自动收窗全链路验证',
      rootBotName: '架构助手',
      now: 1000
    })
    const addDispatched = (id: string, title: string, chatId: string) => {
      const added = addChildNode(tree, tree.rootId, { id, role: 'decision', title, now: 1100 })
      tree = markNodeDispatched(added.tree, added.node.id, {
        botName: '架构助手',
        chatId,
        chatTitle: title,
        dispatchedAt: 2000
      })
    }
    addDispatched('n1', '节点1-正常收起', '11111111-1111-4111-8111-111111111111')
    addDispatched('n2', '节点2-正在查看被拒', '22222222-2222-4222-8222-222222222222')
    addDispatched('n3', '节点3-关窗抛异常', '33333333-3333-4333-8333-333333333333')
    addDispatched('n4', '节点4-本就已关闭', '44444444-4444-4444-8444-444444444444')

    // 另一棵树用于严格验证 persistHealedNodeChat & distillConclusion 绝不触发自动关窗
    let isoTree = createTree({
      id: 'tree_iso',
      title: '隔离路径验证树',
      rootBotName: '架构助手',
      now: 1000
    })
    const nIsoDistill = addChildNode(isoTree, isoTree.rootId, {
      id: 'n_iso_distill',
      role: 'explore',
      title: '节点5-隔离测试',
      now: 1100
    })
    isoTree = markNodeDispatched(nIsoDistill.tree, nIsoDistill.node.id, {
      botName: '架构助手',
      chatId: '55555555-5555-4555-8555-555555555555',
      chatTitle: '节点5-隔离测试',
      dispatchedAt: 2000
    })
    const nIsoHeal = addChildNode(isoTree, isoTree.rootId, {
      id: 'n_iso_heal',
      role: 'explore',
      title: '节点5-隔离测试',
      now: 1150
    })
    isoTree = markNodeDispatched(nIsoHeal.tree, nIsoHeal.node.id, {
      botName: '架构助手',
      chatId: 'msg_dirty_iso_5',
      chatTitle: '节点5-隔离测试',
      dispatchedAt: 2000
    })

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree, isoTree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: true, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            now: () => 40_000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: true }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. 隔离检查：先在 isoTree 上调用 distillConclusion 与 openChat(触发 persistHealedNodeChat)，
      //    两者内部调用 applyChatStatusRefresh 把 chatting 翻为 waiting，但绝不可误触发 closeChat！
      await worker.request('mindtree.distillConclusion', {
        treeId: 'tree_iso',
        nodeId: 'n_iso_distill'
      })
      await worker.request('mindtree.openChat', {
        botName: '架构助手',
        chatId: 'msg_dirty_iso_5',
        treeId: 'tree_iso',
        nodeId: 'n_iso_heal'
      })
      assert.equal(closeCalls.length, 0, 'distillConclusion 与 persistHealedNodeChat 绝不可误触发自动关窗')

      // 2. 第一轮完结刷新（针对 tree_auto_close）：
      //    - n1: 成功自动收起，chatClosed=true，且自动提炼照常完成
      //    - n2: Orca refused -> 翻为 waiting，chatClosed 保持 false
      //    - n3: CLI 抛异常 -> 静默降级，仍翻为 waiting 且缓存 lastSaid，chatClosed 保持 false
      //    - n4: listChats 已显示 closed=true -> 跳过 closeChat
      const r1 = await worker.request('mindtree.refreshChatting', { treeId: 'tree_auto_close' })
      await handle!.waitForIdleDistills()

      assert.deepEqual(r1.autoClosedNodeIds, ['n1'])
      assert.deepEqual(
        closeCalls,
        [
          '11111111-1111-4111-8111-111111111111',
          '22222222-2222-4222-8222-222222222222',
          '33333333-3333-4333-8333-333333333333'
        ],
        'n4 已关闭必须跳过，n1/n2/n3 各尝试一次'
      )

      const s1 = await worker.request('mindtree.loadState')
      const t1 = s1.trees.find((t) => t.id === 'tree_auto_close')!
      assert.equal(t1.nodes['n1'].status, 'waiting')
      assert.equal(t1.nodes['n1'].chatClosed, true)
      assert.match(t1.nodes['n1'].lastSaid ?? '', /第一轮已完成/)
      assert.ok(t1.nodes['n1'].conclusion.length > 0, '自动关窗绝不能阻断自动核心记录提炼')

      assert.equal(t1.nodes['n2'].status, 'waiting')
      assert.equal(t1.nodes['n2'].chatClosed, false, 'refused 后必须保持 chatClosed=false')

      assert.equal(t1.nodes['n3'].status, 'waiting')
      assert.equal(t1.nodes['n3'].chatClosed, false)
      assert.match(t1.nodes['n3'].lastSaid ?? '', /关窗 CLI 异常/)

      assert.equal(t1.nodes['n4'].status, 'waiting')
      assert.equal(t1.nodes['n4'].chatClosed, true)

      // 3. 后续 30s 轮询：n2 / n3 已是 waiting 状态，绝不再反复调用 closeChat 骚扰用户
      phase = 'poll_again'
      const callsBeforePoll = closeCalls.length
      await worker.request('mindtree.refreshChatting', { treeId: 'tree_auto_close' })
      assert.equal(closeCalls.length, callsBeforePoll, 'waiting 节点后续轮询绝不可反复尝试关窗')

      // 4. 二轮追问闭环：用户点「进入原聊窗」重开 n1 -> 自动清除 chatClosed=false
      await worker.request('mindtree.openChat', {
        botName: '架构助手',
        chatId: '11111111-1111-4111-8111-111111111111',
        treeId: 'tree_auto_close',
        nodeId: 'n1'
      })
      const sReopened = await worker.request('mindtree.loadState')
      assert.equal(
        sReopened.trees.find((t) => t.id === 'tree_auto_close')!.nodes['n1'].chatClosed,
        false,
        '进入原聊窗重开后必须清除 chatClosed'
      )

      // 继续追问 -> 翻回 chatting
      phase = 'round2_followup'
      await worker.request('mindtree.refreshChatting', { treeId: 'tree_auto_close' })
      const sFollowup = await worker.request('mindtree.loadState')
      assert.equal(
        sFollowup.trees.find((t) => t.id === 'tree_auto_close')!.nodes['n1'].status,
        'chatting'
      )

      // 第二轮再次完结 -> chatting -> waiting -> 再次自动收起 n1
      phase = 'round2_done'
      const r2 = await worker.request('mindtree.refreshChatting', { treeId: 'tree_auto_close' })
      await handle!.waitForIdleDistills()
      assert.deepEqual(r2.autoClosedNodeIds, ['n1'])
      assert.equal(
        closeCalls.filter((id) => id === '11111111-1111-4111-8111-111111111111').length,
        2,
        '二轮追问完结后应再次自动收起子聊窗'
      )
      const s2 = await worker.request('mindtree.loadState')
      const n1After2 = s2.trees.find((t) => t.id === 'tree_auto_close')!.nodes['n1']
      assert.equal(n1After2.status, 'waiting')
      assert.equal(n1After2.chatClosed, true)
      assert.match(n1After2.lastSaid ?? '', /第二轮追问已答复完成/)
    } finally {
      await worker.deactivate()
    }
  })

  test('全局开关关闭（closeChildChatOnDecide=false）时，chatting→waiting 绝不自动调用 closeChat', async () => {
    const cli = createMockCli()
    let closeCount = 0
    cli.closeChat = async () => {
      closeCount += 1
      return { closed: true }
    }
    cli.listChats = async () => [
      {
        id: '66666666-6666-4666-8666-666666666666',
        title: 'plugin:mindtree: [脉络·拍板] 关闭开关验证',
        lastActivityAt: 10_000,
        lastSaid: '已回复完结。',
        lastTurn: { state: 'settled', at: 10_000, outcome: 'success' },
        closed: false
      }
    ]

    let tree = createTree({
      id: 'tree_toggle_off',
      title: '关闭自动关窗测试',
      rootBotName: '架构助手',
      now: 1000
    })
    const n = addChildNode(tree, tree.rootId, {
      id: 'n_off',
      role: 'decision',
      title: '关闭开关验证',
      now: 1100
    })
    tree = markNodeDispatched(n.tree, n.node.id, {
      botName: '架构助手',
      chatId: '66666666-6666-4666-8666-666666666666',
      dispatchedAt: 2000
    })

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: {
              viewMode: 'mindmap',
              closeChildChatOnDecide: false,
              autoCloseDefaultMigrated: true,
              activeTreeId: tree.id
            }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            now: () => 20_000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      const res = await worker.request('mindtree.refreshChatting', { treeId: 'tree_toggle_off' })
      assert.deepEqual(res.waitingNodeIds, ['n_off'])
      assert.equal(res.autoClosedNodeIds, undefined)
      assert.equal(closeCount, 0)
      assert.equal(res.tree?.nodes['n_off'].status, 'waiting')
      assert.equal(res.tree?.nodes['n_off'].chatClosed, false)
    } finally {
      await worker.deactivate()
    }
  })

  test('跨 Bot / 跨工作区打开大视图时优先切回并聚焦已有页签，绝不重复新开页签', async () => {
    const cli = createMockCli()
    const demoTrees = buildDemoTrees(1_798_372_800_000)
    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: demoTrees,
            prefs: {
              viewMode: 'mindmap',
              closeChildChatOnDecide: false,
              activeTreeId: demoTrees[0].id
            }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            now: () => 9999,
            backgroundSync: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Create initial MindTree tab inside Bot A (`folder:bot-tech-lead`)
      const created = await worker.request('mindtree.openMainView', {
        treeId: demoTrees[0].id,
        theme: 'dark'
      })
      assert.equal(created.reused, false)
      assert.equal(created.browserPageId, 'page-1')
      assert.equal(cli.createdTabs.length, 1)

      // 2. User switches into Bot B (`folder:bot-web`) and clicks openMainView
      cli.activeWorktree = {
        worktreeId: 'folder:bot-web',
        selector: 'folder:bot-web',
        displayName: '前端助手',
        workspaceKind: 'folder-workspace'
      }
      cli.callOrder.length = 0

      const crossRes = await worker.request('mindtree.openMainView', {
        treeId: demoTrees[0].id,
        theme: 'dark'
      })
      assert.equal(crossRes.reused, true)
      assert.equal(crossRes.browserPageId, 'page-1')
      assert.equal(cli.createdTabs.length, 1, '跨 Bot 绝不能重复新开第二个大视图页签')
      assert.equal(cli.listBrowserTabsQueries.at(-1), 'all', '必须跨所有工作区查询已有页签')
      assert.deepEqual(cli.activatedWorktrees, ['folder:bot-tech-lead'])
      assert.deepEqual(cli.callOrder, ['activate:folder:bot-tech-lead', 'switch:page-1'])
      assert.equal(cli.switchedTabs.at(-1)?.worktreeSelector, 'folder:bot-tech-lead')
      assert.equal(cli.switchedTabs.at(-1)?.focus, true)

      // 3. When multiple historical MindTree tabs exist across workspaces, pick deterministically by treeId
      const existingUrl = new URL(created.url)
      existingUrl.searchParams.set('tree', demoTrees[1].id)
      cli.browserTabs.push({
        browserPageId: 'page-hist-git',
        index: 2,
        url: existingUrl.toString(),
        title: '脉络 · MindTree',
        active: false,
        worktreeId: 'repo1::/tmp/mindtree',
        loaded: true
      })
      cli.callOrder.length = 0

      const multiRes = await worker.request('mindtree.openMainView', {
        treeId: demoTrees[1].id,
        theme: 'dark'
      })
      assert.equal(multiRes.reused, true)
      assert.equal(multiRes.browserPageId, 'page-hist-git')
      assert.equal(cli.createdTabs.length, 1)
      assert.deepEqual(cli.callOrder, ['activate:repo1::/tmp/mindtree', 'switch:page-hist-git'])
      assert.equal(cli.switchedTabs.at(-1)?.worktreeSelector, 'id:repo1::/tmp/mindtree')
    } finally {
      await worker.deactivate()
    }
  })

  test('mindtree.extractParentOptions 放宽长回复截断、按优先级回退并命中短时缓存', async () => {
    const cli = createMockCli()
    let capturedMaxChars: number | undefined
    const pad = '这里补充该候选方案的实现细节、运维边界与兼容性分析。'.repeat(42)
    const longAssistantReply = [
      '### 方案 A：弹窗内双模式',
      pad,
      '### 方案 B：升级顶栏拆叉',
      pad,
      '### 方案 C：中间位置关键方案（不可被 1800 字截断）',
      '用于验证放宽截断后能完整识别出第 3 个方案。',
      pad,
      '### 方案 D：右侧栏快捷卡片',
      '适合高频轻量拆解。'
    ].join('\n\n')

    cli.readChatHistory = async (_chatId, opts) => {
      capturedMaxChars = opts?.maxChars
      return {
        messages: [
          { role: 'user', text: '给我几个可行方案' },
          { role: 'assistant', text: '🚀 **已派出**：正在整理候选方案，完成后马上汇报。' },
          { role: 'assistant', text: longAssistantReply }
        ],
        limited: false
      }
    }

    let aiExtractCalls = 0
    const customAi = createAiAssist({
      invokeModel: async (prompt) => {
        aiExtractCalls += 1
        assert.ok(
          prompt.includes('方案 C：中间位置关键方案'),
          '发给 AI 的父回复正文必须完整保留中间选项'
        )
        return JSON.stringify([
          { title: '方案 A：弹窗内双模式', summary: '4 处入口直达', suggestedRole: 'decision' },
          { title: '方案 B：升级顶栏拆叉', summary: '单建极简', suggestedRole: 'decision' },
          { title: '方案 C：中间位置关键方案', summary: '验证长回复不截断', suggestedRole: 'decision' },
          { title: '方案 D：右侧栏快捷卡片', summary: '高频轻量', suggestedRole: 'decision' }
        ])
      }
    })

    let tree = createTree({
      id: 'tree_opt_extract',
      title: '多选项拆分设计',
      rootBotName: '架构助手',
      now: 1000
    })
    const parentAdded = addChildNode(tree, tree.rootId, {
      id: 'parent_with_chat',
      role: 'decision',
      title: '交互方向讨论',
      now: 1100
    })
    tree = markNodeDispatched(parentAdded.tree, 'parent_with_chat', {
      botName: '架构助手',
      chatId: 'chat-parent-long',
      dispatchedAt: 1200
    })
    const emptyParentAdded = addChildNode(tree, tree.rootId, {
      id: 'parent_empty',
      role: 'explore',
      title: '尚未回复的父节点',
      now: 1300
    })
    tree = emptyParentAdded.tree

    let clock = 10_000
    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: customAi,
            now: () => clock,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. First call reads history with maxChars=8000 and calls AI once
      const first = await worker.request('mindtree.extractParentOptions', {
        treeId: tree.id,
        parentId: 'parent_with_chat'
      })
      assert.equal(capturedMaxChars, 8000)
      assert.equal(first.sourceType, 'history')
      assert.equal(first.usedEngine, 'ai')
      assert.equal(first.cached, false)
      assert.equal(first.options.length, 4)
      assert.equal(aiExtractCalls, 1)

      // 2. Second call within TTL hits memory cache -> cached: true & AI not invoked again
      clock += 5_000
      const second = await worker.request('mindtree.extractParentOptions', {
        treeId: tree.id,
        parentId: 'parent_with_chat'
      })
      assert.equal(second.cached, true)
      assert.equal(second.options.length, 4)
      assert.equal(aiExtractCalls, 1)

      // 3. Empty parent node returns empty options + warning, zero fabrication
      const emptyRes = await worker.request('mindtree.extractParentOptions', {
        treeId: tree.id,
        parentId: 'parent_empty'
      })
      assert.equal(emptyRes.sourceType, 'empty')
      assert.equal(emptyRes.options.length, 0)
      assert.ok(emptyRes.warning && emptyRes.warning.includes('父节点还没有 AI 回复'))
    } finally {
      await worker.deactivate()
    }
  })

  test('dispatchNodes 对同一 Bot 严格串行顺序派发杜绝并发串绑，跨 Bot 仍可并行且保持结果顺序', async () => {
    const cli = createMockCli()
    const inFlightByBot = new Map<string, number>()
    const maxConcurrentByBot = new Map<string, number>()
    let globalMaxConcurrent = 0
    let globalInFlight = 0
    const callOrder: string[] = []
    let chatSeq = 1

    cli.sendToNewChat = async (botName, subject, body) => {
      cli.sentNew.push({ botName, subject, body })
      const curBot = (inFlightByBot.get(botName) ?? 0) + 1
      inFlightByBot.set(botName, curBot)
      maxConcurrentByBot.set(botName, Math.max(maxConcurrentByBot.get(botName) ?? 0, curBot))

      globalInFlight += 1
      globalMaxConcurrent = Math.max(globalMaxConcurrent, globalInFlight)
      callOrder.push(`start:${botName}:${subject}`)

      await new Promise((resolve) => setTimeout(resolve, 25))

      callOrder.push(`end:${botName}:${subject}`)
      inFlightByBot.set(botName, Math.max(0, (inFlightByBot.get(botName) ?? 1) - 1))
      globalInFlight = Math.max(0, globalInFlight - 1)
      return { chatId: `serial-chat-${chatSeq++}`, chatTitle: subject, raw: { ok: true } }
    }

    let tree = createTree({
      id: 'tree_serial_dispatch',
      title: '串行防串绑验证',
      rootBotName: '架构助手',
      now: 1000
    })
    const n1 = addChildNode(tree, tree.rootId, { id: 'n1', role: 'decision', title: '选项 A', botName: '架构助手', now: 1100 })
    tree = n1.tree
    const n2 = addChildNode(tree, tree.rootId, { id: 'n2', role: 'decision', title: '选项 B', botName: '架构助手', now: 1200 })
    tree = n2.tree
    const n3 = addChildNode(tree, tree.rootId, { id: 'n3', role: 'decision', title: '选项 C', botName: '架构助手', now: 1300 })
    tree = n3.tree
    const n4 = addChildNode(tree, tree.rootId, { id: 'n4', role: 'explore', title: '跨Bot选项 D', botName: '前端助手', now: 1400 })
    tree = n4.tree

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            now: () => 5000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Dispatch 3 nodes to the SAME bot -> max concurrency for that bot MUST be 1
      const sameBotRes = await worker.request('mindtree.dispatchNodes', {
        treeId: tree.id,
        nodeIds: ['n1', 'n2', 'n3'],
        targetBotName: '架构助手'
      })
      assert.equal(maxConcurrentByBot.get('架构助手'), 1, '同一 Bot 批量派发必须严格串行（并发=1）')
      assert.deepEqual(
        sameBotRes.results.map((r) => r.nodeId),
        ['n1', 'n2', 'n3']
      )
      assert.equal(new Set(sameBotRes.results.map((r) => r.chatId)).size, 3)

      // Verify strict start/end alternation for same bot
      assert.match(callOrder[0], /^start:架构助手:.*选项 A/)
      assert.match(callOrder[1], /^end:架构助手:.*选项 A/)
      assert.match(callOrder[2], /^start:架构助手:.*选项 B/)
      assert.match(callOrder[3], /^end:架构助手:.*选项 B/)

      // 2. Dispatch across 2 DIFFERENT bots simultaneously (using node default bots when targetBotName is empty)
      globalMaxConcurrent = 0
      const n5 = addChildNode(sameBotRes.tree, sameBotRes.tree.rootId, {
        id: 'n5',
        role: 'decision',
        title: '选项 E',
        botName: '架构助手',
        now: 1500
      })
      await worker.request('mindtree.saveState', {
        trees: [n5.tree],
        prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
      })
      const crossBotRes = await worker.request('mindtree.dispatchNodes', {
        treeId: tree.id,
        nodeIds: ['n5', 'n4'],
        targetBotName: ''
      })
      assert.equal(crossBotRes.results.length, 2)
      assert.equal(globalMaxConcurrent, 2, '不同 Bot 之间仍可并发派发')
      assert.equal(maxConcurrentByBot.get('架构助手'), 1)
      assert.equal(maxConcurrentByBot.get('前端助手'), 1)
    } finally {
      await worker.deactivate()
    }
  })

  test('HTTP /api/nodes/decide 与 /api/nodes/reject 自动触发上级父节点提炼、实时 SSE 推送，且 AI 降级兜底绝不回滚定案/否决', async () => {
    const cli = createMockCli()
    let aiMode: 'ok' | 'fail' = 'ok'
    const realAi = createAiAssist({
      invokeModel: async (prompt) => {
        if (aiMode === 'fail') return null
        if (prompt.includes('孙节点登录限流') && prompt.includes('否决旧轮询')) {
          return [
            '1. 改动点：「孙节点登录限流」接口新增滑窗限流保护。',
            '2. 取舍：已否决「否决旧轮询」（空转开销太高）。'
          ].join('\n')
        }
        return '1. 改动点：「孙节点登录限流」接口新增滑窗限流保护。'
      }
    })

    // 3-level tree: root -> p_mid -> c_sub -> g_leaf, plus sibling c_rej under p_mid
    let tree = createTree({
      id: 'tree_http_cascade',
      title: 'HTTP 级联自动提炼验证',
      rootBotName: '架构助手',
      now: 1000
    })
    const pMid = addChildNode(tree, tree.rootId, {
      id: 'p_mid',
      role: 'implement',
      title: '一级父模块',
      now: 1100
    })
    const cSub = addChildNode(pMid.tree, 'p_mid', {
      id: 'c_sub',
      role: 'implement',
      title: '二级子模块',
      now: 1110
    })
    const gLeaf = addChildNode(cSub.tree, 'c_sub', {
      id: 'g_leaf',
      role: 'implement',
      title: '孙节点登录限流',
      now: 1120
    })
    const cRej = addChildNode(gLeaf.tree, 'p_mid', {
      id: 'c_rej',
      role: 'decision',
      title: '否决旧轮询',
      now: 1130
    })
    tree = cRej.tree

    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: realAi,
            now: () => 60_000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: true, maxConcurrency: 2, cascadeDebounceMs: 30 }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    const sseAbort = new AbortController()
    const sseStates: Array<{ pMidConclusion: string; rootConclusion: string }> = []

    try {
      const opened = await worker.request('mindtree.openMainView', { treeId: tree.id })
      const parsedUrl = new URL(opened.url)
      const token = parsedUrl.searchParams.get('token')!
      const baseUrl = `${parsedUrl.protocol}//${parsedUrl.host}`

      // Connect SSE listener to verify real-time push to frontend
      const sseRes = await fetch(`${baseUrl}/api/events`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: sseAbort.signal
      })
      assert.equal(sseRes.status, 200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let sseBuf = ''
      const readLoop = (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read()
            if (done) break
            sseBuf += decoder.decode(value, { stream: true })
            const frames = sseBuf.split('\n\n')
            sseBuf = frames.pop() ?? ''
            for (const frame of frames) {
              if (!frame.includes('event: state')) continue
              const dataLine = frame.split('\n').find((l) => l.startsWith('data: '))
              if (!dataLine) continue
              const payload = JSON.parse(dataLine.slice(6)) as { trees?: MindTree[] }
              const t = payload.trees?.find((x) => x.id === tree.id)
              if (t) {
                sseStates.push({
                  pMidConclusion: t.nodes['p_mid']?.conclusion ?? '',
                  rootConclusion: t.nodes[t.rootId]?.conclusion ?? ''
                })
              }
            }
          }
        } catch {
          // aborted on teardown
        }
      })()

      // 1. Lock grandchild g_leaf via HTTP POST /api/nodes/decide -> non-blocking immediate 200, then cascades to c_sub, p_mid, root
      const decRes = await fetch(`${baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: 'g_leaf',
          conclusion: '1. 改动点：登录接口新增滑窗限流保护。'
        })
      })
      assert.equal(decRes.status, 200)

      await new Promise((r) => setTimeout(r, 90))
      await handle!.waitForIdleDistills()

      const afterDec = await worker.request('mindtree.loadState')
      const t1 = afterDec.trees.find((t) => t.id === tree.id)!
      assert.equal(t1.nodes['g_leaf'].status, 'decided')
      assert.match(t1.nodes['c_sub'].conclusion, /孙节点登录限流/)
      assert.match(t1.nodes['p_mid'].conclusion, /孙节点登录限流/)
      assert.match(t1.nodes[t1.rootId].conclusion, /孙节点登录限流/)
      assert.ok(
        sseStates.some((s) => s.pMidConclusion.includes('孙节点登录限流')),
        'SSE 必须实时向前端推送父节点自动提炼后的最新结论'
      )

      // 2. Reject sibling c_rej via HTTP POST /api/nodes/reject while local AI is offline/failing!
      //    - Reject request MUST succeed (never rolled back)
      //    - Because p_mid's previous conclusion was auto-generated (not hand-edited), cascade falls back to local heuristic and STILL updates p_mid with the rejected exclusion!
      aiMode = 'fail'
      const rejRes = await fetch(`${baseUrl}/api/nodes/reject`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: 'c_rej',
          rejectReason: '空转开销太高'
        })
      })
      assert.equal(rejRes.status, 200)

      await new Promise((r) => setTimeout(r, 90))
      await handle!.waitForIdleDistills()

      const afterRej = await worker.request('mindtree.loadState')
      const t2 = afterRej.trees.find((t) => t.id === tree.id)!
      assert.equal(t2.nodes['c_rej'].status, 'rejected', '父节点 AI 失败绝不能回滚否决操作')
      assert.match(t2.nodes['p_mid'].conclusion, /孙节点登录限流/, '降级本地兜底必须保留已有孙节点改动点')
      assert.match(
        t2.nodes['p_mid'].conclusion,
        /已否决「否决旧轮询」.*空转开销太高/,
        '子节点否决后即使 AI 失败也应通过本地兜底更新父节点结论'
      )
      assert.ok(
        sseStates.some((s) => s.pMidConclusion.includes('已否决「否决旧轮询」')),
        'SSE 必须实时推送否决触发后的父节点新结论'
      )

      sseAbort.abort()
      await readLoop
    } finally {
      sseAbort.abort()
      await worker.deactivate()
    }
  })

  test('并发连续锁定多个子节点：同节点不重复并发推理、陈旧提炼绝不覆盖新结果且无无限递归', async () => {
    const cli = createMockCli()
    let activeOnParent = 0
    let peakActiveOnParent = 0
    let totalParentInvocations = 0
    let releaseFirstParentCall!: () => void
    let firstParentStarted!: () => void
    const firstParentStartedPromise = new Promise<void>((r) => {
      firstParentStarted = r
    })
    const firstParentGate = new Promise<void>((r) => {
      releaseFirstParentCall = r
    })

    const gatedAi: AiAssist = {
      splitFirstLevel: mockAi.splitFirstLevel,
      async distillConclusion(params) {
        if (params.nodeTitle === '并发父节点') {
          totalParentInvocations += 1
          const callNo = totalParentInvocations
          activeOnParent += 1
          peakActiveOnParent = Math.max(peakActiveOnParent, activeOnParent)
          try {
            if (callNo === 1) {
              firstParentStarted()
              await firstParentGate
              return {
                source: 'ai',
                conclusion: '1. 改动点：陈旧第1版（仅含子1）。'
              }
            }
            const names = (params.lineage?.descendants ?? []).map((d) => d.title).join('、')
            return {
              source: 'ai',
              conclusion: `1. 改动点：最新第2版（完整包含：${names}）。`
            }
          } finally {
            activeOnParent -= 1
          }
        }
        return {
          source: 'ai',
          conclusion: `1. 结论：已同步「${params.nodeTitle}」。`
        }
      }
    }

    let tree = createTree({
      id: 'tree_stale_guard',
      title: '并发防覆盖验证',
      rootBotName: '架构助手',
      now: 1000
    })
    const p = addChildNode(tree, tree.rootId, {
      id: 'p_parent',
      role: 'implement',
      title: '并发父节点',
      now: 1100
    })
    const c1 = addChildNode(p.tree, 'p_parent', {
      id: 'c_1',
      role: 'implement',
      title: '子改动一',
      now: 1110
    })
    const c2 = addChildNode(c1.tree, 'p_parent', {
      id: 'c_2',
      role: 'implement',
      title: '子改动二',
      now: 1120
    })
    tree = c2.tree

    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: gatedAi,
            now: () => 70_000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: true, maxConcurrency: 2, cascadeDebounceMs: 25 }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Lock c_1 -> wait until p_parent's first LLM call is actively running
      const s0 = await worker.request('mindtree.loadState')
      const t1 = decideNode(s0.trees[0], 'c_1', '1. 改动点：完成子改动一。', 71_000)
      await worker.request('mindtree.saveState', { trees: [t1], prefs: s0.prefs })
      await firstParentStartedPromise

      // 2. While V1 is STILL running, lock c_2 and wait past debounce window so V2 queues up
      const s1 = await worker.request('mindtree.loadState')
      const t2 = decideNode(s1.trees[0], 'c_2', '1. 改动点：完成子改动二。', 72_000)
      await worker.request('mindtree.saveState', { trees: [t2], prefs: s1.prefs })
      await new Promise((r) => setTimeout(r, 60))

      // Even with maxConcurrency=2, the same node MUST NOT run two overlapping LLM calls simultaneously
      assert.equal(peakActiveOnParent, 1, '同一父节点严禁同时并发运行两个重叠的提炼推理任务')

      // 3. Release stale V1 -> V1 must be discarded, and V2 must immediately run and win!
      releaseFirstParentCall()
      await new Promise((r) => setTimeout(r, 60))
      await handle!.waitForIdleDistills()

      const finalState = await worker.request('mindtree.loadState')
      const finalParent = finalState.trees[0].nodes['p_parent']
      assert.equal(peakActiveOnParent, 1)
      assert.equal(totalParentInvocations, 2, '只应运行 V1 与 V2，绝不产生无限循环')
      assert.match(finalParent.conclusion, /最新第2版/)
      assert.match(finalParent.conclusion, /子改动一/)
      assert.match(finalParent.conclusion, /子改动二/)
      assert.ok(!finalParent.conclusion.includes('陈旧第1版'), '陈旧提炼结果绝不能覆盖新结果')
    } finally {
      await worker.deactivate()
    }
  })

  test('端到端增量合并提炼：手动/自动/本地兜底三条路径均以 node.conclusion 为历史上下文保留旧结论、合并子节点并幂等去重', async () => {
    let round = 1
    let aiMode: 'ok' | 'offline' = 'ok'
    const capturedPrompts: string[] = []

    const cli = createMockCli()
    cli.listChats = async () => [
      {
        id: 'chat-inc-parent',
        title: '[脉络·定方案] 后端架构演进',
        lastActivityAt: round === 1 ? 10_000 : round === 2 ? 20_000 : 30_000,
        lastSaid:
          round === 1
            ? '第二轮新增定论：鉴权采用短生命周期 JWT 搭配无感刷新令牌。'
            : round === 2
              ? '第三轮新增定论：日志追踪统一接入 OpenTelemetry 采集上报。'
              : '第四轮本地兜底新增定论：核心接口增加令牌桶限流保护。',
        lastTurn: {
          state: 'settled',
          at: round === 1 ? 10_000 : round === 2 ? 20_000 : 30_000,
          outcome: 'success'
        }
      }
    ]
    cli.readChatHistory = async () => ({
      limited: false,
      state: 'done',
      messages: [
        { role: 'user', text: `第 ${round} 轮讨论` },
        {
          role: 'assistant',
          text:
            round === 1
              ? '鉴权采用短生命周期 JWT 搭配无感刷新令牌。'
              : round === 2
                ? '日志追踪统一接入 OpenTelemetry 采集上报。'
                : '核心接口增加令牌桶限流保护，防止流量突发打满连接池。'
        }
      ]
    })

    const realAi = createAiAssist({
      invokeModel: async (prompt) => {
        capturedPrompts.push(prompt)
        if (aiMode === 'offline') return null
        if (round === 1) {
          // Even if the model only returns the new point, post-processing preserves historical node.conclusion
          return '1. 方案：鉴权采用短生命周期 JWT 搭配无感刷新令牌。'
        }
        return [
          '1. 方案：首期核心服务采用模块化单体架构，降低部署复杂度。',
          '2. 方案：鉴权采用短生命周期 JWT 搭配无感刷新令牌。',
          '3. 改动点：日志追踪统一接入 OpenTelemetry 采集上报。'
        ].join('\n')
      }
    })

    let tree = createTree({
      id: 'tree_inc_merge',
      title: '增量合并端到端验证',
      rootBotName: '架构助手',
      now: 1000
    })
    const parentAdded = addChildNode(tree, tree.rootId, {
      id: 'n_parent',
      role: 'decision',
      title: '后端架构演进',
      now: 1100
    })
    tree = markNodeDispatched(parentAdded.tree, 'n_parent', {
      botName: '架构助手',
      chatId: 'chat-inc-parent',
      dispatchedAt: 5000
    })
    // Seed a hand-written historical conclusion (distillMeta.lastAutoText is intentionally absent!)
    tree = updateNode(
      tree,
      'n_parent',
      {
        status: 'waiting',
        conclusion: '1. 方案：首期核心服务采用模块化单体架构，降低部署复杂度。',
        lastActivityAt: 9_000,
        lastSaid: '第一轮历史结论已确认。'
      },
      1200
    )

    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: realAi,
            now: () => 50_000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: true, cascadeDebounceMs: 25 }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Manual distill on node with hand-written conclusion (no lastAutoText):
      //    MUST pass node.conclusion as previousConclusion, retain old conclusion & append new JWT conclusion
      const r1 = await worker.request('mindtree.distillConclusion', {
        treeId: tree.id,
        nodeId: 'n_parent'
      })
      assert.equal(r1.source, 'ai')
      assert.match(capturedPrompts[0], /模块化单体架构/, '手动提炼必须把 node.conclusion 传入历史上下文')
      assert.equal(r1.conclusion.split('\n').filter(Boolean).length, 1, '单节点手动增量提炼必须严格为 1 条')
      assert.match(r1.conclusion, /模块化单体架构/)
      assert.match(r1.conclusion, /短生命周期 JWT/)

      // 2. Repeated manual distill with no new content -> strictly idempotent
      const r1Repeat = await worker.request('mindtree.distillConclusion', {
        treeId: tree.id,
        nodeId: 'n_parent'
      })
      assert.equal(r1Repeat.conclusion, r1.conclusion, '连续重复点击提炼定论必须幂等不膨胀')

      // 3. Auto-distill on round 2 follow-up -> incrementally merges OpenTelemetry while keeping earlier 2 conclusions in strictly 1 line
      round = 2
      await worker.request('mindtree.refreshChatting', { treeId: tree.id })
      await handle!.waitForIdleDistills()
      const afterAuto = await worker.request('mindtree.loadState')
      const autoConclusion = afterAuto.trees[0].nodes['n_parent'].conclusion
      assert.equal(autoConclusion.split('\n').filter(Boolean).length, 1, '单节点自动增量提炼必须严格为 1 条')
      assert.match(autoConclusion, /模块化单体架构/)
      assert.match(autoConclusion, /短生命周期 JWT/)
      assert.match(autoConclusion, /OpenTelemetry/)

      // 4. Add newly decided & rejected child nodes + AI offline (local heuristic fallback) ->
      //    manual distill preserves all 3 historical conclusions + appends new round + child decided & rejected!
      round = 3
      aiMode = 'offline'
      let curTree = afterAuto.trees[0]
      const c1 = addChildNode(curTree, 'n_parent', {
        id: 'n_child_dec',
        role: 'decision',
        title: '热消息缓冲',
        now: 51_000
      })
      const c2 = addChildNode(c1.tree, 'n_parent', {
        id: 'n_child_rej',
        role: 'decision',
        title: '自研消息队列',
        now: 51_010
      })
      curTree = decideNode(
        c2.tree,
        'n_child_dec',
        '1. 方案：热消息采用 Redis Stream 保留 24 小时并定时归档。',
        51_100
      )
      curTree = rejectNode(curTree, 'n_child_rej', '自研维护成本过高', 51_110)
      await worker.request('mindtree.saveState', { trees: [curTree], prefs: afterAuto.prefs })

      const fallbackRes = await worker.request('mindtree.distillConclusion', {
        treeId: tree.id,
        nodeId: 'n_parent'
      })
      assert.equal(fallbackRes.source, 'heuristic')
      const fallbackLines = fallbackRes.conclusion.split('\n').filter(Boolean)
      assert.equal(fallbackLines.length, 3, '升级为带子树的混合父节点后必须严格收敛为 1 条自身对话 + 2 个底层叶子各 1 条 = 3 条')
      assert.match(fallbackRes.conclusion, /令牌桶限流/)
      assert.match(fallbackRes.conclusion, /「热消息缓冲」.*Redis Stream/)
      assert.match(fallbackRes.conclusion, /已否决「自研消息队列」.*自研维护成本过高/)
      assert.ok(!fallbackRes.conclusion.includes('模块化单体架构'), '转成父节点后不得把旧无归属历史条目永久继承')

      // Repeat fallback distill -> idempotent
      const fallbackRepeat = await worker.request('mindtree.distillConclusion', {
        treeId: tree.id,
        nodeId: 'n_parent'
      })
      assert.equal(fallbackRepeat.conclusion, fallbackRes.conclusion)
    } finally {
      await worker.deactivate()
    }
  })

  test('无模型模式（enableLocalAiAssist=false）后台自动提炼在节点已有历史定论时仍走本地兜底增量合并，不报错不覆盖', async () => {
    let round = 1
    const cli = createMockCli()
    cli.listChats = async () => [
      {
        id: 'chat-local-auto',
        title: '[脉络·定方案] 本地兜底自动增量',
        lastActivityAt: round === 1 ? 10_000 : 20_000,
        lastSaid:
          round === 1
            ? '第一轮决定采用 PostgreSQL 持久化核心业务数据。'
            : '第二轮补充：静态资源全部托管到对象存储并开启 CDN 加速。',
        lastTurn: {
          state: 'settled',
          at: round === 1 ? 10_000 : 20_000,
          outcome: 'success'
        }
      }
    ]
    cli.readChatHistory = async () => ({
      limited: false,
      state: 'done',
      messages: [
        {
          role: 'assistant',
          text:
            round === 1
              ? '第一轮决定采用 PostgreSQL 持久化核心业务数据。'
              : '第二轮补充：静态资源全部托管到对象存储并开启 CDN 加速。'
        }
      ]
    })

    let tree = createTree({
      id: 'tree_local_auto',
      title: '本地兜底自动增量验证',
      rootBotName: '架构助手',
      now: 1000
    })
    const n1 = addChildNode(tree, tree.rootId, {
      id: 'n_local',
      role: 'decision',
      title: '存储与分发',
      now: 1100
    })
    tree = markNodeDispatched(n1.tree, 'n_local', {
      botName: '架构助手',
      chatId: 'chat-local-auto',
      dispatchedAt: 5000
    })

    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: false },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: createAiAssist({ invokeModel: async () => null }),
            now: () => 70_000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: true }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // Round 1: empty node -> fresh heuristic auto-distill
      await worker.request('mindtree.refreshChatting', { treeId: tree.id })
      await handle!.waitForIdleDistills()
      const s1 = await worker.request('mindtree.loadState')
      assert.match(s1.trees[0].nodes['n_local'].conclusion, /PostgreSQL/)

      // Round 2: node already has conclusion + enableLocalAiAssist=false -> heuristic incremental auto-distill
      round = 2
      await worker.request('mindtree.refreshChatting', { treeId: tree.id })
      await handle!.waitForIdleDistills()
      const s2 = await worker.request('mindtree.loadState')
      const finalNode = s2.trees[0].nodes['n_local']
      assert.equal(finalNode.distillMeta?.status, 'idle')
      assert.equal(finalNode.conclusion.split('\n').filter(Boolean).length, 1, '无模型模式单节点增量合并必须严格为 1 条')
      assert.match(finalNode.conclusion, /PostgreSQL/, '第一轮历史结论必须完整保留')
      assert.match(finalNode.conclusion, /对象存储.*CDN/, '第二轮新结论必须增量追加')
    } finally {
      await worker.deactivate()
    }
  })

  test('closeChatWithHeal 在真实 Orca exitCode=1 契约下完成过期聊窗 ID 自愈、已关闭短路幂等与 refused 精准透传', async () => {
    const staleUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const realOpenUuid = '5552487b-4282-47c8-81af-6b983b7119a4'
    const realClosedUuid = '6662487b-4282-47c8-81af-6b983b7119b5'
    const openItemsUuid = '7772487b-4282-47c8-81af-6b983b7119c6'

    const closeArgsLog: string[] = []
    const realCli = createOrcaCli({
      binary: '/Applications/Orca.app/Contents/Resources/bin/orca',
      closeRetryDelayMs: 0,
      execFile: async (_file, args) => {
        if (args[0] === 'bot' && args[1] === 'chats' && args[2] === '--bot') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                bot: '架构助手',
                chats: [
                  {
                    id: realOpenUuid,
                    title: 'plugin:mindtree: [脉络·改功能] 点击节点自动聚焦',
                    lastActivityAt: 5000,
                    lastSaid: '已完成自动聚焦',
                    lastTurn: { state: 'settled', at: 5000, outcome: 'success' },
                    closed: false
                  },
                  {
                    id: realClosedUuid,
                    title: 'plugin:mindtree: [脉络·定方案] 历史已收起分叉',
                    lastActivityAt: 4500,
                    lastSaid: '方案已定',
                    lastTurn: { state: 'settled', at: 4500, outcome: 'success' },
                    closed: true
                  },
                  {
                    id: openItemsUuid,
                    title: 'plugin:mindtree: [脉络·改功能] 仍有未关事项的分叉',
                    lastActivityAt: 4800,
                    lastSaid: '待你确认事项关闭',
                    lastTurn: { state: 'settled', at: 4800, outcome: 'success' },
                    closed: false
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }), stderr: '' }
        }
        if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'close') {
          const targetId = args[3]
          closeArgsLog.push(targetId)
          if (targetId === staleUuid) {
            throw Object.assign(
              new Error(`Command failed: /Applications/Orca.app/Contents/Resources/bin/orca bot chats close ${targetId} --bot 架构助手 --json`),
              {
                code: 1,
                stdout: JSON.stringify({
                  ok: true,
                  result: {
                    bot: '架构助手',
                    chats: [{ chatId: targetId, title: null, status: 'refused', reason: '架构助手 has no such chat here.' }]
                  }
                }),
                stderr: ''
              }
            )
          }
          if (targetId === realOpenUuid) {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: { bot: '架构助手', chats: [{ chatId: targetId, status: 'closed' }] }
              }),
              stderr: ''
            }
          }
          if (targetId === openItemsUuid) {
            throw Object.assign(
              new Error(`Command failed: /Applications/Orca.app/Contents/Resources/bin/orca bot chats close ${targetId} --bot 架构助手 --json`),
              {
                code: 1,
                stdout: JSON.stringify({
                  ok: true,
                  result: {
                    bot: '架构助手',
                    chats: [{ chatId: targetId, title: '仍有未关事项的分叉', status: 'refused', reason: 'It has open items.' }]
                  }
                }),
                stderr: ''
              }
            )
          }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }
    })

    let tree = createTree({
      id: 'tree_close_heal',
      title: '关窗自愈与真实退出码契约测试',
      rootBotName: '架构助手',
      now: 1000
    })
    const nStale = addChildNode(tree, tree.rootId, {
      id: 'n_stale',
      role: 'implement',
      title: '点击节点自动聚焦',
      now: 1100
    })
    tree = markNodeDispatched(nStale.tree, nStale.node.id, {
      botName: '架构助手',
      chatId: staleUuid,
      chatTitle: '点击节点自动聚焦',
      dispatchedAt: 4000
    })
    const nDirtyClosed = addChildNode(tree, tree.rootId, {
      id: 'n_dirty_closed',
      role: 'decision',
      title: '历史已收起分叉',
      now: 1200
    })
    tree = markNodeDispatched(nDirtyClosed.tree, nDirtyClosed.node.id, {
      botName: '架构助手',
      chatId: 'msg_legacy_closed_99',
      chatTitle: '历史已收起分叉',
      dispatchedAt: 4000
    })
    const nOpenItems = addChildNode(tree, tree.rootId, {
      id: 'n_open_items',
      role: 'implement',
      title: '仍有未关事项的分叉',
      now: 1300
    })
    tree = markNodeDispatched(nOpenItems.tree, nOpenItems.node.id, {
      botName: '架构助手',
      chatId: openItemsUuid,
      chatTitle: '仍有未关事项的分叉',
      dispatchedAt: 4000
    })

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: true, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli: realCli,
            ai: mockAi,
            now: () => 6000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Stale UUID receives exitCode=1 `has no such chat here.` -> self-heals to realOpenUuid & closes cleanly
      const r1 = await worker.request('mindtree.closeChat', {
        botName: '架构助手',
        chatId: staleUuid,
        treeId: tree.id,
        nodeId: 'n_stale'
      })
      assert.equal(r1.closed, true)
      assert.equal(r1.chatId, realOpenUuid)
      assert.deepEqual(closeArgsLog, [staleUuid, realOpenUuid])

      // 2. Dirty msg_... whose real chat is already closed in listChats -> heals chatId & short-circuits without CLI close
      const r2 = await worker.request('mindtree.closeChat', {
        botName: '架构助手',
        chatId: 'msg_legacy_closed_99',
        treeId: tree.id,
        nodeId: 'n_dirty_closed'
      })
      assert.equal(r2.closed, true)
      assert.equal(r2.alreadyClosed, true)
      assert.equal(r2.chatId, realClosedUuid)
      assert.equal(closeArgsLog.includes(realClosedUuid), false, '列表已确认关闭的聊窗无需再调 close CLI')

      // 3. Real exitCode=1 `It has open items.` -> returns refused=true with exact reason (never throws Command failed)
      const r3 = await worker.request('mindtree.closeChat', {
        botName: '架构助手',
        chatId: openItemsUuid,
        treeId: tree.id,
        nodeId: 'n_open_items'
      })
      assert.equal(r3.closed, false)
      assert.equal(r3.refused, true)
      assert.equal(r3.reason, 'It has open items.')

      const saved = await worker.request('mindtree.loadState')
      const savedTree = saved.trees.find((t) => t.id === tree.id)!
      assert.equal(savedTree.nodes['n_stale'].chatId, realOpenUuid)
      assert.equal(savedTree.nodes['n_stale'].chatClosed, true)
      assert.equal(savedTree.nodes['n_dirty_closed'].chatId, realClosedUuid)
      assert.equal(savedTree.nodes['n_dirty_closed'].chatClosed, true)
      assert.equal(savedTree.nodes['n_open_items'].chatClosed, false)
    } finally {
      await worker.deactivate()
    }
  })

  test('双信号并行采集与容错降级：queued 严禁触发自动提炼与自动关子聊窗，后台保持活跃轮询并在接力完成后正常完结', async () => {
    const cli = createMockCli()
    let currentNow = 20_000
    const onceBy = 100_000
    let automationsFail = false
    let itemsFail = false
    let phase: 'queued' | 'busy' | 'done' | 'timeout' = 'queued'

    const automationCalls: number[] = []
    const itemBotCalls: string[] = []
    let distillCalls = 0

    cli.listChats = async (botName) => {
      if (botName === '架构助手') {
        if (phase === 'queued') {
          return [
            {
              id: 'chat-q-main',
              title: '[脉络·改功能] 排队合入任务',
              lastActivityAt: 10_000,
              lastSaid: '主工作区正忙，已挂定时接力。',
              lastTurn: { state: 'settled', at: 10_000, outcome: 'success' },
              closed: false
            },
            {
              id: 'chat-normal-done',
              title: '[脉络·定方案] 正常完结任务',
              lastActivityAt: 15_000,
              lastSaid: '已完成分析，请主人拍板。',
              lastTurn: { state: 'settled', at: 15_000, outcome: 'success' },
              closed: false
            }
          ]
        }
        if (phase === 'busy') {
          return [
            {
              id: 'chat-q-main',
              title: '[脉络·改功能] 排队合入任务',
              lastActivityAt: onceBy + 200,
              lastSaid: '主工作区正忙，已挂定时接力。',
              lastTurn: { state: 'open', at: onceBy + 200 },
              closed: false
            }
          ]
        }
        if (phase === 'done') {
          return [
            {
              id: 'chat-q-main',
              title: '[脉络·改功能] 排队合入任务',
              lastActivityAt: onceBy + 15_000,
              lastSaid: '已完成合入与热更，验证全通过。',
              lastTurn: { state: 'settled', at: onceBy + 15_000, outcome: 'success' },
              closed: false
            }
          ]
        }
        return [
          {
            id: 'chat-q-main',
            title: '[脉络·改功能] 排队合入任务',
            lastActivityAt: 10_000,
            lastSaid: '主工作区正忙，已挂定时接力。',
            lastTurn: { state: 'settled', at: 10_000, outcome: 'success' },
            closed: false
          }
        ]
      }
      return []
    }

    cli.listChatRuntimeStates = async (): Promise<Record<string, ChatRuntimeState>> =>
      phase === 'busy'
        ? { 'chat-q-main': { agentActive: true, hasActiveChildWorker: false, rawState: 'working' } }
        : {}

    cli.listAutomations = async () => {
      automationCalls.push(currentNow)
      if (automationsFail) throw new Error('automations CLI unavailable')
      if (phase === 'done') {
        return [
          {
            id: 'auto-q-1',
            name: '合入热更接力',
            enabled: true,
            onceBy,
            lastRunAt: onceBy + 200,
            chatId: 'chat-q-main'
          }
        ]
      }
      return [
        {
          id: 'auto-q-1',
          name: '合入热更接力',
          enabled: true,
          onceBy,
          chatId: 'chat-q-main'
        }
      ]
    }

    cli.listWaitingBotItems = async (botName) => {
      itemBotCalls.push(botName)
      if (itemsFail) throw new Error('item CLI unavailable')
      if (phase === 'done') return []
      return [
        {
          chatId: 'chat-q-main',
          waitText: '等待主工作区空闲后自动合入',
          waitAt: 10_000,
          links: [{ kind: 'automation', ref: 'auto-q-1', active: true, wakesAt: onceBy }]
        }
      ]
    }

    const spyAi: AiAssist = {
      ...mockAi,
      async distillConclusion(input) {
        distillCalls += 1
        return { source: 'ai', conclusion: `1. 结论：${input.lastSaid.slice(0, 30)}` }
      }
    }

    let tree = createTree({ id: 'tree_queued_e2e', title: '排队端到端验证', rootBotName: '架构助手', now: 1_000 })
    const nQ = addChildNode(tree, tree.rootId, {
      id: 'node_q',
      role: 'implement',
      title: '排队合入任务',
      now: 1_100
    })
    const nNorm = addChildNode(nQ.tree, tree.rootId, {
      id: 'node_norm',
      role: 'decision',
      title: '正常完结任务',
      now: 1_110
    })
    tree = markNodeDispatched(nNorm.tree, 'node_q', {
      botName: '架构助手',
      chatId: 'chat-q-main',
      dispatchedAt: 2_000
    })
    tree = markNodeDispatched(tree, 'node_norm', {
      botName: '架构助手',
      chatId: 'chat-normal-done',
      dispatchedAt: 2_000
    })

    const host = mockHost({
      settings: { closeChildChatOnDecide: true, enableLocalAiAssist: true },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: {
              viewMode: 'mindmap',
              closeChildChatOnDecide: true,
              autoCloseDefaultMigrated: true,
              activeTreeId: 'tree_queued_e2e'
            }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: spyAi,
            now: () => currentNow,
            backgroundSync: {
              enabled: true,
              chattingIntervalMs: 60,
              queuedIntervalMs: 60,
              waitingIntervalMs: 5_000
            }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Refresh while node_q has active automation+item & node_norm finished normally
      const r1 = await worker.request('mindtree.refreshChatting', { treeId: 'tree_queued_e2e' })
      await handle!.waitForIdleDistills()

      assert.equal(r1.tree?.nodes['node_q'].status, 'queued')
      assert.equal(r1.tree?.nodes['node_q'].queueMeta?.source, 'both')
      assert.equal(r1.tree?.nodes['node_norm'].status, 'waiting')
      assert.deepEqual(r1.queuedNodeIds, ['node_q'])
      assert.deepEqual(r1.waitingNodeIds, ['node_norm'])

      // node_q MUST NOT be auto-closed or auto-distilled; node_norm IS auto-closed & auto-distilled
      assert.deepEqual(
        cli.closed.map((c) => c.chatId),
        ['chat-normal-done'],
        'queued 节点严禁触发自动关闭子聊窗'
      )
      assert.equal(distillCalls, 1, 'queued 节点严禁触发自动提炼（仅 node_norm 提炼 1 次）')
      assert.equal(automationCalls.length >= 1, true)
      assert.equal(itemBotCalls.filter((b) => b === '架构助手').length >= 1, true)

      // 2. Timeout fallback: past onceBy + 180_000 -> waiting with timedOut: true, STILL no auto-close & no auto-distill
      phase = 'timeout'
      currentNow = onceBy + 180_001
      const rTimeout = await worker.request('mindtree.refreshChatting', { treeId: 'tree_queued_e2e' })
      await handle!.waitForIdleDistills()
      assert.equal(rTimeout.tree?.nodes['node_q'].status, 'waiting')
      assert.equal(rTimeout.tree?.nodes['node_q'].queueMeta?.timedOut, true)
      assert.deepEqual(rTimeout.timedOutNodeIds, ['node_q'])
      assert.deepEqual(
        cli.closed.map((c) => c.chatId),
        ['chat-normal-done'],
        '超时退回 waiting 不得自动关闭子聊窗'
      )
      assert.equal(distillCalls, 1, '超时退回无新回复不得误触发自动提炼')

      // 3. Re-enter queued then simulate background polling catching relay firing (busy -> done)
      phase = 'queued'
      currentNow = 30_000
      await worker.request('mindtree.refreshChatting', { treeId: 'tree_queued_e2e' })
      let latest = await worker.request('mindtree.loadState')
      assert.equal(latest.trees[0].nodes['node_q'].status, 'queued')

      // Relay fires -> background scheduler (60ms for queued!) catches transition to chatting
      phase = 'busy'
      currentNow = onceBy + 500
      await new Promise((r) => setTimeout(r, 140))
      latest = await worker.request('mindtree.loadState')
      assert.equal(
        latest.trees[0].nodes['node_q'].status,
        'chatting',
        '存在 queued 节点时后台轮询必须保持活跃并及时捕捉接力触发'
      )
      assert.equal(latest.trees[0].nodes['node_q'].queueMeta, undefined)

      // Relay completes -> flips to waiting, triggers auto-distill & auto-close!
      phase = 'done'
      currentNow = onceBy + 16_000
      const rDone = await worker.request('mindtree.refreshChatting', { treeId: 'tree_queued_e2e' })
      await handle!.waitForIdleDistills()
      assert.equal(rDone.tree?.nodes['node_q'].status, 'waiting')
      assert.ok(cli.closed.some((c) => c.chatId === 'chat-q-main'), '正常完结后才应自动关闭子聊窗')
      assert.equal(distillCalls, 2, '正常完结后才应触发自动提炼')

      // 4. Error isolation: both automations & items CLI throw -> MUST NOT block normal status refresh!
      let errTree = createTree({ id: 'tree_err_iso', title: '容错降级验证', rootBotName: '架构助手', now: 1_000 })
      const nErr = addChildNode(errTree, errTree.rootId, {
        id: 'node_err',
        role: 'explore',
        title: '容错节点',
        now: 1_100
      })
      errTree = markNodeDispatched(nErr.tree, 'node_err', {
        botName: '架构助手',
        chatId: 'chat-q-main',
        dispatchedAt: 2_000
      })
      await worker.request('mindtree.saveState', {
        trees: [errTree],
        prefs: {
          viewMode: 'mindmap',
          closeChildChatOnDecide: false,
          autoCloseDefaultMigrated: true,
          activeTreeId: 'tree_err_iso'
        }
      })
      automationsFail = true
      itemsFail = true
      phase = 'done'
      const rFallback = await worker.request('mindtree.refreshChatting', { treeId: 'tree_err_iso' })
      assert.equal(
        rFallback.tree?.nodes['node_err'].status,
        'waiting',
        '新信号 CLI 全部报错时必须降级为空集合，绝不阻断原有刷新'
      )
    } finally {
      await worker.deactivate()
    }
  })

  test('Item 410 · 端到端验证：64 条历史残余父节点经手动提炼与子节点定案自动级联后彻底收敛为 N 条（每叶子严格 1 条）', async () => {
    let tree = createTree({
      id: 'tree_converge_64',
      title: '64 条历史残余端到端收敛验证',
      rootBotName: '架构助手',
      now: 1000
    })

    tree = addChildNode(tree, tree.rootId, {
      id: 'p_bloated',
      role: 'implement',
      title: '历史膨胀父节点',
      now: 1100
    }).tree

    // 挂 10 个底层叶子（前 9 个先定案，第 10 个稍后定案触发自动向上级联）
    for (let i = 0; i < 10; i += 1) {
      const lid = `leaf_conv_${i + 1}`
      const title = i === 8 ? '已锁定「聚焦节点」定论（嵌套标题测试）' : `功能叶子${i + 1}`
      tree = addChildNode(tree, 'p_bloated', {
        id: lid,
        role: 'implement',
        title,
        now: 1200 + i
      }).tree
      if (i < 9) {
        tree = decideNode(
          tree,
          lid,
          `1. 改动点：完成${title}的核心落地。\n2. 留意：${title}附属备注不应拆多条。`,
          1300 + i
        )
      }
    }

    // 在 p_bloated 和 root 节点预埋 64 条历史旧版膨胀结论（无归属 + 旧中间层 + 同叶子多倍重复）
    const bloatLines: string[] = []
    for (let i = 1; i <= 34; i += 1) {
      bloatLines.push(`${bloatLines.length + 1}. 结论：历史无归属旧版条目第${i}条。`)
    }
    for (let i = 1; i <= 10; i += 1) {
      bloatLines.push(`${bloatLines.length + 1}. 改动点：「历史旧中间层${i}」不应存活的中间层旧结论。`)
    }
    for (let i = 1; i <= 5; i += 1) {
      for (let d = 1; d <= 4; d += 1) {
        bloatLines.push(`${bloatLines.length + 1}. 改动点：「功能叶子${i}」历史重复旧版本第${d}条。`)
      }
    }
    assert.equal(bloatLines.length, 64)
    const bloatText = bloatLines.join('\n')

    // 同步 lastAutoText 以模拟自动沉淀产生的历史膨胀数据（非手改态）
    tree = updateNode(
      tree,
      'p_bloated',
      {
        conclusion: bloatText,
        distillMeta: { lastAutoText: bloatText, status: 'idle', updatedAt: 1400 }
      },
      1400
    )
    tree = updateNode(
      tree,
      tree.rootId,
      {
        conclusion: bloatText,
        distillMeta: { lastAutoText: bloatText, status: 'idle', updatedAt: 1400 }
      },
      1400
    )

    const cli = createMockCli()
    const host = mockHost({
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: false },
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: createAiAssist({ invokeModel: async () => null }),
            now: () => 90_000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: true, maxConcurrency: 2, cascadeDebounceMs: 20 }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. 手动点击「✨ 提炼定论」-> p_bloated 立刻从 64 条精准收敛为当前 9 个已定案叶子（9 条）
      const manualRes = await worker.request('mindtree.distillConclusion', {
        treeId: tree.id,
        nodeId: 'p_bloated'
      })
      const manualLines = manualRes.conclusion.split('\n').filter(Boolean)
      assert.equal(manualLines.length, 9, '手动提炼必须把 64 条历史残余精准收敛为 9 条')
      assert.ok(!manualRes.conclusion.includes('历史无归属旧版条目'))
      assert.ok(!manualRes.conclusion.includes('历史旧中间层'))
      assert.ok(!manualRes.conclusion.includes('历史重复旧版本'))
      assert.ok(manualRes.conclusion.includes('「已锁定「聚焦节点」定论（嵌套标题测试）」'))

      // 2. 定案第 10 个叶子 -> 触发自动向上级联，p_bloated 与原本仍有 64 条膨胀的 root 节点均精准收敛为 10 条！
      const beforeDecide = await worker.request('mindtree.loadState')
      const decided10 = decideNode(
        beforeDecide.trees[0],
        'leaf_conv_10',
        '1. 改动点：完成功能叶子10的最终上线收口。',
        91_000
      )
      await worker.request('mindtree.saveState', { trees: [decided10], prefs: beforeDecide.prefs })
      await new Promise((r) => setTimeout(r, 70))
      await handle!.waitForIdleDistills()

      const afterCascade = await worker.request('mindtree.loadState')
      const finalTree = afterCascade.trees[0]
      const parentLines = finalTree.nodes['p_bloated'].conclusion.split('\n').filter(Boolean)
      const rootLines = finalTree.nodes[finalTree.rootId].conclusion.split('\n').filter(Boolean)
      assert.equal(parentLines.length, 10, '子节点定案级联后 p_bloated 必须精准收敛为 10 条')
      assert.equal(rootLines.length, 10, '子节点定案级联后原本 64 条的 root 节点也必须彻底收敛为 10 条')
      assert.ok(!finalTree.nodes[finalTree.rootId].conclusion.includes('历史无归属旧版条目'))
      assert.ok(!finalTree.nodes[finalTree.rootId].conclusion.includes('历史旧中间层'))
      assert.ok(finalTree.nodes[finalTree.rootId].conclusion.includes('功能叶子10'))
    } finally {
      await worker.deactivate()
    }
  })

  test('dispatchNodes 支持附带 referenceNodeIds（方案 T1）：写入 dispatchRefNodeIds、批量派发剔除各节点自身且零速览泄漏', async () => {
    const cli = createMockCli()
    let chatSeq = 1
    cli.sendToNewChat = async (botName, subject, body) => {
      cli.sentNew.push({ botName, subject, body })
      const id = `90000000-0000-4000-8000-00000000000${chatSeq++}`
      return { chatId: id, chatTitle: subject, raw: { id } }
    }

    let tree = createTree({
      id: 'tree_ref_dispatch',
      title: '多会话协同派发主线',
      rootBotName: '架构助手',
      rootChatId: '00000000-0000-4000-8000-000000000001',
      now: 1000
    })
    const refClosed = addChildNode(tree, tree.rootId, {
      id: 'n_ref_closed',
      role: 'explore',
      title: '历史排查会话',
      now: 1010
    })
    tree = refClosed.tree
    tree.nodes['n_ref_closed'].chatId = '11111111-1111-4111-8111-111111111111'
    tree.nodes['n_ref_closed'].botName = '性能助手'
    tree.nodes['n_ref_closed'].chatClosed = true
    tree.nodes['n_ref_closed'].conclusion = 'SECRET_DO_NOT_INLINE_IN_REF_BLOCK'

    const targetA = addChildNode(tree, tree.rootId, {
      id: 'n_batch_a',
      role: 'decision',
      title: '方案 A 深聊',
      now: 1020
    })
    tree = targetA.tree
    const targetB = addChildNode(tree, tree.rootId, {
      id: 'n_batch_b',
      role: 'decision',
      title: '方案 B 深聊',
      now: 1030
    })
    tree = targetB.tree

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false, activeTreeId: tree.id }
          })
        ) as JsonValue
      }
    })
    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            ai: mockAi,
            now: () => 2000,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {

      const dispRes = await worker.request('mindtree.dispatchNodes', {
        treeId: tree.id,
        nodeIds: ['n_batch_a', 'n_batch_b'],
        targetBotName: '架构助手',
        referenceNodeIds: ['n_batch_a', tree.rootId, 'n_ref_closed', 'non_existent']
      })

      assert.equal(dispRes.results.length, 2)
      assert.equal(dispRes.results.every((r) => r.ok), true)
      assert.equal(cli.sentNew.length, 2)

      for (const sent of cli.sentNew) {
        assert.ok(sent.body.includes('## 📎 附带参考会话（按需读取）'))
        assert.ok(sent.body.includes('`orca_session_id:00000000-0000-4000-8000-000000000001`'))
        assert.ok(sent.body.includes('`orca_session_id:11111111-1111-4111-8111-111111111111`'))
        assert.ok(
          sent.body.includes(
            '`orca agent read orca_session_id:11111111-1111-4111-8111-111111111111 --limit 60 --json`'
          )
        )
        assert.ok(!sent.body.includes('SECRET_DO_NOT_INLINE_IN_REF_BLOCK'))
      }

      // Persisted traceability field on each dispatched node excludes self and invalid IDs
      assert.deepEqual(dispRes.tree.nodes['n_batch_a'].dispatchRefNodeIds, [
        tree.rootId,
        'n_ref_closed'
      ])
      assert.deepEqual(dispRes.tree.nodes['n_batch_b'].dispatchRefNodeIds, [
        tree.rootId,
        'n_ref_closed'
      ])
    } finally {
      await worker.deactivate()
    }
  })

  test('当前工作区位于配对服务器（WSL host）时，openMainView 自动切换本地工作区打开/复用大视图，无本地工作区时给出清晰引导', async () => {
    const demoTrees = buildDemoTrees(1000)
    const targetTree = demoTrees[0]
    const cli = createMockCli()

    let worktreeRows: Array<{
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
    }> = [
      {
        worktreeId: 'wsl-repo::/home/dev/app',
        selector: 'id:wsl-repo::/home/dev/app',
        displayName: 'wsl-app',
        workspaceKind: 'git',
        hostId: 'runtime:wsl-ubuntu',
        environmentId: 'relayed-wsl:ubuntu',
        environmentName: 'Ubuntu',
        isActive: true,
        isArchived: false,
        isPairedServer: true
      },
      {
        worktreeId: 'folder:bot-other',
        selector: 'folder:bot-other',
        displayName: '前端助手',
        botName: '前端助手',
        workspaceKind: 'folder-workspace',
        hostId: 'local',
        environmentId: 'local',
        environmentName: 'local',
        isActive: false,
        isArchived: false,
        isPairedServer: false
      },
      {
        worktreeId: 'folder:bot-root-match',
        selector: 'folder:bot-root-match',
        displayName: targetTree.rootBotName,
        botName: targetTree.rootBotName,
        workspaceKind: 'folder-workspace',
        hostId: 'local',
        environmentId: 'local',
        environmentName: 'local',
        isActive: false,
        isArchived: false,
        isPairedServer: false
      }
    ]

    let allowActivate = true
    const createCalls: Array<{
      url: string
      worktreeSelector?: string
      focus?: boolean
      fallbackToActive?: boolean
    }> = []

    const wslCli: OrcaCli = {
      ...cli,
      async listWorktrees(opts?: { environment?: string }) {
        if (opts?.environment === 'local') {
          return worktreeRows.filter((w) => !w.isPairedServer)
        }
        return [...worktreeRows]
      },
      async getActiveWorktree() {
        return worktreeRows.find((w) => w.isActive) ?? null
      },
      async activateWorktree(worktreeId: string) {
        cli.activatedWorktrees.push(worktreeId)
        cli.callOrder.push(`activate:${worktreeId}`)
        return allowActivate
      },
      async createBrowserTab(url, options) {
        createCalls.push({ url, ...options })
        if (!options?.worktreeSelector || options.worktreeSelector === 'id:wsl-repo::/home/dev/app') {
          throw new Error('此工作区在配对服务器上运行，请使用该服务器的浏览器标签页')
        }
        const res = await cli.createBrowserTab(url, options)
        const lastTab = cli.browserTabs.at(-1)
        if (lastTab && options.worktreeSelector) {
          lastTab.worktreeId = options.worktreeSelector.replace(/^id:/, '')
        }
        return res
      }
    }

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: demoTrees,
            prefs: {
              viewMode: 'mindmap',
              closeChildChatOnDecide: false,
              activeTreeId: targetTree.id
            }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli: wslCli,
            ai: mockAi,
            now: () => 2000,
            backgroundSync: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Active is WSL paired server, no existing tab -> picks matching rootBotName local Bot workspace, activates first, opens tab there
      const opened = await worker.request('mindtree.openMainView', {
        treeId: targetTree.id,
        theme: 'dark'
      })
      assert.equal(opened.ok, true)
      assert.equal(opened.reused, false)
      assert.equal(opened.fallbackWorkspaceName, targetTree.rootBotName)
      assert.equal(opened.fallbackWorkspaceActivated, true)
      assert.equal(createCalls.length, 1, '绝不应先向配对服务器工作区发起必然失败的 createBrowserTab')
      assert.equal(createCalls[0].worktreeSelector, 'folder:bot-root-match')
      assert.deepEqual(cli.callOrder.slice(0, 2), ['activate:folder:bot-root-match', 'create:page-1'])

      // 2. User is back on WSL workspace and clicks openMainView again -> reuses existing local tab & switches workspace
      cli.callOrder.length = 0
      const reused = await worker.request('mindtree.openMainView', {
        treeId: targetTree.id,
        theme: 'dark'
      })
      assert.equal(reused.reused, true)
      assert.equal(reused.browserPageId, 'page-1')
      assert.equal(reused.fallbackWorkspaceName, targetTree.rootBotName)
      assert.equal(reused.fallbackWorkspaceActivated, true)
      assert.deepEqual(cli.callOrder, ['activate:folder:bot-root-match', 'switch:page-1'])

      // 3. No existing tab and local workspace cannot be activated -> creates tab with fallbackToActive: false and reports activated=false
      cli.browserTabs.length = 0
      createCalls.length = 0
      allowActivate = false
      const bgOpened = await worker.request('mindtree.openMainView', { treeId: targetTree.id })
      assert.equal(bgOpened.reused, false)
      assert.equal(bgOpened.fallbackWorkspaceName, targetTree.rootBotName)
      assert.equal(bgOpened.fallbackWorkspaceActivated, false)
      assert.equal(createCalls.at(-1)?.worktreeSelector, 'folder:bot-root-match')
      assert.equal(createCalls.at(-1)?.fallbackToActive, false)

      // 4. Command palette message reflects fallback workspace guidance
      const cmdMsg = await worker.command('mindtree.openMainView')
      assert.match(String(cmdMsg), /配对服务器/)
      assert.match(String(cmdMsg), new RegExp(targetTree.rootBotName))

      // 5. No local workspace exists at all -> throws clear Chinese guidance error
      cli.browserTabs.length = 0
      worktreeRows = [worktreeRows[0]]
      await assert.rejects(
        () => worker.request('mindtree.openMainView', { treeId: targetTree.id }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          assert.match(msg, /配对服务器/)
          assert.match(msg, /Ubuntu/)
          assert.match(msg, /本地工作区/)
          return true
        }
      )

      // 6. Reactive fallback: even if activeWs lacks isPairedServer flag, catching Orca's paired-server error still switches to a local workspace
      allowActivate = true
      worktreeRows = [
        {
          worktreeId: 'wsl-repo::/home/dev/app',
          selector: 'id:wsl-repo::/home/dev/app',
          displayName: 'wsl-app',
          isActive: true,
          isArchived: false,
          isPairedServer: false
        },
        {
          worktreeId: 'folder:bot-local-reactive',
          selector: 'folder:bot-local-reactive',
          displayName: '本地兜底助手',
          botName: '本地兜底助手',
          hostId: 'local',
          environmentId: 'local',
          isActive: false,
          isArchived: false,
          isPairedServer: false
        }
      ]
      createCalls.length = 0
      const reactive = await worker.request('mindtree.openMainView', { treeId: targetTree.id })
      assert.equal(reactive.ok, true)
      assert.equal(reactive.fallbackWorkspaceName, '本地兜底助手')
      assert.equal(reactive.fallbackWorkspaceActivated, true)
      assert.equal(createCalls.length, 2)
      assert.equal(createCalls[1].worktreeSelector, 'folder:bot-local-reactive')
    } finally {
      await worker.deactivate()
    }
  })

  test('已派发节点重复派发：固定走 sendToExistingChat 复用原会话、绝不降级新开、终态自动解锁祖先、基线门控防误判自动关窗', async () => {
    const cli = createMockCli()
    const existingChatId = '77777777-7777-4777-8777-777777777777'
    const refChatId = '88888888-8888-4888-8888-888888888888'
    let clock = 10_000

    let currentChats = [
      {
        id: existingChatId,
        title: 'plugin:mindtree: [脉络·改功能] 子实现',
        lastActivityAt: 5_000,
        lastSaid: '第一轮已完成',
        lastTurn: { state: 'settled', at: 5_000, outcome: 'success' },
        closed: true
      },
      {
        id: refChatId,
        title: 'plugin:mindtree: [脉络·问明白] 关联调研',
        lastActivityAt: 8_000,
        lastSaid: '最新调研结果：需要支持幂等重试',
        lastTurn: { state: 'settled', at: 8_000, outcome: 'success' },
        closed: false
      }
    ]
    let botList = [
      { id: 'bot-id-tech', name: '技术主管', agent: 'claude', paused: false }
    ]

    cli.listBots = async () => botList
    cli.listChats = async () => currentChats

    let tree = createTree({ title: '续派端到端测试', rootBotName: '技术主管', now: 1_000 })
    const pAdded = addChildNode(tree, tree.rootId, { id: 'n_parent', role: 'decision', title: '父方案', now: 1_100 })
    tree = pAdded.tree
    const refAdded = addChildNode(tree, tree.rootId, { id: 'n_ref', role: 'explore', title: '关联调研', now: 1_150 })
    tree = refAdded.tree
    tree.nodes['n_ref'].chatId = refChatId
    tree.nodes['n_ref'].botName = '技术主管'
    tree.nodes['n_ref'].lastActivityAt = 8_000

    const leafAdded = addChildNode(tree, 'n_parent', { id: 'n_leaf', role: 'implement', title: '子实现', now: 1_200 })
    tree = markNodeDispatched(leafAdded.tree, 'n_leaf', {
      botName: '技术主管',
      botId: 'bot-id-tech',
      chatId: existingChatId,
      chatTitle: '子实现',
      dispatchedAt: 4_000
    })
    tree = updateNode(tree, 'n_leaf', { lastSaid: '第一轮已完成', lastActivityAt: 5_000, chatClosed: true }, 5_000)
    tree = decideNode(tree, 'n_leaf', '第一轮定论', 5_100)
    tree = decideNode(tree, 'n_parent', '父方案定论', 5_200)

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(
          JSON.stringify({
            version: 1,
            trees: [tree],
            prefs: {
              viewMode: 'mindmap',
              closeChildChatOnDecide: true,
              autoCloseDefaultMigrated: true,
              activeTreeId: tree.id
            }
          })
        ) as JsonValue
      }
    })

    let handle: RegisteredWorkerHandle | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          handle = registerWorkerHandlers(orca, {
            cli,
            now: () => clock,
            backgroundSync: { enabled: false },
            autoDistill: { enabled: false }
          })
        },
        async deactivate() {
          await handle?.dispose()
        }
      },
      { host }
    )

    try {
      // 1. Follow-up dispatch on locked leaf -> routes to sendToExistingChat, never sendToNewChat, unlocks leaf & parent
      const res1 = await worker.request('mindtree.dispatchNodes', {
        treeId: tree.id,
        nodeIds: ['n_leaf'],
        targetBotName: '技术主管',
        referenceNodeIds: ['n_ref'],
        followUpInstruction: '结合关联调研补充幂等重试逻辑'
      })
      assert.equal(res1.results.length, 1)
      assert.equal(res1.results[0].ok, true)
      assert.equal(res1.results[0].isFollowUp, true)
      assert.equal(res1.results[0].chatId, existingChatId)
      assert.equal(res1.results[0].dispatchCount, 2)
      assert.deepEqual(res1.results[0].unlockedAncestorIds, ['n_parent'])
      assert.equal(cli.sentNew.length, 0, '续派绝不能调用 sendToNewChat 新开会话')
      assert.equal(cli.sentExisting.length, 1)
      assert.equal(cli.sentExisting[0].chatId, existingChatId)
      assert.match(cli.sentExisting[0].subject, /^\[脉络·续派 #2\]/)
      assert.ok(cli.sentExisting[0].body.includes('结合关联调研补充幂等重试逻辑'))
      assert.ok(cli.sentExisting[0].body.includes('⚠️ 上次派发后有新对话，请重新读取最新进展'))
      assert.equal(res1.tree.nodes['n_leaf'].status, 'chatting')
      assert.equal(res1.tree.nodes['n_parent'].status, 'todo')
      assert.ok(res1.tree.nodes['n_leaf'].dispatchBaselineVersion)

      // 2. Immediate refresh still sees old round-1 settled reply -> stays `chatting`, MUST NOT auto-close!
      clock = 10_500
      const staleRefresh = await worker.request('mindtree.refreshChatting', { treeId: tree.id })
      assert.equal(staleRefresh.tree?.nodes['n_leaf'].status, 'chatting')
      assert.equal(cli.closed.length, 0, '旧轮次快照绝不可误触发 closeChildChatOnDecide 自动关窗')

      // 3. Round-2 genuine reply arrives -> flips to `waiting` and auto-closes child chat
      clock = 16_000
      currentChats = [
        {
          id: existingChatId,
          title: 'plugin:mindtree: [脉络·改功能] 子实现',
          lastActivityAt: 15_500,
          lastSaid: '第二轮已补齐幂等重试逻辑并通过单测。',
          lastTurn: { state: 'settled', at: 15_500, outcome: 'success' },
          closed: false
        },
        currentChats[1]
      ]
      const freshRefresh = await worker.request('mindtree.refreshChatting', { treeId: tree.id })
      assert.equal(freshRefresh.tree?.nodes['n_leaf'].status, 'waiting')
      assert.equal(cli.closed.length, 1)

      // 4. Bot renamed -> resolved transparently by stored `botId`
      botList = [{ id: 'bot-id-tech', name: '技术总管新版', agent: 'claude', paused: false }]
      clock = 20_000
      const renamedRes = await worker.request('mindtree.dispatchNodes', {
        treeId: tree.id,
        nodeIds: ['n_leaf'],
        targetBotName: '技术主管',
        followUpInstruction: '改名后继续追问'
      })
      assert.equal(renamedRes.results[0].ok, true)
      assert.equal(renamedRes.results[0].botName, '技术总管新版')
      assert.equal(cli.sentNew.length, 0)

      // 5. Bot deleted (neither name nor botId exists) -> hard-blocked, never falls back to sendToNewChat
      botList = [{ id: 'other-bot', name: '别的助手', agent: 'claude', paused: false }]
      const deletedBotRes = await worker.request('mindtree.dispatchNodes', {
        treeId: tree.id,
        nodeIds: ['n_leaf'],
        targetBotName: '技术总管新版',
        followUpInstruction: '尝试向已删Bot续发'
      })
      assert.equal(deletedBotRes.results[0].ok, false)
      assert.match(deletedBotRes.results[0].error ?? '', /已不存在或已改名/)
      assert.equal(cli.sentNew.length, 0)

      // 6. Original chat missing & cannot heal -> hard-blocked, NEVER falls back to sendToNewChat
      botList = [{ id: 'bot-id-tech', name: '技术总管新版', agent: 'claude', paused: false }]
      currentChats = []
      cli.sendToExistingChat = async () => {
        throw new Error('has no such chat')
      }
      const missingChatRes = await worker.request('mindtree.dispatchNodes', {
        treeId: tree.id,
        nodeIds: ['n_leaf'],
        targetBotName: '技术总管新版',
        followUpInstruction: '尝试向丢失聊窗续发'
      })
      assert.equal(missingChatRes.results[0].ok, false)
      assert.match(missingChatRes.results[0].error ?? '', /不存在或已不可恢复/)
      assert.equal(cli.sentNew.length, 0, '原聊窗丢失时严禁静默降级调 sendToNewChat 新开会话')
    } finally {
      await worker.deactivate()
    }
  })
})
