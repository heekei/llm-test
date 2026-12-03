import { ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { crc32 } from 'node:zlib';
import type { JudgeFile } from '../llm/adapters/adapter.interface';
import { ATTACHMENT_NAME } from './attachment-name';
import type { RunInputSnapshot } from './run-input-snapshot';

export type AttachmentRef = {
  filename: string;
  originalName: string;
  mimeType: string;
  sha256?: string;
};

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const JUDGE_BYTES = 64 * 1024;
const UPLOAD_LIMIT_MESSAGE = '原始附件超过 5 MiB，无法核实完整内容';
const JUDGE_TOTAL_LIMIT_MESSAGE =
  '裁判参考附件原件合计不能超过 5 MiB，不能截断后评分';
const JUDGE_TEXT_LIMIT_MESSAGE =
  '裁判参考附件正文合计不能超过 64 KiB，不能截断后评分';
export const TEXT_EXTENSIONS = new Set(
  'txt md csv json js ts jsx tsx py java c cpp h rs go rb php html css xml yaml yml toml ini cfg log sql sh bat'
    .split(' ')
    .map((ext) => `.${ext}`),
);

export function attachmentDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function readUpload(
  file: AttachmentRef,
  maxBytes = MAX_UPLOAD_BYTES,
  limitMessage = UPLOAD_LIMIT_MESSAGE,
): Promise<Buffer> {
  if (
    !ATTACHMENT_NAME.test(file.filename) ||
    !ATTACHMENT_NAME.test(file.originalName)
  ) {
    throw new ConflictException('原始附件文件名无效，无法核实附件');
  }
  const root = join(process.cwd(), 'uploads');
  try {
    if (!(await lstat(root)).isDirectory()) throw new Error();
    const path = join(root, file.filename);
    const listed = await lstat(path);
    if (!listed.isFile() || listed.nlink !== 1) throw new Error();
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== listed.dev ||
        stat.ino !== listed.ino
      )
        throw new Error();
      if (stat.size > maxBytes) throw new ConflictException(limitMessage);
      // 多读一个字节以检测读取期间的增长，不按变化后的文件大小继续分配。
      const buffer = Buffer.alloc(stat.size + 1);
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await handle.read(
          buffer,
          used,
          buffer.length - used,
          used,
        );
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used !== stat.size) throw new Error();
      return buffer.subarray(0, used);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof ConflictException) throw error;
    throw new ConflictException(
      '无法读取原始附件，请检查本地上传文件是否存在且未变更',
    );
  }
}

async function verifiedBytes(
  file: AttachmentRef,
  maxBytes?: number,
  limitMessage?: string,
) {
  if (!file.sha256)
    throw new ConflictException('该运行未保存原始附件指纹，无法核实附件内容');
  const bytes = await readUpload(file, maxBytes, limitMessage);
  if (attachmentDigest(bytes) !== file.sha256)
    throw new ConflictException('本地附件已变更，不能用其他版本代替原件');
  return bytes;
}

export async function stageRunAttachments(
  files: AttachmentRef[],
  workspace: string,
  signal: AbortSignal,
) {
  for (const file of files) {
    signal.throwIfAborted();
    const bytes = await verifiedBytes(file);
    signal.throwIfAborted();
    await writeFile(join(workspace, file.originalName), bytes, {
      flag: 'wx',
      signal,
    });
  }
  return files.map((file) => file.originalName);
}

const BINARY_MEDIA_TYPES = new Map<string, JudgeFile['mediaType']>([
  ['.pdf', 'application/pdf'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
]);
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

function rejectAnimated(): never {
  throw new ConflictException('动画或多画面附件不能作为静态原件发送给裁判');
}

// 只检查文件容器，不解码内容，也不保证裁判能解析每一页或每个像素。
function isPdf(bytes: Buffer): boolean {
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]$/u.test(bytes.toString('latin1', 0, 9)))
    return false;
  const tail = bytes.subarray(-1024);
  const trailer =
    /[\r\n]startxref[ \t]*[\r\n]+[ \t]*(\d+)[ \t]*[\r\n]+%%EOF[ \t\f\r\n]*$/u.exec(
      tail.toString('latin1'),
    );
  if (!trailer) return false;
  const xref = Number(trailer[1]);
  return (
    xref >= 9 &&
    xref < bytes.length - tail.length + trailer.index &&
    /^(?:xref[ \t\r\n]|\d+[ \t]+\d+[ \t]+obj\b)/u.test(
      bytes.toString('latin1', xref, xref + 64),
    )
  );
}

function isStaticPng(bytes: Buffer): boolean {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let hasImage = false;
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 12 + size;
    if (end > bytes.length) return false;
    const kind = bytes.toString('latin1', offset + 4, offset + 8);
    if (
      offset === 8 &&
      (kind !== 'IHDR' ||
        size !== 13 ||
        !bytes.readUInt32BE(16) ||
        !bytes.readUInt32BE(20))
    )
      return false;
    if (
      crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)
    )
      return false;
    if (kind === 'acTL' || kind === 'fcTL' || kind === 'fdAT') rejectAnimated();
    if (kind === 'IDAT' && size > 0) hasImage = true;
    if (kind === 'IEND') return hasImage && size === 0 && end === bytes.length;
    offset = end;
  }
  return false;
}

function isJpeg(bytes: Buffer): boolean {
  const end = bytes.length - 2;
  if (
    end < 2 ||
    bytes.readUInt16BE(0) !== 0xffd8 ||
    bytes.readUInt16BE(end) !== 0xffd9
  )
    return false;
  let hasFrame = false;
  for (let offset = 2; offset < end; ) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > end || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9))
      return false;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > end) return false;
    if (marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (
        size < 11 ||
        !bytes.readUInt16BE(offset + 3) ||
        !bytes.readUInt16BE(offset + 5)
      )
        return false;
      hasFrame = true;
    }
    if (marker === 0xda) return hasFrame && size >= 8 && offset + size < end;
    offset += size;
  }
  return false;
}

