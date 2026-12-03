import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { judgeAttachments, type AttachmentRef } from './attachment-evidence';
import type { RunInputSnapshot } from './run-input-snapshot';

function pdf(padding = 0): Buffer {
  const header = '%PDF-1.4\n';
  const catalog = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
  const pages = '2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n';
  const page =
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1 1] >>\nendobj\n';
  const prefix = header + catalog + pages + page;
  const offset = (n: number) => `${n}`.padStart(10, '0');
  const rows = [
    header.length,
    (header + catalog).length,
    (header + catalog + pages).length,
  ]
    .map((n) => `${offset(n)} 00000 n \n`)
    .join('');
  return Buffer.concat([
    Buffer.from(prefix),
    Buffer.alloc(padding, ' '),
    Buffer.from(
      `xref\n0 4\n0000000000 65535 f \n${rows}trailer\n<< /Root 1 0 R /Size 4 >>\nstartxref\n${offset(prefix.length + padding)}\n%%EOF\n`,
    ),
  ]);
}

const png = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108000000003a7e9b550000000a49444154789c636000000002000148afa4710000000049454e44ae426082',
  'hex',
);
const jpeg = Buffer.from(
  `ffd8ffdb004300${'01'.repeat(64)}ffc0000b080001000101011100ffc400260001${'00'.repeat(16)}1001${'00'.repeat(16)}ffda0008010100003f003fffd9`,
  'hex',
);
const gif = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==',
  'base64',
);

function animatedPng(): Buffer {
  const chunk = Buffer.from('000000086163544c000000020000000000000000', 'hex');
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}

function animatedGif(): Buffer {
  const frame = gif.subarray(gif.indexOf(0x2c), -1);
  return Buffer.concat([gif.subarray(0, -1), frame, gif.subarray(-1)]);
}

const snapshot: RunInputSnapshot = {
  version: 1,
  mode: 'agentic',
  prompt: '总结参考附件',
  systemPrompt: null,
  temperature: 0,
  maxTokens: 500,
  thinkingBudgetTokens: null,
  reasoningEffort: null,
  tools: [],
  maxIterations: 1,
  agentTimeoutSec: 30,
  dockerImage: null,
  attachmentFiles: null,
};

let dir: string;
let cwd: jest.SpiedFunction<typeof process.cwd>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'judge-evidence-'));
  mkdirSync(join(dir, 'uploads'));
  cwd = jest.spyOn(process, 'cwd').mockReturnValue(dir);
});

