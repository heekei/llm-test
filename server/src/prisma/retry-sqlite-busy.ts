import { Prisma } from '@prisma/client';
import { setTimeout as delay } from 'node:timers/promises';

// 仅重试已确认的 SQLite 锁冲突；调用方必须保证不会重复产生记录或外部副作用。
export async function retrySqliteBusy<T>(
  query: () => PromiseLike<T>,
): Promise<T> {
  for (let wait = 10; ; wait *= 2) {
    try {
      return await query();
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error;
      const driver = error.meta?.driverAdapterError as
        | { cause?: { originalCode?: string } }
        | undefined;
      const code = Number(driver?.cause?.originalCode);
      if ((code & 0xff) !== 5 || wait > 160) throw error;
      await delay(wait);
    }
  }
}
