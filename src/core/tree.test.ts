import { assert, describe, test } from 'orca/testing'
import {
  computeSubtreeSourceVersion,
  findCascadeDistillAncestors
} from './distill.ts'
import { computeMindMapLayout, estimateNodeHeight } from './layout.ts'
import { buildDemoTrees } from './sample.ts'
import {
  acceptPendingConclusion,
  addChildNode,
  applyAutoDistillResult,
  applyChatStatusRefresh,
  applyManualDistillResult,
  AUTOMATION_ONCE_GRACE_MS,
  computeChatSourceVersion,
  createTree,
  DECIDE_CHILDREN_INCOMPLETE_MESSAGE,
  decideNode,
  deleteNodeSubtree,
  dismissPendingConclusion,
  getAncestors,
  getDepthFirstNodes,
  getDescendantIds,
  getIncompleteDescendantNodes,
  getSyncableNodes,
  getTreeProgress,
  isAutoDistillEligibleNode,
  isTerminalNodeStatus,
  markNodeDispatched,
  normalizeTreeRoles,
  REJECT_CHILDREN_INCOMPLETE_MESSAGE,
  rejectNode,
  renameTree,
  reparentNode,
  resetNodeStatus,
  searchTrees,
  updateNode,
  validateNodeCanFinalize
} from './tree.ts'
import {
  BRANCH_ROLE_ORDER,
  getRoleMeta,
  normalizeBranchRole,
  normalizeNodeRole,
  ROLE_META,
  STATUS_META,
  type MindNode,
  type MindTree
} from './types.ts'

