import type {
  BotChatInfo,
  BotInfo,
  ConcreteAiAssistBackend,
  ExtractParentOptionsResult,
  MindTree,
  MindTreeSettings,
  SplitCandidate,
  UserPrefs
} from './core/types.ts'

export interface DispatchNodeResult {
  nodeId: string
  ok: boolean
  chatId?: string
  chatTitle?: string
  botName: string
  isFollowUp?: boolean
  healed?: boolean
  dispatchCount?: number
  unlockedAncestorIds?: string[]
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'mindtree.loadState': {
      output: {
        trees: MindTree[]
        prefs: UserPrefs
        settings: MindTreeSettings
      }
    }
    'mindtree.saveState': {
      input: {
        trees: MindTree[]
        prefs: UserPrefs
      }
      output: { ok: true }
    }
    'mindtree.listBots': {
      output: { bots: BotInfo[] }
    }
    'mindtree.listChats': {
      input: { botName: string; includeClosed?: boolean }
      output: { botName: string; chats: BotChatInfo[] }
    }
    'mindtree.openChat': {
      input: {
        botName: string
        chatId: string
        focus?: boolean
        treeId?: string
        nodeId?: string
      }
      output: { ok: true; chatId?: string; healed?: boolean }
    }
    'mindtree.closeChat': {
      input: { botName: string; chatId: string; treeId?: string; nodeId?: string }
      output: {
        closed: boolean
        alreadyClosed?: boolean
        refused?: boolean
        reason?: string
        chatId?: string
      }
    }
    'mindtree.splitBranches': {
      input: {
        treeId: string
        sourceText?: string
      }
      output: {
        candidates: SplitCandidate[]
        source: 'ai' | 'heuristic'
        backendUsed?: ConcreteAiAssistBackend
        contextPreview: string
      }
    }
    'mindtree.extractParentOptions': {
      input: {
        treeId: string
        parentId: string
        customText?: string
        mode?: 'auto' | 'heuristic'
      }
      output: ExtractParentOptionsResult
    }
    'mindtree.dispatchNodes': {
      input: {
        treeId: string
        nodeIds: string[]
        targetBotName: string
        referenceNodeIds?: string[]
        followUpInstruction?: string
      }
      output: {
        tree: MindTree
        results: DispatchNodeResult[]
      }
    }
    'mindtree.refreshChatting': {
      input: { treeId?: string }
      output: {
        tree?: MindTree
        trees?: MindTree[]
        changedNodeIds: string[]
        waitingNodeIds?: string[]
        queuedNodeIds?: string[]
        timedOutNodeIds?: string[]
        chattingNodeIds?: string[]
        autoClosedNodeIds?: string[]
      }
    }
    'mindtree.distillConclusion': {
      input: {
        treeId: string
        nodeId: string
      }
      output: {
        conclusion: string
        source: 'ai' | 'heuristic'
        backendUsed?: ConcreteAiAssistBackend
        lastSaid: string
      }
    }
    'mindtree.mergeToMain': {
      input: {
        treeId: string
        nodeIds: string[]
        summaryText: string
      }
      output: {
        tree: MindTree
        chatId?: string
        botName: string
      }
    }
    'mindtree.openMainView': {
      input: {
        treeId?: string
        theme?: 'light' | 'dark'
      }
      output: {
        ok: true
        url: string
        reused: boolean
        browserPageId?: string
        fallbackWorkspaceName?: string
        fallbackWorkspaceActivated?: boolean
      }
    }
    'mindtree.getMainViewStatus': {
      output: {
        running: boolean
        connectedClients: number
        url?: string
      }
    }
  }

  interface PluginPanelEvents {
    'mindtree.stateChanged': {
      activeTreeId?: string
      updatedAt: number
    }
    'mindtree.mainViewStatus': {
      running: boolean
      connectedClients: number
    }
  }
}
