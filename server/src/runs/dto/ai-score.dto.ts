import { IsBoolean, IsOptional, IsString } from 'class-validator';

export class AiScoreRequestDto {
  @IsString()
  judgeProviderId: string;

  @IsString()
  judgeModelId: string;

  @IsOptional()
  @IsBoolean()
  includeAttachmentContents?: boolean;

  @IsOptional()
  @IsBoolean()
  includeNativeFiles?: boolean;
}
