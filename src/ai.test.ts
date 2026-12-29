import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  buildDistillPrompt,
  buildExtractParentOptionsPrompt,
  createAiAssist,
  extractErrorDiagnosticText,
  isAuthFailureDiagnostic,
  normalizeDistilledBullets,
  normalizeDistilledConclusion,
  resetAiBackendRuntimeCache,
  resolveAiBackendCommand,
  runSilentLocalAi,
  selectBackendCandidateOrder,
  spawnCliOnce
} from './ai.ts'
import {
  buildDistillLineageContext,
  formatParentContextForPrompt,
  formatSubtreeContextForPrompt,
  isIncompleteDistillFragment,
  isSupersededHistoricalEntry,
  MAX_PARENT_BREADCRUMB_CHARS,
  MAX_PARENT_CONTEXT_PROMPT_CHARS,
  MAX_PARENT_SUMMARY_CHARS,
  mergeDistilledConclusions
} from './core/distill.ts'
import { distillConclusionHeuristic } from './core/heuristics.ts'
import { addChildNode, createTree, decideNode, rejectNode, updateNode } from './core/tree.ts'
import { normalizeAiAssistBackend, type ConcreteAiAssistBackend } from './core/types.ts'

const LABELED_LINE_RE = /^(\d+)\. ([\u4e00-\u9fff]{2,4})：(.+)$/

function assertStandardLabeledFormat(
  text: string,
  options?: { minLines?: number; maxLines?: number }
): string[] {
  const lines = text.split('\n').filter(Boolean)
  const minLines = options?.minLines ?? 1
  const maxLines = options?.maxLines ?? Number.POSITIVE_INFINITY
  assert.ok(
    lines.length >= minLines && lines.length <= maxLines,
    `期望 ${minLines}～${Number.isFinite(maxLines) ? maxLines : '∞'} 条，实际 ${lines.length} 条：\n${text}`
  )
  lines.forEach((line, idx) => {
    const match = line.match(LABELED_LINE_RE)
    assert.ok(match, `必须严格符合「序号. 2~4字中文标签：正文」格式，实际：${line}`)
    assert.equal(Number(match[1]), idx + 1, `序号必须从 1 连续递增：${line}`)
    const label = match[2]
    const body = match[3]
    assert.ok(!/^\d+[.)、]/.test(body), `严禁出现双重序号：${line}`)
    assert.ok(!body.startsWith(`${label}：`) && !body.startsWith(`${label}:`), `严禁出现双重标签：${line}`)
    assert.ok(!/^(?:结论|定论|核心结论|方案|改动|改动点|原因|建议|留意|注意|下一步|背景)[：:]/.test(body), `严禁堆叠冗余分类标签：${line}`)
    assert.ok(!line.includes('**'), `不应残留 Markdown 加粗：${line}`)
    assert.ok(!line.includes('【'), `不应残留方括号标签：${line}`)
  })
  return lines
}

function assertSingleNodePlainLine(text: string, maxChars = 132): string {
  const lines = text.split('\n').filter(Boolean)
  assert.equal(lines.length, 1, `单节点必须严格只输出 1 条单行结论，实际 ${lines.length} 条：\n${text}`)
  const line = lines[0].trim()
  assert.ok(line.length >= 6, `单节点结论不应为空或过短：${line}`)
  assert.ok(line.length <= maxChars, `单节点结论应极简克制（<= ${maxChars} 字），实际 ${line.length} 字：${line}`)
  assert.ok(!/^\d+[.)、．]\s*/.test(line), `单节点结论不应带数字序号前缀：${line}`)
  assert.ok(
    !/^(?:结论|定论|核心结论|方案|拍板方案|改动|改动点|原因|根因|建议|留意|注意|下一步|背景|现状|进展|取舍)[：:]/.test(
      line
    ),
    `单节点结论不应带「结论：」等分类标签前缀：${line}`
  )
  assert.ok(!/^[-*•·]\s+/.test(line), `单节点结论不应带项目符号：${line}`)
  assert.ok(!line.includes('**'), `不应残留 Markdown 加粗：${line}`)
  assert.ok(!line.includes('###'), `不应残留 Markdown 标题：${line}`)
  assert.ok(!line.includes('---'), `不应残留 Markdown 分隔线：${line}`)
  assert.ok(!isIncompleteDistillFragment(line), `严禁出现截断残句或无谓语半句：${line}`)
  return line
}

