import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaLibSql } from '@prisma/adapter-libsql';
import { retrySqliteBusy } from './retry-sqlite-busy';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly usesLocalSqlite: boolean;

  constructor() {
    const url = process.env.DATABASE_URL || 'file:./prisma/dev.db';
    super({ adapter: new PrismaLibSql({ url }) });
    this.usesLocalSqlite = url.startsWith('file:');
  }

  async onModuleInit() {
    await this.$connect();
    if (this.usesLocalSqlite) {
      const [row] = await retrySqliteBusy(
        () =>
          this.$queryRaw<{ journal_mode: string }[]>`PRAGMA journal_mode = WAL`,
      );
      if (row?.journal_mode !== 'wal' && row?.journal_mode !== 'memory') {
        throw new Error(
          '本地 SQLite 文件无法启用 WAL，请检查文件系统和目录写入权限',
        );
      }
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
