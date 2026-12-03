import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { parseRunData } from '../common/run-view';
import type { PrismaService } from '../prisma/prisma.service';

const PAGE_SIZE = 25;
const duration = Prisma.sql`CASE WHEN completedMs >= startedMs THEN completedMs - startedMs END`;
// SQLite NOCASE 仅折叠 ASCII 大小写；NULL 默认升序在前、降序在后。
const orderBy = {
  task: Prisma.sql`taskTitle COLLATE NOCASE ASC`,
  '-task': Prisma.sql`taskTitle COLLATE NOCASE DESC`,
  score: Prisma.sql`r.score ASC`,
  '-score': Prisma.sql`r.score DESC`,
  duration: Prisma.sql`${duration} ASC`,
  '-duration': Prisma.sql`${duration} DESC`,
  created: Prisma.sql`createdMs ASC`,
  '-created': Prisma.sql`createdMs DESC`,
};

type HistorySort = keyof typeof orderBy;
export type HistoryPagination = { page: number; sort: HistorySort };
export type HistoryFilters = {
  taskId?: string;
  providerId?: string;
  status?: string;
};

export function parseHistoryPagination(
  view: string | undefined,
  rawPage: unknown,
  rawSort: unknown,
): HistoryPagination | undefined {
  if (rawPage === undefined) {
    if (rawSort !== undefined) throw new BadRequestException('排序需要分页');
    return;
  }
  if (view !== 'history') throw new BadRequestException('仅历史视图支持分页');
  if (
    typeof rawPage !== 'string' ||
    !/^[1-9][0-9]{0,9}$/u.test(rawPage) ||
    Number(rawPage) > 2147483647
  ) {
    throw new BadRequestException('页码必须是 1 到 2147483647 的十进制整数');
  }
  const sort = rawSort === undefined ? '-created' : rawSort;
  if (typeof sort !== 'string' || !Object.hasOwn(orderBy, sort))
    throw new BadRequestException('不支持的历史排序');
  return { page: Number(rawPage), sort: sort as HistorySort };
}

function epochMs(column: Prisma.Sql) {
  // 旧库可能混存毫秒值和日期文本；不将 SQLite 的 'now' 当作历史时间。
  return Prisma.sql`CASE
    WHEN typeof(${column}) = 'text' AND ${column} GLOB '????-??-??*'
      THEN CAST(ROUND(unixepoch(${column}, 'subsec') * 1000) AS INTEGER)
    WHEN typeof(${column}) IN ('integer', 'real')
      AND ${column} BETWEEN -8640000000000000 AND 8640000000000000
      THEN CAST(${column} AS INTEGER)
  END`;
}

type Epoch = number | bigint | null;
type HistoryRow = {
  id: string;
  taskId: string;
  taskTitle: string;
  providerId: string | null;
  providerName: string | null;
  modelId: string;
  status: string;
  score: number | null;
  inputSnapshot: string | null;
  startedMs: Epoch;
  completedMs: Epoch;
  createdMs: Epoch;
};

const date = (value: Epoch) =>
  value === null ? null : new Date(Number(value));

export async function queryHistoryPage(
  prisma: PrismaService,
  { taskId, providerId, status }: HistoryFilters,
  { page, sort }: HistoryPagination,
) {
  const filters: Prisma.Sql[] = [];
  if (taskId) filters.push(Prisma.sql`r.taskId = ${taskId}`);
  if (providerId) filters.push(Prisma.sql`r.providerId = ${providerId}`);
  if (status) filters.push(Prisma.sql`r.status = ${status}`);
  const where = filters.length
    ? Prisma.sql`WHERE ${Prisma.join(filters, ' AND ')}`
    : Prisma.empty;

  const rows = await prisma.$queryRaw<HistoryRow[]>(Prisma.sql`
    SELECT r.id, r.taskId, r.modelId, r.status, r.score, r.inputSnapshot,
           t.title AS taskTitle, p.id AS providerId, p.name AS providerName,
           ${epochMs(Prisma.sql`r.startedAt`)} AS startedMs,
           ${epochMs(Prisma.sql`r.completedAt`)} AS completedMs,
           ${epochMs(Prisma.sql`r.createdAt`)} AS createdMs
    FROM TaskRun AS r
    JOIN Task AS t ON t.id = r.taskId
    LEFT JOIN Provider AS p ON p.id = r.providerId
    ${where}
    ORDER BY ${orderBy[sort]}, createdMs DESC, r.id ASC
    LIMIT ${PAGE_SIZE + 1} OFFSET ${(page - 1) * PAGE_SIZE}
  `);
  const items = rows.slice(0, PAGE_SIZE).map((row) => {
    const {
      taskTitle,
      providerId,
      providerName,
      startedMs,
      completedMs,
      createdMs,
      ...run
    } = row;
    return parseRunData({
      ...run,
      task: { id: run.taskId, title: taskTitle },
      provider:
        providerId === null ? null : { id: providerId, name: providerName },
      startedAt: date(startedMs),
      completedAt: date(completedMs),
      createdAt: date(createdMs),
    });
  });
  return { items, page, pageSize: PAGE_SIZE, hasNext: rows.length > PAGE_SIZE };
}
