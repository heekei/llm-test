# LLM Test Platform

[English](README.md) | [快速开始](QUICKSTART.md) | [模板清单](TEMPLATES.md) | [贡献指南](CONTRIBUTING.zh-CN.md)

一个自托管的 Web 平台，用于对比多个 LLM 模型在相同任务场景下的表现。定义评测任务，对不同模型运行测试，获取并排对比结果与 AI 自动评分。

## 特性

- **多 Provider 支持** — OpenAI、Anthropic 及任意 OpenAI 兼容 API
- **双评测模式** — 简单对话补全 + Agentic（ReAct 循环 + Docker 沙箱）
- **实时流式输出** — 基于 SSE 的流式传输，支持展示思考/推理链
- **AI 自动评分** — 5 维度自动评分（准确性、完整性、逻辑性、创造性、指令遵循），支持多裁判
- **并排对比** — 同一任务下不同模型输出横向对比
- **API Key 加密存储** — AES 加密落盘，仅在运行时解密
- **15+ 内置模板** — 开箱即用的评测提示词模板
- **Agent 追踪** — Agentic 运行的全量工具调用链和迭代历史

## 技术栈

| 层级 | 技术 |
|-------|-----------|
| 后端 | NestJS 11 + TypeScript |
| 数据库 | SQLite via Prisma 7 + libSQL |
| 前端 | Vue 3 + Vite + Element Plus |
| 状态管理 | Pinia |
| 运行环境 | Node.js 22.x（22.12 或更新版本）或 24 LTS |

## 快速开始

### 环境要求

- Node.js 22.x（22.12 或更新版本）或 24 LTS
- npm 9+
- 普通模式无需 Docker。Agent 模式需要正在运行的 Docker 和本地沙箱镜像。可在仓库根目录用 `docker build -t agent-sandbox:latest server/docker` 构建默认镜像；沙箱启动失败不会改在宿主机执行工具。自定义镜像的 `PATH` 中必须有 `sleep`；平台用它替代镜像入口，限制沙箱寿命。

### 安装

```bash
# 克隆并安装依赖
git clone https://github.com/heekei/llm-test.git
cd llm-test
npm install

# 配置
cd server
cp .env.example .env
# 在 server/.env 中设置 ENCRYPTION_KEY（生成命令：openssl rand -hex 32）
cd ..

# 将下面打印的整行复制到 server/.env，替换原来的 DATABASE_URL。
# 这样应用启动与部署命令会使用同一个数据库文件。
printf 'DATABASE_URL="file:%s/server/prisma/dev.db"\n' "$PWD"

# 初始化该数据库
DATABASE_URL="file:$PWD/server/prisma/dev.db" npm run prisma:deploy
npm run prisma:generate
```

### 启动

```bash
# 终端 1：后端服务（http://localhost:3000）
npm run dev:server

# 终端 2：前端页面（http://localhost:5173）
npm run dev:web
```

平台目前没有内置身份验证。请在本机使用，或通过启用身份验证的反向代理提供远程访问，不要将页面或 API 直接暴露到公网。

### 添加 Provider

1. 打开 http://localhost:5173/providers
2. 点击"添加 Provider"
3. 填写：名称、API Base URL、API Key、适配器类型（openai/anthropic）
4. 可以点击「拉取模型」，也可以在任务的模型选择器里选择供应商并手填模型 ID，无需预先缓存。

### 第一次评测

1. 进入 http://localhost:5173/tasks，点击「新建任务」。
2. 填写任务名称和提示词，或从模板创建。系统提示词、验收标准、生成参数和 Agent 模式都在「高级设置」。
3. 按需添加目标模型，再点击「创建任务」。这一步只保存任务，不运行模型。
4. 进入任务详情后，按需补选或调整模型，再点击「运行」。
5. 查看流式输出，完成后可使用「AI 评分」。
6. 同一任务有两份已完成且非空的回答后，从详情页或比较页进入「两两盲评」。选择两次运行，匿名阅读 A/B 并写下理由，保存后揭晓身份。判断也会保留在该任务的比较页，不消耗模型额度。

普通模式下可为支持该功能的目标模型分别设置「思考强度」（低、中、高）。选「沿用任务设置」时保持原有请求行为。选择模型不会自动识别其上下文窗口或最大输出长度。「最大 Token」是任务级的请求输出预算（默认 4096），不是模型上限。

