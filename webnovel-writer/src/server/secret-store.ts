import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type SecretName = 'deepseek' | 'embedding' | 'rerank'

export interface SecretStore {
  get(name: SecretName): Promise<string>
  set(name: SecretName, value: string): Promise<void>
}

export class RoutedSecretStore implements SecretStore {
  constructor(private readonly project: SecretStore, private readonly sharedRag: SecretStore) {}
  get(name: SecretName): Promise<string> { return (name === 'deepseek' ? this.project : this.sharedRag).get(name) }
  set(name: SecretName, value: string): Promise<void> { return (name === 'deepseek' ? this.project : this.sharedRag).set(name, value) }
}

interface SecretFile {
  version: 1
  secrets: Partial<Record<SecretName, string>>
}

const ENV_NAMES: Record<SecretName, string> = {
  deepseek: 'DEEPSEEK_API_KEY',
  embedding: 'EMBEDDING_API_KEY',
  rerank: 'RERANK_API_KEY',
}

const PROTECT_SCRIPT = `
Add-Type -AssemblyName System.Security
$value = [Environment]::GetEnvironmentVariable('WEBNOVEL_SECRET_VALUE', 'Process')
$bytes = [Text.Encoding]::UTF8.GetBytes($value)
$protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($protected)
`

const UNPROTECT_SCRIPT = `
Add-Type -AssemblyName System.Security
$blob = [Environment]::GetEnvironmentVariable('WEBNOVEL_SECRET_BLOB', 'Process')
$bytes = [Convert]::FromBase64String($blob)
$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))
`

export class ProjectSecretStore implements SecretStore {
  private readonly memory = new Map<SecretName, string>()

  constructor(private readonly path: string) {}

  async get(name: SecretName): Promise<string> {
    const environmentValue = String(process.env[ENV_NAMES[name]] || '').trim()
    if (environmentValue) return environmentValue
    const cached = this.memory.get(name)
    if (cached) return cached
    const file = await this.readFile()
    const blob = file.secrets[name]
    if (!blob) return ''
    const value = await this.unprotect(blob)
    this.memory.set(name, value)
    return value
  }

  async set(name: SecretName, value: string): Promise<void> {
    const normalized = value.trim()
    if (!normalized) throw new Error(`${name} API Key 不能为空`)
    const file = await this.readFile()
    file.secrets[name] = await this.protect(normalized)
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await chmod(temporary, 0o600).catch(() => undefined)
    try {
      await rename(temporary, this.path)
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
    this.memory.set(name, normalized)
  }

  private async readFile(): Promise<SecretFile> {
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as Partial<SecretFile>
      return { version: 1, secrets: parsed.secrets || {} }
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
      if (code === 'ENOENT') return { version: 1, secrets: {} }
      throw error
    }
  }

  private async protect(value: string): Promise<string> {
    if (process.platform !== 'win32') throw new Error('当前平台没有可用的系统凭据加密后端；请改用环境变量配置 API Key')
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROTECT_SCRIPT], {
      env: { ...process.env, WEBNOVEL_SECRET_VALUE: value }, windowsHide: true, maxBuffer: 1024 * 1024,
    })
    const blob = stdout.trim()
    if (!blob) throw new Error('系统凭据加密失败')
    return blob
  }

  private async unprotect(blob: string): Promise<string> {
    if (process.platform !== 'win32') throw new Error('当前平台没有可用的系统凭据解密后端；请改用环境变量配置 API Key')
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', UNPROTECT_SCRIPT], {
      env: { ...process.env, WEBNOVEL_SECRET_BLOB: blob }, windowsHide: true, maxBuffer: 1024 * 1024,
    })
    return stdout.trim()
  }
}
