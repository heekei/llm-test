import { readFileTool, writeFileTool } from './builtin-tools';

const workspaceDir = '/workspace';

describe.each([
  { name: 'read_file', tool: readFileTool, targetPrefix: 'cat' },
  { name: 'write_file', tool: writeFileTool, targetPrefix: 'cat >' },
])('$name path handling', ({ tool, targetPrefix }) => {
  it.each(['', '/workspace/'])(
    'keeps the two filenames distinct with prefix %j',
    (prefix) => {
      const commands = ['report..final.txt', 'reportfinal.txt'].map((name) =>
        tool.toCommand(
          { path: `${prefix}reports/${name}`, content: 'sample' },
          workspaceDir,
        ),
      );

      expect(commands).toEqual([
        expect.stringContaining(
          `${targetPrefix} '/workspace/reports/report..final.txt'`,
        ),
        expect.stringContaining(
          `${targetPrefix} '/workspace/reports/reportfinal.txt'`,
        ),
      ]);
    },
  );

  it.each([
    'notes/../report.txt',
    '/workspace/notes/../report.txt',
    'notes/drafts/..',
  ])('rejects a parent-directory component in %j', (path) => {
    expect(() =>
      tool.toCommand({ path, content: 'sample' }, workspaceDir),
    ).toThrow(/parent directory/i);
  });

  it('keeps shell quoting for filenames with a space and an apostrophe', () => {
    const command = tool.toCommand(
      { path: "reports/editor's draft.txt", content: 'sample' },
      workspaceDir,
    );

    expect(command).toContain(
      `${targetPrefix} '/workspace/reports/editor'\\''s draft.txt'`,
    );
  });
});