每条新运行保存当时的提示词和请求参数；改题不会改变旧运行的 AI 重评依据。快照记录请求配置，不代表供应商最终生效的参数。没有快照的旧记录仍可人工评审。两种模式的总耗时都从该次运行开始算至结束，缺少时间戳时不估算。

**带附件的 AI 重评：** 新 Agent 运行会在文件放入工作目录前核对 SHA-256。裁判可接收完整 UTF-8 文本（合计最多 64 KiB），也可接收原始 PDF、静态 PNG、JPEG 和 GIF（所有附件合计最多 5 MiB）。请选用支持相应输入的裁判；原件可能包含元数据，必须在确认接收方后同意发送。旧客户端的纯文本授权不能用于发送 PDF 或图片。快照不内嵌原件或 API 凭据，但回答、工具轨迹或评语可能引用文件。找不到可核验的原件时不发请求；裁判拒收或报告无法判读时不存分，不丢掉附件按文本重试。

「停止实时接收」只断开浏览器；要终止某个模型的推理，请对该条运行执行「取消运行」（`POST /api/runs/:id/cancel`）。重复取消不会重新执行或改变已有终态。页面可能先显示「取消中」，待执行实例断开上游 HTTP 请求、停止后续 Agent 回合及工具后显示「已取消」，不影响同批其他模型。断开连接不能保证供应商停止计算或计费。后端意外退出后，共用同一 SQLite 数据库的健康实例会把租约过期的运行标为「已中断」，不自动重跑，也不补造完成时刻。若 Docker 已经创建沙箱但后端还没有启动它，恢复程序会比对预登记凭据并非强制删除对应容器，不会启动容器，也不会删除健康运行或其他部署的容器。

本地 SQLite 文件使用 WAL，让历史读取与运行写入可以并行。多个后端实例必须位于同一台主机，数据库目录须可写；不要用 NFS、SMB 等网络共享目录承载这个数据库。

### 升级已有数据库

1. 停止**所有**应用实例及其他数据库写入进程。租约迁移会将旧版本没有执行实例信息的 `pending` / `running` 记录一次性标为 `interrupted`，保留已保存内容，已结束的记录不变。使用 SQLite 一致性备份方式备份数据库，包括可能存在的 WAL 状态。
2. 安装新版本依赖后，在项目根目录运行以下命令。示例使用上述安装步骤创建的数据库；如果已有数据库位于其他位置，请将 URL 替换为**应用实际使用的数据库**的绝对 `file:` 路径。安全检查不会从 `.env` 读取 `DATABASE_URL`。

   ```bash
   DATABASE_URL="file:$PWD/server/prisma/dev.db" npm run prisma:deploy
   npm run prisma:generate
   ```

URL 必须使用未经编码的实际文件路径。路径包含空格时，请用 shell 引号包裹，例如 `DATABASE_URL="file:/path with spaces/app.db" npm run prisma:deploy`。Windows 使用 `/C:/...` 形式，例如 `file:/C:/path with spaces/app.db`，并按照所用 shell 的语法添加引号。不要使用 `%20` 或其他百分号转义。由于 SQLite 客户端可能对路径作不同解释，命令也会拒绝反斜杠、控制字符、路径末尾空格以及 `.` 或 `..` 路径段。

部署命令会检查迁移校验和与 8 个 Agent 字段的定义。对于没有这些字段的正常旧库，直接运行 `prisma migrate deploy`；对于已有部分或全部兼容字段且历史可追踪的旧库，仅补齐缺失字段、验证后记录修复迁移，再执行其余迁移。已有运行记录和盲评会保留。成功后可以重复运行；如果在补齐字段与记录迁移之间中断，也可以重新运行。

如果迁移历史缺失、变更、失败或无法识别，字段定义不兼容，或存在无法验证的约束或触发器，检查会停止。此时请保留备份并排查报告的结构或历史差异，不要重置数据库或未经独立验证就标记迁移完成。该升级命令仅支持本地 SQLite 文件。可运行 `npm run test:prisma-deploy`，使用隔离临时数据库执行回归测试。

## 项目结构

