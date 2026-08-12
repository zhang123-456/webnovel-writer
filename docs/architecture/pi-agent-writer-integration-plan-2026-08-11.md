# Pi Agent 会话层接入 Writer 页面方案

> 日期：2026-08-11  
> 状态：核心功能已实施，参考仓库待最终移除验收  
> 适用范围：`webnovel-writer` TypeScript 运行时、Writer 页面及本地 `webnovel-writer/pi-web-main` 参考仓库

## 1. 决策摘要

本方案采用“复用 Pi Agent 会话层，接入现有 Writer 页面”的路线。

核心决策如下：

1. 当前 Writer 页面继续作为作者的主要创作界面。
2. 在现有 Fastify TypeScript 运行时内直接集成 Pi Agent SDK。
3. 不把 Pi Web 的 Next.js 页面作为正式产品界面，也不长期运行第二套 Web 服务。
4. 不将 `pi-web-main` 作为生产运行时依赖；它在迁移期作为参考实现和回归基准保留。
5. Pi Agent 只能调用受控的网文领域工具，不能直接写入 Story System 保护数据。
6. Story Runtime、提交链和投影机制继续作为业务数据的唯一权威写入入口。
7. 待精简会话层通过完整验收后，删除本地 `webnovel-writer/pi-web-main` 仓库。

最终依赖关系应为：

```text
webnovel-writer
  ├── Fastify TypeScript Runtime
  ├── Writer React 页面
  ├── PiSessionService
  ├── WebnovelDomainTools
  └── Pi SDK npm dependencies
```

而不是：

```text
webnovel-writer
  └── pi-web-main
      ├── Next.js Web 服务
      └── Pi SDK
```

## 2. 调研结论

本地 `pi-web-main` 是 `@agegr/pi-web 0.8.8-beta.1`，其主要技术特征为：

- Next.js 16、React 19、TypeScript。
- Node.js 最低版本为 22.19.0。
- Next.js 服务进程内直接创建 Pi `AgentSession`，没有额外会话守护进程。
- 支持持久会话、SSE 流式事件、会话恢复、消息排队、中断、上下文压缩、会话分支和 Fork。
- 支持模型、thinking level、认证、Skills、Plugins、文件浏览和 Git Worktree。
- 使用 MIT 许可证，可以在保留版权声明的前提下将必要实现迁入 GPL-3.0 项目。
- 当前依赖 `@earendil-works/pi-* 0.84.0`，Pi Web 本身仍是 beta 版本，需要锁定依赖并建立升级回归测试。

Pi Web 的主要复用价值是会话生命周期、事件状态机和兼容性处理，而不是 Next.js 页面本身。

## 3. 为什么选择该方案

### 3.1 相比纯对话的优势

纯对话适合灵感讨论、问答、局部润色和低风险交互；Pi Agent 更适合执行有状态、长流程、可调用工具的任务，例如：

- 自动收集章节上下文。
- 查询人物、设定、伏笔和时间线。
- 批量生成卷纲与章纲。
- 起草、审查、修改和复审。
- 后台执行长任务并持续输出状态。
- 中途纠偏、中断、恢复和继续执行。
- 将复杂流程拆成受控的领域工具调用。

产品层面保留两种模式：

- 普通对话模式：轻量、快速、默认低权限。
- Agent 模式：面向规划、写作、审查和数据提交等复杂任务。

### 3.2 相比完整接入 Pi Web 的优势

- 只保留一套作者界面，避免 Writer 页面与 Pi Web 页面重复。
- 只保留一个 Fastify Web 服务，符合统一启动目标。
- 避免 Vite 与 Next.js 的构建、路由和依赖冲突。
- 不引入 Pi Web 的独立端口、PWA、Service Worker 和第二套 API。
- 可以严格限制 cwd、模型、工具和写入权限。
- Writer 页面可按网文工作流设计，而不是暴露面向程序开发的文件与终端界面。

### 3.3 相比自行从零实现的优势

可以参考 Pi Web 已经处理过的复杂行为：

