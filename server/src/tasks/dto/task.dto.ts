import {
  IsString,
  IsOptional,
  IsNumber,
  Min,
  Max,
  IsArray,
  IsObject,
  ValidateNested,
  IsIn,
  ArrayMaxSize,
  ArrayUnique,
  Length,
  Matches,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import {
  ATTACHMENT_NAME,
  DUPLICATE_ATTACHMENT_NAME_MESSAGE,
  hasUniqueAttachmentNames,
} from '../../common/attachment-name';
import { Transform, Type } from 'class-transformer';
import { REASONING_EFFORTS, type ReasoningEffort } from '../../common/reasoning-effort';

const uniqueAttachmentNames = {
  name: 'uniqueAttachmentNames',
  validator: {
    validate: hasUniqueAttachmentNames,
    defaultMessage: () => DUPLICATE_ATTACHMENT_NAME_MESSAGE,
  },
};

export class CriterionInput {
  @IsIn(['required', 'quality'])
  kind: 'required' | 'quality';

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 200)
  text: string;
}

export class DefaultTargetInput {
  @IsString()
  providerId: string;

  @IsString()
  providerName: string;

  @IsString()
  modelId: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsIn(REASONING_EFFORTS)
  reasoningEffort?: ReasoningEffort;
}

export class CreateTaskDto {
  @ValidateIf((_, value) => value !== undefined)
  @Matches(/^[0-9a-f]{32}$/, {
    message: 'requestId 必须是 32 位小写十六进制字符串',
  })
  requestId?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(8)
  @ArrayUnique((item: CriterionInput) => item?.text)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => CriterionInput)
  criteria?: CriterionInput[];

  @IsString()
  title: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  systemPrompt?: string;

  @IsString()
  prompt: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(2)
  temperature?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  maxTokens?: number;

  @IsOptional()
  @IsNumber()
  @Min(1024)
  thinkingBudgetTokens?: number;

  @IsOptional()
  @IsString()
  reasoningEffort?: string;

  @IsOptional()
  @IsString()
  @IsIn(['simple', 'agentic'])
  mode?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tools?: string[];

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(100)
  maxIterations?: number;

  @IsOptional()
  @IsNumber()
  @Min(10)
  @Max(3600)
  agentTimeoutSec?: number;

  @IsOptional()
  @IsString()
  dockerImage?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DefaultTargetInput)
  defaultTargets?: DefaultTargetInput[];

  @IsOptional()
  @IsArray()
  @ValidateBy(uniqueAttachmentNames)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => AttachmentFileInput)
  attachmentFiles?: AttachmentFileInput[];
}

export class AttachmentFileInput {
  @Matches(ATTACHMENT_NAME)
  filename: string;

  @Matches(ATTACHMENT_NAME)
  originalName: string;

  @IsString()
  mimeType: string;
}

export class UpdateTaskDto {
  @IsOptional()
  @IsArray()
  @ValidateBy(uniqueAttachmentNames)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => AttachmentFileInput)
  attachmentFiles?: AttachmentFileInput[];
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(8)
  @ArrayUnique((item: CriterionInput) => item?.text)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => CriterionInput)
  criteria?: CriterionInput[];

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  systemPrompt?: string;

  @IsOptional()
  @IsString()
  prompt?: string;

  @IsOptional()
  @IsNumber()
  temperature?: number;

  @IsOptional()
  @IsNumber()
  maxTokens?: number;

  @IsOptional()
  @IsNumber()
  thinkingBudgetTokens?: number;

  @IsOptional()
  @IsString()
  reasoningEffort?: string;

  @IsOptional()
  @IsString()
  @IsIn(['simple', 'agentic'])
  mode?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tools?: string[];

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(100)
  maxIterations?: number;

  @IsOptional()
  @IsNumber()
  @Min(10)
  @Max(3600)
  agentTimeoutSec?: number;

  @IsOptional()
  @IsString()
  dockerImage?: string;
}