describe('后台静默 AI 全量多轮提炼与滚动前情锚点', () => {
  test('buildDistillPrompt 清洗过程噪音与内部回执：空节点走首版单条极简提炼，有历史定论时自动进入单节点严格 1 条增量合并并支持滚动前情锚点', () => {
    // 1. Fresh single node (no previousConclusion) strictly enforces 1 ultra-concise plain-language line
    const freshPrompt = buildDistillPrompt({
      nodeTitle: '自动沉淀核心记录',
      lastSaid: '推荐采用 1A 方案，分叉每轮聊完都在后台静默提炼。',
      messages: [
        { role: 'user', text: '帮我评估一下自动提炼的触发时机。' },
        { role: 'assistant', text: '推荐采用 1A 方案，分叉每轮聊完都在后台静默提炼。' }
      ]
    })
    assert.match(freshPrompt, /严格只输出 1 条单行极简大白话/)
    assert.match(freshPrompt, /不要加「1\.」「2\.」编号/)
    assert.ok(!freshPrompt.includes('增量合并模式'))
    assert.ok(!freshPrompt.includes('增量合并与追加模式'))

    // 2. Node with previousConclusion + limited=true enters single-node incremental merge mode AND keeps rolling anchor
    const prompt = buildDistillPrompt({
      nodeTitle: '自动沉淀核心记录',
      nodePrompt: '讨论何时触发、全量重炼与手改冲突保护',
      lastSaid: '✅ **改好了**：最新一轮确认采用 1A 方案。\n\n📎 需要看改动文件清单或技术细节，随时告诉我。',
      messages: [
        { role: 'user', text: '帮我评估一下自动提炼的触发时机。' },
        { role: 'assistant', text: '🚀 **已派出**：去摸清核心记录框怎么运作，完成后马上回来汇报。' },
        {
          role: 'user',
          text: '──── From: structworker_5535 (worker_done) ────\nSubject: 侦察完成\n### Layer 1 · 摘要\n改了 src/ai.ts\n### Layer 2 · 证据\n48 条单测通过，main 分支未提交'
        },
        { role: 'assistant', text: '建议在 chatting 翻 waiting 或版本指纹变化时触发。' },
        { role: 'user', text: '如果我手改过文本框怎么办？' },
        { role: 'assistant', text: '走方案 1：暂存新版到提示条，由你决定覆盖采用或忽略。' }
      ],
      limited: true,
      previousConclusion: '- 早期已确定沿用单文本框方案 A。\n- 后台静默只读不唤醒原 Bot。'
    })

    assert.match(prompt, /增量合并模式 · 单节点严格 1 条极简收口/)
    assert.match(prompt, /滚动前情锚点/)
    assert.match(prompt, /自动沉淀核心记录/)
    assert.match(prompt, /上一版核心记录/)
    assert.match(prompt, /早期已确定沿用单文本框/)
    assert.ok(!prompt.includes('单文本框方案 A'), '上一版核心记录中的空洞局部代号应被清洗')
    assert.match(prompt, /严格只输出 1 条单行极简大白话/)
    assert.match(prompt, /严禁直接丢弃仍成立的历史核心/)
    assert.match(prompt, /严禁出现任何过程流水账、拍板代号与交付热更套话/)
    assert.ok(!prompt.includes('已派出：去摸清'), '纯派发过程消息必须在进 Prompt 前就被过滤')
    assert.ok(!prompt.includes('structworker_5535'), '内部 worker_done 回执绝不能混进 Prompt')
    assert.ok(!prompt.includes('48 条单测通过'), '内部技术验证日志绝不能混进 Prompt')
    assert.match(prompt, /\[1\] 用户：帮我评估一下自动提炼的触发时机/)
    assert.match(prompt, /走方案 1/)
    assert.ok(prompt.indexOf('上一版核心记录') < prompt.indexOf('分叉完整对话记录'))

    // 3. Even when limited=false, existing previousConclusion MUST still be injected for incremental merge
    const nonLimitedMergePrompt = buildDistillPrompt({
      nodeTitle: '推送架构演进',
      lastSaid: '新增限流策略：单用户最多 5 条并发连接。',
      messages: [{ role: 'assistant', text: '新增限流策略：单用户最多 5 条并发连接。' }],
      limited: false,
      previousConclusion: '1. 方案：推送通道采用 SSE 单向流。'
    })
    assert.match(nonLimitedMergePrompt, /增量合并模式/)
    assert.match(nonLimitedMergePrompt, /推送通道采用 SSE 单向流/)
    assert.ok(
      nonLimitedMergePrompt.indexOf('推送通道采用 SSE 单向流') <
        nonLimitedMergePrompt.indexOf('单用户最多 5 条并发连接')
    )
  })

  test('normalizeDistilledConclusion 稳定规整标准输出与杂乱混合前缀，严防双重序号与双重标签并彻底剔除过程与技术噪音', () => {
    // 1. 标准模型输出保持原汁原味
    const standardInput = [
      '1. 结论：选中外框已改成亮紫色，不再和「聊着呢」撞色。',
      '2. 改动点：保留了原有状态色提示，并新增节点聚焦时的最小可读缩放下限。',
      '3. 留意：已经打开着的大视图需要手动刷新一下页签。'
    ].join('\n')
    assert.equal(normalizeDistilledConclusion(standardInput), standardInput)

    // 2. 杂乱 Markdown / 混合前缀 / 双重序号 / 双重标签 / 颠倒格式 / 局部代号 / 过程与技术元信息
    const messy = [
      '```markdown',
      '以下是本次讨论的核心记录：',
      '1. 1. 🚀 已派出任务去改造提炼逻辑，完成后回来汇报。',
      '2、**拍板方案**：方案：采用 1A 方案，分叉每轮聊完都在后台自动重炼核心结论。',
      '• 【手改保护】如果亲手改过内容，不会被直接覆盖，会弹提示让你选采用或忽略。',
      '* 1. 留意：留意：已经打开着的大视图需要手动刷新一下页签。',
      '4) 已完成任务，修改了 src/ai.ts 并通过 48 条单测，main 分支暂未提交推送。',
      '保护：5. 锁定定案或否决后的节点会自动冻结，不再反复改写。',
      '6) 改动点：第 5 条有效结论默认不再被 4 条上限截断，完整保留。',
      '📎 需要看改动文件清单或技术细节，随时告诉我。',
      '```'
    ].join('\n')

    const clean = normalizeDistilledConclusion(messy)
    assert.equal(normalizeDistilledBullets(messy), clean)
    const lines = assertStandardLabeledFormat(clean)
    assert.equal(lines.length, 5)
    assert.match(lines[0], /^1\. 拍板方案：分叉每轮聊完都在后台自动重炼核心结论。$/)
    assert.match(lines[1], /^2\. 手改保护：如果亲手改过内容/)
    assert.match(lines[2], /^3\. 留意：已经打开着的大视图需要手动刷新一下页签。$/)
    assert.match(lines[3], /^4\. 保护：锁定定案或否决后的节点会自动冻结/)
    assert.match(lines[4], /^5\. 改动点：第 5 条有效结论默认不再被 4 条上限截断，完整保留。$/)

    // Explicit maxSentences option is still honored when caller requests a hard cap
    const cappedClean = normalizeDistilledConclusion(messy, { maxSentences: 4 })
    assert.equal(cappedClean.split('\n').filter(Boolean).length, 4)

    assert.ok(!clean.includes('1A 方案'), '空洞局部代号 1A 方案应被剥离，保留实质内容')
    assert.ok(!clean.includes('以下是'))
    assert.ok(!clean.includes('```'))
    assert.ok(!clean.includes('已派出'))
    assert.ok(!clean.includes('已完成任务'))
    assert.ok(!clean.includes('src/ai.ts'))
    assert.ok(!clean.includes('48 条单测'))
    assert.ok(!clean.includes('未提交'))
    assert.ok(!clean.includes('改动文件清单'))

    // 3. 模型漏写标签、或写出双重序号/双重标签/模板壳子/热更套话时，自动补齐贴切 2~4 字短标签并剥离交付套话；显式短标签（如 定论/结论/背景）原样保留
    const edgeCases = [
      '1. 1. 结论：结论：✅ 改好了：选中外框已改成亮紫色，不再和「聊着呢」撞色。',
      '**2. 改动点：** 改动：保留了原有状态色提示，本机插件已原地更新。',
      '- 已经打开着的大视图需要手动刷新一下页签。'
    ].join('\n')
    const normalizedEdge = normalizeDistilledConclusion(edgeCases)
    const edgeLines = assertStandardLabeledFormat(normalizedEdge)
    assert.deepEqual(edgeLines, [
      '1. 结论：选中外框已改成亮紫色，不再和「聊着呢」撞色。',
      '2. 改动点：保留了原有状态色提示。',
      '3. 留意：已经打开着的大视图需要手动刷新一下页签。'
    ])

    const explicitSecondConclusion = normalizeDistilledConclusion(
      ['1. 背景：先对比了三种缓存结构。', '2. 定论：推荐采用 Redis Stream 保存 24 小时热消息。'].join('\n')
    )
    assert.deepEqual(assertStandardLabeledFormat(explicitSecondConclusion), [
      '1. 背景：先对比了三种缓存结构。',
      '2. 定论：推荐采用 Redis Stream 保存 24 小时热消息。'
    ])
  })

  test('distillConclusion 在 allowHeuristicFallback=false 且 AI 失败时严禁冲坏旧内容；单节点兜底路径与纯过程播报均严格输出 1 条极简大白话', async () => {
    let capturedTimeout = 0
    let callCount = 0
    const aiFail = createAiAssist({
      distillTimeoutMs: 25_000,
      invokeModel: async (_prompt, timeoutMs) => {
        callCount += 1
        capturedTimeout = timeoutMs
        return null
      }
    })

    const guarded = await aiFail.distillConclusion({
      nodeTitle: '核心记录',
      lastSaid: '这是新回复内容，但 AI 超时不可用。',
      messages: [{ role: 'assistant', text: '这是新回复内容，但 AI 超时不可用。' }],
      enableAi: true,
      allowHeuristicFallback: false
    })
    assert.equal(capturedTimeout, 25_000)
    assert.equal(guarded.conclusion, '')
    assert.equal(guarded.aiFailed, true)

    // Empty conclusion allows heuristic fallback to generate clean labeled lines
    const fallback = await aiFail.distillConclusion({
      nodeTitle: '核心记录',
      lastSaid:
        '✅ **改好了**：推荐采用 1A 方案，分叉每轮聊完自动重炼。手改冲突时给出覆盖与忽略按钮，并原地热更新了本机插件。\n\n📎 需要看改动文件清单或技术细节，随时告诉我。',
      messages: [
        { role: 'assistant', text: '🚀 **已派出**：去处理自动提炼需求，完成后回来汇报。' },
        {
          role: 'assistant',
          text: '✅ **改好了**：推荐采用 1A 方案，分叉每轮聊完自动重炼。手改冲突时给出覆盖与忽略按钮，并原地热更新了本机插件。\n\n### 📍 改动落点\n`orca-mindtree` / `main` 分支未提交。\n\n### 🧪 测得怎样\n48 条单测全部通过。\n\n📎 需要看改动文件清单或技术细节，随时告诉我。'
        }
      ],
      enableAi: true,
      allowHeuristicFallback: true
    })
    assert.equal(fallback.source, 'heuristic')
    assertSingleNodePlainLine(fallback.conclusion, 100)
    assert.match(fallback.conclusion, /分叉每轮聊完自动重炼/)
    assert.match(fallback.conclusion, /手改冲突时给出覆盖与忽略按钮/)
    assert.ok(!fallback.conclusion.includes('1A 方案'), '本地兜底同样应剥离空洞局部代号 1A 方案')
    assert.ok(!fallback.conclusion.includes('原地热更新'), '本地兜底应剥离本机插件热更新套话')
    assert.ok(!fallback.conclusion.includes('已派出'))
    assert.ok(!fallback.conclusion.includes('改好了'))
    assert.ok(!fallback.conclusion.includes('48 条单测'))
    assert.ok(!fallback.conclusion.includes('main 分支'))
    assert.ok(!fallback.conclusion.includes('改动文件清单'))

    // Pure process-noise-only chat does NOT invoke AI and never echoes "已派出"
    const beforePureNoiseCalls = callCount
    const noiseOnly = await aiFail.distillConclusion({
      nodeTitle: '正在推进的分叉',
      lastSaid: '🚀 **已派出**：去处理提炼逻辑改造，完成后回来汇报。',
      messages: [
        { role: 'user', text: '帮我改一下提炼逻辑' },
        { role: 'assistant', text: '正在启动干活助手，确认派发成功后马上同步你。' },
        { role: 'assistant', text: '🚀 **已派出**：去处理提炼逻辑改造，完成后回来汇报。' }
      ],
      enableAi: true,
      allowHeuristicFallback: true
    })
    assert.equal(callCount, beforePureNoiseCalls, '仅有过程播报时不应浪费 AI 推理调用')
    assertSingleNodePlainLine(noiseOnly.conclusion, 100)
    assert.ok(!noiseOnly.conclusion.includes('已派出'))
    assert.ok(!noiseOnly.conclusion.includes('干活助手'))
    assert.match(noiseOnly.conclusion, /推进中|暂未形成明确结论/)
  })

  test('splitFirstLevel 支持解析新三类角色（explore/decision/implement）并将旧 option 规范化为 decision', async () => {
    const ai = createAiAssist({
      invokeModel: async () =>
        JSON.stringify([
          { title: '查清长连接断线原因', role: 'explore', prompt: '确认网关超时阈值' },
          { title: '推送协议选型', role: 'decision', prompt: '对比 SSE 与 WebSocket' },
          { title: '落地心跳保活改造', role: 'implement', prompt: '改代码并补单测' },
          { title: '兼容旧备选角色', role: 'option', prompt: '旧枚举值应映射为定方案' }
        ])
    })

    const res = await ai.splitFirstLevel({
      rootTitle: '实时推送升级',
      sourceText: '这是一段长度足够触发 AI 拆解的主线架构方案正文内容。',
      enableAi: true
    })
    assert.equal(res.source, 'ai')
    assert.deepEqual(
      res.candidates.map((c) => c.role),
      ['explore', 'decision', 'implement', 'decision']
    )
  })

  test('2B + 3A 统一上下游快照：父节点只读约束、严格过滤草稿、递归透传与中间层已定案自动折叠', () => {
    let tree = createTree({
      title: '打造下一代高并发实时消息与推送平台总架构规划（含跨机房多活与全链路可观测）',
      rootBotName: '架构助手',
      now: 1000
    })

    // L1: 未定案纯目录中间层（todo）-> 应透传其下所有 2B 孙节点与曾孙节点
    const dirNode = addChildNode(tree, tree.rootId, {
      id: 'n_dir',
      role: 'decision',
      title: '核心传输与存储架构',
      now: 1100
    })
    tree = dirNode.tree

    // L2 under dirNode:
    // - n_dec_mid: 已定案中间层（含两个已定案孙节点，验证大子树时自动折叠去重）
    const decMid = addChildNode(tree, 'n_dir', {
      id: 'n_dec_mid',
      role: 'decision',
      title: '存储层方案',
      now: 1200
    })
    const grand1 = addChildNode(decMid.tree, 'n_dec_mid', {
      id: 'n_g1',
      role: 'decision',
      title: '热数据缓冲',
      now: 1210
    })
    const grand2 = addChildNode(grand1.tree, 'n_dec_mid', {
      id: 'n_g2',
      role: 'implement',
      title: '异步归档任务',
      now: 1220
    })
    tree = decideNode(grand2.tree, 'n_g1', '1. 方案：采用 Redis Stream 保存 24 小时热消息。', 1230)
    tree = decideNode(tree, 'n_g2', '1. 改动点：新增每小时批量归档 MySQL 的后台任务。', 1240)
    tree = decideNode(
      tree,
      'n_dec_mid',
      '1. 方案：存储层统一采用 Redis Stream 热缓冲搭配 MySQL 定时归档。',
      1250
    )

    // - n_wait_draft: waiting 未锁定草稿 -> 必须被 2B 彻底跳过
    const waitDraft = addChildNode(tree, 'n_dir', {
      id: 'n_wait_draft',
      role: 'explore',
      title: '未锁定草稿节点',
      now: 1260
    })
    tree = updateNode(
      waitDraft.tree,
      'n_wait_draft',
      { status: 'waiting', conclusion: '1. 结论：这是未锁定草稿，绝不能混进父节点提炼。' },
      1270
    )

    // - n_chatting: chatting 聊着呢 -> 必须被 2B 彻底跳过
    const chattingNode = addChildNode(tree, 'n_dir', {
      id: 'n_chatting',
      role: 'explore',
      title: '正在聊节点',
      now: 1280
    })
    tree = updateNode(
      chattingNode.tree,
      'n_chatting',
      { status: 'chatting', conclusion: '聊着呢草稿不应出现' },
      1290
    )

    // - n_rej: 已否决分支（含一个内部已定案子节点 -> 绝不能穿透提升为已采纳）
    const rejNode = addChildNode(tree, 'n_dir', {
      id: 'n_rej',
      role: 'decision',
      title: '自研二进制协议',
      now: 1300
    })
    const insideRej = addChildNode(rejNode.tree, 'n_rej', {
      id: 'n_inside_rej',
      role: 'implement',
      title: '自研协议编解码',
      now: 1310
    })
    tree = decideNode(insideRej.tree, 'n_inside_rej', '1. 改动点：用 Rust 写编解码器。', 1320)
    tree = rejectNode(tree, 'n_rej', '研发和维护成本过高', 1330)

    // 1. 检查 n_dir 的父背景约束（父为 root 且无定论 -> 取 tree.title，面包屑 <= 60 字，定论 <= 160 字）
    const smallLineage = buildDistillLineageContext(tree, 'n_dir', { foldItemThreshold: 10 })
    assert.ok(smallLineage.parentContext)
    assert.ok(smallLineage.parentContext.breadcrumb.length <= MAX_PARENT_BREADCRUMB_CHARS)
    assert.ok(smallLineage.parentContext.parentSummary.length <= MAX_PARENT_SUMMARY_CHARS)
    assert.match(smallLineage.parentContext.parentSummary, /下一代高并发实时消息/)
    const parentPrompt = formatParentContextForPrompt(smallLineage.parentContext)
    assert.ok(parentPrompt.length <= MAX_PARENT_CONTEXT_PROMPT_CHARS)
    assert.match(parentPrompt, /严禁把父节点目标或定论抄成当前节点结论/)

    // 2. 严格 2B + 最底层叶子 1 对 1：跳过 waiting/chatting 草稿，绝不穿透已否决分支内部节点，且不重复累加已有有效孙节点的中间层 n_dec_mid
    const smallIds = smallLineage.descendants.map((d) => d.nodeId)
    assert.ok(!smallIds.includes('n_dec_mid'), '下面已有有效孙节点 n_g1/n_g2，中间层 n_dec_mid 绝不能重复累加')
    assert.ok(smallIds.includes('n_g1'))
    assert.ok(smallIds.includes('n_g2'))
    assert.ok(smallIds.includes('n_rej'))
    assert.ok(!smallIds.includes('n_wait_draft'), 'waiting 草稿必须被 2B 彻底跳过')
    assert.ok(!smallIds.includes('n_chatting'), 'chatting 节点必须被 2B 彻底跳过')
    assert.ok(!smallIds.includes('n_inside_rej'), '已否决分支内部子节点绝不能被提升为已采纳')
    assert.equal(smallLineage.hasFoldedSubtrees, false)

    // 3. 当某中间节点下级全空白/无有效结论而自身有结论时，该中间节点作为该分支有效末端被保留
    const blankChildMid = addChildNode(tree, 'n_dir', {
      id: 'n_mid_fallback',
      role: 'decision',
      title: '无下级定论的中间分支',
      now: 1340
    })
    let treeWithFallback = addChildNode(blankChildMid.tree, 'n_mid_fallback', {
      id: 'n_blank_leaf',
      role: 'explore',
      title: '空白子节点',
      now: 1350
    }).tree
    treeWithFallback = decideNode(treeWithFallback, 'n_blank_leaf', '临时', 1355)
    treeWithFallback = decideNode(
      treeWithFallback,
      'n_mid_fallback',
      '1. 方案：该分支由中间节点直接给出最终定论。',
      1360
    )
    treeWithFallback.nodes['n_blank_leaf'] = {
      ...treeWithFallback.nodes['n_blank_leaf'],
      status: 'todo',
      conclusion: ''
    }
    const fallbackLineage = buildDistillLineageContext(treeWithFallback, 'n_dir')
    const fallbackIds = fallbackLineage.descendants.map((d) => d.nodeId)
    assert.ok(fallbackIds.includes('n_mid_fallback'), '下级空白无结论时，中间节点自身作为有效末端保留 1 条')
    assert.ok(!fallbackIds.includes('n_dec_mid'), '下级有有效孙节点的中间层仍不重复累加')

    // 4. Root 节点通过纯目录 n_dir 透传收集最底层有效叶子且无 parentContext
    const rootLineage = buildDistillLineageContext(tree, tree.rootId)
    assert.equal(rootLineage.isRoot, true)
    assert.equal(rootLineage.parentContext, undefined)
    assert.ok(rootLineage.descendants.some((d) => d.nodeId === 'n_g1'))
    assert.ok(rootLineage.descendants.some((d) => d.nodeId === 'n_g2'))
    assert.ok(rootLineage.descendants.some((d) => d.nodeId === 'n_rej'))
    assert.ok(!rootLineage.descendants.some((d) => d.nodeId === 'n_dec_mid'))
    assert.ok(!rootLineage.descendants.some((d) => d.nodeId === 'n_wait_draft'))

    // 5. 纯父节点 Prompt 模式（无自身对话）与 1 叶子 = 1 条提示验证
    const pureParentPrompt = buildDistillPrompt({
      nodeTitle: '核心传输与存储架构',
      lastSaid: '',
      messages: [],
      lineage: smallLineage
    })
    assert.match(pureParentPrompt, /纯父节点综合归纳模式/)
    assert.match(pureParentPrompt, /不设总条数硬上限、不设总字数上限/)
    assert.match(pureParentPrompt, /1 个最底层子节点 = 1 条结论/)
    assert.match(pureParentPrompt, /Redis Stream 保存 24 小时热消息/)
    assert.match(pureParentPrompt, /研发和维护成本过高/)
    assert.ok(!pureParentPrompt.includes('未锁定草稿'))
    assert.ok(!pureParentPrompt.includes('聊着呢草稿'))
    assert.ok(!pureParentPrompt.includes('正在聊节点'))
    const subtreeSection = pureParentPrompt.slice(pureParentPrompt.indexOf('【后代子树已确认结论'))
    assert.ok(!subtreeSection.includes('另有'), '子树数据区绝不应播报进行中/待拍板数量')

    // 子树预算强裁剪验证
    const tightSubtree = formatSubtreeContextForPrompt(smallLineage, 180)
    assert.ok(tightSubtree.length <= 180)
  })

  test('AI 门禁放行纯父节点与本地兜底（绝不抽父节点、混合保底 1 句自身+每子最多 1 句+去重、全否决才输出取舍）', async () => {
    let tree = createTree({
      title: '顶层父目标绝对不能被本地兜底抄走',
      rootBotName: '架构助手',
      now: 1000
    })
    tree = updateNode(
      tree,
      tree.rootId,
      { conclusion: '1. 背景：顶层主线父节点定论只作背景绝不抽句。' },
      1050
    )

    const parent = addChildNode(tree, tree.rootId, {
      id: 'n_parent',
      role: 'decision',
      title: '实时通道与存储',
      now: 1100
    })
    const c1 = addChildNode(parent.tree, 'n_parent', {
      id: 'n_c1',
      role: 'decision',
      title: '推送协议',
      now: 1110
    })
    const c2 = addChildNode(c1.tree, 'n_parent', {
      id: 'n_c2',
      role: 'implement',
      title: '热消息缓冲',
      now: 1120
    })
    const c3 = addChildNode(c2.tree, 'n_parent', {
      id: 'n_c3',
      role: 'decision',
      title: '长轮询方案',
      now: 1130
    })
    tree = decideNode(
      c3.tree,
      'n_c1',
      '1. 方案：推送通道采用 SSE 单向流，天然支持断线续传。\n2. 留意：老代理网关需要关闭响应缓冲。',
      1200
    )
    tree = decideNode(
      tree,
      'n_c2',
      '1. 改动点：上线 Redis Stream 缓冲 24 小时热消息并定时落盘。',
      1210
    )
    tree = rejectNode(tree, 'n_c3', '轮询空请求开销过大', 1220)

    const lineage = buildDistillLineageContext(tree, 'n_parent')

    // 1. 纯父节点无自身对话 -> AI hasInput 门禁放行并调用模型
    let invokedPrompt = ''
    const ai = createAiAssist({
      invokeModel: async (prompt) => {
        invokedPrompt = prompt
        return [
          '1. 方案：推送采用 SSE 单向流，热消息由 Redis Stream 缓冲并定时归档。',
          '2. 取舍：已排除高开销的长轮询方案。'
        ].join('\n')
      }
    })
    const aiRes = await ai.distillConclusion({
      nodeTitle: '实时通道与存储',
      lastSaid: '',
      messages: [],
      lineage,
      enableAi: true
    })
    assert.equal(aiRes.source, 'ai')
    assert.match(invokedPrompt, /纯父节点综合归纳模式/)
    assertStandardLabeledFormat(aiRes.conclusion)

    // 2. 本地兜底：纯父节点（无自身对话）严格 1 叶子 = 1 条（2 decided + 1 rejected = 3 条），绝不把单个叶子拆多条、绝不抽父节点
    const pureHeuristic = distillConclusionHeuristic('', '实时通道与存储', [], lineage)
    const pureLines = assertStandardLabeledFormat(pureHeuristic)
    assert.equal(pureLines.length, 3, '2 个 decided 叶子各 1 条 + 1 个 rejected 叶子 1 条 = 精确 3 条')
    assert.match(pureHeuristic, /「推送协议」.*SSE 单向流/)
    assert.match(pureHeuristic, /「热消息缓冲」.*Redis Stream/)
    assert.match(pureHeuristic, /已否决「长轮询方案」.*轮询空请求开销过大/)
    assert.ok(!pureHeuristic.includes('顶层主线父节点定论'), '本地兜底绝不能从父节点抽句')

    // 3. 本地兜底：混合模式（自身有实质对话 + 子树结论）-> 最多补 1 句自身核心对话 + 3 叶子各 1 条 = 4 条
    const mixedHeuristic = distillConclusionHeuristic(
      '网关层需要统一加上灰度开关与一键回滚能力。',
      '实时通道与存储',
      [{ role: 'assistant', text: '网关层需要统一加上灰度开关与一键回滚能力。' }],
      lineage
    )
    const mixedLines = assertStandardLabeledFormat(mixedHeuristic)
    assert.equal(mixedLines.length, 4)
    assert.match(mixedHeuristic, /灰度开关/, '混合模式必须保底保留 1 句自身实质对话')
    assert.match(mixedHeuristic, /SSE 单向流/)
    assert.match(mixedHeuristic, /Redis Stream/)
    assert.match(mixedHeuristic, /已否决「长轮询方案」/)
    assert.ok(!mixedHeuristic.includes('顶层主线父节点定论'))

    // 4. 本地兜底：子树全部为 rejected 且自身无对话 -> 仅此时允许输出 rejected 排除结论且绝不写成已采纳
    let allRejTree = createTree({ title: '全否决测试', rootBotName: '架构助手', now: 2000 })
    const pRej = addChildNode(allRejTree, allRejTree.rootId, {
      id: 'n_p_rej',
      role: 'decision',
      title: '自研队列评估',
      now: 2100
    })
    const r1 = addChildNode(pRej.tree, 'n_p_rej', {
      id: 'n_r1',
      role: 'decision',
      title: '方案甲',
      now: 2110
    })
    const r2 = addChildNode(r1.tree, 'n_p_rej', {
      id: 'n_r2',
      role: 'decision',
      title: '方案乙',
      now: 2120
    })
    allRejTree = rejectNode(r2.tree, 'n_r1', '工期超过两个月', 2200)
    allRejTree = rejectNode(allRejTree, 'n_r2', '', 2210)

    const allRejLineage = buildDistillLineageContext(allRejTree, 'n_p_rej')
    const allRejHeuristic = distillConclusionHeuristic('', '自研队列评估', [], allRejLineage)
    const rejLines = assertStandardLabeledFormat(allRejHeuristic)
    assert.equal(rejLines.length, 2)
    assert.match(allRejHeuristic, /已否决「方案甲」.*工期超过两个月/)
    assert.match(allRejHeuristic, /已否决「方案乙」/)
  })

  test('不同父路径下同名子节点的相同改动不得误去重，五位序号仍可规整', () => {
    let tree = createTree({ title: '同名子孙完整归属', rootBotName: '架构助手', now: 1000 })
    for (const name of ['入口甲', '入口乙']) {
      const parent = addChildNode(tree, tree.rootId, { role: 'implement', title: name, now: 1100 })
      const child = addChildNode(parent.tree, parent.node.id, { role: 'implement', title: '同名接口', now: 1200 })
      tree = decideNode(child.tree, child.node.id, '1. 改动点：同名接口已经接入统一鉴权与异常提示。', 1300)
    }
    const text = distillConclusionHeuristic('', tree.title, [], buildDistillLineageContext(tree, tree.rootId))
    assertStandardLabeledFormat(text, { minLines: 2, maxLines: 2 })
    assert.match(text, /入口甲 → 同名接口/)
    assert.match(text, /入口乙 → 同名接口/)
    assert.equal(normalizeDistilledConclusion('10000. 改动点：五位序号的真实结论应完整保留。'),
      '1. 改动点：五位序号的真实结论应完整保留。')
  })

  test('40 个最底层叶子各含多条结论：父节点不设总条数硬上限、严格 1 叶子 = 1 条（不重复累加中间层），独立单节点严格 1 条', async () => {
    let tree = createTree({ title: '40 叶子与单节点粒度回归', rootBotName: '架构助手', now: 1000 })
    const parent = addChildNode(tree, tree.rootId, {
      id: 'p_unlimited', role: 'implement', title: '全量父模块', now: 1100
    })
    tree = parent.tree
    const primaryMarkers: string[] = []
    const allMarkers: string[] = []
    const bodies: string[] = []
    for (let i = 0; i < 40; i += 1) {
      const childId = `long_${i}`
      const title = `独立模块${i + 1}`
      const entries = [1, 2].map((point) => {
        const marker = `第${i + 1}模块第${point}项尾部证据完整保留`
        allMarkers.push(marker)
        if (point === 1) primaryMarkers.push(marker)
        const body = `「${title}」已完成第${point}项改造，${'相关边界和兼容处理均已明确，'.repeat(45)}${marker}。`
        bodies.push(body)
        return `${point}. 改动点：${body}`
      })
      tree = addChildNode(tree, 'p_unlimited', {
        id: childId, role: 'implement', title, now: 1200 + i
      }).tree
      tree = decideNode(tree, childId, entries.join('\n'), 1300 + i)
    }
    tree = decideNode(tree, 'p_unlimited', '1. 结论：父模块已汇总完毕。', 1500)
    const lineage = buildDistillLineageContext(tree, tree.rootId)
    assert.equal(lineage.descendants.length, 40, '只收集 40 个最底层叶子，绝不重复计入中间层 p_unlimited')
    assert.equal(lineage.hasFoldedSubtrees, false)
    const subtree = formatSubtreeContextForPrompt(lineage)
    assert.ok(subtree.length > 36_000)
    const prompt = buildDistillPrompt({ nodeTitle: tree.title, lastSaid: '', lineage })
    const heuristic = distillConclusionHeuristic('', tree.title, [], lineage)
    assertStandardLabeledFormat(heuristic, { minLines: 40, maxLines: 40 })
    for (const marker of primaryMarkers) {
      assert.ok(subtree.includes(marker), `子树正文不得裁剪：${marker}`)
      assert.ok(prompt.includes(marker), `Prompt 不得裁剪：${marker}`)
      assert.ok(heuristic.includes(marker), `本地兜底必须保留每叶子第 1 条核心结论：${marker}`)
    }
    assert.ok(!heuristic.includes('父模块已汇总完毕'), '中间层汇总绝不重复累加到根节点')
    const raw = bodies.map((body, i) => `${i + 1}. 改动点：${body}`).join('\n')
    const normalized = normalizeDistilledConclusion(raw)
    assertStandardLabeledFormat(normalized, { minLines: 80, maxLines: 80 })
    for (const body of bodies) assert.ok(normalized.includes(body), '底层通用规整器在无上限模式下仍完整保留独立正文')

    // Single leaf node with massive 80-item dialogue: Prompt receives full input, BOTH AI post-processing & local fallback strictly converge to 1 ultra-concise line!
    for (const messages of [undefined, [{ role: 'assistant' as const, text: raw }]]) {
      let capturedPrompt = ''
      const ai = createAiAssist({ invokeModel: async (p) => { capturedPrompt = p; return raw } })
      const result = await ai.distillConclusion({ nodeTitle: '独立叶子', lastSaid: raw, messages, enableAi: true })
      assertSingleNodePlainLine(result.conclusion, 108)
      const local = distillConclusionHeuristic(raw, '独立叶子', messages)
      assertSingleNodePlainLine(local, 108)
      for (const marker of allMarkers) {
        assert.ok(capturedPrompt.includes(marker), `自身对话 Prompt 仍应完整读入以便模型挑核心：${marker}`)
      }
    }
  })

  test('extractParentOptions 专用 Prompt 排除非选项段落，支持 AI 抽取、mode=heuristic 快速降级且严禁空态编造', async () => {
    const prompt = buildExtractParentOptionsPrompt({
      parentTitle: '缓存选型',
      sourceText: '### 方案 A：Redis Stream\n低延迟。\n### 方案 B：MySQL 队列\n运维简单。\n### 下一步\n等拍板。'
    })
    assert.match(prompt, /并列候选选项/)
    assert.match(prompt, /严禁.*总结.*风险提示.*下一步/)
    assert.match(prompt, /绝对不要凭空编造选项/)

    let aiCalls = 0
    const ai = createAiAssist({
      invokeModel: async () => {
        aiCalls += 1
        return JSON.stringify([
          { title: '方案 A：Redis Stream', summary: '低延迟原生流式消费', suggestedRole: 'decision' },
          { title: '方案 B：MySQL 队列', summary: '零新组件运维简单', suggestedRole: 'decision' },
          { title: '方案 C：Kafka 分区', summary: '吞吐极高适合大流量', suggestedRole: 'option' }
        ])
      }
    })

    const aiRes = await ai.extractParentOptions!({
      parentTitle: '缓存选型',
      sourceText: '### 方案 A：Redis Stream\n低延迟。\n### 方案 B：MySQL 队列\n运维简单。',
      enableAi: true,
      mode: 'auto'
    })
    assert.equal(aiCalls, 1)
    assert.equal(aiRes.usedEngine, 'ai')
    assert.equal(aiRes.options.length, 3)
    assert.equal(aiRes.options[2].suggestedRole, 'decision')

    // mode='heuristic' bypasses AI completely
    const fastRes = await ai.extractParentOptions!({
      parentTitle: '缓存选型',
      sourceText: '### 方案 A：Redis Stream\n低延迟。\n### 方案 B：MySQL 队列\n运维简单。\n### 总结\n推荐 A。',
      enableAi: true,
      mode: 'heuristic'
    })
    assert.equal(aiCalls, 1, 'mode=heuristic 不得调用静默 AI')
    assert.equal(fastRes.usedEngine, 'heuristic')
    assert.deepEqual(
      fastRes.options.map((o) => o.title),
      ['方案 A：Redis Stream', '方案 B：MySQL 队列']
    )

    // AI returns [] on single-fact reply -> returns empty [], NEVER fabricates options
    const aiEmpty = createAiAssist({
      invokeModel: async () => '[]'
    })
    const emptyRes = await aiEmpty.extractParentOptions!({
      parentTitle: '排查原因',
      sourceText: '已经查清了，这次报错是因为网关超时配置被改成了 5 秒，调回 30 秒即可。',
      enableAi: true,
      mode: 'auto'
    })
    assert.equal(emptyRes.options.length, 0)
  })

  test('多层嵌套大子树（3 层 30+ 改动点）：默认递归全量采集不折叠、Prompt/解析器/本地兜底三条路径均零截断且不误去重', async () => {
    let tree = createTree({
      title: '全站体验与架构升级总脉络',
      rootBotName: '架构助手',
      now: 1000
    })

    const parentRes = addChildNode(tree, tree.rootId, {
      id: 'p_mega',
      role: 'implement',
      title: '核心模块批量改造',
      now: 1100
    })
    tree = parentRes.tree

    // Build 3-level hierarchy: p_mega -> 5 mid modules (3 decided, 2 unlocked) -> 5 grandchildren each = 25 grandchildren + 3 decided mids + 2 rejected = 30 items
    const modules = ['登录鉴权', '订单结算', '消息通知', '权限审计', '报表导出']
    let ts = 1200
    const expectedGrandMarkers: string[] = []

    for (let mIdx = 0; mIdx < modules.length; mIdx += 1) {
      const modId = `m_${mIdx + 1}`
      const modTitle = modules[mIdx]
      const addedMod = addChildNode(tree, 'p_mega', {
        id: modId,
        role: 'implement',
        title: modTitle,
        now: ts++
      })
      tree = addedMod.tree

      for (let gIdx = 0; gIdx < 5; gIdx += 1) {
        const gId = `g_${mIdx + 1}_${gIdx + 1}`
        const gTitle = `${modTitle}子项${gIdx + 1}`
        const marker = `完成第${mIdx + 1}组第${gIdx + 1}项接口参数校验与降级提示改造`
        expectedGrandMarkers.push(marker)
        const addedG = addChildNode(tree, modId, {
          id: gId,
          role: 'implement',
          title: gTitle,
          now: ts++
        })
        tree = decideNode(addedG.tree, gId, `1. 改动点：${marker}。`, ts++)
      }

      // Lock first 3 intermediate modules with their own high-level summary -> default lineage MUST STILL include all grandchildren!
      if (mIdx < 3) {
        tree = decideNode(
          tree,
          modId,
          `1. 结论：${modTitle}主流程已完成统一入口收敛与灰度发布。`,
          ts++
        )
      }
    }

    // Also add 2 rejected branches under p_mega
    const rej1 = addChildNode(tree, 'p_mega', {
      id: 'rej_1',
      role: 'decision',
      title: '旧版同步轮询方案',
      now: ts++
    })
    tree = rejectNode(rej1.tree, 'rej_1', '高峰期空转开销太大', ts++)
    const rej2 = addChildNode(tree, 'p_mega', {
      id: 'rej_2',
      role: 'decision',
      title: '全量离线重跑方案',
      now: ts++
    })
    tree = rejectNode(rej2.tree, 'rej_2', '无法满足实时生效要求', ts++)

    // 1. Default lineage context collects ONLY the 27 bottom-most leaves (25 grandchildren + 2 rejected), never double-counting the 3 decided mids
    const lineage = buildDistillLineageContext(tree, 'p_mega')
    assert.equal(lineage.hasFoldedSubtrees, false)
    assert.equal(lineage.totalDecidedCount, 25, '只收集 25 个最底层孙节点，绝不重复计入 3 个已定案中间节点')
    assert.equal(lineage.totalRejectedCount, 2)
    assert.equal(lineage.descendants.length, 27)

    // 2. Prompt path: includes EVERY single grandchild marker and instructs unlimited 1-to-1 leaf listing
    const prompt = buildDistillPrompt({
      nodeTitle: '核心模块批量改造',
      lastSaid: '',
      messages: [],
      lineage
    })
    assert.match(prompt, /不设总条数硬上限、不设总字数上限/)
    for (const marker of expectedGrandMarkers) {
      assert.ok(prompt.includes(marker), `Prompt 不应截断深层孙节点改动点：${marker}`)
    }
    assert.ok(prompt.includes('旧版同步轮询方案'))
    assert.ok(prompt.includes('全量离线重跑方案'))

    // 3. LLM response parser path (`normalizeDistilledConclusion` & `ai.distillConclusion`): preserves all 27 bottom-most leaf lines cleanly
    const rawLlm27 = [
      ...expectedGrandMarkers.map((marker, idx) => `${idx + 1}. 改动点：「子项${idx + 1}」${marker}。`),
      '26. 取舍：已否决「旧版同步轮询方案」（高峰期空转开销太大）。',
      '27. 取舍：已否决「全量离线重跑方案」（无法满足实时生效要求）。'
    ].join('\n')

    const normalized27 = normalizeDistilledConclusion(rawLlm27)
    const normalizedLines = assertStandardLabeledFormat(normalized27, { minLines: 27, maxLines: 27 })
    assert.equal(normalizedLines.length, 27, '解析器必须完整保留全部 27 条底层叶子，严禁截断或误去重')
    for (const marker of expectedGrandMarkers) {
      assert.ok(normalized27.includes(marker), `解析器不得丢失任何改动点：${marker}`)
    }

    let capturedTimeoutMs = 0
    const ai27 = createAiAssist({
      invokeModel: async (_p, timeoutMs) => {
        capturedTimeoutMs = timeoutMs
        return rawLlm27
      }
    })
    const aiRes = await ai27.distillConclusion({
      nodeTitle: '核心模块批量改造',
      lastSaid: '',
      messages: [],
      lineage,
      enableAi: true
    })
    assert.equal(aiRes.source, 'ai')
    assert.equal(aiRes.conclusion.split('\n').filter(Boolean).length, 27)
    assert.ok(capturedTimeoutMs >= 45_000, `大子树提炼应自动放大超时预算，实际 ${capturedTimeoutMs}ms`)

    // 4. Local heuristic fallback path: preserves ALL 27 bottom-most leaves (25 grandchildren + 2 rejected) without intermediate duplication
    const heuristic27 = distillConclusionHeuristic('', '核心模块批量改造', [], lineage)
    const heuristicLines = assertStandardLabeledFormat(heuristic27, { minLines: 27, maxLines: 27 })
    assert.equal(heuristicLines.length, 27, '本地兜底必须严格 1 叶子 = 1 条输出 27 条，不重复计入 3 个中间层')
    for (const marker of expectedGrandMarkers) {
      assert.ok(heuristic27.includes(marker), `本地兜底不得丢失或误去重孙节点改动点：${marker}`)
    }
    assert.ok(!heuristic27.includes('统一入口收敛与灰度发布'), '绝不应重复累加中间层已汇总文案')
    assert.match(heuristic27, /已否决「旧版同步轮询方案」/)
    assert.match(heuristic27, /已否决「全量离线重跑方案」/)
  })

  test('单节点增量合并与去旧留新：严格收口为 1 条极简大白话、防遗忘保留旧核心、精简改写不重复、连续重复严格幂等与演化替换更新', async () => {
    const history3 = [
      '1. 方案：推送通道采用 SSE 单向流，网关改造成本低。',
      '2. 方案：热消息由 Redis Stream 保存 24 小时后定时归档 MySQL。',
      '3. 留意：老代理网关需要关闭响应缓冲，防止消息攒包延迟。'
    ].join('\n')

    // 1. 正常 AI 单节点增量合并：即便模型吐出 5 条编号列表，后处理硬护栏仍严格收敛为 1 条极简大白话且不滚雪球
    const capturedPrompts: string[] = []
    const aiMerge = createAiAssist({
      invokeModel: async (prompt) => {
        capturedPrompts.push(prompt)
        return [
          '1. 方案：推送通道采用 SSE 单向流，网关改造成本低。',
          '2. 方案：热消息由 Redis Stream 保存 24 小时后定时归档 MySQL。',
          '3. 留意：老代理网关需要关闭响应缓冲，防止消息攒包延迟。',
          '4. 方案：鉴权采用短生命周期 JWT 搭配无感刷新令牌。',
          '5. 限制：单用户并发连接上限设为 5 条，超出自动踢掉最早连接。'
        ].join('\n')
      }
    })

    const mergedRes = await aiMerge.distillConclusion({
      nodeTitle: '消息推送总架构',
      lastSaid: '鉴权采用短生命周期 JWT 搭配无感刷新令牌；单用户并发连接上限设为 5 条。',
      messages: [
        { role: 'user', text: '补充一下鉴权和连接限流定论。' },
        {
          role: 'assistant',
          text: '鉴权采用短生命周期 JWT 搭配无感刷新令牌；单用户并发连接上限设为 5 条。'
        }
      ],
      previousConclusion: history3,
      enableAi: true
    })
    assert.equal(mergedRes.source, 'ai')
    assert.match(capturedPrompts[0], /增量合并模式/)
    assert.match(capturedPrompts[0], /推送通道采用 SSE 单向流/)
    assertSingleNodePlainLine(mergedRes.conclusion, 132)
    assert.match(mergedRes.conclusion, /SSE 单向流/)
    assert.match(mergedRes.conclusion, /Redis Stream/)
    assert.match(mergedRes.conclusion, /短生命周期 JWT/)

    // 2. 模型遗忘旧结论时（仅吐出新轮次 2 条）：后处理安全网仍自动保底历史核心结论并融合成严格 1 条
    const aiForgetful = createAiAssist({
      invokeModel: async () =>
        [
          '1. 方案：鉴权采用短生命周期 JWT 搭配无感刷新令牌。',
          '2. 限制：单用户并发连接上限设为 5 条，超出自动踢掉最早连接。'
        ].join('\n')
    })
    const safetyNetRes = await aiForgetful.distillConclusion({
      nodeTitle: '消息推送总架构',
      lastSaid: '鉴权采用短生命周期 JWT 搭配无感刷新令牌；单用户并发连接上限设为 5 条。',
      messages: [
        {
          role: 'assistant',
          text: '鉴权采用短生命周期 JWT 搭配无感刷新令牌；单用户并发连接上限设为 5 条。'
        }
      ],
      previousConclusion: history3,
      enableAi: true
    })
    assertSingleNodePlainLine(safetyNetRes.conclusion, 132)
    assert.match(safetyNetRes.conclusion, /SSE 单向流/)
    assert.match(safetyNetRes.conclusion, /Redis Stream/)
    assert.match(safetyNetRes.conclusion, /短生命周期 JWT/)

    // 3. 连续多次重复触发提炼（会话无实质新增）：幂等去重，严禁重复堆叠膨胀
    let current = safetyNetRes.conclusion
    for (let i = 0; i < 3; i += 1) {
      const again = await aiMerge.distillConclusion({
        nodeTitle: '消息推送总架构',
        lastSaid: '鉴权采用短生命周期 JWT 搭配无感刷新令牌；单用户并发连接上限设为 5 条。',
        messages: [
          {
            role: 'assistant',
            text: '鉴权采用短生命周期 JWT 搭配无感刷新令牌；单用户并发连接上限设为 5 条。'
          }
        ],
        previousConclusion: current,
        enableAi: true
      })
      assert.equal(again.conclusion, current, `第 ${i + 1} 次重复提炼必须严格幂等，不能重复追加`)
      current = again.conclusion
    }

    // 3b. AI 主动把新旧要点精炼改写为 1 条顺口大白话时：后处理识别已覆盖旧核心，不重复拼回旧措辞
    const aiSynthesized = createAiAssist({
      invokeModel: async () =>
        '鉴权用短生命周期 JWT 无感刷新，缓存改用 Redis 分布式集群并设 30 分钟过期。'
    })
    const synthRes = await aiSynthesized.distillConclusion({
      nodeTitle: '鉴权与缓存',
      lastSaid: '缓存最终改用 Redis 分布式集群并设 30 分钟过期，不再用本地内存。',
      messages: [
        { role: 'assistant', text: '缓存最终改用 Redis 分布式集群并设 30 分钟过期，不再用本地内存。' }
      ],
      previousConclusion: '鉴权层统一采用短生命周期 JWT 搭配无感刷新令牌；缓存策略采用本地内存 LRU。',
      enableAi: true
    })
    assertSingleNodePlainLine(synthRes.conclusion, 120)
    assert.equal(
      (synthRes.conclusion.match(/JWT/g) ?? []).length,
      1,
      `AI 精简融合后不应重复拼回旧 JWT 子句：${synthRes.conclusion}`
    )
    assert.match(synthRes.conclusion, /Redis 分布式集群/)
    assert.ok(!synthRes.conclusion.includes('本地内存'))

    // 4. 演化更新：最新会话明确推翻/改用新方案时原地替换该子句，未被推翻的历史核心完整保留，最终仍严格 1 条
    assert.equal(
      isSupersededHistoricalEntry(
        { body: '推送通道采用 SSE 单向流，网关改造成本低。' },
        { body: '推送通道改用 WebSocket 全双工集群，替代原 SSE 方案。' }
      ),
      true
    )
    assert.equal(
      isSupersededHistoricalEntry(
        { body: '热消息由 Redis Stream 保存 24 小时后定时归档 MySQL。' },
        { body: 'Redis 监控告警阈值改为 80% 内存水位。' }
      ),
      false,
      '仅共享技术词但主题不同的新增条目绝不能误判为覆盖旧结论'
    )

    const evolved = mergeDistilledConclusions(
      history3,
      [
        '1. 方案：推送通道改用 WebSocket 全双工集群，替代原 SSE 方案以支持高频双向信令。',
        '2. 改动点：Redis 监控告警阈值改为 80% 内存水位。'
      ].join('\n'),
      { preferIncomingOnMatch: true }
    )
    assertSingleNodePlainLine(evolved, 132)
    assert.match(evolved, /WebSocket 全双工集群/)
    assert.ok(!evolved.includes('采用 SSE 单向流'), '被明确推翻的旧方案应被最新定论替换，避免自相矛盾')
    assert.match(evolved, /Redis Stream 保存 24 小时/, '未被推翻的历史存储定论必须保留')
    assert.match(evolved, /80% 内存水位/, '不冲突的新增监控定论应融合进来')

    // 5. 占位兜底文案视为无实质历史，真实结论到来时直接替换不残留；用户手写含文件名的历史条目不被噪音规则误杀
    const replacedPlaceholder = mergeDistilledConclusions(
      '关于「新分叉」目前还在推进中，暂未形成明确结论。',
      '1. 方案：决定采用增量合并模式保留历史定论。'
    )
    assertSingleNodePlainLine(replacedPlaceholder, 100)
    assert.ok(!replacedPlaceholder.includes('还在推进中'))
    assert.match(replacedPlaceholder, /增量合并模式/)

    const keptHandwritten = mergeDistilledConclusions(
      '1. 方案：灰度白名单规则继续写在 config.json 里统一维护。',
      '1. 留意：上线前需要核对多环境同步开关。'
    )
    assertSingleNodePlainLine(keptHandwritten, 120)
    assert.match(keptHandwritten, /config\.json/, '用户手写历史定论绝不能被噪音过滤误删')
    assert.match(keptHandwritten, /多环境同步开关/)

    // 6. 已有历史定论 + 最新会话仅有过程噪音（无实质新内容）：原历史定论完整保留，绝不覆写成「推进中」
    const singleLineHistory = '推送通道采用 SSE 单向流，热消息由 Redis Stream 保存 24 小时后归档 MySQL。'
    const aiNoNew = createAiAssist({
      invokeModel: async () => null
    })
    const keptOnNoise = await aiNoNew.distillConclusion({
      nodeTitle: '消息推送总架构',
      lastSaid: '🚀 **已派出**：去排查限流参数，完成后回来汇报。',
      messages: [
        { role: 'assistant', text: '🚀 **已派出**：去排查限流参数，完成后回来汇报。' }
      ],
      previousConclusion: singleLineHistory,
      enableAi: true,
      allowHeuristicFallback: true
    })
    assert.equal(keptOnNoise.conclusion, singleLineHistory)
  })

  test('带有效子树的混合父节点本地兜底：严格收敛为「最多 1 条自身对话 + 每底层叶子严格 1 条」，清除旧无归属历史残余并保持幂等', async () => {
    let tree = createTree({ title: '推送架构升级', rootBotName: '架构助手', now: 1000 })
    const parent = addChildNode(tree, tree.rootId, {
      id: 'n_p',
      role: 'decision',
      title: '后端架构选型',
      now: 1100
    })
    const cDecided = addChildNode(parent.tree, 'n_p', {
      id: 'n_cd',
      role: 'implement',
      title: '限流中间件',
      now: 1110
    })
    const cRejected = addChildNode(cDecided.tree, 'n_p', {
      id: 'n_cr',
      role: 'decision',
      title: '自研网关协议',
      now: 1120
    })
    tree = decideNode(
      cRejected.tree,
      'n_cd',
      '1. 改动点：接入令牌桶限流保护核心接口，峰值突发自动平滑。',
      1200
    )
    tree = rejectNode(tree, 'n_cr', '研发维护成本过高', 1210)
    const lineage = buildDistillLineageContext(tree, 'n_p')

    const legacyUnscopedHistory = [
      '1. 方案：核心服务首期采用模块化单体部署，降低运维复杂度。',
      '2. 方案：持久化层统一使用 PostgreSQL 主从架构。'
    ].join('\n')

    // 1. 本地兜底路径（AI 不可用/超时）严格收敛为 1 条父节点自身独立对话 + 2 个底层叶子各 1 条 = 3 条，不继承旧无归属历史残余
    const aiOffline = createAiAssist({
      invokeModel: async () => null
    })
    const fallback1 = await aiOffline.distillConclusion({
      nodeTitle: '后端架构选型',
      lastSaid: '可观测链路统一接入 OpenTelemetry 上报指标与追踪。',
      messages: [
        { role: 'assistant', text: '可观测链路统一接入 OpenTelemetry 上报指标与追踪。' }
      ],
      lineage,
      previousConclusion: legacyUnscopedHistory,
      enableAi: true,
      allowHeuristicFallback: true
    })
    assert.equal(fallback1.source, 'heuristic')
    const lines1 = assertStandardLabeledFormat(fallback1.conclusion, { minLines: 3, maxLines: 3 })
    assert.equal(lines1.length, 3, '混合父节点必须严格收敛为 1 条自身对话 + 2 个有效叶子各 1 条 = 3 条')
    assert.match(fallback1.conclusion, /OpenTelemetry/, '父节点自身独立对话核心结论必须保留 1 条')
    assert.match(fallback1.conclusion, /「限流中间件」.*令牌桶限流/, '子节点已锁定定论必须整合进来')
    assert.match(
      fallback1.conclusion,
      /已否决「自研网关协议」.*研发维护成本过高/,
      '子节点否决边界必须保留整合'
    )
    assert.ok(!fallback1.conclusion.includes('模块化单体部署'), '旧无归属历史残余不得存活继续膨胀')
    assert.ok(!fallback1.conclusion.includes('PostgreSQL 主从架构'), '旧无归属历史残余不得存活继续膨胀')

    // 2. 连续重复点击本地兜底提炼（无新内容）-> 严格幂等不膨胀
    const fallback2 = await aiOffline.distillConclusion({
      nodeTitle: '后端架构选型',
      lastSaid: '可观测链路统一接入 OpenTelemetry 上报指标与追踪。',
      messages: [
        { role: 'assistant', text: '可观测链路统一接入 OpenTelemetry 上报指标与追踪。' }
      ],
      lineage,
      previousConclusion: fallback1.conclusion,
      enableAi: true,
      allowHeuristicFallback: true
    })
    assert.equal(fallback2.conclusion, fallback1.conclusion, '本地兜底重复提炼必须完全幂等')

    // 3. 原节点定论为空（单节点）-> 走正常首版提炼逻辑（严格 1 条极简大白话）
    const freshEmpty = await aiOffline.distillConclusion({
      nodeTitle: '空节点首版测试',
      lastSaid: '经过评估决定先上线灰度开关，观察一周稳定后再全量放开。',
      messages: [
        { role: 'assistant', text: '经过评估决定先上线灰度开关，观察一周稳定后再全量放开。' }
      ],
      previousConclusion: '',
      enableAi: false,
      allowHeuristicFallback: true
    })
    assert.equal(freshEmpty.source, 'heuristic')
    assertSingleNodePlainLine(freshEmpty.conclusion, 100)
    assert.match(freshEmpty.conclusion, /灰度开关/)
  })
})

