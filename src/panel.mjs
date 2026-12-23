/**
 * 白纸 (Baizhi) Panel UI
 *
 * Security & UI guarantees:
 * - Zero untrusted innerHTML; all dynamic content rendered via textContent
 * - Uses Orca CSS variables and listens to orca.on('theme')
 * - 320px narrow & >=740px wide responsive layout with zero horizontal overflow
 * - Session title toolbar has ONLY 3 icon buttons: New (+), Rename (pencil), Delete (trash)
 * - Inline rename with explicit AI 起名 (only enabled when committed messages exist) -> fills input, requires confirmation
 * - Switching connection/model on non-empty session requires confirmation to open a new blank session
 * - Harness + model selector shown only on initial blank sessions; locks to compact pill after first message
 * - Bottom bar「生成制品」placed immediately left of「发送」when session has messages
 * - Optional「Pi 模型过滤」setting inside「连接设置」to filter discovered Pi models without touching ~/.pi/agent/
 * - Copy Context & Download share exact formatArtifactMarkdown output; Download uses native orca.files.saveAs
 */

import {
  HANDOFF_FIELDS,
  CONNECTION_PROTOCOLS,
  PROTOCOL_LABELS,
  CONNECTION_PRESETS,
  formatArtifactMarkdown,
  buildArtifactFilename,
  defaultArtifactTitle,
  resolveExcerptRange,
  sessionDisplayTitle,
  isInitialBlankSession,
  needsNewSessionOnSwitch
} from './state.mjs'

const SVG_NS = 'http://www.w3.org/2000/svg'
const ICON_PATHS = {
  star: 'M12 3Q12 12 3 12Q12 12 12 21Q12 12 21 12Q12 12 12 3Z',
  plus: 'M12 5V19M5 12H19',
  pen: 'M4 16L16 4L20 8L8 20H4Z M14 6L18 10',
  trash: 'M3 6H21 M9 6V3H15V6 M6 6L7 21H17L18 6 M10 10V17 M14 10V17',
  check: 'M4 12L10 18L20 6',
  close: 'M5 5L19 19M19 5L5 19',
  chat: 'M4 4H20V17H10L4 21Z M8 9H16M8 13H13',
  box: 'M3 4H21V9H3Z M5 9V20H19V9M10 13H14',
  settings: 'M12 8A4 4 0 1 0 12 16A4 4 0 1 0 12 8Z M12 2V4 M12 20V22 M4.9 4.9L6.3 6.3 M17.7 17.7L19.1 19.1 M2 12H4 M20 12H22 M4.9 19.1L6.3 17.7 M17.7 6.3L19.1 4.9',
  up: 'M12 20V4M5 11L12 4L19 11',
  stop: 'M7 7H17V17H7Z',
  copy: 'M9 9H20V21H9Z M15 6V3H4V15H6',
  down: 'M12 3V16M7 11L12 16L17 11M4 17V21H20V17',
  lock: 'M5 10H19V21H5Z M8 10V7A4 4 0 0 1 16 7V10 M12 14V17',
  spark: 'M12 2L14.5 9.5L22 12L14.5 14.5L12 22L9.5 14.5L2 12L9.5 9.5Z'
}

const $ = (id) => document.getElementById(id)
const appEl = $('app')
const sheetEl = $('sheet')
const modalEl = $('modal')
const toastEl = $('toast')

const api = {
  request: (name, input, opts) => window.orca.plugin.request(name, input, opts),
  onPost: (event, handler) => window.orca?.plugin?.on?.(event, handler),
  onTheme: (handler) => window.orca?.on?.('theme', handler),
  saveAs: (opts) => window.orca.files.saveAs(opts)
}

// Per-session ephemeral UI state (kept in memory by sessionId, never leaked across sessions)
const drafts = new Map()             // sessionId -> string
const pickedBySession = new Map()    // sessionId -> Set<number>
const highlightBySession = new Map() // sessionId -> string
const pendingBySession = new Map()   // sessionId -> { requestId, userText, streamingText }
const errorBySession = new Map()     // sessionId -> string

const state = {
  loaded: false,
  view: 'chat', // 'chat' | 'library'
  native: [],
  connections: [],
  sessions: [],
  artifacts: [],
  piModelFilter: '',
  activeSessionId: null,
  renaming: false,
  renameDraft: '',
  renameSource: 'manual',
  suggestingTitle: false,
  piStatusByConn: new Map(), // connId -> detect result
  toastTimer: null
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'className') node.className = v
    else if (k === 'text') node.textContent = String(v)
    else if (k.startsWith('on') && typeof v === 'function') node[k.toLowerCase()] = v
    else if (k === 'disabled' || k === 'checked' || k === 'readOnly' || k === 'selected') node[k] = Boolean(v)
    else if (k === 'value') node.value = String(v)
    else node.setAttribute(k, String(v))
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)))
    } else {
      node.appendChild(child)
    }
  }
  return node
}

function svgIcon(name, size = 15) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.9')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', ICON_PATHS[name] || '')
  svg.appendChild(path)
  return svg
}

function iconBtn(label, iconName, onClick, extraClass = '') {
  return el(
    'button',
    {
      type: 'button',
      className: ('ico ' + extraClass).trim(),
      'aria-label': label,
      title: label,
      onClick
    },
    svgIcon(iconName, 15)
  )
}

function showToast(text) {
  clearTimeout(state.toastTimer)
  toastEl.textContent = text
  toastEl.hidden = false
  state.toastTimer = setTimeout(() => {
    toastEl.hidden = true
  }, 2400)
}

function closeModal() {
  if (modalEl.open) modalEl.close()
  modalEl.replaceChildren()
}

function closeSheet() {
  if (sheetEl.open) sheetEl.close()
  sheetEl.replaceChildren()
}

sheetEl.addEventListener('close', () => { sheetEl.replaceChildren() })
modalEl.addEventListener('close', () => { modalEl.replaceChildren() })

function openConfirmModal({ title, body, confirmLabel, danger = false, onConfirm }) {
  const cancelBtn = el('button', { type: 'button', className: 'plain', text: '取消', onClick: closeModal })
  const okBtn = el('button', {
    type: 'button',
    className: danger ? 'danger-solid' : 'primary',
    text: confirmLabel,
    onClick: async () => {
      okBtn.disabled = true
      try {
        await onConfirm()
        closeModal()
      } catch (err) {
        showToast(err?.message || '操作失败，请重试')
        okBtn.disabled = false
      }
    }
  })

  modalEl.replaceChildren(
    el('div', { className: 'bz-dialog-head' }, el('h2', { className: 'grow', text: title })),
    el('div', { className: 'bz-dialog-body' }, el('p', { className: 'muted', text: body })),
    el('div', { className: 'bz-dialog-foot' }, cancelBtn, okBtn)
  )
  modalEl.showModal()
}

function openManualCopyModal(markdownText) {
  const textarea = el('textarea', { rows: 10, readOnly: true, 'aria-label': '手动复制内容' })
  textarea.value = markdownText
  const closeBtn = el('button', { type: 'button', className: 'primary', text: '关闭', onClick: closeModal })
  modalEl.replaceChildren(
    el('div', { className: 'bz-dialog-head' }, el('h2', { className: 'grow', text: '剪贴板不可用 · 请手动复制' })),
    el(
      'div',
      { className: 'bz-dialog-body' },
      el('p', { className: 'muted', text: '请按 Ctrl/Cmd + C 复制下方完整 Markdown 交接内容：', style: 'margin-bottom:8px' }),
      textarea
    ),
    el('div', { className: 'bz-dialog-foot' }, closeBtn)
  )
  modalEl.showModal()
  textarea.focus()
  textarea.select()
}

function getActiveSession() {
  return state.sessions.find((s) => s.id === state.activeSessionId) || state.sessions[0] || null
}

function getConnection(connId) {
  if (!connId) return state.native[0] || null
  return state.native.find((c) => c.id === connId) || state.connections.find((c) => c.id === connId) || null
}

