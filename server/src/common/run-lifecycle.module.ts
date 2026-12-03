import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { RunLifecycleService } from './run-lifecycle.service';

@Module({
  imports: [PrismaModule],
  providers: [RunLifecycleService],
  exports: [RunLifecycleService],
})
export class RunLifecycleModule {}
