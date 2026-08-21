import { execFileSync } from 'node:child_process'
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici'

const PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'] as const
const NO_PROXY_KEYS = ['NO_PROXY', 'no_proxy'] as const
const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1']

type ProxySource = 'environment' | 'windows' | 'none'

export interface ProxyStatus {
  enabled: boolean
  source: ProxySource
  proxy: string
  no_proxy: string
}

let configured: ProxyStatus | undefined

const clean = (value: unknown): string => String(value || '').trim().replace(/^['"]|['"]$/g, '')

function firstEnvironmentValue(keys: readonly string[]): string {
  for (const key of keys) {
    const value = clean(process.env[key])
    if (value) return value
  }
  return ''
}

function normalizeProxy(value: string): string {
  const proxy = clean(value)
  if (!proxy) return ''
  const withProtocol = /^[a-z][a-z\d+.-]*:\/\//i.test(proxy) ? proxy : `http://${proxy}`
  try {
    const url = new URL(withProtocol)
    return ['http:', 'https:'].includes(url.protocol) && url.hostname ? url.toString().replace(/\/$/, '') : ''
  } catch {
    return ''
  }
}

function mergeNoProxy(value: string): string {
  const entries = clean(value).split(/[\s,]+/).filter(Boolean)
  if (entries.includes('*')) return '*'
  const lower = new Set(entries.map(item => item.toLowerCase()))
  for (const host of LOOPBACK_NO_PROXY) if (!lower.has(host)) entries.push(host)
  return entries.join(',')
}

function windowsProxy(): string {
  if (process.platform !== 'win32') return ''
  try {
    const output = execFileSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'], { encoding: 'utf8', timeout: 2_000, windowsHide: true })
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(output)) return ''
    const serverOutput = execFileSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'], { encoding: 'utf8', timeout: 2_000, windowsHide: true })
    const server = clean(/ProxyServer\s+REG_SZ\s+(.+)$/im.exec(serverOutput)?.[1])
    if (!server) return ''
    if (!server.includes('=')) return normalizeProxy(server)
    const entries = Object.fromEntries(server.split(';').map(item => item.trim().split('=', 2)).filter(item => item.length === 2))
    return normalizeProxy(entries.https || entries.http || entries.socks || '')
  } catch {
    return ''
  }
}

function maskedProxy(value: string): string {
  if (!value) return ''
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = url.username ? '***' : ''
      url.password = url.password ? '***' : ''
    }
    return url.toString().replace(/\/$/, '')
  } catch {
    return ''
  }
}

export function configureAutomaticProxy(): ProxyStatus {
  if (configured) return configured
  const environmentProxy = normalizeProxy(firstEnvironmentValue(PROXY_KEYS))
  const detectedProxy = environmentProxy || windowsProxy()
  const noProxy = mergeNoProxy(firstEnvironmentValue(NO_PROXY_KEYS))
  if (!detectedProxy) {
    configured = { enabled: false, source: 'none', proxy: '', no_proxy: noProxy }
    return configured
  }

  // Keep all network clients—including the embedded Pi model runtime—on one
  // dispatcher. Loopback is always excluded so Dashboard/API calls stay local.
  process.env.HTTP_PROXY = process.env.HTTP_PROXY || detectedProxy
  process.env.HTTPS_PROXY = process.env.HTTPS_PROXY || detectedProxy
  process.env.NO_PROXY = noProxy
  setGlobalDispatcher(new EnvHttpProxyAgent({
    httpProxy: detectedProxy,
    httpsProxy: detectedProxy,
    noProxy,
  }))
  configured = {
    enabled: true,
    source: environmentProxy ? 'environment' : 'windows',
    proxy: maskedProxy(detectedProxy),
    no_proxy: noProxy,
  }
  return configured
}

export function automaticProxyStatus(): ProxyStatus {
  return configured || configureAutomaticProxy()
}