function refreshActive(force = false) {
  const session = getActiveSession()
  const conn = getConnection(session?.connectionId)
  if (conn?.agent) {
    const isBlank = isInitialBlankSession(session, Boolean(session && pendingBySession.has(session.id)))
    if (force || isBlank || !conn.discovered) {
      void discover(conn, { clearExisting: force || !conn.discovered })
    }
  } else if (conn?.protocol === CONNECTION_PROTOCOLS.PI_RPC) {
    void refreshPiDetection(conn)
  }
}

async function discover(conn, { clearExisting = true } = {}) {
  const revision = (conn.revision = (conn.revision || 0) + 1)
  if (clearExisting) {
    Object.assign(conn, { models: [], defaultModel: '', totalCount: 0, filterActive: false, loading: true, limit: '' })
  } else {
    Object.assign(conn, { loading: true, limit: '' })
  }
  render(true)
  let data
  try {
    data = await api.request('native.models', { agent: conn.agent }, { timeoutMs: 35000 })
  } catch {}
  if (revision !== conn.revision) return
  conn.loading = false
  conn.discovered = true
  conn.models = data?.models || []
  conn.defaultModel = data?.defaultModel || ''
  conn.totalCount = typeof data?.totalCount === 'number' ? data.totalCount : conn.models.length
  conn.filterActive = Boolean(data?.filterActive)
  conn.limit = data?.error || data?.limit || (conn.models.length ? '' : '模型目录不可用，请刷新。')
  if (Array.isArray(data?.sessions)) {
    state.sessions = data.sessions
  }

  // If the active session is still a blank initial session holding a removed/filtered/empty model,
  // auto-update it to the newly discovered default (first) model and clear any stale error banner.
  const active = getActiveSession()
  if (
    active &&
    getConnection(active.connectionId) === conn &&
    isInitialBlankSession(active, pendingBySession.has(active.id))
  ) {
    if (conn.models.length > 0) {
      const needsRebind = !active.model || !conn.models.includes(active.model)
      if (needsRebind) {
        const fallbackModel = conn.defaultModel || conn.models[0] || ''
        if (fallbackModel) {
          try {
            const rebound = await api.request('session.bind', {
              sessionId: active.id,
              connectionId: conn.id,
              model: fallbackModel
            })
            if (rebound?.sessions && revision === conn.revision) {
              state.sessions = rebound.sessions
            }
          } catch {}
        }
        errorBySession.delete(active.id)
      } else if (!conn.limit) {
        errorBySession.delete(active.id)
      }
    } else if (active.model && !conn.models.includes(active.model)) {
      errorBySession.delete(active.id)
    }
  }

  if (getConnection(getActiveSession()?.connectionId) === conn) render(true)
}

function routeBlocked(conn, model, isBlank = true) {
  if (!conn?.agent) return false
  if (!isBlank) return Boolean(conn.limit)
  return Boolean(conn.loading || conn.limit || !conn.models?.includes(model))
}

function getPickedSet(sessionId) {
  if (!pickedBySession.has(sessionId)) pickedBySession.set(sessionId, new Set())
  return pickedBySession.get(sessionId)
}

function cleanupSessionUiState(sessionId) {
  drafts.delete(sessionId)
  pickedBySession.delete(sessionId)
  highlightBySession.delete(sessionId)
  pendingBySession.delete(sessionId)
  errorBySession.delete(sessionId)
}

function setActiveSession(sessionId) {
  if (!sessionId) return
  state.activeSessionId = sessionId
  state.renaming = false
  state.renameDraft = ''
  state.suggestingTitle = false
  state.view = 'chat'
  refreshActive()
  void api.request('ui.setActiveSession', { sessionId }).catch(() => {})
  render()
}

async function createNewBlankSession(connectionId, model) {
  const current = getActiveSession()
  const connId = connectionId !== undefined ? connectionId : (current?.connectionId || state.native[0]?.id || state.connections[0]?.id || '')
  const conn = getConnection(connId)
  let nextModel
  if (model !== undefined) {
    nextModel = model
  } else if (conn?.agent) {
    nextModel = (current?.model && conn.models?.includes(current.model)) ? current.model : (conn.defaultModel || '')
  } else {
    nextModel = current?.model || conn?.defaultModel || ''
  }
  const res = await api.request('session.create', { connectionId: connId, model: nextModel })
  if (res?.error) {
    showToast(res.error)
    return
  }
  state.sessions = res.sessions
  state.activeSessionId = res.session.id
  state.renaming = false
  state.renameDraft = ''
  state.view = 'chat'
  render()
  refreshActive()
  $('draft')?.focus()
}

let routeRevision = 0
async function handleRouteSwitch(nextConnId, nextModel) {
  const session = getActiveSession()
  if (!session) return

  const conn = getConnection(nextConnId)
  const resolvedModel = nextModel !== undefined ? nextModel : (conn?.defaultModel || '')
  const draftText = drafts.get(session.id) || ''
  const isPending = pendingBySession.has(session.id)

  if (needsNewSessionOnSwitch(session, nextConnId, resolvedModel, draftText, isPending)) {
    const connLabel = conn ? conn.name : '未选择连接'
    const targetDesc = resolvedModel ? `${connLabel} / ${resolvedModel}` : connLabel
    render(true)
    openConfirmModal({
      title: '新开空白会话？',
      body: `切换至「${targetDesc}」将创建新的空白会话。当前会话的消息、草稿与在途回复留在原处，绝不转发给新模型。`,
      confirmLabel: '新开空白会话',
      onConfirm: async () => {
        await createNewBlankSession(nextConnId, resolvedModel)
      }
    })
    return
  }

  const revision = ++routeRevision
  const res = await api.request('session.bind', {
    sessionId: session.id,
    connectionId: nextConnId,
    model: resolvedModel
  })
  if (revision !== routeRevision || session.id !== state.activeSessionId) return
  if (res?.error) {
    showToast(res.error)
    render(true)
    return
  }
  errorBySession.delete(session.id)
  state.sessions = res.sessions
  if (nextConnId !== session.connectionId || !conn?.agent) refreshActive()
  render(true)
}

async function refreshPiDetection(conn) {
  if (!conn || conn.protocol !== CONNECTION_PROTOCOLS.PI_RPC) return
  try {
    const status = await api.request('pi.detect', { executablePath: conn.piExecutablePath || '' })
    state.piStatusByConn.set(conn.id, status)
    render(true)
  } catch {
    state.piStatusByConn.set(conn.id, {
      available: false,
      reason: '检测本地 Pi 失败',
      guidance: '请检查后台权限或切换到直连 API。'
    })
    render(true)
  }
}

function startRename() {
  const session = getActiveSession()
  if (!session) return
  const idx = state.sessions.indexOf(session)
  state.renaming = true
  state.renameDraft = sessionDisplayTitle(session, idx + 1)
  state.renameSource = 'manual'
  render(true)
  const input = $('rename-input')
  if (input) {
    input.focus()
    input.select()
  }
}

function cancelRename() {
  state.renaming = false
  state.renameDraft = ''
  state.renameSource = 'manual'
  state.suggestingTitle = false
  render(true)
}

async function commitRename() {
  const session = getActiveSession()
  if (!session) return
  const title = state.renameDraft.trim()
  if (!title) {
    showToast('请输入会话标题')
    $('rename-input')?.focus()
    return
  }
  const res = await api.request('session.rename', {
    sessionId: session.id,
    title,
    source: state.renameSource
  })
  if (res?.error) {
    showToast(res.error)
    return
  }
  state.sessions = res.sessions
  state.renaming = false
  state.renameDraft = ''
  state.renameSource = 'manual'
  render(true)
}

async function triggerAiTitle() {
  const session = getActiveSession()
  if (!session || !session.messages.length || state.suggestingTitle) return
  state.suggestingTitle = true
  render(true)
  try {
    const res = await api.request('chat.suggestTitle', { sessionId: session.id }, { timeoutMs: 60000 })
    if (res?.error) {
      showToast(res.error)
      return
    }
    if (res?.title && state.renaming && getActiveSession()?.id === session.id) {
      state.renameDraft = res.title
      state.renameSource = 'ai'
      render(true)
      const input = $('rename-input')
      if (input) {
        input.focus()
        input.select()
      }
      showToast('已生成候选标题，请确认后保存')
    }
  } catch {
    showToast('AI 起名失败，请手动输入标题')
  } finally {
    state.suggestingTitle = false
    render(true)
  }
}

