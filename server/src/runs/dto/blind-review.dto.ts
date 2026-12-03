import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  ArrayMaxSize,
  IsObject,
  IsIn,
  IsString,
  Length,
  Matches,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class AssessmentInput {
  @IsIn(['required', 'quality'])
  kind: 'required' | 'quality';

  @IsString()
  @Length(1, 200)
  text: string;

  @IsIn(['pass', 'fail', 'unclear'])
  a: 'pass' | 'fail' | 'unclear';

  @IsIn(['pass', 'fail', 'unclear'])
  b: 'pass' | 'fail' | 'unclear';
}

export const BLIND_REVIEW_VERDICTS = ['a', 'b', 'tie', 'neither'] as const;
export const BLIND_REVIEW_REASON_MAX_LENGTH = 1000;
export const BLIND_REVIEW_REQUEST_ID = /^[0-9a-f]{32}$/;

export class BlindReviewDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(8)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => AssessmentInput)
  assessment?: AssessmentInput[];

  @Matches(/\S/, { message: 'runAId 必须是非空字符串' })
  runAId: string;

  @Matches(/\S/, { message: 'runBId 必须是非空字符串' })
  runBId: string;

  @IsIn(BLIND_REVIEW_VERDICTS)
  verdict: (typeof BLIND_REVIEW_VERDICTS)[number];

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, BLIND_REVIEW_REASON_MAX_LENGTH)
  reason: string;

  @ValidateIf((_, value) => value !== undefined)
  @Matches(BLIND_REVIEW_REQUEST_ID, {
    message: 'requestId 必须是 32 位小写十六进制字符串',
  })
  requestId?: string;
}