```
llm-test/
├── server/                 # NestJS 后端
│   ├── src/
│   │   ├── agent/          # Agentic 模式：工具、Docker 沙箱、ReAct 循环
│   │   ├── common/         # EncryptionService（AES 密钥加解密）
│   │   ├── llm/            # 适配器模式（OpenAI & Anthropic）
│   │   ├── models/         # 从 Provider API 拉取并缓存模型列表
│   │   ├── prisma/         # 数据库服务
│   │   ├── providers/      # Provider 增删改查
│   │   ├── runs/           # 任务执行、SSE 流、评分
│   │   └── tasks/          # 任务增删改查、模板
│   └── prisma/             # Schema 与迁移
├── web/                    # Vue 3 前端
│   └── src/
│       ├── api/            # HTTP 客户端与各模块 API
│       ├── components/     # 可复用 Vue 组件
│       ├── composables/    # SSE 流消费 Hook
│       ├── data/           # 内置评测模板
│       ├── router/         # Vue Router 配置
│       ├── stores/         # Pinia 状态管理
│       └── views/          # 页面级组件
└── package.json            # npm workspaces 根
```

## API 概览

| 方法 | 路径 | 说明 |
|--------|------|-------------|
| GET | `/api/providers` | 获取 Provider 列表 |
| POST | `/api/providers` | 添加 Provider |
| GET | `/api/models` | 获取所有供应商的缓存模型 |
| GET | `/api/providers/:providerId/models` | 获取指定供应商的缓存模型 |
| POST | `/api/providers/:providerId/models/fetch` | 拉取并缓存指定供应商的模型列表 |
| GET | `/api/tasks` | 获取任务列表 |
| POST | `/api/tasks` | 创建任务 |
| POST | `/api/tasks/:id/run` | 对目标模型运行任务（SSE 流） |
| GET | `/api/runs` | 默认返回完整运行记录数组。仅加 `?view=history` 返回含原始输入快照的精简数组，不含回答、思考正文、Agent 痕迹或 AI 评分明细。 |
| GET | `/api/runs?view=history&page=1` | 返回 `{items, page, pageSize, hasNext}`，每页最多 25 条。可按 `status`、`taskId`、`providerId` 筛选；`sort` 支持 `task`、`duration`、`score`、`created`，前缀 `-` 表示倒序，默认 `-created`。 |
| PATCH | `/api/runs/:id/score` | 手动打分 |
| POST | `/api/runs/:id/ai-score` | 触发 AI 评分 |
| GET | `/api/tasks/:taskId/compare` | 获取某任务下的对比数据 |

`POST /api/tasks` 接受可选的 `requestId`（32 位小写十六进制字符串），将它用作任务 ID。若任务已存在，接口返回 `409`，不覆盖当前内容；响应丢失时可用 `GET /api/tasks/:id` 核对已保存的任务。不传编号时，每次请求仍独立创建。删除任务后不永久保留其编号。此功能无需新增数据库迁移。

## 架构

### 评测模式

- **简单模式** (`mode: "simple"`) — 单次对话补全，流式输出文本
- **Agentic 模式** (`mode: "agentic"`) — ReAct 循环，工具调用在 Docker 沙箱中执行
  - 内置工具：bash、python、read_file、write_file、web_request
  - 完整记录每次迭代、每个工具调用及其结果

### SSE 流式流程

POST 请求直接返回 `text/event-stream`，前端从同一响应读取事件。

```
POST /api/tasks/:id/run
  → 创建 TaskRun 记录
  → created → delta/thinking → complete/error/cancelled/interrupted → done
```

### AI 评分

调用裁判 LLM 对输出按 5 个权重维度打分，支持每轮运行多个裁判。评分以 JSON 数组存储。

### 加密

API Key 使用 AES-256-GCM 加密存储。加密密钥由 `ENCRYPTION_KEY` 环境变量派生。

## 路线图

- [ ] 基准数据集支持（预定义测试集）
- [ ] 批量评测与并发控制
- [ ] 结果导出 CSV/JSON
- [ ] 用户认证与多租户
- [ ] 更多内置 Agent 和工具
- [ ] PostgreSQL 支持
- [ ] 深色模式

## 开发指南

详见 [server/README.md](server/README.md) 和 [web/README.md](web/README.md)（英文）。

```bash
# 类型检查
npm run typecheck

# Lint（仅后端）
cd server && npm run lint

# 数据库 GUI
npm run prisma:studio
```

## 开源协议

MIT — 详见 [LICENSE](LICENSE)。