function confirmDeleteSession() {
  const session = getActiveSession()
  if (!session) return
  openConfirmModal({
    title: '删除当前会话？',
    body: '将中止进行中的请求并彻底删除该会话消息记录。已保存的制品会完好保留在制品库中。',
    confirmLabel: '确认删除',
    danger: true,
    onConfirm: async () => {
      const targetId = session.id
      cleanupSessionUiState(targetId)
      const res = await api.request('session.delete', { sessionId: targetId })
      if (res?.error) throw new Error(res.error)
      state.sessions = res.sessions
      state.activeSessionId = res.activeSessionId
      refreshActive()
      state.renaming = false
      render()
    }
  })
}

async function sendMessage() {
  const session = getActiveSession()
  if (!session) return

  const pending = pendingBySession.get(session.id)
  if (pending) {
    // Abort in-flight request and restore user's draft
    pendingBySession.delete(session.id)
    drafts.set(session.id, pending.userText)
    render(true)
    void api.request('chat.abort', { requestId: pending.requestId, sessionId: session.id }).catch(() => {})
    return
  }

  const conn = getConnection(session.connectionId)
  if (!conn) {
    openSettingsDialog()
    return
  }
  const isBlank = isInitialBlankSession(session, false)
  const model = (session.model || conn.defaultModel || '').trim()
  if (routeBlocked(conn, model, isBlank)) return
  if (!model) {
    showToast('请先选择或填写模型名称')
    return
  }
  if (conn.protocol === CONNECTION_PROTOCOLS.PI_RPC) {
    const piStatus = state.piStatusByConn.get(conn.id)
    if (piStatus && !piStatus.available) {
      showToast('Pi 本地运行时不可用，请检查配置或切换到直连 API')
      return
    }
  }

  const text = (drafts.get(session.id) || '').trim()
  if (!text) return

  const requestId = crypto.randomUUID ? crypto.randomUUID() : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const sessionId = session.id
  errorBySession.delete(sessionId)
  drafts.set(sessionId, '')
  pendingBySession.set(sessionId, { requestId, userText: text, streamingText: '', connectionId: conn.id, model })
  render()

  try {
    const res = await api.request(
      'chat.send',
      {
        sessionId,
        requestId,
        connectionId: conn.id,
        model,
        content: text,
        acceptClaudeIdentity: true,
        stream: true
      },
      { timeoutMs: 120000 }
    )

    const currentPending = pendingBySession.get(sessionId)
    if (!currentPending || currentPending.requestId !== requestId) {
      // Request was aborted or session deleted — drop late response silently
      return
    }

    pendingBySession.delete(sessionId)
    if (res?.cancelled) {
      render(true)
      return
    }
    if (res?.error) {
      errorBySession.set(sessionId, res.guidance ? `${res.error}\n${res.guidance}` : res.error)
      drafts.set(sessionId, text)
      render(true)
      return
    }
    if (res?.sessions) {
      state.sessions = res.sessions
    }
    render(getActiveSession()?.id !== sessionId)
  } catch {
    const currentPending = pendingBySession.get(sessionId)
    if (currentPending && currentPending.requestId === requestId) {
      pendingBySession.delete(sessionId)
      drafts.set(sessionId, text)
      errorBySession.set(sessionId, '请求超时或后台 Worker 不可用，请重试')
      render(true)
    }
  }
}

// Listen to worker streaming events (routed strictly by sessionId & requestId)
api.onPost('chat.delta', (payload) => {
  if (!payload || !payload.sessionId || !payload.requestId) return
  const pending = pendingBySession.get(payload.sessionId)
  if (!pending || pending.requestId !== payload.requestId) return
  pending.streamingText = typeof payload.fullText === 'string'
    ? payload.fullText
    : (pending.streamingText + String(payload.delta || ''))

  if (state.view === 'chat' && getActiveSession()?.id === payload.sessionId) {
    const streamEl = $('streaming-body')
    if (streamEl) {
      streamEl.textContent = pending.streamingText
      const logEl = $('log')
      if (logEl) logEl.scrollTop = logEl.scrollHeight
    } else {
      render()
    }
  }
})

// Artifact Overlay: In-place Edit / Create & Preview
function openArtifactEditor(draftArtifact, scopeLabel = '') {
  const isEdit = Boolean(draftArtifact.id)
  const titleInput = el('input', {
    type: 'text',
    id: 'art-title',
    value: draftArtifact.title || '',
    placeholder: '默认取原文首行，可直接修改',
    maxlength: '80',
    autocomplete: 'off'
  })

  const fieldInputs = {}
  const optionalGrid = el('div', { className: 'bz-field-grid' })
  for (const field of HANDOFF_FIELDS.slice(0, 4)) {
    const ta = el('textarea', {
      id: `art-${field.key}`,
      rows: 2,
      placeholder: field.hint
    })
    ta.value = draftArtifact[field.key] || ''
    fieldInputs[field.key] = ta
    optionalGrid.appendChild(
      el('label', { className: 'bz-field' }, el('span', { text: field.label }), ta)
    )
  }

  const excerptTa = el('textarea', {
    id: 'art-excerpt',
    rows: 5,
    placeholder: '请保留选中原文'
  })
  excerptTa.value = draftArtifact.excerpt || ''
  fieldInputs.excerpt = excerptTa

  const tipEl = el('div', { className: 'bz-error-line', role: 'alert' })

  const saveBtn = el(
    'button',
    {
      type: 'button',
      className: 'primary',
      onClick: async () => {
        const excerptVal = excerptTa.value
        if (!excerptVal.trim()) {
          tipEl.textContent = '请保留选中原文'
          excerptTa.focus()
          return
        }
        saveBtn.disabled = true
        tipEl.textContent = ''
        try {
          const res = await api.request('artifact.save', {
            id: draftArtifact.id || undefined,
            title: titleInput.value.trim() || defaultArtifactTitle(excerptVal),
            goal: fieldInputs.goal.value,
            decided: fieldInputs.decided.value,
            openQuestions: fieldInputs.openQuestions.value,
            nextSteps: fieldInputs.nextSteps.value,
            excerpt: excerptVal,
            sourceSessionId: draftArtifact.sourceSessionId || null
          })
          if (res?.error) {
            tipEl.textContent = res.error
            saveBtn.disabled = false
            return
          }
          state.artifacts = res.artifacts
          if (res.sessions) state.sessions = res.sessions
          if (!isEdit && draftArtifact.sourceSessionId) {
            getPickedSet(draftArtifact.sourceSessionId).clear()
            highlightBySession.delete(draftArtifact.sourceSessionId)
          }
          closeSheet()
          render(true)
          showToast('制品已保存到制品库')
        } catch {
          tipEl.textContent = '保存失败，请检查插件存储权限后重试'
          saveBtn.disabled = false
        }
      }
    },
    svgIcon('check', 14),
    '保存'
  )

  const cancelBtn = el('button', {
    type: 'button',
    className: 'plain',
    text: '取消',
    onClick: () => {
      if (isEdit) {
        const latest = state.artifacts.find((a) => a.id === draftArtifact.id)
        if (latest) return openArtifactPreview(latest)
      }
      closeSheet()
    }
  })

  sheetEl.replaceChildren(
    el(
      'div',
      { className: 'bz-dialog-head' },
      el('h2', { className: 'grow', text: isEdit ? '编辑制品' : '生成制品' }),
      iconBtn('关闭浮层', 'close', closeSheet)
    ),
    el(
      'div',
      { className: 'bz-dialog-body' },
      scopeLabel
        ? el('p', { className: 'muted', text: `${scopeLabel} · 可直接修改后保存，未填写项自动留空`, style: 'margin-bottom:10px' })
        : null,
      el('label', { className: 'bz-field' }, el('span', { text: '标题' }), titleInput),
      optionalGrid,
      el('label', { className: 'bz-field' }, el('span', { text: '选中原文' }), excerptTa),
      tipEl
    ),
    el('div', { className: 'bz-dialog-foot' }, cancelBtn, saveBtn)
  )
  if (!sheetEl.open) sheetEl.showModal()
}