describe('MindTree 核心树模型与布局', () => {
  test('支持创建树、加叉、重命名、删子树且禁止删根节点', () => {
    const t0 = createTree({
      title: '支付网关重构',
      rootBotName: '架构助手',
      rootChatId: 'chat-root-1',
      now: 1000
    })
    assert.equal(t0.title, '支付网关重构')
    assert.equal(t0.nodes[t0.rootId].role, 'root')

    const { tree: t1, node: child } = addChildNode(t0, t0.rootId, {
      role: 'decision',
      title: '幂等键设计',
      prompt: '是否使用订单号+渠道号组合幂等键？',
      now: 2000
    })
    const { tree: t2, node: grand } = addChildNode(t1, child.id, {
      role: 'explore',
      title: '并发重放边界',
      now: 3000
    })
    assert.equal(Object.keys(t2.nodes).length, 3)

    const tRenamed = renameTree(t2, '支付网关 v2 重构', 3500)
    assert.equal(tRenamed.title, '支付网关 v2 重构')
    assert.equal(tRenamed.nodes[tRenamed.rootId].title, '支付网关 v2 重构')

    const tDeleted = deleteNodeSubtree(tRenamed, child.id, 4000)
    assert.equal(tDeleted.nodes[child.id], undefined)
    assert.equal(tDeleted.nodes[grand.id], undefined)
    assert.deepEqual(tDeleted.nodes[tDeleted.rootId].childrenOrder, [])

    assert.throws(() => deleteNodeSubtree(tDeleted, tDeleted.rootId), /不能删除主线根节点/)
  })

  test('新 3 种节点类型（问明白 / 定方案 / 改功能）顺序与元数据正确，且旧 option 历史数据向后兼容映射为定方案', () => {
    assert.deepEqual(BRANCH_ROLE_ORDER, ['explore', 'decision', 'implement'])
    assert.equal(ROLE_META.explore.icon, '🔍')
    assert.equal(ROLE_META.explore.label, '问明白')
    assert.equal(ROLE_META.decision.icon, '⚖️')
    assert.equal(ROLE_META.decision.label, '定方案')
    assert.equal(ROLE_META.implement.icon, '🛠️')
    assert.equal(ROLE_META.implement.label, '改功能')

    assert.equal(normalizeBranchRole('explore'), 'explore')
    assert.equal(normalizeBranchRole('decision'), 'decision')
    assert.equal(normalizeBranchRole('implement'), 'implement')
    assert.equal(normalizeBranchRole('option'), 'decision')
    assert.equal(normalizeBranchRole('unknown-legacy'), 'decision')
    assert.equal(normalizeNodeRole('root'), 'root')
    assert.equal(normalizeNodeRole('option'), 'decision')
    assert.equal(normalizeNodeRole('option', { isRoot: true }), 'root')
    assert.equal(getRoleMeta('option').label, '定方案')
    assert.equal(getRoleMeta('implement').icon, '🛠️')

    let tree = createTree({ title: '存储选型', rootBotName: '架构助手', now: 1000 })
    const nExplore = addChildNode(tree, tree.rootId, {
      role: 'explore',
      title: '摸清现有写入瓶颈',
      now: 1100
    })
    const nDecision = addChildNode(nExplore.tree, tree.rootId, {
      role: 'decision',
      title: '消息存储方案',
      now: 1200
    })
    const nImpl = addChildNode(nDecision.tree, tree.rootId, {
      role: 'implement',
      title: '实现异步归档任务',
      now: 1300
    })
    // Passing legacy 'option' into addChildNode or updateNode automatically normalizes to 'decision'
    const nLegacyAdd = addChildNode(nImpl.tree, nDecision.node.id, {
      role: 'option',
      title: '方向 A：Redis Stream',
      now: 1400
    })
    tree = nLegacyAdd.tree
    assert.equal(tree.nodes[nExplore.node.id].role, 'explore')
    assert.equal(tree.nodes[nDecision.node.id].role, 'decision')
    assert.equal(tree.nodes[nImpl.node.id].role, 'implement')
    assert.equal(tree.nodes[nLegacyAdd.node.id].role, 'decision')

    // Idempotent when already canonical
    assert.equal(normalizeTreeRoles(tree), tree)

    // Simulate raw persisted legacy JSON containing `role: 'option'`
    const legacyTree: MindTree = JSON.parse(JSON.stringify(tree)) as MindTree
    ;(legacyTree.nodes[nLegacyAdd.node.id] as unknown as { role: string }).role = 'option'
    legacyTree.nodes[nLegacyAdd.node.id].conclusion = '热数据用 Redis Stream 延迟最低。'
    legacyTree.nodes[nLegacyAdd.node.id].chatId = 'legacy-chat-opt'

    const normalized = normalizeTreeRoles(legacyTree)
    assert.notEqual(normalized, legacyTree)
    assert.equal(normalized.nodes[normalized.rootId].role, 'root')
    assert.equal(normalized.nodes[nLegacyAdd.node.id].role, 'decision')
    assert.equal(normalized.nodes[nLegacyAdd.node.id].conclusion, '热数据用 Redis Stream 延迟最低。')
    assert.equal(normalized.nodes[nLegacyAdd.node.id].chatId, 'legacy-chat-opt')

    const patchedLegacy = updateNode(
      legacyTree,
      nLegacyAdd.node.id,
      { role: 'option' as unknown as MindNode['role'], title: '方向 A：Redis Stream v2' },
      2000
    )
    assert.equal(patchedLegacy.nodes[nLegacyAdd.node.id].role, 'decision')
    assert.equal(patchedLegacy.nodes[nLegacyAdd.node.id].title, '方向 A：Redis Stream v2')
  })

  test('搜索按树标题/分叉/定论匹配，且结果严格按 updatedAt 时间倒序', () => {
    let oldTree = createTree({ title: '旧方案：日志采集', rootBotName: '架构助手', now: 1000 })
    const oldChild = addChildNode(oldTree, oldTree.rootId, { role: 'decision', title: '缓存协议', now: 1100 })
    oldTree = decideNode(oldChild.tree, oldChild.node.id, '统一采用 Redis 缓冲写入', 1500)

    let midTree = createTree({ title: '中方案：前端构建加速', rootBotName: '前端助手', now: 2000 })
    const midChild = addChildNode(midTree, midTree.rootId, {
      role: 'explore',
      title: '打包缓存原理',
      now: 2500
    })
    midTree = decideNode(midChild.tree, midChild.node.id, '用持久化缓存提速 60%', 2600)

    let newTree = createTree({ title: '新方案：推送系统', rootBotName: '架构助手', now: 5000 })
    const newChild = addChildNode(newTree, newTree.rootId, {
      role: 'decision',
      title: '离线队列存储',
      now: 5100
    })
    newTree = decideNode(newChild.tree, newChild.node.id, 'Redis Stream 热缓冲 + MySQL 落盘', 5500)

    // Unfiltered search -> strictly updatedAt descending
    const all = searchTrees([oldTree, newTree, midTree], '')
    assert.deepEqual(
      all.map((m) => m.tree.id),
      [newTree.id, midTree.id, oldTree.id]
    )

    // Keyword "Redis" matches newTree & oldTree -> still strictly updatedAt descending
    const redisMatches = searchTrees([oldTree, midTree, newTree], 'redis')
    assert.deepEqual(
      redisMatches.map((m) => m.tree.id),
      [newTree.id, oldTree.id]
    )
    assert.ok(redisMatches[0].matchedSnippets.some((s) => s.includes('Redis')))

    const progress = getTreeProgress(newTree)
    assert.equal(progress.decided, 1)
    assert.equal(progress.total, 1)
  })

  test('聊着呢状态刷新检测到新回复后自动翻为等你拍板并缓存最新回复', () => {
    let tree = createTree({ title: '接口限流', rootBotName: '架构助手', now: 1000 })
    const child = addChildNode(tree, tree.rootId, { role: 'decision', title: '令牌桶 vs 漏桶', now: 1100 })
    tree = markNodeDispatched(child.tree, child.node.id, {
      botName: '架构助手',
      chatId: 'sub-chat-99',
      dispatchedAt: 2000
    })

    // Before reply arrives -> stays chatting
    const r1 = applyChatStatusRefresh(
      tree,
      {
        架构助手: [
          {
            id: 'sub-chat-99',
            title: '[脉络·拍板] 令牌桶 vs 漏桶',
            lastActivityAt: 2000,
            lastSaid: ''
          }
        ]
      },
      2500
    )
    assert.deepEqual(r1.changedNodeIds, [])
    assert.equal(r1.tree.nodes[child.node.id].status, 'chatting')

    // Reply arrives -> flips to waiting
    const r2 = applyChatStatusRefresh(
      r1.tree,
      {
        架构助手: [
          {
            id: 'sub-chat-99',
            title: '[脉络·拍板] 令牌桶 vs 漏桶',
            lastActivityAt: 3200,
            lastSaid: '建议使用令牌桶算法，允许短时突发流量且实现简单。'
          }
        ]
      },
      3500
    )
    assert.deepEqual(r2.changedNodeIds, [child.node.id])
    assert.equal(r2.tree.nodes[child.node.id].status, 'waiting')
    assert.match(r2.tree.nodes[child.node.id].lastSaid ?? '', /令牌桶/)
  })

  test('状态机双向流转：settled 转 waiting、活跃子 Worker 保持 chatting、追问回翻 chatting、历史锁死自愈、绝不覆盖 todo/decided/rejected', () => {
    let tree = createTree({
      title: '状态同步矩阵',
      rootBotName: '架构助手',
      rootChatId: 'root-chat',
      now: 1000
    })
    const nFresh = addChildNode(tree, tree.rootId, { role: 'decision', title: '刚派发未回复', now: 1100 })
    tree = markNodeDispatched(nFresh.tree, nFresh.node.id, {
      botName: '架构助手',
      chatId: 'chat-fresh',
      dispatchedAt: 5000
    })

    const nStuck = addChildNode(tree, tree.rootId, { role: 'decision', title: '历史锁死节点', now: 1200 })
    tree = markNodeDispatched(nStuck.tree, nStuck.node.id, {
      botName: '架构助手',
      chatId: 'chat-stuck',
      dispatchedAt: 2000
    })
    // Simulate historical persistHealedNodeChat caching lastSaid & lastActivityAt while leaving status=chatting
    tree.nodes[nStuck.node.id] = {
      ...tree.nodes[nStuck.node.id],
      lastSaid: '已查清根因并完成修复。',
      lastActivityAt: 4000
    }

    const nWithWorker = addChildNode(tree, tree.rootId, { role: 'decision', title: '派出子Worker', now: 1300 })
    tree = markNodeDispatched(nWithWorker.tree, nWithWorker.node.id, {
      botName: '架构助手',
      chatId: 'chat-worker',
      dispatchedAt: 3000
    })

    const nTodo = addChildNode(tree, tree.rootId, { role: 'explore', title: '待聊节点', now: 1400 })
    tree = nTodo.tree
    const nDecided = addChildNode(tree, tree.rootId, { role: 'decision', title: '已定案节点', now: 1500 })
    tree = decideNode(
      markNodeDispatched(nDecided.tree, nDecided.node.id, {
        botName: '架构助手',
        chatId: 'chat-decided',
        dispatchedAt: 2000
      }),
      nDecided.node.id,
      '已经定论',
      2500
    )
    const nRejected = addChildNode(tree, tree.rootId, { role: 'implement', title: '已否决节点', now: 1600 })
    tree = markNodeDispatched(nRejected.tree, nRejected.node.id, {
      botName: '架构助手',
      chatId: 'chat-rejected',
      dispatchedAt: 2000
    })
    tree.nodes[nRejected.node.id] = {
      ...tree.nodes[nRejected.node.id],
      status: 'rejected',
      rejectReason: '成本太高'
    }

    // Round 1:
    // - chat-fresh has no reply & open turn -> MUST stay chatting
    // - chat-stuck has same lastSaid & settled turn & no active worker -> MUST self-heal to waiting
    // - chat-worker replied "已派出" (settled) BUT hasActiveChildWorker=true -> MUST stay chatting
    // - chat-decided / chat-rejected are active in Orca -> MUST NOT change status
    const r1 = applyChatStatusRefresh(
      tree,
      {
        架构助手: [
          {
            id: 'chat-fresh',
            title: '刚派发未回复',
            lastActivityAt: 5000,
            lastSaid: '',
            lastTurn: { state: 'open', at: 5000 }
          },
          {
            id: 'chat-stuck',
            title: '历史锁死节点',
            lastActivityAt: 4000,
            lastSaid: '已查清根因并完成修复。',
            lastTurn: { state: 'settled', at: 4000, outcome: 'success' }
          },
          {
            id: 'chat-worker',
            title: '派出子Worker',
            lastActivityAt: 4500,
            lastSaid: '🚀 已派出子 Worker 去排查，完成后回报。',
            lastTurn: { state: 'settled', at: 4500, outcome: 'success' }
          },
          {
            id: 'chat-decided',
            title: '已定案节点',
            lastActivityAt: 4600,
            lastSaid: '补充说明',
            lastTurn: { state: 'open', at: 4600 }
          },
          {
            id: 'chat-rejected',
            title: '已否决节点',
            lastActivityAt: 4700,
            lastSaid: '补充说明',
            lastTurn: { state: 'settled', at: 4700, outcome: 'success' }
          }
        ]
      },
      6000,
      {
        'chat-worker': { agentActive: false, hasActiveChildWorker: true, rawState: 'done' },
        'chat-decided': { agentActive: true, hasActiveChildWorker: true, rawState: 'working' }
      }
    )

    assert.equal(r1.tree.nodes[nFresh.node.id].status, 'chatting', '刚派发未回复绝不能误翻 waiting')
    assert.equal(r1.tree.nodes[nStuck.node.id].status, 'waiting', '历史锁死节点应自动自愈为 waiting')
    assert.equal(r1.tree.nodes[nWithWorker.node.id].status, 'chatting', '子 Worker 活跃时必须保持 chatting')
    assert.equal(r1.tree.nodes[nTodo.node.id].status, 'todo')
    assert.equal(r1.tree.nodes[nDecided.node.id].status, 'decided', 'decided 绝不被覆盖')
    assert.equal(r1.tree.nodes[nRejected.node.id].status, 'rejected', 'rejected 绝不被覆盖')
    assert.deepEqual(r1.waitingNodeIds, [nStuck.node.id])

    // Round 2:
    // - chat-worker child worker finishes -> flips to waiting
    // - chat-stuck receives follow-up from owner (lastTurn.state === 'open') -> flips back to chatting
    const r2 = applyChatStatusRefresh(
      r1.tree,
      {
        架构助手: [
          {
            id: 'chat-fresh',
            title: '刚派发未回复',
            lastActivityAt: 5000,
            lastSaid: ''
          },
          {
            id: 'chat-stuck',
            title: '历史锁死节点',
            lastActivityAt: 7000,
            lastSaid: '已查清根因并完成修复。',
            lastTurn: { state: 'open', at: 7000 }
          },
          {
            id: 'chat-worker',
            title: '派出子Worker',
            lastActivityAt: 7100,
            lastSaid: '✅ 子 Worker 已完成并交付结果，请拍板。',
            lastTurn: { state: 'settled', at: 7100, outcome: 'success' }
          }
        ]
      },
      7500,
      {
        'chat-worker': { agentActive: false, hasActiveChildWorker: false, rawState: 'done' },
        'chat-stuck': { agentActive: true, hasActiveChildWorker: false, rawState: 'working' }
      }
    )

    assert.equal(r2.tree.nodes[nFresh.node.id].status, 'chatting', '无 lastTurn 且无 lastSaid 仍保持 chatting')
    assert.equal(r2.tree.nodes[nWithWorker.node.id].status, 'waiting', '子 Worker 完成后翻为 waiting')
    assert.equal(r2.tree.nodes[nStuck.node.id].status, 'chatting', 'waiting 节点追问后应回翻 chatting')
    assert.deepEqual(r2.waitingNodeIds, [nWithWorker.node.id])
    assert.deepEqual(r2.chattingNodeIds, [nStuck.node.id])

    // Round 3: chat-stuck settles again -> returns to waiting
    const r3 = applyChatStatusRefresh(
      r2.tree,
      {
        架构助手: [
          {
            id: 'chat-stuck',
            title: '历史锁死节点',
            lastActivityAt: 8000,
            lastSaid: '追问已答复，请审查。',
            lastTurn: { state: 'settled', at: 8000, outcome: 'success' }
          }
        ]
      },
      8500,
      {
        'chat-stuck': { agentActive: false, hasActiveChildWorker: false, rawState: 'done' }
      }
    )
    assert.equal(r3.tree.nodes[nStuck.node.id].status, 'waiting')
    assert.deepEqual(r3.waitingNodeIds, [nStuck.node.id])
  })

  test('横向导图布局无同列节点重叠且 SVG 贝塞尔曲线精准贴合左右中点', () => {
    const [demo] = buildDemoTrees(1_798_372_800_000)
    const layout = computeMindMapLayout(demo)

    assert.equal(layout.nodes.length, Object.keys(demo.nodes).length)
    assert.equal(layout.edges.length, Object.keys(demo.nodes).length - 1)

    // Group by depth (column) and verify zero vertical overlap
    const byDepth = new Map<number, typeof layout.nodes>()
    for (const n of layout.nodes) {
      const list = byDepth.get(n.depth) ?? []
      list.push(n)
      byDepth.set(n.depth, list)
    }
    for (const [, colNodes] of byDepth) {
      colNodes.sort((a, b) => a.y - b.y)
      for (let i = 1; i < colNodes.length; i += 1) {
        const prev = colNodes[i - 1]
        const cur = colNodes[i]
        assert.ok(
          cur.y >= prev.y + prev.height,
          `节点 ${prev.id} 与 ${cur.id} 发生重叠: ${prev.y + prev.height} > ${cur.y}`
        )
      }
    }

    // Verify edges anchor cleanly to parent right edge and child left edge
    const nodeMap = new Map(layout.nodes.map((n) => [n.id, n]))
    for (const edge of layout.edges) {
      const parent = nodeMap.get(edge.fromId)!
      const child = nodeMap.get(edge.toId)!
      assert.equal(edge.x1, parent.x + parent.width)
      assert.equal(edge.x2, child.x)
      assert.ok(edge.path.startsWith(`M ${edge.x1} ${edge.y1} C `))
      assert.ok(edge.path.endsWith(` ${edge.x2} ${edge.y2}`))
    }
  })

  test('reparentNode 支持原子换父与带子树迁移，严格拦截根节点/自身/子孙成环/不存在节点，并对原父节点幂等', () => {
    let tree = createTree({ title: '架构演进', rootBotName: '架构助手', now: 1000 })
    const a = addChildNode(tree, tree.rootId, { role: 'decision', title: '模块 A', now: 1100 })
    tree = a.tree
    const b = addChildNode(tree, tree.rootId, { role: 'decision', title: '模块 B', now: 1200 })
    tree = b.tree
    const a1 = addChildNode(tree, a.node.id, { role: 'explore', title: '子项 A1', now: 1300 })
    tree = a1.tree
    const a1x = addChildNode(tree, a1.node.id, { role: 'implement', title: '孙项 A1-X', now: 1400 })
    tree = a1x.tree
    const b1 = addChildNode(tree, b.node.id, { role: 'explore', title: '子项 B1', now: 1500 })
    tree = b1.tree

    assert.deepEqual(
      Array.from(getDescendantIds(tree, a.node.id)).sort(),
      [a1.node.id, a1x.node.id].sort()
    )

    // 1. 挂回原父节点 -> 幂等无副作用，不破坏顺序
    const sameParent = reparentNode(tree, a.node.id, tree.rootId, 1600)
    assert.equal(sameParent, tree)
    assert.deepEqual(sameParent.nodes[tree.rootId].childrenOrder, [a.node.id, b.node.id])

    // 2. 正常换父 + 带完整子树迁移：将 A（含 A1 -> A1-X）挂到 B 下
    const moved = reparentNode(tree, a.node.id, b.node.id, 2000)
    assert.equal(moved.nodes[a.node.id].parentId, b.node.id)
    assert.deepEqual(moved.nodes[tree.rootId].childrenOrder, [b.node.id])
    assert.deepEqual(moved.nodes[b.node.id].childrenOrder, [b1.node.id, a.node.id])
    // 子树完整保留
    assert.deepEqual(moved.nodes[a.node.id].childrenOrder, [a1.node.id])
    assert.equal(moved.nodes[a1.node.id].parentId, a.node.id)
    assert.equal(moved.nodes[a1x.node.id].parentId, a1.node.id)
    assert.deepEqual(
      getAncestors(moved, a1x.node.id).map((n) => n.id),
      [moved.rootId, b.node.id, a.node.id, a1.node.id]
    )

    // DFS 顺序与导图布局均同步有效且不丢失节点
    const dfsIds = getDepthFirstNodes(moved).map((entry) => entry.node.id)
    assert.equal(dfsIds.length, Object.keys(moved.nodes).length)
    const layout = computeMindMapLayout(moved)
    assert.equal(layout.nodes.length, Object.keys(moved.nodes).length)
    assert.equal(layout.edges.length, Object.keys(moved.nodes).length - 1)

    // 3. 将深层节点 A1-X 直接挂回根节点
    const lifted = reparentNode(moved, a1x.node.id, moved.rootId, 2500)
    assert.equal(lifted.nodes[a1x.node.id].parentId, moved.rootId)
    assert.deepEqual(lifted.nodes[a1.node.id].childrenOrder, [])
    assert.deepEqual(lifted.nodes[moved.rootId].childrenOrder, [b.node.id, a1x.node.id])

    // 4. 严禁移动根节点
    assert.throws(() => reparentNode(moved, moved.rootId, b.node.id), /不能移动主线根节点/)

    // 5. 严禁挂到自身
    assert.throws(() => reparentNode(moved, a.node.id, a.node.id), /不能将节点挂到自身下/)

    // 6. 严禁挂到直接子节点或深层孙节点（防成环）
    assert.throws(() => reparentNode(moved, a.node.id, a1.node.id), /子孙节点/)
    assert.throws(() => reparentNode(moved, a.node.id, a1x.node.id), /子孙节点/)
    assert.throws(() => reparentNode(moved, b.node.id, a1x.node.id), /子孙节点/)

    // 7. 源节点或目标父节点不存在 -> 明确报错
    assert.throws(() => reparentNode(moved, 'node-missing', b.node.id), /找不到要移动的分叉节点/)
    assert.throws(() => reparentNode(moved, a.node.id, 'parent-missing'), /找不到目标父节点/)
  })

  test('resetNodeStatus 按是否有 chatId 恢复为 waiting/todo，严格保留草稿与聊窗字段，不改同级 option 且拒绝根节点', () => {
    let tree = createTree({ title: '恢复默认测试', rootBotName: '架构助手', now: 1000 })

    // 1. 无 chatId 的 decided & rejected 节点 -> 均恢复为 todo，保留 conclusion / rejectReason / prompt
    const nDecNoChat = addChildNode(tree, tree.rootId, {
      role: 'decision',
      title: '无聊窗已定案',
      prompt: '对比两种缓存策略',
      now: 1100
    })
    tree = decideNode(nDecNoChat.tree, nDecNoChat.node.id, '先用本地 LRU 兜底', 1200)

    const nRejNoChat = addChildNode(tree, tree.rootId, {
      role: 'explore',
      title: '无聊窗已否决',
      prompt: '是否引入图数据库',
      now: 1300
    })
    tree = updateNode(nRejNoChat.tree, nRejNoChat.node.id, { conclusion: '调研草稿保留' }, 1350)
    tree = rejectNode(tree, nRejNoChat.node.id, '维护成本过高', 1400)

    // 2. 有 chatId 的 decided & rejected 节点 -> 均恢复为 waiting，保留 chatId / lastSaid / chatClosed / conclusion / rejectReason
    const nDecWithChat = addChildNode(tree, tree.rootId, {
      role: 'decision',
      title: '有聊窗已定案',
      prompt: '选定消息队列',
      now: 1500
    })
    tree = markNodeDispatched(nDecWithChat.tree, nDecWithChat.node.id, {
      botName: '架构助手',
      chatId: 'chat-dec-1',
      chatTitle: '[脉络·拍板] 有聊窗已定案',
      dispatchedAt: 1600
    })
    tree = updateNode(
      tree,
      nDecWithChat.node.id,
      { lastSaid: '建议使用 Redis Stream', chatClosed: true },
      1700
    )
    tree = decideNode(tree, nDecWithChat.node.id, '采用 Redis Stream + 定时归档', 1800)

    const nRejWithChat = addChildNode(tree, tree.rootId, {
      role: 'decision',
      title: '有聊窗已否决',
      prompt: '评估自研协议',
      now: 1900
    })
    tree = markNodeDispatched(nRejWithChat.tree, nRejWithChat.node.id, {
      botName: '架构助手',
      chatId: 'chat-rej-1',
      dispatchedAt: 2000
    })
    tree = updateNode(
      tree,
      nRejWithChat.node.id,
      { lastSaid: '自研周期预计 6 周', conclusion: '阶段草稿' },
      2050
    )
    tree = rejectNode(tree, nRejWithChat.node.id, '工期过长暂不采用', 2100)

    // 3. 平行定方案子节点中仅恢复被定案节点，同级被否决节点不被自动改写
    const optA = addChildNode(tree, nDecNoChat.node.id, {
      role: 'decision',
      title: '方案 A',
      now: 2200
    })
    const optB = addChildNode(optA.tree, nDecNoChat.node.id, {
      role: 'decision',
      title: '方案 B',
      now: 2201
    })
    tree = decideNode(optB.tree, optA.node.id, '采纳方案 A 结论', 2300)
    tree = rejectNode(tree, optB.node.id, '已选择方案 A', 2301)
    // 子节点全部终态后，重新锁定父节点 nDecNoChat 以测试后续 resetNodeStatus
    tree = decideNode(tree, nDecNoChat.node.id, '先用本地 LRU 兜底', 2350)

    // Execute resets
    let next = resetNodeStatus(tree, nDecNoChat.node.id, 3000)
    const rDecNoChat = next.nodes[nDecNoChat.node.id]
    assert.equal(rDecNoChat.status, 'todo')
    assert.equal(rDecNoChat.conclusion, '先用本地 LRU 兜底')
    assert.equal(rDecNoChat.prompt, '对比两种缓存策略')
    assert.equal(rDecNoChat.updatedAt, 3000)

    next = resetNodeStatus(next, nRejNoChat.node.id, 3100)
    const rRejNoChat = next.nodes[nRejNoChat.node.id]
    assert.equal(rRejNoChat.status, 'todo')
    assert.equal(rRejNoChat.rejectReason, '维护成本过高')
    assert.equal(rRejNoChat.conclusion, '调研草稿保留')
    assert.equal(rRejNoChat.updatedAt, 3100)

    next = resetNodeStatus(next, nDecWithChat.node.id, 3200)
    const rDecWithChat = next.nodes[nDecWithChat.node.id]
    assert.equal(rDecWithChat.status, 'waiting')
    assert.equal(rDecWithChat.chatId, 'chat-dec-1')
    assert.equal(rDecWithChat.lastSaid, '建议使用 Redis Stream')
    assert.equal(rDecWithChat.chatClosed, true)
    assert.equal(rDecWithChat.conclusion, '采用 Redis Stream + 定时归档')
    assert.equal(rDecWithChat.updatedAt, 3200)

    next = resetNodeStatus(next, nRejWithChat.node.id, 3300)
    const rRejWithChat = next.nodes[nRejWithChat.node.id]
    assert.equal(rRejWithChat.status, 'waiting')
    assert.equal(rRejWithChat.chatId, 'chat-rej-1')
    assert.equal(rRejWithChat.lastSaid, '自研周期预计 6 周')
    assert.equal(rRejWithChat.conclusion, '阶段草稿')
    assert.equal(rRejWithChat.rejectReason, '工期过长暂不采用')
    assert.equal(rRejWithChat.updatedAt, 3300)

    // Resetting decided sibling A only restores A -> todo, sibling B stays rejected
    next = resetNodeStatus(next, optA.node.id, 3400)
    assert.equal(next.nodes[optA.node.id].status, 'todo')
    assert.equal(next.nodes[optA.node.id].conclusion, '采纳方案 A 结论')
    assert.equal(next.nodes[optB.node.id].status, 'rejected')
    assert.match(next.nodes[optB.node.id].rejectReason, /方案 A/)

    // Idempotent when already at default status
    const idempotent = resetNodeStatus(next, nDecNoChat.node.id, 3500)
    assert.equal(idempotent, next)

    // Root node and missing node are rejected with errors
    assert.throws(() => resetNodeStatus(next, next.rootId), /主线根节点不支持恢复默认状态/)
    assert.throws(() => resetNodeStatus(next, 'node-not-found'), /找不到要恢复默认状态的节点/)
  })

  test('版本指纹触发、防冷启动风暴、快速追问捕获、终态冻结与恢复默认后解冻', () => {
    let tree = createTree({ title: '自动提炼状态机', rootBotName: '架构助手', now: 1000 })
    const nLegacy = addChildNode(tree, tree.rootId, { role: 'decision', title: '历史存量节点', now: 1100 })
    const nFresh = addChildNode(nLegacy.tree, tree.rootId, { role: 'decision', title: '新派发节点', now: 1200 })
    const nLocked = addChildNode(nFresh.tree, tree.rootId, { role: 'explore', title: '已锁定节点', now: 1300 })
    tree = nLocked.tree

    // 1. Legacy waiting node (no distillMeta.sourceVersion yet, already has cached lastSaid/lastActivityAt)
    tree = updateNode(
      tree,
      nLegacy.node.id,
      {
        status: 'waiting',
        botName: '架构助手',
        chatId: 'chat-legacy',
        lastSaid: '第一轮历史回复。',
        lastActivityAt: 2000
      },
      2000
    )
    // 2. Freshly dispatched node currently chatting
    tree = markNodeDispatched(tree, nFresh.node.id, {
      botName: '架构助手',
      chatId: 'chat-fresh',
      dispatchedAt: 2100
    })
    // 3. Decided node with pendingAutoConclusion should freeze and clear pending
    tree = updateNode(
      tree,
      nLocked.node.id,
      {
        status: 'waiting',
        botName: '架构助手',
        chatId: 'chat-locked',
        lastSaid: '已定案内容。',
        lastActivityAt: 2000,
        distillMeta: {
          sourceVersion: 'v1:2000:6:abcd',
          lastAutoText: '- 旧版要点',
          pendingAutoConclusion: '- 待确认新版要点',
          pendingSourceVersion: 'v1:2050:6:efgh',
          status: 'idle'
        }
      },
      2100
    )
    tree = decideNode(tree, nLocked.node.id, '人工锁定终版', 2200)
    assert.equal(tree.nodes[nLocked.node.id].distillMeta?.pendingAutoConclusion, undefined)
    assert.equal(tree.nodes[nLocked.node.id].distillMeta?.sourceVersion, 'v1:2000:6:abcd')

    // Cold-start first sync:
    // - nLegacy has NO new reply -> MUST NOT enter distillCandidates (no cold-start storm!), only seeds baseline
    // - nFresh flips chatting -> waiting -> MUST enter distillCandidates!
    // - nLocked is decided -> frozen, ignored!
    const snap1 = {
      架构助手: [
        {
          id: 'chat-legacy',
          title: '历史存量节点',
          lastActivityAt: 2000,
          lastSaid: '第一轮历史回复。',
          lastTurn: { state: 'settled', at: 2000, outcome: 'success' }
        },
        {
          id: 'chat-fresh',
          title: '新派发节点',
          lastActivityAt: 2500,
          lastSaid: '新派发第一轮已完成回复。',
          lastTurn: { state: 'settled', at: 2500, outcome: 'success' }
        },
        {
          id: 'chat-locked',
          title: '已锁定节点',
          lastActivityAt: 2600,
          lastSaid: '哪怕有新消息也不会自动提炼。',
          lastTurn: { state: 'settled', at: 2600, outcome: 'success' }
        }
      ]
    }
    const r1 = applyChatStatusRefresh(tree, snap1, 3000)
    assert.deepEqual(
      r1.distillCandidates.map((c) => c.nodeId),
      [nFresh.node.id],
      '冷启动仅触发新完结分叉，绝不对历史存量 waiting 节点发起风暴'
    )
    const legacyBaseline = r1.tree.nodes[nLegacy.node.id].distillMeta?.sourceVersion
    assert.ok(legacyBaseline && legacyBaseline.startsWith('v1:2000:'))
    assert.equal(r1.tree.nodes[nLegacy.node.id].updatedAt, 2000, '静默写基线不应抬高老节点更新时间')

    // Follow-up round 2 on legacy node finishes in <30s (waiting -> waiting, skipping chatting):
    // sourceVersion changes -> MUST trigger!
    const snap2 = {
      架构助手: [
        {
          id: 'chat-legacy',
          title: '历史存量节点',
          lastActivityAt: 4000,
          lastSaid: '第二轮追问已快速答完并补充边界。',
          lastTurn: { state: 'settled', at: 4000, outcome: 'success' }
        }
      ]
    }
    const r2 = applyChatStatusRefresh(r1.tree, snap2, 4100)
    assert.equal(r2.changedNodeIds.length, 0)
    assert.deepEqual(
      r2.distillCandidates.map((c) => c.nodeId),
      [nLegacy.node.id],
      '老节点快速追问（waiting->waiting）通过版本指纹精准触发第 2 轮重炼'
    )
    assert.notEqual(r2.distillCandidates[0].sourceVersion, legacyBaseline)

    // Reset decided node back to waiting -> baseline is preserved; next new conversation round resumes auto-distill
    let restoredTree = resetNodeStatus(r1.tree, nLocked.node.id, 4200)
    assert.equal(restoredTree.nodes[nLocked.node.id].status, 'waiting')
    const r3 = applyChatStatusRefresh(
      restoredTree,
      {
        架构助手: [
          {
            id: 'chat-locked',
            title: '已锁定节点',
            lastActivityAt: 5000,
            lastSaid: '恢复默认后又聊了一轮新内容。',
            lastTurn: { state: 'settled', at: 5000, outcome: 'success' }
          }
        ]
      },
      5100
    )
    assert.deepEqual(
      r3.distillCandidates.map((c) => c.nodeId),
      [nLocked.node.id]
    )

    // Verify computeChatSourceVersion distinguishes both timestamp and text edits
    const vA = computeChatSourceVersion({ lastActivityAt: 100, lastSaid: '甲' })
    const vB = computeChatSourceVersion({ lastActivityAt: 100, lastSaid: '乙' })
    const vC = computeChatSourceVersion({ lastActivityAt: 200, lastSaid: '甲' })
    assert.notEqual(vA, vB)
    assert.notEqual(vA, vC)
  })

  test('手改冲突保护（方案 1）：未手改直接覆盖，手改后暂存 pending，支持覆盖采用、忽略与手动重炼', () => {
    let tree = createTree({ title: '手改保护测试', rootBotName: '架构助手', now: 1000 })
    const c = addChildNode(tree, tree.rootId, { role: 'decision', title: '分叉一', now: 1100 })
    tree = updateNode(c.tree, c.node.id, { status: 'waiting', chatId: 'chat-1', botName: '架构助手' }, 1200)

    // 1. Empty conclusion -> directly overwritten
    const a1 = applyAutoDistillResult(tree, c.node.id, {
      conclusion: '- 第一轮自动提炼要点 A\n- 第一轮自动提炼要点 B',
      sourceVersion: 'v1:100',
      now: 1300
    })
    assert.equal(a1.applied, 'overwritten')
    assert.equal(a1.tree.nodes[c.node.id].conclusion, '- 第一轮自动提炼要点 A\n- 第一轮自动提炼要点 B')
    assert.equal(
      a1.tree.nodes[c.node.id].distillMeta?.lastAutoText,
      '- 第一轮自动提炼要点 A\n- 第一轮自动提炼要点 B'
    )

    // 2. Unmodified by user -> round 2 overwrites directly (replace, NOT append)
    const a2 = applyAutoDistillResult(a1.tree, c.node.id, {
      conclusion: '- 第二轮全量重炼要点 1\n- 第二轮全量重炼要点 2',
      sourceVersion: 'v1:200',
      now: 1400
    })
    assert.equal(a2.applied, 'overwritten')
    assert.equal(a2.tree.nodes[c.node.id].conclusion, '- 第二轮全量重炼要点 1\n- 第二轮全量重炼要点 2')
    assert.equal(a2.tree.nodes[c.node.id].distillMeta?.pendingAutoConclusion, undefined)

    // 3. User manually edits conclusion -> round 3 preserves user text and stages pendingAutoConclusion
    let editedTree = updateNode(
      a2.tree,
      c.node.id,
      { conclusion: '- 主人手改的核心记录（不能被覆盖）' },
      1500
    )
    const a3 = applyAutoDistillResult(editedTree, c.node.id, {
      conclusion: '- 第三轮新版自动提炼要点',
      sourceVersion: 'v1:300',
      now: 1600
    })
    assert.equal(a3.applied, 'pending')
    assert.equal(a3.tree.nodes[c.node.id].conclusion, '- 主人手改的核心记录（不能被覆盖）')
    assert.equal(
      a3.tree.nodes[c.node.id].distillMeta?.pendingAutoConclusion,
      '- 第三轮新版自动提炼要点'
    )
    assert.equal(a3.tree.nodes[c.node.id].distillMeta?.pendingSourceVersion, 'v1:300')

    // 4a. Dismiss keeps manual text and clears pending
    const dismissed = dismissPendingConclusion(a3.tree, c.node.id, 1700)
    assert.equal(dismissed.nodes[c.node.id].conclusion, '- 主人手改的核心记录（不能被覆盖）')
    assert.equal(dismissed.nodes[c.node.id].distillMeta?.pendingAutoConclusion, undefined)

    // 4b. Accept replaces conclusion, syncs lastAutoText, and clears pending
    const accepted = acceptPendingConclusion(a3.tree, c.node.id, 1800)
    assert.equal(accepted.nodes[c.node.id].conclusion, '- 第三轮新版自动提炼要点')
    assert.equal(accepted.nodes[c.node.id].distillMeta?.lastAutoText, '- 第三轮新版自动提炼要点')
    assert.equal(accepted.nodes[c.node.id].distillMeta?.pendingAutoConclusion, undefined)

    // 5. Manual distill actively overwrites even if pending existed
    const manual = applyManualDistillResult(a3.tree, c.node.id, {
      conclusion: '- 手动触发重炼终版',
      sourceVersion: 'v1:350',
      now: 1900
    })
    assert.equal(manual.nodes[c.node.id].conclusion, '- 手动触发重炼终版')
    assert.equal(manual.nodes[c.node.id].distillMeta?.lastAutoText, '- 手动触发重炼终版')
    assert.equal(manual.nodes[c.node.id].distillMeta?.pendingAutoConclusion, undefined)
  })

  test('锁定方案与否决方案的子节点完成态强制校验：覆盖叶子、全锁、全否决、混合、各非终态拦截、多层子树拦截与恢复默认放行', () => {
    assert.equal(isTerminalNodeStatus('decided'), true)
    assert.equal(isTerminalNodeStatus('rejected'), true)
    assert.equal(isTerminalNodeStatus('todo'), false)
    assert.equal(isTerminalNodeStatus('chatting'), false)
    assert.equal(isTerminalNodeStatus('waiting'), false)

    let tree = createTree({ title: '子节点完成态校验', rootBotName: '架构助手', now: 1000 })

    // 1. 叶子节点直接允许锁定和否决
    const leaf = addChildNode(tree, tree.rootId, { role: 'decision', title: '独立叶子分叉', now: 1100 })
    tree = decideNode(leaf.tree, leaf.node.id, '叶子可直接锁定', 1110)
    assert.equal(tree.nodes[leaf.node.id].status, 'decided')
    tree = rejectNode(tree, leaf.node.id, '叶子也可直接否决', 1120)
    assert.equal(tree.nodes[leaf.node.id].status, 'rejected')
    tree = resetNodeStatus(tree, leaf.node.id, 1130)
    assert.equal(tree.nodes[leaf.node.id].status, 'todo')

    // 构建父节点 + 三个子节点（分别覆盖 todo / chatting / waiting 非终态）
    const parent = addChildNode(tree, tree.rootId, { role: 'decision', title: '主方案拍板', now: 1200 })
    const c1 = addChildNode(parent.tree, parent.node.id, { role: 'explore', title: '子项-待聊', now: 1210 })
    const c2 = addChildNode(c1.tree, parent.node.id, { role: 'decision', title: '子项-聊着呢', now: 1220 })
    const c3 = addChildNode(c2.tree, parent.node.id, { role: 'implement', title: '子项-等你拍板', now: 1230 })
    tree = markNodeDispatched(c3.tree, c2.node.id, {
      botName: '架构助手',
      chatId: 'chat-c2',
      dispatchedAt: 1240
    })
    tree = updateNode(tree, c3.node.id, { status: 'waiting', chatId: 'chat-c3', botName: '架构助手' }, 1250)

    // 2. 存在未完成子节点（todo / chatting / waiting）时，严格拦截锁定与否决并返回精确文案
    const checkDecide = validateNodeCanFinalize(tree, parent.node.id, 'decide')
    assert.equal(checkDecide.allowed, false)
    assert.equal(checkDecide.incompleteDescendants.length, 3)
    assert.ok(checkDecide.message?.includes(DECIDE_CHILDREN_INCOMPLETE_MESSAGE))

    assert.throws(
      () => decideNode(tree, parent.node.id, '试图强锁父节点', 1300),
      (err: unknown) =>
        err instanceof Error && err.message.includes(DECIDE_CHILDREN_INCOMPLETE_MESSAGE)
    )
    assert.throws(
      () => rejectNode(tree, parent.node.id, '试图强否父节点', 1300),
      (err: unknown) =>
        err instanceof Error && err.message.includes(REJECT_CHILDREN_INCOMPLETE_MESSAGE)
    )
    // 直接通过 updateNode 写入终态同样被拦截，不允许绕过
    assert.throws(
      () => updateNode(tree, parent.node.id, { status: 'decided' }, 1300),
      (err: unknown) =>
        err instanceof Error && err.message.includes(DECIDE_CHILDREN_INCOMPLETE_MESSAGE)
    )
    assert.throws(
      () => updateNode(tree, parent.node.id, { status: 'rejected' }, 1300),
      (err: unknown) =>
        err instanceof Error && err.message.includes(REJECT_CHILDREN_INCOMPLETE_MESSAGE)
    )

    // 仅完成 2 个，剩 1 个 waiting 仍拦截
    tree = decideNode(tree, c1.node.id, 'c1 已锁定', 1310)
    tree = rejectNode(tree, c2.node.id, 'c2 已否决', 1320)
    assert.deepEqual(
      getIncompleteDescendantNodes(tree, parent.node.id).map((n) => n.id),
      [c3.node.id]
    )
    assert.throws(
      () => decideNode(tree, parent.node.id, '仍有 waiting 子节点', 1330),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes(DECIDE_CHILDREN_INCOMPLETE_MESSAGE) &&
        err.message.includes('子项-等你拍板')
    )
    assert.throws(
      () => rejectNode(tree, parent.node.id, '仍有 waiting 子节点', 1330),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes(REJECT_CHILDREN_INCOMPLETE_MESSAGE) &&
        err.message.includes('子项-等你拍板')
    )

    // 3. 子节点锁 + 否决混合：全部到达终态 -> 允许锁定 & 否决
    tree = decideNode(tree, c3.node.id, 'c3 已锁定', 1340)
    tree = decideNode(tree, parent.node.id, '混合终态下锁定父节点成功', 1350)
    assert.equal(tree.nodes[parent.node.id].status, 'decided')
    tree = rejectNode(tree, parent.node.id, '混合终态下否决父节点也成功', 1360)
    assert.equal(tree.nodes[parent.node.id].status, 'rejected')

    // 4. 子节点全部锁定 -> 允许锁定 & 否决
    tree = resetNodeStatus(tree, parent.node.id, 1370)
    tree = decideNode(tree, c2.node.id, 'c2 改为锁定', 1380)
    tree = decideNode(tree, parent.node.id, '全锁子节点下锁定成功', 1390)
    assert.equal(tree.nodes[parent.node.id].status, 'decided')
    tree = rejectNode(tree, parent.node.id, '全锁子节点下否决成功', 1400)
    assert.equal(tree.nodes[parent.node.id].status, 'rejected')

    // 5. 子节点全部否决 -> 允许锁定 & 否决
    tree = resetNodeStatus(tree, parent.node.id, 1410)
    tree = rejectNode(tree, c1.node.id, 'c1 否决', 1420)
    tree = rejectNode(tree, c2.node.id, 'c2 否决', 1421)
    tree = rejectNode(tree, c3.node.id, 'c3 否决', 1422)
    tree = decideNode(tree, parent.node.id, '全否决子节点下锁定成功', 1430)
    assert.equal(tree.nodes[parent.node.id].status, 'decided')
    tree = rejectNode(tree, parent.node.id, '全否决子节点下否决成功', 1440)
    assert.equal(tree.nodes[parent.node.id].status, 'rejected')

    // 6. 多层子树未完成拦截：往已否决节点 c1 下新增未完成孙节点 g1 -> c1 自动解锁且拦截 parent；
    //    同时模拟历史存量数据（c1 为 rejected 而孙节点 g1 为 todo）时同样必须拦截 parent
    tree = resetNodeStatus(tree, parent.node.id, 1450)
    const g1 = addChildNode(tree, c1.node.id, { role: 'explore', title: '孙节点-未定', now: 1460 })
    tree = g1.tree
    assert.equal(tree.nodes[c1.node.id].status, 'todo')
    assert.deepEqual(g1.unlockedAncestorIds, [c1.node.id])

    const legacyTreeWithLockedMid: MindTree = {
      ...tree,
      nodes: {
        ...tree.nodes,
        [c1.node.id]: { ...tree.nodes[c1.node.id], status: 'rejected' }
      }
    }
    assert.throws(
      () => decideNode(legacyTreeWithLockedMid, parent.node.id, '孙节点未完成时不能锁祖父', 1470),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes(DECIDE_CHILDREN_INCOMPLETE_MESSAGE) &&
        err.message.includes('孙节点-未定')
    )
    assert.throws(
      () => rejectNode(legacyTreeWithLockedMid, parent.node.id, '孙节点未完成时不能否祖父', 1470),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes(REJECT_CHILDREN_INCOMPLETE_MESSAGE) &&
        err.message.includes('孙节点-未定')
    )
    // 孙节点锁定后、c1 重新否决后，parent 放行
    tree = decideNode(tree, g1.node.id, '孙节点完成锁定', 1480)
    tree = rejectNode(tree, c1.node.id, 'c1 重新否决', 1485)
    tree = decideNode(tree, parent.node.id, '所有后代终态后锁定成功', 1490)
    assert.equal(tree.nodes[parent.node.id].status, 'decided')

    // 7. 恢复默认正常放行：即使 parent 已锁定，把子节点 c1 恢复默认不被反向拦截；且之后把 parent 恢复默认也正常放行
    tree = resetNodeStatus(tree, c1.node.id, 1500)
    assert.equal(tree.nodes[c1.node.id].status, 'todo')
    assert.equal(tree.nodes[parent.node.id].status, 'decided')
    tree = resetNodeStatus(tree, parent.node.id, 1510)
    assert.equal(tree.nodes[parent.node.id].status, 'todo')
  })

  test('1A 放开 root 与 todo 纯父节点手改保护，且子树指纹与自底向上级联祖先严格遵循 2B 口径', () => {
    let tree = createTree({ title: '全树综合定论', rootBotName: '架构助手', now: 1000 })
    const pTodo = addChildNode(tree, tree.rootId, {
      id: 'p_todo',
      role: 'decision',
      title: '纯父目录节点',
      now: 1100
    })
    const pChatting = addChildNode(pTodo.tree, tree.rootId, {
      id: 'p_chatting',
      role: 'decision',
      title: '聊着呢祖先',
      now: 1110
    })
    const cWait = addChildNode(pChatting.tree, 'p_todo', {
      id: 'c_wait',
      role: 'decision',
      title: '中间等待节点',
      now: 1120
    })
    const gLeaf = addChildNode(cWait.tree, 'c_wait', {
      id: 'g_leaf',
      role: 'implement',
      title: '底层叶子改动',
      now: 1130
    })
    const underChatting = addChildNode(gLeaf.tree, 'p_chatting', {
      id: 'c_under_chatting',
      role: 'decision',
      title: '聊着呢下级',
      now: 1140
    })
    tree = markNodeDispatched(underChatting.tree, 'p_chatting', {
      botName: '架构助手',
      chatId: 'chat-p-chatting',
      dispatchedAt: 1150
    })
    tree = updateNode(tree, 'c_wait', { status: 'waiting', chatId: 'chat-c-wait', botName: '架构助手' }, 1160)

    // 1. 修改未锁定草稿（waiting/todo）-> 2B 子树指纹完全不变，绝不触发父节点级联（严格 1A 而非 1C）
    const draftEdited = updateNode(tree, 'c_wait', { conclusion: '草稿改了 10 次' }, 1200)
    assert.equal(computeSubtreeSourceVersion(draftEdited, 'p_todo'), '')
    assert.deepEqual(findCascadeDistillAncestors(tree, draftEdited), [])

    // 2. 锁定深层叶子 g_leaf -> 影响 c_wait(depth 2) -> p_todo(depth 1) -> root(depth 0)，严格自底向上
    const afterDecide = decideNode(draftEdited, 'g_leaf', '1. 改动点：完成 SSE 推流核心改动。', 1300)
    assert.deepEqual(findCascadeDistillAncestors(draftEdited, afterDecide), [
      'c_wait',
      'p_todo',
      tree.rootId
    ])
    const subVer = computeSubtreeSourceVersion(afterDecide, 'p_todo')
    assert.ok(subVer.startsWith('st1:1:'))

    // 3. 锁定 chatting 祖先下的子节点 -> chatting 祖先必须被排除，只触发 root
    const afterUnderChat = decideNode(afterDecide, 'c_under_chatting', '1. 方案：用轻量心跳保活。', 1350)
    assert.deepEqual(findCascadeDistillAncestors(afterDecide, afterUnderChat), [tree.rootId])

    // 4. 编辑已锁定节点的 conclusion -> 触发级联；恢复默认态 -> 触发级联
    const afterEditDecided = updateNode(
      afterUnderChat,
      'g_leaf',
      { conclusion: '1. 改动点：完成 SSE 推流与自动重连改动。' },
      1400
    )
    assert.deepEqual(findCascadeDistillAncestors(afterUnderChat, afterEditDecided), [
      'c_wait',
      'p_todo',
      tree.rootId
    ])

    const afterReset = resetNodeStatus(afterEditDecided, 'g_leaf', 1450)
    assert.deepEqual(findCascadeDistillAncestors(afterEditDecided, afterReset), [
      'c_wait',
      'p_todo',
      tree.rootId
    ])

    // 5. applyAutoDistillResult 放开 root 与 todo 纯父节点，并走完整 1A 手改保护，同时严禁写 chatting/decided/rejected
    const autoTodo = applyAutoDistillResult(afterDecide, 'p_todo', {
      conclusion: '1. 方案：纯父节点第一版自动归纳。',
      subtreeSourceVersion: subVer,
      now: 1500
    })
    assert.equal(autoTodo.applied, 'overwritten')
    assert.equal(autoTodo.tree.nodes['p_todo'].conclusion, '1. 方案：纯父节点第一版自动归纳。')
    assert.equal(autoTodo.tree.nodes['p_todo'].distillMeta?.subtreeSourceVersion, subVer)

    // root 手改过 -> 暂存 pendingAutoConclusion，不直接覆写
    let rootEdited = updateNode(
      autoTodo.tree,
      tree.rootId,
      { conclusion: '1. 结论：主人手写的主线定论。' },
      1550
    )
    const rootSubVer = computeSubtreeSourceVersion(rootEdited, tree.rootId)
    const autoRoot = applyAutoDistillResult(rootEdited, tree.rootId, {
      conclusion: '1. 结论：级联重炼出的新版主线定论。',
      subtreeSourceVersion: rootSubVer,
      now: 1600
    })
    assert.equal(autoRoot.applied, 'pending')
    assert.equal(autoRoot.tree.nodes[tree.rootId].conclusion, '1. 结论：主人手写的主线定论。')
    assert.equal(
      autoRoot.tree.nodes[tree.rootId].distillMeta?.pendingAutoConclusion,
      '1. 结论：级联重炼出的新版主线定论。'
    )
    assert.equal(autoRoot.tree.nodes[tree.rootId].distillMeta?.pendingSubtreeSourceVersion, rootSubVer)

    // Accept pending on root -> adopts conclusion & syncs subtreeSourceVersion
    const rootAccepted = acceptPendingConclusion(autoRoot.tree, tree.rootId, 1650)
    assert.equal(rootAccepted.nodes[tree.rootId].conclusion, '1. 结论：级联重炼出的新版主线定论。')
    assert.equal(rootAccepted.nodes[tree.rootId].distillMeta?.subtreeSourceVersion, rootSubVer)
    assert.equal(rootAccepted.nodes[tree.rootId].distillMeta?.pendingAutoConclusion, undefined)

    // chatting / decided 节点仍严格跳过
    const skipChatting = applyAutoDistillResult(rootAccepted, 'p_chatting', {
      conclusion: '1. 结论：绝不能写入聊着呢节点。',
      subtreeSourceVersion: 'st1:test',
      now: 1700
    })
    assert.equal(skipChatting.applied, 'skipped')

    const skipDecided = applyAutoDistillResult(rootAccepted, 'g_leaf', {
      conclusion: '1. 结论：绝不能写入已定案节点。',
      subtreeSourceVersion: 'st1:test',
      now: 1710
    })
    assert.equal(skipDecided.applied, 'skipped')
  })

  test('新增子节点时沿父链自动解除已锁定/已否决父节点及祖先状态，严格保留草稿与聊窗绑定且不误改未锁定节点', () => {
    let tree = createTree({ title: '新增子节点自动解锁父链', rootBotName: '架构助手', now: 1000 })

    // 1. 已锁定（无 chatId）父节点下新增子节点 -> 自动恢复为 todo，保留草稿/提示词/distillMeta
    const pDecNoChat = addChildNode(tree, tree.rootId, {
      role: 'decision',
      title: '已锁无聊窗父节点',
      prompt: '比较方案优劣',
      now: 1100
    })
    tree = applyManualDistillResult(pDecNoChat.tree, pDecNoChat.node.id, {
      conclusion: '1. 结论：优先采用方案 A',
      sourceVersion: 'v1:1100:10:abcdef01',
      now: 1120
    })
    tree = decideNode(tree, pDecNoChat.node.id, '1. 结论：优先采用方案 A', 1150)

    const cUnderDecNoChat = addChildNode(tree, pDecNoChat.node.id, {
      role: 'explore',
      title: '补充调研子问题',
      now: 1200
    })
    tree = cUnderDecNoChat.tree
    assert.deepEqual(cUnderDecNoChat.unlockedAncestorIds, [pDecNoChat.node.id])
    const unlockedDecNoChat = tree.nodes[pDecNoChat.node.id]
    assert.equal(unlockedDecNoChat.status, 'todo')
    assert.equal(unlockedDecNoChat.conclusion, '1. 结论：优先采用方案 A')
    assert.equal(unlockedDecNoChat.prompt, '比较方案优劣')
    assert.equal(unlockedDecNoChat.distillMeta?.sourceVersion, 'v1:1100:10:abcdef01')
    assert.equal(unlockedDecNoChat.distillMeta?.lastAutoText, '1. 结论：优先采用方案 A')
    assert.equal(unlockedDecNoChat.updatedAt, 1200)
    // 子节点未完成时不能立刻重新锁定；完成后可重新锁定
    assert.throws(() => decideNode(tree, pDecNoChat.node.id, '提前重锁', 1210))
    tree = decideNode(tree, cUnderDecNoChat.node.id, '调研完毕', 1220)
    tree = decideNode(tree, pDecNoChat.node.id, '1. 结论：优先采用方案 A（补充确认）', 1230)
    assert.equal(tree.nodes[pDecNoChat.node.id].status, 'decided')

    // 2. 已锁定（有 chatId & chatClosed）父节点下新增子节点 -> 自动恢复为 waiting，保留全部聊窗绑定字段
    const pDecWithChat = addChildNode(tree, tree.rootId, {
      role: 'decision',
      title: '已锁有聊窗父节点',
      now: 1300
    })
    tree = markNodeDispatched(pDecWithChat.tree, pDecWithChat.node.id, {
      botName: '架构助手',
      chatId: 'chat-dec-parent',
      chatTitle: '[脉络·定方案] 已锁有聊窗父节点',
      dispatchedAt: 1310
    })
    tree = updateNode(
      tree,
      pDecWithChat.node.id,
      { lastSaid: '建议方案 X', chatClosed: true },
      1320
    )
    tree = decideNode(tree, pDecWithChat.node.id, '定论：采用方案 X', 1330)

    const cUnderDecWithChat = addChildNode(tree, pDecWithChat.node.id, {
      role: 'implement',
      title: '落地子任务',
      now: 1350
    })
    tree = cUnderDecWithChat.tree
    assert.deepEqual(cUnderDecWithChat.unlockedAncestorIds, [pDecWithChat.node.id])
    const unlockedDecWithChat = tree.nodes[pDecWithChat.node.id]
    assert.equal(unlockedDecWithChat.status, 'waiting')
    assert.equal(unlockedDecWithChat.chatId, 'chat-dec-parent')
    assert.equal(unlockedDecWithChat.chatTitle, '[脉络·定方案] 已锁有聊窗父节点')
    assert.equal(unlockedDecWithChat.chatClosed, true)
    assert.equal(unlockedDecWithChat.lastSaid, '建议方案 X')
    assert.equal(unlockedDecWithChat.conclusion, '定论：采用方案 X')

    // 3. 已否决（含无 chatId 与有 chatId）父节点下新增子节点 -> 自动恢复为 todo / waiting，保留否决原因与草稿
    const pRej = addChildNode(tree, tree.rootId, {
      role: 'decision',
      title: '已否决父节点',
      now: 1400
    })
    tree = markNodeDispatched(pRej.tree, pRej.node.id, {
      botName: '架构助手',
      chatId: 'chat-rej-parent',
      dispatchedAt: 1410
    })
    tree = updateNode(tree, pRej.node.id, { conclusion: '历史探讨草稿' }, 1420)
    tree = rejectNode(tree, pRej.node.id, '前期复杂度过高暂缓', 1430)

    const cUnderRej = addChildNode(tree, pRej.node.id, {
      role: 'explore',
      title: '新思路可行性评估',
      now: 1450
    })
    tree = cUnderRej.tree
    assert.deepEqual(cUnderRej.unlockedAncestorIds, [pRej.node.id])
    assert.equal(tree.nodes[pRej.node.id].status, 'waiting')
    assert.equal(tree.nodes[pRej.node.id].rejectReason, '前期复杂度过高暂缓')
    assert.equal(tree.nodes[pRej.node.id].conclusion, '历史探讨草稿')
    assert.equal(tree.nodes[pRej.node.id].chatId, 'chat-rej-parent')
    // 新子节点否决完成后，父节点可重新否决
    tree = rejectNode(tree, cUnderRej.node.id, '依然不可行', 1460)
    tree = rejectNode(tree, pRej.node.id, '复评后确认否决', 1470)
    assert.equal(tree.nodes[pRej.node.id].status, 'rejected')

    // 4. 多层嵌套：已锁祖父 -> 已否决父节点 -> 新增子节点 => 父节点与祖父同步恢复默认态，根节点保持原状
    const grand = addChildNode(tree, tree.rootId, { role: 'decision', title: '顶层架构祖父', now: 1500 })
    const parent = addChildNode(grand.tree, grand.node.id, { role: 'decision', title: '中层子模块父节点', now: 1510 })
    tree = markNodeDispatched(parent.tree, grand.node.id, {
      botName: '架构助手',
      chatId: 'chat-grand',
      dispatchedAt: 1520
    })
    tree = rejectNode(tree, parent.node.id, '子模块暂不采用', 1530)
    tree = decideNode(tree, grand.node.id, '架构总定案', 1540)

    const nestedChild = addChildNode(tree, parent.node.id, {
      role: 'explore',
      title: '新增孙分叉',
      now: 1600
    })
    tree = nestedChild.tree
    assert.deepEqual(nestedChild.unlockedAncestorIds, [parent.node.id, grand.node.id])
    assert.equal(tree.nodes[parent.node.id].status, 'todo')
    assert.equal(tree.nodes[parent.node.id].rejectReason, '子模块暂不采用')
    assert.equal(tree.nodes[grand.node.id].status, 'waiting')
    assert.equal(tree.nodes[grand.node.id].conclusion, '架构总定案')
    assert.equal(tree.nodes[grand.node.id].chatId, 'chat-grand')
    assert.equal(tree.nodes[tree.rootId].status, 'todo')

    // 5. 多层嵌套含中间未锁定节点：已锁祖父 -> chatting 中间父节点（曾被手动恢复默认） -> 新增子节点
    //    => 祖父自动解锁，中间 chatting 节点状态与原状不被误改
    const g2 = addChildNode(tree, tree.rootId, { role: 'decision', title: '外层已锁祖父', now: 1700 })
    const mid = addChildNode(g2.tree, g2.node.id, { role: 'explore', title: '中间未锁节点', now: 1710 })
    tree = decideNode(mid.tree, mid.node.id, 'mid 先定案', 1720)
    tree = decideNode(tree, g2.node.id, 'g2 随之定案', 1730)
    // 手动将 mid 恢复默认并派发为 chatting（既有规则不自动解锁 g2）
    tree = resetNodeStatus(tree, mid.node.id, 1740)
    tree = markNodeDispatched(tree, mid.node.id, {
      botName: '架构助手',
      chatId: 'chat-mid-active',
      dispatchedAt: 1750
    })
    assert.equal(tree.nodes[g2.node.id].status, 'decided')
    assert.equal(tree.nodes[mid.node.id].status, 'chatting')

    const deepChild = addChildNode(tree, mid.node.id, { role: 'explore', title: '深层新分叉', now: 1800 })
    tree = deepChild.tree
    assert.deepEqual(deepChild.unlockedAncestorIds, [g2.node.id])
    assert.equal(tree.nodes[mid.node.id].status, 'chatting', '中间未锁定父节点原状态严禁误改')
    assert.equal(tree.nodes[g2.node.id].status, 'todo', '上层已锁定祖先必须同步解除锁定')
    assert.equal(tree.nodes[g2.node.id].conclusion, 'g2 随之定案')

    // 6. 普通未锁定父节点（todo / chatting / waiting）下新增子节点 -> 状态保持原样
    const pWait = addChildNode(tree, tree.rootId, { role: 'decision', title: '普通待拍板父节点', now: 1900 })
    tree = updateNode(
      pWait.tree,
      pWait.node.id,
      { status: 'waiting', chatId: 'chat-wait-normal', botName: '架构助手' },
      1910
    )
    const cNormal = addChildNode(tree, pWait.node.id, { role: 'explore', title: '普通子节点', now: 1950 })
    assert.deepEqual(cNormal.unlockedAncestorIds, [])
    assert.equal(cNormal.tree.nodes[pWait.node.id].status, 'waiting')
    assert.equal(cNormal.tree.nodes[cNormal.tree.rootId].status, 'todo')
  })

  test('长结论（30 条以上）画布布局卡片高度严格受控且同列零重叠', () => {
    let tree = createTree({ title: '长结论布局压测', rootBotName: '架构助手', now: 1000 })
    const long30 = Array.from(
      { length: 30 },
      (_, i) => `${i + 1}. 改动点：「子模块${i + 1}」完成了第 ${i + 1} 项完整功能改造与校验。`
    ).join('\n')

    for (let i = 0; i < 4; i += 1) {
      const added = addChildNode(tree, tree.rootId, {
        id: `n_long_${i}`,
        role: 'implement',
        title: `多子项父模块 ${i + 1}`,
        now: 1100 + i
      })
      tree = updateNode(
        added.tree,
        `n_long_${i}`,
        {
          status: 'waiting',
          botName: '架构助手',
          chatId: `chat-long-${i}`,
          conclusion: long30
        },
        1200 + i
      )
    }

    const layout = computeMindMapLayout(tree)
    const depth1 = layout.nodes.filter((n) => n.depth === 1).sort((a, b) => a.y - b.y)
    assert.equal(depth1.length, 4)
    for (const ln of depth1) {
      assert.ok(ln.height <= 196, `30 条长结论卡片高度必须受控 <= 196，实际 ${ln.height}`)
    }
    for (let i = 1; i < depth1.length; i += 1) {
      assert.ok(
        depth1[i].y >= depth1[i - 1].y + depth1[i - 1].height,
        '含 30 条长结论的同列节点绝不能重叠'
      )
    }
  })

  test('queued 6 态全链路状态翻转：isBusy 严格高于 queued、!lastRunAt 校验、3 分钟宽限与超时退回 waiting、Item 防粘滞兜底', () => {
    assert.equal(STATUS_META.queued.dot, '⏳')
    assert.equal(STATUS_META.queued.label, '等待执行')
    assert.equal(AUTOMATION_ONCE_GRACE_MS, 180_000)

    let tree = createTree({ title: '排队接力状态机', rootBotName: '架构助手', now: 1_000 })
    const nRelay = addChildNode(tree, tree.rootId, {
      id: 'n_relay',
      role: 'implement',
      title: '定时接力合入',
      now: 1_100
    })
    const nItemActive = addChildNode(nRelay.tree, tree.rootId, {
      id: 'n_item_active',
      role: 'implement',
      title: '挂活跃 Worker 事项',
      now: 1_110
    })
    const nItemStale = addChildNode(nItemActive.tree, tree.rootId, {
      id: 'n_item_stale',
      role: 'decision',
      title: '防粘滞已回复事项',
      now: 1_120
    })
    const nItemFresh = addChildNode(nItemStale.tree, tree.rootId, {
      id: 'n_item_fresh',
      role: 'explore',
      title: '无新回复等待事项',
      now: 1_130
    })
    const nDecided = addChildNode(nItemFresh.tree, tree.rootId, {
      id: 'n_decided_guard',
      role: 'decision',
      title: '终态节点不被覆盖',
      now: 1_140
    })
    tree = markNodeDispatched(nDecided.tree, 'n_relay', {
      botName: '架构助手',
      chatId: 'chat-relay',
      dispatchedAt: 2_000
    })
    tree = markNodeDispatched(tree, 'n_item_active', {
      botName: '架构助手',
      chatId: 'chat-item-active',
      dispatchedAt: 2_000
    })
    tree = markNodeDispatched(tree, 'n_item_stale', {
      botName: '架构助手',
      chatId: 'chat-item-stale',
      dispatchedAt: 2_000
    })
    tree = markNodeDispatched(tree, 'n_item_fresh', {
      botName: '架构助手',
      chatId: 'chat-item-fresh',
      dispatchedAt: 2_000
    })
    tree = decideNode(
      markNodeDispatched(tree, 'n_decided_guard', {
        botName: '架构助手',
        chatId: 'chat-decided-guard',
        dispatchedAt: 2_000
      }),
      'n_decided_guard',
      '已锁定',
      2_100
    )

    const onceBy = 100_000

    // Round 1: chatting -> queued (via valid once automation + item waiting);
    // item with active dispatch stays queued even with newer reply;
    // item without active link + newer reply after wait.at does NOT stick in queued (flips to waiting);
    // item without active link + no newer reply after wait.at enters queued;
    // decided node stays decided even with active automation.
    const r1 = applyChatStatusRefresh(
      tree,
      {
        架构助手: [
          {
            id: 'chat-relay',
            title: '定时接力合入',
            lastActivityAt: 10_000,
            lastSaid: '主工作区正忙，已挂定时稍后自动接力。',
            lastTurn: { state: 'settled', at: 10_000, outcome: 'success' }
          },
          {
            id: 'chat-item-active',
            title: '挂活跃 Worker 事项',
            lastActivityAt: 12_000,
            lastSaid: '中间进度同步，后台 Worker 仍在运行。',
            lastTurn: { state: 'settled', at: 12_000, outcome: 'success' }
          },
          {
            id: 'chat-item-stale',
            title: '防粘滞已回复事项',
            lastActivityAt: 15_000,
            lastSaid: '已完成分析并给出最终方案，请主人拍板。',
            lastTurn: { state: 'settled', at: 15_000, outcome: 'success' }
          },
          {
            id: 'chat-item-fresh',
            title: '无新回复等待事项',
            lastActivityAt: 10_000,
            lastSaid: '等待外部审批反馈中。',
            lastTurn: { state: 'settled', at: 10_000, outcome: 'success' }
          },
          {
            id: 'chat-decided-guard',
            title: '终态节点不被覆盖',
            lastActivityAt: 10_000,
            lastSaid: '已定案',
            lastTurn: { state: 'settled', at: 10_000, outcome: 'success' }
          }
        ]
      },
      20_000,
      {},
      {
        automations: [
          {
            id: 'auto-1',
            name: '合入热更接力',
            enabled: true,
            onceBy,
            chatId: 'chat-relay'
          },
          {
            id: 'auto-decided',
            name: '终态干扰定时',
            enabled: true,
            onceBy,
            chatId: 'chat-decided-guard'
          },
          // Already ran / disabled / recurring automations MUST be ignored
          {
            id: 'auto-ran',
            name: '已触发过',
            enabled: true,
            onceBy,
            lastRunAt: 14_000,
            chatId: 'chat-item-stale'
          },
          {
            id: 'auto-disabled',
            name: '已禁用',
            enabled: false,
            onceBy,
            chatId: 'chat-item-stale'
          },
          {
            id: 'auto-recurring',
            name: '每日定时',
            enabled: true,
            chatId: 'chat-item-stale'
          }
        ],
        waitingItemsByBot: {
          架构助手: [
            {
              chatId: 'chat-relay',
              waitText: '等待主工作区空闲后合入热更',
              waitAt: 10_000,
              links: [{ kind: 'automation', ref: 'auto-1', active: true, wakesAt: onceBy }]
            },
            {
              chatId: 'chat-item-active',
              waitText: '等待外部 Worker 跑完验证',
              waitAt: 10_000,
              links: [{ kind: 'dispatch', ref: 'ctx_live', state: 'working', settledAt: null }]
            },
            {
              chatId: 'chat-item-stale',
              waitText: '旧等待原因（忘记切状态）',
              waitAt: 10_000,
              links: [
                { kind: 'dispatch', ref: 'ctx_done', state: 'completed', settledAt: 14_500 },
                { kind: 'automation', ref: 'auto-ran', active: false }
              ]
            },
            {
              chatId: 'chat-item-fresh',
              waitText: '等待外部接口审批回执',
              waitAt: 10_000
            }
          ]
        }
      }
    )

    assert.equal(r1.tree.nodes['n_relay'].status, 'queued')
    assert.equal(r1.tree.nodes['n_relay'].queueMeta?.source, 'both')
    assert.equal(r1.tree.nodes['n_relay'].queueMeta?.nextRunAt, onceBy)
    assert.equal(r1.tree.nodes['n_relay'].queueMeta?.reason, '等待主工作区空闲后合入热更')
    assert.equal(r1.tree.nodes['n_relay'].queueMeta?.timedOut, undefined)

    assert.equal(r1.tree.nodes['n_item_active'].status, 'queued', '活跃 dispatch link 必须保持 queued')
    assert.equal(r1.tree.nodes['n_item_active'].queueMeta?.source, 'item')

    assert.equal(
      r1.tree.nodes['n_item_stale'].status,
      'waiting',
      '无活跃 link 且 wait.at 之后已有实质新回复 -> 严禁粘滞在 queued'
    )
    assert.equal(r1.tree.nodes['n_item_stale'].queueMeta, undefined)

    assert.equal(r1.tree.nodes['n_item_fresh'].status, 'queued', 'wait.at 之后无新回复 -> 判 queued')
    assert.equal(r1.tree.nodes['n_decided_guard'].status, 'decided', '终态绝不被 queued 覆盖')

    // queued nodes MUST NOT enter waitingNodeIds or distillCandidates!
    assert.deepEqual(r1.waitingNodeIds, ['n_item_stale'])
    assert.deepEqual(
      r1.distillCandidates.map((c) => c.nodeId),
      ['n_item_stale']
    )
    assert.deepEqual(r1.queuedNodeIds.sort(), ['n_item_active', 'n_item_fresh', 'n_relay'])

    // Progress & syncable nodes include queued
    const progress = getTreeProgress(r1.tree)
    assert.equal(progress.queued, 3)
    assert.equal(progress.waiting, 1)
    assert.equal(progress.decided, 1)
    assert.ok(getSyncableNodes(r1.tree).some((n) => n.id === 'n_relay'))

    // Round 2: Boundary within 3-min grace (now === onceBy + 180_000) -> STILL queued
    const rGrace = applyChatStatusRefresh(
      r1.tree,
      {
        架构助手: [
          {
            id: 'chat-relay',
            title: '定时接力合入',
            lastActivityAt: 10_000,
            lastSaid: '主工作区正忙，已挂定时稍后自动接力。',
            lastTurn: { state: 'settled', at: 10_000, outcome: 'success' }
          }
        ]
      },
      onceBy + AUTOMATION_ONCE_GRACE_MS,
      {},
      {
        automations: [
          { id: 'auto-1', name: '合入热更接力', enabled: true, onceBy, chatId: 'chat-relay' }
        ],
        waitingItemsByBot: {
          架构助手: [
            {
              chatId: 'chat-relay',
              waitText: '等待主工作区空闲后合入热更',
              waitAt: 10_000,
              links: [{ kind: 'automation', ref: 'auto-1', active: true, wakesAt: onceBy }]
            }
          ]
        }
      }
    )
    assert.equal(rGrace.tree.nodes['n_relay'].status, 'queued', '3 分钟宽限边界内必须保持 queued')

    // Round 3: Past 3-min grace (now === onceBy + 180_001) with !lastRunAt and !isBusy ->
    // falls back to waiting with timedOut: true (even when waiting item still links active:true!)
    const rTimeout = applyChatStatusRefresh(
      rGrace.tree,
      {
        架构助手: [
          {
            id: 'chat-relay',
            title: '定时接力合入',
            lastActivityAt: 10_000,
            lastSaid: '主工作区正忙，已挂定时稍后自动接力。',
            lastTurn: { state: 'settled', at: 10_000, outcome: 'success' }
          }
        ]
      },
      onceBy + AUTOMATION_ONCE_GRACE_MS + 1,
      {},
      {
        automations: [
          { id: 'auto-1', name: '合入热更接力', enabled: true, onceBy, chatId: 'chat-relay' }
        ],
        waitingItemsByBot: {
          架构助手: [
            {
              chatId: 'chat-relay',
              waitText: '等待主工作区空闲后合入热更',
              waitAt: 10_000,
              links: [{ kind: 'automation', ref: 'auto-1', active: true, wakesAt: onceBy }]
            }
          ]
        }
      }
    )
    assert.equal(rTimeout.tree.nodes['n_relay'].status, 'waiting', '超过 3 分钟宽限未触发应退回 waiting')
    assert.equal(rTimeout.tree.nodes['n_relay'].queueMeta?.timedOut, true)
    assert.equal(rTimeout.tree.nodes['n_relay'].queueMeta?.nextRunAt, onceBy)
    assert.deepEqual(rTimeout.timedOutNodeIds, ['n_relay'])
    assert.deepEqual(rTimeout.waitingNodeIds, [], '超时退回不得误触发自动关窗 waitingNodeIds')
    assert.deepEqual(rTimeout.distillCandidates, [], '超时退回无新回复时不得误触发自动提炼')

    // Round 4: isBusy strictly overrides queued -> queued/timedOut flips to chatting & clears queueMeta
    const rBusy = applyChatStatusRefresh(
      r1.tree,
      {
        架构助手: [
          {
            id: 'chat-relay',
            title: '定时接力合入',
            lastActivityAt: onceBy + 500,
            lastSaid: '主工作区正忙，已挂定时稍后自动接力。',
            lastTurn: { state: 'open', at: onceBy + 500 }
          }
        ]
      },
      onceBy + 1_000,
      { 'chat-relay': { agentActive: true, hasActiveChildWorker: false, rawState: 'working' } },
      {
        automations: [
          // Even if automations list hasn't updated lastRunAt yet!
          { id: 'auto-1', name: '合入热更接力', enabled: true, onceBy, chatId: 'chat-relay' }
        ]
      }
    )
    assert.equal(rBusy.tree.nodes['n_relay'].status, 'chatting', 'isBusy 优先级必须严格高于 queued')
    assert.equal(rBusy.tree.nodes['n_relay'].queueMeta, undefined, '进入 chatting 时必须清空 queueMeta')
    assert.deepEqual(rBusy.chattingNodeIds, ['n_relay'])

    // Round 5: Relay finishes (lastRunAt populated, settled) -> chatting -> waiting cleanly
    const rDone = applyChatStatusRefresh(
      rBusy.tree,
      {
        架构助手: [
          {
            id: 'chat-relay',
            title: '定时接力合入',
            lastActivityAt: onceBy + 25_000,
            lastSaid: '已完成合入与本机热更新，全部 100 条单测通过，请验收。',
            lastTurn: { state: 'settled', at: onceBy + 25_000, outcome: 'success' }
          }
        ]
      },
      onceBy + 26_000,
      { 'chat-relay': { agentActive: false, hasActiveChildWorker: false, rawState: 'done' } },
      {
        automations: [
          {
            id: 'auto-1',
            name: '合入热更接力',
            enabled: true,
            onceBy,
            lastRunAt: onceBy + 500,
            chatId: 'chat-relay'
          }
        ]
      }
    )
    assert.equal(rDone.tree.nodes['n_relay'].status, 'waiting')
    assert.equal(rDone.tree.nodes['n_relay'].queueMeta, undefined)
    assert.deepEqual(rDone.waitingNodeIds, ['n_relay'])
    assert.deepEqual(
      rDone.distillCandidates.map((c) => c.nodeId),
      ['n_relay']
    )

    // Entering chatting from timedOut waiting clears timedOut
    const rRetryFromTimeout = applyChatStatusRefresh(
      rTimeout.tree,
      {
        架构助手: [
          {
            id: 'chat-relay',
            title: '定时接力合入',
            lastActivityAt: onceBy + 250_000,
            lastSaid: '旧回复',
            lastTurn: { state: 'open', at: onceBy + 250_000 }
          }
        ]
      },
      onceBy + 250_500
    )
    assert.equal(rRetryFromTimeout.tree.nodes['n_relay'].status, 'chatting')
    assert.equal(rRetryFromTimeout.tree.nodes['n_relay'].queueMeta, undefined)
  })

  test('queued 非终态校验、自动提炼拦截、手动操作/重置、布局高度估算与旧存档向后兼容', () => {
    assert.equal(isTerminalNodeStatus('queued'), false)

    let tree = createTree({ title: '排队校验与布局', rootBotName: '架构助手', now: 1_000 })
    const parent = addChildNode(tree, tree.rootId, {
      id: 'p_node',
      role: 'decision',
      title: '发布主方案',
      now: 1_100
    })
    const qChild = addChildNode(parent.tree, 'p_node', {
      id: 'q_child',
      role: 'implement',
      title: '排队等待合入子任务',
      now: 1_200
    })
    const tChild = addChildNode(qChild.tree, 'p_node', {
      id: 't_child',
      role: 'implement',
      title: '超时退回等待子任务',
      now: 1_210
    })
    const legacyChild = addChildNode(tChild.tree, 'p_node', {
      id: 'legacy_child',
      role: 'explore',
      title: '旧版无 queueMeta 节点',
      now: 1_220
    })
    tree = updateNode(
      legacyChild.tree,
      'q_child',
      {
        status: 'queued',
        botName: '架构助手',
        chatId: 'chat-q-1',
        queueMeta: {
          nextRunAt: 1_798_465_200_000,
          reason: '等待主工作区空闲后自动合入与热更新本机插件',
          source: 'both'
        }
      },
      1_300
    )
    tree = updateNode(
      tree,
      't_child',
      {
        status: 'waiting',
        botName: '架构助手',
        chatId: 'chat-t-1',
        lastSaid: '已挂好定时接力。',
        queueMeta: {
          nextRunAt: 1_798_460_000_000,
          reason: '原定时接力',
          source: 'automation',
          timedOut: true
        }
      },
      1_310
    )

    // 1. Parent decide / reject MUST be blocked by queued child
    const decCheck = validateNodeCanFinalize(tree, 'p_node', 'decide')
    assert.equal(decCheck.allowed, false)
    assert.ok(decCheck.message?.includes(DECIDE_CHILDREN_INCOMPLETE_MESSAGE))
    assert.ok(decCheck.message?.includes('排队等待合入子任务'))
    assert.throws(() => decideNode(tree, 'p_node', '强锁父节点', 1_400), /排队等待合入子任务/)
    assert.throws(() => rejectNode(tree, 'p_node', '强否父节点', 1_400), /排队等待合入子任务/)

    // 2. Auto-distill strictly excludes queued nodes & queued ancestors
    assert.equal(isAutoDistillEligibleNode(tree, tree.nodes['q_child']), false)
    const skipAuto = applyAutoDistillResult(tree, 'q_child', {
      conclusion: '1. 结论：绝不能写入排队节点。',
      sourceVersion: 'v1:100',
      now: 1_450
    })
    assert.equal(skipAuto.applied, 'skipped')

    const grandUnderQ = addChildNode(tree, 'q_child', {
      id: 'g_under_q',
      role: 'explore',
      title: '排队节点下级',
      now: 1_460
    })
    const grandDecided = decideNode(grandUnderQ.tree, 'g_under_q', '1. 结论：下级已完成。', 1_470)
    const cascadeAncestors = findCascadeDistillAncestors(grandUnderQ.tree, grandDecided)
    assert.equal(cascadeAncestors.includes('q_child'), false, '级联提炼必须跳过 queued 祖先')

    // 3. Layout height estimation reserves space for queued & timedOut banners with zero overlap
    const hLegacy = estimateNodeHeight(tree.nodes['legacy_child'])
    const hQueued = estimateNodeHeight(tree.nodes['q_child'])
    const hTimedOut = estimateNodeHeight(tree.nodes['t_child'])
    assert.ok(hQueued > hLegacy + 30, `queued 卡片估高（${hQueued}）应明显大于普通卡片（${hLegacy}）`)
    assert.ok(hTimedOut > hLegacy + 30, `timedOut 卡片估高（${hTimedOut}）应预留超时提示条高度`)

    const layout = computeMindMapLayout(tree)
    const qEdge = layout.edges.find((e) => e.toId === 'q_child')
    assert.equal(qEdge?.childStatus, 'queued')
    const col2 = layout.nodes.filter((n) => n.depth === 2).sort((a, b) => a.y - b.y)
    for (let i = 1; i < col2.length; i += 1) {
      assert.ok(
        col2[i].y >= col2[i - 1].y + col2[i - 1].height,
        `含 queued / timedOut 卡片的同列布局严禁重叠`
      )
    }

    // 4. Legacy persisted JSON without queueMeta loads & progresses cleanly
    const legacyJsonTree = JSON.parse(JSON.stringify(tree)) as MindTree
    delete legacyJsonTree.nodes['legacy_child'].queueMeta
    const legacyProg = getTreeProgress(legacyJsonTree)
    assert.equal(legacyProg.queued, 1)
    assert.equal(legacyProg.waiting, 1)
    assert.equal(legacyProg.todo, 2)
    assert.ok(computeMindMapLayout(legacyJsonTree).nodes.length === Object.keys(legacyJsonTree.nodes).length)

    // 5. Queued node itself CAN be manually decided / rejected / reset, clearing queueMeta
    const resetQ = resetNodeStatus(tree, 'q_child', 1_500)
    assert.equal(resetQ.nodes['q_child'].status, 'waiting')
    assert.equal(resetQ.nodes['q_child'].queueMeta, undefined)

    const decidedQ = decideNode(tree, 'q_child', '主人手动提前拍板', 1_510)
    assert.equal(decidedQ.nodes['q_child'].status, 'decided')
    assert.equal(decidedQ.nodes['q_child'].queueMeta, undefined)

    const rejectedQ = rejectNode(tree, 'q_child', '主人手动提前否决', 1_520)
    assert.equal(rejectedQ.nodes['q_child'].status, 'rejected')
    assert.equal(rejectedQ.nodes['q_child'].queueMeta, undefined)
  })

  test('重复派发（续派）状态机：记录轮次与历史（上限 15 条）、终态续派自动解锁祖先、基线门控严防旧 settled 回复秒翻 waiting', () => {
    let tree = createTree({ title: '续派状态机测试', rootBotName: '技术主管', now: 1_000 })
    const parentAdded = addChildNode(tree, tree.rootId, {
      id: 'n_parent',
      role: 'decision',
      title: '父议题',
      now: 1_100
    })
    tree = parentAdded.tree
    const leafAdded = addChildNode(tree, 'n_parent', {
      id: 'n_leaf',
      role: 'implement',
      title: '子实现',
      now: 1_200
    })
    tree = leafAdded.tree

    // 1. First dispatch
    tree = markNodeDispatched(tree, 'n_leaf', {
      botName: '技术主管',
      botId: 'bot-uuid-1',
      chatId: 'aaaa1111-1111-4111-8111-111111111111',
      chatTitle: '子实现',
      dispatchedAt: 2_000,
      dispatchRefNodeIds: [tree.rootId]
    })
    assert.equal(tree.nodes['n_leaf'].dispatchCount, 1)
    assert.equal(tree.nodes['n_leaf'].botId, 'bot-uuid-1')
    assert.equal(tree.nodes['n_leaf'].dispatchHistory?.length, 1)

    // First round completes and both leaf & parent are locked (`decided`)
    const round1Chat = {
      id: 'aaaa1111-1111-4111-8111-111111111111',
      title: '子实现',
      lastActivityAt: 3_000,
      lastSaid: '第一轮已完成，核心改动已落地。',
      lastTurn: { state: 'settled', at: 3_000, outcome: 'success' },
      closed: true
    }
    const r1 = applyChatStatusRefresh(tree, { 技术主管: [round1Chat] }, 3_100)
    tree = r1.tree
    assert.equal(tree.nodes['n_leaf'].status, 'waiting')

    tree = decideNode(tree, 'n_leaf', '第一轮定论', 3_200)
    tree = decideNode(tree, 'n_parent', '父级已定案', 3_300)
    assert.equal(tree.nodes['n_leaf'].status, 'decided')
    assert.equal(tree.nodes['n_parent'].status, 'decided')

    // 2. Follow-up dispatch on terminal node must unlock both leaf and locked parent ancestor,
    //    and persist `dispatchBaselineVersion` to block stale round-1 settled snapshots
    const baseline = computeChatSourceVersion(round1Chat)
    tree = markNodeDispatched(tree, 'n_leaf', {
      botName: '技术主管',
      botId: 'bot-uuid-1',
      chatId: 'aaaa1111-1111-4111-8111-111111111111',
      chatTitle: '子实现',
      dispatchedAt: 10_000,
      isFollowUp: true,
      followUpInstruction: '结合最新参考会话补查边界条件',
      dispatchBaselineVersion: baseline,
      dispatchRefNodeIds: []
    })
    assert.equal(tree.nodes['n_leaf'].status, 'chatting')
    assert.equal(tree.nodes['n_leaf'].chatClosed, false)
    assert.equal(tree.nodes['n_leaf'].dispatchCount, 2)
    assert.equal(tree.nodes['n_leaf'].dispatchBaselineVersion, baseline)
    assert.equal(tree.nodes['n_leaf'].dispatchRefNodeIds, undefined, '续派本轮未勾参考会话应清空上次勾选')
    assert.equal(tree.nodes['n_leaf'].dispatchHistory?.length, 2)
    assert.equal(tree.nodes['n_leaf'].dispatchHistory?.[1].instruction, '结合最新参考会话补查边界条件')
    assert.equal(tree.nodes['n_parent'].status, 'todo', '已锁定父节点必须同步解锁，严禁保留非法树态')

    // 3. Immediate poll still sees old round-1 settled reply -> MUST stay `chatting`, NOT flip to `waiting`
    const stalePoll = applyChatStatusRefresh(
      tree,
      { 技术主管: [{ ...round1Chat, closed: false }] },
      10_500
    )
    assert.equal(stalePoll.tree.nodes['n_leaf'].status, 'chatting')
    assert.equal(stalePoll.waitingNodeIds.length, 0)
    assert.equal(stalePoll.distillCandidates.length, 0)
    assert.equal(stalePoll.tree.nodes['n_leaf'].dispatchBaselineVersion, baseline)

    // 4. Genuine round-2 settled reply arrives -> flips cleanly to `waiting`, clears baseline, queues distill
    const round2Chat = {
      id: 'aaaa1111-1111-4111-8111-111111111111',
      title: '子实现',
      lastActivityAt: 15_000,
      lastSaid: '第二轮已结合新上下文补齐边界条件校验。',
      lastTurn: { state: 'settled', at: 15_000, outcome: 'success' },
      closed: false
    }
    const freshPoll = applyChatStatusRefresh(stalePoll.tree, { 技术主管: [round2Chat] }, 15_200)
    assert.equal(freshPoll.tree.nodes['n_leaf'].status, 'waiting')
    assert.deepEqual(freshPoll.waitingNodeIds, ['n_leaf'])
    assert.equal(freshPoll.tree.nodes['n_leaf'].dispatchBaselineVersion, undefined)
    assert.ok(freshPoll.distillCandidates.some((c) => c.nodeId === 'n_leaf'))

    // 5. History cap at 15 entries
    let capTree = freshPoll.tree
    for (let i = 0; i < 20; i += 1) {
      capTree = markNodeDispatched(capTree, 'n_leaf', {
        botName: '技术主管',
        chatId: 'aaaa1111-1111-4111-8111-111111111111',
        dispatchedAt: 20_000 + i * 100,
        isFollowUp: true,
        followUpInstruction: `第${i + 3}轮追加`
      })
    }
    assert.equal(capTree.nodes['n_leaf'].dispatchCount, 22)
    assert.equal(capTree.nodes['n_leaf'].dispatchHistory?.length, 15)
    assert.equal(capTree.nodes['n_leaf'].dispatchHistory?.[14].instruction, '第22轮追加')
  })
})
