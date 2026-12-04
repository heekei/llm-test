# LLM Test Platform

[中文文档](README.zh-CN.md) | [Quick Start (中文)](QUICKSTART.md) | [Templates](TEMPLATES.md) | [Contributing](CONTRIBUTING.md)

A self-hosted web platform for comparing LLM performance across multiple models and providers. Define evaluation tasks, run them against different models, and get side-by-side comparisons with AI-powered scoring.

## Features

- **Multi-Provider Support** — OpenAI, Anthropic, and any OpenAI-compatible API
- **Dual Evaluation Modes** — Simple chat completion + Agentic (ReAct loop with Docker sandbox)
- **Real-time Streaming** — SSE-based streaming output with thinking/reasoning chain display
- **AI Scoring** — Automatic 5-dimension scoring (accuracy, completeness, coherence, creativity, instruction-following) with multi-judge support
- **Side-by-Side Compare** — Compare outputs from different models on the same task
- **API Key Encryption** — AES-encrypted at rest, decrypted only at runtime
- **15+ Built-in Templates** — Ready-to-use evaluation prompt templates
- **Agent Trace** — Full tool-call trace and iteration history for agentic runs

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Backend | NestJS 11 + TypeScript |
| Database | SQLite via Prisma 7 + libSQL |
| Frontend | Vue 3 + Vite + Element Plus |
| State | Pinia |
| Runtime | Node.js 22.x (22.12 or newer) or 24 LTS |

## Quick Start

### Prerequisites

- Node.js 22.x (22.12 or newer) or 24 LTS
- npm 9+
- Simple mode does not need Docker. Agentic mode requires a running Docker daemon and a local sandbox image. Build the default image from the repository root with `docker build -t agent-sandbox:latest server/docker`. A sandbox startup failure never falls back to executing tools on the host. Custom images must provide `sleep` on `PATH`; the platform uses it instead of the image's entrypoint to bound the sandbox lifetime.

### Setup

```bash
# Clone and install
git clone https://github.com/heekei/llm-test.git
cd llm-test
npm install

# Configure
cd server
cp .env.example .env
# Set ENCRYPTION_KEY in server/.env (generate with: openssl rand -hex 32)
cd ..

# Copy this printed line into server/.env, replacing its DATABASE_URL.
# This keeps the application and the deployment pointed at the same file.
printf 'DATABASE_URL="file:%s/server/prisma/dev.db"\n' "$PWD"

# Initialize that database
DATABASE_URL="file:$PWD/server/prisma/dev.db" npm run prisma:deploy
npm run prisma:generate
```

### Run

```bash
# Terminal 1: Backend (http://localhost:3000)
npm run dev:server

# Terminal 2: Frontend (http://localhost:5173)
npm run dev:web
```

The platform has no built-in authentication. Run it locally or behind authenticated access controls; do not expose the UI or API directly to the public internet.

### Add a Provider

1. Open http://localhost:5173/providers
2. Click "Add Provider"
3. Fill in: Name, API Base URL, API Key, Adapter Type (openai/anthropic)
4. Optionally click **Fetch Models**. You can also select the provider and enter a model ID in the task form without caching its model list.

### Run Your First Evaluation

1. Go to http://localhost:5173/tasks and click **New Task**.
2. Write a task title and prompt, or start from a template. **Advanced settings** contains the system prompt, acceptance criteria, generation settings, and Agentic mode.
3. Optionally add target models, then click **Create Task**. This saves the task without running any models.
4. On the task detail page, add or adjust targets as needed and click **Run**.
5. Watch the streamed results and, if needed, use **AI Scoring**.
6. Once two runs of the same task have completed with non-empty answers, open **Blind review** from the task or comparison page. Choose the runs, read the shuffled answers, and save your verdict and reason to reveal the identities. The decision remains on the comparison page; no model call is made.