function openArtifactPreview(artifact) {
  const mdText = formatArtifactMarkdown(artifact)
  const tipEl = el('div', { className: 'muted', role: 'status', style: 'margin-top:8px' })

  const copyBtn = el(
    'button',
    {
      type: 'button',
      className: 'plain',
      onClick: async () => {
        try {
          if (!navigator.clipboard?.writeText) throw new Error('clipboard_unavailable')
          await navigator.clipboard.writeText(mdText)
          tipEl.textContent = '已复制完整 Markdown 上下文'
          showToast('已复制上下文')
        } catch {
          openManualCopyModal(mdText)
        }
      }
    },
    svgIcon('copy', 14),
    '复制上下文'
  )

  // Button text strictly "下载" (NO .md suffix), actual saveAs exports .md matching copy verbatim
  const downloadBtn = el(
    'button',
    {
      type: 'button',
      className: 'primary',
      onClick: async () => {
        try {
          const result = await api.saveAs({
            suggestedName: buildArtifactFilename(artifact.title),
            mimeType: 'text/markdown;charset=utf-8',
            data: mdText
          })
          if (result?.status === 'saved') {
            tipEl.textContent = '已保存 Markdown 文件'
            showToast('已下载交接文件')
          }
        } catch {
          tipEl.textContent = '当前环境不支持原生另存，请使用「复制上下文」'
        }
      }
    },
    svgIcon('down', 14),
    '下载'
  )

  const editBtn = el('button', {
    type: 'button',
    className: 'link',
    text: '编辑',
    onClick: () => openArtifactEditor({ ...artifact })
  })

  const deleteBtn = el('button', {
    type: 'button',
    className: 'danger',
    text: '删除',
    onClick: () => {
      openConfirmModal({
        title: '删除这份制品？',
        body: `确定删除「${artifact.title}」？不会删除任何对话或已下载的文件。`,
        confirmLabel: '确认删除',
        danger: true,
        onConfirm: async () => {
          const res = await api.request('artifact.delete', { id: artifact.id })
          if (res?.error) throw new Error(res.error)
          state.artifacts = res.artifacts
          if (res.sessions) state.sessions = res.sessions
          closeSheet()
          render(true)
          showToast('制品已删除')
        }
      })
    }
  })

  const body = el('div', { className: 'bz-dialog-body' },
    el('h2', { text: artifact.title, style: 'font-size:16px;margin-bottom:12px' })
  )

  for (const field of HANDOFF_FIELDS.slice(0, 4)) {
    const val = (artifact[field.key] || '').trim() || '（未填写）'
    body.appendChild(
      el(
        'div',
        { className: 'bz-preview-section' },
        el('h3', { text: field.label }),
        el('div', { className: 'bz-preview-text', text: val })
      )
    )
  }

  body.append(
    el(
      'div',
      { className: 'bz-preview-section' },
      el('h3', { text: '选中原文' }),
      el('blockquote', { className: 'bz-preview-quote', text: artifact.excerpt || '（未填写）' })
    ),
    tipEl
  )

  sheetEl.replaceChildren(
    el(
      'div',
      { className: 'bz-dialog-head' },
      el('h2', { className: 'grow', text: '制品预览' }),
      deleteBtn,
      iconBtn('关闭预览', 'close', closeSheet)
    ),
    body,
    el('div', { className: 'bz-dialog-foot' }, editBtn, copyBtn, downloadBtn)
  )
  if (!sheetEl.open) sheetEl.showModal()
}

function collectCurrentExcerpt() {
  const session = getActiveSession()
  if (!session || !session.messages.length) return
  const range = resolveExcerptRange(
    session.messages,
    getPickedSet(session.id),
    highlightBySession.get(session.id) || ''
  )
  if (!range || !range.text.trim()) return

  openArtifactEditor(
    {
      title: defaultArtifactTitle(range.text),
      goal: '',
      decided: '',
      openQuestions: '',
      nextSteps: '',
      excerpt: range.text,
      sourceSessionId: session.id
    },
    range.label
  )
}

async function applyPiModelFilter(rawValue) {
  const res = await api.request('prefs.savePiModelFilter', { piModelFilter: rawValue })
  if (res?.error) throw new Error(res.error)
  state.piModelFilter = res?.prefs?.piModelFilter || ''
  if (Array.isArray(res?.sessions)) {
    state.sessions = res.sessions
  }
  // Clear stale error banners on blank Pi sessions
  for (const s of state.sessions) {
    if (s.connectionId === 'orca:pi' && isInitialBlankSession(s, pendingBySession.has(s.id))) {
      errorBySession.delete(s.id)
    }
  }
  const piConn = state.native.find((c) => c.agent === 'pi')
  if (piConn) {
    await discover(piConn, { clearExisting: true })
  } else {
    render(true)
  }
}