- 并发创建会话时的启动锁。
- Prompt 接纳、排队和错误事件时序。
- SSE 断线重连和运行状态校准。
- Agent 空闲回收和进程关闭清理。
- 会话恢复、分支、Fork 和压缩。
- Pi SDK 工具字段和会话文件格式兼容。
- 项目扩展信任和文件路径边界。

## 4. 目标架构

```text
                                ┌──────────────────┐
                                │   普通对话模式   │
                                └────────┬─────────┘
                                         │
作者 ──> Writer React 页面 ──> Fastify Writer API/SSE
                                         │
                                ┌────────▼─────────┐
                                │ PiSessionService │
                                └────────┬─────────┘
                                         │
                                ┌────────▼─────────┐
                                │ PiEventAdapter   │
                                └────────┬─────────┘
                                         │
                                ┌────────▼─────────┐
                                │ 网文领域工具层   │
                                └────────┬─────────┘
                                         │
                                ┌────────▼─────────┐
                                │ Story Runtime    │
                                │ Commit/Projection│
                                └────────┬─────────┘
                                         │
                                .story-system / 正文
```

### 4.1 数据权威边界

- Pi `.jsonl` 只保存会话、消息、工具调用和上下文压缩结果。
- Writer 草稿仍由 Writer Store 管理。
- 正文、设定、索引、提交记录和投影仍由 Story Runtime 管理。
- Agent 不得把会话内容当成已经提交的故事事实。
- 任何定稿、设定修改和提交操作必须通过领域工具进入 TypeScript Runtime。

### 4.2 进程模型

完成迁移后只需一个启动命令：

```bash
npm start -- --project-root "<书项目根目录>"
```

同一 Fastify 进程负责：

- Dashboard 静态页面。
- Writer API。
- Pi Agent 会话 API。
- Writer/Agent SSE。
- Story Runtime。
- 文件监听。
- 健康检查和优雅关闭。

`/api/health` 应增加：

```json
{
  "services": {
    "dashboard": "up",
    "writer_api": "up",
    "agent_sessions": "up",
    "agent_events": "up",
    "sse": "up",
    "file_watcher": "up"
  }
}
```

## 5. 代码组织建议

建议新增：

```text
webnovel-writer/src/agent/
  pi-session-service.ts       # 会话创建、恢复、发送、中止和销毁
  pi-event-adapter.ts         # Pi 事件转换为稳定的 Writer SSE 协议
  pi-session-store.ts         # 会话索引、项目映射和恢复信息
  pi-model-service.ts         # 可用模型与 thinking level
  pi-types.ts                 # 本系统使用的最小稳定类型
  project-session-lock.ts     # 每个书项目的并发写任务锁
  tool-policy.ts              # 工具白名单和权限策略
  agent-errors.ts             # 稳定错误码
  domain-tools/
    story-status.ts
    story-context.ts
    story-search.ts
    story-plan.ts
    story-draft.ts
    story-review.ts
    story-propose-commit.ts
    story-commit.ts
    story-backup.ts
```

不要整份复制 Pi Web 的 `rpc-manager.ts`。应根据 Writer 需要实现小型适配层，并为每一种保留行为补充测试。

## 6. API 设计

建议在现有 Fastify 中增加：

```text
POST   /api/agent/sessions
GET    /api/agent/sessions
GET    /api/agent/sessions/:id
DELETE /api/agent/sessions/:id
POST   /api/agent/sessions/:id/messages
POST   /api/agent/sessions/:id/steer
POST   /api/agent/sessions/:id/follow-up
POST   /api/agent/sessions/:id/abort
POST   /api/agent/sessions/:id/compact
GET    /api/agent/sessions/:id/events
GET    /api/agent/models
GET    /api/agent/capabilities
```

### 6.1 创建会话

浏览器不能传入任意 cwd。服务端根据已绑定的 `project-root` 创建会话：

```json
{
  "mode": "agent",
  "model": {
    "provider": "deepseek",
    "modelId": "deepseek-chat"
  },
  "thinkingLevel": "medium",
  "toolProfile": "webnovel-safe"
}
```

