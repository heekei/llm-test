import { Prisma } from '@prisma/client';
import { retrySqliteBusy } from './retry-sqlite-busy';

function dbError(code: string, originalCode?: string) {
  return new Prisma.PrismaClientKnownRequestError('数据库操作失败', {
    code,
    clientVersion: Prisma.prismaVersion.client,
    meta: { driverAdapterError: { cause: { originalCode } } },
  });
}

it.each(['P1008', 'P2010'])(
  '遇到已确认的 SQLITE_BUSY 时重试 %s',
  async (code) => {
    const read = jest
      .fn()
      .mockRejectedValueOnce(dbError(code, '5'))
      .mockResolvedValue('saved');
    await expect(retrySqliteBusy(read)).resolves.toBe('saved');
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it.each([dbError('P1008'), dbError('P2002', '2067'), dbError('SQLITE_BUSY')])(
  '不重试无驱动锁证据的错误或约束冲突',
  async (error) => {
    const write = jest.fn().mockRejectedValue(error);
    await expect(retrySqliteBusy(write)).rejects.toBe(error);
    expect(write).toHaveBeenCalledTimes(1);
  },
);

it('持续持锁时有限次尝试后返回原始错误', async () => {
  const error = dbError('P2010', '5');
  const write = jest.fn().mockRejectedValue(error);
  await expect(retrySqliteBusy(write)).rejects.toBe(error);
  expect(write).toHaveBeenCalledTimes(6);
});
