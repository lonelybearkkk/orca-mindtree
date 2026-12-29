import { assert, describe, test } from 'orca/testing'
import { addChildNode, createTree, decideNode, markNodeDispatched, rejectNode } from '../core/tree.ts'
import type { MindTree, UserPrefs } from '../core/types.ts'
import { startMainViewServer, type FullStatePayload, type MainViewBackend } from '../server.ts'
import {
  buildDispatchReferenceTreeRows,
  buildDispatchRequestPayload,
  createDispatchModalElements,
  isNonCliReferenceBotAgent,
  MAX_DISPATCH_REF_SESSIONS,
  resolveDispatchTarget,
  sanitizeDispatchReferenceNodeIds,
  type DispatchModalDocElementLike,
  type DispatchModalDocumentLike
} from './app.js'

interface FakeElement extends DispatchModalDocElementLike {
  tagName: string
  children: FakeElement[]
}

function createFakeDocument(): DispatchModalDocumentLike {
  return {
    createElement(tag: string): FakeElement {
      const el: FakeElement = {
        tagName: tag.toLowerCase(),
        className: '',
        innerHTML: '',
        textContent: '',
        style: {},
        dataset: {},
        children: [],
        append(...nodes: DispatchModalDocElementLike[]) {
          for (const n of nodes) el.children.push(n as FakeElement)
        },
        appendChild(node: DispatchModalDocElementLike) {
          el.children.push(node as FakeElement)
          return node
        }
      }
      return el
    }
  }
}

function collectElements(root: FakeElement): FakeElement[] {
  const out: FakeElement[] = [root]
  for (const child of root.children) {
    out.push(...collectElements(child))
  }
  return out
}

function serializeTreeText(root: FakeElement): string {
  return collectElements(root)
    .map((el) => `${el.innerHTML}\n${el.textContent ?? ''}`)
    .join('\n')
}

function buildTestTree(): {
  tree: MindTree
  parentId: string
  childAId: string
  childBId: string
  siblingId: string
  dispatchedId: string
  decidedId: string
  rejectedId: string
} {
  let tree = createTree({
    title: '主线方案评审',
    rootBotName: '架构助手',
    now: 1_000
  })

  const parent = addChildNode(tree, tree.rootId, {
    role: 'decision',
    title: '认证架构选型',
    prompt: '评估 JWT 与 Session 方案优劣',
    now: 1_100
  })
  tree = parent.tree

  const childA = addChildNode(tree, parent.node.id, {
    role: 'explore',
    title: '子分叉 A：查清 Token 续期细节',
    now: 1_200
  })
  tree = childA.tree

  const childB = addChildNode(tree, parent.node.id, {
    role: 'implement',
    title: '子分叉 B：补齐中间件单测',
    now: 1_300
  })
  tree = childB.tree

  const sibling = addChildNode(tree, tree.rootId, {
    role: 'explore',
    title: '无关同级分叉：日志存储成本',
    now: 1_400
  })
  tree = sibling.tree

  const dispatched = addChildNode(tree, tree.rootId, {
    role: 'decision',
    title: '已派发分叉',
    now: 1_500
  })
  tree = markNodeDispatched(dispatched.tree, dispatched.node.id, {
    botName: '架构助手',
    chatId: '11111111-1111-4111-8111-111111111111',
    chatTitle: '已派发分叉',
    dispatchedAt: 1_550
  })

  const decided = addChildNode(tree, tree.rootId, {
    role: 'decision',
    title: '已定案分叉',
    now: 1_600
  })
  tree = decideNode(decided.tree, decided.node.id, '采用方案一', 1_650)

  const rejected = addChildNode(tree, tree.rootId, {
    role: 'decision',
    title: '已否决分叉',
    now: 1_700
  })
  tree = rejectNode(rejected.tree, rejected.node.id, '维护成本过高', 1_750)

  return {
    tree,
    parentId: parent.node.id,
    childAId: childA.node.id,
    childBId: childB.node.id,
    siblingId: sibling.node.id,
    dispatchedId: dispatched.node.id,
    decidedId: decided.node.id,
    rejectedId: rejected.node.id
  }
}

