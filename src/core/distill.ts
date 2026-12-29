import { getAncestors, isAutoDistillEligibleNode } from './tree.ts'
import {
  normalizeNodeRole,
  ROLE_META,
  type ChatHistoryMessage,
  type MindNode,
  type MindTree,
  type NodeRole
} from './types.ts'

export const DEFAULT_HISTORY_MESSAGE_MAX_CHARS = 1800
export const OPTION_EXTRACT_MESSAGE_MAX_CHARS = 8000

const MINDTREE_DISPATCH_RE =
  /From:\s*PLUGIN:MINDTREE|plugin:mindtree|#\s*前情提要（来自「脉络|#\s*🔁\s*脉络追加派发|##\s*🔒\s*已有已锁定定论|##\s*📎\s*附带参考会话/i

const INTERNAL_WORKER_MAIL_RE =
  /^────\s*From:\s*(?:(?:structworker_|worker_|subagent_|agent_)[^\n]*|[^\n]*\((?:worker_done|escalation|status|heartbeat|cron)\))[^\n]*────/i

const INTERNAL_ORCHESTRATION_CRON_RE =
  /(?:检查\s+\S+\s+上是否有任何活跃的(?:写代码\s*)?Worker|orca\s+bot\s+work\s+list|\bdispatchId=[a-z0-9_-]+[\s\S]{0,160}\btaskId=[a-z0-9_-]+)/i

const DUAL_LAYER_REPORT_RE =
  /###\s*Layer\s*1\b[\s\S]*###\s*Layer\s*2\b/i

const SILENT_REPLY_TOKEN_RE =
  /^(?:NO_REPLY|HEARTBEAT_OK|SILENT_REPLY|OK|好的|收到|明白)[。.!！]?$/i

const LEADING_EMOJI_RE =
  /^[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D\s]+/u

const DISPATCH_RECEIPT_HEAD_RE =
  /^(?:已派出(?:排查|处理|调研|执行|改造|干活助手|子\s*Worker)?|已派发(?:任务|给[^：:\n]{1,16})?|已经排上(?:直接干了)?|已直接开工|已启动\s*(?:Worker|干活助手|子\s*Worker|执行端|助手)|已拉起\s*(?:Worker|干活助手|子\s*Worker)|正在启动\s*(?:Worker|干活助手|子\s*Worker)|正在派发(?:任务)?|派发回执|任务已派发|已为你派发)/i

const DISPATCH_RECEIPT_BODY_RE =
  /(?:回来汇报|向你汇报|同步你|自动接棒|挂好了.*定时|等旁边.*收尾|确认派发成功后|完成后.*汇报|去处理|去排查|去摸清|去实现|去改造|去执行|去查你|去查一下|排队等待|立刻开工|正在处理)/

const TRANSITIONAL_HEAD_RE =
  /^(?:(?:收到[^，,。.!！\n]{0,20}[，,。.!！]?\s*)?(?:我)?先(?:查一下|翻一下|看一眼|核对下?|确认一下|看一下|摸清|取消刚才的等待定时)|刚(?:核对完状态|收到(?:干活助手|(?:子\s*)?Worker)的反馈)|正在(?:启动|处理|排查|核验|确认|拉起|派发)|任务已经回报完成|原因已经查清并修完，我先核验|干活助手已(?:回报|完成).*我先核验)/i

const TRANSITIONAL_TAIL_RE =
  /(?:马上(?:回来|同步|派发|直接派发|安排|整理成大白话|用大白话(?:向你)?汇报|向你汇报|帮你梳理|帮你把|开始)|完成后.*汇报|摸清现状后再|确认无误就马上|确认好.*就立刻|立刻让.*去查|确认派发成功后|立刻在独立子工作区|再决定.*稳妥推进|继续并行改|改完测好再合并)/

const ORCHESTRATION_CHATTER_MSG_RE =
  /(?:(?:指示|派发|派出|启动|收到)(?:干活助手|(?:子\s*)?Worker)|独立子工作区|主工作区里那个.{0,30}任务|写好任务规格.{0,12}建好事项|正占着.{0,30}主工作区在跑|拉出基线继续并行改)/i

const BARE_STATUS_ONLY_RE =
  /^(?:已完成任务|任务已完成|已派发任务|任务已派发|已全部完成|全部搞定|已处理完毕|已处理完成|已改完|已修完)(?:[，,。!！]\s*(?:请|等你)(?:确认|拍板|验收|查看))?[。.!！]?$/

const NOISY_META_SECTION_HEADING_RE =
  /^#{1,4}\s*(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D\s]*)?(?:改动落点|改动清单|改动文件|修改文件|文件清单|测得怎样|验证证据|验证结果|测试结果|自动化测试|Layer\s*2|技术细节|运行态核验|提交状态)/iu

const NEXT_STEP_HEADING_RE =
  /^#{1,4}\s*(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D\s]*)?下一步\s*$/u

const META_NEXT_STEP_BODY_RE =
  /(?:球在你这边|大视图已经自动切到新版|切回「脉络」看一眼|要不要顺手提交|挂好了\s*\d+\s*分钟后的自动接棒|随时告诉我|用顺手了告诉我)/

const FOOTER_BOILERPLATE_LINE_RE =
  /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D\s]*)?(?:(?:如(?:果)?需要|需要看|想看).{0,24}(?:改动文件清单|文件清单|技术细节|完整日志|源码|具体改动|提交记录).{0,20}(?:随时告诉我|告诉我|说一声|联系我)?|球在你这边[—\-：:，,].*)[。.!！]?$/u

const TEMPLATE_SHELL_PREFIX_RE =
  /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D\s]*)?(?:\*\*)?(?:改好了|修好了|做好了(?:[，,]?\s*也已经重装生效)?|拍板了|已拍板|定下来了|已经彻底解决|彻底解决了|已经全部落地|已全部落地|全部落地了?|查清并根治了|查清了|根治了|直接说结论|先说结论|需要你拍板|已搞定|搞定了|已完成|已修复|已解决|派发已经通了)(?:\*\*)?(?:[：:]\s*|[！!]\s*(?=.{5,}))/u

const PREAMBLE_LINE_RE =
  /^(?:以下(?:是|为).*|根据(?:上述|以上|对话).*|核心(?:记录|要点|结论|定论)[：:]?|总结[：:]?|定论[：:]?|提炼结果[：:]?|好的[，,。!！]?.*)$/

const PROCESS_NOISE_SENTENCE_RE =
  /(?:已派发任务|已派出(?:排查|处理|调研|执行|改造|子\s*Worker|干活助手|助手|去)|已启动\s*(?:Worker|干活助手|子\s*Worker)|正在启动\s*(?:Worker|干活助手|子\s*Worker)|已完成任务|任务已完成|派发回执|排查过程|过程状态播报|中间来回确认|完成后(?:马上)?回来汇报|确认派发成功后(?:马上)?同步|我先核验(?:一下|下)?(?:详细的)?(?:验收)?证据|挂好了\s*\d+\s*分钟后的自动接棒|已取消排队等待|不再排队了|马上整理成大白话向你汇报|收到干活助手的反馈|指示干活助手|独立子工作区|主工作区里那个.{0,30}任务|写好任务规格|拉出基线继续并行改)/i

const BARE_PROCESS_SENTENCE_RE =
  /^(?:(?:正在|已|已经|现已)?(?:处理|排查|核验|确认|派发|派出|完成|收到|改好|修好|搞定|落地|解决|更新|重装|部署|合并|合入)(?:中|了|完毕|完成|一轮(?:排查|分析|调研))?|已完成?(?:了)?(?:排查|分析|调研|改造|修复|修改|改动|落地|处理|核验|验证|更新|部署|一轮(?:排查|分析|调研))|跑完了?(?:一轮)?(?:分析|排查|调研|测试|单测)|收到|好的|明白|(?:所有|全部)?(?:自动(?:化)?)?(?:单测|单元测试|测试|验证|构建检查|类型检查)(?:已|已经)?(?:全部|均)?(?:通过|全绿|跑通)了?)[。.!！]?$/

const BARE_OPTION_CODE_ONLY_SENTENCE_RE =
  /^(?:(?:最终|推荐|确定|决定|统一|已|已经)?(?:采用|改用|选用|沿用|走|选定|使用|拍板|按)?\s*)?(?:(?:(?:\d{1,2}|[一二三四五六七八九十])[A-F](?:\s*(?:[+＋/、，,]|和|与)\s*|\s*)){2,}(?:方案|选项|方向|组合)?|(?:方案|选项|方向|路径)\s*(?:[A-Z](?![a-z])|\d{1,2}[A-F]?|[一二三四五六七八九十]{1,2}[A-F]?)|(?:\d{1,2}|[一二三四五六七八九十])[A-F]\s*(?:方案|选项|方向|组合))(?:\s*(?:已|已经)?(?:确定|拍板|定案|落地|全部落地|完成))?[。.!！]?$/

