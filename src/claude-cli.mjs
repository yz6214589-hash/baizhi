import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'

export async function claudeChat(model, messages, signal) {
  const base = path.join(process.env.APPDATA || '', 'orca', 'agent-runtimes', 'claude')
  const versions = fs.existsSync(base)
    ? fs
        .readdirSync(base)
        .filter((v) => /^2\.1\.\d+$/.test(v) && Number(v.split('.')[2]) >= 355)
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    : []
  const settings = path.join(os.homedir(), '.claude', 'settings.json')
  if (!process.env.APPDATA || !versions.length || !fs.existsSync(settings)) {
    throw Error('未找到 Orca Claude CLI 或原生 settings.json，请检查本机安装与登录。')
  }
  const exe = path.join(base, versions[0], 'claude.exe')
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'baizhi-plugin-claude-'))
  const env = { HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, TEMP: cwd, TMP: cwd }
  for (const k of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'NO_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[k]) env[k] = process.env[k]
  }
  const args = [
    '--bare',
    '--settings',
    settings,
    '--setting-sources',
    '',
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--tools',
    '',
    '--no-session-persistence',
    '--model',
    model,
    '--system-prompt',
    ' ',
    '--max-turns',
    '1',
    '--output-format',
    'json',
    '-p'
  ]
  try {
    const raw = await new Promise((resolve, reject) => {
      const child = spawn(exe, args, { cwd, env, windowsHide: true, signal, timeout: 105000 })
      let out = ''
      let failed = false
      child.stdout.setEncoding('utf8').on('data', (s) => {
        out += s
        if (out.length > 4000000) child.kill()
      })
      child.stderr.resume()
      child.stdin.on('error', () => {})
      child.on('error', () => {
        failed = true
      })
      child.on('close', (code) =>
        failed || code === null ? reject(Error('Claude CLI 启动失败、取消或超时')) : resolve({ out, code })
      )
      child.stdin.end(messages.length === 1 ? messages[0].content : JSON.stringify(messages))
    })
    let data
    try {
      data = JSON.parse(raw.out.trim().split(/\r?\n/).at(-1))
    } catch {
      throw Error('Claude CLI 未返回可验证的 JSON，请检查运行时和代理。')
    }
    if (raw.code || data.is_error || !data.result?.trim()) {
      throw Error(
        /401|403|authentication_error|not logged in/i.test(data.result)
          ? 'Claude CLI 认证失败，请检查原生 settings.json 中的代理与授权。隔离模式不读取 OAuth 钥匙串。'
          : 'Claude CLI 请求失败，请检查原生代理、网络和模型权限。'
      )
    }
    const actual = Object.keys(data.modelUsage || {})
    if (actual.length !== 1 || actual[0].replace(/\[1m\]$/i, '') !== model.replace(/\[1m\]$/i, '')) {
      throw Error('Claude CLI 返回的模型与选择不一致或无法核实，未保存回复。')
    }
    return data.result
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}
