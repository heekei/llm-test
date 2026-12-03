import { IsObject, Matches, ValidateBy, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

const MAX_RUN_TARGETS = 8;
export const RUN_TARGET_BATCH_ERROR = `Expected between 1 and ${MAX_RUN_TARGETS} unique run targets`;

export function isValidRunTargetBatch(targets: unknown): boolean {
  return (
    Array.isArray(targets) &&
    targets.length > 0 &&
    targets.length <= MAX_RUN_TARGETS &&
    new Set(
      targets.map((target) =>
        JSON.stringify([target?.providerId, target?.modelId]),
      ),
    ).size === targets.length
  );
}

export class RunTargetDto {
  @Matches(/\S/)
  providerId: string;

  @Matches(/\S/)
  modelId: string;
}

export class RunTaskDto {
  @ValidateBy({
    name: 'runTargetBatch',
    validator: {
      validate: isValidRunTargetBatch,
      defaultMessage: () => RUN_TARGET_BATCH_ERROR,
    },
  })
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => RunTargetDto)
  targets: RunTargetDto[];
}