In Simple mode, you can set **Thinking effort** (Low, Medium, or High) for each target if the model and provider support it. Leaving it at **Use task settings** preserves the task's existing settings. The platform does not detect a selected model's context window or maximum output length. **Max Tokens** is the task-level output budget sent with the request (default: 4096), not the model's advertised limit.

New runs retain the original prompts and requested settings. Editing a task does not change the evidence for earlier runs. The snapshot describes the request, not provider-side effective parameters. Older runs without a snapshot remain available for human review. In both modes, total time uses the saved start and end times; a missing timestamp leaves it unavailable.

**AI scoring with attachments:** New agentic runs verify each attachment's SHA-256 before staging it. Judges can receive full UTF-8 text (up to 64 KiB of text in total), as well as original PDFs and still PNG, JPEG and GIF images (up to 5 MiB across all files). Select a judge that supports the format. Original files may contain metadata and require explicit consent for that judge; an older client's text-only consent does not authorize sending PDFs or images. Snapshots do not embed original files or credentials, though answers, tool traces and judge comments may quote file contents. Unverifiable originals are not sent. If the provider rejects a file or the judge reports it cannot read the evidence, no score is saved and there is no text-only retry.

Stopping live updates disconnects the browser only. To stop a model, cancel that individual run (`POST /api/runs/:id/cancel`). Cancellation is idempotent: the owner aborts the upstream HTTP request and stops further Agent turns or tools; other runs continue. An accepted request can return `cancelling` before it becomes `cancelled`. Disconnecting cannot guarantee a provider stops computing or billing. After a worker crash, a healthy instance sharing the SQLite database marks expired runs `interrupted`, without retrying them or inventing a completion time. If Docker created a sandbox before the worker could start it, recovery matches the new container against its saved reservation and removes it without forcing or starting it. It leaves live runs and unrelated containers alone.

Local SQLite files use WAL so history reads can overlap with run writes. All backend processes sharing a database must be on the same host and able to write to its directory. Do not use an NFS or SMB share for the database file.

### Upgrading an existing database

1. Stop **all** application instances and other database writers. The lease migration marks previously unowned `pending` / `running` records as `interrupted` once, retaining their saved content; completed records are unchanged. Back up the SQLite database using a SQLite-consistent backup, including any WAL state.
2. Install the new dependencies, then run the following from the project root. This example uses the database from the setup instructions above. If your existing database is elsewhere, replace the URL with the **actual database used by the application**, expressed as an absolute `file:` URL. The safety check does not read `DATABASE_URL` from `.env`.

   ```bash
   DATABASE_URL="file:$PWD/server/prisma/dev.db" npm run prisma:deploy
   npm run prisma:generate
   ```

The URL must use the literal, unencoded file path: for a path with spaces, quote the shell value, for example `DATABASE_URL="file:/path with spaces/app.db" npm run prisma:deploy`. On Windows, use the `/C:/...` form, for example `file:/C:/path with spaces/app.db`, with quoting appropriate to your shell. Do not use `%20` or other percent escapes. The command also rejects backslashes, control characters, trailing spaces and `.` or `..` path segments because the SQLite clients can interpret them differently.

The deploy command checks migration checksums and the eight Agent column definitions. A normal database without those columns uses `prisma migrate deploy`. For a traceable older database that already has some or all of them, it adds only missing compatible columns, verifies them, and records the restoration migration before deploying the remaining migrations. Existing runs and blind reviews are retained. The command can be repeated after success or after an interruption between adding columns and recording the migration.

The check intentionally stops for missing, changed, failed, or unknown migration history, incompatible fields, and unverified constraints or triggers. If it stops, keep the backup and investigate the reported schema/history mismatch; do not reset the database or mark migrations as applied without independent verification. Only local SQLite files are supported by this upgrade command. Run `npm run test:prisma-deploy` for the isolated temporary-database regression tests.

## Project Structure

