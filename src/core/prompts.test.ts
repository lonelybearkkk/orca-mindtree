import { assert, describe, test } from 'orca/testing'
import { sanitizeChatHistoryMessage } from './distill.ts'
import {
  distillConclusionHeuristic,
  extractParentOptionsHeuristic,
  extractSplitCandidatesHeuristic
} from './heuristics.ts'
import {
  buildDispatchPayload,
  buildFollowUpDispatchPayload,
  buildMergeItems,
  formatMergeSummary,
  MAX_DISPATCH_LOCKED_CHARS,
  MAX_DISPATCH_LOCKED_ITEMS,
  MAX_DISPATCH_LOCKED_NODE_POINTS,
  MAX_DISPATCH_PARALLEL_SIBLINGS,
  MAX_DISPATCH_PARENT_BRIEF_CHARS,
  MAX_DISPATCH_REFERENCE_SESSIONS,
  MAX_DISPATCH_ROOT_BACKGROUND_CHARS,
  MAX_DISPATCH_ROOT_BACKGROUND_ITEMS,
  resolveDispatchReferenceNodes
} from './prompts.ts'
import { buildDemoTrees } from './sample.ts'
import { addChildNode, createTree, decideNode, resetNodeStatus } from './tree.ts'
import type { MindTree, NodeStatus } from './types.ts'

type DispatchNodeSpec = [id: string, parentId: string, status?: NodeStatus, conclusion?: string]

function dispatchTree(specs: DispatchNodeSpec[]): MindTree {
  let tree = createTree({ title: '测试主线', rootBotName: '测试 Bot', now: 1 })
  const root = tree.nodes[tree.rootId]
  tree = { ...tree, rootId: 'root', nodes: { root: { ...root, id: 'root' } } }
  for (const [id, parentId, status = 'todo', conclusion = `${id}结论`] of specs) {
    tree = addChildNode(tree, parentId, { id, title: id, role: 'decision', status, now: 1 }).tree
    tree.nodes[id].conclusion = conclusion
  }
  // Restore each spec's exact status after fixture assembly (addChildNode auto-unlocks terminal ancestors on non-terminal inserts).
  for (const [id, , status = 'todo'] of specs) {
    tree.nodes[id].status = status
  }
  return tree
}

const LOCKED_HEADING = '## 🔒 已有已锁定定论（请以此为前提，无需推翻）'

function dispatchLockedBlock(tree: MindTree, nodeId = '当前'): string {
  const body = buildDispatchPayload(tree, nodeId).body
  return body.split(`${LOCKED_HEADING}\n`)[1]?.split('\n\n## ')[0] ?? ''
}

function lockedLine(title: string, conclusion = `${title}结论`): string {
  return `- 【${title}】${conclusion}`
}

