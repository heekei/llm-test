import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { CreateTaskDto, UpdateTaskDto } from './dto/task.dto';
import { TasksController } from './tasks.controller';

jest.mock('@nestjs/platform-express', () => ({
  FileInterceptor: jest.fn(() => class TestInterceptor {}),
}));
jest.mock('multer', () => ({ diskStorage: jest.fn() }));

const options = jest.mocked(FileInterceptor).mock.calls[0][1]!;

describe('上传附件文件名', () => {
  const filter = options.fileFilter!;

  it('在写文件前拒绝不安全的原始文件名', () => {
    const callback = jest.fn();
    filter(
      {},
      { originalname: 'notes:2026.txt' } as Express.Multer.File,
      callback,
    );
    expect(callback).toHaveBeenCalledWith(
      expect.any(BadRequestException),
      false,
    );
  });

  it('解析浏览器的 UTF-8 multipart 中文文件名且保留显示名', async () => {
    const multer = jest.requireActual<typeof import('multer')>('multer');
    const originalName = '合同清单.txt';
    const boundary = 'filename-fixture';
    const body = Buffer.from(
      [
        `--${boundary}`,
        `Content-Disposition: form-data; name="file"; filename="${originalName}"`,
        'Content-Type: text/plain',
        '',
        'fixture',
        `--${boundary}--`,
        '',
      ].join('\r\n'),
    );
    const request = Object.assign(Readable.from([body]), {
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(body.length),
      },
    }) as unknown as Request;
    const parse = multer({
      ...options,
      storage: multer.memoryStorage(),
    } as Parameters<typeof multer>[0]).single('file');
    await new Promise<void>((resolve, reject) => {
      parse(request, {} as Response, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    const controller = new TasksController({} as never);
    expect(controller.uploadAttachment(request.file!).originalName).toBe(
      originalName,
    );
  });
});

const pipe = new ValidationPipe({ transform: true, whitelist: true });

describe.each([
  ['创建', CreateTaskDto],
  ['编辑', UpdateTaskDto],
] as const)('%s任务的附件工作区文件名', (_, metatype) => {
  const validate = (names: string[]) =>
    pipe.transform(
      {
        title: '任务',
        prompt: '读取附件',
        attachmentFiles: names.map((originalName, i) => ({
          filename: `upload-${i}.txt`,
          originalName,
          mimeType: 'text/plain',
        })),
      },
      { type: 'body', metatype },
    );

  it.each([
    ['相同', ['notes.txt', 'notes.txt']],
    ['大小写不同', ['notes.txt', 'NOTES.txt']],
    ['规范等价', ['Café.txt', 'Café.txt']],
  ])('拒绝%s的同名附件并提示重命名', async (_, names) => {
    await expect(validate(names)).rejects.toMatchObject({
      response: { message: [expect.stringContaining('请先重命名')] },
    });
  });

  it('允许工作区文件名不同的附件', async () => {
    const names = ['Café.txt', 'Cafe.txt'];
    const result = await validate(names);
    expect(
      result.attachmentFiles.map(
        (file: { originalName: string }) => file.originalName,
      ),
    ).toEqual(names);
  });
});
