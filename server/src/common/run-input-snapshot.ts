import {
  InternalServerErrorException,
  BadRequestException,
} from '@nestjs/common';
import {
  ATTACHMENT_NAME,
  DUPLICATE_ATTACHMENT_NAME_MESSAGE,
  hasUniqueAttachmentNames,
} from './attachment-name';
import {
  attachmentDigest,
  readUpload,
  type AttachmentRef,
} from './attachment-evidence';
import type { Task } from '@prisma/client';
import { isReasoningEffort, type ReasoningEffort } from './reasoning-effort';

export type RunInputSnapshot = Pick<
  Task,
  | 'prompt'
  | 'systemPrompt'
  | 'temperature'
  | 'maxTokens'
  | 'thinkingBudgetTokens'
  | 'reasoningEffort'
  | 'mode'
  | 'maxIterations'
  | 'agentTimeoutSec'
  | 'dockerImage'
> & {
  version: 1;
  targetReasoningEffort?: ReasoningEffort;
  tools: string[] | null;
  attachmentFiles: AttachmentRef[] | null;
};

function invalid(): never {
  throw new InternalServerErrorException('运行输入快照格式无效');
}

function decode(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return invalid();
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function snapshot(value: unknown): RunInputSnapshot {
  if (!record(value)) return invalid();
  const {
    version,
    prompt,
    systemPrompt,
    temperature,
    maxTokens,
    thinkingBudgetTokens,
    reasoningEffort,
    targetReasoningEffort,
    mode,
    tools,
    maxIterations,
    agentTimeoutSec,
    dockerImage,
    attachmentFiles,
  } = value;
  const nullableString = (v: unknown): v is string | null =>
    v === null || typeof v === 'string';
  const number = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v);
  const nullableInt = (v: unknown): v is number | null =>
    v === null || Number.isInteger(v);
  if (
    version !== 1 ||
    typeof prompt !== 'string' ||
    !nullableString(systemPrompt) ||
    !number(temperature) ||
    !number(maxTokens) ||
    !Number.isInteger(maxTokens) ||
    !nullableInt(thinkingBudgetTokens) ||
    !nullableString(reasoningEffort) ||
    (mode !== 'simple' && mode !== 'agentic') ||
    (targetReasoningEffort !== undefined &&
      (mode !== 'simple' || !isReasoningEffort(targetReasoningEffort))) ||
    !nullableInt(maxIterations) ||
    !nullableInt(agentTimeoutSec) ||
    !nullableString(dockerImage) ||
    !(
      tools === null ||
      (Array.isArray(tools) && tools.every((t) => typeof t === 'string'))
    ) ||
    !(attachmentFiles === null || Array.isArray(attachmentFiles))
  )
    return invalid();
  return {
    version,
    prompt,
    systemPrompt,
    temperature,
    maxTokens,
    thinkingBudgetTokens,
    reasoningEffort,
    ...(targetReasoningEffort === undefined ? {} : { targetReasoningEffort }),
    mode,
    tools,
    maxIterations,
    agentTimeoutSec,
    dockerImage,
    attachmentFiles:
      attachmentFiles?.map((file: unknown) => {
        if (!record(file)) return invalid();
        const { filename, originalName, mimeType, sha256 } = file;
        if (
          typeof filename !== 'string' ||
          typeof originalName !== 'string' ||
          typeof mimeType !== 'string' ||
          !(
            sha256 === undefined ||
            (typeof sha256 === 'string' && /^[a-f0-9]{64}$/u.test(sha256))
          )
        )
          return invalid();
        return {
          filename,
          originalName,
          mimeType,
          ...(sha256 === undefined ? {} : { sha256 }),
        };
      }) ?? null,
  };
}

export async function serializeRunInputSnapshot(task: Task): Promise<string> {
  const input = snapshot({
    ...task,
    version: 1,
    tools: task.tools === null ? null : decode(task.tools),
    attachmentFiles:
      task.attachmentFiles === null ? null : decode(task.attachmentFiles),
  });
  if (
    input.attachmentFiles?.some(
      (file) =>
        !ATTACHMENT_NAME.test(file.filename) ||
        !ATTACHMENT_NAME.test(file.originalName),
    )
  ) {
    throw new BadRequestException('附件清单含无效文件名，请重新选择附件');
  }
  if (!hasUniqueAttachmentNames(input.attachmentFiles)) {
    throw new BadRequestException(DUPLICATE_ATTACHMENT_NAME_MESSAGE);
  }
  for (const file of input.attachmentFiles ?? []) {
    if (input.mode === 'agentic')
      file.sha256 = attachmentDigest(await readUpload(file));
    else delete file.sha256;
  }
  return JSON.stringify(input);
}

export function parseRunInputSnapshot(
  raw: string | null | undefined,
): RunInputSnapshot | null {
  return raw == null ? null : snapshot(decode(raw));
}