describe('跨平台多引擎静默 AI 路由（agy / codex / claude / gemini）', () => {
  test('normalizeAiAssistBackend 与 selectBackendCandidateOrder 正确排序并记住最近成功引擎', () => {
    assert.equal(normalizeAiAssistBackend('agy'), 'agy')
    assert.equal(normalizeAiAssistBackend('Antigravity'), 'agy')
    assert.equal(normalizeAiAssistBackend('CODEX'), 'codex')
    assert.equal(normalizeAiAssistBackend('claude-code'), 'claude')
    assert.equal(normalizeAiAssistBackend('gemini-cli'), 'gemini')
    assert.equal(normalizeAiAssistBackend('unknown'), 'auto')
    assert.equal(normalizeAiAssistBackend(undefined), 'auto')

    assert.deepEqual(selectBackendCandidateOrder('auto'), ['claude', 'agy', 'codex', 'gemini'])
    assert.deepEqual(selectBackendCandidateOrder('auto', 'agy'), [
      'agy',
      'claude',
      'codex',
      'gemini'
    ])
    assert.deepEqual(selectBackendCandidateOrder('codex', 'agy'), ['codex'])
  })

  test('runSilentLocalAi 自动跳过未登录引擎并冷却、优先复用上次成功引擎，指定后端时强制直连', async () => {
    resetAiBackendRuntimeCache()
    try {
      let fakeNow = 10_000
      const tried: ConcreteAiAssistBackend[] = []

      // 1. auto: claude 未登录 -> 冷却并回退到 agy 成功
      const first = await runSilentLocalAi('hello', 5_000, {
        backend: 'auto',
        now: () => fakeNow,
        runBackend: async (backend) => {
          tried.push(backend)
          if (backend === 'claude') {
            return { text: null, unsupportedFlag: false, authFailed: true }
          }
          if (backend === 'agy') {
            return { text: 'from-agy', unsupportedFlag: false, authFailed: false }
          }
          return { text: null, unsupportedFlag: false, authFailed: false }
        }
      })
      assert.equal(first.text, 'from-agy')
      assert.equal(first.backendUsed, 'agy')
      assert.deepEqual(tried, ['claude', 'agy'])

      // 2. 下一次 auto 优先直接走 agy，不重复尝试已失败的 claude
      tried.length = 0
      fakeNow += 5_000
      const second = await runSilentLocalAi('hello2', 5_000, {
        backend: 'auto',
        now: () => fakeNow,
        runBackend: async (backend) => {
          tried.push(backend)
          return { text: `ok-${backend}`, unsupportedFlag: false, authFailed: false }
        }
      })
      assert.equal(second.text, 'ok-agy')
      assert.equal(second.backendUsed, 'agy')
      assert.deepEqual(tried, ['agy'])

      // 3. agy 临时失败（如超长 prompt 或超时）-> 跳过仍在冷却中的 claude，直接走 codex
      tried.length = 0
      fakeNow += 5_000
      const third = await runSilentLocalAi('hello3', 5_000, {
        backend: 'auto',
        now: () => fakeNow,
        runBackend: async (backend) => {
          tried.push(backend)
          if (backend === 'codex') {
            return { text: 'from-codex', unsupportedFlag: false, authFailed: false }
          }
          return { text: null, unsupportedFlag: false, authFailed: false, skippedTooLong: true }
        }
      })
      assert.equal(third.text, 'from-codex')
      assert.equal(third.backendUsed, 'codex')
      assert.deepEqual(tried, ['agy', 'codex'])

      // 4. 显式指定 claude 时不受 auto 冷却影响，直接尝试 claude
      tried.length = 0
      const explicit = await runSilentLocalAi('hello4', 5_000, {
        backend: 'claude',
        now: () => fakeNow,
        runBackend: async (backend) => {
          tried.push(backend)
          return { text: 'explicit-claude', unsupportedFlag: false, authFailed: false }
        }
      })
      assert.equal(explicit.text, 'explicit-claude')
      assert.equal(explicit.backendUsed, 'claude')
      assert.deepEqual(tried, ['claude'])

      // 5. 冷却期（5 分钟）过后，codex 失败时会重新尝试 claude
      tried.length = 0
      fakeNow += 6 * 60_000
      const afterCooldown = await runSilentLocalAi('hello5', 5_000, {
        backend: 'auto',
        now: () => fakeNow,
        runBackend: async (backend) => {
          tried.push(backend)
          if (backend === 'claude') {
            return { text: 'claude-recovered', unsupportedFlag: false, authFailed: false }
          }
          return { text: null, unsupportedFlag: false, authFailed: false }
        }
      })
      assert.equal(afterCooldown.text, 'claude-recovered')
      assert.equal(afterCooldown.backendUsed, 'claude')
      assert.deepEqual(tried, ['codex', 'claude'])
    } finally {
      resetAiBackendRuntimeCache()
    }
  })

  test('resolveAiBackendCommand 在 Windows 下零黑窗解析 .exe 与 node.exe + .js，并支持环境变量覆盖', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'orca-mindtree-resolve-test-'))
    try {
      const fakeHome = path.join(tmp, 'home')
      const localAppData = path.join(fakeHome, 'AppData', 'Local')
      const appData = path.join(fakeHome, 'AppData', 'Roaming')
      const nodeDir = path.join(tmp, 'nodejs')
      const agyDir = path.join(localAppData, 'agy', 'bin')
      const codexBinDir = path.join(fakeHome, '.codex', 'bin')
      const codexPkgBin = path.join(fakeHome, '.local', 'codex-cli', 'node_modules', '@openai', 'codex', 'bin')
      const geminiWrapperDir = path.join(tmp, 'winget-bin')
      const geminiDistDir = path.join(tmp, 'gemini-pkg', 'node_modules', '@google', 'gemini-cli', 'dist')

      await Promise.all([
        mkdir(nodeDir, { recursive: true }),
        mkdir(agyDir, { recursive: true }),
        mkdir(codexBinDir, { recursive: true }),
        mkdir(codexPkgBin, { recursive: true }),
        mkdir(geminiWrapperDir, { recursive: true }),
        mkdir(geminiDistDir, { recursive: true })
      ])

      const fakeNode = path.join(nodeDir, 'node.exe')
      const fakeAgy = path.join(agyDir, 'agy.exe')
      const fakeCodexJs = path.join(codexPkgBin, 'codex.js')
      const fakeGeminiJs = path.join(geminiDistDir, 'index.js')
      const fakeGeminiCmd = path.join(geminiWrapperDir, 'gemini.cmd')

      await Promise.all([
        writeFile(fakeNode, 'stub', 'utf8'),
        writeFile(fakeAgy, 'stub', 'utf8'),
        writeFile(fakeCodexJs, '// stub', 'utf8'),
        writeFile(fakeGeminiJs, '// stub', 'utf8'),
        writeFile(fakeGeminiCmd, `@echo off\r\nnode "${fakeGeminiJs}" %*\r\n`, 'utf8')
      ])

      const winEnv: NodeJS.ProcessEnv = {
        Path: `${nodeDir};${geminiWrapperDir}`,
        LOCALAPPDATA: localAppData,
        APPDATA: appData,
        ProgramFiles: tmp
      }

      const agyCmd = resolveAiBackendCommand('agy', {
        env: winEnv,
        platform: 'win32',
        homedir: fakeHome
      })
      assert.deepEqual(agyCmd, { command: fakeAgy, prefixArgs: [] })

      const codexCmd = resolveAiBackendCommand('codex', {
        env: winEnv,
        platform: 'win32',
        homedir: fakeHome
      })
      assert.deepEqual(codexCmd, { command: fakeNode, prefixArgs: [fakeCodexJs] })

      const geminiCmd = resolveAiBackendCommand('gemini', {
        env: winEnv,
        platform: 'win32',
        homedir: fakeHome
      })
      assert.deepEqual(geminiCmd, { command: fakeNode, prefixArgs: [fakeGeminiJs] })

      const overrideCmd = resolveAiBackendCommand('agy', {
        env: { ...winEnv, MINDTREE_AGY_BIN: '"C:\\custom\\agy.exe"' },
        platform: 'win32',
        homedir: fakeHome
      })
      assert.deepEqual(overrideCmd, { command: 'C:\\custom\\agy.exe', prefixArgs: [] })

      // .ps1 wrapper using $PSScriptRoot + quoted MINDTREE_CODEX_BIN override
      const ps1Wrapper = path.join(codexBinDir, 'custom-codex.ps1')
      const relToCodex = path.win32.relative(codexBinDir, fakeCodexJs)
      await writeFile(
        ps1Wrapper,
        `& node "$PSScriptRoot\\${relToCodex}" @args\r\n`,
        'utf8'
      )
      const ps1OverrideCmd = resolveAiBackendCommand('codex', {
        env: { ...winEnv, MINDTREE_CODEX_BIN: `"${ps1Wrapper}"` },
        platform: 'win32',
        homedir: fakeHome
      })
      assert.deepEqual(ps1OverrideCmd, { command: fakeNode, prefixArgs: [fakeCodexJs] })

      // .cmd wrapper via MINDTREE_GEMINI_BIN override
      const cmdOverride = resolveAiBackendCommand('gemini', {
        env: { ...winEnv, MINDTREE_GEMINI_BIN: fakeGeminiCmd },
        platform: 'win32',
        homedir: fakeHome
      })
      assert.deepEqual(cmdOverride, { command: fakeNode, prefixArgs: [fakeGeminiJs] })

      // 相对路径 .ps1 override（含 $PSScriptRoot）不能拼出重复目录
      const relPs1 = path.relative(process.cwd(), ps1Wrapper)
      if (!path.isAbsolute(relPs1)) {
        const relOverrideCmd = resolveAiBackendCommand('codex', {
          env: { ...winEnv, MINDTREE_CODEX_BIN: relPs1 },
          platform: 'win32',
          homedir: fakeHome
        })
        assert.deepEqual(relOverrideCmd, { command: fakeNode, prefixArgs: [fakeCodexJs] })
      }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('extractErrorDiagnosticText 与 isAuthFailureDiagnostic 防止 Prompt 回显误判并覆盖常见鉴权错误', () => {
    const prompt = [
      '请分析系统中的 HTTP 401 Unauthorized 与 invalid api key 故障排查步骤。',
      '特别说明当客户端提示 not logged in 时应该如何处理。'
    ].join('\n')

    // 1. Codex 风格：stderr 回显了整段 prompt，末尾才是真实网络错误 -> 绝不能误判为 authFailed
    const echoedStderr = [
      'OpenAI Codex v0.100.0',
      'user',
      prompt,
      'ERROR: upstream connection reset by peer'
    ].join('\n')
    assert.equal(isAuthFailureDiagnostic(echoedStderr, '', prompt), false)
    assert.match(extractErrorDiagnosticText(echoedStderr, '', prompt), /connection reset/)

    // 1b. stderr 头部被截断时（仅保留被腰斩的 prompt 尾巴片段含 401 Unauthorized）-> 绝不能误判为 authFailed
    const truncatedTail = '401 Unauthorized 与 invalid api key 故障排查步骤。\nERROR: socket hang up'
    assert.equal(
      isAuthFailureDiagnostic(truncatedTail, '', prompt, { stderrTruncated: true }),
      false
    )
    assert.match(
      extractErrorDiagnosticText(truncatedTail, '', prompt, { stderrTruncated: true }),
      /socket hang up/
    )

    // 2. 长 stdout 讨论了 unauthorized，而 stderr 是网络超时 -> 绝不能误判为 authFailed
    const longStdout = `${'讨论鉴权设计：出现 unauthorized 时的重试策略。'.repeat(25)}`
    assert.equal(isAuthFailureDiagnostic('Error: request timed out', longStdout, prompt), false)

    // 3. Claude 风格：stderr 为空，真实鉴权错误在短 stdout -> 必须准确命中
    assert.equal(
      isAuthFailureDiagnostic('', 'Invalid API key · Please run /login', prompt),
      true
    )

    // 4. 常见真实 CLI 鉴权报错覆盖（invalid_api_key / 401 / token expired / unauthenticated / codex login）
    for (const sample of [
      'Error: invalid_api_key',
      'API error: Incorrect API key provided',
      'HTTP 401 from gateway',
      'Request failed: 401 Unauthorized',
      'rpc error: code = Unauthenticated',
      'Token has expired, please run `codex login`',
      'api_key_invalid: check credentials'
    ]) {
      assert.equal(isAuthFailureDiagnostic(sample, '', prompt), true, `应识别鉴权失败：${sample}`)
    }
  })

  test('runSilentLocalAi 在 auto 模式下执行总预算上限，避免多引擎串行超时翻倍', async () => {
    resetAiBackendRuntimeCache()
    try {
      let fakeNow = 10_000
      const calls: Array<{ backend: ConcreteAiAssistBackend; timeoutMs: number }> = []

      // timeoutMs = 75_000 -> totalBudgetMs = 120_000
      // claude 耗尽 75s，agy 仅分配剩余 45s；agy 再次超时后剩余 0ms，不再启动 codex/gemini
      const timedOut = await runSilentLocalAi('budget-test', 75_000, {
        backend: 'auto',
        now: () => fakeNow,
        runBackend: async (backend, _prompt, budget) => {
          calls.push({ backend, timeoutMs: budget })
          fakeNow += budget
          return { text: null, unsupportedFlag: false, authFailed: false }
        }
      })
      assert.equal(timedOut.text, null)
      assert.deepEqual(calls, [
        { backend: 'claude', timeoutMs: 75_000 },
        { backend: 'agy', timeoutMs: 45_000 }
      ])

      // 快速鉴权失败（1.5s）后，下一个健康引擎仍拿到完整 75_000ms 预算
      calls.length = 0
      resetAiBackendRuntimeCache()
      fakeNow = 50_000
      const fastFallback = await runSilentLocalAi('fast-fallback', 75_000, {
        backend: 'auto',
        now: () => fakeNow,
        runBackend: async (backend, _prompt, budget) => {
          calls.push({ backend, timeoutMs: budget })
          if (backend === 'claude') {
            fakeNow += 1_500
            return { text: null, unsupportedFlag: false, authFailed: true }
          }
          return { text: 'ok', unsupportedFlag: false, authFailed: false }
        }
      })
      assert.equal(fastFallback.text, 'ok')
      assert.deepEqual(calls, [
        { backend: 'claude', timeoutMs: 75_000 },
        { backend: 'agy', timeoutMs: 75_000 }
      ])
    } finally {
      resetAiBackendRuntimeCache()
    }
  })

  test('spawnCliOnce 超时时清理整个子进程树并等待进程退出，不泄漏孙进程或阻塞临时目录删除', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'orca-mindtree-killtree-'))
    const markerDir = await mkdtemp(path.join(os.tmpdir(), 'orca-mindtree-killmarker-'))
    const readyMarker = path.join(markerDir, 'grandchild-pid.txt')
    const grandchildCode = [
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(readyMarker)}, String(process.pid));`,
      'setTimeout(() => {}, 15000);'
    ].join(' ')
    const parentCode = [
      'const { spawn } = require("node:child_process");',
      `spawn(process.execPath, ["-e", ${JSON.stringify(grandchildCode)}], { cwd: process.cwd(), stdio: "ignore", windowsHide: true });`,
      'setTimeout(() => {}, 15000);'
    ].join(' ')

    try {
      const outcome = await spawnCliOnce({
        command: process.execPath,
        args: ['-e', parentCode],
        cwd: tmpDir,
        timeoutMs: 600
      })
      assert.deepEqual(outcome, {
        text: null,
        unsupportedFlag: false,
        authFailed: false
      })
      // 进程树已退出，应可立刻无 EBUSY 删除临时工作目录
      await rm(tmpDir, { recursive: true, force: true })

      // 验证孙进程确实已启动，且在 spawnCliOnce 返回时已被彻底终止
      const raw = (await readFile(readyMarker, 'utf8')).trim()
      const grandchildPid = Number.parseInt(raw, 10)
      assert.ok(grandchildPid > 0, '孙进程应已启动并写入 PID')
      let stillAlive = false
      try {
        process.kill(grandchildPid, 0)
        stillAlive = true
      } catch {
        stillAlive = false
      }
      assert.equal(stillAlive, false, `超时返回后孙进程 PID=${grandchildPid} 必须已终止`)
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      await rm(markerDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  test('createAiAssist 将 backend 参数透传至 splitFirstLevel / extractParentOptions / distillConclusion', async () => {
    const receivedBackends: Array<string | undefined> = []
    const ai = createAiAssist({
      defaultBackend: 'agy',
      invokeModel: async (_prompt, _timeoutMs, backend) => {
        receivedBackends.push(backend)
        if (receivedBackends.length === 1) {
          return JSON.stringify([{ title: '分叉A', role: 'decision', prompt: '比较方案' }])
        }
        if (receivedBackends.length === 2) {
          return JSON.stringify([
            { title: '方案一', summary: '快', suggestedRole: 'decision' },
            { title: '方案二', summary: '稳', suggestedRole: 'decision' }
          ])
        }
        return '已拍板采用多引擎自动路由方案，默认兼容 agy 与 codex。'
      }
    })

    await ai.splitFirstLevel({
      rootTitle: '多引擎改造',
      sourceText: '需要同时兼容 agy、codex、claude 与 gemini 四个本地静默引擎。',
      enableAi: true
    })
    await ai.extractParentOptions!({
      parentTitle: '引擎选型',
      sourceText: '方案一用 agy；方案二用 codex。',
      enableAi: true,
      backend: 'codex'
    })
    await ai.distillConclusion({
      nodeTitle: '定案结论',
      lastSaid: '最终采用自动路由加手动指定后端的组合方式。',
      enableAi: true,
      backend: 'gemini'
    })

    assert.deepEqual(receivedBackends, ['agy', 'codex', 'gemini'])
  })
})
