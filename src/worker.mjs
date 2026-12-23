import { claudeChat } from './claude-cli.mjs'
/**
 * 白纸 (Baizhi) Trusted Worker
 *
 * Manages:
 * - Persistent sessions, artifacts, preferences, and connection configs via storage:own
 * - Encrypted API keys via secrets:own (never written to storage:own, never sent back to panel)
 * - Generic Pi strict isolated auto-discovery + optional user-configured Pi model filter
 * - Direct API (OpenAI Chat Completions / OpenAI Responses) streaming & stateless title gen
 * - Strict session isolation, model/connection switch enforcement, and late-response dropping
 */

import {
  nativeRoutes,
  createCatalog,
  claudeLimit,
  parsePiModelFilter,
  matchesPiModelFilter,
  orderPiModels,
  filterNativePiModels
} from './catalog.mjs'
import { randomUUID } from 'node:crypto'
import {
  CONNECTION_PROTOCOLS,
  normalizeEndpointUrl,
  sanitizeMessages,
  defaultArtifactTitle
} from './state.mjs'
import {
  directSendChat,
  directListModels,
  directSuggestTitle,
  cleanSuggestedTitle
} from './direct-api.mjs'
import {
  detectPiRuntime,
  piSendChat,
  piListModels,
  piSuggestTitle,
  deleteBaizhiPiSessionFile,
  getDefaultPiRuntimeRoot
} from './pi-runtime.mjs'

const KEYS = {
  CONNECTIONS: 'bz:connections',
  SESSIONS: 'bz:sessions',
  ARTIFACTS: 'bz:artifacts',
  UI: 'bz:ui',
  PREFS: 'bz:prefs'
}

const VALID_PROTOCOLS = new Set(Object.values(CONNECTION_PROTOCOLS))

let activeCleanup = null

function createBlankSession({ connectionId = '', model = '', connectionVersion = '' } = {}) {
  const now = Date.now()
  return {
    id: randomUUID(),
    title: '',
    titleSource: 'default',
    connectionId,
    model,
    connectionVersion,
    messages: [],
    providerSessionId: null,
    providerSessionFile: null,
    lastSavedArtifactId: null,
    createdAt: now,
    updatedAt: now
  }
}

function publicSession(session) {
  return {
    id: session.id,
    title: session.title || '',
    titleSource: session.titleSource || 'default',
    connectionId: session.connectionId || '',
    model: session.model || '',
    connectionVersion: session.connectionVersion || '',
    messages: Array.isArray(session.messages) ? session.messages : [],
    lastSavedArtifactId: session.lastSavedArtifactId || null,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt
  }
}

function publicConnection(conn) {
  return {
    id: conn.id,
    version: conn.version,
    name: conn.name,
    protocol: conn.protocol,
    baseUrl: conn.baseUrl || '',
    defaultModel: conn.defaultModel || '',
    models: Array.isArray(conn.models) ? conn.models : [],
    hasKey: Boolean(conn.hasKey),
    piExecutablePath: conn.piExecutablePath || '',
    piAgentDir: conn.piAgentDir || '',
    piProvider: conn.piProvider || '',
    piOffline: Boolean(conn.piOffline),
    updatedAt: conn.updatedAt
  }
}

function parsePiProviderAndModel(conn, selectedModel) {
  const raw = String(selectedModel || conn.defaultModel || '').trim()
  if (raw.includes('/')) {
    const idx = raw.indexOf('/')
    return { provider: raw.slice(0, idx), model: raw.slice(idx + 1) }
  }
  return { provider: conn.piProvider || '', model: raw }
}

function normalizePrefs(val) {
  const rawFilter = typeof val?.piModelFilter === 'string' ? val.piModelFilter.trim().slice(0, 2000) : ''
  return { piModelFilter: rawFilter }
}

function isBlankNativePiSession(session, hasCustomConnections = false) {
  if (!session || (Array.isArray(session.messages) && session.messages.length > 0)) return false
  return session.connectionId === 'orca:pi' || (!session.connectionId && !hasCustomConnections)
}

