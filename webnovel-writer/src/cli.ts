import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Command } from 'commander'
import { readJson } from './core/json.js'
import { resolveProjectRoot, useProject } from './core/project-root.js'
import { configureAutomaticProxy } from './core/proxy.js'
import { createApp } from './server/app.js'

const program = new Command()
  .name('webnovel')
  .description('Webnovel Writer TypeScript CLI')
  .version('6.2.1')
  .option('--project-root <path>', '书项目根目录')

const rootOption = async (): Promise<string> => resolveProjectRoot(program.opts<{projectRoot?: string}>().projectRoot)

function openBrowser(url: string): void {
  const [command, args] = process.platform === 'win32'
    ? ['cmd.exe', ['/d', '/s', '/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref()
}

program.command('where').description('打印解析出的 project_root').action(async () => console.log(await rootOption()))

program.command('project-status').description('输出项目短状态').option('--format <format>', 'summary or json', 'summary').action(async command => {
  const projectRoot = await rootOption()
  const payload = await readJson<Record<string, any>>(join(projectRoot, '.webnovel', 'state.json'), {})
  const project = payload.project_info || payload.project || {}
  const progress = payload.progress || {}
  const report = {
    project_root: projectRoot,
    title: project.title || payload.title || '',
    genre: project.genre || '',
    current_chapter: Number(progress.current_chapter || progress.chapter || 0),
    current_volume: Number(progress.current_volume || 0),
    status: progress.status || 'ready',
  }
  if (command.format === 'json') console.log(JSON.stringify(report, null, 2))
  else console.log(`${report.title || '未命名项目'} · 第 ${report.current_chapter} 章 · ${report.status}`)
})

program.command('preflight').description('检查 TypeScript 运行时和项目').option('--format <format>', 'text or json', 'text').action(async command => {
  let projectRoot = '', error = ''
  try { projectRoot = await rootOption() } catch (caught) { error = caught instanceof Error ? caught.message : String(caught) }
  const report = {
    ok: !error && Number(process.versions.node.split('.')[0]) >= 22,
    runtime: { name: 'node', version: process.versions.node, typescript: true },
    project_root: projectRoot,
    error,
  }
  if (command.format === 'json') console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`TypeScript runtime: Node ${report.runtime.version}`)
    console.log(projectRoot ? `Project: ${projectRoot}` : `Project: ERROR - ${error}`)
    console.log(report.ok ? 'Preflight: OK' : 'Preflight: FAILED')
  }
  if (!report.ok) process.exitCode = 1
})

program.command('use').argument('<project-root>').description('绑定当前工作区使用的书项目').option('--workspace <path>').action(async (projectRoot, command) => {
  await useProject(projectRoot, command.workspace ? resolve(command.workspace) : process.cwd())
  console.log(await resolveProjectRoot(projectRoot))
})

async function serve(command: { host: string; port: string; browser: boolean }, writer: boolean): Promise<void> {
  if (!['127.0.0.1', 'localhost'].includes(command.host)) throw new Error('本地服务只允许监听回环地址')
  const projectRoot = await rootOption()
  const proxy = configureAutomaticProxy()
  const compiledDir = dirname(resolve(process.argv[1] || 'dist/cli.cjs'))
  const pluginRoot = resolve(compiledDir, '..')
  const staticDir = join(pluginRoot, 'dashboard', 'frontend', 'dist')
  const staticIndex = join(staticDir, 'index.html')
  if (!existsSync(staticIndex)) {
    throw new Error(`前端静态产物缺失：${staticIndex}\n请先运行 npm run build`)
  }
  const port = Number(command.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`无效端口：${command.port}`)
  let app: Awaited<ReturnType<typeof createApp>>
  const switchProject = async (nextProjectRoot: string): Promise<void> => {
    const args = process.argv.slice(1)
    const optionIndex = args.findIndex(argument => argument === '--project-root')
    if (optionIndex >= 0) args[optionIndex + 1] = nextProjectRoot
    else args.splice(1, 0, '--project-root', nextProjectRoot)

    // A Fastify close can wait indefinitely while the Agent SSE stream is open.
    // Start a detached supervisor first; it waits for this process to disappear,
    // then starts the same command with the newly selected project root.
    const supervisor = [
      "const { spawn } = require('node:child_process')",
      'const parentPid = Number(process.argv[1])',
      'const executable = process.argv[2]',
      'const childArgs = JSON.parse(process.argv[3])',
      'const cwd = process.argv[4]',
      'const start = () => {',
      '  try { process.kill(parentPid, 0); setTimeout(start, 100) }',
      "  catch { spawn(executable, childArgs, { cwd, detached: true, stdio: 'ignore', windowsHide: true }).unref() }",
      '}',
      'start()',
    ].join('\n')
    spawn(
      process.execPath,
      ['-e', supervisor, String(process.pid), process.execPath, JSON.stringify(args), process.cwd()],
      { detached: true, stdio: 'ignore', windowsHide: true },
    ).unref()
    setTimeout(() => {
      void app.close().catch(() => undefined)
      // Give normal requests a moment to finish, then also release long-lived SSE connections.
      setTimeout(() => process.exit(0), 1_000).unref()
    }, 300)
  }
  app = await createApp({ projectRoot, workspaceRoot: dirname(projectRoot), staticDir, writer, ...(writer ? { switchProject } : {}) })
  try {
    await app.listen({ host: command.host, port })
  } catch (error) {
    await app.close()
    throw error
  }
  const url = `http://${command.host}:${port}${writer ? '/writer' : '/'}`
  console.log('\nWebnovel unified runtime started')
  console.log(`Project:      ${projectRoot}`)
  console.log(`Dashboard UI: http://${command.host}:${port}/`)
  console.log(`Dashboard API:http://${command.host}:${port}/api/project/info`)
  if (writer) console.log(`Writer:       ${url}`)
  console.log(`Health:       http://${command.host}:${port}/api/health`)
  console.log(`Proxy:        ${proxy.enabled ? `${proxy.source} · ${proxy.proxy}` : 'direct (not detected)'}`)
  console.log(`Services:     dashboard, writer-api${writer ? ', pi-agent, agent-sse' : ''}, sse, file-watcher`)
  console.log('Press Ctrl+C to stop all services together.\n')

  let closing = false
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return
    closing = true
    console.log(`Stopping all services (${signal})...`)
    await app.close()
    console.log('All services stopped.')
  }
  process.once('SIGINT', () => { void shutdown('SIGINT') })
  process.once('SIGTERM', () => { void shutdown('SIGTERM') })
  if (command.browser) openBrowser(url)
}

const serverOptions = (command: Command): Command => command
  .option('--host <host>', '监听地址', '127.0.0.1')
  .option('--port <port>', '监听端口', '8765')
  .option('--no-browser', '不自动打开浏览器')

serverOptions(program.command('dashboard').description('启动只读 Dashboard')).action(command => serve(command, false))
serverOptions(program.command('client').description('启动写作客户端')).action(command => serve(command, true))
serverOptions(program.command('start').description('统一启动 Dashboard、Writer API、Pi Agent、SSE 与文件监听')).action(command => serve(command, true))

program.showHelpAfterError()
program.parseAsync().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
