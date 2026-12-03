# 手填模型与盲评 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 不依赖模型缓存就能选定目标；用户可以匿名比较同一任务的两份回答，保存判断与理由并回看。

**Architecture:** 模型选择器独立读取供应商和模型缓存。盲评复用已完成运行的正文，在客户端随机固定 A/B 顺序；后端验证配对并保存 SQLite 记录，比较接口一并返回历史判断。

**Tech Stack:** Vue 3、Element Plus、Vue I18n、NestJS、Prisma、SQLite。

## Global Constraints

- 不调用真实模型，不迁移、重置现有用户数据库；使用隔离的临时库验证。
- 沿用中英文界面，不添加运行时依赖，不提交或推送。
- 仅完成本次两个功能，不引入排行榜、账户或通用评测框架。

### Task 1: 可持久化的两两判断

**Files:** `server/prisma/schema.prisma`、`server/prisma/migrations/20261127000000_add_blind_reviews/migration.sql`、`server/src/runs/{runs.controller.ts,runs.service.ts,dto/blind-review.dto.ts,runs.service.spec.ts}`。

- [x] 测试先行：有效回答保存并按任务返回；同一 run、跨任务、非 completed、空正文、非法 verdict、空理由或超长理由均不写入。用 `npm test -w server -- --runInBand runs.service.spec.ts` 检查红、绿。
- [x] 实现 `POST /api/tasks/:taskId/blind-reviews`，请求 `{ runAId, runBId, verdict: 'a'|'b'|'tie'|'neither', reason }`，理由 trim 后 1–1000 字符；响应 `{ id,runAId,runBId,verdict,reason,createdAt }`。保存 A/B 真实顺序，关联 TaskRun 并级联删除。`GET /api/tasks/:taskId/compare` 增加 `blindReviews`，不改变已有字段。

### Task 2: 无缓存手填目标

**Files:** `web/src/components/tasks/ModelSelector.vue`、`web/src/locales/{en,zh-CN}.ts`。

- [x] 复现有 provider 无 cache 时不能填模型；有缓存和无缓存的供应商混用时也能选择后者。
- [x] `listProviders()` 与 `getAllModels()` 分开，不从缓存模型推断可手填供应商。没有缓存时直接进入手填；没有供应商时给添加入口，并允许不离开草稿刷新。保留缓存选择、去重与错误提示。

### Task 3: 比较页盲评及回看

**Files:** `web/src/api/runs.ts`、`web/src/components/runs/BlindReview.vue`、`web/src/views/{CompareView,TaskDetailView}.vue`、`web/src/locales/{en,zh-CN}.ts`。

- [x] 用合成运行覆盖：不足两份、选定配对、判断前无元数据、四种结论、保存失败可重试及保存后刷新仍能看到映射与理由。
- [x] 从比较页和任务详情进入盲评。亲自选择两份已完成且有正文的运行；随机分配一次后到提交前不换位，也不显示普通比较、评分、性能或旧判断。正文按文本展示，不执行 HTML。
- [x] 成功写库后在只读回看页展示模型身份与理由；普通比较页也可回看历史。每次配对有独立的 `requestId`；同一次保存重试不创建重复记录。
- [x] 运行 Prisma generate、server Jest、前后端构建、临时库及 UI 流程验证，报告未验证项。
