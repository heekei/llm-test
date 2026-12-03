import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import Docker from 'dockerode';
import * as fs from 'fs/promises';
import { randomUUID } from 'node:crypto';
import { Readable } from 'stream';
import { PrismaService } from '../prisma/prisma.service';
import { retrySqliteBusy } from '../prisma/retry-sqlite-busy';

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export class SandboxCleanupError extends Error {
  constructor(containerId: string, cause?: unknown) {
    super(`无法确认沙箱 ${containerId.slice(0, 12)} 已删除`, { cause });
    this.name = 'SandboxCleanupError';
  }
}

const DEFAULT_AGENT_IMAGE = 'agent-sandbox:latest';
const DEFAULT_MEMORY_LIMIT = 512 * 1024 * 1024; // 512 MB
const DEFAULT_TOOL_TIMEOUT_MS = 30_000; // 30s per tool call
const SANDBOX_RUN_LABEL = 'io.llm-test.sandbox.run-id';
const SANDBOX_RECOVERY_INTERVAL_MS = 10_000;
const RUN_TERMINAL_STATUSES = [
  'cancelled',
  'interrupted',
  'completed',
  'error',
];

@Injectable()
export class DockerService implements OnModuleInit, OnModuleDestroy {
  private readonly docker: Docker;
  private available = false;
  private recoveryTimer?: NodeJS.Timeout;
  private readonly recoveryStop = new AbortController();
  private recovering = false;

  constructor(private readonly prisma: PrismaService) {
    try {
      const socketPath =
        process.platform === 'win32'
          ? '//./pipe/docker_engine'
          : '/var/run/docker.sock';
      this.docker = new Docker({ socketPath });
      this.available = true;
      Logger.log(
        `DockerService initialized (${process.platform}, socket: ${socketPath})`,
      );
    } catch {
      Logger.warn(
        'DockerService unavailable — Docker is not running on this host',
      );
      this.docker = undefined!;
      this.available = false;
    }
  }

