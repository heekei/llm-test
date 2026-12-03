import type { RunTarget, TaskCriterion } from '../types';

export interface TaskDraft {
  title: string;
  description: string;
  systemPrompt: string;
  prompt: string;
  temperature?: number;
  maxTokens?: number;
  thinkingBudgetTokens?: number;
  reasoningEffort?: string;
  criteria: TaskCriterion[];
  targets: RunTarget[];
  attachmentNames: string[];
}

export const MAX_DRAFT_BYTES = 1024 * 1024;
const FORMAT = 'llm-test/task-draft';
const VERSION = 1;
const FILE_FIELDS = [
  'format', 'version', 'title', 'description', 'systemPrompt', 'prompt',
  'temperature', 'maxTokens', 'thinkingBudgetTokens', 'reasoningEffort',
  'criteria', 'targets', 'attachmentNames',
];

function invalid(): never {
  throw new Error('Invalid task draft');
}

function checkSize(raw: string) {
  if (raw.length > MAX_DRAFT_BYTES || new TextEncoder().encode(raw).byteLength > MAX_DRAFT_BYTES) {
    throw new RangeError('Task draft exceeds 1 MiB');
  }
}

function object(value: unknown, allowed?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  if (allowed && Object.keys(value).some(key => !allowed.includes(key))) invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== 'string') invalid();
  return value;
}

function list(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) invalid();
  return value;
}

function numberInRange(value: unknown, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max ||
      (integer && !Number.isSafeInteger(value))) invalid();
  return value;
}

function displayName(value: unknown): string {
  const name = text(value);
  // Metadata only, but don't accept paths, reserved names, or invisible directional controls.
  if (!name || /[/\\:"<>|?*\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(name) ||
      /[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) invalid();
  return name;
}

function projectDraft(value: unknown, fromFile: boolean): TaskDraft {
  const source = object(value, fromFile ? FILE_FIELDS : undefined);
  if (fromFile && (source.format !== FORMAT || source.version !== VERSION)) invalid();

  const targets: RunTarget[] = [];
  for (const entry of list(source.targets, 8)) {
    const row = object(entry, fromFile ? ['providerId', 'providerName', 'modelId', 'reasoningEffort'] : undefined);
    const providerId = text(row.providerId);
    const modelId = text(row.modelId);
    const reasoningEffort = row.reasoningEffort;
    if (!providerId.trim() || !modelId.trim() ||
        targets.some(target => target.providerId === providerId && target.modelId === modelId)) invalid();
    if (reasoningEffort !== undefined && reasoningEffort !== 'low' &&
        reasoningEffort !== 'medium' && reasoningEffort !== 'high') invalid();
    targets.push({
      providerId, providerName: text(row.providerName), modelId,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    });
  }

  // Free text is copied as-is. This is a field allowlist, not content redaction.
  const draft: TaskDraft = {
    title: text(source.title),
    description: text(source.description),
    systemPrompt: text(source.systemPrompt),
    prompt: text(source.prompt),
    criteria: Array.from(list(source.criteria, 8), entry => {
      const { kind, text: criterionText } = object(entry, fromFile ? ['kind', 'text'] : undefined);
      if (kind !== 'required' && kind !== 'quality') invalid();
      return { kind, text: text(criterionText) };
    }),
    targets,
    attachmentNames: Array.from(list(source.attachmentNames, 128), displayName),
  };

  // Empty form controls can emit null or an empty effort selection; omit these on disk.
  const optional = (field: unknown) => fromFile ? field : (field ?? undefined);
  const temperature = optional(source.temperature);
  const maxTokens = optional(source.maxTokens);
  const budget = optional(source.thinkingBudgetTokens);
  const effort = optional(source.reasoningEffort);
  if (temperature !== undefined) draft.temperature = numberInRange(temperature, 0, 2);
  if (maxTokens !== undefined) draft.maxTokens = numberInRange(maxTokens, 1, 128000, true);
  if (budget !== undefined) draft.thinkingBudgetTokens = numberInRange(budget, 1024, Number.MAX_SAFE_INTEGER, true);
  if (effort !== undefined && (fromFile || effort !== '')) {
    if (effort !== 'low' && effort !== 'medium' && effort !== 'high') invalid();
    draft.reasoningEffort = effort;
  }
  return draft;
}

export function encodeTaskDraft(draft: TaskDraft): string {
  const raw = JSON.stringify({ format: FORMAT, version: VERSION, ...projectDraft(draft, false) }, null, 2);
  checkSize(raw);
  return raw;
}

export function decodeTaskDraft(raw: string): TaskDraft {
  if (typeof raw !== 'string') invalid();
  checkSize(raw);
  if (/\p{Cs}/u.test(raw)) invalid();
  return projectDraft(JSON.parse(raw), true);
}
