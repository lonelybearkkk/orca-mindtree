import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  buildAugmentedEnv,
  computeChatRuntimeMap,
  createOrcaCli,
  extractChatIdFromSendReceipt,
  formatWorktreeSelector,
  getEnvPathKey,
  getEnvPathValue,
  isActiveAgentState,
  isLocalDesktopWorktree,
  isPairedServerBrowserError,
  isPairedServerWorktree,
  isValidChatId,
  matchChatForNode,
  MINDTREE_SENDER_HANDLE,
  normalizeChatId,
  parseAutomationsListOutput,
  parseWaitingBotItemsOutput,
  rankLocalFallbackWorktrees,
  resolveOrcaBinary,
  sanitizeChatHistoryMessage,
  type ExecFileFn
} from './cli.ts'

describe('Orca CLI 安全封装层', () => {
  test('normalizeChatId 与 extractChatIdFromSendReceipt 兼容多种回执格式', () => {
    assert.equal(normalizeChatId('chat:orca_session_id:abc-123'), 'abc-123')
    assert.equal(normalizeChatId('orca_session_id:def-456'), 'def-456')

    assert.equal(
      extractChatIdFromSendReceipt({ ok: true, result: { chatId: 'chat:id-1' } }),
      'id-1'
    )
    assert.equal(
      extractChatIdFromSendReceipt({
        ok: true,
        result: { message: { to_handle: 'orca_session_id:id-2' } }
      }),
      'id-2'
    )
    assert.equal(
      extractChatIdFromSendReceipt({ ok: true, result: { chat: { id: 'id-3' } } }),
      'id-3'
    )
    assert.equal(
      extractChatIdFromSendReceipt({
        ok: true,
        result: { receipt: { recipientSessionId: 'orca_session_id:id-4' } }
      }),
      'id-4'
    )
    assert.equal(
      extractChatIdFromSendReceipt({ ok: true, result: { chatId: 'new' } }),
      undefined
    )
  })

  test('sendToNewChat 使用数组参数 + --body-file，自动清理临时文件并在回执缺省 chatId 时用 chats 差集精准捞回', async () => {
    const recordedCalls: Array<{ file: string; args: readonly string[] }> = []
    let capturedBodyFile = ''
    let listCallCount = 0

    const mockExec: ExecFileFn = async (file, args) => {
      recordedCalls.push({ file, args })
      if (args[0] === 'bot' && args[1] === 'chats') {
        listCallCount += 1
        if (listCallCount === 1) {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                chats: [{ id: 'existing-1', title: '旧聊窗', lastActivityAt: 1000 }]
              }
            }),
            stderr: ''
          }
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [
                {
                  id: 'home-chat-0',
                  title: 'Home',
                  lastActivityAt: Date.now() + 5000,
                  home: true
                },
                {
                  id: 'new-child-777',
                  title: 'plugin:mindtree: [脉络·拍板] 缓存选型',
                  lastActivityAt: Date.now()
                },
                { id: 'existing-1', title: '旧聊窗', lastActivityAt: 1000 }
              ]
            }
          }),
          stderr: ''
        }
      }

      if (args[0] === 'orchestration' && args[1] === 'send') {
        const fromIdx = args.indexOf('--from')
        assert.ok(fromIdx > 0, '必须显式传入 --from 避免插件后台报 calling terminal 错')
        assert.equal(args[fromIdx + 1], MINDTREE_SENDER_HANDLE)
        assert.ok(args.includes('--full'), '必须传入 --full 获取完整回执')
        const bodyIdx = args.indexOf('--body-file')
        assert.ok(bodyIdx > 0, '必须通过 --body-file 传递多行正文')
        capturedBodyFile = args[bodyIdx + 1]
        // Temp file must exist while CLI executes
        await access(capturedBodyFile)
        return {
          stdout: JSON.stringify({ ok: true, result: { delivered: true } }),
          stderr: ''
        }
      }

      throw new Error(`Unexpected command: ${args.join(' ')}`)
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })
    const res = await cli.sendToNewChat('架构助手', '[脉络·拍板] 缓存选型', '多行正文\n$(rm -rf /)')

    assert.equal(res.chatId, 'new-child-777')
    assert.ok(recordedCalls.some((c) => c.args.includes('--chat') && c.args.includes('new')))

    // Temp file must be deleted after completion
    let stillExists = true
    try {
      await access(capturedBodyFile)
    } catch {
      stillExists = false
    }
    assert.equal(stillExists, false, '临时 --body-file 必须在发送后立即清理')
  })

  test('sendToExistingChat 发现主聊窗已关闭时先 open 再带 --from 发送', async () => {
    const seq: string[] = []
    let sendArgs: readonly string[] = []
    const mockExec: ExecFileFn = async (_file, args) => {
      seq.push(args.slice(0, 3).join(' '))
      if (args[0] === 'orchestration' && args[1] === 'send') {
        sendArgs = args
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === '--bot') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [{ id: 'root-99', title: '主线', lastActivityAt: 1000, closed: true }]
            }
          }),
          stderr: ''
        }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })
    await cli.sendToExistingChat('架构助手', 'root-99', '合回主题', '合回正文')

    assert.deepEqual(seq, ['bot chats --bot', 'bot chats open', 'orchestration send --from'])
    const fromIdx = sendArgs.indexOf('--from')
    assert.equal(sendArgs[fromIdx + 1], MINDTREE_SENDER_HANDLE)
    assert.ok(sendArgs.includes('--full'))
  })

  test('formatWorktreeSelector 与 getActiveWorktree 兼容 Bot 文件夹工作区与 Git 代码工作区', async () => {
    assert.equal(
      formatWorktreeSelector('folder:e3c64c9c-de39-4bf7-99a9-774399437976'),
      'folder:e3c64c9c-de39-4bf7-99a9-774399437976'
    )
    assert.equal(
      formatWorktreeSelector('2e6d254b::/Users/test/repo'),
      'id:2e6d254b::/Users/test/repo'
    )
    assert.equal(formatWorktreeSelector('id:already-prefixed'), 'id:already-prefixed')

    const mockExec: ExecFileFn = async (_file, args) => {
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                { worktreeId: 'repo1::/a', isActive: false, displayName: 'main' },
                {
                  worktreeId: 'folder:bot-ws-1',
                  isActive: true,
                  displayName: '架构助手',
                  workspaceKind: 'folder-workspace'
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      throw new Error(`Unexpected: ${args.join(' ')}`)
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })
    const active = await cli.getActiveWorktree()
    assert.ok(active)
    assert.equal(active.worktreeId, 'folder:bot-ws-1')
    assert.equal(active.selector, 'folder:bot-ws-1')
  })

  test('createBrowserTab 在带 --worktree 失败时自动回退为省略 --worktree 打开到当前主窗口', async () => {
    const calls: string[][] = []
    const mockExec: ExecFileFn = async (_file, args) => {
      calls.push([...args])
      if (args.includes('--worktree')) {
        throw new Error('selector_not_found')
      }
      return {
        stdout: JSON.stringify({ ok: true, result: { browserPageId: 'page-fallback-1' } }),
        stderr: ''
      }
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })
    const res = await cli.createBrowserTab('http://127.0.0.1:4321/mindtree?token=abc', {
      worktreeSelector: 'folder:stale',
      focus: true
    })
    assert.equal(res.browserPageId, 'page-fallback-1')
    assert.equal(calls.length, 2)
    assert.equal(calls[0].includes('--worktree'), true)
    assert.equal(calls[1].includes('--worktree'), false)
  })

  test('isValidChatId 与 extractChatIdFromSendReceipt 严禁把 msg_... 消息 ID 或非聊窗 .id 当作 chatId', () => {
    assert.equal(isValidChatId('1100dd4b-1465-45da-8c4e-08a8463a7751'), true)
    assert.equal(isValidChatId('chat:1100dd4b-1465-45da-8c4e-08a8463a7751'), true)
    assert.equal(isValidChatId('orca_session_id:1100dd4b-1465-45da-8c4e-08a8463a7751'), true)
    assert.equal(isValidChatId('msg_51a75cbf57d4'), false)
    assert.equal(isValidChatId('chat:msg_51a75cbf57d4'), false)
    assert.equal(isValidChatId('orca_session_id:msg_51a75cbf57d4'), false)
    assert.equal(isValidChatId('new'), false)
    assert.equal(isValidChatId('bot:架构助手'), false)
    assert.equal(isValidChatId('plugin:mindtree'), false)
    assert.equal(isValidChatId('task_03235b385813'), false)
    assert.equal(isValidChatId('run_19afac27cca7'), false)
    assert.equal(isValidChatId('ctx_6a2d3a29b90a'), false)

    // Real --json --full receipt: result.message.id is msg_..., to_handle holds real session UUID
    assert.equal(
      extractChatIdFromSendReceipt({
        ok: true,
        result: {
          message: {
            id: 'msg_51a75cbf57d4',
            from_handle: 'plugin:mindtree',
            to_handle: 'orca_session_id:1100dd4b-1465-45da-8c4e-08a8463a7751'
          }
        }
      }),
      '1100dd4b-1465-45da-8c4e-08a8463a7751'
    )

    // When to_handle is bot:<name> and message.id is msg_..., MUST return undefined (trigger listChats fallback)
    assert.equal(
      extractChatIdFromSendReceipt({
        ok: true,
        result: {
          message: {
            id: 'msg_51a75cbf57d4',
            from_handle: 'plugin:mindtree',
            to_handle: 'bot:架构助手'
          },
          bot: { id: 'bot-internal-uuid' },
          receipt: { id: 'rcpt-999' }
        }
      }),
      undefined
    )

    // Even if chat.id is somehow polluted with msg_..., reject it
    assert.equal(
      extractChatIdFromSendReceipt({
        ok: true,
        result: { chat: { id: 'msg_bad999' } }
      }),
      undefined
    )
  })

  test('sendToNewChat 遇到含 msg_... 的真实回执时跳过消息 ID 并回查到真实聊窗 UUID', async () => {
    let listCallCount = 0
    const mockExec: ExecFileFn = async (_file, args) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        listCallCount += 1
        if (listCallCount === 1) {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                chats: [{ id: '4e023849-b4eb-4192-a5c6-b7dc435b6b6f', title: '主线', lastActivityAt: 1000 }]
              }
            }),
            stderr: ''
          }
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [
                {
                  id: '1100dd4b-1465-45da-8c4e-08a8463a7751',
                  title: 'plugin:mindtree: [脉络·拍板] 进入原聊窗失败',
                  lastActivityAt: Date.now()
                },
                { id: '4e023849-b4eb-4192-a5c6-b7dc435b6b6f', title: '主线', lastActivityAt: 1000 }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              message: {
                id: 'msg_69d00f614f63',
                from_handle: 'plugin:mindtree',
                to_handle: 'bot:架构助手',
                subject: '[脉络·拍板] 进入原聊窗失败'
              }
            }
          }),
          stderr: ''
        }
      }
      throw new Error(`Unexpected: ${args.join(' ')}`)
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec, lookupRetryDelayMs: 0 })
    const res = await cli.sendToNewChat('架构助手', '[脉络·拍板] 进入原聊窗失败', '排查内容')
    assert.equal(res.chatId, '1100dd4b-1465-45da-8c4e-08a8463a7751')
    assert.equal(res.chatTitle, 'plugin:mindtree: [脉络·拍板] 进入原聊窗失败')
  })

  test('sendToNewChat 回执只有 msg_... 且无法从 chats 回查到新聊窗时明确报错而非保存 msg_...', async () => {
    const mockExec: ExecFileFn = async (_file, args) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [{ id: '0b69b0c3-f806-4978-a761-1c367e43afe7', title: 'Home', lastActivityAt: 1000, home: true }]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { message: { id: 'msg_51a75cbf57d4', to_handle: 'bot:架构助手' } }
          }),
          stderr: ''
        }
      }
      throw new Error(`Unexpected: ${args.join(' ')}`)
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec, lookupRetryDelayMs: 0 })
    await assert.rejects(
      () => cli.sendToNewChat('架构助手', '[脉络·拍板] 幽灵分叉', '正文'),
      /未能从 Orca 聊窗列表回查到真实聊窗 ID/
    )
  })

  test('openChat / closeChat / sendToExistingChat 直接拒绝 msg_... 且 closeChat 兼容 result.chats refused', async () => {
    const calls: string[][] = []
    const mockExec: ExecFileFn = async (_file, args) => {
      calls.push([...args])
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'close') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              bot: '架构助手',
              chats: [
                {
                  chatId: '1100dd4b-1465-45da-8c4e-08a8463a7751',
                  title: 'plugin:mindtree: [脉络·拍板] 进入原聊窗失败',
                  status: 'refused',
                  reason: 'someone is looking at it'
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })
    await assert.rejects(() => cli.openChat('架构助手', 'msg_51a75cbf57d4'), /无效的聊窗 ID/)
    await assert.rejects(() => cli.closeChat('架构助手', 'msg_51a75cbf57d4'), /无效的聊窗 ID/)
    await assert.rejects(
      () => cli.sendToExistingChat('架构助手', 'msg_51a75cbf57d4', '主题', '正文'),
      /无效的聊窗 ID/
    )
    assert.equal(calls.length, 0, '绝不能将 msg_... 传给底层 Orca CLI')

    const closeRes = await cli.closeChat('架构助手', 'chat:1100dd4b-1465-45da-8c4e-08a8463a7751')
    assert.equal(closeRes.closed, false)
    assert.match(closeRes.reason ?? '', /looking at it/)
  })

  test('matchChatForNode 精准匹配带 plugin:mindtree: 前缀的历史分叉聊窗且不误伤无关节点', () => {
    const chats = [
      {
        id: '0b69b0c3-f806-4978-a761-1c367e43afe7',
        title: 'Home',
        lastActivityAt: 99999,
        home: true
      },
      {
        id: '1100dd4b-1465-45da-8c4e-08a8463a7751',
        title: 'plugin:mindtree: [脉络·拍板] 进入原聊窗失败',
        lastActivityAt: 50000,
        home: false
      },
      {
        id: '29b3b448-2334-417b-9858-da1e51ccaf16',
        title: 'plugin:mindtree: [脉络·问明白] 分叉派发bot报错',
        lastActivityAt: 40000,
        home: false,
        closed: true
      },
      {
        id: '33a4c559-1111-417b-9858-da1e51ccaf17',
        title: 'plugin:mindtree: [脉络·方案] 旧备选方案聊窗',
        lastActivityAt: 45000,
        home: false,
        closed: false
      },
      {
        id: '44b5d660-2222-417b-9858-da1e51ccaf18',
        title: 'plugin:mindtree: [脉络·改功能] 实现节点类型重构',
        lastActivityAt: 55000,
        home: false,
        closed: false
      }
    ]
    const tree = { rootId: 'root-1', title: 'Orca 决策树式 AI 交互', rootChatTitle: 'Orca 决策树式 AI 交互' }

    const m1 = matchChatForNode({
      node: {
        id: 'n1',
        role: 'decision',
        title: '进入原聊窗失败',
        chatTitle: '进入原聊窗失败',
        dispatchedAt: 49000
      },
      tree,
      chats
    })
    assert.equal(m1?.id, '1100dd4b-1465-45da-8c4e-08a8463a7751')

    const m2 = matchChatForNode({
      node: {
        id: 'n2',
        role: 'explore',
        title: '分叉派发bot报错',
        chatTitle: '分叉派发bot报错',
        dispatchedAt: 39000
      },
      tree,
      chats
    })
    assert.equal(m2?.id, '29b3b448-2334-417b-9858-da1e51ccaf16')

    // Legacy [脉络·方案] chat still self-heals for normalized decision node (or raw legacy option role)
    const mLegacyOption = matchChatForNode({
      node: {
        id: 'n3',
        role: 'decision',
        title: '旧备选方案聊窗',
        chatTitle: '旧备选方案聊窗',
        dispatchedAt: 44000
      },
      tree,
      chats
    })
    assert.equal(mLegacyOption?.id, '33a4c559-1111-417b-9858-da1e51ccaf17')

    // New [脉络·改功能] chat matches implement node
    const mImplement = matchChatForNode({
      node: {
        id: 'n4',
        role: 'implement',
        title: '实现节点类型重构',
        chatTitle: '实现节点类型重构',
        dispatchedAt: 54000
      },
      tree,
      chats
    })
    assert.equal(mImplement?.id, '44b5d660-2222-417b-9858-da1e51ccaf18')

    const mDemo = matchChatForNode({
      node: {
        id: 'demo-n',
        role: 'decision',
        title: '推送通道协议选型',
        chatTitle: '[脉络·拍板] 推送通道协议选型'
      },
      tree,
      chats
    })
    assert.equal(mDemo, undefined)
  })

  test('listChats 保留 lastTurn 字段，listChatRuntimeStates / computeChatRuntimeMap 精准识别活跃状态与多级子 Worker', async () => {
    assert.equal(isActiveAgentState('working'), true)
    assert.equal(isActiveAgentState('running'), true)
    assert.equal(isActiveAgentState('done'), false)
    assert.equal(isActiveAgentState('waiting'), false)
    assert.equal(isActiveAgentState('blocked'), false)
    assert.equal(isActiveAgentState('idle'), false)
    assert.equal(isActiveAgentState('exited'), false)

    const runtime = computeChatRuntimeMap([
      {
        orcaSessionId: 'chat-parent-active-child',
        paneKey: 'structured-agent-session-chat-parent-active-child:p1',
        parentPaneKey: null,
        state: 'done'
      },
      {
        orcaSessionId: 'worker-mid',
        paneKey: 'structured-agent-session-worker-mid:w1',
        parentPaneKey: 'structured-agent-session-chat-parent-active-child:p1',
        state: 'done'
      },
      {
        orcaSessionId: 'worker-leaf',
        paneKey: 'structured-agent-session-worker-leaf:w2',
        parentPaneKey: 'structured-agent-session-worker-mid:w1',
        state: 'working'
      },
      {
        orcaSessionId: 'chat-all-done',
        paneKey: 'structured-agent-session-chat-all-done:p2',
        parentPaneKey: null,
        state: 'done'
      },
      {
        orcaSessionId: 'worker-done',
        paneKey: 'structured-agent-session-worker-done:w3',
        parentPaneKey: 'structured-agent-session-chat-all-done:p2',
        state: 'done'
      },
      {
        orcaSessionId: 'chat-blocked',
        paneKey: 'structured-agent-session-chat-blocked:p3',
        parentPaneKey: null,
        state: 'blocked'
      }
    ])

    assert.equal(runtime['chat-parent-active-child']?.agentActive, false)
    assert.equal(runtime['chat-parent-active-child']?.hasActiveChildWorker, true)
    assert.equal(runtime['chat-all-done']?.agentActive, false)
    assert.equal(runtime['chat-all-done']?.hasActiveChildWorker, false)
    assert.equal(runtime['chat-blocked']?.agentActive, false)

    const mockExec: ExecFileFn = async (_file, args) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [
                {
                  id: 'c-1',
                  title: 'plugin:mindtree: [脉络·拍板] 状态同步',
                  lastActivityAt: 10000,
                  lastSaid: '已回复，请拍板。',
                  lastTurn: { state: 'settled', at: 10000, outcome: 'success' },
                  closed: false
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'folder:bot',
                  agents: [
                    {
                      orcaSessionId: 'c-1',
                      paneKey: 'pane-c1',
                      parentPaneKey: null,
                      state: 'done'
                    }
                  ]
                },
                {
                  worktreeId: 'repo::/main',
                  agents: [
                    {
                      orcaSessionId: 'w-1',
                      paneKey: 'pane-w1',
                      parentPaneKey: 'pane-c1',
                      state: 'working'
                    }
                  ]
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      throw new Error(`Unexpected: ${args.join(' ')}`)
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })
    const chats = await cli.listChats('架构助手', true)
    assert.deepEqual(chats[0]?.lastTurn, { state: 'settled', at: 10000, outcome: 'success' })

    const states = await cli.listChatRuntimeStates!()
    assert.equal(states['c-1']?.agentActive, false)
    assert.equal(states['c-1']?.hasActiveChildWorker, true)
  })

  test('readChatHistory 与 sanitizeChatHistoryMessage 过滤 tool 噪声、防前情提要污染并合理截断超长消息', async () => {
    const dispatchedUserMessage = [
      '──── From: PLUGIN:MINDTREE (plugin:mindtree) (handoff) ────',
      'Subject: [脉络·拍板] 自动沉淀核心记录',
      '# 前情提要（来自「脉络 · MindTree」决策树）',
      '',
      '**🎯 主线目标**：Orca 决策树式 AI 交互',
      '',
      '## 🔒 已有已锁定定论（请以此为前提，无需推翻）',
      '- 【其他无关分叉A】这是其他分叉的旧定论，绝不能污染当前分叉',
      '- 【其他无关分叉B】另一条不应该被误提炼的定论',
      '',
      '## 📌 本次分叉任务（⚖️ 拍板）',
      '- **脉络路径**：主线 → 自动沉淀核心记录',
      '- **核心议题**：自动沉淀核心记录',
      '- **具体要弄清 / 决策的点**：每轮完成后自动重炼 2-4 条要点并保护手改。',
      '',
      '## ✅ 期望回复方式',
      '请用大白话回复，无需调用 orca orchestration reply。',
      '[Payload: {"botRequest":{"from":"plugin:mindtree","chat":"new"}}]'
    ].join('\n')

    const cleanedFirst = sanitizeChatHistoryMessage('user', dispatchedUserMessage)
    assert.ok(!cleanedFirst.includes('已有已锁定定论'))
    assert.ok(!cleanedFirst.includes('其他无关分叉A'))
    assert.ok(!cleanedFirst.includes('期望回复方式'))
    assert.ok(!cleanedFirst.includes('[Payload:'))
    assert.ok(!cleanedFirst.includes('From: PLUGIN:MINDTREE'))
    assert.match(cleanedFirst, /自动沉淀核心记录/)
    assert.match(cleanedFirst, /每轮完成后自动重炼/)

    // Overly long single message preserves both head and tail
    const longBody = `开头重要背景。${'中间细节'.repeat(600)}最终核心拍板结论。`
    const truncated = sanitizeChatHistoryMessage('assistant', longBody, 300)
    assert.ok(truncated.length <= 320)
    assert.match(truncated, /开头重要背景/)
    assert.match(truncated, /中间略/)
    assert.match(truncated, /最终核心拍板结论/)

    let capturedArgs: readonly string[] = []
    const mockExec: ExecFileFn = async (_file, args) => {
      capturedArgs = args
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            orcaSessionId: 'orca_session_id:chat-uuid-99',
            limited: true,
            state: 'done',
            entries: [
              { kind: 'tool', name: 'Read', state: 'done' }, // claude bot tool entry: role is undefined
              { kind: 'message', role: 'user', text: dispatchedUserMessage },
              { kind: 'tool', role: undefined, name: 'Bash', text: 'noise' },
              { kind: 'message', role: 'assistant', text: '   ' },
              { kind: 'message', role: 'assistant', text: '推荐 1A 方案：沿用单文本框，每轮重炼 2～4 条要点。' },
              { kind: 'message', role: 'system', text: 'system prompt noise' },
              { kind: 'message', role: 'user', text: '确认用 1A，且手改冲突时给提示条。' },
              { kind: 'message', role: 'assistant', text: '明白，手改保护走 pendingAutoConclusion + 覆盖/忽略按钮。' }
            ]
          }
        }),
        stderr: ''
      }
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })
    const history = await cli.readChatHistory!('chat-uuid-99', { limit: 100 })
    assert.deepEqual(capturedArgs, [
      'agent',
      'read',
      'orca_session_id:chat-uuid-99',
      '--limit',
      '100',
      '--json'
    ])
    assert.equal(history.limited, true)
    assert.equal(history.state, 'done')
    assert.equal(history.messages.length, 4)
    assert.equal(history.messages[0].role, 'user')
    assert.ok(!history.messages[0].text.includes('其他无关分叉A'))
    assert.equal(history.messages[1].role, 'assistant')
    assert.equal(history.messages[3].role, 'assistant')
    assert.match(history.messages[3].text, /pendingAutoConclusion/)

    // Invalid chat ID rejected
    await assert.rejects(() => cli.readChatHistory!('msg_bad_id'), /无效的聊窗 ID/)
  })

  test('sanitizeChatHistoryMessage 彻底剔除派发回执、内部 worker_done、NO_REPLY、过渡播报与改动落点/单测/文末套话', () => {
    assert.equal(sanitizeChatHistoryMessage('assistant', 'NO_REPLY'), '')
    assert.equal(
      sanitizeChatHistoryMessage(
        'assistant',
        '🚀 **已派出**：去摸清核心记录框怎么运作，完成后马上回来汇报。'
      ),
      ''
    )
    assert.equal(
      sanitizeChatHistoryMessage(
        'assistant',
        '正在启动干活助手，确认派发成功后马上同步你。'
      ),
      ''
    )
    assert.equal(
      sanitizeChatHistoryMessage(
        'assistant',
        '任务已经回报完成，我先核验一下详细的验收证据、隐性设计取舍和插件运行状态，确认无误就马上整理成大白话向你汇报。'
      ),
      ''
    )
    assert.equal(
      sanitizeChatHistoryMessage(
        'assistant',
        '刚收到干活助手的反馈：仓库代码还没正式提交，独立子工作区是空的。我先看一眼主工作区里那个任务完结没有，再决定怎么稳妥推进。'
      ),
      ''
    )
    assert.equal(
      sanitizeChatHistoryMessage(
        'assistant',
        '主工作区里那个「提炼核心记录」任务还在跑，我已指示干活助手在独立子工作区里拉出基线继续并行改，改完测好再合并热更。'
      ),
      ''
    )
    assert.equal(
      sanitizeChatHistoryMessage(
        'user',
        '──── From: structworker_e4811dcd (worker_done) ────\nSubject: 完成任务\n改动了 src/ai.ts，48 条单测全绿。'
      ),
      ''
    )
    assert.equal(
      sanitizeChatHistoryMessage(
        'user',
        '检查 orca-mindtree 上是否有任何活跃的写代码 Worker（用 orca bot work list 核查 item 371）。'
      ),
      ''
    )

    const substantive = [
      '✅ **改好了**：已按你拍板的 1A 方案做好自动重炼核心记录。',
      '',
      '---',
      '',
      '### ✨ 改了什么',
      '- **自动重炼**：每轮聊完自动重炼 2～3 句大白话结论。',
      '',
      '### 📍 改动落点',
      '`orca-mindtree` 主工作区 / `main` 分支，目前还没提交、也没推送。',
      '',
      '### 🧪 测得怎样',
      '- 全部 48 条单测和 plugin check 全部通过。',
      '',
      '### 👉 下一步',
      '球在你这边——大视图已经自动切到新版，用顺手了告诉我一声要不要顺手提交代码。',
      '',
      '---',
      '',
      '📎 需要看改动文件清单或技术细节，随时告诉我。'
    ].join('\n')

    const cleaned = sanitizeChatHistoryMessage('assistant', substantive)
    assert.match(cleaned, /1A 方案/)
    assert.match(cleaned, /自动重炼/)
    assert.ok(!cleaned.includes('✅ **改好了**'))
    assert.ok(!cleaned.includes('改动落点'))
    assert.ok(!cleaned.includes('main` 分支'))
    assert.ok(!cleaned.includes('48 条单测'))
    assert.ok(!cleaned.includes('球在你这边'))
    assert.ok(!cleaned.includes('改动文件清单'))
  })

  test('closeChat 对已关闭聊窗完全幂等不误报，并准确区分新关闭、已关闭、被拒绝与真实异常', async () => {
    const id = '1100dd4b-1465-45da-8c4e-08a8463a7751'
    let mode:
      | 'closed'
      | 'already_closed_status'
      | 'refused_already_closed'
      | 'kept_already_closed'
      | 'cli_error_already_closed'
      | 'refused_active'
      | 'status_error'
      | 'cli_real_error' = 'closed'

    const mockExec: ExecFileFn = async () => {
      if (mode === 'closed') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { chats: [{ chatId: id, status: 'closed' }] }
          }),
          stderr: ''
        }
      }
      if (mode === 'already_closed_status') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { chats: [{ chatId: id, status: 'already_closed' }] }
          }),
          stderr: ''
        }
      }
      if (mode === 'refused_already_closed') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { chats: [{ chatId: id, status: 'refused', reason: 'chat is already closed' }] }
          }),
          stderr: ''
        }
      }
      if (mode === 'kept_already_closed') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { skipped: [{ id, reason: 'already closed' }] }
          }),
          stderr: ''
        }
      }
      if (mode === 'cli_error_already_closed') {
        return {
          stdout: JSON.stringify({ ok: false, error: 'Chat is already closed' }),
          stderr: ''
        }
      }
      if (mode === 'refused_active') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [{ chatId: id, status: 'refused', reason: 'someone is looking at it' }]
            }
          }),
          stderr: ''
        }
      }
      if (mode === 'status_error') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { chats: [{ chatId: id, status: 'not_found', reason: 'no such chat' }] }
          }),
          stderr: ''
        }
      }
      throw Object.assign(new Error('process failed'), { stderr: 'daemon unavailable' })
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })

    mode = 'closed'
    const rClosed = await cli.closeChat('架构助手', id)
    assert.deepEqual(rClosed, { closed: true })

    mode = 'already_closed_status'
    const rAlready1 = await cli.closeChat('架构助手', id)
    assert.equal(rAlready1.closed, true)
    assert.equal(rAlready1.alreadyClosed, true)

    mode = 'refused_already_closed'
    const rAlready2 = await cli.closeChat('架构助手', id)
    assert.equal(rAlready2.closed, true)
    assert.equal(rAlready2.alreadyClosed, true)

    mode = 'kept_already_closed'
    const rAlready3 = await cli.closeChat('架构助手', id)
    assert.equal(rAlready3.closed, true)
    assert.equal(rAlready3.alreadyClosed, true)

    mode = 'cli_error_already_closed'
    const rAlready4 = await cli.closeChat('架构助手', id)
    assert.equal(rAlready4.closed, true)
    assert.equal(rAlready4.alreadyClosed, true)

    mode = 'refused_active'
    const rRefused = await cli.closeChat('架构助手', id)
    assert.equal(rRefused.closed, false)
    assert.equal(rRefused.refused, true)
    assert.match(rRefused.reason ?? '', /looking at it/)

    mode = 'status_error'
    await assert.rejects(() => cli.closeChat('架构助手', id), /no such chat/)

    mode = 'cli_real_error'
    await assert.rejects(() => cli.closeChat('架构助手', id), /daemon unavailable/)
  })

  test('activateWorktree 兼容 Git 工作区、Bot 文件夹工作区与普通文件夹工作区终端兜底', async () => {
    const calls: string[][] = []
    const mockExec: ExecFileFn = async (_file, args) => {
      calls.push([...args])
      if (args[0] === 'worktree' && args[1] === 'activate') {
        return { stdout: JSON.stringify({ ok: true, result: { activated: true } }), stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'folder:bot-tech',
                  displayName: '架构助手',
                  isActive: false
                },
                {
                  worktreeId: 'folder:plain-dir',
                  displayName: '普通目录',
                  isActive: false
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === '--bot') {
        const bot = args[3]
        if (bot === '架构助手') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                chats: [
                  { id: 'chat-open-1', title: '子聊窗', lastActivityAt: 2000, closed: false },
                  { id: 'chat-home-0', title: 'Home', lastActivityAt: 1000, home: true, closed: false }
                ]
              }
            }),
            stderr: ''
          }
        }
        throw new Error('no such bot')
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        return { stdout: JSON.stringify({ ok: true, result: { focused: true } }), stderr: '' }
      }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { terminals: [{ handle: 'term_plain_1' }] }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'terminal' && args[1] === 'switch') {
        return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
      }
      throw new Error(`Unexpected: ${args.join(' ')}`)
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })

    // 1. Git worktree -> `orca worktree activate --worktree id:...`
    const gitOk = await cli.activateWorktree!('repo1::/tmp/repo')
    assert.equal(gitOk, true)
    assert.ok(
      calls.some(
        (c) => c[0] === 'worktree' && c[1] === 'activate' && c.includes('id:repo1::/tmp/repo')
      )
    )

    // 2. Bot folder workspace -> finds open home chat & focuses it
    const botOk = await cli.activateWorktree!('folder:bot-tech')
    assert.equal(botOk, true)
    assert.ok(
      calls.some(
        (c) =>
          c[0] === 'bot' &&
          c[1] === 'chats' &&
          c[2] === 'open' &&
          c[3] === 'chat-home-0' &&
          c.includes('--focus')
      )
    )

    // 3. Plain folder workspace -> falls back to `terminal switch`
    const plainOk = await cli.activateWorktree!('folder:plain-dir')
    assert.equal(plainOk, true)
    assert.ok(
      calls.some((c) => c[0] === 'terminal' && c[1] === 'switch' && c.includes('term_plain_1'))
    )
  })

  test('readChatHistory 默认保持 1800 字截断，显式传入 maxChars: 8000 时完整保留长回复中间选项', async () => {
    const padding = '详细评估维度与背景约束说明。'.repeat(85)
    const longReply = [
      '### 方案 A：弹窗内双模式',
      padding,
      '### 方案 B：复用顶栏拆叉',
      padding,
      '### 方案 C：画布虚线草稿组（中间关键选项）',
      '保留核心空间直觉但布局同步成本高。',
      padding,
      '### 方案 D：右侧栏快捷卡片',
      '适合高频轻量拆分场景。'
    ].join('\n\n')
    assert.ok(longReply.length > 3000, '构造的测试回复必须明显超过 1800 字')

    const mockExec: ExecFileFn = async (_file, args) => {
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              entries: [{ kind: 'message', role: 'assistant', text: longReply }],
              limited: false
            }
          }),
          stderr: ''
        }
      }
      throw new Error(`Unexpected: ${args.join(' ')}`)
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })
    const defaultHist = await cli.readChatHistory!('chat-long-1', { limit: 20 })
    assert.ok(defaultHist.messages[0].text.length <= 1860, '默认截断应维持 1800 字上限')
    assert.ok(defaultHist.messages[0].text.includes('…（中间略）…'))

    const relaxedHist = await cli.readChatHistory!('chat-long-1', { limit: 20, maxChars: 8000 })
    assert.ok(
      relaxedHist.messages[0].text.includes('方案 C：画布虚线草稿组（中间关键选项）'),
      '放宽至 8000 字时不得裁掉长回复中间的第 3/4 个选项'
    )
    assert.ok(relaxedHist.messages[0].text.includes('方案 D：右侧栏快捷卡片'))
    assert.equal(relaxedHist.messages[0].text.includes('…（中间略）…'), false)
  })

  test('closeChat 兼容真实 Orca CLI 契约：refused 返回 exitCode=1 + stdout ok:true 时准确解析原因、瞬态重试一次、no-such-chat 抛错供自愈、绝不泄露裸 Command failed', async () => {
    const id = '5552487b-4282-47c8-81af-6b983b7119a4'
    let execCount = 0
    let scenario:
      | 'exit1_looking_at'
      | 'exit1_open_items'
      | 'exit1_working'
      | 'exit1_no_such_chat'
      | 'exit1_transient_then_closed'
      | 'exit1_transient_twice'
      | 'exit1_already_closed'
      | 'bare_command_failed'
      | 'killed_timeout' = 'exit1_looking_at'

    const makeExit1RefusedError = (reason: string, status = 'refused') =>
      Object.assign(
        new Error(
          `Command failed: /Applications/Orca.app/Contents/Resources/bin/orca bot chats close ${id} --bot 架构助手 --json`
        ),
        {
          code: 1,
          stdout: JSON.stringify({
            id: 'req-1',
            ok: true,
            result: {
              bot: '架构助手',
              chats: [{ chatId: id, title: 'plugin:mindtree: [脉络·改功能] 点击节点自动聚焦', status, reason }]
            }
          }),
          stderr: ''
        }
      )

    const mockExec: ExecFileFn = async () => {
      execCount += 1
      if (scenario === 'exit1_looking_at') {
        throw makeExit1RefusedError('Someone is looking at it.')
      }
      if (scenario === 'exit1_open_items') {
        throw makeExit1RefusedError('It has open items.')
      }
      if (scenario === 'exit1_working') {
        throw makeExit1RefusedError('It is working, has a message waiting, or waits for an answer.')
      }
      if (scenario === 'exit1_no_such_chat') {
        throw makeExit1RefusedError('架构助手 has no such chat here.')
      }
      if (scenario === 'exit1_transient_then_closed') {
        if (execCount === 1) {
          throw makeExit1RefusedError('It changed while it was being closed. Try again.')
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { bot: '架构助手', chats: [{ chatId: id, status: 'closed' }] }
          }),
          stderr: ''
        }
      }
      if (scenario === 'exit1_transient_twice') {
        throw makeExit1RefusedError('Orca cannot tell yet whether it is working. Try again.')
      }
      if (scenario === 'exit1_already_closed') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { bot: '架构助手', chats: [{ chatId: id, status: 'already-closed' }] }
          }),
          stderr: ''
        }
      }
      if (scenario === 'bare_command_failed') {
        throw Object.assign(
          new Error(
            `Command failed: /Applications/Orca.app/Contents/Resources/bin/orca bot chats close ${id} --bot 架构助手 --json`
          ),
          { code: 1, stdout: '', stderr: '' }
        )
      }
      throw Object.assign(new Error('Command failed: /mock/orca ...'), {
        killed: true,
        signal: 'SIGTERM',
        stdout: '',
        stderr: ''
      })
    }

    const cli = createOrcaCli({
      binary: '/Applications/Orca.app/Contents/Resources/bin/orca',
      execFile: mockExec,
      closeRetryDelayMs: 0
    })

    // 1. exitCode=1 + Someone is looking at it. -> refused (no redundant retry)
    scenario = 'exit1_looking_at'
    execCount = 0
    const rLook = await cli.closeChat('架构助手', id)
    assert.deepEqual(rLook, { closed: false, refused: true, reason: 'Someone is looking at it.' })
    assert.equal(execCount, 1, '非瞬态原因不应重复调用 CLI')

    // 2. exitCode=1 + It has open items. -> refused (no redundant retry)
    scenario = 'exit1_open_items'
    execCount = 0
    const rItems = await cli.closeChat('架构助手', id)
    assert.deepEqual(rItems, { closed: false, refused: true, reason: 'It has open items.' })
    assert.equal(execCount, 1)

    // 3. exitCode=1 + working -> refused
    scenario = 'exit1_working'
    const rWorking = await cli.closeChat('架构助手', id)
    assert.equal(rWorking.closed, false)
    assert.equal(rWorking.refused, true)
    assert.match(rWorking.reason ?? '', /working/)

    // 4. exitCode=1 + has no such chat here. -> MUST throw so closeChatWithHeal can self-heal
    scenario = 'exit1_no_such_chat'
    execCount = 0
    await assert.rejects(() => cli.closeChat('架构助手', id), /has no such chat here/)
    assert.equal(execCount, 1)

    // 5. exitCode=1 + transient Try again. -> retries once and succeeds
    scenario = 'exit1_transient_then_closed'
    execCount = 0
    const rRetryOk = await cli.closeChat('架构助手', id)
    assert.deepEqual(rRetryOk, { closed: true })
    assert.equal(execCount, 2, '瞬态 Try again 应自动温和重试一次')

    // 6. exitCode=1 + transient twice -> stops after 1 retry and returns refused
    scenario = 'exit1_transient_twice'
    execCount = 0
    const rRetryStillRefused = await cli.closeChat('架构助手', id)
    assert.equal(rRetryStillRefused.closed, false)
    assert.equal(rRetryStillRefused.refused, true)
    assert.match(rRetryStillRefused.reason ?? '', /Try again/)
    assert.equal(execCount, 2, '最多重试一次，绝不无限循环')

    // 7. already-closed -> idempotent success
    scenario = 'exit1_already_closed'
    const rAlready = await cli.closeChat('架构助手', id)
    assert.deepEqual(rAlready, { closed: true, alreadyClosed: true })

    // 8. bare Command failed without stdout/stderr -> sanitized Chinese message without raw binary path
    scenario = 'bare_command_failed'
    await assert.rejects(
      () => cli.closeChat('架构助手', id),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        assert.match(msg, /Orca 命令执行未成功（退出码 1）/)
        assert.equal(msg.includes('/Applications/Orca.app'), false, '绝不向用户暴露本地二进制完整路径')
        assert.equal(msg.includes('Command failed:'), false, '绝不直接甩出原始 Command failed 命令行')
        return true
      }
    )

    // 9. killed / timeout -> clear Chinese timeout message
    scenario = 'killed_timeout'
    await assert.rejects(() => cli.closeChat('架构助手', id), /超时或被中断/)
  })

  test('listAutomations 与 listWaitingBotItems 精准解析双信号 JSON、强制带 --bot 参数且畸形数据安全降级', async () => {
    const calls: string[][] = []
    const mockExec: ExecFileFn = async (_file, args) => {
      calls.push([...args])
      if (args[0] === 'automations' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              automations: [
                {
                  id: 'auto-once-valid',
                  name: '合入热更接力（Item 403）',
                  enabled: true,
                  once: { by: 1_798_465_200_000 },
                  bot: {
                    botId: 'b1',
                    runsIn: 'chat',
                    chat: { sessionId: 'orca_session_id:chat-uuid-403', title: '分叉聊窗' }
                  }
                },
                {
                  id: 'auto-already-ran',
                  name: '已跑完接力',
                  enabled: true,
                  once: { by: 1_798_463_520_000 },
                  lastRunAt: 1_798_463_800_564,
                  bot: {
                    runsIn: 'chat',
                    chat: { sessionId: 'chat-uuid-ran' }
                  }
                },
                {
                  id: 'auto-recurring',
                  name: '每日巡检',
                  enabled: true,
                  rrule: '0 8 * * *',
                  bot: {
                    runsIn: 'chat',
                    chat: { sessionId: 'chat-uuid-daily' }
                  }
                },
                {
                  id: 'auto-no-chat',
                  name: '新建聊窗定时任务',
                  enabled: true,
                  once: { by: 1_798_466_000_000 },
                  bot: { runsIn: 'new' }
                },
                {
                  id: 'auto-bad-chat',
                  name: '非法 chatId 过滤',
                  enabled: true,
                  once: { by: 1_798_466_000_000 },
                  bot: { chat: { sessionId: 'msg_not_a_chat' } }
                }
              ]
            }
          }),
          stderr: ''
        }
      }

      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        assert.ok(args.includes('--bot'), '必须显式传入 --bot <name>')
        assert.equal(args.includes('--everyone'), false, '严禁仅传 --everyone')
        assert.ok(args.includes('--status') && args[args.indexOf('--status') + 1] === 'waiting')
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              botName: '架构助手',
              items: [
                {
                  uid: 'item-403',
                  number: 403,
                  title: '修复关窗报错',
                  status: 'waiting',
                  chat: { id: 'chat:chat-uuid-403', kind: 'chat' },
                  wait: { text: '等待主工作区空闲后接力合入', at: 1_798_463_797_176 },
                  links: [
                    {
                      kind: 'dispatch',
                      ref: 'ctx_111',
                      state: 'completed',
                      settledAt: 1_798_463_632_612
                    },
                    {
                      kind: 'automation',
                      ref: 'auto-once-valid',
                      name: '合入热更接力',
                      active: true,
                      wakesAt: 1_798_465_200_000
                    }
                  ]
                },
                {
                  uid: 'item-non-waiting',
                  status: 'in_progress',
                  chat: { id: 'chat-uuid-ignored' }
                },
                {
                  uid: 'item-bad-chat',
                  status: 'waiting',
                  chat: { id: 'msg_bad' }
                }
              ]
            }
          }),
          stderr: ''
        }
      }

      throw new Error(`Unexpected: ${args.join(' ')}`)
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })
    const autos = await cli.listAutomations!()
    assert.equal(autos.length, 3, '应过滤掉无 chat 或非法 chatId 的自动化')
    assert.equal(autos[0].id, 'auto-once-valid')
    assert.equal(autos[0].chatId, 'chat-uuid-403')
    assert.equal(autos[0].enabled, true)
    assert.equal(autos[0].onceBy, 1_798_465_200_000)
    assert.equal(autos[0].lastRunAt, undefined)
    assert.equal(autos[1].lastRunAt, 1_798_463_800_564)
    assert.equal(autos[2].onceBy, undefined)

    const items = await cli.listWaitingBotItems!('架构助手')
    assert.equal(items.length, 1, '应仅保留 status=waiting 且 chat.id 有效的事项')
    assert.equal(items[0].chatId, 'chat-uuid-403')
    assert.equal(items[0].waitText, '等待主工作区空闲后接力合入')
    assert.equal(items[0].waitAt, 1_798_463_797_176)
    assert.equal(items[0].links?.length, 2)
    assert.equal(items[0].links?.[1].kind, 'automation')
    assert.equal(items[0].links?.[1].active, true)
    assert.equal(items[0].links?.[1].wakesAt, 1_798_465_200_000)

    assert.deepEqual(calls[0], ['automations', 'list', '--json'])
    assert.deepEqual(calls[1], [
      'bot',
      'item',
      'list',
      '--bot',
      '架构助手',
      '--status',
      'waiting',
      '--json'
    ])

    // Graceful empty fallback on malformed / null payloads
    assert.deepEqual(parseAutomationsListOutput(null), [])
    assert.deepEqual(parseAutomationsListOutput({ ok: true, result: { automations: 'bad' } }), [])
    assert.deepEqual(parseWaitingBotItemsOutput(undefined), [])
    assert.deepEqual(parseWaitingBotItemsOutput({ ok: true, result: {} }), [])
  })

  test('resolveOrcaBinary 与 buildAugmentedEnv 跨平台兼容 Windows 与 macOS/Linux', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'orca-mindtree-cli-env-'))
    try {
      const fakeHome = path.join(tmp, 'home')
      const localAppData = path.join(fakeHome, 'AppData', 'Local')
      const orcaDir = path.join(localAppData, 'Programs', 'orca', 'resources', 'bin')
      await mkdir(orcaDir, { recursive: true })
      const fakeOrcaExe = path.join(orcaDir, 'orca.exe')
      await writeFile(fakeOrcaExe, 'stub', 'utf8')

      // ORCA_CLI_COMMAND 优先级高于 ORCA_CLI_PATH
      assert.equal(
        resolveOrcaBinary({
          platform: 'win32',
          homedir: fakeHome,
          env: {
            ORCA_CLI_COMMAND: 'C:\\orca\\orca.exe',
            ORCA_CLI_PATH: 'C:\\fallback\\orca.exe'
          }
        }),
        'C:\\orca\\orca.exe'
      )

      // 无环境变量时自动命中 Windows 安装路径
      assert.equal(
        resolveOrcaBinary({
          platform: 'win32',
          homedir: fakeHome,
          env: { LOCALAPPDATA: localAppData, Path: 'C:\\Windows\\System32' }
        }),
        fakeOrcaExe
      )

      // Windows 保留单一 Path 键（不产生 Path + PATH 双键），同时合并并去重 Path 与 PATH 两个大小写键
      const winEnv = buildAugmentedEnv(
        {
          Path: 'C:\\Windows\\System32;C:\\SharedTools',
          PATH: 'C:\\SharedTools;C:\\CustomBin',
          LOCALAPPDATA: localAppData
        },
        { platform: 'win32', homedir: fakeHome }
      )
      const pathKeys = Object.keys(winEnv).filter((k) => k.toLowerCase() === 'path')
      assert.deepEqual(pathKeys, ['Path'])
      assert.equal(getEnvPathKey(winEnv, 'win32'), 'Path')
      const winPathVal = getEnvPathValue(winEnv, 'win32')
      const winParts = winPathVal.split(';')
      assert.ok(winParts.includes('C:\\Windows\\System32'))
      assert.ok(winParts.includes('C:\\CustomBin'), '合并双键时绝不能丢失次级 PATH 中的目录')
      assert.equal(
        winParts.filter((p) => p.toLowerCase() === 'c:\\sharedtools').length,
        1,
        '重复目录应大小写不敏感去重'
      )
      assert.ok(winPathVal.includes(path.win32.join(localAppData, 'agy', 'bin')))
      assert.ok(winPathVal.includes(';'))

      // macOS 使用 PATH 键并用冒号拼接常用 Homebrew / Antigravity 目录
      const macEnv = buildAugmentedEnv(
        { PATH: '/usr/bin:/bin' },
        { platform: 'darwin', homedir: '/Users/tester' }
      )
      assert.equal(getEnvPathKey(macEnv, 'darwin'), 'PATH')
      assert.ok(macEnv.PATH?.includes('/opt/homebrew/bin'))
      assert.ok(macEnv.PATH?.includes('/Users/tester/.local/bin'))
      assert.ok(macEnv.PATH?.includes('/Applications/Antigravity.app/Contents/Resources/app/bin'))
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('listWorktrees、配对服务器识别与本地回退排序精准区分 WSL/配对服务器、SSH 与本地工作区', async () => {
    assert.equal(isPairedServerWorktree({ hostId: 'local', environmentId: 'local' }), false)
    assert.equal(isPairedServerWorktree({ hostId: 'ssh:abc', environmentId: 'local' }), false)
    assert.equal(
      isPairedServerWorktree({ hostId: 'runtime:wsl-1', environmentId: 'relayed-wsl:ubuntu' }),
      true
    )
    assert.equal(isPairedServerWorktree({ addressEnvironment: 'paired-server-1' }), true)

    assert.equal(
      isPairedServerBrowserError(
        new Error('此工作区在配对服务器上运行，请使用该服务器的浏览器标签页')
      ),
      true
    )
    assert.equal(
      isPairedServerBrowserError(
        new Error("This workspace runs on a paired server. Use that server's browser tabs.")
      ),
      true
    )
    assert.equal(isPairedServerBrowserError(new Error('selector_not_found')), false)

    const calls: string[][] = []
    const mockExec: ExecFileFn = async (_file, args) => {
      calls.push([...args])
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'wsl-repo::/home/u/proj',
                  displayName: 'wsl-proj',
                  workspaceKind: 'git',
                  hostId: 'runtime:wsl-ubuntu',
                  isActive: true,
                  isArchived: false,
                  environment: { id: 'relayed-wsl:ubuntu', name: 'Ubuntu' },
                  address: { environment: 'relayed-wsl:ubuntu', worktree: 'id:wsl-repo::/home/u/proj' }
                },
                {
                  worktreeId: 'ssh-repo::/srv/proj',
                  displayName: 'ssh-proj',
                  workspaceKind: 'git',
                  hostId: 'ssh:h100',
                  isActive: false,
                  isArchived: false,
                  environment: { id: 'local', name: 'local' }
                },
                {
                  worktreeId: 'folder:plain-local',
                  displayName: '本地文件夹',
                  workspaceKind: 'folder-workspace',
                  hostId: 'local',
                  isActive: false,
                  isArchived: false,
                  environment: { id: 'local', name: 'local' }
                },
                {
                  worktreeId: 'local-repo::C:\\proj',
                  displayName: 'main',
                  workspaceKind: 'git',
                  hostId: 'local',
                  isActive: false,
                  isArchived: false,
                  environment: { id: 'local', name: 'local' }
                },
                {
                  worktreeId: 'folder:bot-archived',
                  displayName: '归档Bot',
                  bot: '归档Bot',
                  workspaceKind: 'folder-workspace',
                  hostId: 'local',
                  isActive: false,
                  isArchived: true,
                  environment: { id: 'local', name: 'local' }
                },
                {
                  worktreeId: 'folder:bot-other',
                  displayName: '前端助手',
                  bot: '前端助手',
                  workspaceKind: 'folder-workspace',
                  hostId: 'local',
                  isActive: false,
                  isArchived: false,
                  environment: { id: 'local', name: 'local' }
                },
                {
                  worktreeId: 'folder:bot-arch',
                  displayName: '架构师工作区',
                  bot: '架构助手',
                  workspaceKind: 'folder-workspace',
                  hostId: 'local',
                  isActive: false,
                  isArchived: false,
                  environment: { id: 'local', name: 'local' }
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'browser' && args[1] === 'tab' && args[2] === 'create') {
        throw new Error('local_tab_failed')
      }
      throw new Error(`Unexpected: ${args.join(' ')}`)
    }

    const cli = createOrcaCli({ binary: '/mock/orca', execFile: mockExec })
    const all = await cli.listWorktrees!()
    const active = all.find((w) => w.isActive)
    assert.ok(active)
    assert.equal(active.isPairedServer, true)
    assert.equal(active.environmentName, 'Ubuntu')
    assert.equal(isLocalDesktopWorktree(active), false)

    const sshRow = all.find((w) => w.worktreeId === 'ssh-repo::/srv/proj')!
    assert.equal(sshRow.isPairedServer, false)
    assert.equal(isLocalDesktopWorktree(sshRow), false)

    const ranked = rankLocalFallbackWorktrees(all, '架构助手')
    assert.deepEqual(
      ranked.map((w) => w.worktreeId),
      ['folder:bot-arch', 'folder:bot-other', 'local-repo::C:\\proj', 'folder:plain-local']
    )

    // listWorktrees({ environment: 'local' }) passes --environment local
    await cli.listWorktrees!({ environment: 'local' })
    assert.deepEqual(calls.at(-1), ['worktree', 'ps', '--environment', 'local', '--json'])

    // createBrowserTab with fallbackToActive: false MUST NOT retry without --worktree
    const beforeTabCalls = calls.length
    await assert.rejects(
      () =>
        cli.createBrowserTab('http://127.0.0.1:4321/mindtree?token=abc', {
          worktreeSelector: 'folder:bot-arch',
          focus: true,
          fallbackToActive: false
        }),
      /local_tab_failed/
    )
    assert.equal(calls.length - beforeTabCalls, 1)
  })
})
