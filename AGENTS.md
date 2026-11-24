# AGENTS.md

本仓库由多个 AI 编程助手（Claude Code、Codex、Jules）轮流在云端开发。
任何一个 agent 都可能因为额度用完而中途停止，然后换另一个接手。以下规则对所有 agent 都适用。

## 开始任务前

1. 先读 `HANDOFF.md`，了解当前目标、进度和下一步。
2. 如果任务来自 GitHub issue 或 PR，读完整个讨论串，再看最近的提交记录（`git log -n 20`）。
3. 如果 `HANDOFF.md` 和本次任务描述有冲突，以任务描述为准，并在交接记录里写明。

## 工作中

- **小步提交**：每完成一个能独立运行的小改动，就 commit 并 push，不要攒到最后。额度随时可能用完，没推送的改动会全部丢失。
- commit message 写清楚改了什么、为什么改。
- 不要无故重写或回滚其他 agent 写的代码。确实需要改的话，在 `HANDOFF.md` 的「决策记录」里写明理由。
- 需求不明确时，不要自己猜着做大改动。把问题写进 `HANDOFF.md` 的「待确认」，等人来决定。

## 结束前（必须做）

1. 按文件里的模板更新 `HANDOFF.md`。只保留当前有效的信息，过时的内容直接删掉。
2. commit 并 push。
3. 在对应的 PR 或 issue 里留一条简短评论，写明做了什么、还剩什么、建议的下一步。

## 语言

- PR 描述、评论和交接记录用中文。
- 代码注释、文档和 commit message 沿用仓库现有的语言习惯。

## 项目信息

- OmniChat：可自托管的多模型 AI 聊天网页应用，对话和设置保存在自己的服务器上，多设备同步。
- 前端 Vite + React（`src/`），后端 Node（`server/`），共用代码在 `shared/`，Node 22：
  - 安装依赖：`npm ci`
  - 开发：`npm run dev`（前端 5173 端口，自动代理到 8787 端口的后端）
  - 类型检查：`npm run typecheck`
  - 构建：`npm run build`
  - 端到端：先 `node scripts/mock-ai.mjs 3199 &` 模拟各家 AI 接口，再 `node scripts/e2e.cjs http://localhost:3100 http://127.0.0.1:3199 ./screenshots`
- 部署方式有 Docker（`docker-compose.yml`）和 Cloudflare（`npm run cf:deploy`），说明在 README 和 `deploy/`。
- 提交前必须通过：`npm run typecheck` 和 `npm run build`
