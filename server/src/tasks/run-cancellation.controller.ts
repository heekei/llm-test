import { Controller, HttpCode, Param, Post } from '@nestjs/common';
import { RunLifecycleService } from '../common/run-lifecycle.service';

@Controller('runs')
export class RunCancellationController {
  constructor(private readonly lifecycle: RunLifecycleService) {}

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string) {
    return this.lifecycle.cancel(id);
  }
}