afterEach(() => {
  jest.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function upload(
  name: string,
  mimeType: string,
  bytes: Buffer,
  filename = `stored-${name}`,
): AttachmentRef {
  writeFileSync(join(dir, 'uploads', filename), bytes);
  return {
    filename,
    originalName: name,
    mimeType,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function evidence(...attachmentFiles: AttachmentRef[]) {
  return judgeAttachments({ ...snapshot, attachmentFiles }, true, true);
}

const formats = [
  ['书页.pdf', 'application/pdf', pdf(), undefined],
  ['图像.PNG', 'image/png', png, undefined],
  ['照片.JPEG', 'image/jpeg', jpeg, 'stored-photo.jpg'],
  ['标记.gif', 'image/gif', gif, undefined],
] as const;

it.each(formats)(
  '%s 返回完整原件、规范 MIME 和原始文件名',
  async (name, type, bytes, filename) => {
    const file = upload(name, 'application/octet-stream', bytes, filename);
    await expect(evidence(file)).resolves.toEqual({
      texts: [],
      files: [{ name, mediaType: type, data: bytes.toString('base64') }],
    });
  },
);

it('混合附件保持完整的 Base64 原件和未经截断的 UTF-8 正文', async () => {
  const text = String.fromCharCode(0xfeff) + '附件原文\r\n  \t';
  await expect(
    evidence(
      upload('见证.txt', 'text/plain', Buffer.from(text)),
      upload('图像.png', 'image/png', png),
    ),
  ).resolves.toEqual({
    texts: [{ name: '见证.txt', text }],
    files: [
      {
        name: '图像.png',
        mediaType: 'image/png',
        data: png.toString('base64'),
      },
    ],
  });
});

it('文本、PDF 和图片共同计入 5 MiB 原始字节限额', async () => {
  const max = 5 * 1024 * 1024;
  const text = Buffer.alloc(1024, 'A');
  const padding = max - text.length - png.length - pdf().length;
  const attachments = [
    upload('文.txt', 'text/plain', text),
    upload('图.png', 'image/png', png),
  ];
  const within = upload('参考.pdf', 'application/pdf', pdf(padding));
  await expect(evidence(within, ...attachments)).resolves.toMatchObject({
    texts: [{ name: '文.txt', text: text.toString() }],
    files: [{ name: '参考.pdf' }, { name: '图.png' }],
  });
  const oversized = upload('参考.pdf', 'application/pdf', pdf(padding + 1));
  await expect(evidence(oversized, ...attachments)).rejects.toThrow(
    /合计.*5 MiB/,
  );
  await expect(
    evidence(oversized, ...attachments.toReversed()),
  ).rejects.toThrow(/合计.*5 MiB/);
});

it('混合附件中的文本仍保留独立的 64 KiB 正文限额', async () => {
  const text = Buffer.alloc(32 * 1024, 'T');
  const attachments = [
    upload('文档.pdf', 'application/pdf', pdf()),
    upload('前半.txt', 'text/plain', text),
  ];
  await expect(
    evidence(...attachments, upload('后半.txt', 'text/plain', text)),
  ).resolves.toMatchObject({
    texts: [{ name: '前半.txt' }, { name: '后半.txt' }],
  });
  await expect(
    evidence(
      ...attachments,
      upload('后半.txt', 'text/plain', Buffer.concat([text, Buffer.from('T')])),
    ),
  ).rejects.toThrow(/64 KiB/);
});

it('拒绝存储名和原名指向不同的文件格式', async () => {
  await expect(
    evidence(upload('照片.jpg', 'image/jpeg', jpeg, 'stored.png')),
  ).rejects.toThrow(/文件名.*格式/);
});

it.each([
  ['图.png', 'image/jpeg', png],
  ['页.pdf', 'text/plain', pdf()],
  ['文本.txt', 'image/png', Buffer.from('仍是文字')],
] as const)('拒绝声明 MIME 与 %s 的格式冲突', async (name, mime, bytes) => {
  await expect(evidence(upload(name, mime, bytes))).rejects.toThrow(/MIME/);
});

it.each(formats)(
  '%s 缺少结尾标识时整次拒绝而不是只提供混合列表中的有效附件',
  async (name, type, bytes) => {
    const valid = upload(
      '参考.txt',
      'text/plain',
      Buffer.from('不会被单独送评'),
    );
    await expect(
      evidence(valid, upload(name, type, bytes.subarray(0, -4))),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/格式.*不完整/),
    });
  },
);

it('拒绝将改名成文本的 ASCII PDF 送评，而不是退化为文本评分', async () => {
  const attachmentFiles = [
    upload('参考.txt', 'text/plain', Buffer.from('正文')),
    upload('改名.txt', 'text/plain', pdf()),
  ];
  await expect(
    judgeAttachments({ ...snapshot, attachmentFiles }, true),
  ).rejects.toMatchObject({
    status: 409,
    message: expect.stringMatching(/文件.*PDF.*文本/),
  });
});

it('普通解释 PDF 文件头和结尾的文本可以送评', async () => {
  const text = '%PDF-1.4\n以上是文件头示例，PDF 文件末尾应包含 %%EOF。\n';
  const file = upload('说明.txt', 'text/plain', Buffer.from(text));
  await expect(
    judgeAttachments({ ...snapshot, attachmentFiles: [file] }, true),
  ).resolves.toEqual({ texts: [{ name: '说明.txt', text }], files: [] });
});

it('不把 PDF 的实际字节当作声明的 PNG 返回', async () => {
  const invalid = upload('扫描.png', 'image/png', pdf());
  await expect(evidence(invalid)).rejects.toThrow(/格式.*不完整/);
});

it.each([
  ['帧.gif', 'image/gif', animatedGif()],
  ['帧.png', 'image/png', animatedPng()],
] as const)('拒绝可能被裁判静默丢帧的 %s', async (name, type, bytes) => {
  await expect(evidence(upload(name, type, bytes))).rejects.toThrow(/动画/);
});

it('不把藏在 GIF 注释中的标识字节误判成新帧', async () => {
  const comment = Buffer.from([0x21, 0xfe, 0x03, 0x2c, 0x3b, 0x21, 0x00]);
  const bytes = Buffer.concat([gif.subarray(0, -1), comment, gif.subarray(-1)]);
  await expect(
    evidence(upload('注释.gif', 'image/gif', bytes)),
  ).resolves.toMatchObject({
    files: [{ data: bytes.toString('base64') }],
  });
});

it('校验二进制附件有快照指纹且与当前原件字节一致', async () => {
  const file = upload('图.png', 'image/png', png);
  await expect(evidence({ ...file, sha256: undefined })).rejects.toThrow(
    /未保存原始附件指纹/,
  );
  await expect(evidence({ ...file, sha256: 'a'.repeat(64) })).rejects.toThrow(
    /本地附件已变更/,
  );
});

it('旧客户端只同意发送文本时，不读取混合列表中的任何文件', async () => {
  const attachmentFiles = [
    upload('参考.txt', 'text/plain', Buffer.from('正文')),
    upload('图.png', 'image/png', png),
  ];
  await expect(
    judgeAttachments({ ...snapshot, attachmentFiles }, true),
  ).rejects.toThrow(/同意.*原件/);
  expect(cwd).not.toHaveBeenCalled();
});

it('普通模式及未同意评分时不尝试读本地文件，无附件则无需同意', async () => {
  const file = upload('图.png', 'image/png', png);
  await expect(judgeAttachments(snapshot, false)).resolves.toBeNull();
  await expect(
    judgeAttachments({ ...snapshot, attachmentFiles: [file] }, false),
  ).rejects.toThrow(/明确同意/);
  await expect(
    judgeAttachments(
      { ...snapshot, mode: 'simple', attachmentFiles: [file] },
      true,
    ),
  ).rejects.toThrow(/普通模式/);
  expect(cwd).not.toHaveBeenCalled();
});