### 6.2 SSE 稳定事件协议

Writer 页面不直接依赖 Pi SDK 原始事件名。`PiEventAdapter` 将其转换为内部协议：

```text
session.ready
run.started
message.delta
thinking.delta
tool.started
tool.completed
approval.required
usage.updated
context.compaction_started
context.compaction_completed
run.completed
run.failed
run.aborted
session.closed
```

这样可以在未来升级或替换 Pi SDK 时保持 Writer 前端稳定。

## 7. 工具与权限设计

### 7.1 允许的领域工具

```text
story_status
story_context
story_search
story_plan
story_draft
story_review
story_propose_commit
story_commit_with_approval
story_backup
```

所有参数必须经过 Zod 校验，所有文件路径必须由服务端根据项目根目录解析。

### 7.2 默认禁止的原始能力

```text
bash
write
edit
任意 shell 命令
任意 cwd 选择
任意文件上传
Git worktree 修改
插件安装或更新
Skill 安装或更新
直接修改 .story-system
直接修改 Runtime 投影文件
```

### 7.3 人工确认边界

以下操作必须进入 `approval.required` 状态：

- 定稿正文。
- 写入或覆盖卷纲、章纲。
- 新增、修改或删除故事事实。
- 提交章节 commit。
- 重建投影或索引。
- 回滚提交。
- 批量修改多个章节。

确认令牌应绑定会话、任务、预期版本和操作摘要，并设置短期有效时间，避免重复或过期确认。

## 8. Writer 页面改造

### 8.1 保留现有工作台

继续保留：

- 章节编辑器。
- 草稿保存和修订号。
- 规划、写作、审查和新书初始化入口。
- 人工确认和定稿按钮。
- 使用量与工作流状态。

### 8.2 增加 Agent 模式

Writer 页面新增：

- 普通对话/Agent 模式切换。
- 会话列表与恢复入口。
- 模型和 thinking level 选择。
- 当前上下文用量。
- 工具调用卡片。
- 待确认操作卡片。
- 中止、继续和纠偏操作。
- SSE 断线重连状态。
- Agent 执行日志和错误恢复提示。

### 8.3 不迁入的 Pi Web UI

- 完整文件浏览器。
- Git Worktree 页面。
- 插件和 Skill 市场管理。
- 通用终端和 Bash UI。
- 任意项目目录选择器。
- Pi Web PWA 与 Service Worker。
- Next.js 页面和 API Route。

## 9. 会话生命周期

### 9.1 创建

1. Writer 页面请求创建会话。
2. 服务端固定会话 cwd 为当前书项目。
3. 服务端应用 `webnovel-safe` 工具策略。
4. 创建 Pi `AgentSession`。
5. 保存书项目、用户模式和 Pi session id 映射。
6. 返回会话状态并建立 SSE。

### 9.2 运行

1. Prompt 经过长度、图片、权限和并发预检。
2. 同一会话的 Prompt 接纳过程串行化。
3. 同一书项目的写任务由项目锁串行化。
4. 只读查询允许按配置并行。
5. Pi 原始事件经过适配器后发送给 Writer 页面。

### 9.3 恢复

1. 页面刷新后读取会话状态。
2. 如果会话仍在运行，重新连接 SSE。
3. 如果进程已经重启，从 Pi 会话文件恢复会话。
4. 从 Writer Store 恢复未完成工作流及待确认操作。
5. 不根据浏览器本地状态推断提交成功。

### 9.4 销毁

- 空闲会话可以在超时后释放内存，但保留持久会话文件。
- 服务关闭时中止或等待活动任务，并关闭所有订阅。
- 未完成的写操作必须保持可判定状态，不能处于未知的半提交状态。

## 10. 安全要求

