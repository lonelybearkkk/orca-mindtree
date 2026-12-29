import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildAugmentedEnv, findExecutableInEnv, getEnvPathValue } from './cli.ts'
import {
  cleanAssistantMessageForDistill,
  consolidateSingleNodeEntries,
  enforceParentLeafOneToOne,
  expandInlineMarkdownBoundaries,
  extractLabeledDistillLine,
  filterDistillMessages,
  filterParentHistoricalEntriesForPrompt,
  formatDistilledEntries,
  formatParentContextForPrompt,
  formatSingleNodeConclusion,
  formatSubtreeContextForPrompt,
  isNoisyDistillSentence,
  isSupersededHistoricalEntry,
  MAX_PARENT_CONTEXT_PROMPT_CHARS,
  MAX_SINGLE_NODE_FRESH_CHARS,
  MAX_SINGLE_NODE_MERGED_CHARS,
  MAX_SUBTREE_CONTEXT_PURE_PARENT_CHARS,
  MAX_SUBTREE_CONTEXT_WITH_DIALOGUE_CHARS,
  mergeDistilledConclusions,
  normalizeDistilledConclusion,
  normalizeSingleNodeConclusion,
  parseHistoricalDistillEntries,
  type DistillLineageContext
} from './core/distill.ts'
import {
  distillConclusionHeuristic,
  extractParentOptionsHeuristic,
  extractSplitCandidatesHeuristic,
  extractSubtreeHeuristicEntryMap
} from './core/heuristics.ts'
import {
  AI_ASSIST_BACKEND_ORDER,
  normalizeAiAssistBackend,
  normalizeBranchRole,
  type AiAssistBackend,
  type ChatHistoryMessage,
  type ConcreteAiAssistBackend,
  type ParentOptionCandidate,
  type SplitCandidate
} from './core/types.ts'

export interface AiSplitResult {
  candidates: SplitCandidate[]
  source: 'ai' | 'heuristic'
  backendUsed?: ConcreteAiAssistBackend
}

export interface AiExtractOptionsResult {
  options: ParentOptionCandidate[]
  usedEngine: 'ai' | 'heuristic'
  backendUsed?: ConcreteAiAssistBackend
}

export interface AiDistillResult {
  conclusion: string
  source: 'ai' | 'heuristic'
  backendUsed?: ConcreteAiAssistBackend
  aiFailed?: boolean
  error?: string
}

export interface DistillConclusionInput {
  nodeTitle: string
  nodePrompt?: string
  lastSaid: string
  messages?: readonly ChatHistoryMessage[]
  limited?: boolean
  previousConclusion?: string
  lineage?: DistillLineageContext
  enableAi: boolean
  backend?: AiAssistBackend
  /** Defaults to true; callers may disable fallback to protect existing hand-edited or chat-only conclusions. */
  allowHeuristicFallback?: boolean
}

export interface AiAssist {
  splitFirstLevel(params: {
    rootTitle: string
    sourceText: string
    enableAi: boolean
    backend?: AiAssistBackend
  }): Promise<AiSplitResult>
  extractParentOptions?(params: {
    parentTitle: string
    sourceText: string
    enableAi: boolean
    mode?: 'auto' | 'heuristic'
    backend?: AiAssistBackend
  }): Promise<AiExtractOptionsResult>
  distillConclusion(params: DistillConclusionInput): Promise<AiDistillResult>
}

export type StatelessTextModelFn = (
  prompt: string,
  timeoutMs: number,
  backend?: AiAssistBackend
) => Promise<string | null>

export interface ResolvedCliCommand {
  command: string
  prefixArgs: string[]
}

export interface BackendRunOutcome {
  text: string | null
  unsupportedFlag: boolean
  authFailed: boolean
  skippedTooLong?: boolean
}

const BASE_CLAUDE_ARGS = [
  '--print',
  '--no-session-persistence',
  '--output-format',
  'text',
  '--tools',
  '',
  '--restricted'
] as const

const FAST_CLAUDE_EXTRA_ARGS = ['--strict-mcp-config', '--effort', 'low'] as const

const UNSUPPORTED_FLAG_RE =
  /unknown option|unrecognized option|unexpected argument|unknown argument|invalid option|--effort is not supported|invalid model selection/i