export default function activate(orca) {
  const { storage, secrets, panels } = orca
  const inFlight = new Map() // requestId -> { sessionId, abortController, cancelled }

  // Serialize storage mutations to avoid concurrent write races
  let writeChain = Promise.resolve()
  const serialized = (fn) => {
    const next = writeChain.then(fn, fn)
    writeChain = next.catch(() => {})
    return next
  }

  const readConnections = async () => {
    const val = await storage.get(KEYS.CONNECTIONS)
    return Array.isArray(val) ? val : []
  }

  const routes = async () => [...nativeRoutes, ...(await readConnections()).filter((c) => VALID_PROTOCOLS.has(c.protocol))]

  const writeConnections = async (list) => {
    await storage.set(KEYS.CONNECTIONS, list)
  }

  const readSessions = async () => {
    const val = await storage.get(KEYS.SESSIONS)
    return Array.isArray(val) ? val : []
  }

  const writeSessions = async (list) => {
    await storage.set(KEYS.SESSIONS, list)
  }

  const readArtifacts = async () => {
    const val = await storage.get(KEYS.ARTIFACTS)
    return Array.isArray(val) ? val : []
  }

  const writeArtifacts = async (list) => {
    await storage.set(KEYS.ARTIFACTS, list)
  }

  const readUi = async () => {
    const val = await storage.get(KEYS.UI)
    return val && typeof val === 'object' ? val : { activeSessionId: null }
  }

  const writeUi = async (ui) => {
    await storage.set(KEYS.UI, ui)
  }

  const readPrefs = async () => {
    const val = await storage.get(KEYS.PREFS)
    return normalizePrefs(val)
  }

  const writePrefs = async (prefs) => {
    const clean = normalizePrefs(prefs)
    await storage.set(KEYS.PREFS, clean)
    return clean
  }

  const secretKeyFor = (connId) => `bz:key:${connId}`

  const getPiRoot = () => getDefaultPiRuntimeRoot()

  const abortSessionRequests = (sessionId) => {
    for (const [reqId, entry] of inFlight.entries()) {
      if (entry.sessionId === sessionId) {
        entry.cancelled = true
        inFlight.delete(reqId)
        try { entry.abortController.abort() } catch {}
      }
    }
  }

  activeCleanup = async () => {
    for (const [reqId, entry] of inFlight.entries()) {
      entry.cancelled = true
      inFlight.delete(reqId)
      try { entry.abortController.abort() } catch {}
    }
  }

  const list = createCatalog()
  panels.handle('native.models', async ({ agent }) => {
    if (agent !== 'pi') return await list(agent)

    const piRoute = nativeRoutes.find((r) => r.agent === 'pi')
    const piExecutablePath = (piRoute?.piExecutablePath || '')
    const piAgentDir = (piRoute?.piAgentDir || '')
    const runtime = await detectPiRuntime({ executablePath: piExecutablePath, runtimeRoot: getPiRoot() })
    if (!runtime.available) {
      return {
        models: [],
        defaultModel: '',
        totalCount: 0,
        filterActive: false,
        fetchedAt: Date.now(),
        limit: runtime.reason || '未检测到本地 Pi 运行时'
      }
    }

    // Query strict isolated Pi runtime directly (read-only, never modifies ~/.pi/agent/)
    let strictRes = null
    try {
      strictRes = await piListModels({
        executablePath: piExecutablePath,
        agentDir: piAgentDir,
        strictRoute: true,
        offline: Boolean(piRoute?.piOffline),
        runtimeRoot: getPiRoot()
      })
    } catch {
      return {
        models: [],
        defaultModel: '',
        totalCount: 0,
        filterActive: false,
        fetchedAt: Date.now(),
        version: runtime.version || '',
        error: '无法读取本机 Pi 严格隔离目录中的可用模型列表，请检查原 Pi 账号登录与配置后刷新。'
      }
    }

    const prefs = await readPrefs()
    const filterRules = parsePiModelFilter(prefs.piModelFilter)
    const filterActive = filterRules.length > 0
    const allOrdered = orderPiModels(strictRes?.models, strictRes?.defaultModel)

    if (!allOrdered.length) {
      return {
        models: [],
        defaultModel: '',
        totalCount: 0,
        filterActive,
        fetchedAt: Date.now(),
        version: strictRes?.version || runtime.version || '',
        error: '本机 Pi 严格隔离目录中未发现可用模型，请在原 Pi 账号完成登录与模型配置后刷新。'
      }
    }

    const models = filterNativePiModels(allOrdered, prefs.piModelFilter, strictRes?.defaultModel)
    if (!models.length) {
      return {
        models: [],
        defaultModel: '',
        totalCount: allOrdered.length,
        filterActive: true,
        fetchedAt: Date.now(),
        version: strictRes?.version || runtime.version || '',
        error: '当前「Pi 模型过滤」未匹配到任何可用模型，请在右上角「连接设置」中调整过滤条件或留空显示全部模型。'
      }
    }

    const defaultModel = models[0]
    // Auto-correct any blank Pi session holding an empty or filtered-out model to the first available model.
    const updatedSessions = await serialized(async () => {
      const [connections, sessions] = await Promise.all([readConnections(), readSessions()])
      const hasCustom = connections.some((c) => VALID_PROTOCOLS.has(c.protocol))
      let changed = false
      const nextSessions = sessions.map((s) => {
        if (!isBlankNativePiSession(s, hasCustom)) return s
        const currentModel = typeof s.model === 'string' ? s.model.trim() : ''
        if (s.connectionId === 'orca:pi' && currentModel && models.includes(currentModel)) {
          return s
        }
        changed = true
        return {
          ...s,
          connectionId: 'orca:pi',
          model: defaultModel,
          connectionVersion: '1',
          updatedAt: Date.now()
        }
      })
      if (changed) {
        await writeSessions(nextSessions)
        return nextSessions.map(publicSession)
      }
      return null
    })

    return {
      models,
      defaultModel,
      totalCount: allOrdered.length,
      filterActive,
      fetchedAt: Date.now(),
      version: strictRes?.version || runtime.version || '',
      limit: '',
      ...(updatedSessions ? { sessions: updatedSessions } : {})
    }
  })

  // 1. Bootstrap full persisted state on panel load / Orca restart
  panels.handle('state.bootstrap', async () => {
    return await serialized(async () => {
      const [connections, rawSessions, artifacts, ui, prefs] = await Promise.all([
        readConnections(),
        readSessions(),
        readArtifacts(),
        readUi(),
        readPrefs()
      ])

      const validConnections = connections.filter((c) => VALID_PROTOCOLS.has(c.protocol))
      const hasCustom = validConnections.length > 0
      const hasPiFilter = parsePiModelFilter(prefs.piModelFilter).length > 0
      let sessions = rawSessions
      let migrated = false

      if (!sessions.length) {
        const firstConn = validConnections[0]
        sessions = [
          createBlankSession({
            connectionId: firstConn?.id || 'orca:pi',
            model: firstConn?.defaultModel || '',
            connectionVersion: firstConn?.version || '1'
          })
        ]
        await writeSessions(sessions)
        await writeUi({ activeSessionId: sessions[0].id })
      } else if (hasPiFilter) {
        sessions = sessions.map((s) => {
          if (!isBlankNativePiSession(s, hasCustom)) return s
          const currentModel = typeof s.model === 'string' ? s.model.trim() : ''
          if (currentModel && !matchesPiModelFilter(currentModel, prefs.piModelFilter)) {
            migrated = true
            return {
              ...s,
              connectionId: 'orca:pi',
              model: '',
              connectionVersion: '1',
              updatedAt: Date.now()
            }
          }
          return s
        })
        if (migrated) {
          await writeSessions(sessions)
        }
      }

      const activeSessionId =
        sessions.some((s) => s.id === ui.activeSessionId) ? ui.activeSessionId : sessions[0].id

      return {
        native: nativeRoutes.map(({ id, name, agent, protocol }) => ({ id, name, agent, protocol })),
        connections: validConnections.map(publicConnection),
        sessions: sessions.map(publicSession),
        artifacts,
        prefs,
        activeSessionId
      }
    })
  })

  panels.handle('ui.setActiveSession', async ({ sessionId }) => {
    if (typeof sessionId !== 'string' || !sessionId) return { ok: false }
    await serialized(async () => {
      await writeUi({ activeSessionId: sessionId })
    })
    return { ok: true }
  })

  // Optional Pi model filter preference (comma or newline separated IDs/keywords; empty = show all)
  panels.handle('prefs.savePiModelFilter', async (input) => {
    return await serialized(async () => {
      const nextPrefs = await writePrefs({ piModelFilter: input?.piModelFilter ?? '' })
      const filterRules = parsePiModelFilter(nextPrefs.piModelFilter)
      const [connections, sessions] = await Promise.all([readConnections(), readSessions()])
      const hasCustom = connections.some((c) => VALID_PROTOCOLS.has(c.protocol))

      let changed = false
      const nextSessions = sessions.map((s) => {
        if (!filterRules.length || !isBlankNativePiSession(s, hasCustom)) return s
        const currentModel = typeof s.model === 'string' ? s.model.trim() : ''
        if (currentModel && !matchesPiModelFilter(currentModel, filterRules)) {
          changed = true
          return {
            ...s,
            connectionId: 'orca:pi',
            model: '',
            connectionVersion: '1',
            updatedAt: Date.now()
          }
        }
        return s
      })
      if (changed) {
        await writeSessions(nextSessions)
      }

      return {
        ok: true,
        prefs: nextPrefs,
        sessions: nextSessions.map(publicSession)
      }
    })
  })

  // 2. Connection config management (API keys stored strictly in secrets:own)
  panels.handle('config.saveConnection', async (input) => {
    const protocol = input?.protocol
    if (!VALID_PROTOCOLS.has(protocol)) {
      return { error: '不支持的连接协议类型' }
    }

    const name = String(input?.name || '').trim()
    if (!name) return { error: '请填写连接名称' }

    const isPi = protocol === CONNECTION_PROTOCOLS.PI_RPC
    let baseUrl = ''
    if (!isPi) {
      baseUrl = normalizeEndpointUrl(input?.baseUrl || '')
      if (!baseUrl) return { error: '接口地址无效：请使用 HTTPS，本机回环地址可用 HTTP（不含凭据、查询参数或锚点）' }
    }

    const defaultModel = String(input?.defaultModel || '').trim()
    if (!isPi && !defaultModel) {
      return { error: '请填写默认模型名称' }
    }

    const models = [...new Set(
      [
        defaultModel,
        ...(Array.isArray(input?.models) ? input.models : [])
      ]
        .map((m) => String(m || '').trim())
        .filter(Boolean)
    )]

    const rawKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : ''
    const clearKey = Boolean(input?.clearKey)

    return await serialized(async () => {
      const connections = await readConnections()
      const existingIdx = input?.id ? connections.findIndex((c) => c.id === input.id) : -1
      const existing = existingIdx >= 0 ? connections[existingIdx] : null
      const id = existing ? existing.id : randomUUID()
      const version = randomUUID()

      let hasKey = existing ? Boolean(existing.hasKey) : false

      if (!isPi && rawKey) {
        if (typeof secrets.protection === 'function') {
          try {
            const prot = await secrets.protection()
            if (prot?.status === 'unavailable') {
              return { error: '系统密钥库不可用，为保护凭据安全拒绝明文保存 API Key' }
            }
          } catch {}
        }
        await secrets.set(secretKeyFor(id), rawKey)
        hasKey = true
      } else if (clearKey || isPi) {
        if (hasKey) {
          try { await secrets.delete(secretKeyFor(id)) } catch {}
        }
        hasKey = false
      }

      const record = {
        id,
        version,
        name,
        protocol,
        baseUrl,
        defaultModel,
        models,
        hasKey,
        piExecutablePath: isPi ? String(input?.piExecutablePath || '').trim() : '',
        piAgentDir: isPi ? String(input?.piAgentDir || '').trim() : '',
        piProvider: isPi ? String(input?.piProvider || '').trim() : '',
        piOffline: isPi ? Boolean(input?.piOffline) : false,
        updatedAt: Date.now()
      }

      const nextList = existingIdx >= 0
        ? connections.map((c, idx) => (idx === existingIdx ? record : c))
        : [...connections, record]

      try {
        await writeConnections(nextList)
      } catch (err) {
        if (!existing && rawKey) {
          try { await secrets.delete(secretKeyFor(id)) } catch {}
        }
        throw err
      }

      return { connection: publicConnection(record), connections: nextList.map(publicConnection) }
    })
  })

  panels.handle('config.deleteConnection', async ({ id }) => {
    if (typeof id !== 'string' || !id) return { error: '缺少连接 ID' }
    return await serialized(async () => {
      const connections = await readConnections()
      const target = connections.find((c) => c.id === id)
      if (!target) return { error: '连接不存在' }
      const nextList = connections.filter((c) => c.id !== id)
      await writeConnections(nextList)
      if (target.hasKey) {
        try { await secrets.delete(secretKeyFor(id)) } catch {}
      }
      return { ok: true, connections: nextList.map(publicConnection) }
    })
  })

  panels.handle('config.listModels', async (input, { signal }) => {
    const protocol = input?.protocol
    if (!VALID_PROTOCOLS.has(protocol)) return { error: '不支持的连接协议类型' }

    if (protocol === CONNECTION_PROTOCOLS.PI_RPC) {
      try {
        const res = await piListModels({
          executablePath: input?.piExecutablePath || '',
          agentDir: input?.piAgentDir || '',
          offline: Boolean(input?.piOffline),
          extraEnv: input?._testPiEnv || {},
          runtimeRoot: getPiRoot(),
          signal
        })
        return { ok: true, models: res.models, defaultModel: res.defaultModel || '', version: res.version }
      } catch (err) {
        return {
          error: err?.message || '无法拉取 Pi 模型列表',
          code: err?.code || 'action_failed',
          guidance: err?.guidance || ''
        }
      }
    }

    let apiKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : ''
    if (!apiKey && input?.id) {
      const saved = await secrets.get(secretKeyFor(input.id))
      if (saved) apiKey = saved
    }

    try {
      const res = await directListModels({
        protocol,
        baseUrl: input?.baseUrl || '',
        apiKey,
        signal
      })
      return { ok: true, models: res.models }
    } catch (err) {
      return { error: err?.message || '拉取模型列表失败' }
    }
  })

  panels.handle('pi.detect', async (input) => {
    return await detectPiRuntime({
      executablePath: input?.executablePath || '',
      runtimeRoot: getPiRoot()
    })
  })

  // 3. Session lifecycle: create, bind (blank only), rename, delete (preserves artifacts!)
  panels.handle('session.create', async (input) => {
    return await serialized(async () => {
      const [connections, sessions, prefs] = await Promise.all([routes(), readSessions(), readPrefs()])
      const conn = connections.find((c) => c.id === input?.connectionId) || null
      let model = typeof input?.model === 'string' && input.model.trim()
        ? input.model.trim()
        : conn?.defaultModel || ''
      if (conn?.agent === 'pi' && model && !matchesPiModelFilter(model, prefs.piModelFilter)) {
        model = ''
      }

      const session = createBlankSession({
        connectionId: conn?.id || '',
        model,
        connectionVersion: conn?.version || ''
      })
      const nextSessions = [session, ...sessions]
      await writeSessions(nextSessions)
      await writeUi({ activeSessionId: session.id })
      return { session: publicSession(session), sessions: nextSessions.map(publicSession) }
    })
  })

  panels.handle('session.bind', async ({ sessionId, connectionId, model }) => {
    return await serialized(async () => {
      const [connections, sessions, prefs] = await Promise.all([routes(), readSessions(), readPrefs()])
      const idx = sessions.findIndex((s) => s.id === sessionId)
      if (idx < 0) return { error: '会话不存在' }
      const target = sessions[idx]
      if (target.messages.length > 0) {
        return { error: '已有消息的会话不可直接切换连接或模型，请新开空白会话' }
      }
      const conn = connections.find((c) => c.id === connectionId) || null
      let nextModel = typeof model === 'string' ? model.trim() : ''
      if (conn?.agent === 'pi') {
        if (nextModel && !matchesPiModelFilter(nextModel, prefs.piModelFilter)) {
          nextModel = ''
        }
      } else {
        nextModel = nextModel || conn?.defaultModel || ''
      }
      const updated = {
        ...target,
        connectionId: conn?.id || '',
        model: nextModel,
        connectionVersion: conn?.version || '',
        updatedAt: Date.now()
      }
      const nextSessions = sessions.map((s, i) => (i === idx ? updated : s))
      await writeSessions(nextSessions)
      return { session: publicSession(updated), sessions: nextSessions.map(publicSession) }
    })
  })

  panels.handle('session.rename', async ({ sessionId, title, source = 'manual' }) => {
    const trimmed = String(title || '').trim().slice(0, 48)
    if (!trimmed) return { error: '请输入会话标题' }
    return await serialized(async () => {
      const sessions = await readSessions()
      const idx = sessions.findIndex((s) => s.id === sessionId)
      if (idx < 0) return { error: '会话不存在' }
      const updated = {
        ...sessions[idx],
        title: trimmed,
        titleSource: source === 'ai' ? 'ai' : 'manual',
        updatedAt: Date.now()
      }
      const nextSessions = sessions.map((s, i) => (i === idx ? updated : s))
      await writeSessions(nextSessions)
      return { session: publicSession(updated), sessions: nextSessions.map(publicSession) }
    })
  })

  panels.handle('session.delete', async ({ sessionId }) => {
    if (typeof sessionId !== 'string' || !sessionId) return { error: '缺少会话 ID' }
    // Immediately abort any in-flight request for this session before touching disk
    abortSessionRequests(sessionId)

    return await serialized(async () => {
      const [connections, sessions] = await Promise.all([routes(), readSessions()])
      const target = sessions.find((s) => s.id === sessionId)
      if (!target) return { error: '会话不存在' }

      // Clean up Pi JSONL session file strictly inside 白纸 dedicated sessionsDir
      if (target.providerSessionFile) {
        deleteBaizhiPiSessionFile(target.providerSessionFile, getPiRoot())
      }

      let nextSessions = sessions.filter((s) => s.id !== sessionId)
      if (!nextSessions.length) {
        const defaultConn = connections.find((c) => c.id === target.connectionId) || connections[0] || null
        nextSessions = [
          createBlankSession({
            connectionId: defaultConn?.id || '',
            model: defaultConn?.defaultModel || '',
            connectionVersion: defaultConn?.version || ''
          })
        ]
      }
      const nextActiveId = nextSessions[0].id
      await writeSessions(nextSessions)
      await writeUi({ activeSessionId: nextActiveId })
      // NOTE: KEYS.ARTIFACTS is NEVER modified when deleting a session!
      return {
        ok: true,
        activeSessionId: nextActiveId,
        sessions: nextSessions.map(publicSession)
      }
    })
  })

  // 4. Chat send (streaming SSE / Pi JSONL RPC / Claude CLI) & Abort
  panels.handle('chat.abort', async ({ requestId, sessionId }) => {
    if (requestId && inFlight.has(requestId)) {
      const entry = inFlight.get(requestId)
      entry.cancelled = true
      inFlight.delete(requestId)
      try { entry.abortController.abort() } catch {}
      return { aborted: true }
    }
    if (sessionId) {
      abortSessionRequests(sessionId)
      return { aborted: true }
    }
    return { aborted: false }
  })

  panels.handle('chat.send', async (input, ctx) => {
    const sessionId = input?.sessionId
    const promptText = typeof input?.content === 'string' ? input.content : ''
    const requestId = typeof input?.requestId === 'string' && input.requestId ? input.requestId : randomUUID()
    const targetPanelId = ctx?.panel?.id

    if (!sessionId || !promptText.trim()) {
      return { error: '消息内容不能为空' }
    }

    const [connections, sessions, prefs] = await Promise.all([routes(), readSessions(), readPrefs()])
    const session = sessions.find((s) => s.id === sessionId)
    if (!session) return { error: '会话不存在或已被删除' }

    const requestedConnId = input?.connectionId || session.connectionId
    const conn = connections.find((c) => c.id === requestedConnId)
    if (!conn) return { error: '请先在连接设置中配置并选择一个可用连接' }

    if (conn.agent === 'claude' && input?.acceptClaudeIdentity === false) return { error: claudeLimit }
    const requestedModel = String(input?.model || session.model || conn.defaultModel || '').trim()
    if (!requestedModel) return { error: '请先选择或填写模型名称' }
    if (conn.agent === 'pi' && !matchesPiModelFilter(requestedModel, prefs.piModelFilter)) {
      return {
        error: `模型 ${requestedModel} 已被当前「Pi 模型过滤」规则排除，请刷新目录、在连接设置中调整过滤词或点「+」新建空白会话。`
      }
    }

    // Hard switch boundary enforcement in worker:
    // If session already has committed messages, refuse any connection/model/config-version change!
    if (session.messages.length > 0) {
      if (
        session.connectionId !== conn.id ||
        session.model !== requestedModel ||
        (session.connectionVersion && session.connectionVersion !== conn.version)
      ) {
        return {
          error: '当前连接或模型配置已变更，为防止旧历史串入新模型，请新开空白会话',
          code: 'switch_requires_new_session'
        }
      }
    }

    // Prevent concurrent sends on the same session
    for (const entry of inFlight.values()) {
      if (entry.sessionId === sessionId) {
        return { error: '当前会话已有正在进行的请求，请等待完成或先停止' }
      }
    }

    const abortController = new AbortController()
    const requestEntry = { sessionId, abortController, cancelled: false }
    inFlight.set(requestId, requestEntry)

    const onCallerAbort = () => {
      requestEntry.cancelled = true
      inFlight.delete(requestId)
      try { abortController.abort() } catch {}
    }
    ctx?.signal?.addEventListener('abort', onCallerAbort, { once: true })

    const postToPanel = (event, payload) => {
      if (requestEntry.cancelled) return
      try {
        panels.post(event, payload, targetPanelId ? { panel: targetPanelId } : undefined)
      } catch {}
    }

    const committedBefore = sanitizeMessages(session.messages) || []
    const outboundMessages = [...committedBefore, { role: 'user', content: promptText }]

    try {
      let assistantText = ''
      let nextProviderSessionId = session.providerSessionId || null
      let nextProviderSessionFile = session.providerSessionFile || null

      if (conn.agent === 'claude') {
        const catalog = await list('claude')
        if (!catalog.models?.includes(requestedModel)) return { error: '无法确认 Claude CLI 模型，请刷新目录。' }
        assistantText = await claudeChat(requestedModel, outboundMessages, abortController.signal)
      } else if (conn.protocol === CONNECTION_PROTOCOLS.PI_RPC) {
        const { provider, model } = parsePiProviderAndModel(conn, requestedModel)
        const piExecutablePath = conn.piExecutablePath
        const piAgentDir = conn.piAgentDir
        const piResult = await piSendChat({
          executablePath: piExecutablePath,
          agentDir: piAgentDir,
          strictRoute: Boolean(conn.agent),
          provider,
          model,
          offline: conn.piOffline,
          extraEnv: input?._testPiEnv || {},
          runtimeRoot: getPiRoot(),
          providerSessionFile: session.providerSessionFile || '',
          promptText,
          signal: abortController.signal,
          onDelta: (delta, fullText) => {
            postToPanel('chat.delta', { sessionId, requestId, delta, fullText })
          }
        })
        assistantText = piResult.text
        nextProviderSessionId = piResult.providerSessionId
        nextProviderSessionFile = piResult.providerSessionFile
      } else {
        let apiKey = ''
        if (conn.hasKey) {
          const saved = await secrets.get(secretKeyFor(conn.id))
          if (!saved) {
            return { error: '已保存的 API Key 不可用，请在连接设置中重新填写' }
          }
          apiKey = saved
        }
        const directResult = await directSendChat({
          protocol: conn.protocol,
          baseUrl: conn.baseUrl,
          model: requestedModel,
          apiKey,
          messages: outboundMessages,
          stream: input?.stream !== false,
          signal: abortController.signal,
          onDelta: (delta, fullText) => {
            postToPanel('chat.delta', { sessionId, requestId, delta, fullText })
          }
        })
        assistantText = directResult.text
      }

      // Drop late response if aborted or session was deleted while awaiting reply!
      if (requestEntry.cancelled || !inFlight.has(requestId)) {
        return { cancelled: true }
      }

      const persisted = await serialized(async () => {
        const latestSessions = await readSessions()
        const idx = latestSessions.findIndex((s) => s.id === sessionId)
        if (idx < 0 || requestEntry.cancelled) {
          // Session was deleted while in flight — discard reply and clean up any newly created Pi file
          if (nextProviderSessionFile && nextProviderSessionFile !== session.providerSessionFile) {
            deleteBaizhiPiSessionFile(nextProviderSessionFile, getPiRoot())
          }
          return null
        }

        const now = Date.now()
        const userMsg = { id: randomUUID(), role: 'user', content: promptText, createdAt: now }
        const assistantMsg = { id: randomUUID(), role: 'assistant', content: assistantText, createdAt: now + 1 }
        const current = latestSessions[idx]
        const updatedSession = {
          ...current,
          connectionId: conn.id,
          model: requestedModel,
          connectionVersion: conn.version,
          providerSessionId: nextProviderSessionId,
          providerSessionFile: nextProviderSessionFile,
          messages: [...current.messages, userMsg, assistantMsg],
          updatedAt: now + 1
        }
        const nextSessions = latestSessions.map((s, i) => (i === idx ? updatedSession : s))
        await writeSessions(nextSessions)
        return { session: publicSession(updatedSession), sessions: nextSessions.map(publicSession) }
      })

      if (!persisted) {
        return { cancelled: true }
      }

      postToPanel('chat.done', { sessionId, requestId, session: persisted.session })
      return {
        ok: true,
        requestId,
        text: assistantText,
        session: persisted.session,
        sessions: persisted.sessions
      }
    } catch (err) {
      if (requestEntry.cancelled || err?.code === 'cancelled') {
        return { cancelled: true }
      }
      const errorMsg = err?.message || (conn.agent === 'pi'
        ? 'Pi 缺少有效授权，或代理拒绝了该模型请求。请回到原 Pi 账号重新登录或检查权限，再刷新模型。'
        : '请求失败，请检查配置或网络连接')
      postToPanel('chat.error', { sessionId, requestId, error: errorMsg, guidance: err?.guidance || '' })
      return {
        error: errorMsg,
        code: err?.code || 'action_failed',
        guidance: err?.guidance || ''
      }
    } finally {
      ctx?.signal?.removeEventListener('abort', onCallerAbort)
      inFlight.delete(requestId)
    }
  })

  // 5. Stateless AI Title Generation (ONLY current session's committed messages)
  panels.handle('chat.suggestTitle', async ({ sessionId, _testPiEnv }, { signal }) => {
    const [connections, sessions] = await Promise.all([routes(), readSessions()])
    const session = sessions.find((s) => s.id === sessionId)
    if (!session) return { error: '会话不存在' }
    if (!session.messages.length) return { error: '当前会话尚无已提交消息，无法使用 AI 起名' }

    const conn = connections.find((c) => c.id === session.connectionId)
    if (!conn) return { error: '当前会话绑定的连接不可用，请手动输入标题' }
    const model = session.model || conn.defaultModel
    if (!model) return { error: '当前会话未绑定模型，请手动输入标题' }

    const committedOnly = sanitizeMessages(session.messages)
    if (!committedOnly) return { error: '会话消息格式异常，无法起名' }

    try {
      if (conn.agent === 'claude') {
        const catalog = await list('claude')
        if (!catalog.models?.includes(model)) return { error: '无法确认 Claude CLI 模型，请刷新目录。' }
        const transcript = committedOnly
          .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content.trim()}`)
          .join('\n\n')
          .slice(0, 3000)
        const promptMessages = [{
          role: 'user',
          content: `请根据下面这段对话生成一个简短中文标题（不超过16个字，不要引号、书名号、标点或解释，只输出标题本身）：\n\n${transcript}`
        }]
        const rawTitle = await claudeChat(model, promptMessages, signal)
        const title = cleanSuggestedTitle(rawTitle)
        if (!title) return { error: '未生成有效标题，请手动输入' }
        return { title }
      }

      if (conn.protocol === CONNECTION_PROTOCOLS.PI_RPC) {
        const parsed = parsePiProviderAndModel(conn, model)
        const piExecutablePath = conn.piExecutablePath
        const piAgentDir = conn.piAgentDir
        return await piSuggestTitle({
          executablePath: piExecutablePath,
          agentDir: piAgentDir,
          strictRoute: Boolean(conn.agent),
          provider: parsed.provider,
          model: parsed.model,
          offline: conn.piOffline,
          extraEnv: _testPiEnv || {},
          runtimeRoot: getPiRoot(),
          messages: committedOnly,
          signal
        })
      }

      let apiKey = ''
      if (conn.hasKey) {
        const saved = await secrets.get(secretKeyFor(conn.id))
        if (!saved) return { error: '已保存的 API Key 不可用，请重新配置' }
        apiKey = saved
      }

      return await directSuggestTitle({
        protocol: conn.protocol,
        baseUrl: conn.baseUrl,
        model,
        apiKey,
        messages: committedOnly,
        signal
      })
    } catch (err) {
      return { error: err?.message || 'AI 起名失败，请手动输入标题' }
    }
  })

  // 6. Independent Persistent Artifact Library
  panels.handle('artifact.save', async (input) => {
    const excerpt = typeof input?.excerpt === 'string' ? input.excerpt : ''
    if (!excerpt.trim()) return { error: '请保留选中原文' }

    const title = String(input?.title || '').trim().replace(/\s+/g, ' ').slice(0, 80) || defaultArtifactTitle(excerpt)
    const now = Date.now()

    return await serialized(async () => {
      const [artifacts, sessions] = await Promise.all([readArtifacts(), readSessions()])
      const existingIdx = input?.id ? artifacts.findIndex((a) => a.id === input.id) : -1
      const existing = existingIdx >= 0 ? artifacts[existingIdx] : null

      const artifact = {
        id: existing ? existing.id : randomUUID(),
        title,
        goal: String(input?.goal || ''),
        decided: String(input?.decided || ''),
        openQuestions: String(input?.openQuestions || ''),
        nextSteps: String(input?.nextSteps || ''),
        excerpt,
        sourceSessionId: existing ? existing.sourceSessionId : (input?.sourceSessionId || null),
        createdAt: existing ? existing.createdAt : now,
        updatedAt: now
      }

      const nextArtifacts = existingIdx >= 0
        ? [artifact, ...artifacts.filter((a) => a.id !== artifact.id)]
        : [artifact, ...artifacts]

      await writeArtifacts(nextArtifacts)

      // Record quick shortcut on source session if still present
      let nextSessions = sessions
      if (input?.sourceSessionId) {
        const sIdx = sessions.findIndex((s) => s.id === input.sourceSessionId)
        if (sIdx >= 0) {
          nextSessions = sessions.map((s, i) =>
            i === sIdx ? { ...s, lastSavedArtifactId: artifact.id } : s
          )
          await writeSessions(nextSessions)
        }
      }

      return {
        artifact,
        artifacts: nextArtifacts,
        sessions: nextSessions.map(publicSession)
      }
    })
  })

  panels.handle('artifact.delete', async ({ id }) => {
    if (typeof id !== 'string' || !id) return { error: '缺少制品 ID' }
    return await serialized(async () => {
      const [artifacts, sessions] = await Promise.all([readArtifacts(), readSessions()])
      const nextArtifacts = artifacts.filter((a) => a.id !== id)
      await writeArtifacts(nextArtifacts)

      let sessionsChanged = false
      const nextSessions = sessions.map((s) => {
        if (s.lastSavedArtifactId === id) {
          sessionsChanged = true
          return { ...s, lastSavedArtifactId: null }
        }
        return s
      })
      if (sessionsChanged) await writeSessions(nextSessions)

      return {
        ok: true,
        artifacts: nextArtifacts,
        sessions: nextSessions.map(publicSession)
      }
    })
  })
}

export async function deactivate() {
  if (activeCleanup) {
    await activeCleanup()
    activeCleanup = null
  }
}
