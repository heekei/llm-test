import {
  BadGatewayException,
  BadRequestException,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  Logger,
} from '@nestjs/common';
import { RunsService } from './runs.service';
import { ScoreRunDto } from './dto/score-run.dto';
import { AiScoreRequestDto } from './dto/ai-score.dto';
import { BlindReviewDto } from './dto/blind-review.dto';
import { parseHistoryPagination } from './history-page';

@Controller()
export class RunsController {
  private readonly scoring = new Map<
    string,
    { processing: true } | { processing: false; error: string }
  >();

  constructor(private readonly runsService: RunsService) {}

  @Get('runs')
  findAll(
    @Query('taskId') taskId?: string,
    @Query('providerId') providerId?: string,
    @Query('status') status?: string,
    @Query('view') view?: string,
    @Query('page') page?: unknown,
    @Query('sort') sort?: unknown,
  ) {
    if (view !== undefined && view !== 'history')
      throw new BadRequestException('不支持的运行列表视图');
    const pagination = parseHistoryPagination(view, page, sort);
    if (pagination)
      return this.runsService.findHistoryPage(
        { taskId, providerId, status },
        pagination,
      );
    return this.runsService.findAll({ taskId, providerId, status, view });
  }

  @Get('runs/:id')
  findOne(@Param('id') id: string) {
    return this.runsService.findOne(id);
  }

  @Patch('runs/:id/score')
  score(@Param('id') id: string, @Body() dto: ScoreRunDto) {
    return this.runsService.score(id, dto);
  }

  @Get('runs/:id/ai-score-status')
  async aiScoreStatus(@Param('id') id: string) {
    const status = this.scoring.get(id);
    if (status?.processing) return { runId: id, processing: true };

    const run = await this.runsService.findOne(id);
    return {
      runId: id,
      processing: false,
      aiScores: run.aiScores ?? null,
      error: status?.error,
    };
  }

  @Post('runs/:id/ai-score')
  async aiScore(@Param('id') id: string, @Body() dto: AiScoreRequestDto) {
    if (this.scoring.get(id)?.processing)
      return { runId: id, processing: true };

    const score = await this.runsService.prepareAiScore(id, dto);
    if (this.scoring.get(id)?.processing)
      return { runId: id, processing: true };

    this.scoring.set(id, { processing: true });
    void score().then(
      () => this.scoring.delete(id),
      (error: unknown) => {
        Logger.warn(`AI 评分失败：运行 ${id}`, RunsController.name);
        const failure = {
          processing: false as const,
          error:
            error instanceof BadGatewayException
              ? error.message
              : 'AI 评分失败，未保存评分',
        };
        this.scoring.set(id, failure);
        setTimeout(() => {
          if (this.scoring.get(id) === failure) this.scoring.delete(id);
        }, 60_000).unref();
      },
    );

    return { runId: id, processing: true };
  }

  @Delete('runs/:id/ai-score/:index')
  async deleteAiScore(@Param('id') id: string, @Param('index') index: string) {
    if (!/^\d+$/.test(index)) {
      throw new BadRequestException('评分索引无效');
    }
    return this.runsService.deleteAiScore(id, Number(index));
  }

  @Post('tasks/:taskId/blind-reviews')
  createBlindReview(
    @Param('taskId') taskId: string,
    @Body() dto: BlindReviewDto,
  ) {
    return this.runsService.createBlindReview(taskId, dto);
  }

  @Get('tasks/:taskId/compare')
  compare(@Param('taskId') taskId: string) {
    return this.runsService.compareByTask(taskId);
  }
}