  onModuleInit(): void {
    if (!this.available || this.recoveryTimer) return;
    this.recoveryTimer = setInterval(
      () => void this.reclaimOrphanedContainers(),
      SANDBOX_RECOVERY_INTERVAL_MS,
    );
    this.recoveryTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.recoveryTimer);
    this.recoveryStop.abort();
  }

  async reclaimOrphanedContainers(): Promise<void> {
    if (!this.available || this.recovering || this.recoveryStop.signal.aborted)
      return;
    this.recovering = true;
    const stop = this.recoveryStop.signal;
    const requestSignal = () =>
      AbortSignal.any([stop, AbortSignal.timeout(5_000)]);
    try {
      const reserved = await this.prisma.sandboxReservation.findFirst({
        select: { runId: true },
      });
      if (!reserved || stop.aborted) return;
      // 列表中暂时不存在，不代表未收到响应的创建请求最终不会生效。
      const candidates = await this.docker.listContainers({
        all: true,
        filters: { label: [SANDBOX_RUN_LABEL], status: ['created'] },
        abortSignal: requestSignal(),
      });
      for (const candidate of candidates) {
        if (stop.aborted) break;
        try {
          await this.reclaimSandbox(candidate, requestSignal());
        } catch {
          Logger.debug('Docker: 本轮未能回收孤儿沙箱');
        }
      }
    } catch {
      Logger.debug('Docker: 本轮未能检查孤儿沙箱');
    } finally {
      this.recovering = false;
    }
  }

  private async reclaimSandbox(
    candidate: Docker.ContainerInfo,
    signal: AbortSignal,
  ) {
    const runId = candidate.Labels?.[SANDBOX_RUN_LABEL];
    if (
      !runId ||
      candidate.State !== 'created' ||
      !/^[0-9a-f]{64}$/.test(candidate.Id)
    )
      return;
    const reservation = await this.prisma.sandboxReservation.findUnique({
      where: { runId },
    });
    if (!reservation || !candidate.Names?.includes(`/${reservation.name}`))
      return;
    const run = await this.prisma.taskRun.findUnique({
      where: { id: runId },
      select: { status: true },
    });
    if (run && !RUN_TERMINAL_STATUSES.includes(run.status)) return;

    signal.throwIfAborted();
    const container = this.docker.getContainer(candidate.Id);
    const result = await container.inspect({ abortSignal: signal });
    if (
      result.Id !== candidate.Id ||
      result.Name !== `/${reservation.name}` ||
      result.Config.Labels?.[SANDBOX_RUN_LABEL] !== runId ||
      result.State.Status !== 'created' ||
      result.State.Running !== false
    )
      return;
    signal.throwIfAborted();
    const options = { force: false, abortSignal: signal };
    await container.remove(options);
    await this.forgetReservation(runId);
  }

  isAvailable(): boolean {
    return this.available;
  }

  /**
   * Create a sandbox container.
   * Returns the container ID.
   */
  async createContainer(
    image: string,
    workspaceDir: string,
    timeoutSec: number,
    run: { id: string; checkpoint: () => Promise<void> },
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    if (!this.available)
      throw new Error('Docker is not available on this host');

    const img = image || DEFAULT_AGENT_IMAGE;

    // Ensure workspace directory exists on host
    await fs.mkdir(workspaceDir, { recursive: true });

    Logger.debug(
      `Docker: creating container image=${img} workspace=${workspaceDir} timeout=${timeoutSec}s`,
    );

    const name = `llm-test-sandbox-${randomUUID()}`;
    await retrySqliteBusy(() =>
      this.prisma.$transaction((tx) =>
        tx.sandboxReservation.create({ data: { runId: run.id, name } }),
      ),
    );
    try {
      await run.checkpoint();
      signal?.throwIfAborted();
    } catch (error) {
      await this.forgetReservation(run.id);
      throw error;
    }
    // 即使请求已发出但响应丢失，回收也能用数据库中的随机名称定位容器。
    const container = await this.docker
      .createContainer({
        name,
        Labels: { [SANDBOX_RUN_LABEL]: run.id },
        Image: img,
        Entrypoint: ['sleep'],
        Cmd: [String(timeoutSec)],
        StopTimeout: 5,
        HostConfig: {
          AutoRemove: true,
          Memory: DEFAULT_MEMORY_LIMIT,
          MemorySwap: DEFAULT_MEMORY_LIMIT * 2,
          CpuShares: 512,
          NetworkMode: 'bridge',
          Binds: [`${workspaceDir}:/workspace`],
          ReadonlyRootfs: false,
          SecurityOpt: ['no-new-privileges:true'],
        },
      })
      .catch(async (error: unknown) => {
        if (
          error instanceof Error &&
          'statusCode' in error &&
          (error.statusCode === 400 || error.statusCode === 404)
        ) {
          await this.forgetReservation(run.id);
          throw error;
        }
        // 跨实例取消可能还未同步到本地信号，不能按清理已确认处理。
        throw new SandboxCleanupError(name.slice(-12), error);
      });

    try {
      await run.checkpoint();
      signal?.throwIfAborted();
      await container.start({ abortSignal: signal });
      signal?.throwIfAborted();
      Logger.debug(`Docker: container ${container.id.slice(0, 12)} started`);
      return container.id;
    } catch (error) {
      await this.destroyContainer(container.id, run.id);
      throw error;
    }
  }

  /**
   * Execute a command inside a running container.
   * Runs via bash -c with a timeout.
   */
  async execInContainer(
    containerId: string,
    cmd: string,
    workingDir: string,
    checkpoint: () => Promise<void>,
    timeoutMs: number = DEFAULT_TOOL_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    signal?.throwIfAborted();
    if (!this.available)
      throw new Error('Docker is not available on this host');

    const container = this.docker.getContainer(containerId);

    Logger.debug(
      `Docker: exec in ${containerId.slice(0, 12)}: ${cmd.slice(0, 200)}`,
    );

    const exec = await container.exec({
      Cmd: ['bash', '-c', cmd],
      AttachStdout: true,
      AttachStderr: true,
      WorkingDir: workingDir || '/workspace',
      abortSignal: signal,
    });
    signal?.throwIfAborted();
    await checkpoint();
    signal?.throwIfAborted();

    const stream = await exec.start({
      Detach: false,
      Tty: false,
      abortSignal: signal,
    });

    const result = await this.collectExecResult(
      exec,
      stream,
      timeoutMs,
      signal,
    );
    signal?.throwIfAborted();

    Logger.debug(
      `Docker: exec result exit=${result.exitCode} stdout=${result.stdout.slice(0, 100)}`,
    );
    return result;
  }

  async destroyContainer(containerId: string, runId: string): Promise<void> {
    if (!this.available) throw new SandboxCleanupError(containerId);
    try {
      await this.docker.getContainer(containerId).remove({ force: true });
      Logger.debug(`Docker: container ${containerId.slice(0, 12)} destroyed`);
    } catch (err) {
      if (
        typeof err !== 'object' ||
        err === null ||
        !('statusCode' in err) ||
        err.statusCode !== 404
      )
        throw new SandboxCleanupError(containerId, err);
    }
    await this.forgetReservation(runId);
  }

  private async forgetReservation(runId: string): Promise<void> {
    try {
      await retrySqliteBusy(() =>
        this.prisma.sandboxReservation.deleteMany({ where: { runId } }),
      );
    } catch {
      Logger.warn('Docker: 未能清理已不需要的沙箱凭据');
    }
  }

  /**
   * Collect demuxed Docker exec stream output.
   * Docker multiplexes stdout and stderr into a single stream with an 8-byte header
   * per frame: [stream_type(1)] [0x00 x3] [size(4 bytes big-endian)].
   * stream_type: 1 = stdout, 2 = stderr.
   */
  private collectExecResult(
    exec: Docker.Exec,
    stream: Readable,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let buffer = Buffer.alloc(0);
      let done = false;
      const inspection = new AbortController();

      const finish = (exitCode: number, reason?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode,
          stdout,
          stderr: [stderr, reason].filter(Boolean).join('\n'),
        });
      };

      const stop = (reason?: string) => {
        finish(-1, reason);
        inspection.abort();
        stream.destroy();
      };
      const onAbort = () => stop();
      const timer = setTimeout(() => stop('[TIMEOUT]'), timeoutMs);

      stream.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        // Parse multiplexed frames
        while (buffer.length >= 8) {
          const streamType = buffer[0];
          const frameSize = buffer.readUInt32BE(4);
          if (buffer.length < 8 + frameSize) break; // incomplete frame

          const payload = buffer.subarray(8, 8 + frameSize).toString('utf-8');
          if (streamType === 1) {
            stdout += payload;
          } else if (streamType === 2) {
            stderr += payload;
          }
          buffer = buffer.subarray(8 + frameSize);
        }
      });

      stream.once('end', () => {
        if (done) return;
        if (buffer.length > 0) {
          finish(-1, '[Docker] 执行输出包含不完整的帧');
          return;
        }
        void exec
          .inspect({ abortSignal: inspection.signal })
          .then((status) => {
            if (status?.Running === true) {
              finish(-1, '[Docker] 命令仍在运行');
            } else if (
              status?.Running === false &&
              typeof status.ExitCode === 'number' &&
              Number.isInteger(status.ExitCode)
            ) {
              finish(status.ExitCode);
            } else {
              finish(-1, '[Docker] 无法确认命令退出状态');
            }
          })
          .catch((error: unknown) => {
            const message =
              error instanceof Error ? error.message : String(error);
            finish(-1, `[Docker] 无法确认命令退出状态：${message}`);
          });
      });

      stream.on('error', (err) => {
        finish(-1, `[Docker] 读取执行输出失败：${err.message}`);
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  /* 仅供参考；实际执行使用 collectExecResult。 */
  private collectStream(
    stream: Readable,
    timeoutMs: number,
  ): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      let stdout = '';
      const stderr = '';
      const exitCode = -1;
      let done = false;

      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          try {
            stream.destroy();
          } catch {
            // ignore stream destroy errors
          }
          resolve({ exitCode, stdout, stderr: stderr + '\n[TIMEOUT]' });
        }
      }, timeoutMs);

      stream.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });

      stream.on('end', () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve({ exitCode, stdout, stderr });
        }
      });

      stream.on('error', (err) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }
}
