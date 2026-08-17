import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

export interface TrashedProject {
  id: string
  title: string
  original_root: string
  trashed_at: string
  current_chapter: number
  total_words: number
}

const TRASH_DIRECTORY = '.webnovel-trash'
const ITEMS_DIRECTORY = 'items'
const ID_PATTERN = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f-]{36}$/i

function isWithin(parent: string, child: string): boolean {
  const path = relative(resolve(parent), resolve(child))
  return path !== '' && !path.startsWith('..') && !isAbsolute(path)
}

function itemDirectory(workspaceRoot: string, id: string): string {
  if (!ID_PATTERN.test(id)) throw new Error('无效的回收站项目编号')
  const root = resolve(workspaceRoot, TRASH_DIRECTORY, ITEMS_DIRECTORY)
  const item = resolve(root, id)
  if (!isWithin(root, item)) throw new Error('回收站路径越界')
  return item
}

async function readManifest(directory: string): Promise<TrashedProject | undefined> {
  try {
    const value = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as TrashedProject
    return value?.id && value?.original_root && value?.title ? value : undefined
  } catch { return undefined }
}

export async function listTrashedProjects(workspaceRoot: string): Promise<TrashedProject[]> {
  const root = resolve(workspaceRoot, TRASH_DIRECTORY, ITEMS_DIRECTORY)
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  const items: TrashedProject[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const manifest = await readManifest(join(root, entry.name))
    if (manifest && existsSync(join(root, entry.name, 'project'))) items.push(manifest)
  }
  return items.sort((left, right) => right.trashed_at.localeCompare(left.trashed_at))
}

export async function trashProject(workspaceRoot: string, projectRoot: string, activeProjectRoot: string): Promise<TrashedProject> {
  const workspace = resolve(workspaceRoot)
  const project = resolve(projectRoot)
  if (project === resolve(activeProjectRoot)) throw new Error('当前正在运行的小说不能删除，请先进入另一部小说')
  if (!isWithin(workspace, project) || project.includes(`${TRASH_DIRECTORY}`)) throw new Error('只能删除当前工作区内的小说')
  const projectInfo = await lstat(project).catch(() => undefined)
  if (!projectInfo?.isDirectory() || projectInfo.isSymbolicLink()) throw new Error('小说目录不存在或不是普通目录')

  let state: Record<string, any>
  try { state = JSON.parse(await readFile(join(project, '.webnovel', 'state.json'), 'utf8')) as Record<string, any> } catch { throw new Error('目标目录不是有效的小说项目') }
  const now = new Date()
  const id = `${now.toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`
  const item = itemDirectory(workspace, id)
  const storedProject = join(item, 'project')
  const manifest: TrashedProject = {
    id,
    title: String(state.project_info?.title || state.title || basename(project)),
    original_root: project,
    trashed_at: now.toISOString(),
    current_chapter: Number(state.progress?.current_chapter || 0),
    total_words: Number(state.progress?.total_words || 0),
  }
  await mkdir(item, { recursive: true })
  try {
    await rename(project, storedProject)
    await writeFile(join(item, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  } catch (error) {
    if (existsSync(storedProject) && !existsSync(project)) await rename(storedProject, project).catch(() => undefined)
    await rm(item, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
  return manifest
}

export async function restoreTrashedProject(workspaceRoot: string, id: string): Promise<TrashedProject & { restored_root: string }> {
  const workspace = resolve(workspaceRoot)
  const item = itemDirectory(workspace, id)
  const manifest = await readManifest(item)
  if (!manifest) throw new Error('回收站项目不存在或记录已损坏')
  const target = resolve(manifest.original_root)
  if (!isWithin(workspace, target)) throw new Error('原始小说路径已超出当前工作区')
  if (existsSync(target)) throw new Error('原始位置已存在同名目录，请先移走或重命名该目录')
  const storedProject = join(item, 'project')
  if (!existsSync(storedProject)) throw new Error('回收站中的小说备份不存在')
  await mkdir(dirname(target), { recursive: true })
  await rename(storedProject, target)
  await rm(item, { recursive: true, force: true })
  return { ...manifest, restored_root: target }
}

export async function purgeTrashedProject(workspaceRoot: string, id: string, confirmation: string): Promise<TrashedProject> {
  const item = itemDirectory(resolve(workspaceRoot), id)
  const manifest = await readManifest(item)
  if (!manifest) throw new Error('回收站项目不存在或记录已损坏')
  if (confirmation !== manifest.title) throw new Error('请输入完整小说名称以确认永久删除')
  await rm(item, { recursive: true, force: false })
  return manifest
}