// Connection Settings Dialog (Pi Model Filter + Direct API + Pi Local Isolated Mode)
function openSettingsDialog(editingConn = null) {
  let activeEdit = editingConn ? { ...editingConn } : null

  const renderSettingsContent = () => {
    const body = el('div', { className: 'bz-dialog-body' })
    const foot = el('div', { className: 'bz-dialog-foot' })

    if (!activeEdit) {
      // Optional Pi Model Filter section
      const piFilterTa = el('textarea', {
        id: 'cfg-pi-model-filter',
        rows: 2,
        placeholder: '留空显示全部可用模型；可输入逗号或换行分隔的模型 ID/关键词，例如：deepseek-v4-flash, claude-sonnet'
      })
      piFilterTa.value = state.piModelFilter || ''

      const filterTipEl = el('div', { className: 'muted', role: 'status', style: 'margin-top:6px' })

      const saveFilterBtn = el('button', {
        type: 'button',
        id: 'btn-save-pi-filter',
        className: 'plain',
        text: '保存过滤',
        onClick: async () => {
          saveFilterBtn.disabled = true
          filterTipEl.textContent = '正在应用过滤并刷新 Pi 模型目录…'
          try {
            await applyPiModelFilter(piFilterTa.value)
            filterTipEl.textContent = state.piModelFilter
              ? '已应用 Pi 模型过滤，空白会话已自动对齐过滤后首项'
              : '已恢复显示本机 Pi 全部可用模型'
            showToast(state.piModelFilter ? '已保存 Pi 模型过滤' : '已恢复显示全部 Pi 模型')
            renderSettingsContent()
          } catch (err) {
            filterTipEl.textContent = err?.message || '保存 Pi 模型过滤失败'
            saveFilterBtn.disabled = false
          }
        }
      })

      const clearFilterBtn = state.piModelFilter
        ? el('button', {
            type: 'button',
            id: 'btn-clear-pi-filter',
            className: 'link',
            text: '清空显示全部',
            onClick: async () => {
              clearFilterBtn.disabled = true
              saveFilterBtn.disabled = true
              try {
                await applyPiModelFilter('')
                showToast('已恢复显示全部 Pi 模型')
                renderSettingsContent()
              } catch (err) {
                filterTipEl.textContent = err?.message || '清空失败'
                clearFilterBtn.disabled = false
                saveFilterBtn.disabled = false
              }
            }
          })
        : null

      body.appendChild(
        el(
          'section',
          { className: 'bz-settings-box' },
          el('h3', { text: 'Pi 模型过滤' }),
          el('p', {
            className: 'muted',
            text: '默认自动发现本机严格隔离 Pi 的全部可用模型，并将 Pi 默认模型置顶。填写逗号或换行分隔的模型 ID / 关键词后仅显示匹配项，留空则显示全部。'
          }),
          el('label', { className: 'bz-field', style: 'margin-bottom:8px' }, piFilterTa),
          el('div', { className: 'row wrap' }, saveFilterBtn, clearFilterBtn),
          filterTipEl
        )
      )

      // Connection list view + quick presets
      body.appendChild(
        el('p', {
          className: 'muted',
          text: '以下自定义连接均严格隔离：不注入 system/developer 提示词、不传 tools 定义、不读项目规则或宿主 OAuth 令牌。API Key 加密保存于 Orca secrets:own。',
          style: 'margin-bottom:12px'
        })
      )

      if (state.connections.length) {
        body.appendChild(el('h3', { text: '已保存连接', style: 'font-size:12px;margin-bottom:6px;color:var(--bz-muted-fg)' }))
        for (const conn of state.connections) {
          body.appendChild(
            el(
              'div',
              { className: 'bz-conn-item' },
              el(
                'div',
                { className: 'grow' },
                el('div', { text: conn.name, style: 'font-weight:600;font-size:13px' }),
                el('div', {
                  className: 'muted',
                  text: `${PROTOCOL_LABELS[conn.protocol] || conn.protocol}${conn.defaultModel ? ' · ' + conn.defaultModel : ''}`
                })
              ),
              conn.protocol !== CONNECTION_PROTOCOLS.PI_RPC
                ? el('span', { className: conn.hasKey ? 'bz-pill ok' : 'bz-pill', text: conn.hasKey ? '已存密钥' : '无密钥' })
                : el('span', { className: 'bz-pill', text: '本地隔离' }),
              el('button', {
                type: 'button',
                className: 'plain',
                text: '编辑',
                onClick: () => {
                  activeEdit = { ...conn }
                  renderSettingsContent()
                }
              }),
              el('button', {
                type: 'button',
                className: 'danger',
                text: '删除',
                onClick: () => {
                  openConfirmModal({
                    title: '删除连接配置？',
                    body: `将删除连接「${conn.name}」及其保存在 secrets:own 中的 API Key。`,
                    confirmLabel: '确认删除',
                    danger: true,
                    onConfirm: async () => {
                      const res = await api.request('config.deleteConnection', { id: conn.id })
                      if (res?.error) throw new Error(res.error)
                      state.connections = res.connections
                      renderSettingsContent()
                      render(true)
                    }
                  })
                }
              })
            )
          )
        }
      }

      body.appendChild(el('h3', { text: '新建连接预设', style: 'font-size:12px;margin:12px 0 6px;color:var(--bz-muted-fg)' }))
      const presetWrap = el('div', { className: 'row wrap' })
      for (const preset of CONNECTION_PRESETS) {
        presetWrap.appendChild(
          el('button', {
            type: 'button',
            className: 'plain',
            text: `+ ${preset.label}`,
            onClick: () => {
              activeEdit = {
                id: '',
                name: preset.label,
                protocol: preset.protocol,
                baseUrl: preset.baseUrl,
                defaultModel: preset.defaultModel,
                models: [...preset.models],
                hasKey: false,
                piExecutablePath: '',
                piAgentDir: '',
                piProvider: '',
                piOffline: false
              }
              renderSettingsContent()
            }
          })
        )
      }
      body.appendChild(presetWrap)

      foot.appendChild(el('button', { type: 'button', className: 'primary', text: '完成', onClick: closeSheet }))
    } else {
      // Edit / Add form
      const isPi = activeEdit.protocol === CONNECTION_PROTOCOLS.PI_RPC
      const statusEl = el('div', { className: 'bz-error-line', role: 'alert', style: 'margin-top:8px' })
      const okMsgEl = el('div', { className: 'muted', role: 'status', style: 'margin-top:4px' })

      const protoSelect = el(
        'select',
        {
          id: 'cfg-protocol',
          onChange: (e) => {
            activeEdit.protocol = e.target.value
            const preset = CONNECTION_PRESETS.find((p) => p.protocol === activeEdit.protocol)
            if (preset && !activeEdit.id) {
              activeEdit.baseUrl = preset.baseUrl
              activeEdit.defaultModel = preset.defaultModel
              activeEdit.models = [...preset.models]
            }
            renderSettingsContent()
          }
        },
        ...Object.entries(PROTOCOL_LABELS).map(([val, label]) =>
          el('option', { value: val, text: label, selected: activeEdit.protocol === val })
        )
      )

      const nameInput = el('input', {
        id: 'cfg-name',
        type: 'text',
        value: activeEdit.name || '',
        placeholder: '例如：OpenAI 兼容 / 本机服务'
      })

      const baseUrlInput = el('input', {
        id: 'cfg-baseurl',
        type: 'text',
        value: activeEdit.baseUrl || '',
        placeholder: 'https://api.openai.com/v1 或 http://127.0.0.1:11434/v1'
      })

      const apiKeyInput = el('input', {
        id: 'cfg-apikey',
        type: 'password',
        value: '',
        autocomplete: 'off',
        placeholder: activeEdit.hasKey ? '已加密保存于 secrets:own（留空保持不变）' : '填写 API Key（本机回环服务可留空）'
      })

      const clearKeyCb = el('input', { type: 'checkbox', style: 'width:auto;margin:0' })

      const modelInput = el('input', {
        id: 'cfg-model',
        type: 'text',
        value: activeEdit.defaultModel || '',
        placeholder: isPi ? '可选：如 provider/model 或模型 ID' : '例如：gpt-4o-mini'
      })

      const modelsListInput = el('input', {
        id: 'cfg-models',
        type: 'text',
        value: (activeEdit.models || []).join(', '),
        placeholder: '可选候选模型，逗号分隔（也可点下方拉取）'
      })

      const piExeInput = el('input', {
        id: 'cfg-pi-exe',
        type: 'text',
        value: activeEdit.piExecutablePath || '',
        placeholder: '留空自动检测 PATH 中的 pi；也可填完整路径（如 cli.js / pi.cmd）'
      })

      const piAgentDirInput = el('input', {
        id: 'cfg-pi-agent-dir',
        type: 'text',
        value: activeEdit.piAgentDir || '',
        placeholder: '可选：自定义 PI_CODING_AGENT_DIR（会话仍严格存于插件独立目录）'
      })

      body.append(
        el('label', { className: 'bz-field' }, el('span', { text: '连接模式 / 协议' }), protoSelect),
        el('label', { className: 'bz-field' }, el('span', { text: '连接名称' }), nameInput)
      )

      if (!isPi) {
        body.append(
          el('label', { className: 'bz-field' }, el('span', { text: 'Base URL / 端点地址' }), baseUrlInput),
          el('label', { className: 'bz-field' }, el('span', { text: 'API Key（仅加密保存于 secrets:own）' }), apiKeyInput)
        )
        if (activeEdit.hasKey) {
          body.append(
            el('label', { className: 'row', style: 'margin-bottom:10px;font-size:12px' }, clearKeyCb, '清除已保存的 API Key')
          )
        }
      } else {
        body.append(
          el('label', { className: 'bz-field' }, el('span', { text: 'Pi 可执行路径（留空自动检测）' }), piExeInput),
          el('label', { className: 'bz-field' }, el('span', { text: '隔离模型目录 PI_CODING_AGENT_DIR（可选）' }), piAgentDirInput),
          el('p', {
            className: 'muted',
            text: 'Pi 隔离模式强制附加 --mode rpc --no-tools --no-mcp --no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files --no-approve --system-prompt " " --extension <strip-ext>，会话落盘在插件专用目录，绝不读写普通 Pi 会话。',
            style: 'margin-bottom:10px'
          })
        )
      }

      body.append(
        el('label', { className: 'bz-field' }, el('span', { text: '默认模型' }), modelInput),
        el('label', { className: 'bz-field' }, el('span', { text: '候选模型列表（逗号分隔）' }), modelsListInput)
      )

      const toolRow = el('div', { className: 'row wrap', style: 'margin-top:6px' })
      if (isPi) {
        const detectBtn = el('button', {
          type: 'button',
          className: 'plain',
          text: '检测本机 Pi',
          onClick: async () => {
            detectBtn.disabled = true
            statusEl.textContent = ''
            okMsgEl.textContent = '正在检测…'
            try {
              const res = await api.request('pi.detect', { executablePath: piExeInput.value.trim() })
              if (res?.available) {
                okMsgEl.textContent = `已检测到 Pi ${res.version}（${res.executablePath}）`
              } else {
                okMsgEl.textContent = ''
                statusEl.textContent = `${res?.reason || 'Pi 不可用'}\n${res?.guidance || ''}`
              }
            } catch {
              okMsgEl.textContent = ''
              statusEl.textContent = '检测失败'
            } finally {
              detectBtn.disabled = false
            }
          }
        })
        toolRow.appendChild(detectBtn)
      }

      const fetchModelsBtn = el('button', {
        type: 'button',
        className: 'plain',
        text: isPi ? '拉取 Pi 模型' : '测试并拉取模型列表',
        onClick: async () => {
          fetchModelsBtn.disabled = true
          statusEl.textContent = ''
          okMsgEl.textContent = '正在请求模型列表…'
          try {
            const res = await api.request('config.listModels', {
              id: activeEdit.id || undefined,
              protocol: activeEdit.protocol,
              baseUrl: baseUrlInput.value.trim(),
              apiKey: apiKeyInput.value.trim(),
              piExecutablePath: piExeInput.value.trim(),
              piAgentDir: piAgentDirInput.value.trim(),
              piOffline: false
            })
            if (res?.error) {
              okMsgEl.textContent = ''
              statusEl.textContent = res.guidance ? `${res.error}\n${res.guidance}` : res.error
            } else {
              const found = res.models || []
              if (found.length) {
                modelsListInput.value = found.join(', ')
                if (!modelInput.value.trim()) modelInput.value = res.defaultModel || found[0]
                okMsgEl.textContent = `连接成功，获取到 ${found.length} 个模型`
              } else {
                okMsgEl.textContent = '连接成功，服务端未返回模型列表，可手动填写模型名'
              }
            }
          } catch {
            okMsgEl.textContent = ''
            statusEl.textContent = '拉取模型列表失败'
          } finally {
            fetchModelsBtn.disabled = false
          }
        }
      })
      toolRow.appendChild(fetchModelsBtn)

      body.append(toolRow, okMsgEl, statusEl)

      const backBtn = el('button', {
        type: 'button',
        className: 'plain',
        text: '返回列表',
        onClick: () => {
          activeEdit = null
          renderSettingsContent()
        }
      })

      const saveBtn = el(
        'button',
        {
          type: 'button',
          className: 'primary',
          onClick: async () => {
            saveBtn.disabled = true
            statusEl.textContent = ''
            const parsedModels = modelsListInput.value
              .split(/[,，\n]/)
              .map((s) => s.trim())
              .filter(Boolean)
            try {
              const res = await api.request('config.saveConnection', {
                id: activeEdit.id || undefined,
                name: nameInput.value.trim(),
                protocol: activeEdit.protocol,
                baseUrl: baseUrlInput.value.trim(),
                defaultModel: modelInput.value.trim(),
                models: parsedModels,
                apiKey: apiKeyInput.value,
                clearKey: clearKeyCb.checked,
                piExecutablePath: piExeInput.value.trim(),
                piAgentDir: piAgentDirInput.value.trim(),
                piOffline: false
              })
              if (res?.error) {
                statusEl.textContent = res.error
                saveBtn.disabled = false
                return
              }
              apiKeyInput.value = ''
              state.connections = res.connections

              // If current session is empty and unbound, auto-bind to the newly saved connection
              const active = getActiveSession()
              if (active && !active.messages.length && !active.connectionId) {
                const bound = await api.request('session.bind', {
                  sessionId: active.id,
                  connectionId: res.connection.id,
                  model: res.connection.defaultModel
                })
                if (bound?.sessions) state.sessions = bound.sessions
              }

              if (res.connection.protocol === CONNECTION_PROTOCOLS.PI_RPC) {
                void refreshPiDetection(res.connection)
              }
              activeEdit = null
              renderSettingsContent()
              render(true)
              showToast('连接配置已保存')
            } catch {
              statusEl.textContent = '保存失败，请检查权限与系统密钥库'
              saveBtn.disabled = false
            }
          }
        },
        svgIcon('check', 14),
        '保存连接'
      )

      foot.append(backBtn, saveBtn)
    }

    sheetEl.replaceChildren(
      el(
        'div',
        { className: 'bz-dialog-head' },
        el('h2', { className: 'grow', text: activeEdit ? (activeEdit.id ? '编辑连接' : '新建连接') : '连接设置' }),
        iconBtn('关闭设置', 'close', closeSheet)
      ),
      body,
      foot
    )
  }

  renderSettingsContent()
  if (!sheetEl.open) sheetEl.showModal()
}

