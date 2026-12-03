import { InternalServerErrorException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CriterionInput } from '../tasks/dto/task.dto';
import { AssessmentInput } from '../runs/dto/blind-review.dto';

function parseList<T extends CriterionInput>(
  value: string | null | undefined,
  type: new () => T,
): T[] {
  if (value == null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new InternalServerErrorException('已保存的验收数据无效');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length > 8 ||
    parsed.some((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
      const record = item as Record<string, unknown>;
      return (
        typeof record.text !== 'string' ||
        record.text !== record.text.trim() ||
        validateSync(plainToInstance(type, record)).length > 0
      );
    }) ||
    new Set(parsed.map((item: T) => item.text)).size !== parsed.length
  ) {
    throw new InternalServerErrorException('已保存的验收数据无效');
  }
  return parsed as T[];
}

export const parseCriteria = (value: string | null | undefined) =>
  parseList(value, CriterionInput);
export const parseAssessment = (value: string | null | undefined) =>
  parseList(value, AssessmentInput);
