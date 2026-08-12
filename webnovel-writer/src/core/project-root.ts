import { access, readdir, readFile, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize, resolve } from 'node:path'
import { writeJsonAtomic, readJson } from './json.js'

const POINTER = join('.claude', '.webnovel-current-project')

async function exists(path: string): Promise<boolean> {
  try { await access(path, constants.F_OK); return true } catch { return false }
}

export async function isProjectRoot(path: string): Promise<boolean> {
  return exists(join(path, '.webnovel', 'state.json'))
}

function parents(path: string): string[] {
  const result: string[] = []
  let current = resolve(path)
  while (true) {
    result.push(current)
    const parent = resolve(current, '..')
    if (parent === current) return result
    current = parent
  }
}

async function pointerTarget(workspace: string): Promise<string | undefined> {
  for (const candidate of parents(workspace)) {
    const pointer = join(candidate, POINTER)
    try {
      const raw = (await readFile(pointer, 'utf8')).trim()
      if (!raw) continue
      const target = resolve(isAbsolute(raw) ? raw : join(candidate, '.claude', raw))
      if (await isProjectRoot(target)) return target
    } catch { /* no pointer */ }
  }
  return undefined
}

async function uniqueChild(workspace: string): Promise<string | undefined> {
  try {
    const entries = await readdir(workspace, { withFileTypes: true })
    const matches: string[] = []
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const candidate = join(workspace, entry.name)
        if (await isProjectRoot(candidate)) matches.push(resolve(candidate))
      }
    }
    return matches.length === 1 ? matches[0] : undefined
  } catch { return undefined }
}

function registryPath(): string {
  const claudeHome = process.env.WEBNOVEL_CLAUDE_HOME || process.env.CLAUDE_HOME || join(homedir(), '.claude')
  return join(claudeHome, 'webnovel-writer', 'workspaces.json')
}

type Registry = { schema_version: number; workspaces: Record<string, { current_project_root: string }>; last_used_project_root?: string }

async function registryTarget(workspace: string): Promise<string | undefined> {
  const registry = await readJson<Registry>(registryPath(), { schema_version: 1, workspaces: {} })
  const key = normalize(resolve(workspace)).toLowerCase()
  const match = Object.entries(registry.workspaces).find(([item]) => key === normalize(item).toLowerCase() || key.startsWith(`${normalize(item).toLowerCase()}${process.platform === 'win32' ? '\\' : '/'}`))
  const target = match?.[1]?.current_project_root
  return target && await isProjectRoot(target) ? resolve(target) : undefined
}

export async function resolveProjectRoot(explicit?: string, cwd = process.cwd()): Promise<string> {
  const env = process.env.WEBNOVEL_PROJECT_ROOT
  if (explicit || env) {
    const candidate = resolve(explicit || env!)
    if (await isProjectRoot(candidate)) return candidate
    const indirect = await pointerTarget(candidate) || await uniqueChild(candidate) || await registryTarget(candidate)
    if (indirect) return indirect
    throw new Error(`Not a webnovel project root (missing .webnovel/state.json): ${candidate}`)
  }
  for (const base of parents(cwd)) {
    if (await isProjectRoot(base)) return base
    const conventional = join(base, 'webnovel-project')
    if (await isProjectRoot(conventional)) return resolve(conventional)
  }
  const indirect = await pointerTarget(cwd) || await registryTarget(cwd)
  if (indirect) return indirect
  throw new Error('无法定位书项目：请传入 --project-root，或先运行 webnovel use <project_root>')
}

export async function useProject(projectRoot: string, workspace = process.cwd()): Promise<void> {
  const root = await resolveProjectRoot(projectRoot, workspace)
  const claudeDir = join(workspace, '.claude')
  if (await exists(claudeDir)) await writeFile(join(claudeDir, '.webnovel-current-project'), root, 'utf8')
  const path = registryPath()
  const registry = await readJson<Registry>(path, { schema_version: 1, workspaces: {} })
  registry.workspaces[normalize(resolve(workspace)).toLowerCase()] = { current_project_root: root }
  registry.last_used_project_root = root
  await writeJsonAtomic(path, registry)
}
