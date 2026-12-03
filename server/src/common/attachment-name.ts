// 文件名必须在 POSIX 和 Windows 上都只表示一个普通的路径分量。
export const ATTACHMENT_NAME =
  /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))(?!.*[. ]$)[^/\\:"<>|?*\p{Cc}]+$/iu;

export const DUPLICATE_ATTACHMENT_NAME_MESSAGE =
  '附件文件名重复，请先重命名再添加';

export function hasUniqueAttachmentNames(files: unknown): boolean {
  if (!Array.isArray(files)) return true;
  const names = new Set<string>();
  for (const file of files) {
    const name: unknown = file?.originalName;
    if (typeof name !== 'string') continue;
    const key = name.normalize('NFC').toLowerCase();
    if (names.has(key)) return false;
    names.add(key);
  }
  return true;
}