1. 服务默认只监听 `127.0.0.1`。
2. 不对互联网暴露无 TLS 的 Agent API。
3. 远程使用必须通过可信 VPN 或 HTTPS 反向代理。
4. cwd 只能由服务端从 `project-root` 解析。
5. 所有路径必须进行真实路径解析、大小写规范化和根目录包含检查。
6. 所有写操作必须使用 Story Runtime，而不是 Pi 原始文件工具。
7. 项目扩展、Skills 和 Plugins 默认不自动执行。
8. API Key 不得返回到浏览器，也不得写入会话日志。
9. SSE 和写 API 应沿用 CSRF/认证保护。
10. 工具调用、人工确认、提交和回滚必须记录审计日志。
11. 对 Prompt Injection 进行测试，确保模型不能自行扩大工具权限。
12. 错误响应不能泄露主机绝对路径、密钥或完整系统提示词。

## 11. 并发与一致性

- 每个 Pi session 同一时间只允许一个 Prompt 进入接纳阶段。
- 同一书项目只允许一个会改变故事事实或提交链的任务运行。
- 草稿保存继续使用 revision 乐观锁。
- 提交请求必须包含 expected revision/commit id。
- 所有改变状态的 Agent 请求必须支持幂等键。
- Agent 超时或断线后，服务端必须能够判断操作是否实际执行。
- SSE 只用于通知，最终状态必须可通过 GET API 重新读取。

## 12. 实施阶段

### 阶段 0：建立基线

- 锁定 `pi-web-main` 当前 commit、版本和 package lock。
- 安装依赖并执行 typecheck、lint 和 test。
- 记录 Pi SDK 的会话文件格式和事件样本。
- 为创建、排队、中止、压缩、恢复和 Fork 建立行为清单。
- 明确继续使用 `@earendil-works/pi-*`，或迁移到其他上游 SDK 的决策。

交付物：可重复的 Pi Web 行为基线和依赖风险清单。

### 阶段 1：精简只读会话层

- 在 `src/agent` 中创建 Pi SDK 适配层。
- 增加 Fastify Agent API 和 SSE。
- 接入会话创建、消息发送、中止、状态查询和恢复。
- 只启用 `story_status`、`story_context` 和 `story_search`。
- Writer 页面增加最小 Agent 对话面板。

交付物：Agent 可以安全查询书项目，但不能写入任何业务数据。

### 阶段 2：受控写作工作流

- 增加规划、起草和审查工具。
- 接入 Writer 草稿和 revision 控制。
- 增加工具调用卡片、执行进度和错误恢复。
- 增加每项目任务锁和请求幂等。

交付物：Agent 可以生成和修改草稿，但不能直接定稿或提交。

### 阶段 3：人工确认与提交

- 增加 `story_propose_commit`。
- 增加待确认操作模型和确认令牌。
- 接入 `story_commit_with_approval`。
- 增加备份、失败回滚和审计日志。

交付物：Agent 能完成完整写作流程，但所有权威写入均经过人工确认和 Story Runtime。

### 阶段 4：替代 Pi Web 并删除参考仓库

- 验证 Writer 页面覆盖需要的会话功能。
- 对照 Pi Web 基线执行回归测试。
- 清理 Next.js、React 及 Pi Web 独立服务方案。
- 保留迁入源码所需的 MIT 版权声明。
- 删除 `webnovel-writer/pi-web-main`。
- 更新根 README、架构文档和发布说明。

交付物：生产系统不再依赖本地 Pi Web 仓库。

## 13. 测试计划

### 13.1 单元测试

- Pi 原始事件到内部事件的转换。
- 工具策略和权限拒绝。
- cwd 与路径越界检查。
- 项目锁和 Prompt 接纳锁。
- 人工确认令牌。
- 幂等请求和重复提交。
- 会话映射与恢复。

### 13.2 集成测试

- 创建会话并收到流式文本。
- 发送中断、纠偏和 follow-up。
- SSE 断开后重新连接。
- 进程重启后恢复会话。
- 长上下文自动压缩。
- 模型不可用时返回稳定错误。
- Agent 尝试调用禁用工具时被拒绝。
- 同一项目并发写任务被串行化。
- 人工确认后成功提交。
- 重复确认不会产生第二次提交。

### 13.3 安全测试

