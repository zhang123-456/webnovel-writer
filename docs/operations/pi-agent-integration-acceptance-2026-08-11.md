# Pi Agent 会话层接入验收报告

> 日期：2026-08-11  
> 对应方案：`docs/architecture/pi-agent-writer-integration-plan-2026-08-11.md`

## 实施结果

已在现有 Fastify TypeScript 运行时内直接接入 `@earendil-works/pi-coding-agent 0.84.0`，生产运行时不启动 Pi Web 或 Next.js 服务。

已完成：

- Pi SDK 真实会话创建与进程重启后恢复。
- SQLite 会话索引、待确认操作和审计记录。
- 创建、查询、删除、发送、纠偏、follow-up、中止和上下文压缩 API。
- 稳定的 Writer SSE 事件协议和最近事件缓冲。
- Writer 页面中的 Pi Agent 标签、会话列表、模型、thinking level、消息、运行事件和人工确认界面。
- 固定书项目 cwd，拒绝浏览器提供任意 cwd。
- 只注册九个 `story_*` 领域工具，排除 Bash、Read、Edit、Write、Grep、Find 和 Ls。
- 草稿 revision 锁、审查哈希绑定、blocking issue 阻断。
- 大纲写入、项目备份和章节提交的人工确认。
- TypeScript Chapter Commit、审查、事件、摘要、记忆、state 和可用 SQLite 索引投影。
- 重复确认拒绝、过期确认拒绝、CSRF 保护和操作审计。
- 单命令统一启动和六项健康检查。

## 自动化验收

```text
npm run typecheck  通过
npm test           通过（7 项，后续最终回归以最新输出为准）
npm run build      通过
npm audit          0 vulnerabilities
```

真实 SDK 无费用冒烟测试：

- Pi SDK 成功读取 1157 个模型定义。
- 使用本机已配置模型创建真实持久会话成功。
- 实际 active tools 数量为 9，全部是 `story_*`。
- 真实会话关闭并重建服务后，可以按原 session id 恢复。
- 冒烟测试没有发送 Prompt，因此没有产生模型调用费用。

发布产物启动验收：

```json
{
  "dashboard": "up",
  "writer_api": "up",
  "agent_sessions": "up",
  "agent_events": "up",
  "sse": "up",
  "file_watcher": "up"
}
```

Writer 页面 HTTP 状态为 200，Agent 模型 API 可从发布构建访问。

## 安全验收

- 无 CSRF 的 Agent 写请求返回 403。
- 创建会话时传入 cwd 会因严格请求结构返回 400。
- 工具策略测试确认原始 `bash` 无法加入安全工具集。
- 真实 Pi 会话的 active tools 不包含任何原始主机工具。
- 未审查或审查后发生变化的草稿不能定稿。
- 有 blocking issue、未履约节点或待消歧项的提交会被拒绝。
- 同一 approval 第二次执行返回 409。
- API Key 不由 Agent API 返回到前端。

## 尚未完成的最终验收

以下两项不能通过无费用自动化测试给出虚假的“已完成”结论：

1. “工具调用成功率达到 99%”需要针对实际配置模型运行一批会产生模型费用的在线评测。
2. 当前环境的浏览器插件没有可用浏览器实例，因此未完成截图级视觉验收；前端 TypeScript、生产构建及 HTTP 页面冒烟已经通过。

因此暂时保留 `webnovel-writer/pi-web-main` 作为参考基线，但它没有进入 workspace、构建、启动或生产运行时。完成在线模型评测和视觉验收后，可以按方案删除该目录。

## 删除 `pi-web-main` 前的最后动作

1. 用目标生产模型执行只读、草稿、审查、确认申请、拒绝越权等在线评测，并达到约定成功率。
2. 在可用浏览器环境检查桌面和窄屏 Writer/Pi Agent 页面。
3. 确认没有代码或构建脚本引用 `pi-web-main`。
4. 删除目录后重新执行 clean install、typecheck、test、build 和启动冒烟。
