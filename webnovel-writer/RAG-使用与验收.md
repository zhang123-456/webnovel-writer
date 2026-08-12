# RAG 使用与验收

## 当前处理机制

1. **环境诊断**：检查 Embedding/Rerank 凭据、标准向量库 `.webnovel/vectors.db`、SQLite 完整性、表结构和向量数量。
2. **Vector DB 修复**：兼容旧名 `.webnovel/vector.db`。修复前先复制到 `.webnovel/backups/`，然后补齐 `vectors`、`bm25_index`、`doc_stats`、`rag_schema_meta` 及索引。
3. **重建向量索引**：递归读取当前小说项目中的 `.md` 文件，排除 `.webnovel`、`.story-system`、`.git` 和 `node_modules`；按段落切成约 1200 字的块，每批最多 16 块调用 Embedding，成功后事务写入 `vectors.db`。
4. **自动模型切换**：Embedding 和 Rerank 各有独立优先级队列。首选模型失败后按顺序尝试下一模型；关闭“自动按优先级故障切换”后只调用当前模型。
5. **检索**：问题先进行 Embedding，再对已存向量计算余弦相似度形成候选集，最后调用 Rerank 精排并返回结果。
6. **安全降级**：向量库不存在、为空、Embedding 全部失败时，自动退回 `index.db` 的章节摘要/实体关键词检索。Rerank 失败时保留向量排序，不丢弃候选结果。
7. **Agent 接入**：Pi Agent 的 `story_search` 已使用同一 RAG 运行时。普通闲聊不会强制检索；需要跨章节、人物或设定查找时，Agent 调用该工具并产生相同日志。

## 首次使用步骤

1. 打开 `http://127.0.0.1:8765`，进入“系统状态”。
2. 在“模型与 RAG 配置”中配置 Embedding 和 Rerank 的平台、Base URL、API Key 与模型。
3. 开启“自动按优先级故障切换”，使用上移/下移调整消耗顺序并保存。
4. 回到“RAG 环境”，点击“运行诊断”。
5. 若 Vector DB 异常或不存在，点击“初始化 Vector DB”或“修复 Vector DB”。
6. 点击“重建向量索引”，等待页面显示文件数和向量块数。
7. 在“RAG 处理日志”上方输入问题，点击“执行一次 RAG 检索”。
8. 查看返回模式、命中数量、降级原因和下方阶段日志。

## 在 Pi Agent 中触发

在创作会话中明确输入：

> 请先调用 story_search 检索“主角当前目标、未解决冲突和相关伏笔”，引用检索结果后再回答。

如果只是普通聊天或仅调用 `story_context` 读取当前章，RAG 日志不会增加，这是正常行为。

## 日志阶段判读

| 阶段 | 含义 |
|---|---|
| `index_scan` | 已扫描 Markdown 并完成分块 |
| `embedding` | 调用某个 Embedding 模型；包含优先级、耗时、维度和失败原因 |
| `index_batch` | 一批向量已生成 |
| `index_completed` | 全部向量已事务写入 |
| `query_received` | 收到一次检索请求 |
| `vector_recall` | 完成余弦相似度召回 |
| `rerank` | 调用某个 Rerank 模型完成精排 |
| `completed:success` | 混合或向量检索成功 |
| `completed:degraded` | 已安全降级；查看 `reason` 字段 |

## 本次验收结果（2026-08-12）

- TypeScript 类型检查：通过。
- 自动化测试：15/15 通过。
- 前端与运行时生产构建：通过。
- demo Vector DB：有效，12 条向量。
- demo 重建索引：8 个 Markdown 文件、12 个向量块，约 3.1 秒。
- demo 实际检索：`hybrid`，命中 5 条；Embedding 使用 `BAAI/bge-m3`，Rerank 使用 `BAAI/bge-reranker-v2-m3`。
- demo 服务：`http://127.0.0.1:8765`，Dashboard、Writer API、Pi Agent、SSE 和文件监听均为 `up`。

## 需要重新索引的时机

- 导入新小说后。
- 大批量修改正文、大纲、人物档案后。
- 更换 Embedding 模型后（不同模型的向量维度/空间不可混用）。
- Vector DB 修复后显示 0 条记录时。

当前版本采用手动“重建向量索引”，避免每次编辑都调用付费 Embedding。后续如启用自动增量索引，应在文件保存/章节定稿后只更新变化文件，并保留手动全量重建作为兜底。