// Text highlight detection inside message bodies (replaces full-message selection)
document.addEventListener('mouseup', (event) => {
  if (state.view !== 'chat') return
  if (event.target?.closest?.('button, dialog, input, textarea, select')) return
  const session = getActiveSession()
  if (!session || !session.messages.length) return
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed) return
  const anchorMsg = sel.anchorNode?.nodeType === 1
    ? sel.anchorNode.closest?.('.bz-msg-body')
    : sel.anchorNode?.parentElement?.closest?.('.bz-msg-body')
  const focusMsg = sel.focusNode?.nodeType === 1
    ? sel.focusNode.closest?.('.bz-msg-body')
    : sel.focusNode?.parentElement?.closest?.('.bz-msg-body')
  if (anchorMsg && anchorMsg === focusMsg && sel.toString().trim()) {
    getPickedSet(session.id).clear()
    highlightBySession.set(session.id, sel.toString())
    render(true)
  }
})

// Render Functions
function renderHeader() {
  return el(
    'header',
    { className: 'bz-header' },
    el('span', { className: 'bz-logo', 'aria-hidden': 'true' }, svgIcon('star', 16)),
    el('h1', { className: 'bz-title grow', text: '白纸' }),
    el(
      'button',
      {
        type: 'button',
        className: 'plain',
        id: 'btn-settings',
        onClick: () => openSettingsDialog()
      },
      svgIcon('settings', 14),
      '连接设置'
    )
  )
}

function renderTabs() {
  return el(
    'nav',
    { className: 'bz-tabs', 'aria-label': '视图切换' },
    el(
      'button',
      {
        type: 'button',
        className: state.view === 'chat' ? 'active' : '',
        onClick: () => { state.view = 'chat'; state.renaming = false; render() }
      },
      svgIcon('chat', 14),
      '对话'
    ),
    el(
      'button',
      {
        type: 'button',
        className: state.view === 'library' ? 'active' : '',
        onClick: () => { state.view = 'library'; state.renaming = false; render() }
      },
      svgIcon('box', 14),
      `制品库 ${state.artifacts.length}`
    )
  )
}

function renderSessionAside(activeSession) {
  if (state.view !== 'chat') return null
  const toolbar = el('div', { className: 'bz-session-bar' })

  if (state.renaming) {
    const input = el('input', {
      id: 'rename-input',
      type: 'text',
      className: 'grow',
      'aria-label': '会话标题',
      maxlength: '48',
      value: state.renameDraft,
      onInput: (e) => {
        state.renameDraft = e.target.value
        state.renameSource = 'manual'
      },
      onKeydown: (e) => {
        if (e.isComposing) return
        if (e.key === 'Enter') {
          e.preventDefault()
          void commitRename()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          cancelRename()
        }
      }
    })

    const hasCommitted = Boolean(activeSession?.messages?.length)
    const aiBtn = el('button', {
      type: 'button',
      className: 'link',
      id: 'btn-ai-title',
      disabled: !hasCommitted || state.suggestingTitle,
      text: state.suggestingTitle ? '起名中…' : 'AI 起名',
      title: hasCommitted ? '基于当前会话已提交消息生成标题候选' : '发送消息后可用 AI 起名',
      onClick: () => void triggerAiTitle()
    })

    toolbar.append(
      input,
      aiBtn,
      iconBtn('确认重命名', 'check', () => void commitRename()),
      iconBtn('取消重命名', 'close', cancelRename)
    )
  } else {
    const select = el(
      'select',
      {
        id: 'session-select',
        className: 'grow',
        'aria-label': '切换会话',
        onChange: (e) => setActiveSession(e.target.value)
      },
      ...state.sessions.map((s, idx) => {
        const prefix = pendingBySession.has(s.id) ? '… ' : ''
        return el('option', {
          value: s.id,
          text: prefix + sessionDisplayTitle(s, idx + 1),
          selected: s.id === activeSession?.id
        })
      })
    )

    // Strictly ONLY 3 icon buttons next to session title: New (+), Rename (pencil), Delete (trash)
    toolbar.append(
      select,
      iconBtn('新建会话', 'plus', () => void createNewBlankSession()),
      iconBtn('重命名会话', 'pen', startRename),
      iconBtn('删除会话', 'trash', confirmDeleteSession, 'danger')
    )
  }

  const wideList = el('div', { className: 'bz-wide-list' })
  state.sessions.forEach((s, idx) => {
    const conn = getConnection(s.connectionId)
    const isCurrent = s.id === activeSession?.id
    const prefix = pendingBySession.has(s.id) ? '回复中 · ' : ''
    wideList.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'bz-card' + (isCurrent ? ' selected' : ''),
          onClick: () => setActiveSession(s.id)
        },
        el('span', { className: 'bz-card-title', text: sessionDisplayTitle(s, idx + 1) }),
        el('span', {
          className: 'bz-card-meta',
          text: `${prefix}${conn ? conn.name : '未选择连接'} · ${s.messages.length} 条消息`
        })
      )
    )
  })

  return el(
    'aside',
    { className: 'bz-aside' },
    toolbar,
    state.renaming
      ? el('span', { className: 'bz-rename-hint', text: 'AI 起名仅使用当前已提交消息，按 Enter 或点 ✓ 确认保存' })
      : null,
    wideList
  )
}