const TECH_META_SENTENCE_RE =
  /(?:(?:^|[\s（(「`'"])(?:src\/[a-z0-9_./-]+\.[a-z]+|\/Users\/[^\s，,。！？!?]+|[a-z0-9_-]+\.(?:test\.)?(?:ts|tsx|js|jsx|css|html|json)\b)|git\s+(?:commit|push)|(?:目前|暂)?(?:还没|尚未|未)(?:执行\s*)?(?:提交|推送)|worktree\b|主工作区\s*\/\s*main|main\s*分支|\d+\s*(?:条|项|个)(?:自动(?:化)?)?(?:单测|单元测试|测试|用例)|plugin\s+(?:validate|check|test)|validate\s*\/\s*check|node\s+--test|npm\s+test|\btsc\b|需要看.{0,18}(?:改动文件清单|文件清单|技术细节|完整日志)|随时告诉我|球在你这边|用顺手了告诉我|要不要顺手提交|(?:已)?用\s*Antigravity\s*的\s*Gemini\s*模型|API\s+Error:\s*\d{3}|"message"\s*:\s*"API rate limit|"request_id"\s*:|server-side issue,\s*usually temporary)/i

const BARE_HEADING_QUESTION_RE =
  /^(?:改了什么|刚才为什么用不了|为什么[^，,。]{2,20}不该拆开|顺手做了哪些根治|目前确认通了什么|要留意的点|现状与最稳做法|下一步|改动落点|测得怎样|验证证据|核心改动|最终方案|根因分析|排查结果)[？?：:]?$/

const RESIDUAL_MARKDOWN_LINE_RE = /^(?:#{1,6}\s*.*|[-*_]{3,}|[-*•·▪▫◦➤▸►]+|\d+[.)、．]?)$/

const INLINE_KNOWN_HEADING_SPLIT_RE =
  /(#{2,4}\s*(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D\s]*)?(?:改了什么|顺手做了哪些根治|核心改动|主要改动|改动点|最终方案|核心方案|方案选择|核心结论|排查原因|根因|原因|要留意的点|注意事项|改动落点|测得怎样|验证证据|下一步))\s+(?=(?:[-*•·]|\d{1,2}[.)、])\s+)/gu

/**
 * Expands inline Markdown dividers (` --- `) and headings (` ### ...`) onto separate lines
 * so both multi-line and single-line flattened Markdown replies sanitize identically.
 */
export function expandInlineMarkdownBoundaries(rawText: string): string {
  const normalized = rawText.replace(/\r\n/g, '\n')
  return normalized
    .replace(/(?<=\S)\s+---+\s+(?=\S)/g, '\n---\n')
    .replace(/(?<=\S)\s+(?=#{2,4}\s+)/g, '\n')
    .replace(INLINE_KNOWN_HEADING_SPLIT_RE, '$1\n')
}

function stripMarkdownHeadingSection(
  text: string,
  headingRe: RegExp,
  predicate?: (sectionBody: string) => boolean
): string {
  const lines = text.split('\n')
  const kept: string[] = []
  let i = 0
  while (i < lines.length) {
    const trimmed = lines[i].trim()
    const headingMatch = trimmed.match(/^(#{1,4})\s+/)
    if (headingMatch && headingRe.test(trimmed)) {
      const level = headingMatch[1].length
      let end = i + 1
      while (end < lines.length) {
        const nextTrimmed = lines[end].trim()
        if (/^---+$/.test(nextTrimmed)) break
        const nextHeading = nextTrimmed.match(/^(#{1,4})\s+/)
        if (nextHeading && nextHeading[1].length <= level) break
        end += 1
      }
      const body = lines.slice(i + 1, end).join('\n').trim()
      if (!predicate || predicate(body)) {
        i = end
        continue
      }
    }
    kept.push(lines[i])
    i += 1
  }
  return kept.join('\n')
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Returns true if a `user`-role transcript entry is actually an internal worker report
 * (`structworker_... (worker_done)`), orchestration dispatch metadata, or cron polling trigger.
 */
export function isInternalOrchestrationUserMessage(rawText: string): boolean {
  const text = rawText.replace(/\r\n/g, '\n').trim()
  if (!text) return true
  if (MINDTREE_DISPATCH_RE.test(text)) return false
  if (INTERNAL_WORKER_MAIL_RE.test(text)) return true
  if (DUAL_LAYER_REPORT_RE.test(text)) return true
  if (INTERNAL_ORCHESTRATION_CRON_RE.test(text)) return true
  return false
}

/**
 * Returns true if an `assistant`-role message is pure process chatter (e.g. `NO_REPLY`,
 * `🚀 已派出：...`, `正在启动干活助手...`, `先查一下...马上回来汇报`, or bare `已完成任务`).
 */
export function isPureProcessNoiseAssistantMessage(rawText: string): boolean {
  const text = rawText.replace(/\r\n/g, '\n').trim()
  if (!text) return true
  if (SILENT_REPLY_TOKEN_RE.test(text)) return true

  const plain = stripInlineMarkdown(text).replace(LEADING_EMOJI_RE, '').trim()
  if (!plain) return true
  if (SILENT_REPLY_TOKEN_RE.test(plain)) return true
  if (BARE_STATUS_ONLY_RE.test(plain)) return true

  if (
    DISPATCH_RECEIPT_HEAD_RE.test(plain) &&
    (plain.length < 360 || DISPATCH_RECEIPT_BODY_RE.test(plain))
  ) {
    return true
  }

  if (
    plain.length <= 280 &&
    TRANSITIONAL_HEAD_RE.test(plain) &&
    TRANSITIONAL_TAIL_RE.test(plain)
  ) {
    return true
  }

  if (plain.length <= 360 && ORCHESTRATION_CHATTER_MSG_RE.test(plain)) {
    return true
  }

  if (/^API\s+Error:\s*\d{3}\b|API\s+rate\s+limit\s+exceeded/i.test(plain)) {
    return true
  }

  return false
}

/**
 * Cleans an assistant reply for distillation by dropping pure process-noise messages,
 * stripping technical/delivery metadata sections (`改动落点`, `测得怎样`, meta `下一步`),
 * footer boilerplate (`📎 需要看改动文件清单...`), and leading template shells (`✅ 改好了：`).
 */
export function cleanAssistantMessageForDistill(rawText: string): string {
  let text = expandInlineMarkdownBoundaries(rawText).trim()
  if (!text) return ''
  if (isPureProcessNoiseAssistantMessage(text)) return ''

  text = stripMarkdownHeadingSection(text, NOISY_META_SECTION_HEADING_RE)
  text = stripMarkdownHeadingSection(text, NEXT_STEP_HEADING_RE, (body) =>
    META_NEXT_STEP_BODY_RE.test(body)
  )

  const lines = text.split('\n')
  const keptLines: string[] = []
  let strippedFirstShell = false

  for (const rawLine of lines) {
    let line = rawLine.trim()
    if (!line) {
      if (keptLines.length > 0 && keptLines[keptLines.length - 1] !== '') {
        keptLines.push('')
      }
      continue
    }
    if (/^[-*_]{3,}$/.test(line)) continue
    if (FOOTER_BOILERPLATE_LINE_RE.test(line)) continue

    if (!strippedFirstShell) {
      const unshelled = line.replace(TEMPLATE_SHELL_PREFIX_RE, '').trim()
      if (unshelled !== line) {
        line = unshelled
      }
      strippedFirstShell = true
    }

    if (!line) continue
    keptLines.push(line)
  }

  const cleaned = keptLines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  if (!cleaned) return ''
  if (isPureProcessNoiseAssistantMessage(cleaned)) return ''
  return cleaned
}

/**
 * Cleans a single chat history message before distillation:
 * - Drops internal worker reports (`structworker_...`, `worker_done`) and cron self-checks
 * - Strips MindTree dispatch transport headers, inherited locked decisions, and reply boilerplate
 * - Drops pure process/dispatch/transition assistant broadcasts (`🚀 已派出`, `NO_REPLY`, etc.)
 * - Strips technical/meta sections (`改动落点`, `测得怎样`) and footer boilerplate
 * - Truncates overly long individual messages while preserving both opening and closing takeaways
 */
export function sanitizeChatHistoryMessage(
  role: 'user' | 'assistant',
  rawText: string,
  maxChars = DEFAULT_HISTORY_MESSAGE_MAX_CHARS
): string {
  let text = rawText.replace(/\r\n/g, '\n').trim()
  if (!text) return ''

  if (role === 'user') {
    if (isInternalOrchestrationUserMessage(text)) return ''
    if (MINDTREE_DISPATCH_RE.test(text)) {
      text = text.replace(/^────\s*From:[^\n]*────\s*\n?/i, '')
      text = text.replace(/^Subject:\s*[^\n]*\n?/i, '')
      text = text.replace(/\n?\[Payload:\s*\{[\s\S]*\}\]\s*$/i, '')
      text = stripMarkdownHeadingSection(text, /^##\s*🔒\s*已有已锁定定论/)
      text = stripMarkdownHeadingSection(text, /^##\s*📎\s*附带参考会话/)
      text = stripMarkdownHeadingSection(text, /^##\s*✅\s*期望回复方式/)
      text = text.replace(/^#\s*前情提要（来自「脉络[^\n]*\n?/gm, '')
      text = text.replace(/^#\s*🔁\s*脉络追加派发[^\n]*\n?/gm, '')
      text = text.replace(/^基于当前聊窗已有讨论继续推进分叉[^\n]*\n?/gm, '')
      text = text.replace(/^##\s*📝\s*本轮追加要求\s*\n?/gm, '')
    }
  } else {
    text = cleanAssistantMessageForDistill(text)
  }

  text = text.replace(/\n{3,}/g, '\n\n').trim()
  if (!text) return ''

  if (maxChars > 80 && text.length > maxChars) {
    const headLen = Math.floor(maxChars * 0.65)
    const tailLen = Math.max(40, maxChars - headLen - 16)
    text = `${text.slice(0, headLen).trimEnd()}\n…（中间略）…\n${text.slice(-tailLen).trimStart()}`
  }

  return text
}

/**
 * Filters and sanitizes a full message history list using the exact same rules
 * across CLI reads, AI distillation, and local heuristic fallback.
 */
export function filterDistillMessages(
  messages?: readonly ChatHistoryMessage[],
  maxChars = DEFAULT_HISTORY_MESSAGE_MAX_CHARS
): ChatHistoryMessage[] {
  if (!messages || messages.length === 0) return []
  const cleaned: ChatHistoryMessage[] = []
  for (const msg of messages) {
    const text = sanitizeChatHistoryMessage(msg.role, msg.text, maxChars)
    if (!text) continue
    cleaned.push({ role: msg.role, text })
  }
  return cleaned
}

const VALID_SHORT_LABEL_RE = /^[\u4e00-\u9fff]{2,4}$/

const LEADING_STRUCTURAL_PREFIX_RE =
  /^(?:(?:#{1,6}\s+)|(?:[-*•·▪▫◦➤▸►–—]\s+)|(?:[（(]\s*\d+\s*[)）]\s*)|(?:\d+[.)、．](?!\d)\s*)|(?:[一二三四五六七八九十]{1,3}[、.．]\s*)|(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D]+\s*))/u

const BOLD_LIST_PREFIX_RE =
  /^\*\*\s*(?:[-*•·]|\d+[.)、．]?|[（(]\d+[)）]|[一二三四五六七八九十]{1,3}[、.．]?)\s*\*\*\s*/

const TEMPLATE_SHELL_LABEL_RE =
  /^(?:改好了|修好了|做好了(?:[，,]?\s*也已经重装生效)?|拍板了|已拍板|定下来了|已经彻底解决|彻底解决了|已经全部落地|已全部落地|全部落地了?|查清并根治了|查清了|根治了|直接说结论|先说结论|需要你拍板|已搞定|搞定了|已完成|已修复|已解决|派发已经通了|汇报一下|汇报结果)$/

const NON_LABEL_CONJUNCTION_RE =
  /^(?:例如|比如|譬如|其中|包括|如下|具体如下|因为|所以|但是|不过|如果|否则|另外|此外|同时|而且|并且|或者|以及|也就是说|换句话说|简单说|说白了|注意看)$/

const KNOWN_CATEGORY_LABEL_RE =
  /^(?:结论|定论|核心结论|最终结论|最终定论|核心记录|拍板结论|落地结论|总结|综上|要点|摘要|核心|改动|改动点|核心改动|主要改动|改动内容|变更|修改|原因|根因|核心原因|根本原因|排查原因|方案|推荐方案|拍板方案|最终方案|落地方案|备选方案|建议|后续建议|优化建议|留意|注意|注意点|注意事项|需要留意|要留意的点|提醒|提示|温馨提示|风险|风险点|下一步|后续|背景|现状|进展|状态|取舍|对比|影响|兼容|历史兼容|保护|手改保护|限制|边界|前提|定位|机制|原则|收益|效果|问题|做法|思路|范围|验证|注)$/

export interface DistilledEntry {
  label?: string
  body: string
  sectionHint?: string
  /** True for verified historical conclusions: skip aggressive noise filtering on re-format */
  preserve?: boolean
}

export const MAX_SINGLE_NODE_DISTILL_SENTENCES = 1
export const MAX_SINGLE_NODE_FRESH_CHARS = 90
export const MAX_SINGLE_NODE_MERGED_CHARS = 120
export const MAX_SINGLE_NODE_CLAUSES = 3
export const MAX_FRESH_DISTILL_SENTENCES = 1
export const MAX_FRESH_DISTILL_CHARS = 90
export const MAX_MERGED_DISTILL_SENTENCES = 1
export const MAX_MERGED_DISTILL_HARD_CAP = 1
export const MAX_MERGED_DISTILL_CHARS = 120
export const MAX_MERGED_DISTILL_BODY_CHARS = 90

const PLACEHOLDER_CONCLUSION_RE =
  /(?:目前还在推进中，暂未形成明确结论|暂未读取到明确结论，可等对话完成后再提炼)/

export function isPlaceholderConclusionBody(body: string): boolean {
  return PLACEHOLDER_CONCLUSION_RE.test(body.trim())
}

function stripLeadingStructuralPrefixes(raw: string): string {
  let s = raw.trim()
  for (let i = 0; i < 8; i += 1) {
    const next = s
      .replace(BOLD_LIST_PREFIX_RE, '')
      .replace(LEADING_STRUCTURAL_PREFIX_RE, '')
      .trim()
    if (next === s) break
    s = next
  }
  return s
}

/**
 * Normalizes a candidate prefix tag into a clean 2-4 Chinese character short label,
 * returning `null` for template shells, prose conjunctions, or long topic headings.
 */
export function normalizeShortLabel(rawLabel: string): string | null {
  let label = stripInlineMarkdown(rawLabel)
  label = stripLeadingStructuralPrefixes(label)
  label = label
    .replace(/^[【\[「『（(]+/, '')
    .replace(/[】\]」』）)\s：:.,，、\-—]+$/, '')
    .trim()
  label = stripLeadingStructuralPrefixes(label).trim()
  if (!label) return null
  if (TEMPLATE_SHELL_LABEL_RE.test(label)) return null
  if (NON_LABEL_CONJUNCTION_RE.test(label)) return null

  if (!VALID_SHORT_LABEL_RE.test(label)) {
    if (/^(?:最终|核心|主要|总体|最后)?(?:拍板)?(?:结论|定论)$/.test(label)) return '结论'
    if (/^(?:主要|核心|具体|本次)?(?:改动|变更|修改)(?:内容|点|说明|项)?$/.test(label)) {
      return '改动点'
    }
    if (/^(?:根本|主要|核心|排查|问题)?原因$/.test(label)) return '原因'
    if (/^(?:最终|推荐|拍板|核心|备选|落地)?方案$/.test(label)) return '方案'
    if (
      /^(?:需要留意|要留意的点|留意事项|注意事项|特别注意|需要注意|温馨提示|提醒事项|注意点|注)$/.test(
        label
      )
    ) {
      return '留意'
    }
    if (/^(?:后续|接下来|下一步)(?:计划|安排|行动|动作|建议)?$/.test(label)) return '下一步'
    if (/^(?:潜在|主要|核心)?风险(?:提示|点)?$/.test(label)) return '风险'
    if (/^(?:问题|当前|项目|需求)?背景$/.test(label)) return '背景'
    if (/^(?:当前|目前)现状$/.test(label)) return '现状'
    if (/^(?:优化|落地|处理|操作|后续)建议$/.test(label)) return '建议'
    return null
  }

  if (label === '综上') return '结论'
  if (label === '注意点') return '留意'
  return label
}

/**
 * Infers an optional 2-4 char semantic label hint from a Markdown section heading
 * (used by local heuristic fallback so bullets retain their section context).
 */
export function inferSectionLabelHint(headingLine: string): string | undefined {
  const h = stripInlineMarkdown(headingLine.replace(/^#{1,6}\s*/, ''))
    .replace(LEADING_EMOJI_RE, '')
    .trim()
  if (!h) return undefined
  if (/(?:留意|注意|风险|坑|限制|提醒)/.test(h)) return '留意'
  if (/(?:下一步|后续|待办|计划)/.test(h)) return '下一步'
  if (/(?:原因|为什么|根因|排查|定位)/.test(h)) return '原因'
  if (/(?:改了什么|改动|根治|修复|优化|实现|落地)/.test(h)) return '改动点'
  if (/(?:方案|选型|架构|设计|取舍|对比)/.test(h)) return '方案'
  if (/(?:建议|推荐)/.test(h)) return '建议'
  if (/(?:背景|现状)/.test(h)) return '背景'
  if (/(?:结论|定论|总结|结果)/.test(h)) return '结论'
  return undefined
}

const OPTION_CODE_COMBO_SRC =
  '(?:(?:\\d{1,2}|[一二三四五六七八九十])[A-F](?:\\s*(?:[+＋/、，,]|和|与|加)\\s*|\\s*)){2,}'
const OPTION_CODE_SINGLE_LABELED_SRC =
  '(?:(?:方案|选项|方向|路径)\\s*(?:[A-Z](?![a-z])|\\d{1,2}[A-F]?|[一二三四五六七八九十]{1,2}[A-F]?)|(?<![A-Za-z0-9])(?:\\d{1,2}|[一二三四五六七八九十])[A-F]\\s*(?:方案|选项|方向|组合))'
const OPTION_CODE_LABELED_SRC =
  `(?:${OPTION_CODE_SINGLE_LABELED_SRC}(?:\\s*(?:[+＋/、，,]|和|与|加)\\s*${OPTION_CODE_SINGLE_LABELED_SRC})*)`
const OPTION_CODE_ANY_SRC = `(?:${OPTION_CODE_COMBO_SRC}|${OPTION_CODE_LABELED_SRC})`

const LEADING_CONFIRMATION_OPTION_RE = new RegExp(
  `^(?:(?:已|已经)?拍板了?|定下来了|(?:已|已经)?按你(?:刚才|刚刚|之前)?(?:拍板|选定|选|定下?|确定|要求|说)的|(?:已|已经)?按(?:照)?(?:你的)?要求|遵照你的要求|按之前拍板的)(?:\\s*「?${OPTION_CODE_ANY_SRC}」?(?:\\s*(?:方案|选项|方向|组合))?)?[，,：:\\s]*`
)

const INLINE_CONFIRMATION_OPTION_RE = new RegExp(
  `[，,]?\\s*(?:(?:已|已经)?按你(?:刚才|刚刚|之前)?(?:拍板|选定|选|定下?|确定|要求|说)的|(?:已|已经)?按(?:照)?你的要求|遵照你的要求)(?:\\s*「?${OPTION_CODE_ANY_SRC}」?(?:\\s*(?:方案|选项|方向|组合))?)?[，,：:\\s]*`,
  'g'
)

const LEADING_EMPTY_OPTION_CLAUSE_RE = new RegExp(
  `^(?:(?:最终|推荐|确定|决定|统一|拍板|选定|直接)?(?:采用|改用|选用|沿用|走|选定|选择|选|使用)\\s*)?「?${OPTION_CODE_ANY_SRC}」?(?:\\s*(?:方案|选项|方向|组合))?(?:\\s*(?:已|已经)?(?:确定|拍板|定案|全部落地|落地))?[，,：:\\s]+(?=.{5,})`
)

const OPTION_CODE_PAREN_UNWRAP_RE =
  /(?:方案|选项|方向)\s*(?:[A-Z](?![a-z])|\d{1,2}[A-F]?|[一二三四五六七八九十]{1,2}[A-F]?)\s*[（(]([^）)]{2,36})[）)]/g

const TRAILING_BARE_OPTION_CODE_RE =
  /(?<=[\u4e00-\u9fff]{2,})(?<!(?:采用|改用|选用|沿用|选择|选定|使用|推荐|走|选|用|是|为))\s*(?:方案|选项|方向)\s*(?:[A-Z](?![a-z])|\d{1,2}[A-F]?|[一二三四五六七八九十]{1,2}[A-F]?)(?=[，,。！？!?；;]|$)/g

const INLINE_OPTION_COMBO_RE = new RegExp(
  `[，,]?\\s*「?${OPTION_CODE_COMBO_SRC}」?(?:\\s*(?:方案|选项|方向|组合))?\\s*`,
  'g'
)

const FEATURE_NOUN_FOLLOW_GUARD = '(?![机功能力案辑程块构计策脚口题制])'

const PLUGIN_HOT_RELOAD_STATUS_RE = new RegExp(
  `[，,；;]?\\s*(?:并且|并|而且|且|也|同时)?(?:(?:已|已经|现已)?(?:顺手)?(?:原地)?(?:热)?更新(?:好了|完了|了|到)?本机(?:已安装)?插件(?:并生效|生效了?)?|本机(?:已安装)?插件(?:也)?(?:(?:已|已经|现已)(?:原地)?(?:热)?(?:更新|重装)(?:好了|完了|并)?(?:生效)?了?|(?:原地)?(?:热)?(?:更新|重装)(?:好了|完了|并)?生效了?)|(?:已|已经|现已)?(?:原地)?(?:热更|热更新|重装)生效了?|(?:并|也)热更新到本机插件(?:并生效|生效了?)?)${FEATURE_NOUN_FOLLOW_GUARD}`,
  'g'
)

function cleanDistillBodyText(raw: string): string {
  let s = stripInlineMarkdown(raw)
  s = stripLeadingStructuralPrefixes(s)
  s = s.replace(TEMPLATE_SHELL_PREFIX_RE, '').trim()

  // Strip local confirmation phrases & empty option-code wrappers while preserving real substance
  for (let i = 0; i < 3; i += 1) {
    const before = s
    s = s
      .replace(TEMPLATE_SHELL_PREFIX_RE, '')
      .replace(LEADING_CONFIRMATION_OPTION_RE, '')
      .replace(LEADING_EMPTY_OPTION_CLAUSE_RE, '')
      .replace(OPTION_CODE_PAREN_UNWRAP_RE, '$1')
      .trim()
    if (s === before) break
  }

  // Strip inline confirmation / option-code / tool-process / delivery-status clutter clauses
  // Guarded strictly so real feature descriptions (e.g. "实现了本机插件热更新机制", "主分支冲突检测") are never damaged
  s = s
    .replace(INLINE_CONFIRMATION_OPTION_RE, '，')
    .replace(INLINE_OPTION_COMBO_RE, (match: string, offset: number, full: string) => {
      // Only strip mid-sentence combo codes if substantive text remains
      const rest = `${full.slice(0, offset)}${full.slice(offset + match.length)}`.trim()
      return rest.length >= 6 ? '' : match
    })
    .replace(TRAILING_BARE_OPTION_CODE_RE, '')
    .replace(
      /[，,；;]?\s*(?:已|已经)?(?:按你的要求)?用\s*(?:Antigravity\s*的\s*)?(?:Gemini|Claude|Codex|GPT|当前)(?:[\sA-Za-z0-9._-]{0,16})?模型(?:去)?(?:跑了?(?:一轮)?(?:分析|排查|验证)|完成(?:了)?(?:排查|分析|调研|改造|修复)|(?:排查|分析|调研|改造|修复|验证|处理)(?:完毕|完成|好了?))?[，,]?\s*/gi,
      ''
    )
    .replace(/[，,]?\s*已用当前模型去?/g, '')
    .replace(/[，,；;]?\s*(?:已|已经)?派出(?:干活)?助手(?:去)?[^，,。；;]{0,18}[，,]?\s*/g, '')
    .replace(
      /[，,；;]?\s*(?:并且|并|而且|且|也|同时)?(?:已|已经|现已)?(?:安全)?(?:合入|合并到|合并回|推送到)(?:了)?(?:主分支|main\s*分支|远端)(?![机功能力案辑程块构计策脚口题制])/gi,
      ''
    )
    .replace(PLUGIN_HOT_RELOAD_STATUS_RE, '')
    .replace(
      /[，,；;]?\s*(?:并且|并|而且|且|也)?(?:你)?现在开着的大视图(?:也)?(?:已|已经)?(?:自动刷新生效|可以直接用上了?|就能直接用了?|切到新版了?)/g,
      ''
    )
    .replace(/[，,；;]?\s*(?:现在)?切过去就能直接用了?/g, '')
    .replace(/[，,；;]?\s*(?:已经|现在)?可以直接用上了?/g, '')
    .replace(/[，,；;]?\s*不用你再拍板(?:了)?/g, '')
    .replace(
      /[，,；;]?\s*(?:并且|并|而且|且|也)?(?:共\s*)?(?:\d+\s*(?:条|项|个)|所有|全部)?(?:自动(?:化)?)?(?:单测|单元测试|测试|验证|构建检查|类型检查)(?:已|已经)?(?:全部|均)?(?:通过|全绿|跑通)了?/g,
      ''
    )
    .replace(
      /[，,；;]\s*(?:以上(?:改动|内容|功能)?|这些(?:改动|功能)?)?(?:已经?|现已)?(?:全部|彻底)?(?:落地|改好了?|修好了?|搞定了?|完成|解决)(?:了)?(?=[，,。！？!?；;]|$)/g,
      ''
    )
    .replace(
      /^(?:(?:以上|这些)?(?:改动|功能|问题)?(?:已经?|现已))?(?:全部|彻底)(?:落地|改好了?|修好了?|搞定了?|完成|解决)(?:了)?[，,。；;\s]*/g,
      ''
    )
    .replace(
      /[，,]?\s*(?:目前)?(?:还没|尚未|未)(?:执行\s*)?(?:git\s*)?(?:提交|推送)(?:[、，,和与及]?(?:也没|也未|未)?推送)?(?:\([^)]*\)|（[^）]*）)?/gi,
      ''
    )
    .replace(/[，,]?\s*需要看.{0,18}(?:改动文件清单|文件清单|技术细节|完整日志).{0,16}(?:随时告诉我|告诉我)?/g, '')
    .replace(
      /[（(][^）)]*(?:\d+\s*(?:条|项)(?:自动(?:化)?)?(?:单测|测试|用例)|validate\s*\/\s*check|main\s*分支)[^）)]*[）)]/gi,
      ''
    )
    .replace(/[，,]{2,}/g, '，')
    .replace(/^[,，、;；:：—\-]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()

  // Clean up stray punctuation or connectors left after stripping trailing clauses
  s = s.replace(/(?:[，,、;；:：]|(?:并且|并|且|也))+([。.!！?？]?)$/, '$1').trim()
  s = s.replace(/^[,，、;；:：—\-]+\s*/, '').trim()
  if (/^[，,。.！!？?；;：:…\-—\s]+$/.test(s)) return ''
  return s
}

function matchLeadingTagPrefix(
  s: string
): { rawTag: string; rest: string; kind: 'bold' | 'bracket' | 'plain' } | null {
  const boldOuter = s.match(/^\*\*([^*]{1,28}?)\*\*\s*[：:]\s*(.+)$/)
  if (boldOuter) {
    return { rawTag: boldOuter[1].trim(), rest: boldOuter[2].trim(), kind: 'bold' }
  }
  const boldInner = s.match(/^\*\*([^*]{1,28}?)[：:]\*\*\s*(.+)$/)
  if (boldInner) {
    return { rawTag: boldInner[1].trim(), rest: boldInner[2].trim(), kind: 'bold' }
  }
  const cnBracket = s.match(/^【([^】]{1,48})】[：:]?\s*(.+)$/)
  if (cnBracket) {
    return { rawTag: cnBracket[1].trim(), rest: cnBracket[2].trim(), kind: 'bracket' }
  }
  const sqBracket = s.match(/^\[([^\]]{1,48})\][：:]\s*(.+)$/)
  if (sqBracket) {
    return { rawTag: sqBracket[1].trim(), rest: sqBracket[2].trim(), kind: 'bracket' }
  }
  const plainColon = s.match(/^([^\s：:]{1,16})[：:]\s*(.+)$/)
  if (plainColon) {
    return { rawTag: plainColon[1].trim(), rest: plainColon[2].trim(), kind: 'plain' }
  }
  return null
}

/**
 * Extracts an optional 2-4 Chinese char short label and cleaned plain-language body from a raw line.
 * Defensively strips mixed bullets, double numbering (`1. 1. ...`, `结论：1. ...`), template shells,
 * and stacked/duplicate labels (`1. 结论：结论：...`, `1. 改动点：改动：...`).
 */
export function extractLabeledDistillLine(raw: string): { label?: string; body: string } {
  let s = raw.replace(/\r\n/g, ' ').trim()
  if (!s) return { body: '' }

  s = stripLeadingStructuralPrefixes(s)
  if (!s) return { body: '' }

  let label: string | undefined

  // Unwrap leading template shells / labels / redundant bold topic headings
  for (let i = 0; i < 6; i += 1) {
    const before = s
    s = stripLeadingStructuralPrefixes(s)
    const unshelled = s.replace(TEMPLATE_SHELL_PREFIX_RE, '').trim()
    if (unshelled !== s) {
      s = unshelled
      continue
    }

    const match = matchLeadingTagPrefix(s)
    if (!match) break

    const strippedTag = stripLeadingStructuralPrefixes(stripInlineMarkdown(match.rawTag))
      .replace(/^[【\[「『（(]+|[】\]」』）)\s：:]+$/g, '')
      .trim()

    if (TEMPLATE_SHELL_LABEL_RE.test(strippedTag)) {
      s = match.rest
      continue
    }

    const normalized = normalizeShortLabel(match.rawTag)
    if (normalized) {
      if (!label) {
        label = normalized
        s = match.rest
        continue
      }
      if (
        normalized === label ||
        KNOWN_CATEGORY_LABEL_RE.test(strippedTag) ||
        KNOWN_CATEGORY_LABEL_RE.test(normalized)
      ) {
        // Strip stacked duplicate or redundant category label
        s = match.rest
        continue
      }
      if (match.kind === 'bracket' && strippedTag) {
        // Preserve leading node-title scope (e.g. `1. 结论：【推送协议】...` -> `「推送协议」...`)
        s = `「${strippedTag}」${match.rest}`
      }
      break
    }

    // Preserve node-title scope inside square/Chinese brackets once outer label exists (or for `【节点标题】正文`)
    if (match.kind === 'bracket') {
      if (KNOWN_CATEGORY_LABEL_RE.test(strippedTag)) {
        s = match.rest
        continue
      }
      if (strippedTag) {
        s = `「${strippedTag}」${match.rest}`
        break
      }
    }

    // Long non-label bold topic heading (e.g. **升级自动刷新**：完整句子)
    if (match.kind === 'bold') {
      if (match.rest.length >= 16) {
        s = match.rest
        continue
      }
      s = `${strippedTag}：${match.rest}`
    }

    if (s === before) break
  }

  // Final cleanup pass on body (plus defensive strip if body still starts with duplicate label)
  let body = cleanDistillBodyText(s)
  if (label && body) {
    for (let i = 0; i < 3; i += 1) {
      const inner = matchLeadingTagPrefix(body)
      if (!inner || inner.rest.length < 4) break
      const innerRaw = stripInlineMarkdown(inner.rawTag).trim()
      const innerNorm = normalizeShortLabel(inner.rawTag)
      if (
        innerNorm === label ||
        KNOWN_CATEGORY_LABEL_RE.test(innerRaw) ||
        (innerNorm !== null && KNOWN_CATEGORY_LABEL_RE.test(innerNorm))
      ) {
        body = cleanDistillBodyText(inner.rest)
        continue
      }
      break
    }
  }

  return label ? { label, body } : { body }
}

/**
 * Infers a context-appropriate 2-4 Chinese character short label for a distilled plain-language body
 * when no explicit label was supplied. Avoids hardcoded 4-piece boilerplate by matching actual semantics.
 */
export function inferDistillLabel(
  body: string,
  options?: {
    index?: number
    sectionHint?: string
    usedLabels?: ReadonlySet<string>
  }
): string {
  const text = body.trim()
  const index = options?.index ?? 0
  const used = options?.usedLabels

  // 1. In-progress / empty fallback status
  if (/(?:还在推进中|暂未形成明确结论|还在排查中)/.test(text)) {
    return '进展'
  }
  if (/暂未读取到明确结论/.test(text)) {
    return '现状'
  }

  // 2. Explicit caveat / manual follow-up reminder (guarded against negated "不需要手动")
  if (
    /(?:(?:^|[^不无用])需要手动|(?:^|[^不无用])手动刷新|刷新一下|别忘了|需要留意|留意|注意不要|暂不支持|不支持|限制|重启后才|生效前需|需要重新)/.test(
      text
    )
  ) {
    return '留意'
  }

  // 3. Explicit next step
  if (/(?:下一步|接下来|后续再|后续需要|后续可以|待办|稍后再|等.{1,16}后再|二期再|继续推进)/.test(text)) {
    return '下一步'
  }

  // 4. Root cause / explanation
  if (/(?:原因|根因|是因为|不是.{1,18}而是|由于|之所以|排查发现|定位到|问题出在|导致)/.test(text)) {
    return '原因'
  }

  // 5. Protection / compatibility
  if (/(?:手改|亲手改过|不会.{0,8}覆盖|不被覆盖|保护|自动冻结|冲突提示)/.test(text)) {
    return '保护'
  }
  if (/(?:兼容|不用手动迁移|不需要手动迁移|平滑过渡|旧节点|历史数据)/.test(text)) {
    return '兼容'
  }

  // 6. Unresolved risk warning
  if (/(?:风险|隐患|容易踩坑|可能失败|可能冲突)/.test(text) && !/(?:避免|不会|已解决|根治)/.test(text)) {
    return '风险'
  }

  // 7. Section heading hint (from Markdown structure in local fallback)
  if (options?.sectionHint && VALID_SHORT_LABEL_RE.test(options.sectionHint)) {
    if (index === 0 && options.sectionHint === '改动点' && /(?:结论|决定|不再|统一)/.test(text)) {
      return '结论'
    }
    return options.sectionHint
  }

  const hasScheme =
    /(?:采用|改用|选用|走方案|方案\s*[A-Z0-9一二三]|架构|策略|合在一起|保存.{1,12}归档)/.test(text)
  const hasAdvice = /(?:建议|推荐|不建议|更稳妥|优先考虑)/.test(text)
  const hasChange =
    /(?:已改成|改为|改成|新增了?|支持了?|加上了?|保留了|去掉了|移除|合并|精简|收成|统一收成|统一为|修好了?|修复|根治|改造|升级|热更新|原地更新|自动刷新|实现|落地|补齐|接入)/.test(
      text
    )
  const hasTradeoff = /(?:既.{1,20}又|权衡|取舍|对比|优缺点|利弊|避免.{1,16}保证)/.test(text)
  const hasBackground =
    /(?:原本|此前|背景是|目前现状|当前现状|经过.{1,10}(?:压测|对比|排查|调研)|看了.{1,8}种|评估了.{1,8}种)/.test(
      text
    )

  if (index === 0) {
    if (hasChange && !used?.has('结论') && /(?:不再|已改成|已经|确定|决定|合并|精简|统一)/.test(text)) {
      return '结论'
    }
    if (hasAdvice && hasScheme) return '方案'
    if (hasAdvice) return '建议'
    if (hasScheme) return '方案'
    if (hasChange) return '改动点'
    if (hasBackground) return '背景'
    return '结论'
  }

  if (hasTradeoff) return '取舍'
  if (hasChange) return '改动点'
  if (hasScheme) return '方案'
  if (hasAdvice) return '建议'
  if (hasBackground) return '背景'

  return used?.has('结论') ? '要点' : '结论'
}

/**
 * Formats distilled entries into canonical lines of the form:
 * `1. <2~4字中文短标签>：<大白话结论>`
 * Enforces noise filtering, incomplete-fragment filtering, near-duplicate removal,
 * sequential numbering starting at 1, zero double numbering, and zero double labels.
 * By default imposes NO hard cap on item count or total characters so parents with dozens
 * of descendant changes list every point completely, and never slices mid-sentence across the final output.
 */
export function formatDistilledEntries(
  entries: readonly DistilledEntry[],
  options?: { maxSentences?: number; maxTotalChars?: number; maxBodyChars?: number }
): string {
  const maxSentences = options?.maxSentences ?? Number.POSITIVE_INFINITY
  const maxTotalChars = options?.maxTotalChars ?? Number.POSITIVE_INFINITY
  const maxBodyChars = options?.maxBodyChars ?? Number.POSITIVE_INFINITY

  const accepted: Array<{
    label?: string
    body: string
    sectionHint?: string
    preserve?: boolean
  }> = []
  for (const entry of entries) {
    const cleaned = extractLabeledDistillLine(entry.body)
    const body = cleaned.body
    if (!body) continue
    if (entry.preserve) {
      if (body.length < 4 || isPlaceholderConclusionBody(body)) continue
    } else if (isNoisyDistillSentence(body)) {
      continue
    }
    if (accepted.some((existing) => isNearDuplicateSentence(existing.body, body))) continue

    const explicitLabel =
      (entry.label ? normalizeShortLabel(entry.label) : null) ?? cleaned.label ?? undefined
    accepted.push({
      label: explicitLabel,
      body,
      sectionHint: entry.sectionHint,
      preserve: entry.preserve
    })
    if (accepted.length >= maxSentences) break
  }

  if (accepted.length === 0) return ''

  const finalLines: string[] = []
  const usedLabels = new Set<string>()
  let totalLen = 0

  for (const item of accepted) {
    const idx = finalLines.length
    const label =
      item.label ??
      inferDistillLabel(item.body, {
        index: idx,
        sectionHint: item.sectionHint,
        usedLabels
      })

    // Final safety guard: strip any accidental leading numbering or duplicate label prefix from body
    let safeBody = stripLeadingStructuralPrefixes(item.body)
    if (safeBody.startsWith(`${label}：`) || safeBody.startsWith(`${label}:`)) {
      safeBody = safeBody.slice(label.length + 1).trim()
    }
    safeBody = Number.isFinite(maxBodyChars)
      ? trimSentenceCleanly(safeBody, maxBodyChars)
      : safeBody.trim()
    if (!safeBody || (!item.preserve && isIncompleteDistillFragment(safeBody))) continue
    const normalizedBody = /[。！？!?…]$/.test(safeBody) ? safeBody : `${safeBody}。`
    const formattedLine = `${idx + 1}. ${label}：${normalizedBody}`

    const nextLen = totalLen + (finalLines.length > 0 ? 1 : 0) + formattedLine.length
    if (Number.isFinite(maxTotalChars) && finalLines.length >= 2 && nextLen > maxTotalChars) break

    finalLines.push(formattedLine)
    usedLabels.add(label)
    totalLen = nextLen
  }

  return finalLines.join('\n').trim()
}

/**
 * Cleans a single candidate conclusion sentence by stripping list markers, boilerplate labels,
 * template shells, markdown syntax, and redundant delivery-status clauses.
 */
export function cleanDistillSentence(raw: string): string {
  const { body } = extractLabeledDistillLine(raw)
  return body
}

const CONDITIONAL_ENUM_NO_RESULT_RE =
  /^(?:不管|无论|不论)(?:是)?[^。！？!?]{2,80}[，,、]\s*(?:还是|或者)[^，,。！？!?]{1,36}$/

const CONDITIONAL_LEAD_RE =
  /^(?:不管|无论|不论|哪怕|就算|即使|只要|只有|如果|假如|若是|倘若|虽然|尽管|既然|当|在.{1,20}(?:时|时候|情况下))/

const MAIN_CLAUSE_RESULT_RE =
  /(?:都|就|也|仍|还|才|便|一律|统一|全部|一致|均|保证|确保|不会|不再|改用|改为|采用|自动|已经|完成|支持|实现|生效|遵守|走|落到|触发|返回|输出|产生|导致|需要|直接|会|能|可|应|必须)/

const DANGLING_TAIL_RE =
  /(?:(?:自动|直接|先|再|将|会|能|可以|应该|需要|必须|正在|用来|用于|准备|试图|尝试)去|(?:把|将|向|从|由|让|使|被|并且|而且|或者|以及|因为|所以|但是|不过|如果|只要|虽然|尽管|通过|根据|按照|基于|针对|围绕|用于|用来|正在|将会|能够|试图|尝试|准备))$/

const DANGLING_MODIFIER_DE_RE =
  /^(?:用于|用来|关于|针对|对于|按|按照|基于|通过)[^是]{2,36}的$/

function hasUnbalancedPairs(text: string): boolean {
  const pairs: ReadonlyArray<[string, string]> = [
    ['「', '」'],
    ['『', '』'],
    ['（', '）'],
    ['(', ')'],
    ['【', '】']
  ]
  for (const [open, close] of pairs) {
    let depth = 0
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === open) depth += 1
      else if (text[i] === close) depth -= 1
      if (depth < 0) return true
    }
    if (depth !== 0) return true
  }
  return false
}

/**
 * Returns true if a candidate sentence is an incomplete truncated fragment
 * (e.g. `插件会自动去`, unbalanced quotes/brackets) or a predicateless conditional half-sentence
 * (e.g. `不管是分叉聊完自动沉淀、你手动点『提炼定论』，还是断网走本地兜底。`).
 */
export function isIncompleteDistillFragment(sentence: string): boolean {
  const raw = sentence.trim()
  if (!raw) return true
  const core = raw.replace(/[。.!！?？…]+$/, '').trim()
  if (core.length < 4) return true

  if (hasUnbalancedPairs(core)) return true

  if (DANGLING_TAIL_RE.test(core)) return true
  if (DANGLING_MODIFIER_DE_RE.test(core)) return true

  // Classic "不管是 A、B，还是 C。" with no main-clause predicate after the enumeration
  if (CONDITIONAL_ENUM_NO_RESULT_RE.test(core)) {
    const afterOr = core.slice(Math.max(core.lastIndexOf('还是'), core.lastIndexOf('或者')) + 2)
    if (!/[，,]\s*/.test(afterOr) && !/(?:都会|都将|都能|都走|都按|统一|一律)/.test(afterOr)) {
      return true
    }
  }

  // Standalone condition clause ("当...时。", "如果...。", "只要...。") without a main result clause
  if (CONDITIONAL_LEAD_RE.test(core)) {
    if (/^(?:当|在).{2,36}(?:时|时候|情况下|之前|之后)$/.test(core)) {
      return true
    }
    const commaIdx = core.search(/[，,；;]/)
    if (commaIdx < 0) {
      if (/^(?:不管|无论|不论|如果|假如|若是|倘若|只要|虽然|尽管|既然|哪怕|就算|即使)/.test(core)) {
        return true
      }
    } else {
      const tail = core.slice(commaIdx + 1).trim()
      if (!MAIN_CLAUSE_RESULT_RE.test(tail)) {
        return true
      }
    }
  }

  return false
}

/**
 * Returns true if a cleaned candidate sentence is still process noise, technical meta clutter,
 * empty option-code confirmation, residual Markdown, incomplete fragment, or a bare heading.
 */
export function isNoisyDistillSentence(sentence: string): boolean {
  const s = sentence.trim()
  if (s.length < 4) return true
  if (RESIDUAL_MARKDOWN_LINE_RE.test(s)) return true
  if (PREAMBLE_LINE_RE.test(s)) return true
  if (BARE_PROCESS_SENTENCE_RE.test(s)) return true
  if (BARE_OPTION_CODE_ONLY_SENTENCE_RE.test(s)) return true
  if (BARE_HEADING_QUESTION_RE.test(s)) return true
  if (PROCESS_NOISE_SENTENCE_RE.test(s)) return true
  if (TECH_META_SENTENCE_RE.test(s)) return true
  if (FOOTER_BOILERPLATE_LINE_RE.test(s)) return true
  if (isIncompleteDistillFragment(s)) return true
  return false
}

/**
 * Trims an overly long sentence cleanly at a natural sentence or clause boundary,
 * avoiding mid-word hard slices, unclosed quotes/brackets, or dangling tails.
 */
export function trimSentenceCleanly(sentence: string, maxChars = 96): string {
  const s = sentence.trim()
  if (s.length <= maxChars) return s

  // 1. If a natural sentence ending lands just slightly past maxChars, keep the whole sentence intact
  const gentleOvershoot = Math.min(s.length, maxChars + 12)
  for (let i = maxChars; i < gentleOvershoot; i += 1) {
    if ('。！？!?'.includes(s[i])) {
      return s.slice(0, i + 1).trim()
    }
  }

  const window = s.slice(0, maxChars)
  const minKeep = Math.max(12, Math.floor(maxChars * 0.35))

  // 2. Prefer complete sentence boundaries first, then clause boundaries
  const boundaryGroups: ReadonlyArray<readonly string[]> = [
    ['。', '！', '？', '!', '?', '；', ';'],
    ['，', ',', '——', '：', '、']
  ]
  for (const seps of boundaryGroups) {
    let bestCut = -1
    for (const sep of seps) {
      let searchFrom = window.length - 1
      while (searchFrom >= minKeep) {
        const idx = window.lastIndexOf(sep, searchFrom)
        if (idx < minKeep) break
        const candidate = window.slice(0, idx).replace(/[，,；;—\-：:、]+$/, '').trim()
        if (
          candidate.length >= 10 &&
          !hasUnbalancedPairs(candidate) &&
          !isIncompleteDistillFragment(candidate)
        ) {
          if (idx > bestCut) bestCut = idx
          break
        }
        searchFrom = idx - 1
      }
    }
    if (bestCut > 0) {
      const trimmed = window.slice(0, bestCut).replace(/[，,；;—\-：:、]+$/, '').trim()
      return /[。！？!?]$/.test(trimmed) ? trimmed : `${trimmed}。`
    }
  }

  // 3. Last-resort safe trim: backtrack off unclosed brackets/quotes and dangling tail tokens
  let safeEnd = maxChars - 1
  while (safeEnd > minKeep) {
    const candidate = s.slice(0, safeEnd).replace(/[，,；;—\-：:、\s]+$/, '').trim()
    if (!hasUnbalancedPairs(candidate) && !DANGLING_TAIL_RE.test(candidate)) {
      return `${candidate}…`
    }
    safeEnd -= 1
  }
  return `${s.slice(0, maxChars - 1).trimEnd()}…`
}

const DEDUP_PUNCT_RE = /[\s，,。.！!？?；;：:「」『』""''（）()【】\[\]\-—·、]/g

function normalizeForDedup(text: string): string {
  return text.replace(DEDUP_PUNCT_RE, '').toLowerCase()
}

function toBigrams(text: string): Set<string> {
  const normalized = normalizeForDedup(text)
  const grams = new Set<string>()
  for (let i = 0; i < normalized.length - 1; i += 1) {
    grams.add(normalized.slice(i, i + 2))
  }
  return grams
}

function extractQuotedTerms(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(/「([^」]{2,14})」/g)) {
    const term = normalizeForDedup(m[1])
    if (term.length >= 2) out.add(term)
  }
  return out
}

export function extractLeadingNodeScope(text: string): string | null {
  const s = text.trim()
  const startOffset = s.startsWith('已否决') ? 3 : 0
  const open = s[startOffset]
  if (open !== '「' && open !== '【') return null
  const close = open === '「' ? '」' : '】'
  let depth = 0
  for (let i = startOffset; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === open) {
      depth += 1
    } else if (ch === close) {
      depth -= 1
      if (depth === 0) {
        const inner = s.slice(startOffset + 1, i).trim().toLowerCase()
        return inner || null
      }
    }
  }
  return null
}

function extractDigitSignature(text: string): string {
  const matches = text.match(/\d+/g)
  return matches ? matches.join('|') : ''
}

export function isNearDuplicateSentence(a: string, b: string): boolean {
  const normA = normalizeForDedup(a)
  const normB = normalizeForDedup(b)
  if (!normA || !normB) return false
  if (normA === normB) return true

  // Two entries scoped to different node titles (e.g. 「登录页」... vs 「注册页」...) are distinct nodes
  const scopeA = extractLeadingNodeScope(a)
  const scopeB = extractLeadingNodeScope(b)
  if (scopeA && scopeB && scopeA !== scopeB) return false

  // Distinct numeric identifiers (e.g. 模块1 vs 模块2, 步骤1 vs 步骤2) should not collide as duplicates
  const digitsA = extractDigitSignature(a)
  const digitsB = extractDigitSignature(b)
  if (digitsA && digitsB && digitsA !== digitsB) return false

  if (
    Math.min(normA.length, normB.length) >= 8 &&
    (normA.includes(normB) || normB.includes(normA))
  ) {
    return true
  }

  const gA = toBigrams(a)
  const gB = toBigrams(b)
  if (gA.size < 4 || gB.size < 4) return false
  let overlap = 0
  for (const g of gA) {
    if (gB.has(g)) overlap += 1
  }
  const union = gA.size + gB.size - overlap
  if (union <= 0) return false
  const jaccard = overlap / union
  if (jaccard >= 0.78) return true
  if (overlap >= 6 && jaccard >= 0.55) {
    const qA = extractQuotedTerms(a)
    if (qA.size > 0) {
      const qB = extractQuotedTerms(b)
      for (const q of qA) {
        if (qB.has(q)) return true
      }
    }
  }
  return false
}

const STRONG_NEGATION_REPLACE_RE =
  /(?:替代|取代|推翻|不再(?:使用|采用|用|走|保留|支持|需要)|弃用|废弃|撤销|取消(?:原|之前)?|替换(?:原|掉)|移除(?:原|之前)?|去掉(?:原|之前)?|回退为|改为不再)/

const REVISION_UPDATE_CUE_RE =
  /(?:改用|改为|改成|已改成|替换为|调整为|更新为|升级为|切换为|换成|已修正为|改为采用|重改为|统一为|统一改成|最终改为|最终定为|最终采用|收紧为|放宽为|延长为|缩短为|扩大为|缩小为|调回|调至|改回|默认改为|定为)/

const FINAL_VERSION_CUE_RE =
  /(?:最终|定稿|最新方案|统一收口|最终版|定为|改用|改为|改成|已改成|调整为|替换为|切换为)/

const GENERIC_LEADING_PREFIX_RE =
  /^(?:第[一二三四五六七八九十\d]+[版轮次]|v\d+|首期|初期|前期|早期|此前|之前|原本|新版|最新|最终|推荐|建议|决定|确定|核心|目前|现在|当前|后续|以后|需要|应该|可以|优先|统一|采用|使用|改用|改为|改成|新增|补充|保留|已|已经|关于|针对)+/i

const ENTITY_ORDINAL_RE =
  /(?:第\s*\d+\s*(?:个|项|组|条|层|步|阶段|模块|子项|子模块|分支|分叉|节点|入口|通道|方案|选项|规则)|(?:模块|子项|子模块|步骤|阶段|分支|分叉|节点|入口|通道|规则|选项|接口|任务|队列|端口)\s*\d+)/g

function extractEntityOrdinalSignature(text: string): string {
  const matches = text.match(ENTITY_ORDINAL_RE)
  if (!matches || matches.length === 0) return ''
  return matches.map((m) => m.replace(/\s+/g, '')).join('|')
}

function hasDistinctEntityOrdinals(a: string, b: string): boolean {
  const ordA = extractEntityOrdinalSignature(a)
  const ordB = extractEntityOrdinalSignature(b)
  return Boolean(ordA && ordB && ordA !== ordB)
}

function commonPrefixLen(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let i = 0
  while (i < limit && a[i] === b[i]) i += 1
  return i
}

const GENERIC_STOP_BIGRAMS = new Set([
  '采用',
  '使用',
  '改用',
  '改为',
  '改成',
  '方案',
  '结论',
  '定论',
  '建议',
  '推荐',
  '支持',
  '需要',
  '已经',
  '可以',
  '避免',
  '保证',
  '通过',
  '用于',
  '作为',
  '进行',
  '统一',
  '保留',
  '新增',
  '目前',
  '现在',
  '以后',
  '问题',
  '系统',
  '功能',
  '模块',
  '内容',
  '方式',
  '处理',
  '实现',
  '落地',
  '优化',
  '提升',
  '成本',
  '风险',
  '需求',
  '最终',
  '最新',
  '调整',
  '升级'
])

const GENERIC_ASCII_STOP_TOKENS = new Set([
  'ok',
  'id',
  'ai',
  'ui',
  'ux',
  'pr',
  'v1',
  'v2',
  'v3',
  'v4',
  'no',
  'to',
  'in',
  'on',
  'of',
  'or',
  'is',
  'by'
])

function extractDistinctiveAsciiTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  for (const m of text.toLowerCase().matchAll(/\b[a-z][a-z0-9._-]{1,}\b/g)) {
    const token = m[0].replace(/[._-]+$/, '')
    if (token.length >= 2 && !GENERIC_ASCII_STOP_TOKENS.has(token)) {
      tokens.add(token)
    }
  }
  return tokens
}

function extractCjkNonGenericBigrams(text: string): Set<string> {
  const cjk = text.replace(/[^\u4e00-\u9fff]/g, '')
  const grams = new Set<string>()
  for (let i = 0; i < cjk.length - 1; i += 1) {
    const g = cjk.slice(i, i + 2)
    if (!GENERIC_STOP_BIGRAMS.has(g)) {
      grams.add(g)
    }
  }
  return grams
}

/**
 * Returns true when `incoming` revises, replaces, iterates on, or overturns `historical`
 * on the same subject/feature so multi-turn single-node distillation truly consolidates
 * V1 -> V2 -> V3 into the final version while preserving unrelated independent earlier points.
 */
export function isSupersededHistoricalEntry(
  historical: Pick<DistilledEntry, 'body'>,
  incoming: Pick<DistilledEntry, 'body'>
): boolean {
  const histBody = historical.body.trim()
  const incBody = incoming.body.trim()
  if (!histBody || !incBody) return false

  // Two entries explicitly scoped to different child node titles are separate topics
  const scopeHist = extractLeadingNodeScope(histBody)
  const scopeInc = extractLeadingNodeScope(incBody)
  if (scopeHist && scopeInc && scopeHist !== scopeInc) return false

  // Parallel numbered entities (e.g. 模块1 vs 模块2, 第1组 vs 第2组) are distinct items, never revisions of each other
  if (hasDistinctEntityOrdinals(histBody, incBody)) return false

  const hasStrongNegation = STRONG_NEGATION_REPLACE_RE.test(incBody)
  const hasRevisionCue = hasStrongNegation || REVISION_UPDATE_CUE_RE.test(incBody)
  const hasFinalCue = hasRevisionCue || FINAL_VERSION_CUE_RE.test(incBody)

  const histTokens = extractDistinctiveAsciiTokens(histBody)
  const incTokens = extractDistinctiveAsciiTokens(incBody)
  let sharedAsciiCount = 0
  for (const t of histTokens) {
    if (incTokens.has(t)) sharedAsciiCount += 1
  }

  const histQuoted = extractQuotedTerms(histBody)
  const incQuoted = extractQuotedTerms(incBody)
  let sharedQuotedCount = 0
  for (const q of histQuoted) {
    if (incQuoted.has(q)) sharedQuotedCount += 1
  }

  const leadHist = normalizeForDedup(histBody).replace(GENERIC_LEADING_PREFIX_RE, '')
  const leadInc = normalizeForDedup(incBody).replace(GENERIC_LEADING_PREFIX_RE, '')
  const sharedLeadLen = commonPrefixLen(leadHist, leadInc)

  const histCjk = extractCjkNonGenericBigrams(histBody)
  const incCjk = extractCjkNonGenericBigrams(incBody)
  let sharedCjkCount = 0
  for (const g of histCjk) {
    if (incCjk.has(g)) sharedCjkCount += 1
  }
  const sharedTopicUnits = sharedCjkCount + sharedAsciiCount + sharedQuotedCount

  // 1. Explicit replacement / negation / revision cues
  if (hasRevisionCue) {
    if (hasStrongNegation && (sharedAsciiCount > 0 || sharedQuotedCount > 0 || sharedCjkCount >= 2)) {
      return true
    }
    if (sharedLeadLen >= 3) {
      return true
    }
    if (sharedQuotedCount > 0 && (sharedCjkCount >= 1 || sharedAsciiCount >= 1)) {
      return true
    }
    if (sharedAsciiCount >= 1 && sharedCjkCount >= 1) {
      return true
    }
    if (sharedTopicUnits >= 3) {
      return true
    }
    if (sharedCjkCount >= 2 && sharedLeadLen >= 2) {
      return true
    }
  }

  // 2. Same concrete leading subject across iterative versions even without explicit "改为" verbs
  //    (e.g. "缓存策略采用本地内存 LRU" -> "缓存策略使用 Redis 分布式集群",
  //          "单节点提炼最多保留 10 条" -> "单节点提炼严格控制在 2～3 条")
  if (sharedLeadLen >= 4) {
    return true
  }

  // 3. Same-skeleton numeric/parameter iteration (e.g. TTL 5分钟 -> 15分钟 -> 30分钟, 超时 5秒 -> 60秒)
  const digitsHist = extractDigitSignature(histBody)
  const digitsInc = extractDigitSignature(incBody)
  if (digitsHist && digitsInc && digitsHist !== digitsInc && sharedCjkCount >= 3) {
    const skelHist = toBigrams(histBody.replace(/\d+(?:\.\d+)?/g, '#'))
    const skelInc = toBigrams(incBody.replace(/\d+(?:\.\d+)?/g, '#'))
    let skelOverlap = 0
    for (const g of skelHist) {
      if (skelInc.has(g)) skelOverlap += 1
    }
    const skelUnion = skelHist.size + skelInc.size - skelOverlap
    if (skelUnion > 0 && skelOverlap / skelUnion >= 0.45) {
      return true
    }
  }

  // 4. Explicit final-version phrasing overriding an earlier statement on the same topic
  if (hasFinalCue && (sharedLeadLen >= 3 || sharedTopicUnits >= 3)) {
    return true
  }

  return false
}

function parseRawDistilledEntries(
  raw: string,
  maxBodyChars = Number.POSITIVE_INFINITY
): DistilledEntry[] {
  const stripped = expandInlineMarkdownBoundaries(raw)
    .replace(/^```[^\n]*\n?/gm, '')
    .replace(/\n?```$/gm, '')
    .trim()
  if (!stripped) return []

  const rawLines = stripped
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-*_]{3,}$/.test(line))

  const entries: DistilledEntry[] = []
  let sectionHint: string | undefined

  for (const rawLine of rawLines) {
    if (PREAMBLE_LINE_RE.test(rawLine)) continue
    if (FOOTER_BOILERPLATE_LINE_RE.test(rawLine)) continue

    // Treat Markdown section headings as label hints instead of leaking them into output bodies
    if (/^#{1,6}\s+/.test(rawLine)) {
      const headingBody = rawLine.replace(/^#{1,6}\s+/, '').trim()
      if (!/[：:]\s*.{6,}/.test(headingBody)) {
        sectionHint = inferSectionLabelHint(rawLine) ?? sectionHint
        continue
      }
    }

    const extracted = extractLabeledDistillLine(rawLine)
    if (!extracted.body) continue

    // Only split overly long unlabelled prose paragraphs (or very long >200 char labeled lines)
    // so well-formed labeled single-item lines stay intact 1-for-1.
    const splitThreshold = Number.isFinite(maxBodyChars)
      ? extracted.label
        ? maxBodyChars
        : Math.max(64, maxBodyChars - 12)
      : extracted.label
        ? 200
        : 88
    const rawParts =
      extracted.body.length > splitThreshold
        ? extracted.body
            .split(/(?<=[。！？!?])/)
            .map((p) => p.trim())
            .filter((p) => p.length >= 4)
        : [extracted.body]

    if (rawParts.length <= 1) {
      entries.push({ label: extracted.label, body: extracted.body, sectionHint })
    } else {
      rawParts.forEach((part, idx) => {
        if (idx === 0) {
          entries.push({ label: extracted.label, body: part, sectionHint })
        } else {
          const sub = extractLabeledDistillLine(part)
          if (sub.body) {
            entries.push({ label: sub.label, body: sub.body, sectionHint })
          }
        }
      })
    }
  }

  return entries
}

/**
 * Parses a node's existing historical `conclusion` into preserved `DistilledEntry` items.
 * Gently preserves user-written historical conclusions while stripping code fences,
 * preambles, near-duplicates, empty option codes, and in-progress fallback placeholders.
 */
export function parseHistoricalDistillEntries(previousConclusion?: string): DistilledEntry[] {
  if (!previousConclusion || !previousConclusion.trim()) return []

  const stripped = expandInlineMarkdownBoundaries(previousConclusion)
    .replace(/^```[^\n]*\n?/gm, '')
    .replace(/\n?```$/gm, '')
    .trim()
  if (!stripped) return []

  const rawLines = stripped
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-*_]{3,}$/.test(line))

  const entries: DistilledEntry[] = []
  for (const rawLine of rawLines) {
    if (PREAMBLE_LINE_RE.test(rawLine)) continue
    if (FOOTER_BOILERPLATE_LINE_RE.test(rawLine)) continue
    if (BARE_PROCESS_SENTENCE_RE.test(rawLine)) continue
    if (/^#{1,6}\s+/.test(rawLine)) {
      const headingBody = rawLine.replace(/^#{1,6}\s+/, '').trim()
      if (!/[：:]\s*.{6,}/.test(headingBody)) continue
    }

    const extracted = extractLabeledDistillLine(rawLine)
    if (!extracted.body || extracted.body.length < 4) continue
    if (isPlaceholderConclusionBody(extracted.body)) continue

    const parts =
      !extracted.label && extracted.body.length > 96
        ? extracted.body
            .split(/(?<=[。！？!?])/)
            .map((p) => p.trim())
            .filter((p) => p.length >= 4 && !isPlaceholderConclusionBody(p))
        : [extracted.body]

    for (let idx = 0; idx < parts.length; idx += 1) {
      const part = parts[idx]
      const sub =
        idx === 0 && extracted.label
          ? { label: extracted.label, body: part }
          : extractLabeledDistillLine(part)
      if (!sub.body || sub.body.length < 4 || isPlaceholderConclusionBody(sub.body)) continue
      if (entries.some((e) => isNearDuplicateSentence(e.body, sub.body))) continue
      entries.push({
        label: idx === 0 ? extracted.label ?? sub.label : sub.label,
        body: sub.body,
        preserve: true
      })
    }
  }

  return entries
}

/**
 * Folds an ordered (oldest -> newest) list of single-node entries in place so that whenever
 * a later entry revises, supersedes, or duplicates earlier entries on the same topic, the
 * superseded intermediate versions are eliminated while unrelated earlier points stay intact.
 */
export function consolidateSingleNodeEntries(entries: readonly DistilledEntry[]): DistilledEntry[] {
  const out: DistilledEntry[] = []
  for (const item of entries) {
    const body = item.body.trim()
    if (!body) continue
    let firstReplacedIdx = -1
    const kept: DistilledEntry[] = []
    for (let i = 0; i < out.length; i += 1) {
      const prev = out[i]
      if (
        isNearDuplicateSentence(prev.body, body) ||
        isSupersededHistoricalEntry(prev, item)
      ) {
        if (firstReplacedIdx < 0) firstReplacedIdx = kept.length
        continue
      }
      kept.push(prev)
    }
    if (firstReplacedIdx >= 0) {
      kept.splice(firstReplacedIdx, 0, item)
    } else {
      kept.push(item)
    }
    out.length = 0
    out.push(...kept)
  }
  return out
}

const SINGLE_NODE_SECONDARY_LABELS = new Set(['背景', '现状', '留意', '下一步', '进展'])
const SINGLE_NODE_FRAMING_LEAD_RE =
  /^(?:经过.{1,10}(?:压测|对比|排查|调研|分析)|之前|原本|此前|目前现状|下面|具体如下|本次主要|这里有|我们看了)/

function isSecondarySingleNodeEntry(entry: DistilledEntry): boolean {
  const tag = entry.label ?? entry.sectionHint
  if (tag && SINGLE_NODE_SECONDARY_LABELS.has(tag)) return true
  if (!tag && SINGLE_NODE_FRAMING_LEAD_RE.test(entry.body.trim())) return true
  return false
}

/**
 * Splits a single-node conclusion into independent semantic clauses on top-level
 * sentence/semicolon boundaries (`；`, `;`, `。`, `！`, `？`, `!`, `?`) while strictly
 * respecting nested brackets/quotes (`「」『』（）()【】`) and never producing fragments.
 */
function splitClausesRespectingPairs(text: string): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []

  const openToClose: Record<string, string> = {
    '「': '」',
    '『': '』',
    '（': '）',
    '(': ')',
    '【': '】'
  }
  const closeSet = new Set(Object.values(openToClose))
  const sepSet = new Set(['；', ';', '。', '！', '？', '!', '?'])

  const rawSegments: string[] = []
  const stack: string[] = []
  let start = 0

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (openToClose[ch]) {
      stack.push(openToClose[ch])
    } else if (closeSet.has(ch) && stack.length > 0 && stack[stack.length - 1] === ch) {
      stack.pop()
    } else if (stack.length === 0 && sepSet.has(ch)) {
      const piece = trimmed.slice(start, i + 1).trim()
      if (piece) rawSegments.push(piece)
      start = i + 1
    }
  }
  if (start < trimmed.length) {
    const tail = trimmed.slice(start).trim()
    if (tail) rawSegments.push(tail)
  }

  if (rawSegments.length <= 1) return [trimmed]

  const cleanedSegments: string[] = []
  for (const seg of rawSegments) {
    const core = seg.replace(/[。.；;，,]+$/, '').trim()
    if (core.length < 6 || hasUnbalancedPairs(core) || isIncompleteDistillFragment(core)) {
      return [trimmed]
    }
    cleanedSegments.push(seg)
  }
  return cleanedSegments
}

function expandSingleNodeEntries(entries: readonly DistilledEntry[]): DistilledEntry[] {
  const expanded: DistilledEntry[] = []
  for (const entry of entries) {
    const body = entry.body.trim()
    if (!body) continue
    if (extractLeadingNodeScope(body)) {
      expanded.push(entry)
      continue
    }
    const clauses = splitClausesRespectingPairs(body)
    if (clauses.length <= 1) {
      expanded.push(entry)
      continue
    }
    for (let i = 0; i < clauses.length; i += 1) {
      const sub = extractLabeledDistillLine(clauses[i])
      const clauseBody = sub.body || clauses[i].trim()
      if (!clauseBody || clauseBody.length < 4) continue
      expanded.push({
        label: i === 0 ? entry.label ?? sub.label : sub.label ?? entry.label,
        body: clauseBody,
        sectionHint: entry.sectionHint,
        preserve: entry.preserve
      })
    }
  }
  return expanded
}

function isHistoricalClauseCoveredByIncoming(
  histBody: string,
  fullIncomingText: string
): boolean {
  const histAscii = extractDistinctiveAsciiTokens(histBody)
  const histQuoted = extractQuotedTerms(histBody)
  const histCjk = extractCjkNonGenericBigrams(histBody)
  const totalUnits = histAscii.size + histQuoted.size + histCjk.size
  if (totalUnits < 2) return false

  const incLower = fullIncomingText.toLowerCase()
  const incAscii = extractDistinctiveAsciiTokens(fullIncomingText)
  const incQuoted = extractQuotedTerms(fullIncomingText)
  const incCjk = extractCjkNonGenericBigrams(fullIncomingText)

  let matchedAscii = 0
  for (const token of histAscii) {
    if (incAscii.has(token) || incLower.includes(token)) matchedAscii += 1
  }
  let matchedQuoted = 0
  for (const term of histQuoted) {
    if (incQuoted.has(term) || normalizeForDedup(fullIncomingText).includes(term)) {
      matchedQuoted += 1
    }
  }
  let matchedCjk = 0
  for (const gram of histCjk) {
    if (incCjk.has(gram)) matchedCjk += 1
  }

  const matchedUnits = matchedAscii + matchedQuoted + matchedCjk
  return (
    matchedUnits / totalUnits >= 0.55 &&
    (matchedAscii >= 1 || matchedQuoted >= 1 || matchedCjk >= 2)
  )
}

function stripClauseEndPunct(clause: string): string {
  return clause
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[。.；;，,]+$/, '')
    .trim()
}

function ensureSingleSentenceEndPunct(text: string): string {
  const clean = text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return /[。！？!?…]$/.test(clean) ? clean : `${clean}。`
}

/**
 * Formats single-node (leaf / standalone child) entries into STRICTLY 1 clean, plain-language,
 * single-line conclusion with NO numbering prefix (`1. `), NO label prefix (`结论：`), and NO newlines.
 * - Filters process/meta noise, incomplete fragments, duplicates, and superseded intermediate versions.
 * - In `fresh` mode, drops secondary framing/caveat clutter (`背景`/`现状`/`留意`/`下一步`) when
 *   substantive core points exist, and keeps 1 concise statement (at most 2 short complementary core
 *   clauses joined by `；` within budget, never turning verbose lists into bloated paragraphs).
 * - In `merged` mode, fuses retained uncontradicted historical cores with new/updated cores into
 *   strictly 1 concise line within `maxTotalChars` (default 120 chars).
 */
export function formatSingleNodeConclusion(
  entries: readonly DistilledEntry[],
  options?: {
    mode?: 'fresh' | 'merged'
    maxTotalChars?: number
    maxClauses?: number
  }
): string {
  const mode = options?.mode ?? 'fresh'
  const maxTotalChars =
    options?.maxTotalChars ??
    (mode === 'merged' ? MAX_SINGLE_NODE_MERGED_CHARS : MAX_SINGLE_NODE_FRESH_CHARS)
  const maxClauses = Math.max(1, options?.maxClauses ?? MAX_SINGLE_NODE_CLAUSES)

  const sanitized: DistilledEntry[] = []
  for (const entry of entries) {
    const cleaned = extractLabeledDistillLine(entry.body)
    let body = stripLeadingStructuralPrefixes(cleaned.body)
    const explicitLabel =
      (entry.label ? normalizeShortLabel(entry.label) : null) ?? cleaned.label ?? undefined
    if (explicitLabel && (body.startsWith(`${explicitLabel}：`) || body.startsWith(`${explicitLabel}:`))) {
      body = body.slice(explicitLabel.length + 1).trim()
    }
    if (!body) continue
    if (entry.preserve) {
      if (body.length < 4 || isPlaceholderConclusionBody(body)) continue
    } else if (isNoisyDistillSentence(body) || isPlaceholderConclusionBody(body)) {
      continue
    }
    if (sanitized.some((existing) => isNearDuplicateSentence(existing.body, body))) continue
    sanitized.push({
      label: explicitLabel,
      body,
      sectionHint: entry.sectionHint,
      preserve: entry.preserve
    })
  }

  if (sanitized.length === 0) return ''

  const consolidated = consolidateSingleNodeEntries(sanitized)
  if (consolidated.length === 0) return ''

  // Drop secondary framing/caveat clutter in fresh mode when substantive core points exist;
  // in merged mode, callers already prioritized core entries over secondary caveats.
  const coreOnly = consolidated.filter((e) => !isSecondarySingleNodeEntry(e))
  const candidates: DistilledEntry[] =
    mode === 'fresh' && coreOnly.length > 0 ? coreOnly : consolidated

  // Verbose multi-item lists (> 4 clean core points) in fresh mode collapse straight to the single sharpest core statement
  const isVerboseFreshList = mode === 'fresh' && candidates.length > 4
  const effectiveMaxClauses = isVerboseFreshList ? 1 : maxClauses

  const picked: string[] = []
  let usedChars = 0

  for (const item of candidates) {
    if (picked.length >= effectiveMaxClauses) break
    const rawClause = stripClauseEndPunct(item.body)
    if (!rawClause || (!item.preserve && isIncompleteDistillFragment(rawClause))) continue

    if (picked.length === 0) {
      if (rawClause.length + 1 <= maxTotalChars) {
        picked.push(rawClause)
        usedChars = rawClause.length
      } else {
        const trimmed = stripClauseEndPunct(trimSentenceCleanly(item.body, maxTotalChars))
        const safeFirst =
          trimmed && (item.preserve || !isIncompleteDistillFragment(trimmed)) ? trimmed : rawClause
        picked.push(safeFirst)
        usedChars = safeFirst.length
        break
      }
      continue
    }

    const sepLen = 1 // '；'
    const projected = usedChars + sepLen + rawClause.length + 1 // +1 for trailing '。'
    if (projected <= maxTotalChars) {
      picked.push(rawClause)
      usedChars += sepLen + rawClause.length
      continue
    }

    // In merged mode, gently tighten an overly long extra clause at a clean boundary if room allows
    if (mode === 'merged') {
      const remaining = maxTotalChars - usedChars - sepLen - 1
      if (remaining >= 22) {
        const tightened = stripClauseEndPunct(trimSentenceCleanly(item.body, remaining))
        if (
          tightened.length >= 10 &&
          tightened.length <= remaining &&
          (item.preserve || !isIncompleteDistillFragment(tightened))
        ) {
          picked.push(tightened)
          usedChars += sepLen + tightened.length
        }
      }
    }
  }

  if (picked.length === 0) {
    const fallback = stripClauseEndPunct(trimSentenceCleanly(candidates[0].body, maxTotalChars))
    return ensureSingleSentenceEndPunct(fallback || candidates[0].body)
  }

  return ensureSingleSentenceEndPunct(picked.join('；'))
}

/**
 * Normalizes raw LLM output for a single/leaf node into STRICTLY 1 clean plain-language line
 * (no numbering prefix, no label prefix, no newlines, no process/meta noise, no secondary clutter).
 */
export function normalizeSingleNodeConclusion(
  raw: string,
  options?: {
    mode?: 'fresh' | 'merged'
    maxTotalChars?: number
    maxClauses?: number
  }
): string {
  const parsed = parseRawDistilledEntries(raw, Number.POSITIVE_INFINITY)
  if (parsed.length === 0) return ''
  const expanded = expandSingleNodeEntries(parsed)
  return formatSingleNodeConclusion(expanded, options)
}

/**
 * Incrementally merges `incoming` (raw LLM text or structured heuristic entries) onto a node's
 * existing `previousConclusion`:
 * - When `unlimited === true` (parent subtree rollup mode): preserves multi-line 1-to-1 numbered
 *   labeled format (`1. <标签>：「节点标题」……`) with zero hard cap.
 * - When `unlimited !== true` (single leaf/standalone node mode):
 *   - Truly consolidates multi-turn iterations (V1 -> V2 -> V3) at clause granularity so a newer
 *     incoming point replaces ALL historical clauses it supersedes while keeping uncontradicted
 *     independent historical cores (including user-written entries);
 *   - Recognizes when AI already synthesized/rephrased a historical core into its concise output so
 *     the old phrasing is never duplicated back;
 *   - Always converges the final output to STRICTLY 1 concise plain-language line (no numbering/label
 *     prefixes, no newlines, strictly idempotent across repeated triggers).
 */
export function mergeDistilledConclusions(
  previousConclusion: string | undefined,
  incoming: string | readonly DistilledEntry[],
  options?: {
    preferIncomingOnMatch?: boolean
    unlimited?: boolean
    replaceSameScopeInPlace?: boolean
    isHistoricalSupersededByConversation?: (hist: DistilledEntry) => boolean
    maxSentences?: number
    maxTotalChars?: number
    maxBodyChars?: number
  }
): string {
  const isUnlimited = options?.unlimited === true
  const replaceSameScope = options?.replaceSameScopeInPlace ?? isUnlimited
  const rawHistoricalEntries = parseHistoricalDistillEntries(previousConclusion)
  const historicalEntries = isUnlimited
    ? rawHistoricalEntries
    : consolidateSingleNodeEntries(expandSingleNodeEntries(rawHistoricalEntries))
  const rawIncomingEntries =
    typeof incoming === 'string'
      ? parseRawDistilledEntries(
          incoming,
          isUnlimited ? Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY
        )
      : [...incoming]

  const sanitizedIncoming: DistilledEntry[] = []
  const seenIncomingScopes = new Set<string>()
  const expandedRawIncoming = isUnlimited
    ? rawIncomingEntries
    : expandSingleNodeEntries(rawIncomingEntries)
  for (const item of expandedRawIncoming) {
    const cleaned = extractLabeledDistillLine(item.body)
    const body = cleaned.body
    if (!body || isNoisyDistillSentence(body) || isPlaceholderConclusionBody(body)) continue
    if (sanitizedIncoming.some((existing) => isNearDuplicateSentence(existing.body, body))) {
      continue
    }
    if (replaceSameScope) {
      const incScope = extractLeadingNodeScope(body)
      if (incScope) {
        if (seenIncomingScopes.has(incScope)) continue
        seenIncomingScopes.add(incScope)
      }
    }
    const explicitLabel =
      (item.label ? normalizeShortLabel(item.label) : null) ?? cleaned.label ?? undefined
    sanitizedIncoming.push({
      label: explicitLabel,
      body,
      sectionHint: item.sectionHint
    })
  }
  const cleanIncomingEntries = isUnlimited
    ? sanitizedIncoming
    : consolidateSingleNodeEntries(sanitizedIncoming)

  // Fresh first-version mode when no substantive historical conclusions exist
  if (historicalEntries.length === 0) {
    if (!isUnlimited) {
      return formatSingleNodeConclusion(cleanIncomingEntries, {
        mode: 'fresh',
        maxTotalChars: options?.maxTotalChars ?? MAX_SINGLE_NODE_FRESH_CHARS
      })
    }
    return formatDistilledEntries(cleanIncomingEntries, {
      maxSentences: options?.maxSentences ?? Number.POSITIVE_INFINITY,
      maxTotalChars: options?.maxTotalChars ?? Number.POSITIVE_INFINITY,
      maxBodyChars: options?.maxBodyChars ?? Number.POSITIVE_INFINITY
    })
  }

  const effectiveMaxSentences = isUnlimited
    ? options?.maxSentences ?? Number.POSITIVE_INFINITY
    : MAX_SINGLE_NODE_CLAUSES
  const effectiveMaxTotalChars = isUnlimited
    ? options?.maxTotalChars ?? Number.POSITIVE_INFINITY
    : options?.maxTotalChars ?? MAX_SINGLE_NODE_MERGED_CHARS
  const effectiveMaxBodyChars = isUnlimited
    ? options?.maxBodyChars ?? Number.POSITIVE_INFINITY
    : options?.maxBodyChars ?? MAX_MERGED_DISTILL_BODY_CHARS

  // No substantive new points (e.g. latest turn only had process noise) -> preserve history intact
  if (cleanIncomingEntries.length === 0) {
    if (!isUnlimited) {
      return formatSingleNodeConclusion(historicalEntries, {
        mode: 'merged',
        maxTotalChars: effectiveMaxTotalChars,
        maxClauses: MAX_SINGLE_NODE_CLAUSES
      })
    }
    return formatDistilledEntries(historicalEntries, {
      maxSentences: effectiveMaxSentences,
      maxTotalChars: effectiveMaxTotalChars,
      maxBodyChars: effectiveMaxBodyChars
    })
  }

  const preferIncoming = options?.preferIncomingOnMatch ?? true
  const fullIncomingText = !isUnlimited
    ? cleanIncomingEntries.map((e) => e.body).join('；')
    : ''
  const consumedIncoming = new Set<number>()
  const emittedIncoming = new Set<number>()
  interface TaggedMergedEntry {
    entry: DistilledEntry
    kind: 'matched' | 'unmatched_hist' | 'new_inc'
  }
  const taggedMerged: TaggedMergedEntry[] = []
  let matchedOrUpdatedCount = 0

  for (const hist of historicalEntries) {
    // 1. Check near-duplicate match against all incoming entries
    let dupIdx = -1
    for (let i = 0; i < cleanIncomingEntries.length; i += 1) {
      if (isNearDuplicateSentence(hist.body, cleanIncomingEntries[i].body)) {
        dupIdx = i
        break
      }
    }
    if (dupIdx >= 0) {
      const matchedInc = cleanIncomingEntries[dupIdx]
      consumedIncoming.add(dupIdx)
      matchedOrUpdatedCount += 1
      if (preferIncoming) {
        if (!emittedIncoming.has(dupIdx)) {
          emittedIncoming.add(dupIdx)
          taggedMerged.push({
            kind: 'matched',
            entry: {
              label: matchedInc.label ?? hist.label,
              body: matchedInc.body,
              sectionHint: matchedInc.sectionHint ?? hist.sectionHint
            }
          })
        }
      } else if (!emittedIncoming.has(dupIdx)) {
        emittedIncoming.add(dupIdx)
        taggedMerged.push({ kind: 'matched', entry: hist })
      }
      continue
    }

    // 2. Same leaf-node identity match (`「节点标题」`): collapse ALL legacy duplicates for this scope into 1 entry
    if (replaceSameScope) {
      const histScope = extractLeadingNodeScope(hist.body)
      if (histScope) {
        let sameScopeIdx = -1
        for (let i = 0; i < cleanIncomingEntries.length; i += 1) {
          const incScope = extractLeadingNodeScope(cleanIncomingEntries[i].body)
          if (incScope && incScope === histScope) {
            sameScopeIdx = i
            break
          }
        }
        if (sameScopeIdx >= 0) {
          consumedIncoming.add(sameScopeIdx)
          matchedOrUpdatedCount += 1
          if (!emittedIncoming.has(sameScopeIdx)) {
            emittedIncoming.add(sameScopeIdx)
            const replacement = cleanIncomingEntries[sameScopeIdx]
            taggedMerged.push({
              kind: 'matched',
              entry: {
                label: replacement.label ?? hist.label,
                body: replacement.body,
                sectionHint: replacement.sectionHint ?? hist.sectionHint
              }
            })
          }
          continue
        }
      }
    }

    // 3. Evolution / supersede match: a newer incoming entry eliminates ALL stale versions (V1, V2 -> V3)
    let supersedeIdx = -1
    for (let i = 0; i < cleanIncomingEntries.length; i += 1) {
      if (isSupersededHistoricalEntry(hist, cleanIncomingEntries[i])) {
        supersedeIdx = i
        break
      }
    }
    if (supersedeIdx >= 0) {
      consumedIncoming.add(supersedeIdx)
      matchedOrUpdatedCount += 1
      if (!emittedIncoming.has(supersedeIdx)) {
        emittedIncoming.add(supersedeIdx)
        const replacement = cleanIncomingEntries[supersedeIdx]
        taggedMerged.push({
          kind: 'matched',
          entry: {
            label: replacement.label ?? hist.label,
            body: replacement.body,
            sectionHint: replacement.sectionHint ?? hist.sectionHint
          }
        })
      }
      continue
    }

    // 4. Drop historical entry already superseded by a later turn in the full conversation transcript
    if (options?.isHistoricalSupersededByConversation?.(hist)) {
      matchedOrUpdatedCount += 1
      continue
    }

    // 5. In single-node mode, recognize when incoming already rephrased/synthesized this historical core
    if (!isUnlimited && isHistoricalClauseCoveredByIncoming(hist.body, fullIncomingText)) {
      matchedOrUpdatedCount += 1
      let coverIdx = -1
      for (let i = 0; i < cleanIncomingEntries.length; i += 1) {
        if (isHistoricalClauseCoveredByIncoming(hist.body, cleanIncomingEntries[i].body)) {
          coverIdx = i
          break
        }
      }
      if (coverIdx >= 0) {
        consumedIncoming.add(coverIdx)
        if (!emittedIncoming.has(coverIdx)) {
          emittedIncoming.add(coverIdx)
          const inc = cleanIncomingEntries[coverIdx]
          taggedMerged.push({
            kind: 'matched',
            entry: {
              label: inc.label ?? hist.label,
              body: inc.body,
              sectionHint: inc.sectionHint ?? hist.sectionHint
            }
          })
        }
      }
      continue
    }

    // 6. Uncontradicted independent historical conclusion -> keep intact
    taggedMerged.push({ kind: 'unmatched_hist', entry: hist })
  }

  // 7. Append genuinely new incoming entries (in single-node mode, drop secondary caveats if new core points exist)
  const remainingNewIncoming: DistilledEntry[] = []
  for (let i = 0; i < cleanIncomingEntries.length; i += 1) {
    if (consumedIncoming.has(i) || emittedIncoming.has(i)) continue
    const inc = cleanIncomingEntries[i]
    if (taggedMerged.some((existing) => isNearDuplicateSentence(existing.entry.body, inc.body))) {
      continue
    }
    if (replaceSameScope) {
      const incScope = extractLeadingNodeScope(inc.body)
      if (
        incScope &&
        taggedMerged.some((existing) => extractLeadingNodeScope(existing.entry.body) === incScope)
      ) {
        continue
      }
    }
    remainingNewIncoming.push(inc)
  }
  const hasNewCoreIncoming =
    !isUnlimited && remainingNewIncoming.some((inc) => !isSecondarySingleNodeEntry(inc))
  for (const inc of remainingNewIncoming) {
    if (hasNewCoreIncoming && isSecondarySingleNodeEntry(inc)) continue
    taggedMerged.push({ kind: 'new_inc', entry: inc })
  }

  let finalEntries: DistilledEntry[]
  if (!Number.isFinite(effectiveMaxSentences) || taggedMerged.length <= effectiveMaxSentences) {
    finalEntries = taggedMerged.map((t) => t.entry)
  } else {
    const cap = effectiveMaxSentences
    const matchedItems = taggedMerged.filter((t) => t.kind === 'matched')
    const unmatchedHistItems = taggedMerged.filter((t) => t.kind === 'unmatched_hist')
    const newIncItems = taggedMerged.filter((t) => t.kind === 'new_inc')

    const matchedCore = matchedItems.filter((t) => !isSecondarySingleNodeEntry(t.entry))
    const matchedSec = matchedItems.filter((t) => isSecondarySingleNodeEntry(t.entry))
    const newIncCore = newIncItems.filter((t) => !isSecondarySingleNodeEntry(t.entry))
    const newIncSec = newIncItems.filter((t) => isSecondarySingleNodeEntry(t.entry))
    const histCore = unmatchedHistItems.filter((t) => !isSecondarySingleNodeEntry(t.entry))
    const histSec = unmatchedHistItems.filter((t) => isSecondarySingleNodeEntry(t.entry))

    const keepSet = new Set<TaggedMergedEntry>()
    const pushUpTo = (list: readonly TaggedMergedEntry[], limit: number): void => {
      for (const item of list) {
        if (keepSet.size >= limit) break
        keepSet.add(item)
      }
    }

    if (preferIncoming && matchedOrUpdatedCount > 0) {
      // Substantive core entries (matched -> new -> remaining history) always outrank secondary caveats
      pushUpTo(matchedCore, cap)
      pushUpTo(newIncCore, cap)
      pushUpTo(histCore, cap)
      pushUpTo(matchedSec, cap)
      pushUpTo(newIncSec, cap)
      pushUpTo(histSec, cap)
    } else {
      const reserveForNew =
        matchedOrUpdatedCount === 0 && newIncItems.length > 0 ? Math.min(newIncItems.length, 1) : 0
      const maxHistSlots = Math.max(0, cap - reserveForNew)

      pushUpTo([...matchedCore, ...histCore], maxHistSlots)
      pushUpTo([...matchedSec, ...histSec], maxHistSlots)
      pushUpTo(newIncCore, cap)
      pushUpTo(histCore, cap)
      pushUpTo(newIncSec, cap)
      pushUpTo(histSec, cap)
    }

    finalEntries = taggedMerged.filter((item) => keepSet.has(item)).map((item) => item.entry)
  }

  if (!isUnlimited) {
    return formatSingleNodeConclusion(finalEntries, {
      mode: 'merged',
      maxTotalChars: effectiveMaxTotalChars,
      maxClauses: MAX_SINGLE_NODE_CLAUSES
    })
  }

  return formatDistilledEntries(finalEntries, {
    maxSentences: effectiveMaxSentences,
    maxTotalChars: effectiveMaxTotalChars,
    maxBodyChars: effectiveMaxBodyChars
  })
}

/**
 * Normalizes raw LLM output into clean, plain-language labeled lines:
 * `1. <2~4字中文短标签>：<大白话结论>` (default / parent multi-item mode),
 * or STRICTLY 1 clean plain-language line without numbering/label prefix when `singleNode: true`.
 * Strips preambles, code fences, residual Markdown headings/dividers, mixed bullet/number prefixes,
 * double numbers, double labels, template shells, option codes, delivery boilerplate, and incomplete fragments.
 * By default imposes NO hard cap on item count or total characters so full subtree summaries
 * with dozens of changes are preserved completely.
 */
export function normalizeDistilledConclusion(
  raw: string,
  options?: {
    maxSentences?: number
    maxTotalChars?: number
    maxBodyChars?: number
    singleNode?: boolean
    mode?: 'fresh' | 'merged'
  }
): string {
  if (options?.singleNode) {
    return normalizeSingleNodeConclusion(raw, {
      mode: options.mode,
      maxTotalChars: options.maxTotalChars
    })
  }

  const maxSentences = options?.maxSentences ?? Number.POSITIVE_INFINITY
  const maxTotalChars = options?.maxTotalChars ?? Number.POSITIVE_INFINITY
  const maxBodyChars = options?.maxBodyChars ?? Number.POSITIVE_INFINITY

  const entries = parseRawDistilledEntries(raw, maxBodyChars)
  return formatDistilledEntries(entries, {
    maxSentences,
    maxTotalChars,
    maxBodyChars
  })
}

/* ==================== 1A + 2B + 3A Unified Lineage Snapshot ==================== */

export const MAX_PARENT_BREADCRUMB_CHARS = 60
export const MAX_PARENT_SUMMARY_CHARS = 160
export const MAX_PARENT_CONTEXT_PROMPT_CHARS = 350
export const MAX_SUBTREE_CONTEXT_WITH_DIALOGUE_CHARS = Number.POSITIVE_INFINITY
export const MAX_SUBTREE_CONTEXT_PURE_PARENT_CHARS = Number.POSITIVE_INFINITY
export const DEFAULT_SUBTREE_FOLD_ITEM_THRESHOLD = Number.POSITIVE_INFINITY

export interface DistillParentContext {
  /** Ancestor title breadcrumb from root to direct parent (<= 60 chars) */
  breadcrumb: string
  parentId: string
  parentTitle: string
  parentRole: NodeRole
  parentRoleLabel: string
  /** Truncated direct parent conclusion (<= 160 chars; if parent is root without conclusion, falls back to tree.title) */
  parentSummary: string
}

export interface DistillDescendantItem {
  nodeId: string
  parentId: string | null
  parentTitle: string
  /** Relative depth under the target node (1 = direct child, 2 = grandchild, ...) */
  depth: number
  /** Relative title path from the target node's child down to this descendant */
  relativePath: string
  role: NodeRole
  roleLabel: string
  status: 'decided' | 'rejected'
  title: string
  /** For decided: conclusion text; for rejected: rejectReason || truncated conclusion || '未采纳' */
  summary: string
  /** Number of 2B descendants folded under this decided intermediate node (0 if not folded) */
  foldedDescendantCount: number
}

export interface DistillLineageContext {
  nodeId: string
  isRoot: boolean
  parentContext?: DistillParentContext
  /** Ordered DFS list of eligible 2B (`decided` / `rejected`) descendants (after 3A folding when applicable) */
  descendants: DistillDescendantItem[]
  /** Total eligible 2B decided descendants across the full subtree before folding */
  totalDecidedCount: number
  /** Total eligible 2B rejected descendants across the full subtree before folding */
  totalRejectedCount: number
  /** True when at least one decided intermediate node folded its deeper 2B descendants */
  hasFoldedSubtrees: boolean
  /** Deterministic fingerprint of all 2B descendants under this node */
  subtreeSourceVersion: string
}

export interface BuildDistillLineageOptions {
  /** Subtree prompt character budget used to decide whether 3A intermediate folding kicks in */
  subtreeBudgetChars?: number
  /** Descendant count threshold above which decided intermediate nodes fold their deeper details */
  foldItemThreshold?: number
}

function compactSingleLine(raw: string, maxChars: number): string {
  const collapsed = raw
    .replace(/\r\n/g, '\n')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!collapsed) return ''
  if (collapsed.length <= maxChars) return collapsed
  return trimSentenceCleanly(collapsed, maxChars)
}

function buildAncestorBreadcrumb(ancestors: readonly MindNode[], maxChars = MAX_PARENT_BREADCRUMB_CHARS): string {
  const titles = ancestors.map((a) => a.title.trim() || '未命名')
  if (titles.length === 0) return ''
  const full = titles.join(' → ')
  if (full.length <= maxChars) return full
  if (titles.length >= 3) {
    const compact = `${titles[0]} → … → ${titles[titles.length - 1]}`
    if (compact.length <= maxChars) return compact
  }
  return `${full.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function buildExtraChildrenMap(tree: MindTree): Map<string, string[]> {
  const extra = new Map<string, string[]>()
  for (const node of Object.values(tree.nodes)) {
    if (!node || !node.parentId) continue
    const parent = tree.nodes[node.parentId]
    if (parent && !(parent.childrenOrder ?? []).includes(node.id)) {
      const list = extra.get(node.parentId) ?? []
      list.push(node.id)
      extra.set(node.parentId, list)
    }
  }
  for (const list of extra.values()) {
    list.sort()
  }
  return extra
}

function getOrderedChildIds(
  tree: MindTree,
  parentId: string,
  extraChildrenByParent: ReadonlyMap<string, string[]>
): string[] {
  const parent = tree.nodes[parentId]
  if (!parent) return []
  const ordered = parent.childrenOrder ?? []
  const extra = extraChildrenByParent.get(parentId) ?? []
  return extra.length > 0 ? [...ordered, ...extra] : ordered
}

function computeDualFnv1aDigest(payload: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= ch ^ ((i + 1) & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

function getSubstantiveNodeConclusion(raw: string | undefined): string {
  const clean = (raw ?? '').replace(/\r\n/g, '\n').trim()
  if (!clean || isPlaceholderConclusionBody(clean)) return ''
  return clean
}

/**
 * Collects effective bottom-most 2B leaf descendants of `nodeId` in deterministic DFS order:
 * - `rejected` branches stop traversal and emit 1 exclusion item (never promoting children inside).
 * - If any descendant under a node has a substantive 2B conclusion (`decided` or `rejected`),
 *   ONLY those deeper effective leaves are emitted — intermediate parent summaries are NEVER
 *   double-counted alongside their children.
 * - If a branch has NO eligible 2B descendants (either a physical leaf, or all children are empty /
 *   unlocked drafts), and the node itself is `decided` with a substantive conclusion, it acts as
 *   that branch's effective leaf and emits 1 item so valid information is never dropped.
 */
function collectEffectiveLeafDescendants(tree: MindTree, nodeId: string): DistillDescendantItem[] {
  const start = tree.nodes[nodeId]
  if (!start) return []

  const extraChildren = buildExtraChildrenMap(tree)
  const visited = new Set<string>([nodeId])

  function walk(
    parentId: string,
    parentTitle: string,
    pathSegments: readonly string[],
    depth: number
  ): DistillDescendantItem[] {
    const collected: DistillDescendantItem[] = []
    for (const cid of getOrderedChildIds(tree, parentId, extraChildren)) {
      if (!cid || visited.has(cid)) continue
      const child = tree.nodes[cid]
      if (!child) continue
      visited.add(cid)

      const childTitle = child.title.trim() || '未命名'
      const nextPath = [...pathSegments, childTitle]
      const role = normalizeNodeRole(child.role, { isRoot: child.id === tree.rootId })
      const roleLabel = ROLE_META[role].label

      if (child.status === 'rejected') {
        const reason = (child.rejectReason ?? '').replace(/\r\n/g, '\n').trim()
        const fallbackConclusion = getSubstantiveNodeConclusion(child.conclusion)
        collected.push({
          nodeId: child.id,
          parentId: child.parentId,
          parentTitle,
          depth,
          relativePath: nextPath.join(' → '),
          role,
          roleLabel,
          status: 'rejected',
          title: childTitle,
          summary: reason || fallbackConclusion || '未采纳',
          foldedDescendantCount: 0
        })
        // Do not descend into an explicitly rejected branch
        continue
      }

      const subLeaves = walk(cid, childTitle, nextPath, depth + 1)
      if (subLeaves.length > 0) {
        // Intermediate node has eligible deeper leaves: strictly pass through bottom-most leaves only
        collected.push(...subLeaves)
        continue
      }

      if (child.status === 'decided') {
        const cleanConclusion = getSubstantiveNodeConclusion(child.conclusion)
        if (cleanConclusion.length > 0) {
          collected.push({
            nodeId: child.id,
            parentId: child.parentId,
            parentTitle,
            depth,
            relativePath: nextPath.join(' → '),
            role,
            roleLabel,
            status: 'decided',
            title: childTitle,
            summary: cleanConclusion,
            foldedDescendantCount: 0
          })
        }
      }
    }
    return collected
  }

  return walk(nodeId, start.title.trim() || '未命名', [], 1)
}

/**
 * Resolves a unique display scope label for each effective leaf descendant:
 * uses `title` when unique among siblings/cousins, falling back to `relativePath` on title collision.
 */
export function resolveDescendantScopeLabels(
  descendants: readonly DistillDescendantItem[]
): Map<string, string> {
  const titleCounts = new Map<string, number>()
  for (const item of descendants) {
    const key = item.title.trim()
    titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1)
  }
  const labels = new Map<string, string>()
  for (const item of descendants) {
    const cleanTitle = item.title.trim()
    const scope =
      (titleCounts.get(cleanTitle) ?? 0) > 1 && item.relativePath.trim()
        ? item.relativePath.trim()
        : cleanTitle
    labels.set(item.nodeId, scope)
  }
  return labels
}

function buildLeafScopeResolver(descendants: readonly DistillDescendantItem[]): {
  resolveLeafId: (leadingScope: string | null) => string | undefined
} {
  const scopeLabels = resolveDescendantScopeLabels(descendants)
  const titleCounts = new Map<string, number>()
  for (const d of descendants) {
    const key = d.title.trim().toLowerCase()
    titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1)
  }

  const scopeToLeafId = new Map<string, string>()
  for (const d of descendants) {
    const scope = (scopeLabels.get(d.nodeId) ?? d.title.trim()).toLowerCase()
    scopeToLeafId.set(scope, d.nodeId)
    const relKey = d.relativePath.trim().toLowerCase()
    if (relKey) scopeToLeafId.set(relKey, d.nodeId)
    const titleKey = d.title.trim().toLowerCase()
    if ((titleCounts.get(titleKey) ?? 0) === 1) {
      scopeToLeafId.set(titleKey, d.nodeId)
    }
  }

  const resolveLeafId = (leadingScope: string | null): string | undefined => {
    if (!leadingScope) return undefined
    const direct = scopeToLeafId.get(leadingScope)
    if (direct) return direct
    const tailTitle = leadingScope.split(/\s*→\s*/).pop()?.trim()
    if (tailTitle && (titleCounts.get(tailTitle) ?? 0) === 1) {
      return scopeToLeafId.get(tailTitle)
    }
    return undefined
  }

  return { resolveLeafId }
}

/**
 * Extracts only clean historical parent entries that strictly map 1-to-1 to current effective
 * bottom-most leaves (at most 1 entry per leaf), dropping legacy unscoped bloat, obsolete
 * intermediate-layer summaries, and duplicate lines for the same leaf before building prompts.
 */
export function filterParentHistoricalEntriesForPrompt(
  previousConclusion: string | undefined,
  lineage: DistillLineageContext
): DistilledEntry[] {
  if (!previousConclusion || lineage.descendants.length === 0) return []
  const historicalEntries = parseHistoricalDistillEntries(previousConclusion)
  if (historicalEntries.length === 0) return []

  const { resolveLeafId } = buildLeafScopeResolver(lineage.descendants)
  const keptByLeafId = new Map<string, DistilledEntry>()
  for (const entry of historicalEntries) {
    const scope = extractLeadingNodeScope(entry.body)
    const leafId = resolveLeafId(scope)
    if (!leafId || keptByLeafId.has(leafId)) continue
    keptByLeafId.set(leafId, entry)
  }

  const ordered: DistilledEntry[] = []
  for (const d of lineage.descendants) {
    const match = keptByLeafId.get(d.nodeId)
    if (match) ordered.push(match)
  }
  return ordered
}

/**
 * Strict 1-to-1 convergence guardrail for parent-node AI distillation:
 * - Every current effective bottom-most leaf node (`lineage.descendants`) gets strictly at most 1 line.
 * - Drops all legacy unscoped bloat, obsolete intermediate-layer entries, unknown scopes, and
 *   duplicate lines for the same leaf so even a parent carrying 64+ historical lines converges
 *   cleanly to `leafCount` (pure parent) or `<= leafCount + 1` (parent with independent dialogue).
 * - When AI outputs a partial leaf update (e.g. only 1 updated leaf with `「节点标题」`), preserves
 *   clean historical lines ONLY for the remaining current effective leaves (1 per leaf), never
 *   reviving obsolete or unscoped historical lines.
 */
export function enforceParentLeafOneToOne(
  raw: string,
  lineage: DistillLineageContext,
  options: {
    hasOwnDialogue: boolean
    previousConclusion?: string
    fallbackLeafEntries?: ReadonlyMap<string, DistilledEntry>
  }
): string {
  const descendants = lineage.descendants
  if (descendants.length === 0) {
    return normalizeDistilledConclusion(raw)
  }

  const parsed = parseRawDistilledEntries(raw, Number.POSITIVE_INFINITY)
  const cleanEntries: DistilledEntry[] = []
  for (const item of parsed) {
    const cleaned = extractLabeledDistillLine(item.body)
    const body = cleaned.body
    if (!body || isNoisyDistillSentence(body) || isPlaceholderConclusionBody(body)) continue
    if (cleanEntries.some((existing) => isNearDuplicateSentence(existing.body, body))) continue
    const explicitLabel =
      (item.label ? normalizeShortLabel(item.label) : null) ?? cleaned.label ?? undefined
    cleanEntries.push({
      label: explicitLabel,
      body,
      sectionHint: item.sectionHint
    })
  }

  if (cleanEntries.length === 0) return ''

  const { resolveLeafId } = buildLeafScopeResolver(descendants)
  const historicalEntries = parseHistoricalDistillEntries(options.previousConclusion)
  const historicalByLeafId = new Map<string, DistilledEntry>()
  const unscopedHistoricalBodies: string[] = []
  for (const hist of historicalEntries) {
    const histScope = extractLeadingNodeScope(hist.body)
    const histLeafId = resolveLeafId(histScope)
    if (histLeafId) {
      if (!historicalByLeafId.has(histLeafId)) {
        historicalByLeafId.set(histLeafId, hist)
      }
    } else if (!histScope) {
      unscopedHistoricalBodies.push(hist.body)
    }
  }

  const aiLeafEntries = new Map<string, DistilledEntry>()
  const aiLeafOrder: string[] = []
  const unscopedEntries: DistilledEntry[] = []

  for (const entry of cleanEntries) {
    const leadingScope = extractLeadingNodeScope(entry.body)
    const matchedLeafId = resolveLeafId(leadingScope)

    if (matchedLeafId) {
      if (aiLeafEntries.has(matchedLeafId)) continue
      aiLeafEntries.set(matchedLeafId, entry)
      aiLeafOrder.push(matchedLeafId)
      continue
    }

    // Drop entries explicitly scoped to obsolete intermediate nodes, deleted/unlocked branches, or broken prefixes
    if (leadingScope) {
      continue
    }

    unscopedEntries.push(entry)
  }

  const ownAllowance = options.hasOwnDialogue ? 1 : 0
  const hardCap = descendants.length + ownAllowance
  const kept: DistilledEntry[] = []

  if (aiLeafEntries.size > 0) {
    // AI emitted leaf-scoped entries: assemble strictly 1 entry per current effective leaf
    const mergedByLeafId = new Map<string, DistilledEntry>(aiLeafEntries)
    const missingLeafIds = descendants
      .map((d) => d.nodeId)
      .filter((id) => !mergedByLeafId.has(id))

    for (const missingId of missingLeafIds) {
      const histMatch = historicalByLeafId.get(missingId)
      if (histMatch) {
        mergedByLeafId.set(missingId, histMatch)
      } else if (options.fallbackLeafEntries?.has(missingId)) {
        mergedByLeafId.set(missingId, options.fallbackLeafEntries.get(missingId)!)
      }
    }

    const stillMissingLeaves = Math.max(0, descendants.length - mergedByLeafId.size)
    const maxUnscopedAllowed = stillMissingLeaves + ownAllowance

    // Prefer genuinely fresh unscoped entries (e.g. parent's own dialogue) over echoed legacy bloat
    const freshUnscoped = unscopedEntries.filter(
      (u) => !unscopedHistoricalBodies.some((hb) => isNearDuplicateSentence(hb, u.body))
    )
    const preferredUnscoped =
      freshUnscoped.length > 0
        ? [...freshUnscoped, ...unscopedEntries.filter((u) => !freshUnscoped.includes(u))]
        : unscopedEntries

    if (options.hasOwnDialogue && maxUnscopedAllowed > 0 && preferredUnscoped.length > 0) {
      kept.push(preferredUnscoped[0])
    }

    // Emit current effective leaves in deterministic DFS order (or AI order when complete)
    const orderedLeafIds =
      mergedByLeafId.size === aiLeafEntries.size && aiLeafOrder.length > 0
        ? aiLeafOrder
        : descendants.map((d) => d.nodeId).filter((id) => mergedByLeafId.has(id))

    for (const leafId of orderedLeafIds) {
      const item = mergedByLeafId.get(leafId)
      if (item) kept.push(item)
    }

    // Fill any remaining uncovered leaf slots with unscoped AI points (still bounded by hardCap)
    const usedOwnSlot = options.hasOwnDialogue && maxUnscopedAllowed > 0 && preferredUnscoped.length > 0 ? 1 : 0
    for (let i = usedOwnSlot; i < preferredUnscoped.length && kept.length < hardCap; i += 1) {
      if (i >= maxUnscopedAllowed) break
      kept.push(preferredUnscoped[i])
    }
  } else {
    // AI returned unscoped summary lines (e.g. no 「节点标题」 prefixes): strictly bound by hardCap
    const freshUnscoped = unscopedEntries.filter(
      (u) => !unscopedHistoricalBodies.some((hb) => isNearDuplicateSentence(hb, u.body))
    )
    const orderedUnscoped =
      historicalEntries.length > hardCap && freshUnscoped.length > 0
        ? freshUnscoped
        : unscopedEntries
    for (const entry of orderedUnscoped) {
      if (kept.length >= hardCap) break
      kept.push(entry)
    }
  }

  return formatDistilledEntries(kept.slice(0, hardCap))
}

/**
 * Computes a deterministic fingerprint over all effective bottom-most 2B (`decided` with substantive
 * conclusion and `rejected`) leaf descendants of `nodeId` in DFS order.
 * Strictly ignores unlocked `todo`/`waiting`/`chatting` drafts and intermediate parent summaries
 * superseded by deeper effective leaves, and never reads chat history.
 * Returns `''` when the subtree has no eligible 2B conclusions.
 */
export function computeSubtreeSourceVersion(tree: MindTree, nodeId: string): string {
  const leaves = collectEffectiveLeafDescendants(tree, nodeId)
  if (leaves.length === 0) return ''

  const records = leaves.map((item) => {
    if (item.status === 'rejected') {
      const node = tree.nodes[item.nodeId]
      const reason = (node?.rejectReason ?? '').replace(/\r\n/g, '\n').trim()
      const fallback = (node?.conclusion ?? '').replace(/\r\n/g, '\n').trim()
      return `${item.nodeId}|r|${item.role}|${item.title}|${reason}|${fallback}`
    }
    return `${item.nodeId}|d|${item.role}|${item.title}|${item.summary}`
  })

  const payload = records.join('\n')
  return `st1:${records.length}:${payload.length}:${computeDualFnv1aDigest(payload)}`
}

/**
 * Combines chat version and subtree version into a single queue deduplication key.
 */
export function combineDistillSourceVersion(
  chatVersion?: string,
  subtreeVersion?: string
): string {
  const c = (chatVersion ?? '').trim()
  const s = (subtreeVersion ?? '').trim()
  if (c && s) return `${c}|${s}`
  return c || s || ''
}

/**
 * Pure, strictly in-memory snapshot builder shared by auto-distill, manual distill, and local
 * heuristic fallback:
 * - Reads ONLY persisted `MindTree` node fields (`title/role/status/conclusion/rejectReason`),
 *   NEVER issuing N+1 chat history reads on descendants.
 * - Non-root nodes receive read-only ancestor breadcrumb (<=60 chars) + direct parent summary (<=160 chars).
 * - Recursively DFS-collects ONLY effective bottom-most 2B leaf descendants (`decided` with
 *   substantive conclusion + `rejected` exclusion boundaries; skips `todo`/`waiting`/`chatting` drafts),
 *   never double-counting intermediate parent summaries when deeper effective leaves exist, while
 *   keeping an intermediate decided node as that branch's effective leaf when its children have no conclusions.
 */
export function buildDistillLineageContext(
  tree: MindTree,
  nodeId: string,
  _options?: BuildDistillLineageOptions
): DistillLineageContext {
  const target = tree.nodes[nodeId]
  const isRoot = !target || target.id === tree.rootId || target.parentId === null
  if (!target) {
    return {
      nodeId,
      isRoot: true,
      descendants: [],
      totalDecidedCount: 0,
      totalRejectedCount: 0,
      hasFoldedSubtrees: false,
      subtreeSourceVersion: ''
    }
  }

  // 1. Read-only parent context for non-root nodes
  let parentContext: DistillParentContext | undefined
  if (!isRoot) {
    const ancestors = getAncestors(tree, nodeId)
    const directParent = ancestors[ancestors.length - 1]
    if (directParent) {
      const parentIsRoot = directParent.id === tree.rootId || directParent.parentId === null
      const parentRole = normalizeNodeRole(directParent.role, { isRoot: parentIsRoot })
      const rawConclusion = (directParent.conclusion ?? '').trim()
      const parentSummary = rawConclusion
        ? compactSingleLine(rawConclusion, MAX_PARENT_SUMMARY_CHARS)
        : parentIsRoot
          ? compactSingleLine(tree.title || directParent.title, MAX_PARENT_SUMMARY_CHARS)
          : ''

      parentContext = {
        breadcrumb: buildAncestorBreadcrumb(ancestors, MAX_PARENT_BREADCRUMB_CHARS),
        parentId: directParent.id,
        parentTitle: directParent.title.trim() || '未命名',
        parentRole,
        parentRoleLabel: ROLE_META[parentRole].label,
        parentSummary
      }
    }
  }

  // 2. Collect effective bottom-most 2B leaf descendants (1-to-1 leaf mapping, no intermediate duplication)
  const descendants = collectEffectiveLeafDescendants(tree, nodeId)
  let totalDecidedCount = 0
  let totalRejectedCount = 0
  for (const item of descendants) {
    if (item.status === 'decided') totalDecidedCount += 1
    else totalRejectedCount += 1
  }

  return {
    nodeId,
    isRoot,
    ...(parentContext ? { parentContext } : {}),
    descendants,
    totalDecidedCount,
    totalRejectedCount,
    hasFoldedSubtrees: false,
    subtreeSourceVersion: computeSubtreeSourceVersion(tree, nodeId)
  }
}

/**
 * Formats read-only parent background context for the distillation prompt within `maxChars` (default 350).
 */
export function formatParentContextForPrompt(
  parentContext: DistillParentContext | undefined,
  maxChars = MAX_PARENT_CONTEXT_PROMPT_CHARS
): string {
  if (!parentContext) return ''
  const lines: string[] = [
    '【上级背景约束（仅作背景定位与前提约束，严禁把父节点目标或定论抄成当前节点结论）】'
  ]
  if (parentContext.breadcrumb) {
    lines.push(`- 祖先路径：${parentContext.breadcrumb}`)
  }
  lines.push(`- 直属父节点（${parentContext.parentRoleLabel}）：${parentContext.parentTitle}`)
  if (parentContext.parentSummary) {
    lines.push(`- 父节点定论：${parentContext.parentSummary}`)
  }
  const full = lines.join('\n')
  if (full.length <= maxChars) return full
  return `${full.slice(0, Math.max(20, maxChars - 1)).trimEnd()}…`
}

/**
 * Cleans a descendant node's stored summary before injecting it into a parent distillation prompt.
 * Strips sub-chat delivery boilerplate, local option codes, Markdown headings/dividers, and
 * incomplete fragments while preserving the child's substantive core changes, decisions, and schemes
 * ordered core-first so tight prompt budgets never drop real changes behind background framing.
 */
export function cleanSubtreeItemSummary(
  raw: string,
  status: 'decided' | 'rejected'
): string {
  const expanded = expandInlineMarkdownBoundaries(raw).trim()
  if (!expanded) return ''

  if (status === 'rejected') {
    const cleaned = extractLabeledDistillLine(expanded.replace(/\s*\n+\s*/g, ' ')).body
    if (cleaned && !isNoisyDistillSentence(cleaned)) {
      return cleaned
    }
    return expanded.replace(/\s*\n+\s*/g, ' ').replace(/\s+/g, ' ').trim()
  }

  const preCleaned = cleanAssistantMessageForDistill(expanded) || expanded
  const lines = preCleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^[-*_]{3,}$/.test(l) && !/^```/.test(l))

  const keptCore: string[] = []
  const keptSecondary: string[] = []
  const seenBodies: string[] = []
  const secondarySummaryLabels = new Set(['背景', '现状', '留意', '下一步', '进展'])
  let sectionHint: string | undefined

  for (const line of lines) {
    if (/^#{1,6}\s+/.test(line)) {
      const headingBody = line.replace(/^#{1,6}\s+/, '').trim()
      if (!/[：:]\s*.{6,}/.test(headingBody)) {
        sectionHint = inferSectionLabelHint(line) ?? sectionHint
        continue
      }
    }
    const extracted = extractLabeledDistillLine(line)
    if (!extracted.body) continue

    const sentences = extracted.body
      .split(/(?<=[。！？!?])/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 4)

    for (let idx = 0; idx < sentences.length; idx += 1) {
      const sub = extractLabeledDistillLine(sentences[idx])
      const body = sub.body
      if (!body || isNoisyDistillSentence(body)) continue
      if (seenBodies.some((existing) => isNearDuplicateSentence(existing, body))) continue
      seenBodies.push(body)
      const label = (idx === 0 ? extracted.label ?? sub.label : sub.label) ?? sectionHint
      const withPunct = /[。！？!?…]$/.test(body) ? body : `${body}。`
      const rendered = label ? `${label}：${withPunct}` : withPunct
      if (label && secondarySummaryLabels.has(label)) {
        keptSecondary.push(rendered)
      } else {
        keptCore.push(rendered)
      }
    }
  }

  const ordered = [...keptCore, ...keptSecondary]
  if (ordered.length > 0) {
    return ordered.join('\n')
  }
  return expanded.replace(/\s*\n+\s*/g, ' ').replace(/\s+/g, ' ').trim()
}

function formatMultilineSubtreeSummary(raw: string, maxChars: number): string {
  const cleanLines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (cleanLines.length === 0) return ''
  if (cleanLines.length === 1) {
    return compactSingleLine(cleanLines[0], maxChars)
  }
  const joined = cleanLines.map((l) => `  ${l}`).join('\n')
  if (joined.length <= maxChars) return `\n${joined}`
  return `\n${joined.slice(0, Math.max(24, maxChars - 1)).trimEnd()}…`
}

/**
 * Formats eligible 2B (`decided` / `rejected`) subtree conclusions within `maxChars`,
 * always prioritizing `decided` items first, pre-cleaning sub-chat clutter from every child's
 * summary, preserving multi-point details across all descendant levels under unlimited default
 * budgets, and fairly allocating per-child caps under tight explicit budgets.
 */
export function formatSubtreeContextForPrompt(
  lineage: DistillLineageContext | undefined,
  maxChars = MAX_SUBTREE_CONTEXT_WITH_DIALOGUE_CHARS
): string {
  if (!lineage || lineage.descendants.length === 0) return ''

  const decided = lineage.descendants.filter((d) => d.status === 'decided')
  const rejected = lineage.descendants.filter((d) => d.status === 'rejected')
  if (decided.length === 0 && rejected.length === 0) return ''

  const itemCount = decided.length + rejected.length
  const compactMode = Number.isFinite(maxChars) && maxChars < 1000
  const topHeader = `【后代子树已确认结论（共 ${itemCount} 个最底层有效子节点，已排除中间层重复汇总，严格仅含已定案与已否决）】`
  const decidedHeader = `已定案（共 ${decided.length} 个最底层子节点，每个子节点严格只提炼 1 条最核心结论，不设总条数上限）：`
  const rejectedHeader = `已否决（共 ${rejected.length} 个排除边界，每个节点严格输出 1 条「已否决……」，绝不写成已采纳）：`

  let decidedSummaryCap = Number.POSITIVE_INFINITY
  let rejectedSummaryCap = Number.POSITIVE_INFINITY

  if (Number.isFinite(maxChars)) {
    const baseFairShare = Math.floor((maxChars * 0.85) / Math.max(1, itemCount))
    decidedSummaryCap = compactMode
      ? Math.max(48, Math.min(200, baseFairShare))
      : Math.max(260, Math.min(1800, baseFairShare))
    rejectedSummaryCap = compactMode
      ? Math.max(36, Math.min(100, baseFairShare))
      : Math.max(120, Math.min(360, baseFairShare))

    if (decided.length > 1) {
      const reserveForRejected =
        rejected.length > 0
          ? Math.min(Math.floor(maxChars * 0.2), rejected.length * 90 + rejectedHeader.length + 4)
          : 0
      const availForDecided = Math.max(
        120,
        maxChars - topHeader.length - decidedHeader.length - reserveForRejected - 16
      )
      const avgPrefixOverhead =
        decided.reduce(
          (sum, item) =>
            sum +
            item.roleLabel.length +
            item.relativePath.length +
            (item.foldedDescendantCount > 0 ? 18 : 0) +
            10,
          0
        ) / decided.length
      const fairCap = Math.floor(availForDecided / decided.length - avgPrefixOverhead)
      if (fairCap < decidedSummaryCap) {
        decidedSummaryCap = Math.max(48, fairCap)
      }
    }
  }

  const renderItem = (item: DistillDescendantItem, cap: number): string => {
    const cleaned = cleanSubtreeItemSummary(item.summary, item.status) || item.summary
    const foldSuffix =
      item.foldedDescendantCount > 0 ? `（已汇总下级 ${item.foldedDescendantCount} 项定论）` : ''
    if (compactMode) {
      const summary = compactSingleLine(cleaned, cap)
      return `- [${item.roleLabel}] ${item.relativePath}：${summary}${foldSuffix}`
    }
    const formatted = formatMultilineSubtreeSummary(cleaned, cap)
    if (formatted.startsWith('\n')) {
      return `- [${item.roleLabel}] ${item.relativePath}${foldSuffix}：${formatted}`
    }
    return `- [${item.roleLabel}] ${item.relativePath}：${formatted}${foldSuffix}`
  }

  const lines: string[] = [topHeader]
  let used = lines[0].length

  const pushIfFits = (line: string, force = false): boolean => {
    const extra = 1 + line.length
    if (!force && used + extra > maxChars) return false
    if (used + extra > maxChars) {
      const avail = Math.max(24, maxChars - used - 2)
      const clipped = `${line.slice(0, avail).trimEnd()}…`
      lines.push(clipped)
      used += 1 + clipped.length
      return true
    }
    lines.push(line)
    used += extra
    return true
  }

  if (decided.length > 0) {
    pushIfFits(decidedHeader, true)
    let addedDecided = 0
    for (const item of decided) {
      const rendered = renderItem(item, decidedSummaryCap)
      if (!pushIfFits(rendered, addedDecided === 0)) break
      addedDecided += 1
    }
  }

  if (rejected.length > 0) {
    if (Number.isFinite(maxChars) && rejected.length > 1) {
      const availForRej = Math.max(80, maxChars - used - rejectedHeader.length - 8)
      const fairRejCap = Math.floor(availForRej / rejected.length - 28)
      if (fairRejCap < rejectedSummaryCap) {
        rejectedSummaryCap = Math.max(36, fairRejCap)
      }
    }
    const firstRej = renderItem(rejected[0], rejectedSummaryCap)
    if (used + 2 + rejectedHeader.length + firstRej.length <= maxChars || decided.length === 0) {
      pushIfFits(rejectedHeader, decided.length === 0)
      let addedRej = 0
      for (const item of rejected) {
        const rendered = renderItem(item, rejectedSummaryCap)
        if (!pushIfFits(rendered, decided.length === 0 && addedRej === 0)) break
        addedRej += 1
      }
    }
  }

  const result = lines.join('\n')
  return result.length <= maxChars ? result : `${result.slice(0, Math.max(20, maxChars - 1)).trimEnd()}…`
}

/**
 * Compares `prevTree` and `nextTree` to find all unlocked ancestors (`waiting`, `todo` pure parent,
 * or `root`; strictly excluding `decided`, `rejected`, `chatting`, and `queued`) whose 2B subtree
 * fingerprint changed, sorted strictly bottom-up (deepest ancestor first, `root` last).
 */
export function findCascadeDistillAncestors(prevTree: MindTree, nextTree: MindTree): string[] {
  const affected: Array<{ nodeId: string; depth: number }> = []
  for (const node of Object.values(nextTree.nodes)) {
    if (!node || !isAutoDistillEligibleNode(nextTree, node)) continue
    const prevVer = prevTree.nodes[node.id] ? computeSubtreeSourceVersion(prevTree, node.id) : ''
    const nextVer = computeSubtreeSourceVersion(nextTree, node.id)
    if (prevVer !== nextVer) {
      affected.push({
        nodeId: node.id,
        depth: getAncestors(nextTree, node.id).length
      })
    }
  }
  affected.sort((a, b) => b.depth - a.depth)
  return affected.map((item) => item.nodeId)
}
