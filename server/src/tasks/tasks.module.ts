import { Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';
import { LlmModule } from '../llm/llm.module';
import { EncryptionService } from '../common/encryption.service';
import { AgentModule } from '../agent/agent.module';
import { RunLifecycleModule } from '../common/run-lifecycle.module';
import { RunCancellationController } from './run-cancellation.controller';

@Module({
  imports: [
    LlmModule,
    AgentModule,
    RunLifecycleModule,
    MulterModule.register({
      dest: './uploads',
    }),
  ],
  controllers: [TasksController, RunCancellationController],
  providers: [TasksService, EncryptionService],
})
export class TasksModule {}