const AUTH_FAILURE_RE =
  /not logged in|please run \/login|please set an auth method|authentication required|unauthenticated|http\s+401\b|\b401\s+unauthorized\b|\bunauthorized\b|invalid[_\s]+api[_\s]+key|incorrect\s+api\s+key|api[_\s]+key[_\s]+invalid|missing\s+api\s+key|no\s+api\s+key|login\s+required|token[\s\w-]{0,20}expired|run\s+[`'"]?(?:codex|claude|agy|gemini)\s+login[`'"]?/i

const WINDOWS_MAX_ARGV_PROMPT_CHARS = 24_000
const AUTH_COOLDOWN_MS = 5 * 60_000
const MAX_STDERR_TAIL_CHARS = 32_768
const MAX_SHORT_STDOUT_DIAGNOSTIC_CHARS = 512
const PROCESS_TREE_KILL_WAIT_MS = 2_500
const MAX_AUTO_TOTAL_TIMEOUT_MS = 120_000

const fastFlagsSupported: Record<ConcreteAiAssistBackend, boolean> = {
  claude: true,
  agy: true,
  codex: true,
  gemini: true
}

const backendCooldownUntil = new Map<ConcreteAiAssistBackend, number>()
let lastSucceededBackend: ConcreteAiAssistBackend | null = null

export function resetAiBackendRuntimeCache(): void {
  fastFlagsSupported.claude = true
  fastFlagsSupported.agy = true
  fastFlagsSupported.codex = true
  fastFlagsSupported.gemini = true
  backendCooldownUntil.clear()
  lastSucceededBackend = null
}

export function selectBackendCandidateOrder(
  requested: AiAssistBackend,
  preferredLast?: ConcreteAiAssistBackend | null
): ConcreteAiAssistBackend[] {
  const normalized = normalizeAiAssistBackend(requested)
  if (normalized !== 'auto') {
    return [normalized]
  }
  const ordered = [...AI_ASSIST_BACKEND_ORDER]
  if (preferredLast && ordered.includes(preferredLast)) {
    return [preferredLast, ...ordered.filter((item) => item !== preferredLast)]
  }
  return ordered
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function resolveNodeBinaryForWindows(env: NodeJS.ProcessEnv, home: string): string | null {
  const programFiles = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim() || 'C:\\Program Files'
  const localAppData = env.LOCALAPPDATA?.trim() || path.win32.join(home, 'AppData', 'Local')
  const extra: string[] = [
    path.win32.join(programFiles, 'nodejs', 'node.exe'),
    path.win32.join(localAppData, 'Programs', 'nodejs', 'node.exe')
  ]
  if (path.win32.basename(process.execPath).toLowerCase() === 'node.exe') {
    extra.push(process.execPath)
  }
  return findExecutableInEnv(['node.exe'], {
    env,
    platform: 'win32',
    extraCandidates: extra
  })
}

function parseJsTargetFromWrapper(
  wrapperPath: string,
  expectedSuffixRe: RegExp,
  env: NodeJS.ProcessEnv,
  home: string
): string | null {
  try {
    const absWrapperPath = path.win32.resolve(wrapperPath)
    const content = readFileSync(absWrapperPath, 'utf8').slice(0, 8192)
    const dir = path.win32.dirname(absWrapperPath)
    const expanded = content
      .replace(/%~dp0/gi, `${dir}\\`)
      .replace(/%dp0%/gi, `${dir}\\`)
      .replace(/\$basedir/gi, dir)
      .replace(/\$\{PSScriptRoot\}/gi, dir)
      .replace(/\$PSScriptRoot/gi, dir)
      .replace(/\$env:USERPROFILE/gi, home)
      .replace(/%USERPROFILE%/gi, home)
      .replace(/\$env:APPDATA/gi, env.APPDATA?.trim() || path.win32.join(home, 'AppData', 'Roaming'))
      .replace(/%APPDATA%/gi, env.APPDATA?.trim() || path.win32.join(home, 'AppData', 'Roaming'))
      .replace(
        /\$env:LOCALAPPDATA/gi,
        env.LOCALAPPDATA?.trim() || path.win32.join(home, 'AppData', 'Local')
      )
      .replace(
        /%LOCALAPPDATA%/gi,
        env.LOCALAPPDATA?.trim() || path.win32.join(home, 'AppData', 'Local')
      )

    const tokenMatches = expanded.match(/(?:"([^"\r\n]+\.m?js)"|'([^'\r\n]+\.m?js)'|([^\s"']+\.m?js))/gi)
    if (!tokenMatches) return null
    for (const raw of tokenMatches) {
      const cleaned = raw.replace(/^['"]|['"]$/g, '').replace(/\//g, '\\')
      if (!expectedSuffixRe.test(cleaned)) continue
      const candidate = path.win32.normalize(
        path.win32.isAbsolute(cleaned) ? cleaned : path.win32.resolve(dir, cleaned)
      )
      if (isRegularFile(candidate)) return candidate
    }
  } catch {
    // ignore unreadable wrapper
  }
  return null
}

function findNodeJsEntrypointOnWindows(params: {
  relativeSubpaths: readonly string[]
  extraJsPaths: readonly string[]
  wrapperNames: readonly string[]
  wrapperExtraDirs?: readonly string[]
  expectedSuffixRe: RegExp
  env: NodeJS.ProcessEnv
  home: string
}): ResolvedCliCommand | null {
  const nodeBin = resolveNodeBinaryForWindows(params.env, params.home)
  if (!nodeBin) return null

  for (const candidate of params.extraJsPaths) {
    if (candidate && isRegularFile(candidate)) {
      return { command: nodeBin, prefixArgs: [candidate] }
    }
  }

  const pathDirs = getEnvPathValue(params.env, 'win32')
    .split(';')
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)

  for (const dir of [...(params.wrapperExtraDirs ?? []), ...pathDirs]) {
    for (const rel of params.relativeSubpaths) {
      const candidate = path.win32.join(dir, rel)
      if (isRegularFile(candidate)) {
        return { command: nodeBin, prefixArgs: [candidate] }
      }
    }
  }

  for (const dir of [...(params.wrapperExtraDirs ?? []), ...pathDirs]) {
    for (const wrapper of params.wrapperNames) {
      const wrapperPath = path.win32.join(dir, wrapper)
      if (!isRegularFile(wrapperPath)) continue
      const jsTarget = parseJsTargetFromWrapper(
        wrapperPath,
        params.expectedSuffixRe,
        params.env,
        params.home
      )
      if (jsTarget) {
        return { command: nodeBin, prefixArgs: [jsTarget] }
      }
    }
  }

  return null
}

const ENV_OVERRIDE_KEYS: Record<ConcreteAiAssistBackend, string> = {
  claude: 'MINDTREE_CLAUDE_BIN',
  agy: 'MINDTREE_AGY_BIN',
  codex: 'MINDTREE_CODEX_BIN',
  gemini: 'MINDTREE_GEMINI_BIN'
}

export function resolveAiBackendCommand(
  backend: ConcreteAiAssistBackend,
  options?: {
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    homedir?: string
  }
): ResolvedCliCommand | null {
  const platform = options?.platform ?? process.platform
  const home = options?.homedir ?? os.homedir()
  const env = buildAugmentedEnv(options?.env ?? process.env, { platform, homedir: home })

  const rawOverride = env[ENV_OVERRIDE_KEYS[backend]]?.trim()
  const override = rawOverride?.replace(/^(['"])(.*)\1$/, '$2').trim()
  if (override) {
    if (platform === 'win32' && isRegularFile(override)) {
      if (/\.m?js$/i.test(override)) {
        const nodeBin = resolveNodeBinaryForWindows(env, home)
        if (nodeBin) return { command: nodeBin, prefixArgs: [override] }
      }
      if (/\.(?:cmd|bat|ps1)$/i.test(override)) {
        const jsTarget = parseJsTargetFromWrapper(override, /\.m?js$/i, env, home)
        if (jsTarget) {
          const nodeBin = resolveNodeBinaryForWindows(env, home)
          if (nodeBin) return { command: nodeBin, prefixArgs: [jsTarget] }
        }
      }
    }
    return { command: override, prefixArgs: [] }
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || path.win32.join(home, 'AppData', 'Local')
    const appData = env.APPDATA?.trim() || path.win32.join(home, 'AppData', 'Roaming')

    if (backend === 'agy') {
      const found = findExecutableInEnv(['agy.exe'], {
        env,
        platform,
        extraCandidates: [
          path.win32.join(localAppData, 'agy', 'bin', 'agy.exe'),
          path.win32.join(home, '.local', 'bin', 'agy.exe'),
          path.win32.join(home, '.antigravity', 'bin', 'agy.exe')
        ]
      })
      return found ? { command: found, prefixArgs: [] } : null
    }

    if (backend === 'claude') {
      const foundExe = findExecutableInEnv(['claude.exe'], {
        env,
        platform,
        extraCandidates: [
          path.win32.join(home, '.local', 'bin', 'claude.exe'),
          path.win32.join(localAppData, 'Programs', 'claude', 'claude.exe')
        ]
      })
      if (foundExe) return { command: foundExe, prefixArgs: [] }

      return findNodeJsEntrypointOnWindows({
        relativeSubpaths: [
          path.win32.join('node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
        ],
        extraJsPaths: [
          path.win32.join(
            appData,
            'npm',
            'node_modules',
            '@anthropic-ai',
            'claude-code',
            'cli.js'
          )
        ],
        wrapperNames: ['claude.cmd', 'claude.ps1'],
        expectedSuffixRe: /claude-code[\\/]cli\.m?js$/i,
        env,
        home
      })
    }

    if (backend === 'codex') {
      const nodeCmd = findNodeJsEntrypointOnWindows({
        relativeSubpaths: [path.win32.join('node_modules', '@openai', 'codex', 'bin', 'codex.js')],
        extraJsPaths: [
          path.win32.join(
            home,
            '.local',
            'codex-cli',
            'node_modules',
            '@openai',
            'codex',
            'bin',
            'codex.js'
          ),
          path.win32.join(
            appData,
            'npm',
            'node_modules',
            '@openai',
            'codex',
            'bin',
            'codex.js'
          )
        ],
        wrapperNames: ['codex.ps1', 'codex.cmd'],
        wrapperExtraDirs: [path.win32.join(home, '.codex', 'bin')],
        expectedSuffixRe: /codex\.m?js$/i,
        env,
        home
      })
      if (nodeCmd) return nodeCmd

      const foundExe = findExecutableInEnv(['codex.exe'], {
        env,
        platform,
        extraCandidates: [
          path.win32.join(home, '.codex', 'bin', 'codex.exe'),
          path.win32.join(home, '.local', 'bin', 'codex.exe')
        ]
      })
      return foundExe ? { command: foundExe, prefixArgs: [] } : null
    }

    // gemini on Windows
    const geminiNodeCmd = findNodeJsEntrypointOnWindows({
      relativeSubpaths: [
        path.win32.join('node_modules', '@google', 'gemini-cli', 'dist', 'index.js')
      ],
      extraJsPaths: [
        path.win32.join(
          appData,
          'npm',
          'node_modules',
          '@google',
          'gemini-cli',
          'dist',
          'index.js'
        )
      ],
      wrapperNames: ['gemini.cmd', 'gemini.ps1'],
      expectedSuffixRe: /gemini-cli[\\/]dist[\\/]index\.m?js$/i,
      env,
      home
    })
    if (geminiNodeCmd) return geminiNodeCmd

    const foundGeminiExe = findExecutableInEnv(['gemini.exe'], {
      env,
      platform,
      extraCandidates: [path.win32.join(home, '.local', 'bin', 'gemini.exe')]
    })
    return foundGeminiExe ? { command: foundGeminiExe, prefixArgs: [] } : null
  }

  // macOS & Linux
  const extraByBackend: Record<ConcreteAiAssistBackend, string[]> = {
    claude: [
      path.posix.join(home, '.local/bin/claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      path.posix.join(home, '.npm-global/bin/claude')
    ],
    agy: [
      path.posix.join(home, '.local/bin/agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
      path.posix.join(home, 'Applications/Antigravity.app/Contents/Resources/app/bin/agy'),
      path.posix.join(home, '.antigravity/bin/agy')
    ],
    codex: [
      path.posix.join(home, '.codex/bin/codex'),
      path.posix.join(home, '.local/bin/codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      path.posix.join(home, '.npm-global/bin/codex')
    ],
    gemini: [
      path.posix.join(home, '.local/bin/gemini'),
      '/opt/homebrew/bin/gemini',
      '/usr/local/bin/gemini',
      path.posix.join(home, '.npm-global/bin/gemini')
    ]
  }

  const found = findExecutableInEnv([backend], {
    env,
    platform,
    extraCandidates: extraByBackend[backend]
  })
  return found ? { command: found, prefixArgs: [] } : null
}

function stripEchoedPromptText(
  text: string,
  prompt?: string,
  options?: { truncatedHead?: boolean }
): string {
  const normalizedText = text.replace(/\r\n/g, '\n')
  const trimmedPrompt = prompt?.replace(/\r\n/g, '\n').trim() ?? ''
  if (!trimmedPrompt) return normalizedText

  const stripped =
    trimmedPrompt.length >= 16 && normalizedText.includes(trimmedPrompt)
      ? normalizedText.split(trimmedPrompt).join('\n')
      : normalizedText

  const promptLines = new Set(
    trimmedPrompt
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length >= 8)
  )
  if (promptLines.size === 0 && trimmedPrompt.length < 20 && !options?.truncatedHead) {
    return stripped
  }

  let sawFirstNonEmpty = false
  const keptLines = stripped.split('\n').filter((line) => {
    const trimmed = line.trim()
    if (!trimmed) return false
    const isFirstNonEmpty = !sawFirstNonEmpty
    sawFirstNonEmpty = true
    if (promptLines.has(trimmed)) return false
    if (trimmed.length >= 20 && trimmedPrompt.includes(trimmed)) return false
    if (options?.truncatedHead && isFirstNonEmpty && trimmed.length >= 8 && trimmedPrompt.includes(trimmed)) {
      return false
    }
    return true
  })
  return keptLines.join('\n')
}

export function extractErrorDiagnosticText(
  stderr: string,
  stdout: string,
  prompt?: string,
  options?: { stderrTruncated?: boolean }
): string {
  const cleanStderr = stripEchoedPromptText(stderr, prompt, {
    truncatedHead: options?.stderrTruncated
  }).trim()
  const cleanStdout = stripEchoedPromptText(stdout, prompt).trim()
  if (cleanStderr) {
    if (cleanStdout && cleanStdout.length <= MAX_SHORT_STDOUT_DIAGNOSTIC_CHARS) {
      return `${cleanStderr}\n${cleanStdout}`
    }
    return cleanStderr
  }
  return cleanStdout.slice(-2048)
}

export function isAuthFailureDiagnostic(
  stderr: string,
  stdout: string,
  prompt?: string,
  options?: { stderrTruncated?: boolean }
): boolean {
  const diagnostic = extractErrorDiagnosticText(stderr, stdout, prompt, options)
  return Boolean(diagnostic) && AUTH_FAILURE_RE.test(diagnostic)
}

function resolveWindowsTaskkill(): string {
  const systemRoot = process.env.SystemRoot?.trim() || process.env.SYSTEMROOT?.trim() || 'C:\\Windows'
  const candidate = path.win32.join(systemRoot, 'System32', 'taskkill.exe')
  return isRegularFile(candidate) ? candidate : 'taskkill'
}

function terminateProcessTree(
  child: ChildProcess,
  isChildClosed: () => boolean,
  onTreeKilled: () => void
): () => void {
  const pid = child.pid
  if (!pid) {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
    onTreeKilled()
    return () => {}
  }

  if (process.platform === 'win32') {
    let done = false
    const markDone = (): void => {
      if (done) return
      done = true
      onTreeKilled()
    }
    try {
      const killer = spawn(resolveWindowsTaskkill(), ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
      killer.on('error', () => {
        if (!isChildClosed()) {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
        markDone()
      })
      killer.on('close', (code) => {
        if (code !== 0 && !isChildClosed()) {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
        markDone()
      })
      return () => {}
    } catch {
      if (!isChildClosed()) {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
      markDone()
      return () => {}
    }
  }

  let done = false
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let sigkillTimer: ReturnType<typeof setTimeout> | undefined
  let postSigkillTimer: ReturnType<typeof setTimeout> | undefined
  const clearTimers = (): void => {
    if (pollTimer) clearInterval(pollTimer)
    if (sigkillTimer) clearTimeout(sigkillTimer)
    if (postSigkillTimer) clearTimeout(postSigkillTimer)
  }
  const markDone = (): void => {
    if (done) return
    done = true
    clearTimers()
    onTreeKilled()
  }

  const isGroupAlive = (): boolean => {
    try {
      process.kill(-pid, 0)
      return true
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'EPERM'
    }
  }

  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
  }

  pollTimer = setInterval(() => {
    if (!isGroupAlive()) {
      markDone()
    }
  }, 50)
  pollTimer.unref?.()

  sigkillTimer = setTimeout(() => {
    if (!isGroupAlive()) {
      markDone()
      return
    }
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    postSigkillTimer = setTimeout(() => {
      markDone()
    }, 100)
    postSigkillTimer.unref?.()
  }, 800)
  sigkillTimer.unref?.()

  return clearTimers
}

export function spawnCliOnce(params: {
  command: string
  args: readonly string[]
  stdinText?: string
  promptText?: string
  timeoutMs: number
  cwd?: string
  cleanClaudeEnv?: boolean
  outputFile?: string
  authExitCodes?: readonly number[]
}): Promise<BackendRunOutcome> {
  return new Promise((resolve) => {
    const env = buildAugmentedEnv()
    if (params.cleanClaudeEnv) {
      delete env.CLAUDECODE
      delete env.CLAUDE_CODE_ENTRYPOINT
    }

    const child = spawn(params.command, [...params.args], {
      env,
      cwd: params.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32'
    })

    let stdout = ''
    let stderr = ''
    let stderrTruncated = false
    let settled = false
    let timedOut = false
    let childClosed = false
    let treeKillDone = false
    let killWaitTimer: ReturnType<typeof setTimeout> | undefined
    let stopTreeKillTimers: (() => void) | undefined

    const finish = (value: BackendRunOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killWaitTimer) clearTimeout(killWaitTimer)
      if (stopTreeKillTimers && treeKillDone) stopTreeKillTimers()
      resolve(value)
    }

    const maybeFinishTimeout = (): void => {
      if (timedOut && childClosed && treeKillDone) {
        finish({ text: null, unsupportedFlag: false, authFailed: false })
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      stopTreeKillTimers = terminateProcessTree(
        child,
        () => childClosed,
        () => {
          treeKillDone = true
          maybeFinishTimeout()
        }
      )
      killWaitTimer = setTimeout(() => {
        finish({ text: null, unsupportedFlag: false, authFailed: false })
      }, PROCESS_TREE_KILL_WAIT_MS)
      killWaitTimer.unref?.()
    }, params.timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      const next = stderr + chunk
      if (next.length > MAX_STDERR_TAIL_CHARS) {
        stderrTruncated = true
        stderr = next.slice(-MAX_STDERR_TAIL_CHARS)
      } else {
        stderr = next
      }
    })
    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits before stdin finishes
    })
    child.on('error', () => finish({ text: null, unsupportedFlag: false, authFailed: false }))
    child.on('close', (code) => {
      childClosed = true
      if (timedOut) {
        maybeFinishTimeout()
        return
      }
      void (async () => {
        if (code === 0) {
          if (params.outputFile && existsSync(params.outputFile)) {
            try {
              const fromFile = (await readFile(params.outputFile, 'utf8')).trim()
              if (fromFile) {
                finish({ text: fromFile, unsupportedFlag: false, authFailed: false })
                return
              }
            } catch {
              // fall back to stdout
            }
          }
          if (stdout.trim()) {
            finish({ text: stdout.trim(), unsupportedFlag: false, authFailed: false })
            return
          }
        }
        const diagnostic = extractErrorDiagnosticText(
          stderr,
          stdout,
          params.promptText ?? params.stdinText,
          { stderrTruncated }
        )
        const authFailed =
          code !== 0 &&
          (AUTH_FAILURE_RE.test(diagnostic) ||
            (typeof code === 'number' && Boolean(params.authExitCodes?.includes(code))))
        finish({
          text: null,
          unsupportedFlag: code !== 0 && UNSUPPORTED_FLAG_RE.test(diagnostic),
          authFailed
        })
      })()
    })

    try {
      if (params.stdinText !== undefined) {
        child.stdin.write(params.stdinText)
      }
      child.stdin.end()
    } catch {
      finish({ text: null, unsupportedFlag: false, authFailed: false })
    }
  })
}

async function withTempWorkdir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {
      // ignore temp cleanup failure
    })
  }
}

function getRemainingRetryBudgetMs(startedAt: number, timeoutMs: number): number | null {
  const minRetryMs = Math.min(1_000, Math.max(100, Math.floor(timeoutMs * 0.1)))
  const remaining = timeoutMs - Math.max(0, Date.now() - startedAt)
  return remaining >= minRetryMs ? remaining : null
}

async function runConcreteLocalBackend(
  backend: ConcreteAiAssistBackend,
  prompt: string,
  timeoutMs: number
): Promise<BackendRunOutcome> {
  const resolved = resolveAiBackendCommand(backend)
  if (!resolved) {
    return { text: null, unsupportedFlag: false, authFailed: false }
  }
  const startedAt = Date.now()

  if (backend === 'claude') {
    const primaryArgs = fastFlagsSupported.claude
      ? [...resolved.prefixArgs, ...BASE_CLAUDE_ARGS, ...FAST_CLAUDE_EXTRA_ARGS]
      : [...resolved.prefixArgs, ...BASE_CLAUDE_ARGS]
    const first = await spawnCliOnce({
      command: resolved.command,
      args: primaryArgs,
      stdinText: prompt,
      promptText: prompt,
      timeoutMs,
      cleanClaudeEnv: true
    })
    if (first.text !== null || !fastFlagsSupported.claude || !first.unsupportedFlag) {
      return first
    }
    fastFlagsSupported.claude = false
    const retryTimeoutMs = getRemainingRetryBudgetMs(startedAt, timeoutMs)
    if (retryTimeoutMs === null) return first
    return spawnCliOnce({
      command: resolved.command,
      args: [...resolved.prefixArgs, ...BASE_CLAUDE_ARGS],
      stdinText: prompt,
      promptText: prompt,
      timeoutMs: retryTimeoutMs,
      cleanClaudeEnv: true
    })
  }

  if (backend === 'agy') {
    if (process.platform === 'win32' && prompt.length > WINDOWS_MAX_ARGV_PROMPT_CHARS) {
      return { text: null, unsupportedFlag: false, authFailed: false, skippedTooLong: true }
    }
    const timeoutSec = Math.max(10, Math.ceil(timeoutMs / 1000))
    const fastArgs = [
      ...resolved.prefixArgs,
      '--output-format',
      'text',
      '--disable-slash-commands',
      '--effort',
      'low',
      '--sandbox',
      '--print-timeout',
      `${timeoutSec}s`,
      `--print=${prompt}`
    ]
    const baseArgs = [
      ...resolved.prefixArgs,
      '--output-format',
      'text',
      '--disable-slash-commands',
      '--sandbox',
      `--print=${prompt}`
    ]
    return withTempWorkdir('orca-mindtree-agy-', async (tmpDir) => {
      const first = await spawnCliOnce({
        command: resolved.command,
        args: fastFlagsSupported.agy ? fastArgs : baseArgs,
        promptText: prompt,
        timeoutMs,
        cwd: tmpDir
      })
      if (first.text !== null || !fastFlagsSupported.agy || !first.unsupportedFlag) {
        return first
      }
      fastFlagsSupported.agy = false
      const retryTimeoutMs = getRemainingRetryBudgetMs(startedAt, timeoutMs)
      if (retryTimeoutMs === null) return first
      return spawnCliOnce({
        command: resolved.command,
        args: baseArgs,
        promptText: prompt,
        timeoutMs: retryTimeoutMs,
        cwd: tmpDir
      })
    })
  }

  if (backend === 'codex') {
    return withTempWorkdir('orca-mindtree-codex-', async (tmpDir) => {
      const outFile = path.join(tmpDir, 'last-message.txt')
      const fastArgs = [
        ...resolved.prefixArgs,
        'exec',
        '--ephemeral',
        '--ignore-user-config',
        '--ignore-rules',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '--web-search',
        'disabled',
        '--no-subagents',
        '--no-read-memories',
        '--effort',
        'low',
        '--output-last-message',
        outFile,
        '-C',
        tmpDir,
        '-'
      ]
      const baseArgs = [
        ...resolved.prefixArgs,
        'exec',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '--output-last-message',
        outFile,
        '-C',
        tmpDir,
        '-'
      ]
      const first = await spawnCliOnce({
        command: resolved.command,
        args: fastFlagsSupported.codex ? fastArgs : baseArgs,
        stdinText: prompt,
        promptText: prompt,
        timeoutMs,
        cwd: tmpDir,
        outputFile: outFile
      })
      if (first.text !== null || !fastFlagsSupported.codex || !first.unsupportedFlag) {
        return first
      }
      fastFlagsSupported.codex = false
      const retryTimeoutMs = getRemainingRetryBudgetMs(startedAt, timeoutMs)
      if (retryTimeoutMs === null) return first
      return spawnCliOnce({
        command: resolved.command,
        args: baseArgs,
        stdinText: prompt,
        promptText: prompt,
        timeoutMs: retryTimeoutMs,
        cwd: tmpDir,
        outputFile: outFile
      })
    })
  }

  // gemini
  const useStdinForLongPrompt =
    process.platform === 'win32' && prompt.length > WINDOWS_MAX_ARGV_PROMPT_CHARS
  const promptArg = useStdinForLongPrompt
    ? '请严格按标准输入中的要求直接输出结果。'
    : prompt
  const stdinText = useStdinForLongPrompt ? prompt : undefined
  const fastArgs = [
    ...resolved.prefixArgs,
    '-p',
    promptArg,
    '-o',
    'text',
    '--approval-mode',
    'plan',
    '--allowed-mcp-server-names',
    '__none__'
  ]
  const baseArgs = [...resolved.prefixArgs, '-p', promptArg, '-o', 'text']

  return withTempWorkdir('orca-mindtree-gemini-', async (tmpDir) => {
    const first = await spawnCliOnce({
      command: resolved.command,
      args: fastFlagsSupported.gemini ? fastArgs : baseArgs,
      stdinText,
      promptText: prompt,
      timeoutMs,
      cwd: tmpDir,
      authExitCodes: [41]
    })
    if (first.text !== null || !fastFlagsSupported.gemini || !first.unsupportedFlag) {
      return first
    }
    fastFlagsSupported.gemini = false
    const retryTimeoutMs = getRemainingRetryBudgetMs(startedAt, timeoutMs)
    if (retryTimeoutMs === null) return first
    return spawnCliOnce({
      command: resolved.command,
      args: baseArgs,
      stdinText,
      promptText: prompt,
      timeoutMs: retryTimeoutMs,
      cwd: tmpDir,
      authExitCodes: [41]
    })
  })
}

export async function runSilentLocalAi(
  prompt: string,
  timeoutMs: number,
  options?: {
    backend?: AiAssistBackend
    runBackend?: (
      backend: ConcreteAiAssistBackend,
      prompt: string,
      timeoutMs: number
    ) => Promise<BackendRunOutcome>
    now?: () => number
  }
): Promise<{ text: string | null; backendUsed?: ConcreteAiAssistBackend }> {
  const requested = normalizeAiAssistBackend(options?.backend)
  const runner = options?.runBackend ?? runConcreteLocalBackend
  const nowFn = options?.now ?? (() => Date.now())
  const candidates = selectBackendCandidateOrder(
    requested,
    requested === 'auto' ? lastSucceededBackend : null
  )
  const startedAt = nowFn()
  const totalBudgetMs =
    requested === 'auto'
      ? Math.max(timeoutMs, Math.min(timeoutMs * 2, MAX_AUTO_TOTAL_TIMEOUT_MS))
      : timeoutMs
  const minCandidateBudgetMs = Math.min(5_000, Math.max(100, Math.floor(timeoutMs * 0.2)))

  for (const backend of candidates) {
    const currentNow = nowFn()
    if (requested === 'auto') {
      const blockedUntil = backendCooldownUntil.get(backend)
      if (blockedUntil !== undefined && blockedUntil > currentNow) {
        continue
      }
    }

    const remainingMs = totalBudgetMs - Math.max(0, currentNow - startedAt)
    if (requested === 'auto' && remainingMs < minCandidateBudgetMs) {
      break
    }
    const candidateTimeoutMs =
      requested === 'auto' ? Math.min(timeoutMs, remainingMs) : timeoutMs

    const outcome = await runner(backend, prompt, candidateTimeoutMs)
    if (outcome.text !== null) {
      backendCooldownUntil.delete(backend)
      if (requested === 'auto') {
        lastSucceededBackend = backend
      }
      return { text: outcome.text, backendUsed: backend }
    }

    if (outcome.authFailed) {
      backendCooldownUntil.set(backend, nowFn() + AUTH_COOLDOWN_MS)
      if (lastSucceededBackend === backend) {
        lastSucceededBackend = null
      }
    }
  }

  return { text: null }
}

function parseSplitJson(raw: string): SplitCandidate[] | null {
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) return null
  try {
    const arr = JSON.parse(raw.slice(start, end + 1)) as unknown
    if (!Array.isArray(arr)) return null
    const out: SplitCandidate[] = []
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      const title = typeof obj.title === 'string' ? obj.title.trim() : ''
      if (title.length < 2) continue
      const role = normalizeBranchRole(obj.role)
      const prompt =
        typeof obj.prompt === 'string' && obj.prompt.trim()
          ? obj.prompt.trim().slice(0, 180)
          : role === 'explore'
            ? `查清「${title}」的现状、原因与边界，暂不动手改代码。`
            : role === 'implement'
              ? `按已定方向推进「${title}」的代码改动与验证，并汇报落地结果。`
              : `围绕「${title}」列出可行方案、对比利弊并给出推荐。`
      out.push({ title: title.slice(0, 32), role, prompt })
      if (out.length >= 6) break
    }
    return out.length > 0 ? out : null
  } catch {
    return null
  }
}

function parseParentOptionsJson(raw: string): ParentOptionCandidate[] | null {
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) return null
  try {
    const arr = JSON.parse(raw.slice(start, end + 1)) as unknown
    if (!Array.isArray(arr)) return null
    const out: ParentOptionCandidate[] = []
    const seen = new Set<string>()
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      const rawTitle = typeof obj.title === 'string' ? obj.title.trim() : ''
      if (rawTitle.length < 2) continue
      const title = rawTitle.length > 24 ? `${rawTitle.slice(0, 23).trimEnd()}…` : rawTitle
      const key = title.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const rawSummary =
        typeof obj.summary === 'string'
          ? obj.summary.trim()
          : typeof obj.prompt === 'string'
            ? obj.prompt.trim()
            : ''
      const summary = rawSummary.length > 140 ? `${rawSummary.slice(0, 139).trimEnd()}…` : rawSummary
      const suggestedRole =
        obj.suggestedRole !== undefined || obj.role !== undefined
          ? normalizeBranchRole(obj.suggestedRole ?? obj.role)
          : 'decision'
      out.push({ title, summary, suggestedRole })
      if (out.length >= 6) break
    }
    return out
  } catch {
    return null
  }
}

export function buildExtractParentOptionsPrompt(params: {
  parentTitle: string
  sourceText: string
}): string {
  const cleaned = cleanAssistantMessageForDistill(params.sourceText) || params.sourceText.trim()
  return [
    '你是「脉络 · MindTree」的父节点多选项提取助手。请仔细阅读下面父节点的 AI 回复内容，提取其中明确给出的 **2 到 5 个（最多 6 个）并列候选选项 / 备选方案 / 独立建议方向**，以便用户为每个选项创建一个独立子节点深入追问优缺点。',
    '核心要求：',
    '1. 严格只输出 JSON 数组，不要输出任何额外解释、开场白或 Markdown 代码块包裹。',
    '2. 数组每项格式：{"title":"不超过22字的中文选项名称（可保留方案A/方向1等前缀）","summary":"不超过100字的该选项核心做法与关键特点摘要","suggestedRole":"decision"}。',
    '3. 只提取真正并列、可独立对比或深入追问的候选方案/建议；**严禁**把「总结 / 核心结论 / 前置背景 / 现状说明 / 风险提示 / 注意事项 / 下一步 / 待办 / 客套话」当成选项提取进来。',
    '4. 如果原文并没有给出多个并列选项（例如只是单一事实回答、进度播报或只有 1 个单一结论），请严格返回空数组 `[]`，**绝对不要凭空编造选项**。',
    '5. `suggestedRole` 默认使用 `"decision"`（定方案）；仅当某个条目明显是纯调研疑问或明确代码改动落地时才可用 `"explore"` 或 `"implement"`。',
    '',
    `父节点标题：${params.parentTitle}`,
    '父节点回复正文：',
    cleaned.slice(0, 6500)
  ].join('\n')
}

const MAX_DISTILL_TRANSCRIPT_CHARS = Number.POSITIVE_INFINITY
const MAX_OWN_DIALOGUE_WITH_SUBTREE_CHARS = Number.POSITIVE_INFINITY
const MAX_OWN_DIALOGUE_WITH_PARENT_ONLY_CHARS = Number.POSITIVE_INFINITY

function formatTranscriptWithinBudget(
  messages: readonly ChatHistoryMessage[],
  budget = MAX_DISTILL_TRANSCRIPT_CHARS
): string {
  const formatted = messages.map((m, idx) => {
    const speaker = m.role === 'user' ? '用户' : 'Bot'
    return `[${idx + 1}] ${speaker}：${m.text.trim()}`
  })
  const full = formatted.join('\n\n')
  if (full.length <= budget) return full

  // Preserve the opening task message (index 0) and as many most-recent turns as fit
  const head = formatted[0].slice(0, Math.min(1400, Math.floor(budget * 0.22)))
  const remainingBudget = budget - head.length - 40
  const tailParts: string[] = []
  let tailLen = 0
  for (let i = formatted.length - 1; i >= 1; i -= 1) {
    const item = formatted[i]
    const extra = (tailParts.length > 0 ? 2 : 0) + item.length
    if (tailParts.length > 0 && tailLen + extra > remainingBudget) break
    if (tailParts.length === 0 && item.length > remainingBudget) {
      tailParts.unshift(item.slice(-remainingBudget))
      tailLen = remainingBudget
      break
    }
    tailParts.unshift(item)
    tailLen += extra
  }
  return `${head}\n\n…（中间较早轮次已压缩省略）…\n\n${tailParts.join('\n\n')}`
}

/**
 * Builds the prompt for full-history + unified lineage (parent + 2B subtree) distillation
 * into clean labeled lines (`1. <2~4字中文短标签>：<大白话结论>`).
 * Always runs unified input sanitization so auto-distill and manual-distill share identical inputs.
 * - Fresh mode (no substantive `previousConclusion`): concise on brief leaves, unlimited on subtrees.
 * - Incremental merge mode (substantive `previousConclusion` exists): injects existing historical
 *   conclusions as mandatory context and instructs the model to preserve uncontradicted historical
 *   decisions, update superseded items in place, deduplicate overlaps, and append genuinely new points.
 * - Pure parent / mixed mode (has 2B subtree): ALWAYS imposes NO item count or total-char cap,
 *   requiring complete coverage of historical conclusions AND every child/grandchild's change points.
 */
export function buildDistillPrompt(params: {
  nodeTitle: string
  nodePrompt?: string
  lastSaid: string
  messages?: readonly ChatHistoryMessage[]
  limited?: boolean
  previousConclusion?: string
  lineage?: DistillLineageContext
}): string {
  const cleanedMessages = filterDistillMessages(params.messages, Number.POSITIVE_INFINITY)
  const cleanedLastSaid = cleanAssistantMessageForDistill(params.lastSaid)
  const rawHistoricalEntries = parseHistoricalDistillEntries(params.previousConclusion)

  const hasOwnDialogue = cleanedMessages.length > 0 || cleanedLastSaid.length >= 6
  const leafCount = params.lineage?.descendants.length ?? 0
  const hasSubtree = leafCount > 0
  const isPureParentMode = !hasOwnDialogue && hasSubtree

  // For parent nodes, NEVER feed legacy unscoped/intermediate/duplicate bloat into the prompt;
  // only pass clean 1-to-1 entries aligned to current effective bottom-most leaves.
  const promptHistoricalEntries =
    hasSubtree && params.lineage
      ? filterParentHistoricalEntriesForPrompt(params.previousConclusion, params.lineage)
      : consolidateSingleNodeEntries(rawHistoricalEntries)
  const hasHistorical = promptHistoricalEntries.length > 0

  const cleanedPrev = hasHistorical
    ? hasSubtree
      ? formatDistilledEntries(promptHistoricalEntries)
      : formatSingleNodeConclusion(promptHistoricalEntries, {
          mode: 'merged',
          maxTotalChars: MAX_SINGLE_NODE_MERGED_CHARS
        })
    : ''

  const parentBlock = formatParentContextForPrompt(
    params.lineage?.parentContext,
    MAX_PARENT_CONTEXT_PROMPT_CHARS
  )
  const subtreeBudget = isPureParentMode
    ? MAX_SUBTREE_CONTEXT_PURE_PARENT_CHARS
    : MAX_SUBTREE_CONTEXT_WITH_DIALOGUE_CHARS
  const subtreeBlock = hasSubtree
    ? formatSubtreeContextForPrompt(params.lineage, subtreeBudget)
    : ''
  const ownDialogueBudget = hasSubtree
    ? MAX_OWN_DIALOGUE_WITH_SUBTREE_CHARS
    : parentBlock
      ? MAX_OWN_DIALOGUE_WITH_PARENT_ONLY_CHARS
      : MAX_DISTILL_TRANSCRIPT_CHARS

  const introLine = hasHistorical
    ? isPureParentMode
      ? `你是「脉络 · MindTree」的核心记录提炼助手。当前节点处于【增量合并与追加模式 · 纯父节点 1 对 1 收敛】，请严格以当前下方 ${leafCount} 个最底层有效子节点（leaf nodes）为准 1 对 1 各输出 1 条最核心结论：同一叶子按节点身份就地更新替换，严禁保留历史无归属旧条、中间层残余或同叶子重复条，生成清晰精准的「定论与核心记录」。`
      : hasSubtree
        ? `你是「脉络 · MindTree」的核心记录提炼助手。当前节点处于【增量合并与追加模式 · 父节点 1 对 1 收敛】，请严格以当前下方 ${leafCount} 个最底层有效子节点（leaf nodes）为准 1 对 1 各输出 1 条最核心结论（若父节点自身对话有独立于子树的结论，最多只精简补充 1 条），严禁保留历史无归属旧条、中间层残余或同叶子重复条。`
        : '你是「脉络 · MindTree」的核心记录提炼助手。当前节点处于【增量合并模式 · 单节点严格 1 条极简收口】，节点已存有历史定论。请把下方「节点已有历史定论」与最新完整对话做真正的语义融合（去旧留新）：保留仍成立的历史核心要点、用最终版本彻底替换被推翻或取代的旧方案/旧改动、融入新增核心结论，但最终必须收口为**严格只有 1 条**极简大白话结论，绝不拆成多条，也严禁直接丢弃仍成立的历史核心。'
    : isPureParentMode
      ? `你是「脉络 · MindTree」的核心记录提炼助手。当前节点处于【纯父节点综合归纳模式】（自身暂无独立对话），请严格按下方 ${leafCount} 个最底层有效子节点（leaf nodes）1 对 1 各提炼 1 条最核心的大白话结论（每个最底层子节点严格只输出 1 条，绝不把单个叶子拆成多条，也不重复累加中间层或历史无归属残余），用来填写「定论与核心记录」。`
      : hasSubtree
        ? `你是「脉络 · MindTree」的核心记录提炼助手。请按下方 ${leafCount} 个最底层有效子节点（leaf nodes）1 对 1 各提炼 1 条最核心结论（若父节点自身对话有独立于子树的结论，最多只精简补充 1 条核心信息），严禁继承历史无归属/中间层/重复残余，像跟朋友聊天一样用清晰大白话列出，用来填写「定论与核心记录」。`
        : '你是「脉络 · MindTree」的核心记录提炼助手。请看完下面这个分叉的完整对话，提炼出**严格只有 1 条**的极简大白话结论：直说最核心的结果（做了什么选择、选了什么方案、得出了什么结论、或修改了什么问题），剔除所有不相关内容、背景铺垫、次要细节与过程话术，用来填写「定论与核心记录」。'

  const rule1Line = hasSubtree
    ? hasHistorical
      ? `1. 严格采用「数字序号 + 2～4 字中文短标签 + 中文冒号 + 大白话结论」格式，每条独占一行并从 1. 连续编号；**不设总条数硬上限、不设总字数上限**（绝不强行压到 3～4 条），下方有 ${leafCount} 个最底层有效子节点就严格输出对应 1 对 1 条目，**每个最底层子节点严格只提炼 1 条最核心的一句话结论**（如「1. 结论：「节点标题」一句话核心结论」），同一底层叶子更新时就地替换、绝不叠成 2 条，绝不把单个叶子拆成多条，绝不保留非当前有效叶子的历史膨胀残余。示例：`
      : `1. 严格采用「数字序号 + 2～4 字中文短标签 + 中文冒号 + 大白话结论」格式，每条独占一行；**不设总条数硬上限、不设总字数上限**（绝不强行压到 3～4 条），严格按下方 ${leafCount} 个最底层有效子节点 1 对 1 各提炼 1 条最核心的一句话结论（如「1. 结论：「节点标题」一句话核心结论」），绝不把单个最底层子节点拆成多条。示例：`
    : hasHistorical
      ? '1. **严格只输出 1 条单行极简大白话（绝不换行、绝不拆成 2～4 条列表）**：不要加「1.」「2.」编号，不要加「结论：」「改动点：」等标签前缀，不要加「- 」「• 」项目符号；把仍成立的历史核心与新结论融合成 1～2 句顺口大白话（尽量 85 字以内，多个独立核心要点可用中文分号「；」简洁串联），绝不越合越多条。示例：'
      : '1. **严格只输出 1 条单行极简大白话（绝不换行、绝不拆成 2～4 条列表）**：不要加「1.」「2.」编号，不要加「结论：」「改动点：」等标签前缀，不要加「- 」「• 」项目符号；控制在 1～2 句顺口大白话（约 15～65 字），直说做了什么选择、选了什么方案、得出什么结论或修了什么问题。示例：'

  const exampleLines = hasSubtree
    ? [
        '   1. 结论：选中外框已改成亮紫色，不再和「聊着呢」撞色。',
        '   2. 改动点：保留原有状态色提示，并新增点击节点时的可读缩放下限。',
        '   3. 留意：已经打开着的大视图需要手动刷新一下页签。'
      ]
    : ['   选中外框已改成亮紫色，不再和「聊着呢」撞色，并新增点击节点时的可读缩放下限。']

  const rule2Line = hasSubtree
    ? '2. 短标签按实际内容灵活挑选最贴切的 2～4 字中文短词（如 结论、改动点、原因、方案、建议、留意、下一步、背景、取舍、兼容 等），不要死板硬凑固定套话，也不要写成“结论：1. ……”或重复标签。'
    : '2. 内容极度精炼、信息量克制：只说核心选择、拍板方案、关键结论或实质改动；主动剔除背景铺垫、次要细节、客套话和“留意/下一步/边缘提醒”等非核心边角信息（除非整个对话唯一的结论就是根因定位或风险提醒）。'

  const rule3Line = hasHistorical
    ? hasSubtree
      ? '3. 【父节点 1 对 1 收敛铁律】严格以当前有效最底层子节点为准，每个最底层子节点只输出 1 条最新核心结论（按「节点标题」就地更新替换）；除父节点自身独立对话最多补 1 条外，彻底清理历史无归属旧条、旧中间层汇总和同叶子重复残余。'
      : '3. 【单节点增量真合并铁律（去旧留新 + 收口为 1 条）】直抓真正核心（做了什么选择/选了什么方案/得了什么结论/修了什么问题）：同一话题/功能点若经历 V1 → V2 → V3 多次改版，必须只留最终版本 V3、彻底淘汰被取代的 V1/V2 旧版本；同时保留前面轮次定下、未被推翻的独立历史核心并与新结论融合成严格 1 条极简大白话。'
    : hasSubtree
      ? '3. 直抓真正核心：只保留实际改了什么/新增了什么能力/修了什么根因、最终拍板的决策内容与实质方案选择；不要挑开头铺垫废话或无实质意义的过渡句。同一话题若有多轮迭代修正，只保留最终版本、淘汰过时的中间改动，同时保留未被推翻的独立前置结论。'
      : '3. 直抓真正核心：只保留做了什么选择/选了什么方案/得了什么结论/修了什么问题；不要挑开头铺垫废话、过程说明或次要细节。同一话题若有多轮迭代修正，只保留最终版本、彻底淘汰过时的中间改动，最终收口为 1 条极简大白话。'

  const rule7Line = hasSubtree
    ? '7. 不要加任何开场白、标题、代码块、加粗星号、“- ”/“• ”项目符号或“【】”方括号；每条严格以“1. 标签：正文”开头。'
    : '7. 不要加任何开场白、标题、代码块、加粗星号、序号前缀（如“1. ”）、标签前缀（如“结论：”）、“- ”/“• ”项目符号或“【】”方括号；直接输出 1 行纯文本大白话结论即可。'

  const lines: string[] = [
    introLine,
    '核心要求：',
    rule1Line,
    ...exampleLines,
    rule2Line,
    rule3Line,
    '4. 像跟聪明朋友聊天一样说大白话，每条都必须是主谓完整的独立短句，严禁出现截断半句（如“插件会自动去”）或缺少主句谓语的条件残句（如“不管是 A、B，还是 C。”）。',
    '5. 严禁出现任何过程流水账、拍板代号与交付热更套话：绝不能写“拍板了 / 按你拍板的 / 按你的要求 / 1A + 2B + 3A / 一A二B / 方案一 / 方案A（必须直接写方案的实质内容）”、“改好了 / 修好了 / 已经彻底解决 / 全部落地 / 已安全合入主分支 / 本机插件已热更新生效 / 原地更新好了本机插件 / 你现在开着的大视图已经可以直接用上”、“已派发任务 / 已派出 / 已启动 Worker / 已完成任务 / 正在处理 / 派发回执 / 排查过程 / 完成后回来汇报”这类子聊窗过程废话。',
    '6. 严禁带入工具执行噪声、技术元信息、模板壳子与客套套话：绝不能出现模型名（如“用 Antigravity 的 Gemini 模型”）、文件路径、函数名/变量名、Worktree 或分支名、未提交/未推送状态、单测通过条数、“🚀 已派出 / ✅ 改好了 / 💡 直接说结论”、残留 Markdown（`---`、`### 改了什么`）、以及“需要看改动文件清单或技术细节随时告诉我 / 球在你这边”等废话。（注意：若节点本身讨论的功能就是“插件热更新机制”或“方案锁定校验”，须保留该功能实质内容，仅去掉交付状态套话。）',
    rule7Line
  ]

  let extraRuleNo = 8
  if (parentBlock) {
    lines.push(
      `${extraRuleNo}. 上级背景仅作背景定位与前提约束，严禁把父节点目标或父节点定论抄成当前节点结论。`
    )
    extraRuleNo += 1
  }
  if (subtreeBlock) {
    const ownParentClause = isPureParentMode
      ? `当前父节点本身无独立对话，请严格输出与下方 ${leafCount} 个最底层有效子节点 1 对 1 对应的 ${leafCount} 条结论（每节点 1 条）。`
      : '当前父节点自身也开了独立对话：若存在独立于子树的自身核心结论，最多只精简补充 1 条核心信息（不要展开长篇）；其余条目严格与下方最底层有效子节点 1 对 1 对应。'
    lines.push(
      `${extraRuleNo}. 后代子树中的「已定案」最底层节点属于既成事实，每个最底层子节点严格只提炼 1 条最核心的一句话结论（用「节点标题」点明归属）；「已否决」属于排除边界，每个节点严格用 1 条“已否决「某节点」……”标明取舍（绝不能写成已采纳方案）。`,
      `${extraRuleNo + 1}. 严格执行「1 个最底层子节点 = 1 条结论」并公平覆盖全部 ${leafCount} 个最底层有效子节点（不设总条数硬上限，不得被前几个子节点占满导致后排遗漏，也绝不把单个叶子拆成多条、绝不重复累加中间层汇总文本）。${ownParentClause} 绝不要输出“另有 N 个节点进行中/待拍板”等过程播报。`
    )
  }

  lines.push('', `当前分叉议题：${params.nodeTitle}`)

  if (params.nodePrompt?.trim()) {
    lines.push(`分叉初始问题：${params.nodePrompt.trim().slice(0, 240)}`)
  }

  if (parentBlock) {
    lines.push('', parentBlock)
  }

  if (hasHistorical) {
    lines.push(
      '',
      params.limited
        ? '【节点已有历史定论 & 滚动前情锚点（对话超过最近 100 条窗口，必须保留仍成立的历史关键结论，仅更新已变更部分并去重追加新结论）】'
        : '【节点已有历史定论（重要输入上下文：未被推翻的关键结论与方案决策必须保留，结合最新对话/子树增量合并去重追加，严禁覆盖丢失）】'
    )
    if (params.limited) {
      lines.push(
        `分叉议题锚点：${params.nodeTitle}${params.nodePrompt?.trim() ? ` — ${params.nodePrompt.trim().slice(0, 180)}` : ''}`
      )
    }
    lines.push('上一版核心记录：', cleanedPrev)
  } else if (params.limited) {
    lines.push(
      '',
      '【滚动前情锚点（对话超过最近 100 条窗口，请结合下方最新记录提炼，保留仍成立的早期核心结论并修正已变更部分）】',
      `分叉议题锚点：${params.nodeTitle}${params.nodePrompt?.trim() ? ` — ${params.nodePrompt.trim().slice(0, 180)}` : ''}`
    )
  }

  if (subtreeBlock) {
    lines.push('', subtreeBlock)
  }

  if (cleanedMessages.length > 0) {
    lines.push(
      '',
      '分叉完整对话记录：',
      formatTranscriptWithinBudget(cleanedMessages, ownDialogueBudget)
    )
  } else if (cleanedLastSaid) {
    lines.push(
      '',
      'Bot 最新回复：',
      cleanedLastSaid
    )
  }

  return lines.join('\n')
}

export { normalizeDistilledConclusion }

/**
 * Alias kept for backward compatibility with existing callers/tests.
 * Normalizes raw LLM output into clean labeled plain-language lines (`1. <标签>：<正文>`)
 * without preambles, mixed bullets, duplicate prefixes, code fences, or process/meta noise.
 */
export function normalizeDistilledBullets(raw: string): string {
  return normalizeDistilledConclusion(raw)
}

export function createAiAssist(options?: {
  invokeModel?: StatelessTextModelFn
  defaultBackend?: AiAssistBackend
  timeoutMs?: number
  distillTimeoutMs?: number
}): AiAssist {
  const customInvoke = options?.invokeModel
  const defaultBackend = normalizeAiAssistBackend(options?.defaultBackend)
  const timeoutMs = options?.timeoutMs ?? 45_000
  const hasExplicitDistillTimeout = options?.distillTimeoutMs !== undefined
  const distillTimeoutMs = options?.distillTimeoutMs ?? options?.timeoutMs ?? 45_000

  async function invokeWithBackend(
    prompt: string,
    callTimeoutMs: number,
    requestedBackend?: AiAssistBackend
  ): Promise<{ text: string | null; backendUsed?: ConcreteAiAssistBackend }> {
    const effectiveBackend =
      requestedBackend !== undefined ? normalizeAiAssistBackend(requestedBackend) : defaultBackend
    if (customInvoke) {
      const text = await customInvoke(prompt, callTimeoutMs, effectiveBackend)
      return { text }
    }
    return runSilentLocalAi(prompt, callTimeoutMs, { backend: effectiveBackend })
  }

  async function splitFirstLevel(params: {
    rootTitle: string
    sourceText: string
    enableAi: boolean
    backend?: AiAssistBackend
  }): Promise<AiSplitResult> {
    if (params.enableAi && params.sourceText.trim().length >= 16) {
      const prompt = [
        '你是一个方案决策拆解助手。请从下面的主线方案讨论中，提取 3 到 5 个最值得拆出来单独推进的第一层分叉。',
        '严格只输出 JSON 数组，不要输出任何额外解释或代码块包裹。数组每项格式：',
        '{"title":"不超过18字的中文分叉标题","role":"explore"或"decision"或"implement","prompt":"不超过80字的具体任务说明"}',
        '规则：搞懂问题/查原因/摸现状（不改代码）用 "explore"；方案选型/多选项权衡/拍板定方向用 "decision"；方向已定、直接改代码/修Bug/落地功能用 "implement"。',
        '',
        `主线主题：${params.rootTitle}`,
        '主线最新内容：',
        params.sourceText.slice(0, 2600)
      ].join('\n')

      try {
        const { text: raw, backendUsed } = await invokeWithBackend(
          prompt,
          timeoutMs,
          params.backend
        )
        if (raw) {
          const parsed = parseSplitJson(raw)
          if (parsed && parsed.length > 0) {
            return {
              candidates: parsed,
              source: 'ai',
              ...(backendUsed ? { backendUsed } : {})
            }
          }
        }
      } catch {
        // Silent fallback to local heuristic extractor
      }
    }

    return {
      candidates: extractSplitCandidatesHeuristic(params.sourceText, params.rootTitle),
      source: 'heuristic'
    }
  }

  async function extractParentOptions(params: {
    parentTitle: string
    sourceText: string
    enableAi: boolean
    mode?: 'auto' | 'heuristic'
    backend?: AiAssistBackend
  }): Promise<AiExtractOptionsResult> {
    const cleaned = (cleanAssistantMessageForDistill(params.sourceText) || params.sourceText).trim()
    if (!cleaned) {
      return { options: [], usedEngine: 'heuristic' }
    }

    const useAi = params.mode !== 'heuristic' && params.enableAi && cleaned.length >= 12
    if (useAi) {
      const prompt = buildExtractParentOptionsPrompt({
        parentTitle: params.parentTitle,
        sourceText: cleaned
      })
      try {
        const { text: raw, backendUsed } = await invokeWithBackend(
          prompt,
          timeoutMs,
          params.backend
        )
        if (raw) {
          const parsed = parseParentOptionsJson(raw)
          if (parsed !== null) {
            if (parsed.length > 0) {
              return {
                options: parsed,
                usedEngine: 'ai',
                ...(backendUsed ? { backendUsed } : {})
              }
            }
            // AI explicitly returned []: respect unless deterministic heuristic finds clear >=2 options
            const heuristicCheck = extractParentOptionsHeuristic(cleaned)
            if (heuristicCheck.length >= 2) {
              return { options: heuristicCheck, usedEngine: 'heuristic' }
            }
            return {
              options: [],
              usedEngine: 'ai',
              ...(backendUsed ? { backendUsed } : {})
            }
          }
        }
      } catch {
        // Silent fallback to dedicated local option heuristic
      }
    }

    return {
      options: extractParentOptionsHeuristic(cleaned),
      usedEngine: 'heuristic'
    }
  }

  async function distillConclusion(params: DistillConclusionInput): Promise<AiDistillResult> {
    const allowFallback = params.allowHeuristicFallback !== false
    const cleanedMessages = filterDistillMessages(params.messages, Number.POSITIVE_INFINITY)
    const cleanedLastSaid = cleanAssistantMessageForDistill(params.lastSaid)
    const historicalEntries = parseHistoricalDistillEntries(params.previousConclusion)
    const hasHistorical = historicalEntries.length > 0
    const hasSubstantiveAssistant =
      cleanedMessages.some((m) => m.role === 'assistant') || cleanedLastSaid.length >= 6
    const hasOwnInput =
      hasSubstantiveAssistant &&
      (cleanedMessages.length > 0 || cleanedLastSaid.length >= 12)
    const hasSubtreeInput = Boolean(
      params.lineage &&
        (params.lineage.descendants.length > 0 ||
          params.lineage.totalDecidedCount > 0 ||
          params.lineage.totalRejectedCount > 0)
    )
    const hasInput = hasOwnInput || hasSubtreeInput
    let aiFailureReason: string | undefined

    if (params.enableAi && hasInput) {
      const prompt = buildDistillPrompt({
        nodeTitle: params.nodeTitle,
        nodePrompt: params.nodePrompt,
        lastSaid: cleanedLastSaid,
        messages: cleanedMessages,
        limited: params.limited,
        previousConclusion: params.previousConclusion,
        lineage: params.lineage
      })

      try {
        const descendantCount = params.lineage?.descendants.length ?? 0
        const effectiveDistillTimeoutMs =
          !hasExplicitDistillTimeout && (descendantCount >= 8 || prompt.length > 6000)
            ? Math.min(75_000, Math.max(distillTimeoutMs, 45_000 + descendantCount * 1_000))
            : distillTimeoutMs
        const { text: raw, backendUsed } = await invokeWithBackend(
          prompt,
          effectiveDistillTimeoutMs,
          params.backend
        )
        if (raw) {
          if (hasSubtreeInput && params.lineage) {
            // Parent node with effective bottom-most subtree leaves:
            // ALWAYS strictly converge 1 leaf = 1 line (+ at most 1 independent own dialogue line),
            // never reviving legacy unscoped/intermediate/duplicate historical bloat.
            const aiEnforced = enforceParentLeafOneToOne(raw, params.lineage, {
              hasOwnDialogue: hasOwnInput,
              previousConclusion: params.previousConclusion,
              fallbackLeafEntries: extractSubtreeHeuristicEntryMap(params.lineage)
            })
            if (aiEnforced.length >= 6) {
              return {
                conclusion: aiEnforced,
                source: 'ai',
                ...(backendUsed ? { backendUsed } : {})
              }
            }
            aiFailureReason = '本机 AI 返回内容为空或不含有效结论'
          } else if (hasHistorical) {
            // Single node true consolidation: eliminate superseded V1/V2 revisions while preserving independent earlier cores,
            // strictly converging into 1 ultra-concise plain-language line.
            const aiSanityCheck = normalizeSingleNodeConclusion(raw, {
              mode: 'merged',
              maxTotalChars: MAX_SINGLE_NODE_MERGED_CHARS
            })
            if (aiSanityCheck.length >= 6) {
              const conversationBodies: string[] = []
              const assistantSources = cleanedMessages
                .filter((m) => m.role === 'assistant')
                .map((m) => m.text)
              if (assistantSources.length === 0 && cleanedLastSaid) {
                assistantSources.push(cleanedLastSaid)
              }
              for (const src of assistantSources) {
                const lines = expandInlineMarkdownBoundaries(src)
                  .split('\n')
                  .map((l) => l.trim())
                  .filter((l) => l.length > 0 && !/^[-*_]{3,}$/.test(l) && !/^```/.test(l))
                for (const line of lines) {
                  const extracted = extractLabeledDistillLine(line)
                  if (!extracted.body) continue
                  const parts = extracted.body
                    .split(/(?<=[。！？!?])/)
                    .map((p) => p.trim())
                    .filter((p) => p.length >= 6)
                  for (const part of parts) {
                    const sub = extractLabeledDistillLine(part)
                    if (sub.body.length >= 6 && !isNoisyDistillSentence(sub.body)) {
                      conversationBodies.push(sub.body)
                    }
                  }
                }
              }

              const merged = mergeDistilledConclusions(params.previousConclusion, raw, {
                preferIncomingOnMatch: true,
                unlimited: false,
                isHistoricalSupersededByConversation: (hist) =>
                  conversationBodies.some((body) => isSupersededHistoricalEntry(hist, { body })),
                maxTotalChars: MAX_SINGLE_NODE_MERGED_CHARS
              })
              if (merged.length >= 6) {
                return {
                  conclusion: merged,
                  source: 'ai',
                  ...(backendUsed ? { backendUsed } : {})
                }
              }
            }
            aiFailureReason = '本机 AI 返回内容为空或不含有效结论'
          } else {
            const normalized = normalizeSingleNodeConclusion(raw, {
              mode: 'fresh',
              maxTotalChars: MAX_SINGLE_NODE_FRESH_CHARS
            })
            if (normalized.length >= 6) {
              return {
                conclusion: normalized,
                source: 'ai',
                ...(backendUsed ? { backendUsed } : {})
              }
            }
            aiFailureReason = '本机 AI 返回内容为空或不含有效结论'
          }
        } else {
          aiFailureReason = '本机静默 AI 提炼超时或不可用'
        }
      } catch (err) {
        aiFailureReason = err instanceof Error ? err.message : String(err)
      }
    } else if (!params.enableAi) {
      aiFailureReason = '未启用本机静默 AI 提炼'
    } else if (!hasSubstantiveAssistant && !hasSubtreeInput) {
      aiFailureReason = '当前对话暂无有效结论（仅有过程播报）'
    }

    if (!allowFallback) {
      return {
        conclusion: '',
        source: 'heuristic',
        aiFailed: true,
        error: aiFailureReason || '本机静默 AI 提炼暂不可用'
      }
    }

    return {
      conclusion: distillConclusionHeuristic(
        params.lastSaid,
        params.nodeTitle,
        params.messages,
        params.lineage,
        params.previousConclusion
      ),
      source: 'heuristic',
      ...(aiFailureReason ? { aiFailed: true, error: aiFailureReason } : {})
    }
  }

  return {
    splitFirstLevel,
    extractParentOptions,
    distillConclusion
  }
}