describe('血统前情提要、合回汇总与本地启发式抽取', () => {
  test('三类分叉（问明白 / 定方案 / 改功能）派发标题前缀与专属任务引导精准对应', () => {
    const [demo] = buildDemoTrees(1_798_372_800_000)

    // 1. 问明白 (explore)
    const explorePayload = buildDispatchPayload(demo, 'demo_n_reconnect', '前端助手')
    assert.match(explorePayload.subject, /^\[脉络·问明白\]/)
    assert.match(explorePayload.body, /🔍 问明白/)
    assert.match(explorePayload.body, /不动手修改业务代码/)
    assert.match(explorePayload.body, /2～3 句大白话/)
    assert.match(explorePayload.body, /跨 Bot 派发/)

    // 2. 定方案 (decision) with parallel sibling comparison context
    const decisionPayload = buildDispatchPayload(demo, 'demo_n_opt_sse', '前端助手')
    assert.match(decisionPayload.subject, /^\[脉络·定方案\]/)
    assert.match(decisionPayload.body, /⚖️ 定方案/)
    assert.match(decisionPayload.body, /不限于 2 个选项/)
    assert.match(decisionPayload.body, /拍板建议/)
    assert.match(decisionPayload.body, /新消息中心实时推送架构改造/)
    assert.match(decisionPayload.body, /已有已锁定定论/)
    assert.match(decisionPayload.body, /推送通道协议选型/)
    assert.match(decisionPayload.body, /方向 B：全双工 WebSocket 集群/)

    // 3. 改功能 (implement)
    const implPayload = buildDispatchPayload(demo, 'demo_n_gray', '架构助手')
    assert.match(implPayload.subject, /^\[脉络·改功能\]/)
    assert.match(implPayload.body, /🛠️ 改功能/)
    assert.match(implPayload.body, /已有已锁定定论/)
    assert.match(implPayload.body, /直接动手修改代码/)
    assert.match(implPayload.body, /具体改动内容、验证方式与实际效果\/落地状态/)
  })

  test('旧版 option 历史节点在派发与合回预览中平滑兼容为「定方案」，不报错不丢内容', () => {
    const [demo] = buildDemoTrees(1_798_372_800_000)
    const legacyTree: MindTree = JSON.parse(JSON.stringify(demo)) as MindTree
    ;(legacyTree.nodes['demo_n_opt_sse'] as unknown as { role: string }).role = 'option'
    ;(legacyTree.nodes['demo_n_opt_ws'] as unknown as { role: string }).role = 'option'

    const payload = buildDispatchPayload(legacyTree, 'demo_n_opt_sse')
    assert.match(payload.subject, /^\[脉络·定方案\]/)
    assert.match(payload.body, /⚖️ 定方案/)
    assert.match(payload.body, /方向 B：全双工 WebSocket 集群/)

    const items = buildMergeItems(legacyTree)
    const legacyItem = items.find((i) => i.nodeId === 'demo_n_opt_sse')
    assert.equal(legacyItem?.role, 'decision')
    assert.equal(legacyItem?.defaultChecked, true)

    const summary = formatMergeSummary(legacyTree, ['demo_n_opt_sse'])
    assert.match(summary, /## ⚖️ 已定方案/)
    assert.match(summary, /方向 A：SSE 单向流 \+ HTTP 上行/)
    assert.match(summary, /已否决「方向 B：全双工 WebSocket 集群」/)
  })

  test('合回主线默认勾选定方案与改功能，不默认勾选纯问明白叉，并按三类清晰分组输出', () => {
    let [demo] = buildDemoTrees(1_798_372_800_000)
    // Mark explore & implement nodes as decided too
    demo = decideNode(
      demo,
      'demo_n_reconnect',
      'Last-Event-ID 超过 24h 后降级走增量拉取接口。',
      1_798_372_900_000
    )
    demo = decideNode(
      demo,
      'demo_n_gray',
      '已完成 SSE 推流与尾号灰度开关，集成测试全通过。',
      1_798_372_950_000
    )

    const items = buildMergeItems(demo)
    const decisionItem = items.find((i) => i.nodeId === 'demo_n_channel')
    const parallelDecisionItem = items.find((i) => i.nodeId === 'demo_n_opt_sse')
    const implementItem = items.find((i) => i.nodeId === 'demo_n_gray')
    const exploreItem = items.find((i) => i.nodeId === 'demo_n_reconnect')

    assert.equal(decisionItem?.defaultChecked, true)
    assert.equal(parallelDecisionItem?.defaultChecked, true)
    assert.equal(implementItem?.defaultChecked, true)
    assert.equal(exploreItem?.defaultChecked, false)

    const defaultIds = items.filter((i) => i.defaultChecked).map((i) => i.nodeId)
    const summary = formatMergeSummary(demo, defaultIds)

    assert.match(summary, /第 2 次合回/)
    assert.match(summary, /## ⚖️ 已定方案/)
    assert.match(summary, /推送通道协议选型/)
    assert.match(summary, /方向 A：SSE 单向流 \+ HTTP 上行/)
    assert.match(summary, /已否决「方向 B：全双工 WebSocket 集群」/)
    assert.match(summary, /有状态网关/)
    assert.match(summary, /## 🛠️ 已落地改动/)
    assert.match(summary, /实现 SSE 推流与灰度降级开关/)
    assert.ok(!summary.includes('补充调研结论'))

    // Including explore node explicitly adds the research section
    const withExplore = formatMergeSummary(demo, [...defaultIds, 'demo_n_reconnect'])
    assert.match(withExplore, /## 🔍 补充调研结论/)
    assert.match(withExplore, /移动端弱网断线补偿机制/)
  })

  test('本地启发式拆叉可区分问明白 / 定方案 / 改功能三类，且提炼定论稳定输出结构化中文', () => {
    const rawPlan = [
      '### 1. 认证令牌方案选型',
      '- **Session vs JWT 对比**：需要权衡即时吊销能力与网关无状态性能。',
      '- **为什么现有刷新令牌会并发冲突？**：排查多标签页同时续期原理。',
      '- **修复续期锁 Bug 并补单测**：落地前端并发续期互斥锁与自动化验证。'
    ].join('\n')

    const candidates = extractSplitCandidatesHeuristic(rawPlan, '登录鉴权升级')
    assert.ok(candidates.length >= 3)
    assert.ok(candidates.some((c) => c.role === 'decision'))
    assert.ok(candidates.some((c) => c.role === 'explore'))
    assert.ok(candidates.some((c) => c.role === 'implement'))

    const reply =
      '经过压测对比，我们看了三种缓存结构。\n结论：推荐采用 Redis Stream 保存 24 小时热消息，超出后异步归档到 MySQL。\n这样既避免纯内存成本失控，又能保证高峰期写入零抖动。'
    const distilled = distillConclusionHeuristic(reply, '离线消息持久化存储')
    assert.ok(distilled.length > 10 && distilled.length <= 120)
    assert.match(distilled, /Redis Stream/)
    const distilledLines = distilled.split('\n').filter(Boolean)
    assert.equal(distilledLines.length, 1, `单节点兜底提炼必须严格为 1 条，实际：\n${distilled}`)
    assert.ok(!/^\d+[.)、．]\s*/.test(distilledLines[0]), `单节点不应带序号前缀：${distilledLines[0]}`)
    assert.ok(!/^(?:结论|定论|方案|改动点|原因|背景)[：:]/.test(distilledLines[0]), `单节点不应带标签前缀：${distilledLines[0]}`)
    assert.ok(!distilled.includes('经过压测对比'), '纯铺垫背景句应被剔除')

    // Multi-turn noisy chat fallback strips process broadcasts, worker_done, file paths, test counts, and footers
    const noisyFallback = distillConclusionHeuristic(
      '✅ **查清并根治了**：刚才不是功能没装上，而是旧大视图页签停留在老版本缓存里。\n\n### ✨ 顺手做了哪些根治\n- **升级自动刷新**：给前端资源加上版本指纹，插件更新后已打开的老页签会自动刷新到最新版。\n\n### 📍 改动落点\norca-mindtree / main 分支，未提交未推送。\n\n### 🧪 测得怎样\n39 条单测全部通过，修改了 src/server.ts。\n\n📎 需要看改动文件清单或技术细节，随时告诉我。',
      '节点支持换节点',
      [
        { role: 'assistant', text: 'NO_REPLY' },
        { role: 'assistant', text: '🚀 **已派出排查**：立刻去查你开着的大视图页面，完成后马上回来汇报。' },
        {
          role: 'user',
          text: '──── From: structworker_91b7 (worker_done) ────\nSubject: 已修复\n改了 src/server.ts，39 条单测全绿。'
        },
        { role: 'assistant', text: '原因已经查清并修完，我先核验下详细证据和插件运行状态，马上用大白话向你汇报。' },
        {
          role: 'assistant',
          text: '✅ **查清并根治了**：刚才不是功能没装上，而是旧大视图页签停留在老版本缓存里。\n\n### ✨ 顺手做了哪些根治\n- **升级自动刷新**：给前端资源加上版本指纹，插件更新后已打开的老页签会自动刷新到最新版。\n\n### 📍 改动落点\norca-mindtree / main 分支，未提交未推送。\n\n### 🧪 测得怎样\n39 条单测全部通过，修改了 src/server.ts。\n\n📎 需要看改动文件清单或技术细节，随时告诉我。'
        }
      ]
    )
    const noisyLines = noisyFallback.split('\n').filter(Boolean)
    assert.equal(noisyLines.length, 1, `多轮噪音单节点兜底必须严格为 1 条，实际：\n${noisyFallback}`)
    assert.ok(!/^\d+[.)、．]\s*/.test(noisyLines[0]), `单节点不应带序号前缀：${noisyLines[0]}`)
    assert.ok(!/^(?:结论|定论|方案|改动点|原因|背景)[：:]/.test(noisyLines[0]), `单节点不应带标签前缀：${noisyLines[0]}`)
    assert.match(noisyFallback, /老版本缓存|旧大视图页签/)
    assert.match(noisyFallback, /自动刷新/)
    assert.ok(!noisyFallback.includes('已派出'))
    assert.ok(!noisyFallback.includes('查清并根治了'))
    assert.ok(!noisyFallback.includes('src/server.ts'))
    assert.ok(!noisyFallback.includes('39 条单测'))
    assert.ok(!noisyFallback.includes('未提交'))
    assert.ok(!noisyFallback.includes('改动文件清单'))
  })

  test('支持无定论节点时兜底提示，不崩溃', () => {
    let [demo] = buildDemoTrees(1_798_372_800_000)
    const added = addChildNode(demo, demo.rootId, { role: 'explore', title: '空节点' })
    demo = added.tree
    const summary = formatMergeSummary(demo, [])
    assert.match(summary, /尚未勾选具体定论条目/)
  })

  test('节点恢复默认状态后保留定论草稿，但不再被 buildDispatchPayload / buildMergeItems / formatMergeSummary 当作已锁定共识', () => {
    let [demo] = buildDemoTrees(1_798_372_800_000)
    // demo_n_channel is decided without chatId -> resets to todo
    // demo_n_opt_sse is decided with chatId -> resets to waiting
    assert.equal(demo.nodes['demo_n_channel'].status, 'decided')
    assert.equal(demo.nodes['demo_n_opt_sse'].status, 'decided')
    const savedChannelDraft = demo.nodes['demo_n_channel'].conclusion
    const savedOptDraft = demo.nodes['demo_n_opt_sse'].conclusion
    assert.ok(savedChannelDraft.trim().length > 0)
    assert.ok(savedOptDraft.trim().length > 0)

    demo = resetNodeStatus(demo, 'demo_n_channel', 1_798_373_000_000)
    demo = resetNodeStatus(demo, 'demo_n_opt_sse', 1_798_373_100_000)
    assert.equal(demo.nodes['demo_n_channel'].status, 'todo')
    assert.equal(demo.nodes['demo_n_channel'].conclusion, savedChannelDraft)
    assert.equal(demo.nodes['demo_n_opt_sse'].status, 'waiting')
    assert.equal(demo.nodes['demo_n_opt_sse'].conclusion, savedOptDraft)

    // Dispatch payload for another node should no longer inject either reset node as locked decision
    const payload = buildDispatchPayload(demo, 'demo_n_storage')
    assert.ok(!payload.body.includes(`【${demo.nodes['demo_n_channel'].title}】`))
    assert.ok(!payload.body.includes(`【${demo.nodes['demo_n_opt_sse'].title}】`))

    // buildMergeItems and formatMergeSummary must exclude both reset nodes
    const mergeItems = buildMergeItems(demo)
    assert.equal(
      mergeItems.some((i) => i.nodeId === 'demo_n_channel' || i.nodeId === 'demo_n_opt_sse'),
      false
    )
    const summary = formatMergeSummary(demo, ['demo_n_channel', 'demo_n_opt_sse'])
    assert.ok(!summary.includes(demo.nodes['demo_n_channel'].title))
    assert.ok(!summary.includes(demo.nodes['demo_n_opt_sse'].title))
    assert.match(summary, /尚未勾选具体定论条目/)
  })

  test('extractParentOptionsHeuristic 精准提取并列方案选项、排除总结/风险/下一步，并在空或无多选项文本时绝不编造', () => {
    const replyWithOptions = [
      '### 前置背景',
      '当前主视图弹窗宽度有限，需要支持按父节点多个建议拆出子节点。',
      '',
      '### 方案 A：弹窗内双模式切换（推荐）',
      '在现有新增子分叉弹窗顶部加单/多模式切换，零打扰单建心智。',
      '- 优点：4 处入口全覆盖。',
      '',
      '### 方案 B：升级顶栏拆叉按钮',
      '保持单建极简，泛化拆第一层叉到任意节点。',
      '',
      '### 方案 C：画布直出虚线草稿组',
      '空间直觉最好但需解决服务端布局与草稿同步。',
      '',
      '### 风险提示',
      '同 Bot 并发派发可能撞车。',
      '',
      '### 下一步',
      '等你拍板后立刻开工。',
      '',
      '### 总结',
      '综合推荐方案 A。'
    ].join('\n')

    const extracted = extractParentOptionsHeuristic(replyWithOptions)
    assert.equal(extracted.length, 3)
    assert.match(extracted[0].title, /方案 A/)
    assert.match(extracted[0].summary, /单\/多模式切换/)
    assert.match(extracted[1].title, /方案 B/)
    assert.match(extracted[2].title, /方案 C/)
    assert.ok(
      extracted.every(
        (o) =>
          !o.title.includes('前置背景') &&
          !o.title.includes('风险提示') &&
          !o.title.includes('下一步') &&
          !o.title.includes('总结')
      )
    )

    // Numbered/bold list without explicit "方案" prefix also extracts cleanly while excluding non-options
    const numberedReply = [
      '这里有三个可行思路供参考：',
      '1. **Redis Stream 热缓冲**：原生支持消费者组与断线续传。',
      '2. **MySQL 归档表直写**：架构最简单，无需维护额外中间件。',
      '3. **Kafka 独立主题**：适合百万级高吞吐异步削峰。',
      '4. **风险提示**：注意评估峰值内存水位。'
    ].join('\n')
    const numbered = extractParentOptionsHeuristic(numberedReply)
    assert.equal(numbered.length, 3)
    assert.deepEqual(
      numbered.map((o) => o.title),
      ['Redis Stream 热缓冲', 'MySQL 归档表直写', 'Kafka 独立主题']
    )

    // Empty or single-fact prose -> MUST return [] (never fabricate 3 starter branches!)
    assert.deepEqual(extractParentOptionsHeuristic(''), [])
    assert.deepEqual(
      extractParentOptionsHeuristic('已经查清根因，就是前端缓存没带版本号，刷新即可解决。'),
      []
    )
  })

  test('buildDispatchPayload 为多选项子节点注入未定案父节点待定背景、同级平行选项参考与防套娃单选项指令', () => {
    let [demo] = buildDemoTrees(1_798_372_800_000)
    // demo_n_storage is an undecided non-root node (`waiting`) with lastSaid
    demo.nodes['demo_n_storage'] = {
      ...demo.nodes['demo_n_storage'],
      status: 'waiting',
      conclusion: '',
      lastSaid:
        '### 方案 A：Redis Stream\n低延迟。\n### 方案 B：MySQL 归档表\n零新组件。\n📎 需要看改动文件清单随时告诉我。'
    }

    const opt1 = addChildNode(demo, 'demo_n_storage', {
      id: 'opt_redis',
      role: 'decision',
      title: '方案 A：Redis Stream',
      prompt: '选项要点：低延迟\n追问目标：请聚焦该选项，深入分析核心优缺点',
      optionSplit: true,
      now: 1_798_374_000_000
    })
    demo = opt1.tree
    const opt2 = addChildNode(demo, 'demo_n_storage', {
      id: 'opt_mysql',
      role: 'explore',
      title: '方案 B：MySQL 归档表',
      prompt: '选项要点：零新组件\n追问目标：核实写入性能边界',
      optionSplit: true,
      now: 1_798_374_010_000
    })
    demo = opt2.tree

    const p1 = buildDispatchPayload(demo, 'opt_redis')
    assert.match(p1.body, /## 🧩 父节点待定背景（仅作参考，尚未拍板）/)
    assert.match(p1.body, /离线消息持久化存储/)
    assert.match(p1.body, /Redis Stream/)
    assert.ok(!p1.body.includes('改动文件清单'), '父节点待定背景应先清洗文末噪音')
    assert.match(p1.body, /同级平行方案参考.*方案 B：MySQL 归档表/)
    assert.match(p1.body, /不要再重新发散列出多套新方案/)
    assert.ok(!p1.body.includes('不限于 2 个选项'), '多选项单聚焦节点不得使用诱导套娃的默认引导语')

    // Explore sibling also receives undecided parent brief & sibling reference & anti-nesting guidance
    const p2 = buildDispatchPayload(demo, 'opt_mysql')
    assert.match(p2.body, /## 🧩 父节点待定背景（仅作参考，尚未拍板）/)
    assert.match(p2.body, /同级平行方案参考.*方案 A：Redis Stream/)
    assert.match(p2.body, /不要再发散重列多套新方案/)
  })

  test('在已锁定节点下新增子节点自动解锁父链后，原有定论草稿保留且不再进入主线已锁定共识注入与合回列表', () => {
    let [demo] = buildDemoTrees(1_798_372_800_000)
    assert.equal(demo.nodes['demo_n_channel'].status, 'decided')
    assert.equal(demo.nodes['demo_n_opt_sse'].status, 'decided')
    const savedChannelDraft = demo.nodes['demo_n_channel'].conclusion
    const savedSseDraft = demo.nodes['demo_n_opt_sse'].conclusion

    // Add a new child under demo_n_opt_sse -> unlocks both demo_n_opt_sse (waiting) and demo_n_channel (todo)
    const added = addChildNode(demo, 'demo_n_opt_sse', {
      role: 'explore',
      title: '核对 HTTP/2 网关超时配置',
      now: 1_798_373_500_000
    })
    demo = added.tree
    assert.deepEqual(added.unlockedAncestorIds, ['demo_n_opt_sse', 'demo_n_channel'])
    assert.equal(demo.nodes['demo_n_opt_sse'].status, 'waiting')
    assert.equal(demo.nodes['demo_n_opt_sse'].conclusion, savedSseDraft)
    assert.equal(demo.nodes['demo_n_channel'].status, 'todo')
    assert.equal(demo.nodes['demo_n_channel'].conclusion, savedChannelDraft)

    // Dispatching the newly added child must NOT inject either unlocked ancestor as a locked decision
    const childPayload = buildDispatchPayload(demo, added.node.id)
    assert.ok(!childPayload.body.includes(`【${demo.nodes['demo_n_opt_sse'].title}】`))
    assert.ok(!childPayload.body.includes(`【${demo.nodes['demo_n_channel'].title}】`))

    // Merge items and summary must exclude both automatically unlocked nodes
    const mergeItems = buildMergeItems(demo)
    assert.equal(
      mergeItems.some((i) => i.nodeId === 'demo_n_channel' || i.nodeId === 'demo_n_opt_sse'),
      false
    )
    const summary = formatMergeSummary(demo, ['demo_n_channel', 'demo_n_opt_sse'])
    assert.ok(!summary.includes(demo.nodes['demo_n_channel'].title))
    assert.ok(!summary.includes(demo.nodes['demo_n_opt_sse'].title))
  })

  test('distillConclusionHeuristic 在传入历史定论时保留旧关键结论、去重追加新要点并支持演化更新', () => {
    const prev = [
      '1. 方案：热消息存储采用 Redis Stream 保存 24 小时。',
      '2. 留意：老代理网关需要关闭响应缓冲。'
    ].join('\n')

    const merged = distillConclusionHeuristic(
      '鉴权统一采用短生命周期 JWT 搭配无感刷新令牌。',
      '实时推送架构',
      [{ role: 'assistant', text: '鉴权统一采用短生命周期 JWT 搭配无感刷新令牌。' }],
      undefined,
      prev
    )
    assert.match(merged, /Redis Stream 保存 24 小时/)
    assert.match(merged, /老代理网关需要关闭响应缓冲/)
    assert.match(merged, /短生命周期 JWT/)

    // Repeating with the same reply stays idempotent
    const repeated = distillConclusionHeuristic(
      '鉴权统一采用短生命周期 JWT 搭配无感刷新令牌。',
      '实时推送架构',
      [{ role: 'assistant', text: '鉴权统一采用短生命周期 JWT 搭配无感刷新令牌。' }],
      undefined,
      merged
    )
    assert.equal(repeated, merged)
  })
})

describe('派发已锁定定论：方案 2A 近邻血缘过滤与软预算', () => {
  test('四层深树只保留直系祖先和近邻，排除叔伯、堂兄弟及其整棵子树', () => {
    const tree = dispatchTree([
      ['祖父', 'root', 'decided'],
      ['父亲', '祖父', 'decided'],
      ['当前', '父亲'],
      ['兄弟', '父亲', 'decided'],
      ['侄子', '兄弟', 'decided'],
      ['侄孙', '侄子', 'decided'],
      ['后代', '当前', 'decided'],
      ['叔伯', '祖父', 'decided'],
      ['堂兄弟', '叔伯', 'decided'],
      ['堂侄', '堂兄弟', 'decided'],
      ['远祖分支', 'root', 'decided'],
      ['远亲', '远祖分支', 'decided']
    ])
    const expected = [
      lockedLine('祖父'),
      lockedLine('父亲'),
      lockedLine('后代'),
      lockedLine('兄弟'),
      lockedLine('兄弟 → 侄子', '侄子结论')
    ]
    assert.deepEqual(dispatchLockedBlock(tree).split('\n'), expected)
    // Visiting a remote branch would fail; filtering must not merely hide its DFS results.
    Object.defineProperty(tree.nodes['叔伯'], 'childrenOrder', {
      get() { throw new Error('禁止遍历远亲子树') }
    })
    assert.deepEqual(dispatchLockedBlock(tree).split('\n'), expected)
  })

  test('自身后代穿透未锁中间层，遇到首个已锁定结论便停止该分支', () => {
    const tree = dispatchTree([
      ['当前', 'root'],
      ['直接子', '当前', 'decided', '  直接子前提  '],
      ['直接子下层', '直接子', 'decided'],
      ['未锁中间', '当前', 'waiting'],
      ['已锁孙', '未锁中间', 'decided'],
      ['孙下层', '已锁孙', 'decided'],
      ['另一中间', '未锁中间', 'todo'],
      ['另一首锁', '另一中间', 'decided'],
      ['空定论', '当前', 'decided', '   '],
      ['空定论下首锁', '空定论', 'decided']
    ])
    assert.deepEqual(dispatchLockedBlock(tree).split('\n'), [
      lockedLine('直接子', '直接子前提'),
      lockedLine('已锁孙'),
      lockedLine('另一首锁'),
      lockedLine('空定论下首锁')
    ])
  })

  test('预算内默认带已锁与未锁兄弟的一层已锁孩子，但绝不递归侄孙', () => {
    const tree = dispatchTree([
      ['父亲', 'root'],
      ['当前', '父亲'],
      ['已锁兄弟', '父亲', 'decided'],
      ['已锁侄子', '已锁兄弟', 'decided', '  侄子前提  '],
      ['已锁侄孙', '已锁侄子', 'decided'],
      ['未锁兄弟', '父亲', 'waiting'],
      ['另一侄子', '未锁兄弟', 'decided'],
      ['未锁侄子', '未锁兄弟'],
      ['穿透禁止', '未锁侄子', 'decided']
    ])
    assert.deepEqual(dispatchLockedBlock(tree).split('\n'), [
      lockedLine('已锁兄弟'),
      lockedLine('已锁兄弟 → 已锁侄子', '侄子前提'),
      lockedLine('未锁兄弟 → 另一侄子', '另一侄子结论')
    ])
    Object.defineProperty(tree.nodes['未锁侄子'], 'childrenOrder', {
      get() { throw new Error('禁止向下递归侄孙') }
    })
    assert.match(dispatchLockedBlock(tree), /另一侄子结论/)
  })

  test('达到条数软上限仍保留已锁兄弟的孩子，超限才优先折叠它', () => {
    const specs: DispatchNodeSpec[] = [
      ['父亲', 'root', 'decided'],
      ['当前', '父亲'],
      ['兄弟', '父亲', 'decided'],
      ['侄子', '兄弟', 'decided']
    ]
    for (let i = 0; i < MAX_DISPATCH_LOCKED_ITEMS - 3; i += 1) {
      specs.push([`补充${i}`, '父亲', 'decided'])
    }
    let tree = dispatchTree(specs)
    const atLimit = dispatchLockedBlock(tree)
    assert.equal(atLimit.split('\n').length, MAX_DISPATCH_LOCKED_ITEMS)
    assert.ok(atLimit.includes(lockedLine('兄弟 → 侄子', '侄子结论')))
    tree = addChildNode(tree, '父亲', {
      id: '超额兄弟', title: '超额兄弟', role: 'decision', status: 'decided', now: 1
    }).tree
    tree.nodes['超额兄弟'].conclusion = '超额兄弟结论'
    const overLimit = dispatchLockedBlock(tree)
    assert.equal(overLimit.split('\n').length, MAX_DISPATCH_LOCKED_ITEMS)
    assert.ok(!overLimit.includes('侄子'))
    assert.ok(overLimit.includes(lockedLine('父亲')))
    assert.ok(overLimit.includes(lockedLine('兄弟')))
    assert.ok(overLimit.includes(lockedLine('超额兄弟')))
  })

  test('条数超限先折叠 4b，保留未锁兄弟的孩子 4a 和兄弟本体', () => {
    const specs: DispatchNodeSpec[] = [
      ['父亲', 'root', 'decided'],
      ['当前', '父亲'],
      ['已锁兄弟', '父亲', 'decided'],
      ['先折叠', '已锁兄弟', 'decided'],
      ['未锁兄弟', '父亲'],
      ['后折叠', '未锁兄弟', 'decided']
    ]
    for (let i = 0; i < MAX_DISPATCH_LOCKED_ITEMS - 3; i += 1) {
      specs.push([`补充${i}`, '父亲', 'decided'])
    }
    const block = dispatchLockedBlock(dispatchTree(specs))
    assert.equal(block.split('\n').length, MAX_DISPATCH_LOCKED_ITEMS)
    assert.ok(!block.includes('先折叠'))
    assert.ok(block.includes(lockedLine('未锁兄弟 → 后折叠', '后折叠结论')))
    assert.ok(block.includes(lockedLine('已锁兄弟')))
    assert.ok(block.includes(lockedLine('父亲')))
  })

  test('超过字符软上限时同样先折叠 4b，且计入标题、归属前缀和换行', () => {
    const tree = dispatchTree([
      ['父亲', 'root', 'decided'],
      ['当前', '父亲'],
      ['已锁兄弟', '父亲', 'decided'],
      ['长侄子', '已锁兄弟', 'decided', '长'.repeat(MAX_DISPATCH_LOCKED_CHARS)],
      ['未锁兄弟', '父亲'],
      ['保留侄子', '未锁兄弟', 'decided']
    ])
    const block = dispatchLockedBlock(tree)
    assert.deepEqual(block.split('\n'), [
      lockedLine('父亲'),
      lockedLine('已锁兄弟'),
      lockedLine('未锁兄弟 → 保留侄子', '保留侄子结论')
    ])
    assert.ok(block.length <= MAX_DISPATCH_LOCKED_CHARS)
  })

  test('字符预算边界含格式和换行，刚好达上限不折叠，多一字符才折叠', () => {
    const tree = dispatchTree([
      ['父亲', 'root', 'decided'],
      ['当前', '父亲'],
      ['兄弟', '父亲', 'decided'],
      ['侄子', '兄弟', 'decided', '短']
    ])
    const padding = MAX_DISPATCH_LOCKED_CHARS - dispatchLockedBlock(tree).length
    tree.nodes['侄子'].conclusion += '长'.repeat(padding)
    assert.equal(dispatchLockedBlock(tree).length, MAX_DISPATCH_LOCKED_CHARS)
    assert.ok(dispatchLockedBlock(tree).includes('兄弟 → 侄子'))
    tree.nodes['侄子'].conclusion += '长'
    assert.deepEqual(dispatchLockedBlock(tree).split('\n'), [lockedLine('父亲'), lockedLine('兄弟')])
  })

  test('仍超限时按 4b → 4a → 兄弟裁剪，兄弟保留靠前项，后代和祖先优先', () => {
    const specs: DispatchNodeSpec[] = [
      ['父亲', 'root', 'decided'],
      ['当前', '父亲'],
      ['后代', '当前', 'decided'],
      ['已锁兄弟', '父亲', 'decided'],
      ['4b侄子', '已锁兄弟', 'decided'],
      ['未锁兄弟', '父亲'],
      ['4a侄子', '未锁兄弟', 'decided']
    ]
    for (let i = 0; i < MAX_DISPATCH_LOCKED_ITEMS - 2; i += 1) {
      specs.push([`补充${i}`, '父亲', 'decided'])
    }
    assert.deepEqual(dispatchLockedBlock(dispatchTree(specs)).split('\n'), [
      lockedLine('父亲'),
      lockedLine('后代'),
      lockedLine('已锁兄弟'),
      ...Array.from({ length: MAX_DISPATCH_LOCKED_ITEMS - 3 }, (_, i) => lockedLine(`补充${i}`))
    ])
  })

  test('兄弟裁完仍超限才裁自身后代，保留靠前后代和直系祖先', () => {
    const specs: DispatchNodeSpec[] = [
      ['父亲', 'root', 'decided'],
      ['当前', '父亲'],
      ['兄弟', '父亲', 'decided']
    ]
    for (let i = 0; i < MAX_DISPATCH_LOCKED_ITEMS; i += 1) {
      specs.push([`后代${i}`, '当前', 'decided'])
    }
    assert.deepEqual(dispatchLockedBlock(dispatchTree(specs)).split('\n'), [
      lockedLine('父亲'),
      ...Array.from({ length: MAX_DISPATCH_LOCKED_ITEMS - 1 }, (_, i) => lockedLine(`后代${i}`))
    ])
  })

  test('祖先独自超字符软上限仍保底保留，不被兄弟挤掉或截断', () => {
    const longConclusion = '祖先前提'.repeat(MAX_DISPATCH_LOCKED_CHARS)
    const tree = dispatchTree([
      ['祖父', 'root', 'decided', longConclusion],
      ['父亲', '祖父', 'decided'],
      ['当前', '父亲'],
      ['后代', '当前', 'decided'],
      ['兄弟', '父亲', 'decided'],
      ['侄子', '兄弟', 'decided']
    ])
    assert.deepEqual(dispatchLockedBlock(tree).split('\n'), [
      lockedLine('祖父', longConclusion), lockedLine('父亲')
    ])
    assert.ok(dispatchLockedBlock(tree).length > MAX_DISPATCH_LOCKED_CHARS)
  })

  test('直系祖先条数独自超上限也完整保留，其他关系全部让位', () => {
    const specs: DispatchNodeSpec[] = []
    let parentId = 'root'
    for (let i = 0; i <= MAX_DISPATCH_LOCKED_ITEMS; i += 1) {
      specs.push([`祖先${i}`, parentId, 'decided'])
      parentId = `祖先${i}`
    }
    specs.push(['当前', parentId], ['兄弟', parentId, 'decided'])
    assert.deepEqual(dispatchLockedBlock(dispatchTree(specs)).split('\n'),
      Array.from({ length: MAX_DISPATCH_LOCKED_ITEMS + 1 }, (_, i) => lockedLine(`祖先${i}`)))
  })

  test('第一层派发排除根和自身，仅带本层兄弟及其一层孩子，并兼容去噪标题', () => {
    const tree = dispatchTree([
      ['当前', 'root', 'decided', '当前自身结论'],
      ['兄弟', 'root', 'decided'],
      ['侄子', '兄弟', 'decided'],
      ['侄孙', '侄子', 'decided'],
      ['已否决', 'root', 'rejected', '否决定论'],
      ['空白', 'root', 'decided', '  '],
      ['待定', 'root', 'waiting', '待定草稿']
    ])
    tree.nodes['root'].status = 'decided'
    tree.nodes['root'].conclusion = '根背景'
    const payload = buildDispatchPayload(tree, '当前')
    const block = dispatchLockedBlock(tree)
    assert.deepEqual(block.split('\n'), [
      lockedLine('兄弟'), lockedLine('兄弟 → 侄子', '侄子结论')
    ])
    assert.ok(payload.body.includes(`${LOCKED_HEADING}\n`))
    assert.ok(payload.body.includes('**主线背景**：根背景'))
    const cleaned = sanitizeChatHistoryMessage('user', payload.body, 10_000)
    assert.ok(!cleaned.includes(LOCKED_HEADING))
    assert.ok(!cleaned.includes('兄弟结论'))
    assert.ok(!cleaned.includes('侄子结论'))
    assert.ok(cleaned.includes('本次分叉任务'))
    assert.ok(cleaned.includes('**核心议题**：当前'))
    // Exercise recognition by the locked heading alone, without the dispatch preamble.
    const headingOnly = sanitizeChatHistoryMessage('user', `${LOCKED_HEADING}\n${block}\n\n## 正文\n保留正文`)
    assert.equal(headingOnly, '## 正文\n保留正文')
  })

  test('所有关系均排除 rejected、待定草稿和空白/缺失定论，无锁定项则省略区块', () => {
    const tree = dispatchTree([
      ['祖父', 'root', 'rejected'],
      ['父亲', '祖父', 'decided', ' '],
      ['当前', '父亲', 'decided'],
      ['否决子', '当前', 'rejected'],
      ['待定子', '当前', 'waiting'],
      ['空子', '当前', 'decided', ' '],
      ['否决兄弟', '父亲', 'rejected'],
      ['否决侄子', '否决兄弟', 'rejected'],
      ['待定兄弟', '父亲', 'todo'],
      ['空侄子', '待定兄弟', 'decided', ' '],
      ['缺定论兄弟', '父亲', 'decided'],
      ['缺定论子', '当前', 'decided']
    ])
    for (const id of ['缺定论兄弟', '缺定论子']) {
      delete (tree.nodes[id] as Partial<typeof tree.nodes[string]>).conclusion
    }
    assert.equal(dispatchLockedBlock(tree), '')
    assert.ok(!buildDispatchPayload(tree, '当前').body.includes(LOCKED_HEADING))
    tree.nodes['父亲'].status = 'todo'
    delete (tree.nodes['父亲'] as Partial<typeof tree.nodes[string]>).conclusion
    assert.equal(dispatchLockedBlock(tree), '', '未锁父节点缺失定论也不得导致派发崩溃')
  })

  test('缺失 childrenOrder 和断链节点容错，重复与循环引用不重复、不泄漏根或自身', () => {
    const tree = dispatchTree([
      ['父亲', 'root', 'decided'],
      ['当前', '父亲', 'decided'],
      ['中间', '当前'],
      ['后代', '中间', 'decided'],
      ['兄弟', '父亲', 'decided'],
      ['另一兄弟', '父亲', 'decided'],
      ['侄子', '兄弟', 'decided']
    ])
    tree.nodes['当前'].childrenOrder.push('当前', '父亲', 'root', '不存在', '中间')
    tree.nodes['中间'].childrenOrder.push('中间', '当前', '后代')
    tree.nodes['父亲'].childrenOrder.push('兄弟', 'root', '不存在')
    tree.nodes['兄弟'].childrenOrder.push('兄弟', '当前', '另一兄弟', '侄子')
    tree.nodes['父亲'].parentId = '当前'
    const before = JSON.stringify(tree)
    assert.deepEqual(dispatchLockedBlock(tree).split('\n'), [
      lockedLine('父亲'), lockedLine('后代'), lockedLine('兄弟'),
      lockedLine('兄弟 → 侄子', '侄子结论'), lockedLine('另一兄弟')
    ])
    assert.equal(JSON.stringify(tree), before, '拼装上下文不得修改输入树')
    delete (tree.nodes['父亲'] as Partial<typeof tree.nodes[string]>).childrenOrder
    delete (tree.nodes['当前'] as Partial<typeof tree.nodes[string]>).childrenOrder
    assert.equal(dispatchLockedBlock(tree), lockedLine('父亲'))
    tree.nodes['父亲'].parentId = '不存在'
    tree.nodes['当前'].parentId = '不存在'
    assert.equal(dispatchLockedBlock(tree), '')
  })

  test('兄弟和自身未锁节点缺失 childrenOrder 时按空列表处理', () => {
    const tree = dispatchTree([
      ['父亲', 'root'],
      ['当前', '父亲'],
      ['未锁子', '当前'],
      ['兄弟', '父亲', 'decided']
    ])
    for (const id of ['未锁子', '兄弟']) {
      delete (tree.nodes[id] as Partial<typeof tree.nodes[string]>).childrenOrder
    }
    assert.equal(dispatchLockedBlock(tree), lockedLine('兄弟'))
  })
})

describe('派发主线背景与冗余后门治理（根子树汇总拦截、手写背景硬上限与节点汇总压缩）', () => {
  function buildNumberedLedger(count: number, scopedPrefix?: string): string {
    return Array.from({ length: count }, (_, idx) => {
      const i = idx + 1
      const label = i % 3 === 1 ? '结论' : i % 3 === 2 ? '要点' : '改动点'
      const scope = scopedPrefix ? `「${scopedPrefix}${i}」` : ''
      return `${i}. ${label}：${scope}已完成历史子分支第 ${i} 项细节优化与核验。`
    }).join('\n')
  }

  function extractRootBackgroundText(body: string): string | null {
    const headerBlock = body.split('\n\n')[1] ?? ''
    const marker = '\n**主线背景**：'
    const start = headerBlock.indexOf(marker)
    if (start < 0) return null
    const rest = headerBlock.slice(start + marker.length)
    const collabIdx = rest.indexOf('\n**协作来源**：')
    return collabIdx >= 0 ? rest.slice(0, collabIdx) : rest
  }

  test('根节点有 120 条自动子树汇总结论时，新建子节点派发绝不灌入主线背景且保持近邻定论与去噪兼容', () => {
    const tree = dispatchTree([
      ['近邻兄弟', 'root', 'decided', '采用 SSE + HTTP/2 单向推流。'],
      ['远亲父', 'root', 'decided', '远亲父结论'],
      ['当前', 'root', 'todo', '']
    ])
    const ledger120 = buildNumberedLedger(120, '历史模块')
    tree.nodes['root'].conclusion = ledger120
    tree.nodes['root'].distillMeta = {
      subtreeSourceVersion: 'st1:120:6000:abcd1234',
      lastAutoText: ledger120,
      status: 'idle'
    }

    const payload = buildDispatchPayload(tree, '当前')
    assert.ok(payload.body.includes('**🎯 主线目标**：测试主线'))
    assert.equal(extractRootBackgroundText(payload.body), null, '自动子树汇总台账严禁作为主线背景灌入')
    assert.ok(!payload.body.includes('**主线背景**：'))
    assert.ok(!payload.body.includes('历史子分支第 1 项'))
    assert.ok(!payload.body.includes('历史子分支第 120 项'))
    assert.ok(payload.body.includes(`${LOCKED_HEADING}\n`))
    assert.ok(payload.body.includes(lockedLine('近邻兄弟', '采用 SSE + HTTP/2 单向推流。')))

    // Confirm distill denoising compatibility remains intact
    const cleaned = sanitizeChatHistoryMessage('user', payload.body, 10_000)
    assert.ok(!cleaned.includes(LOCKED_HEADING))
    assert.ok(!cleaned.includes('近邻兄弟'))
    assert.ok(cleaned.includes('**核心议题**：当前'))
  })

  test('老树无 distillMeta 的 100+ 编号台账、微调过一字的汇总台账以及 2~4 条子树作用域台账均被彻底拦截', () => {
    // 1. Legacy tree without distillMeta but 105 numbered points
    const legacyTree = dispatchTree([['当前', 'root']])
    legacyTree.nodes['root'].conclusion = buildNumberedLedger(105)
    assert.equal(extractRootBackgroundText(buildDispatchPayload(legacyTree, '当前').body), null)

    // 2. Auto rollup slightly tweaked by user (conclusion !== lastAutoText) still blocked (>4 numbered items)
    const tweakedTree = dispatchTree([['当前', 'root']])
    const ledger = buildNumberedLedger(100, '分支')
    tweakedTree.nodes['root'].conclusion = `${ledger.replace('第 5 项', '第 5 项(已复核)')}`
    tweakedTree.nodes['root'].distillMeta = {
      subtreeSourceVersion: 'st1:100:5000:11223344',
      lastAutoText: ledger,
      status: 'idle'
    }
    assert.equal(extractRootBackgroundText(buildDispatchPayload(tweakedTree, '当前').body), null)

    // 3. Even 3-item subtree rollup matching real child titles (`「推送协议」...`) without distillMeta is blocked
    const smallRollupTree = dispatchTree([
      ['推送协议', 'root', 'decided', '采用 SSE。'],
      ['离线存储', 'root', 'decided', '采用 Redis Stream。'],
      ['灰度开关', 'root', 'decided', '按尾号灰度。'],
      ['当前', 'root']
    ])
    smallRollupTree.nodes['root'].conclusion = [
      '1. 结论：「推送协议」采用 SSE。',
      '2. 方案：「离线存储」采用 Redis Stream。',
      '3. 改动点：「灰度开关」按尾号灰度。'
    ].join('\n')
    assert.equal(extractRootBackgroundText(buildDispatchPayload(smallRollupTree, '当前').body), null)
  })

  test('用户手写精简主线背景（单行或 <=4 条手写要点）完整保留，不误杀含业务引号的手写内容', () => {
    const tree = dispatchTree([
      ['推送协议', 'root', 'decided', '采用 SSE。'],
      ['当前', 'root']
    ])
    // Even if root previously had subtreeSourceVersion, rewriting root.conclusion with a concise custom brief works
    tree.nodes['root'].distillMeta = {
      subtreeSourceVersion: 'st1:50:2000:deadbeef',
      lastAutoText: buildNumberedLedger(50, '旧分支'),
      status: 'idle'
    }
    tree.nodes['root'].conclusion = '聚焦消息中心 v2 低延迟改造，两周内上线且不新增有状态网关。'
    assert.equal(
      extractRootBackgroundText(buildDispatchPayload(tree, '当前').body),
      '聚焦消息中心 v2 低延迟改造，两周内上线且不新增有状态网关。'
    )

    // Up to 4 manual numbered points with domain quoted terms (not matching child titles) are preserved
    const manualPoints = [
      '1. 背景：「现有轮询」在高峰期把数据库打满。',
      '2. 目标：「端到端延迟」压到 200ms 以内。',
      '3. 约束：保持旧版移动客户端兼容。'
    ].join('\n')
    tree.nodes['root'].conclusion = manualPoints
    assert.equal(extractRootBackgroundText(buildDispatchPayload(tree, '当前').body), manualPoints)
  })

  test('用户手写超长散文或超多行背景严格受字数与行数硬上限约束，空值与占位符自动省略', () => {
    const tree = dispatchTree([['当前', 'root']])

    // Empty / whitespace / placeholder -> omitted
    for (const emptyLike of ['', '   \n  ', '目前还在推进中，暂未形成明确结论。', '暂未读取到明确结论，可等对话完成后再提炼。']) {
      tree.nodes['root'].conclusion = emptyLike
      assert.equal(extractRootBackgroundText(buildDispatchPayload(tree, '当前').body), null)
    }

    // Overly long manual prose -> cleanly truncated within MAX_DISPATCH_ROOT_BACKGROUND_CHARS
    tree.nodes['root'].conclusion = Array.from(
      { length: 20 },
      (_, i) => `这是第 ${i + 1} 段关于消息中心整体架构约束与跨团队里程碑的详细背景说明。`
    ).join('')
    const clippedProse = extractRootBackgroundText(buildDispatchPayload(tree, '当前').body)
    assert.ok(clippedProse !== null && clippedProse.length > 0)
    assert.ok(
      clippedProse.length <= MAX_DISPATCH_ROOT_BACKGROUND_CHARS,
      `手写长背景不得超过 ${MAX_DISPATCH_ROOT_BACKGROUND_CHARS} 字，实际 ${clippedProse.length}`
    )
    assert.ok(clippedProse.endsWith('…'))

    // Overly many manual non-numbered lines -> capped at MAX_DISPATCH_ROOT_BACKGROUND_ITEMS lines
    tree.nodes['root'].conclusion = Array.from(
      { length: 10 },
      (_, i) => `- 背景要点 ${i + 1}：保持系统高可用与低接入成本。`
    ).join('\n')
    const clippedLines = extractRootBackgroundText(buildDispatchPayload(tree, '当前').body)
    assert.ok(clippedLines !== null)
    assert.equal(clippedLines.split('\n').length, MAX_DISPATCH_ROOT_BACKGROUND_ITEMS)
    assert.ok(clippedLines.length <= MAX_DISPATCH_ROOT_BACKGROUND_CHARS)
    assert.ok(clippedLines.endsWith('…'))
  })

  test('已锁定兄弟与祖先携带 50 条子树汇总结论时自动压缩前 4 条并注明省略，不倾泻历史明细也不饿死其他兄弟', () => {
    const rollup50 = buildNumberedLedger(50, '明细')
    const tree = dispatchTree([
      ['大模块A', 'root', 'decided', rollup50],
      ['兄弟B', 'root', 'decided', '兄弟B精简结论'],
      ['当前', 'root']
    ])

    const block = dispatchLockedBlock(tree)
    assert.ok(block.includes('【大模块A】'))
    assert.ok(block.includes('【兄弟B】兄弟B精简结论'), '大模块A 压缩后不应把兄弟B 挤出 2400 字预算')
    assert.ok(block.includes('条明细已省略）'))
    assert.ok(!block.includes('历史子分支第 50 项'))
    assert.ok(!block.includes(`历史子分支第 ${MAX_DISPATCH_LOCKED_NODE_POINTS + 1} 项`))

    // Same protection applies to a locked ancestor carrying a 60-item rollup
    const deepTree = dispatchTree([
      ['祖父模块', 'root', 'decided', buildNumberedLedger(60, '深层子项')],
      ['父节点', '祖父模块', 'waiting', ''],
      ['当前', '父节点']
    ])
    const deepBlock = dispatchLockedBlock(deepTree)
    assert.ok(deepBlock.includes('【祖父模块】'))
    assert.ok(deepBlock.includes('条明细已省略）'))
    assert.ok(!deepBlock.includes('历史子分支第 60 项'))
  })

  test('未定案父节点待定背景遇到 50 条历史汇总时压平单行、注明省略且严格 <= 320 字，占位符自动回退 lastSaid', () => {
    const tree = dispatchTree([
      ['父模块', 'root', 'waiting', buildNumberedLedger(50, '旧叶子')],
      ['当前', '父模块']
    ])
    const payload = buildDispatchPayload(tree, '当前')
    const briefMatch = payload.body.match(/- \*\*背景摘要\*\*：([^\n]+)/)
    assert.ok(briefMatch, '应包含单行背景摘要')
    assert.ok(briefMatch[1].length <= MAX_DISPATCH_PARENT_BRIEF_CHARS)
    assert.ok(briefMatch[1].includes('已省略'))
    assert.ok(!payload.body.includes('历史子分支第 50 项'))

    // Placeholder conclusion falls back cleanly to cleaned lastSaid
    tree.nodes['父模块'].conclusion = '目前还在推进中，暂未形成明确结论。'
    tree.nodes['父模块'].lastSaid = '当前倾向于用轻量队列解耦重试。\n📎 需要看改动文件清单随时告诉我。'
    const fallbackPayload = buildDispatchPayload(tree, '当前')
    assert.ok(fallbackPayload.body.includes('轻量队列解耦重试'))
    assert.ok(!fallbackPayload.body.includes('暂未形成明确结论'))
    assert.ok(!fallbackPayload.body.includes('改动文件清单'))
  })

  test('同级平行方案参考超量时限流至前 8 个并标注总数，防止大父节点下兄弟列表无限膨胀', () => {
    const specs: DispatchNodeSpec[] = [
      ['父节点', 'root', 'waiting', ''],
      ['当前', '父节点']
    ]
    for (let i = 1; i <= 15; i += 1) {
      specs.push([`候选${i}`, '父节点', 'todo', ''])
    }
    const tree = dispatchTree(specs)
    const body = buildDispatchPayload(tree, '当前').body
    assert.ok(body.includes(`「候选${MAX_DISPATCH_PARALLEL_SIBLINGS}」`))
    assert.ok(!body.includes(`「候选${MAX_DISPATCH_PARALLEL_SIBLINGS + 1}」`))
    assert.ok(body.includes('等共 15 个'))
  })
})

describe('方案 T1 附带参考会话（标准 orca_session_id + 按需读取指引，零速览正文）', () => {
  test('在「本次分叉任务」后与「期望回复方式」前插入纯 T1 区块，包含标题/路径/Bot/状态/标准 ID 与读取命令，严禁塞入定论或最新回复速览', () => {
    let tree = createTree({
      title: '支付链路重构主线',
      rootBotName: '架构助手',
      rootChatId: '00000000-0000-4000-8000-000000000000',
      now: 100
    })
    const parent = addChildNode(tree, tree.rootId, {
      id: 'n_parent',
      role: 'decision',
      title: '结算网关',
      now: 110
    })
    tree = parent.tree
    tree.nodes['n_parent'].chatId = 'chat:11111111-1111-4111-8111-111111111111'
    tree.nodes['n_parent'].botName = '架构助手'
    tree.nodes['n_parent'].chatClosed = true
    tree.nodes['n_parent'].conclusion = 'SECRET_CONCLUSION_NEVER_INLINE_IN_T1'
    tree.nodes['n_parent'].lastSaid = 'SECRET_LAST_SAID_NEVER_INLINE_IN_T1'

    const crossBot = addChildNode(tree, 'n_parent', {
      id: 'n_cross',
      role: 'explore',
      title: '风控超时摸底',
      now: 120
    })
    tree = crossBot.tree
    tree.nodes['n_cross'].chatId = 'orca_session_id:22222222-2222-4222-8222-222222222222'
    tree.nodes['n_cross'].botName = '风控专家Bot'
    tree.nodes['n_cross'].chatClosed = false
    tree.nodes['n_cross'].conclusion = 'CROSS_BOT_SECRET_SUMMARY_123'
    tree.nodes['n_cross'].lastSaid = 'CROSS_BOT_LAST_SAID_456'

    const lockedSib = addChildNode(tree, 'n_parent', {
      id: 'n_locked',
      role: 'decision',
      title: '幂等键规范',
      now: 125
    })
    tree = decideNode(lockedSib.tree, 'n_locked', '统一使用业务订单号加版本号作为幂等键。', 126)

    const target = addChildNode(tree, 'n_parent', {
      id: 'n_target',
      role: 'implement',
      title: '实现回调补偿任务',
      prompt: '补齐异步回调重试与对账脚本',
      now: 130
    })
    tree = target.tree

    const payload = buildDispatchPayload(tree, 'n_target', '后端助手', [
      tree.rootId,
      'n_parent',
      'n_cross'
    ])

    const taskIdx = payload.body.indexOf('## 📌 本次分叉任务')
    const refIdx = payload.body.indexOf('## 📎 附带参考会话（按需读取）')
    const replyIdx = payload.body.indexOf('## ✅ 期望回复方式')
    assert.ok(taskIdx > 0, '应包含本次分叉任务区块')
    assert.ok(refIdx > taskIdx, '附带参考会话区块必须位于「本次分叉任务」之后')
    assert.ok(replyIdx > refIdx, '附带参考会话区块必须位于「期望回复方式」之前')

    // 原有「已有已锁定定论」标题与内容保持原样
    assert.ok(payload.body.includes(LOCKED_HEADING))

    const refBlock = payload.body.slice(refIdx, replyIdx)
    // 包含 3 个附带参考会话：根节点、已关闭父节点、跨 Bot 打开中节点
    assert.ok(refBlock.includes('**支付链路重构主线**'))
    assert.ok(refBlock.includes('`orca_session_id:00000000-0000-4000-8000-000000000000`'))
    assert.ok(
      refBlock.includes(
        '`orca agent read orca_session_id:00000000-0000-4000-8000-000000000000 --limit 60 --json`'
      )
    )

    assert.ok(refBlock.includes('**结算网关**'))
    assert.ok(refBlock.includes('路径：支付链路重构主线 → 结算网关'))
    assert.ok(refBlock.includes('Bot：架构助手'))
    assert.ok(refBlock.includes('会话状态：已关闭'))
    assert.ok(refBlock.includes('`orca_session_id:11111111-1111-4111-8111-111111111111`'))
    assert.ok(
      refBlock.includes(
        '`orca agent read orca_session_id:11111111-1111-4111-8111-111111111111 --limit 60 --json`'
      )
    )

    assert.ok(refBlock.includes('**风控超时摸底**'))
    assert.ok(refBlock.includes('路径：支付链路重构主线 → 结算网关 → 风控超时摸底'))
    assert.ok(refBlock.includes('Bot：风控专家Bot'))
    assert.ok(refBlock.includes('会话状态：打开中'))
    assert.ok(refBlock.includes('`orca_session_id:22222222-2222-4222-8222-222222222222`'))
    assert.ok(
      refBlock.includes(
        '`orca agent read orca_session_id:22222222-2222-4222-8222-222222222222 --limit 60 --json`'
      )
    )
    assert.match(refBlock, /按需.*勿.*照抄历史过程/)

    // 严禁在 T1 区块中出现任何速览正文（conclusion / lastSaid）
    assert.ok(!refBlock.includes('SECRET_CONCLUSION_NEVER_INLINE_IN_T1'))
    assert.ok(!refBlock.includes('SECRET_LAST_SAID_NEVER_INLINE_IN_T1'))
    assert.ok(!refBlock.includes('CROSS_BOT_SECRET_SUMMARY_123'))
    assert.ok(!refBlock.includes('CROSS_BOT_LAST_SAID_456'))
  })

  test('过滤无效节点/自身/非法 chatId，按 normalizeChatId 去重，严守上限 8 个，且有效数为 0 时完全省略该区块', () => {
    let tree = createTree({
      title: '测试过滤与去重',
      rootBotName: '主线Bot',
      now: 100
    })
    const target = addChildNode(tree, tree.rootId, { id: 'self', role: 'decision', title: '自身节点', now: 101 })
    tree = target.tree
    tree.nodes['self'].chatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

    const dirty = addChildNode(tree, tree.rootId, { id: 'dirty', role: 'explore', title: '脏ID节点', now: 102 })
    tree = dirty.tree
    tree.nodes['dirty'].chatId = 'msg_1234567890'

    const emptyChat = addChildNode(tree, tree.rootId, { id: 'empty', role: 'explore', title: '无会话节点', now: 103 })
    tree = emptyChat.tree

    const dupA = addChildNode(tree, tree.rootId, { id: 'dupA', role: 'explore', title: '重复会话A', now: 104 })
    tree = dupA.tree
    tree.nodes['dupA'].chatId = 'chat:11111111-1111-4111-8111-111111111111'

    const dupB = addChildNode(tree, tree.rootId, { id: 'dupB', role: 'explore', title: '重复会话B', now: 105 })
    tree = dupB.tree
    tree.nodes['dupB'].chatId = 'orca_session_id:11111111-1111-4111-8111-111111111111'

    const extraIds: string[] = []
    for (let i = 2; i <= 11; i += 1) {
      const id = `ref_${i}`
      tree = addChildNode(tree, tree.rootId, { id, role: 'explore', title: `参考节点${i}`, now: 110 + i }).tree
      tree.nodes[id].chatId = `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`
      extraIds.push(id)
    }

    // 有效数为 0（全为自身/不存在/非法/无会话）时不输出区块
    const emptyPayload = buildDispatchPayload(tree, 'self', '主线Bot', ['self', 'missing', 'dirty', 'empty'])
    assert.ok(!emptyPayload.body.includes('## 📎 附带参考会话'))
    assert.equal(resolveDispatchReferenceNodes(tree, 'self', []).length, 0)

    // 混合去重 + 上限 8 个
    const resolved = resolveDispatchReferenceNodes(tree, 'self', [
      'self',
      'missing',
      'dirty',
      'empty',
      'dupA',
      'dupB',
      ...extraIds
    ])
    assert.equal(resolved.length, MAX_DISPATCH_REFERENCE_SESSIONS)
    assert.equal(resolved[0].node.id, 'dupA')
    assert.ok(!resolved.some((r) => r.node.id === 'dupB'), '相同 normalizeChatId 必须去重')
    assert.ok(!resolved.some((r) => r.node.id === 'self'), '必须排除自身节点')
    assert.equal(resolved[7].node.id, 'ref_8')
    assert.ok(!resolved.some((r) => r.node.id === 'ref_9'), '超过 8 个必须截断')
  })

  test('buildFollowUpDispatchPayload 生成轻量追加派发包并标注有更新参考会话，且提炼清洗保留本轮追加正文', () => {
    let tree = createTree({
      title: '缓存架构升级',
      rootBotName: '技术主管',
      rootChatId: '00000000-0000-4000-8000-000000000000',
      now: 1_000
    })

    const lockedSib = addChildNode(tree, tree.rootId, {
      id: 'n_locked',
      role: 'decision',
      title: '淘汰策略选型',
      now: 1_100
    })
    tree = decideNode(lockedSib.tree, 'n_locked', '统一采用 LRU + 主动过期。', 1_200)
    tree.nodes['n_locked'].chatId = '11111111-1111-4111-8111-111111111111'
    tree.nodes['n_locked'].botName = '架构师Bot'
    tree.nodes['n_locked'].lastActivityAt = 5_000

    const staleRef = addChildNode(tree, tree.rootId, {
      id: 'n_old_ref',
      role: 'explore',
      title: '旧压测数据',
      now: 1_150
    })
    tree = staleRef.tree
    tree.nodes['n_old_ref'].chatId = '22222222-2222-4222-8222-222222222222'
    tree.nodes['n_old_ref'].botName = '技术主管'
    tree.nodes['n_old_ref'].lastActivityAt = 2_000

    const target = addChildNode(tree, tree.rootId, {
      id: 'n_target',
      role: 'implement',
      title: '改造缓存写入链路',
      prompt: '原始任务说明',
      now: 1_300
    })
    tree = target.tree
    tree.nodes['n_target'].chatId = '33333333-3333-4333-8333-333333333333'
    tree.nodes['n_target'].botName = '技术主管'
    tree.nodes['n_target'].dispatchedAt = 3_000
    tree.nodes['n_target'].dispatchCount = 2

    const followUp = buildFollowUpDispatchPayload(tree, 'n_target', {
      targetBotName: '技术主管',
      referenceNodeIds: ['n_locked', 'n_old_ref', 'n_target'],
      followUpInstruction: '结合淘汰策略最新讨论，补充热点 key 击穿保护。'
    })

    assert.equal(followUp.subject, '[脉络·续派 #3] 改造缓存写入链路')
    assert.ok(!followUp.body.includes('# 前情提要'), '续派轻量包不得重灌完整前情提要')
    assert.ok(followUp.body.includes('# 🔁 脉络追加派发（第 3 轮 · 继续原会话）'))
    assert.ok(followUp.body.includes('## 📝 本轮追加要求'))
    assert.ok(followUp.body.includes('结合淘汰策略最新讨论，补充热点 key 击穿保护。'))
    assert.ok(followUp.body.includes('## 📎 附带参考会话（按需读取）'))
    assert.ok(followUp.body.includes('⚠️ 上次派发后有新对话，请重新读取最新进展'))
    assert.ok(followUp.body.includes('orca_session_id:11111111-1111-4111-8111-111111111111'))
    assert.ok(!followUp.body.includes('orca_session_id:33333333-3333-4333-8333-333333333333'), '必须排除当前节点自身')
    assert.ok(followUp.body.includes('## 🔒 已有已锁定定论'))
    assert.ok(followUp.body.includes('统一采用 LRU + 主动过期'))

    // Verify distill sanitization strips template shells / refs / locked decisions while keeping user instruction
    const transported = `──── From: PLUGIN:MINDTREE (handoff) ────\nSubject: ${followUp.subject}\n\n${followUp.body}`
    const cleaned = sanitizeChatHistoryMessage('user', transported)
    assert.ok(cleaned.includes('结合淘汰策略最新讨论，补充热点 key 击穿保护。'))
    assert.ok(!cleaned.includes('脉络追加派发'))
    assert.ok(!cleaned.includes('附带参考会话'))
    assert.ok(!cleaned.includes('orca agent read'))
    assert.ok(!cleaned.includes('已有已锁定定论'))
    assert.ok(!cleaned.includes('期望回复方式'))
  })
})