function gifColorTableSize(flags: number): number {
  return flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
}

function isStaticGif(bytes: Buffer): boolean {
  if (
    bytes.length < 14 ||
    !/^GIF8[79]a$/u.test(bytes.toString('latin1', 0, 6)) ||
    !bytes.readUInt16LE(6) ||
    !bytes.readUInt16LE(8)
  )
    return false;
  const globalColorTable = gifColorTableSize(bytes[10]);
  let offset = 13 + globalColorTable;
  let hasFrame = false;
  while (offset < bytes.length) {
    const kind = bytes[offset++];
    if (kind === 0x3b) return hasFrame && offset === bytes.length;
    if (kind === 0x2c) {
      if (hasFrame) rejectAnimated();
      if (
        offset + 9 > bytes.length ||
        !bytes.readUInt16LE(offset + 4) ||
        !bytes.readUInt16LE(offset + 6)
      )
        return false;
      const localColorTable = gifColorTableSize(bytes[offset + 8]);
      if (!globalColorTable && !localColorTable) return false;
      offset += 9 + localColorTable;
      const lzwCodeSize = bytes[offset++];
      if (!(lzwCodeSize >= 2 && lzwCodeSize <= 8) || !bytes[offset])
        return false;
      hasFrame = true;
    } else if (kind === 0x21) {
      if (bytes[offset++] === 0x01) rejectAnimated();
    } else {
      return false;
    }
    // 扩展和图像数据均按子块跳过，避免把负载中的标识字节误判为新帧。
    while (offset < bytes.length && bytes[offset] !== 0)
      offset += bytes[offset] + 1;
    offset++;
  }
  return false;
}

const matchFileType = {
  'application/pdf': isPdf,
  'image/png': isStaticPng,
  'image/jpeg': isJpeg,
  'image/gif': isStaticGif,
};

function judgeMediaType(file: AttachmentRef) {
  const storedExt = extname(file.filename).toLowerCase();
  const originalExt = extname(file.originalName).toLowerCase();
  const mediaType = BINARY_MEDIA_TYPES.get(storedExt);
  if (
    mediaType !== BINARY_MEDIA_TYPES.get(originalExt) ||
    (!mediaType &&
      (!TEXT_EXTENSIONS.has(storedExt) || !TEXT_EXTENSIONS.has(originalExt)))
  ) {
    throw new ConflictException(
      '附件文件名格式不匹配或不受裁判支持，不能忽略附件评分',
    );
  }
  const mime = file.mimeType.split(';', 1)[0].trim().toLowerCase();
  const conflicts = mediaType
    ? mime !== mediaType && mime !== 'application/octet-stream'
    : mime === 'application/pdf' || /^(?:image|audio|video|font)\//u.test(mime);
  if (conflicts) throw new ConflictException('附件声明的 MIME 与文件格式冲突');
  return mediaType;
}

export async function judgeAttachments(
  input: RunInputSnapshot,
  consent: boolean,
  includeNativeFiles = false,
): Promise<{
  texts: { name: string; text: string }[];
  files: JudgeFile[];
} | null> {
  if (!input.attachmentFiles?.length) return null;
  if (input.mode !== 'agentic')
    throw new ConflictException(
      '普通模式未向模型提供这些附件，不能作为原始附件评分',
    );
  if (!consent)
    throw new ConflictException(
      '须明确同意将原始附件内容发送给所选裁判后才能评分',
    );
  const attachments = input.attachmentFiles.map((file) => ({
    file,
    mediaType: judgeMediaType(file),
  }));
  if (!includeNativeFiles && attachments.some(({ mediaType }) => mediaType))
    throw new ConflictException('须明确同意将 PDF 或图片原件发送给所选裁判');

  const texts: { name: string; text: string }[] = [];
  const files: JudgeFile[] = [];
  let remainingTotal = MAX_UPLOAD_BYTES;
  let remainingText = JUDGE_BYTES;
  for (const { file, mediaType } of attachments) {
    const textLimited = !mediaType && remainingText < remainingTotal;
    const bytes = await verifiedBytes(
      file,
      textLimited ? remainingText : remainingTotal,
      textLimited ? JUDGE_TEXT_LIMIT_MESSAGE : JUDGE_TOTAL_LIMIT_MESSAGE,
    );
    remainingTotal -= bytes.length;
    if (mediaType) {
      if (!matchFileType[mediaType](bytes))
        throw new ConflictException(
          '附件实际格式不符或内容不完整，不能发送给裁判',
        );
      files.push({
        name: file.originalName,
        mediaType,
        data: bytes.toString('base64'),
      });
      continue;
    }

    // PDF 可以完全由 ASCII 构成；PNG、JPEG 和 GIF 的文件结构包含文本校验会拒绝的字节。
    if (isPdf(bytes))
      throw new ConflictException('文件实际为 PDF，不能作为文本附件发送给裁判');
    remainingText -= bytes.length;
    try {
      const text = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
      if (
        bytes.some(
          (byte) =>
            (byte < 32 && ![9, 10, 12, 13].includes(byte)) || byte === 127,
        )
      )
        throw new Error();
      texts.push({ name: file.originalName, text });
    } catch {
      throw new ConflictException(
        '附件不是有效的 UTF-8 文本，无法依据完整原文评分',
      );
    }
  }
  return { texts, files };
}