describe('当前节点派发：彻底移除目标分叉 / 独立子聊窗选择能力（Item 398）', () => {
  test('resolveDispatchTarget 对叶子节点与带多个待聊子节点的父节点都唯一绑定当前节点本身', () => {
    const { tree, parentId, childAId } = buildTestTree()

    // Parent with multiple pending children must still bind strictly to itself
    const parentRes = resolveDispatchTarget(tree, parentId)
    assert.equal(parentRes.ok, true)
    if (parentRes.ok) {
      assert.equal(parentRes.node.id, parentId)
      assert.deepEqual(parentRes.nodeIds, [parentId])
      assert.equal(parentRes.defaultBotName, '架构助手')
    }

    // Leaf node binds strictly to itself
    const leafRes = resolveDispatchTarget(tree, childAId)
    assert.equal(leafRes.ok, true)
    if (leafRes.ok) {
      assert.equal(leafRes.node.id, childAId)
      assert.deepEqual(leafRes.nodeIds, [childAId])
    }
  })

  test('resolveDispatchTarget 对根节点、未派发终态节点与空目标给出边界拦截，对已派发节点放行进入原会话续发模式（含终态/忙碌）', () => {
    const { tree, dispatchedId, decidedId, rejectedId } = buildTestTree()

    const rootRes = resolveDispatchTarget(tree, tree.rootId)
    assert.equal(rootRes.ok, false)
    if (!rootRes.ok) {
      assert.equal(rootRes.reason, 'root')
      assert.match(rootRes.message, /主线根节点/)
    }

    const dispRes = resolveDispatchTarget(tree, dispatchedId)
    assert.equal(dispRes.ok, true)
    if (dispRes.ok) {
      assert.equal(dispRes.mode, 'followup')
      assert.equal(dispRes.node.id, dispatchedId)
      assert.equal(dispRes.isBusy, true)
      assert.equal(dispRes.dispatchRound, 2)
    }

    // Dispatched + terminal (`decided`) node is allowed into follow-up mode with `isTerminal: true`
    tree.nodes[decidedId].chatId = '33333333-3333-4333-8333-333333333333'
    tree.nodes[decidedId].botName = '架构助手'
    const decidedBoundRes = resolveDispatchTarget(tree, decidedId)
    assert.equal(decidedBoundRes.ok, true)
    if (decidedBoundRes.ok) {
      assert.equal(decidedBoundRes.mode, 'followup')
      assert.equal(decidedBoundRes.isTerminal, true)
    }

    // Unbound terminal nodes remain blocked
    delete tree.nodes[decidedId].chatId
    const decRes = resolveDispatchTarget(tree, decidedId)
    assert.equal(decRes.ok, false)
    if (!decRes.ok) {
      assert.equal(decRes.reason, 'decided')
      assert.match(decRes.message, /已锁定定案/)
    }

    const rejRes = resolveDispatchTarget(tree, rejectedId)
    assert.equal(rejRes.ok, false)
    if (!rejRes.ok) {
      assert.equal(rejRes.reason, 'rejected')
      assert.match(rejRes.message, /已否决/)
    }

    const missingRes = resolveDispatchTarget(tree, 'non-existent-id')
    assert.equal(missingRes.ok, false)
    if (!missingRes.ok) {
      assert.equal(missingRes.reason, 'missing')
    }
  })

  test('渲染当前节点派发弹窗时绝不展示目标分叉选择列表或复选框，且仅在左侧呈现当前节点只读卡、目标 Bot、参考会话层级树，右侧呈现前情提要预览', () => {
    const { tree, parentId, dispatchedId } = buildTestTree()
    const doc = createFakeDocument()
    const targetNode = tree.nodes[parentId]

    const {
      wrap,
      leftCol,
      rightCol,
      targetField,
      botSelect,
      botHint,
      refPanel,
      refCountPill,
      refSearchInput,
      onlyChatCheckbox,
      btnExpandToggle,
      btnClearRefs,
      refChipsBar,
      refTreeBox,
      previewStats,
      previewBox,
      primaryNode
    } = createDispatchModalElements(doc, tree, [targetNode], tree.rootBotName)

    assert.equal(primaryNode.id, parentId)
    assert.equal(wrap.className, 'mv-dispatch-grid')
    assert.equal(leftCol.className, 'mv-dispatch-col-left')
    assert.equal(rightCol.className, 'mv-dispatch-col-right')
    assert.equal(botSelect.className, 'mv-select')
    assert.equal(botHint.hidden, true)
    assert.equal(previewBox.className, 'mv-preview-box')
    assert.equal(refCountPill.textContent, `0 / ${MAX_DISPATCH_REF_SESSIONS}`)
    assert.equal(refSearchInput.type, 'search')
    assert.equal(onlyChatCheckbox.type, 'checkbox')
    assert.equal(btnClearRefs.disabled, true)
    assert.equal(refChipsBar.hidden, true)
    assert.ok(btnExpandToggle.textContent === '全部收起' || btnExpandToggle.textContent === '全部展开')
    assert.equal(previewStats.textContent, '0 字 · 附带 0 个会话')

    const allEls = collectElements(wrap as FakeElement)
    const targetFieldEls = collectElements(targetField as FakeElement)
    const fullText = serializeTreeText(wrap as FakeElement)

    // Regression guard (Item 398): target dispatch section must NEVER render branch-selection checkboxes/cards
    assert.equal(
      targetFieldEls.some((el) => el.tagName === 'input'),
      false,
      '当前待派发目标区不得渲染任何复选框/输入框用于选择派发目标分支'
    )
    assert.equal(
      allEls.some((el) => el.className.includes('mv-check-card')),
      false,
      '派发弹窗不得渲染 mv-check-card 目标分叉勾选卡片'
    )
    assert.equal(
      allEls.some((el) => el.className.includes('mv-dispatch-warn')),
      false,
      '派发弹窗不得渲染批量派发告警条'
    )
    assert.ok(!fullText.includes('选择要派发到独立子聊窗的分叉'))
    assert.ok(!fullText.includes('请至少勾选'))
    assert.ok(!fullText.includes('示例首张'))

    // Every input inside the modal belongs strictly to the reference session picker (default unchecked!)
    const allInputs = allEls.filter((el) => el.tagName === 'input')
    assert.ok(allInputs.length > 0, '左栏参考会话面板应渲染搜索框与参考会话多选框')
    for (const inp of allInputs) {
      assert.ok(
        inp.className.includes('mv-dispatch-ref-search') ||
          inp.className.includes('mv-ref-only-chat-chk') ||
          inp.className.includes('mv-ref-tree-checkbox'),
        `弹窗内所有 input 必须归属参考会话面板，不应出现目标分叉选择控件：${inp.className}`
      )
      if (inp.type === 'checkbox') {
        assert.equal(Boolean(inp.checked), false, '每次打开弹窗默认空白不预选')
      }
    }

    // Current target node and no-chat nodes are strictly disabled in the reference picker; valid chat node is enabled
    const refCheckboxes = collectElements(refTreeBox as FakeElement).filter(
      (el) => el.className === 'mv-ref-tree-checkbox'
    )
    const currentNodeChk = refCheckboxes.find((el) => el.dataset.refNodeId === parentId)
    const dispatchedChk = refCheckboxes.find((el) => el.dataset.refNodeId === dispatchedId)
    assert.ok(currentNodeChk && currentNodeChk.disabled === true, '当前待派发节点在参考树中必须禁选')
    assert.ok(dispatchedChk && dispatchedChk.disabled === false, '有有效 chatId 的其他节点必须可勾选')

    // Must show single read-only current node card, target bot selector, reference session panel, and preview
    const targetCards = allEls.filter((el) => el.className === 'mv-dispatch-target-card')
    assert.equal(targetCards.length, 1)
    assert.equal(targetCards[0].dataset.nodeId, parentId)
    assert.ok(serializeTreeText(refPanel as FakeElement).includes('📎 附带参考会话'))
    assert.ok(fullText.includes('当前派发节点'))
    assert.ok(fullText.includes(targetNode.title))
    assert.ok(targetNode.prompt && fullText.includes(targetNode.prompt))
    assert.ok(fullText.includes('派发目标 Bot'))
    assert.ok(fullText.includes('自动拼接的「前情提要」预览'))
  })

  test('提交派发请求固定仅携带当前节点 ID，并支持可选 referenceNodeIds 过滤/去重/上限 8 与端到端 HTTP 预览和派发', async () => {
    const { tree, parentId, childAId, childBId, dispatchedId } = buildTestTree()

    const payload = buildDispatchRequestPayload(tree, parentId, '架构师Bot')
    assert.equal(payload.ok, true)
    if (!payload.ok) return
    assert.deepEqual(payload.body, {
      treeId: tree.id,
      nodeIds: [parentId],
      targetBotName: '架构师Bot'
    })

    // With referenceNodeIds: strictly keeps nodeIds=[parentId] and attaches sanitized referenceNodeIds separately
    const payloadWithRef = buildDispatchRequestPayload(tree, parentId, '架构师Bot', [
      parentId,
      childAId,
      dispatchedId,
      dispatchedId
    ])
    assert.equal(payloadWithRef.ok, true)
    if (!payloadWithRef.ok) return
    assert.deepEqual(payloadWithRef.body, {
      treeId: tree.id,
      nodeIds: [parentId],
      targetBotName: '架构师Bot',
      referenceNodeIds: [dispatchedId]
    })

    // End-to-end check against real MainViewServer static assets, /api/dispatch/preview, and /api/dispatch route
    let state: FullStatePayload = {
      trees: [tree],
      prefs: { viewMode: 'mindmap', closeChildChatOnDecide: true, activeTreeId: tree.id },
      settings: { closeChildChatOnDecide: true, enableLocalAiAssist: true }
    }
    const dispatchedCalls: Array<{
      treeId: string
      nodeIds: string[]
      targetBotName: string
      referenceNodeIds?: string[]
    }> = []

    const backend: MainViewBackend = {
      async loadState() {
        return JSON.parse(JSON.stringify(state)) as FullStatePayload
      },
      async saveState(trees: MindTree[], prefs: UserPrefs) {
        state = { ...state, trees, prefs }
        return JSON.parse(JSON.stringify(state)) as FullStatePayload
      },
      async listBots() {
        return [
          { id: 'b1', name: '架构助手', agent: 'claude', chatCount: 2 },
          { id: 'b2', name: '架构师Bot', agent: 'claude', chatCount: 1 },
          { id: 'b3', name: '外部助手', agent: 'antigravity', chatCount: 1 }
        ]
      },
      async listChats() {
        return []
      },
      async openChat() {},
      async closeChat() {
        return { closed: true }
      },
      async splitBranches() {
        return { candidates: [], source: 'heuristic', contextPreview: '' }
      },
      async dispatchNodes(treeId, nodeIds, targetBotName, referenceNodeIds) {
        dispatchedCalls.push({ treeId, nodeIds, targetBotName, referenceNodeIds })
        const t = state.trees.find((item) => item.id === treeId)!
        return {
          tree: t,
          results: nodeIds.map((id) => ({
            nodeId: id,
            ok: true,
            botName: targetBotName,
            chatId: '22222222-2222-4222-8222-222222222222',
            chatTitle: t.nodes[id]?.title
          }))
        }
      },
      async refreshChatting() {
        return { tree, trees: state.trees, changedNodeIds: [] }
      },
      async distillConclusion() {
        return { conclusion: '', source: 'heuristic', lastSaid: '' }
      },
      async mergeToMain() {
        return { tree, botName: tree.rootBotName }
      }
    }

    const server = await startMainViewServer(backend)
    try {
      const htmlRes = await fetch(`${server.baseUrl}/?token=${encodeURIComponent(server.token)}`)
      assert.equal(htmlRes.status, 200)
      const html = await htmlRes.text()
      assert.ok(html.includes('id="btn-insp-dispatch"'))
      assert.ok(!html.includes('id="btn-dispatch-current"'))
      assert.ok(!html.includes('id="btn-batch-dispatch"'))
      assert.ok(!html.includes('id="todo-count-badge"'))
      assert.ok(!html.includes('勾选待聊分叉'))

      const cssRes = await fetch(
        `${server.baseUrl}/assets/styles.css?token=${encodeURIComponent(server.token)}`
      )
      assert.equal(cssRes.status, 200)
      const cssText = await cssRes.text()
      assert.ok(cssText.includes('.mv-modal.is-dispatch-wide'))
      assert.ok(cssText.includes('@media (max-width: 759px)'))

      const jsRes = await fetch(
        `${server.baseUrl}/assets/app.js?token=${encodeURIComponent(server.token)}`
      )
      assert.equal(jsRes.status, 200)
      const jsText = await jsRes.text()
      assert.ok(!jsText.includes('选择要派发到独立子聊窗的分叉'))
      assert.ok(!jsText.includes('请至少勾选一个分叉'))
      assert.ok(!jsText.includes('mv-dispatch-warn'))

      // /api/dispatch/preview renders Scheme T1 reference section when referenceNodeIds provided
      const previewRes = await fetch(`${server.baseUrl}/api/dispatch/preview`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.token}`,
          Origin: server.baseUrl
        },
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: parentId,
          targetBotName: '架构师Bot',
          referenceNodeIds: [dispatchedId]
        })
      })
      assert.equal(previewRes.status, 200)
      const previewJson = (await previewRes.json()) as { ok: boolean; subject: string; body: string }
      assert.equal(previewJson.ok, true)
      assert.ok(previewJson.body.includes('## 📎 附带参考会话（按需读取）'))
      assert.ok(previewJson.body.includes('`orca_session_id:11111111-1111-4111-8111-111111111111`'))
      assert.ok(
        previewJson.body.includes(
          '`orca agent read orca_session_id:11111111-1111-4111-8111-111111111111 --limit 60 --json`'
        )
      )

      const dispatchRes = await fetch(`${server.baseUrl}/api/dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.token}`,
          Origin: server.baseUrl
        },
        body: JSON.stringify(payloadWithRef.body)
      })
      assert.equal(dispatchRes.status, 200)
      const dispatchJson = (await dispatchRes.json()) as { ok: boolean; results: Array<{ nodeId: string }> }
      assert.equal(dispatchJson.ok, true)
      assert.equal(dispatchedCalls.length, 1)
      assert.deepEqual(dispatchedCalls[0].nodeIds, [parentId])
      assert.equal(dispatchedCalls[0].targetBotName, '架构师Bot')
      assert.deepEqual(dispatchedCalls[0].referenceNodeIds, [dispatchedId])
      assert.ok(!dispatchedCalls[0].nodeIds.includes(childAId))
      assert.ok(!dispatchedCalls[0].nodeIds.includes(childBId))
    } finally {
      await server.close()
    }
  })
})

describe('U2 宽屏双栏派发：参考会话层级树过滤、搜索自动展开、上限 8 与非命令行引擎提示', () => {
  test('完整父子层级树支持根节点/已关闭/跨Bot/已含定论节点勾选，当前节点与无会话/脏 chatId 节点占位禁选', () => {
    let tree = createTree({
      title: '订单中心改造',
      rootBotName: '架构助手',
      rootChatId: '00000000-0000-4000-8000-000000000000',
      now: 1_000
    })

    const noChatParent = addChildNode(tree, tree.rootId, {
      id: 'n_folder',
      role: 'decision',
      title: '核心域拆分',
      now: 1_100
    })
    tree = noChatParent.tree

    const closedGrandchild = addChildNode(tree, 'n_folder', {
      id: 'n_closed_leaf',
      role: 'explore',
      title: '历史分库摸底',
      now: 1_200
    })
    tree = closedGrandchild.tree
    tree.nodes['n_closed_leaf'].chatId = '11111111-1111-4111-8111-111111111111'
    tree.nodes['n_closed_leaf'].botName = 'DBA助手'
    tree.nodes['n_closed_leaf'].chatClosed = true
    tree.nodes['n_closed_leaf'].conclusion = '1. 结论：订单表按商户号哈希拆 16 库。'

    const dirtyLeaf = addChildNode(tree, 'n_folder', {
      id: 'n_dirty',
      role: 'explore',
      title: '脏ID占位',
      now: 1_250
    })
    tree = dirtyLeaf.tree
    tree.nodes['n_dirty'].chatId = 'msg_99887766'

    const target = addChildNode(tree, tree.rootId, {
      id: 'n_target',
      role: 'implement',
      title: '实现订单归档脚本',
      now: 1_300
    })
    tree = target.tree

    const full = buildDispatchReferenceTreeRows(tree, {
      targetNodeIds: ['n_target'],
      targetBotName: '架构助手'
    })
    assert.equal(full.totalSelectableCount, 2, '根节点 + 已关闭跨Bot叶子共 2 个可勾选会话')
    const byId = new Map(full.rows.map((r) => [r.node.id, r]))
    assert.equal(byId.get(tree.rootId)?.selectable, true)
    assert.equal(byId.get(tree.rootId)?.depth, 0)
    assert.equal(byId.get('n_folder')?.selectable, false)
    assert.equal(byId.get('n_folder')?.hasValidChat, false)
    assert.equal(byId.get('n_folder')?.depth, 1)
    assert.equal(byId.get('n_closed_leaf')?.selectable, true)
    assert.equal(byId.get('n_closed_leaf')?.depth, 2)
    assert.equal(byId.get('n_closed_leaf')?.chatClosed, true)
    assert.equal(byId.get('n_closed_leaf')?.isCrossBot, true)
    assert.equal(byId.get('n_closed_leaf')?.hasConclusion, true)
    assert.equal(byId.get('n_dirty')?.selectable, false)
    assert.equal(byId.get('n_target')?.isTarget, true)
    assert.equal(byId.get('n_target')?.selectable, false)

    // 折叠 n_folder 后其子节点隐藏
    const collapsed = buildDispatchReferenceTreeRows(tree, {
      targetNodeIds: ['n_target'],
      collapsedIds: new Set(['n_folder'])
    })
    assert.ok(!collapsed.rows.some((r) => r.node.id === 'n_closed_leaf'))

    // 关键词搜索命中深层子节点时自动保留祖先路径并自动展开（无视 collapsedIds）
    const searched = buildDispatchReferenceTreeRows(tree, {
      targetNodeIds: ['n_target'],
      query: '分库摸底',
      collapsedIds: new Set(['n_folder'])
    })
    assert.deepEqual(
      searched.rows.map((r) => r.node.id),
      [tree.rootId, 'n_folder', 'n_closed_leaf']
    )
    assert.equal(searched.rows[1].isAncestorContextOnly, true)
    assert.equal(searched.rows[1].isExpanded, true)

    // 「仅看有会话」过滤隐藏无会话叶子（n_dirty、n_target），保留维系路径的无会话祖先 n_folder
    const onlyChat = buildDispatchReferenceTreeRows(tree, {
      targetNodeIds: ['n_target'],
      onlyWithChat: true
    })
    assert.deepEqual(
      onlyChat.rows.map((r) => r.node.id),
      [tree.rootId, 'n_folder', 'n_closed_leaf']
    )
    assert.ok(!onlyChat.rows.some((r) => r.node.id === 'n_dirty'))
    assert.ok(!onlyChat.rows.some((r) => r.node.id === 'n_target'))
  })

  test('sanitizeDispatchReferenceNodeIds 上限 8 个且去重；isNonCliReferenceBotAgent 精准识别非命令行引擎且放行 claude/codex/antigravity/agy/gemini 等', () => {
    let tree = createTree({ title: '上限测试', rootBotName: 'BotA', now: 1 })
    const ids: string[] = []
    for (let i = 1; i <= 10; i += 1) {
      const id = `n_${i}`
      tree = addChildNode(tree, tree.rootId, { id, role: 'explore', title: `节点${i}`, now: i }).tree
      tree.nodes[id].chatId = `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`
      ids.push(id)
    }
    const sanitized = sanitizeDispatchReferenceNodeIds(tree, ['n_1'], ids)
    assert.equal(sanitized.length, MAX_DISPATCH_REF_SESSIONS)
    assert.deepEqual(sanitized, ['n_2', 'n_3', 'n_4', 'n_5', 'n_6', 'n_7', 'n_8', 'n_9'])

    assert.equal(isNonCliReferenceBotAgent('claude'), false)
    assert.equal(isNonCliReferenceBotAgent('Claude'), false)
    assert.equal(isNonCliReferenceBotAgent('codex'), false)
    assert.equal(isNonCliReferenceBotAgent('antigravity'), false)
    assert.equal(isNonCliReferenceBotAgent('agy'), false)
    assert.equal(isNonCliReferenceBotAgent('gemini'), false)
    assert.equal(isNonCliReferenceBotAgent('opencode'), false)
    assert.equal(isNonCliReferenceBotAgent('devin'), false)
    assert.equal(isNonCliReferenceBotAgent(''), false)
    assert.equal(isNonCliReferenceBotAgent(undefined), false)
    assert.equal(isNonCliReferenceBotAgent('custom-web-bot'), true)
  })

  test('续派双栏弹窗：目标 Bot 只读锁定、追加要求框、默认全不预选、🆕 有更新 / 上次已选 徽标与一键勾选，且 HTTP 预览/派发透传 followUpInstruction', async () => {
    let tree = createTree({
      title: '缓存升级主线',
      rootBotName: '技术主管',
      rootChatId: '00000000-0000-4000-8000-000000000000',
      now: 1_000
    })
    tree.nodes[tree.rootId].lastActivityAt = 1_500

    const prevUpdated = addChildNode(tree, tree.rootId, {
      id: 'n_prev_upd',
      role: 'explore',
      title: '压测数据更新',
      now: 1_100
    })
    tree = prevUpdated.tree
    tree.nodes['n_prev_upd'].chatId = '11111111-1111-4111-8111-111111111111'
    tree.nodes['n_prev_upd'].botName = '技术主管'
    tree.nodes['n_prev_upd'].lastActivityAt = 6_000

    const newlyUpdated = addChildNode(tree, tree.rootId, {
      id: 'n_new_upd',
      role: 'decision',
      title: '新淘汰策略讨论',
      now: 1_200
    })
    tree = newlyUpdated.tree
    tree.nodes['n_new_upd'].chatId = '22222222-2222-4222-8222-222222222222'
    tree.nodes['n_new_upd'].botName = '架构师Bot'
    tree.nodes['n_new_upd'].lastActivityAt = 7_000

    const prevUnchanged = addChildNode(tree, tree.rootId, {
      id: 'n_prev_same',
      role: 'explore',
      title: '未变历史基线',
      now: 1_250
    })
    tree = prevUnchanged.tree
    tree.nodes['n_prev_same'].chatId = '33333333-3333-4333-8333-333333333333'
    tree.nodes['n_prev_same'].botName = '技术主管'
    tree.nodes['n_prev_same'].lastActivityAt = 2_000

    const targetAdded = addChildNode(tree, tree.rootId, {
      id: 'n_target',
      role: 'implement',
      title: '落地缓存写入',
      now: 1_300
    })
    tree = markNodeDispatched(targetAdded.tree, 'n_target', {
      botName: '技术主管',
      chatId: '44444444-4444-4444-8444-444444444444',
      chatTitle: '落地缓存写入',
      dispatchedAt: 4_000,
      dispatchRefNodeIds: ['n_prev_upd', 'n_prev_same']
    })
    tree.nodes['n_target'].chatClosed = true

    const doc = createFakeDocument()
    const elements = createDispatchModalElements(doc, tree, [tree.nodes['n_target']], '技术主管', {
      mode: 'followup'
    })

    assert.equal(elements.isFollowUp, true)
    assert.equal(elements.nextDispatchRound, 2)
    assert.equal(elements.botSelect.disabled, true, '续发模式目标 Bot 必须只读锁定')
    assert.ok(elements.followupTextarea, '续发模式必须渲染本轮追加要求输入框')
    assert.ok(elements.btnSelectUpdatedRefs, '续发模式必须渲染一键勾选有更新按钮')
    assert.equal(elements.btnSelectUpdatedRefs?.disabled, false)
    assert.match(elements.btnSelectUpdatedRefs?.textContent ?? '', /2/)

    const fullText = serializeTreeText(elements.wrap as FakeElement)
    assert.ok(fullText.includes('第 2 轮 · 复用原会话'))
    assert.ok(fullText.includes('原聊窗：已关闭（发送时自动恢复原历史并续发）'))
    assert.ok(fullText.includes('🆕 上次已选·有更新'))
    assert.ok(fullText.includes('🆕 有更新'))
    assert.ok(fullText.includes('上次已选'))

    // Default unchecked even for previously selected or updated sessions
    const refCheckboxes = collectElements(elements.refTreeBox as FakeElement).filter(
      (el) => el.className === 'mv-ref-tree-checkbox'
    )
    for (const chk of refCheckboxes) {
      assert.equal(Boolean(chk.checked), false, '续派弹窗打开时必须默认全不预选')
    }
    const selfChk = refCheckboxes.find((el) => el.dataset.refNodeId === 'n_target')
    assert.ok(selfChk && selfChk.disabled === true, '当前节点自身在参考树中必须禁选')

    // buildDispatchRequestPayload locks bot to original bound bot and attaches followUpInstruction
    const req = buildDispatchRequestPayload(
      tree,
      'n_target',
      '试图切换的其他Bot',
      ['n_prev_upd', 'n_new_upd', 'n_target'],
      { followUpInstruction: '结合新压测数据核对 TTL' }
    )
    assert.equal(req.ok, true)
    if (!req.ok) return
    assert.equal(req.mode, 'followup')
    assert.deepEqual(req.body, {
      treeId: tree.id,
      nodeIds: ['n_target'],
      targetBotName: '技术主管',
      referenceNodeIds: ['n_prev_upd', 'n_new_upd'],
      followUpInstruction: '结合新压测数据核对 TTL'
    })

    // End-to-end HTTP check for /api/dispatch/preview (followup) and /api/dispatch (with followUpInstruction)
    let state: FullStatePayload = {
      trees: [tree],
      prefs: { viewMode: 'mindmap', closeChildChatOnDecide: true, activeTreeId: tree.id },
      settings: { closeChildChatOnDecide: true, enableLocalAiAssist: true }
    }
    const calls: Array<{
      nodeIds: string[]
      targetBotName: string
      referenceNodeIds?: string[]
      followUpInstruction?: string
    }> = []

    const backend: MainViewBackend = {
      async loadState() {
        return JSON.parse(JSON.stringify(state)) as FullStatePayload
      },
      async saveState(trees, prefs) {
        state = { ...state, trees, prefs }
        return JSON.parse(JSON.stringify(state)) as FullStatePayload
      },
      async listBots() {
        return [{ id: 'b1', name: '技术主管', agent: 'claude' }]
      },
      async listChats() {
        return []
      },
      async openChat() {},
      async closeChat() {
        return { closed: true }
      },
      async splitBranches() {
        return { candidates: [], source: 'heuristic', contextPreview: '' }
      },
      async dispatchNodes(_treeId, nodeIds, targetBotName, referenceNodeIds, options) {
        calls.push({
          nodeIds,
          targetBotName,
          referenceNodeIds,
          followUpInstruction: options?.followUpInstruction
        })
        return {
          tree,
          results: nodeIds.map((id) => ({
            nodeId: id,
            ok: true,
            botName: targetBotName,
            chatId: '44444444-4444-4444-8444-444444444444',
            isFollowUp: true,
            dispatchCount: 2
          }))
        }
      },
      async refreshChatting() {
        return { tree, trees: state.trees, changedNodeIds: [] }
      },
      async distillConclusion() {
        return { conclusion: '', source: 'heuristic', lastSaid: '' }
      },
      async mergeToMain() {
        return { tree, botName: tree.rootBotName }
      }
    }

    const server = await startMainViewServer(backend)
    try {
      const previewRes = await fetch(`${server.baseUrl}/api/dispatch/preview`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.token}`,
          Origin: server.baseUrl
        },
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: 'n_target',
          targetBotName: '技术主管',
          mode: 'followup',
          referenceNodeIds: ['n_prev_upd'],
          followUpInstruction: '结合新压测数据核对 TTL'
        })
      })
      assert.equal(previewRes.status, 200)
      const previewJson = (await previewRes.json()) as {
        ok: boolean
        mode: string
        subject: string
        body: string
      }
      assert.equal(previewJson.mode, 'followup')
      assert.match(previewJson.subject, /^\[脉络·续派 #2\]/)
      assert.ok(previewJson.body.includes('结合新压测数据核对 TTL'))
      assert.ok(previewJson.body.includes('⚠️ 上次派发后有新对话，请重新读取最新进展'))
      assert.ok(!previewJson.body.includes('# 前情提要'))

      const dispatchRes = await fetch(`${server.baseUrl}/api/dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.token}`,
          Origin: server.baseUrl
        },
        body: JSON.stringify(req.body)
      })
      assert.equal(dispatchRes.status, 200)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].followUpInstruction, '结合新压测数据核对 TTL')
      assert.deepEqual(calls[0].referenceNodeIds, ['n_prev_upd', 'n_new_upd'])
    } finally {
      await server.close()
    }
  })
})

