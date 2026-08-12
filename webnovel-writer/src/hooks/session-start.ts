import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'

const truthy = (value: string | undefined): boolean => ['1', 'true', 'yes', 'on'].includes((value || '').trim().toLowerCase())
if (!truthy(process.env.WEBNOVEL_DISABLE_SESSION_STATUS_HOOK)) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || resolve(dirname(process.argv[1] || ''), '..', '..')
  const workspace = process.env.CLAUDE_PROJECT_DIR || process.cwd()
  const result = spawnSync(process.execPath, [join(pluginRoot, 'dist', 'cli.cjs'), '--project-root', workspace, 'project-status', '--format', 'summary'], { encoding: 'utf8', timeout: 4000, windowsHide: true })
  const output = String(result.stdout || result.stderr || '').split(/\r?\n/).filter(Boolean).slice(0, 8).join('\n').slice(0, 1000)
  if (output) process.stdout.write(`${output}\n`)
}