```
llm-test/
├── server/                 # NestJS backend
│   ├── src/
│   │   ├── agent/          # Agentic mode: tools, Docker sandbox, ReAct loop
│   │   ├── common/         # EncryptionService (AES key encryption)
│   │   ├── llm/            # Adapter pattern (OpenAI & Anthropic)
│   │   ├── models/         # Fetch & cache model lists from providers
│   │   ├── prisma/         # Database service
│   │   ├── providers/      # Provider CRUD
│   │   ├── runs/           # Execution, SSE streaming, scoring
│   │   └── tasks/          # Task CRUD, templates
│   └── prisma/             # Schema & migrations
├── web/                    # Vue 3 frontend
│   └── src/
│       ├── api/            # HTTP client & API modules
│       ├── components/     # Reusable Vue components
│       ├── composables/    # SSE stream consumer
│       ├── data/           # Built-in eval templates
│       ├── router/         # Vue Router config
│       ├── stores/         # Pinia state management
│       └── views/          # Page-level components
└── package.json            # npm workspaces root
```

## API Overview

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/providers` | List providers |
| POST | `/api/providers` | Add provider |
| GET | `/api/models` | List cached models from all providers |
| GET | `/api/providers/:providerId/models` | List cached models for a provider |
| POST | `/api/providers/:providerId/models/fetch` | Fetch and cache the provider's model list |
| GET | `/api/tasks` | List tasks |
| POST | `/api/tasks` | Create task |
| POST | `/api/tasks/:id/run` | Run task against targets (SSE) |
| GET | `/api/runs` | Full run records by default; `?view=history` returns a compact array with the original input snapshots and no answers, thinking output, agent traces or AI score details. |
| GET | `/api/runs?view=history&page=1` | One page of up to 25 compact rows: `{items, page, pageSize, hasNext}`. Optional filters: `status`, `taskId`, `providerId`. Sort by `task`, `duration`, `score` or `created`; prefix with `-` for descending (default: `-created`). |
| PATCH | `/api/runs/:id/score` | Set manual score |
| POST | `/api/runs/:id/ai-score` | Trigger AI scoring |
| GET | `/api/tasks/:taskId/compare` | Get comparison data for a task |

`POST /api/tasks` accepts an optional `requestId` (32 lowercase hex characters). The value becomes the task ID. If a task already has that ID, the server returns `409` without changing it; after a lost response, use `GET /api/tasks/:id` to check what was saved. Omitting the ID still creates a separate task on each request. Deleting a task does not permanently reserve its ID. No migration is required for this feature.

## Architecture

### Evaluation Modes

- **Simple** (`mode: "simple"`) — Single chat completion, streaming text output
- **Agentic** (`mode: "agentic"`) — ReAct loop with tool execution in Docker sandbox
  - Built-in tools: bash, python, read_file, write_file, web_request
  - Full trace of every iteration, tool call, and result

### SSE Streaming Flow

The POST request itself returns `text/event-stream`; the client reads the events from that response.

```
POST /api/tasks/:id/run
  → creates TaskRun records
  → created → delta/thinking → complete/error/cancelled/interrupted → done
```

### AI Scoring

Calls a judge LLM to score outputs across 5 weighted dimensions. Supports multiple judges per run. Scores stored as JSON array.

### Encryption

API keys are encrypted at rest with AES-256-GCM. The encryption key is derived from the `ENCRYPTION_KEY` environment variable.

## Roadmap

- [ ] Benchmark dataset support (pre-defined test sets)
- [ ] Batch evaluation with concurrency control
- [ ] Export results as CSV/JSON
- [ ] User authentication & multi-tenancy
- [ ] More built-in agents and tools
- [ ] PostgreSQL support
- [ ] Dark mode

## Development

See [server/README.md](server/README.md) and [web/README.md](web/README.md) for development guides.

```bash
# Type check
npm run typecheck

# Lint (server only)
cd server && npm run lint

# Database GUI
npm run prisma:studio
```

## License

MIT — see [LICENSE](LICENSE) for details.