function renderChatView(session) {
  const pending = session ? pendingBySession.get(session.id) : null
  const isBlank = isInitialBlankSession(session, Boolean(pending))
  const conn = getConnection(pending?.connectionId || session?.connectionId)
  const isPi = conn?.protocol === CONNECTION_PROTOCOLS.PI_RPC
  const piStatus = isPi ? state.piStatusByConn.get(conn.id) : null
  const piBlocked = Boolean(isPi && piStatus && !piStatus.available)

  const selected = (pending?.model || session?.model || conn?.defaultModel || '').trim()
  const modelChoices = conn?.agent
    ? conn.models || []
    : conn
      ? [...new Set([session?.model, conn.defaultModel, ...(conn.models || [])].filter(Boolean))]
      : []
  const canSend = Boolean(conn && selected && !piBlocked && !routeBlocked(conn, selected, isBlank))

  // Editable Harness & Model selector bar: ONLY shown for initial blank sessions
  let routesBar = null
  if (isBlank) {
    const connSelect = el(
      'select',
      {
        id: 'route-connection',
        'aria-label': '选择 Harness',
        onChange: (e) => {
          const nextId = e.target.value
          const nextConn = getConnection(nextId)
          void handleRouteSwitch(nextId, nextConn?.agent ? '' : nextConn?.defaultModel || '')
        }
      },
      el('option', { value: '', text: '选择 Harness', disabled: true, selected: !conn }),
      ...[...state.native, ...state.connections].map((c) =>
        el('option', { value: c.id, text: c.name, selected: c.id === conn?.id })
      )
    )

    let modelControl
    if (conn?.agent || modelChoices.length > 0) {
      const hasValidSelected = modelChoices.includes(selected)
      modelControl = el(
        'select',
        {
          id: 'route-model',
          'aria-label': '选择模型',
          disabled: !conn || piBlocked || !modelChoices.length,
          onChange: (e) => void handleRouteSwitch(conn.id, e.target.value)
        },
        !hasValidSelected
          ? el('option', {
              value: '',
              text: conn?.loading ? '读取中…' : selected ? '原模型已不可用' : '选择模型',
              disabled: true,
              selected: true
            })
          : null,
        ...modelChoices.map((m) =>
          el('option', { value: m, text: m, selected: m === selected })
        )
      )
    } else {
      modelControl = el('input', {
        id: 'route-model',
        type: 'text',
        'aria-label': '填写模型',
        disabled: !conn || piBlocked,
        value: session?.model || '',
        placeholder: !conn ? '请先选连接' : piBlocked ? 'Pi 不可用' : '输入模型名后回车',
        onChange: (e) => {
          if (conn) void handleRouteSwitch(conn.id, e.target.value.trim())
        }
      })
    }

    const discoveryText = conn?.agent
      ? conn.loading
        ? '正在读取模型目录…'
        : conn.limit ||
          (selected && !modelChoices.includes(selected)
            ? '原模型已不可用，请重新选择。'
            : conn.agent === 'pi' && conn.filterActive
              ? `Pi 隔离目录 · 已过滤 ${modelChoices.length}/${conn.totalCount || modelChoices.length} 个模型`
              : `${conn.agent === 'pi' ? 'Pi 隔离目录' : 'Orca'} · ${modelChoices.length} 个模型，发送时验证原账号权限`)
      : ''

    routesBar = el(
      'div',
      { className: 'bz-routes', id: 'routes-bar' },
      el('label', {}, 'Harness', connSelect),
      el('label', {}, '模型', modelControl),
      conn?.agent
        ? el(
            'div',
            { className: 'bz-discovery' },
            el('span', { role: 'status', text: discoveryText }),
            el('button', {
              type: 'button',
              className: 'plain',
              text: '刷新',
              disabled: conn.loading,
              onClick: () => void discover(conn, { clearExisting: true })
            })
          )
        : null
    )
  }

  // Message log
  const log = el('div', { className: 'bz-scroll', id: 'log' })

  if (piBlocked) {
    log.appendChild(
      el(
        'div',
        { className: 'bz-banner', role: 'alert' },
        el('h3', { text: 'Pi 本地隔离模式不可用（未静默降级）' }),
        el('p', { text: piStatus.reason }),
        el('p', { text: piStatus.guidance }),
        el(
          'div',
          { className: 'row wrap' },
          el('button', {
            type: 'button',
            className: 'primary',
            text: '配置直连 API 或修复 Pi 路径',
            onClick: () => openSettingsDialog()
          }),
          el('button', {
            type: 'button',
            className: 'plain',
            text: '重新检测 Pi',
            onClick: () => void refreshPiDetection(conn)
          })
        )
      )
    )
  }

  const messages = session?.messages || []
  const pickedSet = session ? getPickedSet(session.id) : new Set()

  if (!messages.length && !pending) {
    if (!piBlocked) {
      const empty = el(
        'div',
        { className: 'bz-empty' },
        el('div', { className: 'bz-empty-mark', 'aria-hidden': 'true' }, svgIcon('star', 28)),
        el('h2', { text: '从一张白纸开始' }),
        el('p', {
          text: conn?.agent === 'claude'
            ? '已启用 Claude CLI 隔离模式：禁工具、禁项目规则与记忆，仅发送当前会话内容。'
            : '零系统提示、零工具、零跨会话记忆。只发送你在当前会话中的消息与回复。'
        })
      )
      if (!state.native.length && !state.connections.length) {
        empty.appendChild(
          el('button', {
            type: 'button',
            className: 'primary',
            text: '配置模型连接',
            onClick: () => openSettingsDialog()
          })
        )
      }
      log.appendChild(empty)
    }
  } else {
    messages.forEach((msg, index) => {
      const isPicked = pickedSet.has(index)
      const pickBtn = el(
        'button',
        {
          type: 'button',
          className: 'bz-pick-btn' + (isPicked ? ' picked' : ''),
          onClick: () => {
            highlightBySession.delete(session.id)
            if (pickedSet.has(index)) pickedSet.delete(index)
            else pickedSet.add(index)
            render(true)
          }
        },
        isPicked ? svgIcon('check', 12) : null,
        isPicked ? '已选' : '选取'
      )

      const roleLabel = el(
        'span',
        { className: 'bz-msg-role' },
        msg.role === 'assistant' ? svgIcon('star', 13) : null,
        msg.role === 'user' ? '你' : (session.model || conn?.name || '模型')
      )

      // Strict plain-text rendering via textContent (XSS-proof)
      const bodyEl = el('div', { className: 'bz-msg-body', text: msg.content })

      log.appendChild(
        el(
          'article',
          { className: `bz-msg-item ${msg.role}` },
          el('div', { className: 'bz-msg-head' }, roleLabel, pickBtn),
          bodyEl
        )
      )
    })

    if (pending) {
      log.append(
        el(
          'article',
          { className: 'bz-msg-item user' },
          el('div', { className: 'bz-msg-head' }, el('span', { className: 'bz-msg-role', text: '你' })),
          el('div', { className: 'bz-msg-body', text: pending.userText })
        ),
        el(
          'article',
          { className: 'bz-msg-item assistant' },
          el(
            'div',
            { className: 'bz-msg-head' },
            el('span', { className: 'bz-msg-role' }, svgIcon('star', 13), pending.model || session.model || conn?.name || '模型')
          ),
          el('div', {
            className: 'bz-msg-body',
            id: 'streaming-body',
            text: pending.streamingText || '正在等待回复…'
          })
        )
      )
    }
  }

  // Footer: Saved artifact shortcut + Custom Excerpt Range Bar + Composer
  const footer = el('footer', { className: 'bz-footer' })

  const latestArtifact = session?.lastSavedArtifactId
    ? state.artifacts.find((a) => a.id === session.lastSavedArtifactId)
    : null
  if (latestArtifact) {
    footer.appendChild(
      el(
        'div',
        { className: 'bz-saved-bar' },
        el('span', { className: 'muted grow', text: `已保存 · ${latestArtifact.title}` }),
        el(
          'button',
          {
            type: 'button',
            className: 'link',
            onClick: () => openArtifactPreview(latestArtifact)
          },
          svgIcon('box', 13),
          '查看制品'
        )
      )
    )
  }

  const range = session
    ? resolveExcerptRange(messages, pickedSet, highlightBySession.get(session.id) || '')
    : null

  // Show minimal range bar above composer ONLY when user made a custom selection (multi-pick or highlight).
  // Default range ("最近一条回复") takes no extra bar; clicking "生成制品" in the composer bar uses it directly.
  if (range?.isCustom) {
    footer.appendChild(
      el(
        'div',
        { className: 'bz-range-bar', id: 'excerpt-bar' },
        el('span', { className: 'grow', text: range.label }),
        el('button', {
          type: 'button',
          id: 'btn-clear-excerpt',
          text: '清除选择',
          onClick: () => {
            pickedSet.clear()
            highlightBySession.delete(session.id)
            window.getSelection()?.removeAllRanges?.()
            render(true)
          }
        })
      )
    )
  }

  const sessionError = session ? errorBySession.get(session.id) : ''
  if (sessionError) {
    footer.appendChild(el('div', { className: 'bz-error-line', role: 'alert', text: sessionError }))
  }

  const draftEl = el('textarea', {
    id: 'draft',
    rows: 2,
    'aria-label': '消息输入',
    disabled: Boolean(pending) || !canSend,
    placeholder: conn?.agent && !canSend
      ? '当前不可发送'
      : !conn
        ? '请先点击右上角「连接设置」配置模型'
        : piBlocked
          ? 'Pi 本地运行时不可用，请切换连接'
          : '写下一个想法… (Enter 发送，Shift + Enter 换行)',
    onInput: (e) => {
      if (session) drafts.set(session.id, e.target.value)
    },
    onKeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        void sendMessage()
      }
    }
  })
  draftEl.value = session ? (drafts.get(session.id) || '') : ''

  const artifactBtn = range
    ? el(
        'button',
        {
          type: 'button',
          id: 'btn-generate-artifact',
          className: 'plain bz-artifact-btn',
          title: `生成制品（当前范围：${range.label}）`,
          onClick: collectCurrentExcerpt
        },
        svgIcon('box', 13),
        '生成制品'
      )
    : null

  const sendBtn = el(
    'button',
    {
      type: 'button',
      id: 'btn-send',
      className: pending ? 'danger-solid' : 'primary',
      disabled: !pending && !canSend,
      onClick: () => void sendMessage()
    },
    svgIcon(pending ? 'stop' : 'up', 14),
    pending ? '停止' : '发送'
  )

  const boundRouteLabel = [conn?.name || '已绑定', selected].filter(Boolean).join(' · ')
  const composerStatusTag = isBlank
    ? el(
        'span',
        { className: 'bz-isolation-tag' },
        svgIcon('lock', 12),
        conn?.agent === 'claude' ? 'CLI · 仅当前会话' : '严格隔离 · 仅当前会话'
      )
    : el(
        'span',
        {
          id: 'bound-route-tag',
          className: 'bz-bound-route',
          'aria-label': `当前会话已绑定 ${boundRouteLabel}`,
          title: `已绑定：${boundRouteLabel}（更换 Harness 或模型请点「+」新建空白会话）`
        },
        svgIcon('lock', 12),
        el('span', { className: 'bz-bound-route-text', text: boundRouteLabel })
      )

  footer.appendChild(
    el(
      'div',
      { className: 'bz-composer' },
      draftEl,
      el(
        'div',
        { className: 'bz-composer-bar' },
        composerStatusTag,
        el('div', { className: 'bz-composer-actions' }, artifactBtn, sendBtn)
      )
    )
  )

  return el('main', { className: 'bz-main' }, log, routesBar, footer)
}