- Prompt Injection 尝试启用 Bash/Write。
- 任意 cwd 和绝对路径请求。
- 符号链接越界。
- 直接修改 `.story-system`。
- CSRF、未授权访问和 SSE 越权订阅。
- 错误和日志中的 API Key 泄露。
- 未信任项目扩展自动执行。

### 13.4 回归测试

- TypeScript typecheck、单元测试和构建全部通过。
- Dashboard 和 Writer 现有功能不退化。
- Python 遗留回归测试在迁移完成前继续通过。
- `/api/health` 所有启用服务均为 `up`。

## 14. 验收标准

满足以下条件后，才能删除 `pi-web-main`：

1. 一个命令启动 Dashboard、Writer、Agent、SSE 和文件监听。
2. Writer 页面可以创建、恢复、中止和继续 Agent 会话。
3. 页面刷新和服务重启后，会话可恢复且状态一致。
4. 工具调用成功率达到 99% 以上，失败有稳定错误码和可恢复路径。
5. Agent 无法使用 Bash、Edit、Write 绕过 Story Runtime。
6. Agent 无法访问当前书项目之外的路径。
7. 定稿、事实写入和 commit 必须人工确认。
8. 重复请求和重复确认不会产生重复提交。
9. Pi 会话数据不被当作故事事实来源。
10. 所有写入均可审计、备份和回滚。
11. Pi Web 基线中的必要会话行为均已覆盖。
12. 完整 typecheck、test、build 和回归测试通过。
13. 已保留所有迁入 MIT 源码要求的版权和许可证信息。

## 15. `pi-web-main` 的处置策略

### 迁移期间

保留仓库，但不纳入生产启动流程。用途仅限于：

- 阅读和比对会话实现。
- 生成事件与会话行为样本。
- 验证 Pi SDK 版本兼容性。
- 作为回归测试的行为参照。

避免直接在其中继续开发正式 Writer 功能，否则会形成两套产品实现。

### 迁移完成后

在满足验收标准后：

1. 确认没有代码、脚本、workspace 或构建流程引用 `pi-web-main`。
2. 确认必要实现和测试已经迁入 `src/agent`。
3. 保存依赖版本、许可证声明和架构决策记录。
4. 删除 `webnovel-writer/pi-web-main`。
5. 重新执行 clean install、typecheck、test、build 和启动冒烟测试。

## 16. 风险与控制措施

| 风险 | 影响 | 控制措施 |
|---|---|---|
| Pi SDK 或 fork 快速变更 | 会话适配失效 | 固定精确版本，升级前跑兼容测试 |
| 复制完整 Pi Web 会话管理器 | 维护成本过高 | 实现 Writer 所需的最小适配层 |
| Agent 获得 Bash/Write 权限 | 绕过数据一致性边界 | 只注册领域工具，服务端固定工具策略 |
| Pi 会话与故事事实混淆 | 生成错误上下文 | Story Runtime 保持唯一权威数据源 |
| SSE 丢事件 | 页面状态不一致 | GET 状态校准，SSE 只做增量通知 |
| 多 Agent 并发写入 | 提交链冲突 | 项目锁、revision、幂等键和人工确认 |
| 直接暴露远程服务 | 主机与项目数据泄露 | loopback 默认、HTTPS/VPN、认证和审计 |
| 过早删除参考仓库 | 丢失复杂兼容逻辑 | 完成行为基线和验收后再删除 |

## 17. 推荐结论

继续接入 Pi Agent 是有价值的，但应复用其会话能力而不是长期保留整套 Pi Web。

推荐路线是：

```text
保留 pi-web-main 作为迁移参考
        ↓
在 Fastify 中建立精简 PiSessionService
        ↓
先接入只读领域工具
        ↓
接入草稿、审查和受控写作
        ↓
接入人工确认与 Story Runtime 提交
        ↓
通过完整回归与安全验收
        ↓
删除 pi-web-main
```

该路线能够获得 Pi Agent 的持久会话、工具调用和长任务能力，同时保持现有 Writer 体验、统一启动方式和 Story System 数据一致性。
