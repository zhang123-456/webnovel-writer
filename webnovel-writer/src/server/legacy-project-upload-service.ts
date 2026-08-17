import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { initializeLegacyProject, inspectExistingProject, type ProjectIntegrityReport } from './project-integrity-service.js'
import type { ImportUploadFile } from './novel-import-service.js'

interface UploadedManifest { files?: ImportUploadFile[] }

interface StagedProjectMetadata {
  upload_id: string
  root_name: string
  staged_root: string
  file_count: number
  ignored_file_count: number
  system_markers: string[]
  relative_paths: string[]
  created_at: string
}

export interface StagedProjectDossier {
  metadata: StagedProjectMetadata
  deterministic_report: ProjectIntegrityReport
  excerpts: Array<{ path: string; content: string }>
}

function cleanDirectoryName(value: string): string {
  const cleaned = value.trim().replace(/[\\/:*?"<>|]+/g, '').replace(/^\.+$/, '').slice(0, 120)
  if (!cleaned) throw new Error('无法识别所选项目的目录名称')
  return cleaned
}

function safeSegments(value: string): string[] {
  const segments = value.replaceAll('\\', '/').split('/').filter(Boolean)
  if (segments.length < 2 || segments.some(segment => segment === '.' || segment === '..' || /[\0<>:"|?*]/.test(segment))) {
    throw new Error(`项目文件相对路径不安全：${value}`)
  }
  return segments
}

function uploadDirectory(uploadRoot: string, uploadId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(uploadId)) throw new Error('无效的项目上传会话')
  return join(uploadRoot, uploadId)
}

async function uploadedFiles(uploadRoot: string, uploadId: string): Promise<Array<{ file: ImportUploadFile; segments: string[] }>> {
  const directory = uploadDirectory(uploadRoot, uploadId)
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as UploadedManifest
  const files = [...(manifest.files || [])].sort((left, right) => left.index - right.index)
  if (!files.length || files.length !== files[0]?.total) throw new Error('项目目录文件未上传完整')
  if (files.some((file, index) => file.index !== index || file.total !== files.length)) throw new Error('项目目录文件清单不一致，请重新选择')
  if (files.some(file => !/\.md$/i.test(file.name))) throw new Error('项目目录只接收 Markdown 文件')
  if (files.reduce((total, file) => total + Number(file.size || 0), 0) > 250 * 1024 * 1024) throw new Error('项目目录内容超过 250MB 限制')
  const parsed = files.map(file => ({ file, segments: safeSegments(file.relative_path || file.name) }))
  const rootName = parsed[0]!.segments[0]
  if (parsed.some(item => item.segments[0] !== rootName)) throw new Error('上传文件不属于同一个项目目录')
  return parsed
}

export async function stageUploadedProject(
  uploadRoot: string,
  uploadId: string,
  options: { ignoredFileCount?: number; systemMarkers?: string[] } = {},
): Promise<StagedProjectDossier> {
  const directory = uploadDirectory(uploadRoot, uploadId)
  const parsed = await uploadedFiles(uploadRoot, uploadId)
  const rootName = cleanDirectoryName(parsed[0]!.segments[0]!)
  const stagedRoot = join(directory, 'project')
  if (existsSync(stagedRoot)) throw new Error('该上传会话已经建立临时项目，请重新选择目录')
  await mkdir(stagedRoot, { recursive: false })
  for (const item of parsed) {
    const destination = join(stagedRoot, ...item.segments.slice(1))
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, await readFile(join(directory, `${String(item.file.index).padStart(5, '0')}.bin`)))
  }
  const metadata: StagedProjectMetadata = {
    upload_id: uploadId,
    root_name: rootName,
    staged_root: stagedRoot,
    file_count: parsed.length,
    ignored_file_count: Math.max(0, Number(options.ignoredFileCount || 0)),
    system_markers: Array.isArray(options.systemMarkers) ? options.systemMarkers.map(String).slice(0, 20) : [],
    relative_paths: parsed.map(item => item.segments.slice(1).join('/')),
    created_at: new Date().toISOString(),
  }
  await writeFile(join(directory, 'project-upload.json'), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
  return buildStagedProjectDossier(uploadRoot, uploadId)
}

export async function buildStagedProjectDossier(uploadRoot: string, uploadId: string): Promise<StagedProjectDossier> {
  const directory = uploadDirectory(uploadRoot, uploadId)
  const metadata = JSON.parse(await readFile(join(directory, 'project-upload.json'), 'utf8')) as StagedProjectMetadata
  const report = await inspectExistingProject(metadata.staged_root)
  // Project classification needs structure, not a whole-book reading. At most one
  // outline and one manuscript are sampled, and only their first 800 characters.
  const outline = metadata.relative_paths.find(path => /^大纲\/(?:大纲|总纲)\.md$/i.test(path))
    || metadata.relative_paths.find(path => path.startsWith('大纲/'))
  const manuscript = metadata.relative_paths.find(path => path.startsWith('正文/'))
  const selected = [outline, manuscript].filter((path): path is string => Boolean(path))
  const excerpts: Array<{ path: string; content: string }> = []
  for (const path of selected) {
    const content = await readFile(join(metadata.staged_root, ...path.split('/')), 'utf8')
    excerpts.push({ path, content: content.slice(0, 800) })
  }
  return { metadata, deterministic_report: report, excerpts }
}

export async function promoteStagedProject(
  uploadRoot: string,
  uploadId: string,
  workspaceRoot: string,
  initialize: boolean,
): Promise<ProjectIntegrityReport> {
  const dossier = await buildStagedProjectDossier(uploadRoot, uploadId)
  const workspace = resolve(workspaceRoot)
  const workspaceInfo = await stat(workspace).catch(() => undefined)
  if (!workspaceInfo?.isDirectory()) throw new Error('后端保存位置不存在或不是目录')
  const runtimeRoot = resolve(process.cwd())
  if (workspace === runtimeRoot || workspace.startsWith(`${runtimeRoot}${sep}`)) throw new Error('不能把小说项目保存到应用程序目录内')
  const projectRoot = resolve(workspace, cleanDirectoryName(dossier.metadata.root_name))
  const relativeTarget = relative(workspace, projectRoot)
  if (!relativeTarget || relativeTarget.startsWith('..')) throw new Error('目标项目目录不安全')
  if (existsSync(projectRoot)) {
    const entries = await readdir(projectRoot)
    throw new Error(entries.length ? `后端目标目录已经存在且非空：${projectRoot}` : `后端目标目录已经存在：${projectRoot}`)
  }
  await cp(dossier.metadata.staged_root, projectRoot, { recursive: true, errorOnExist: true, force: false })
  const report = initialize
    ? await initializeLegacyProject(projectRoot, { createBackup: false })
    : await inspectExistingProject(projectRoot)
  if (!report.valid_project) throw new Error('Agent 结论未要求初始化，但上传副本并不是有效项目；请重新检查并选择初始化')
  return report
}