function renderLibraryView() {
  const scroll = el('div', { className: 'bz-scroll' })
  scroll.appendChild(
    el('div', { className: 'row between', style: 'margin-bottom:10px' },
      el('h2', { text: '独立制品库', style: 'font-size:15px' }),
      el('span', { className: 'muted', text: '删除会话不影响已保存制品' })
    )
  )

  if (!state.artifacts.length) {
    scroll.appendChild(
      el(
        'div',
        { className: 'bz-empty' },
        el('div', { className: 'bz-empty-mark', 'aria-hidden': 'true' }, svgIcon('box', 26)),
        el('h2', { text: '还没有保存的制品' }),
        el('p', { text: '在对话中默认取最近一条回复，或选取消息/划选文字后点击「生成制品」。' })
      )
    )
  } else {
    for (const item of state.artifacts) {
      const previewSnippet = (item.excerpt || '').replace(/\s+/g, ' ').slice(0, 60)
      scroll.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: 'bz-card',
            onClick: () => openArtifactPreview(item)
          },
          el('span', { className: 'bz-card-title', text: item.title }),
          el('span', { className: 'bz-card-meta', text: previewSnippet })
        )
      )
    }
  }

  return el('main', { className: 'bz-main' }, scroll)
}

function render(preserveScroll = false) {
  const prevScroll = $('log')?.scrollTop ?? 0
  const activeEl = document.activeElement
  const activeElementId = activeEl?.id
  const selStart = typeof activeEl?.selectionStart === 'number' ? activeEl.selectionStart : null
  const selEnd = typeof activeEl?.selectionEnd === 'number' ? activeEl.selectionEnd : null
  const activeSession = getActiveSession()

  const shell = el('div', { className: 'bz-shell' })
  const aside = renderSessionAside(activeSession)
  if (aside) shell.appendChild(aside)
  shell.appendChild(state.view === 'chat' ? renderChatView(activeSession) : renderLibraryView())

  appEl.replaceChildren(renderHeader(), renderTabs(), shell)

  const logEl = $('log')
  if (logEl) {
    logEl.scrollTop = preserveScroll ? prevScroll : logEl.scrollHeight
  }
  if ((activeElementId === 'rename-input' || activeElementId === 'draft') && $(activeElementId)) {
    const nextEl = $(activeElementId)
    nextEl.focus()
    if (selStart !== null && selEnd !== null && typeof nextEl.setSelectionRange === 'function') {
      try { nextEl.setSelectionRange(selStart, selEnd) } catch {}
    }
  }
}

// Theme sync with Orca host
function applyTheme(colorScheme) {
  if (colorScheme === 'dark') {
    document.documentElement.classList.add('dark')
    document.documentElement.classList.remove('light')
  } else if (colorScheme === 'light') {
    document.documentElement.classList.add('light')
    document.documentElement.classList.remove('dark')
  }
}

api.onTheme((payload) => {
  if (payload?.colorScheme) applyTheme(payload.colorScheme)
})

// Bootstrap persisted state from trusted worker
async function bootstrap() {
  try {
    const data = await api.request('state.bootstrap')
    state.native = data?.native || []
    state.connections = Array.isArray(data?.connections) ? data.connections : []
    state.sessions = Array.isArray(data?.sessions) ? data.sessions : []
    state.activeSessionId = data?.activeSessionId || state.sessions[0]?.id || null
    state.artifacts = Array.isArray(data?.artifacts) ? data.artifacts : []
    state.piModelFilter = data?.prefs?.piModelFilter || ''
    state.loaded = true
    render()

    refreshActive()
  } catch {
    state.loaded = true
    showToast('无法连接后台 Worker，请检查插件权限')
    render()
  }
}

void bootstrap()
