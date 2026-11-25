/**
 * `core/terminal.ts` 的单元测试。
 *
 * 只测纯函数（编码、解码、命令构造、profile 判定、外部脚本内容），
 * 不启动真实终端，也不依赖具体 shell 的行为。
 */

import { strict as assert } from 'assert';
import { test } from 'node:test';

import {
  EXTERNAL_CONSOLE_TITLE,
  createExternalScript,
  createRunnerCommand,
  decodeExecutionRequest,
  encodeExecutionRequest,
  shellKindFromProfile,
  startExternalConsole,
} from '../core/terminal';
import type { ExecutionRequest } from '../core/terminal';

/** 一个包含空格、中文、引号与 shell 元字符的"恶劣"请求。 */
function createTrickyRequest(): ExecutionRequest {
  return {
    executable: 'C:\\Program Files\\我的 工具\\a&b\\run.exe',
    args: ['--input', 'a b.txt', '中文 参数', '"quoted"', '$HOME', '100%'],
    cwd: 'C:\\Program Files\\工作 目录\\sub dir',
    stdinPath: 'C:\\Program Files\\工作 目录\\input 文件.txt',
    env: { CP_RUNNER_TEST: '中文 value' },
  };
}

/** base64url 只允许这些字符，命令行里无需再转义。 */
const BASE64URL_ONLY = /^[A-Za-z0-9_-]+$/;

test('encodeExecutionRequest 输出纯 base64url 字符', () => {
  const encoded = encodeExecutionRequest(createTrickyRequest());
  assert.match(encoded, BASE64URL_ONLY);
  // 不能出现 base64 标准表的 + / =，否则在命令行/URL 语境要额外转义。
  assert.ok(!encoded.includes('+'));
  assert.ok(!encoded.includes('/'));
  assert.ok(!encoded.includes('='));
});

test('encode/decode 往返保留中文路径与全部字段', () => {
  const request = createTrickyRequest();
  const decoded = decodeExecutionRequest(encodeExecutionRequest(request));
  assert.deepEqual(decoded, request);
});

test('encode/decode 支持空 stdinPath（没有输入文件）', () => {
  const request: ExecutionRequest = {
    executable: 'node',
    args: [],
    cwd: '/tmp',
    stdinPath: '',
  };
  const decoded = decodeExecutionRequest(encodeExecutionRequest(request));
  assert.equal(decoded.stdinPath, '');
  assert.deepEqual(decoded.args, []);
  assert.equal(decoded.env, undefined);
});

test('encode/decode 支持空 args 与空 env 对象', () => {
  const request: ExecutionRequest = {
    executable: 'node',
    args: [],
    cwd: '/tmp',
    stdinPath: '/tmp/in.txt',
    env: {},
  };
  const decoded = decodeExecutionRequest(encodeExecutionRequest(request));
  assert.deepEqual(decoded, request);
});

test('encode 在省略 env 时不会写出 undefined 字段', () => {
  const encoded = encodeExecutionRequest({
    executable: 'node',
    args: ['-v'],
    cwd: '/tmp',
    stdinPath: '/tmp/in.txt',
  });
  const raw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
  assert.ok(!('env' in raw));
});

test('decodeExecutionRequest 拒绝空负载', () => {
  assert.throws(() => decodeExecutionRequest(''), /运行请求为空/);
});

test('decodeExecutionRequest 拒绝非 base64url 字符', () => {
  assert.throws(() => decodeExecutionRequest('abc$def'), /base64url/);
  assert.throws(() => decodeExecutionRequest('abc def'), /base64url/);
});

test('decodeExecutionRequest 拒绝非 JSON 负载', () => {
  const encoded = Buffer.from('not json at all', 'utf8').toString('base64url');
  assert.throws(() => decodeExecutionRequest(encoded), /不是合法的 JSON/);
});

test('decodeExecutionRequest 拒绝 JSON 数组', () => {
  const encoded = Buffer.from(JSON.stringify([1, 2, 3]), 'utf8').toString('base64url');
  assert.throws(() => decodeExecutionRequest(encoded), /必须是 JSON 对象/);
});

test('decodeExecutionRequest 校验必填字符串字段', () => {
  const base = { executable: 'node', args: [], cwd: '/tmp', stdinPath: '/tmp/in.txt' };

  const missingExecutable = Buffer.from(JSON.stringify({ ...base, executable: 42 }), 'utf8').toString('base64url');
  assert.throws(() => decodeExecutionRequest(missingExecutable), /executable 必须是字符串/);

  const emptyExecutable = Buffer.from(JSON.stringify({ ...base, executable: '' }), 'utf8').toString('base64url');
  assert.throws(() => decodeExecutionRequest(emptyExecutable), /executable 不能为空/);

  const missingCwd = Buffer.from(JSON.stringify({ ...base, cwd: undefined }), 'utf8').toString('base64url');
  assert.throws(() => decodeExecutionRequest(missingCwd), /cwd 必须是字符串/);

  const badStdin = Buffer.from(JSON.stringify({ ...base, stdinPath: null }), 'utf8').toString('base64url');
  assert.throws(() => decodeExecutionRequest(badStdin), /stdinPath 必须是字符串/);
});

test('decodeExecutionRequest 校验 args 结构', () => {
  const base = { executable: 'node', cwd: '/tmp', stdinPath: '/tmp/in.txt' };

  const notArray = Buffer.from(JSON.stringify({ ...base, args: 'oops' }), 'utf8').toString('base64url');
  assert.throws(() => decodeExecutionRequest(notArray), /args 必须是字符串数组/);

  const badItem = Buffer.from(JSON.stringify({ ...base, args: ['ok', 7] }), 'utf8').toString('base64url');
  assert.throws(() => decodeExecutionRequest(badItem), /args\[1\] 必须是字符串/);
});

test('decodeExecutionRequest 校验 env 结构', () => {
  const base = { executable: 'node', args: [], cwd: '/tmp', stdinPath: '/tmp/in.txt' };

  const notObject = Buffer.from(JSON.stringify({ ...base, env: 'x' }), 'utf8').toString('base64url');
  assert.throws(() => decodeExecutionRequest(notObject), /env 必须是字符串到字符串的对象/);

  const badValue = Buffer.from(JSON.stringify({ ...base, env: { A: 1 } }), 'utf8').toString('base64url');
  assert.throws(() => decodeExecutionRequest(badValue), /env\["A"\] 必须是字符串/);
});

test('createRunnerCommand 的 cmd 版本设置 ELECTRON_RUN_AS_NODE 并安全引号', () => {
  const payload = encodeExecutionRequest(createTrickyRequest());
  const command = createRunnerCommand(
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\ext\\dist\\terminalRunner.js',
    payload,
    'cmd',
  );

  assert.ok(command.startsWith('set "ELECTRON_RUN_AS_NODE=1" && '));
  assert.ok(command.includes('"C:\\Program Files\\nodejs\\node.exe"'));
  assert.ok(command.includes('"C:\\ext\\dist\\terminalRunner.js"'));
  assert.ok(command.includes(`"${payload}"`));
  // 只出现一个业务参数：负载。
  assert.equal(command.trim().split(/\s+/).filter((part) => part.includes(payload)).length, 1);
  // 不能出现 cmd 控制符的裸用法（引号内的 & 是安全的，这里只检查没有未加引号的换行）。
  assert.ok(!command.includes('\n'));
});

test('createRunnerCommand 的 powershell 版本使用单引号与 & 调用', () => {
  const payload = encodeExecutionRequest(createTrickyRequest());
  const command = createRunnerCommand(
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\ext\\it's here\\terminalRunner.js",
    payload,
    'powershell',
  );

  assert.ok(command.startsWith("$env:ELECTRON_RUN_AS_NODE='1'; & "));
  assert.ok(command.includes("'C:\\Program Files\\nodejs\\node.exe'"));
  // 路径里的 ' 必须翻倍。
  assert.ok(command.includes("'C:\\ext\\it''s here\\terminalRunner.js'"));
  assert.ok(command.includes(`'${payload}'`));
});

test('createRunnerCommand 的 posix 版本前置环境变量赋值', () => {
  const payload = encodeExecutionRequest(createTrickyRequest());
  const command = createRunnerCommand('/usr/bin/node', '/home/u/my ext/terminalRunner.js', payload, 'posix');

  assert.ok(command.startsWith('ELECTRON_RUN_AS_NODE=1 "/usr/bin/node"'));
  assert.ok(command.includes('"/usr/bin/node"'));
  assert.ok(command.includes('"/home/u/my ext/terminalRunner.js"'));
  assert.ok(command.includes(`"${payload}"`));
});

test('createRunnerCommand 在 posix 下转义 $ 与反引号', () => {
  const payload = encodeExecutionRequest(createTrickyRequest());
  const command = createRunnerCommand('$HOME/bin/node', '/tmp/a`b/runner.js', payload, 'posix');

  // $ 与反引号必须被反斜杠转义，否则会被 shell 展开/执行。
  assert.ok(command.includes('"\\$HOME/bin/node"'));
  assert.ok(command.includes('"/tmp/a\\`b/runner.js"'));
});

test('createRunnerCommand 在 cmd 下翻倍内部双引号', () => {
  const payload = encodeExecutionRequest(createTrickyRequest());
  const command = createRunnerCommand('C:\\a"b\\node.exe', 'C:\\c"d\\runner.js', payload, 'cmd');
  assert.ok(command.includes('"C:\\a""b\\node.exe"'));
  assert.ok(command.includes('"C:\\c""d\\runner.js"'));
});

test('createRunnerCommand 拒绝非 base64url 负载，避免命令行注入', () => {
  assert.throws(() => createRunnerCommand('node', 'runner.js', 'a; rm -rf /', 'posix'), /base64url/);
  assert.throws(() => createRunnerCommand('node', 'runner.js', '', 'cmd'), /base64url/);
});

test('createExternalScript 包含代码页、环境变量、退出码与 pause', () => {
  const payload = encodeExecutionRequest(createTrickyRequest());
  const script = createExternalScript('C:\\Program Files\\nodejs\\node.exe', 'C:\\ext\\dist\\terminalRunner.js', payload);

  assert.ok(script.startsWith('@echo off'));
  assert.ok(script.includes('chcp 65001'));
  assert.ok(script.includes('set "ELECTRON_RUN_AS_NODE=1"'));
  assert.ok(script.includes('"C:\\Program Files\\nodejs\\node.exe"'));
  assert.ok(script.includes('"C:\\ext\\dist\\terminalRunner.js"'));
  assert.ok(script.includes(`"${payload}"`));
  assert.ok(script.includes('ERRORLEVEL'));
  assert.ok(script.includes('exit code'));
  assert.ok(script.includes('pause'));
  assert.ok(script.includes('exit /b'));
  // 批处理用 CRLF 换行。
  assert.ok(script.includes('\r\n'));
  // cmd.exe 解析 UTF-8 批处理不可靠，脚本正文必须是纯 ASCII（中文只出现在终端输出里）。
  assert.ok(/^[\x00-\x7F]*$/.test(script));
});

test('createExternalScript 把 % 翻倍，避免批处理变量展开', () => {
  const payload = encodeExecutionRequest(createTrickyRequest());
  const script = createExternalScript('C:\\tools\\100%\\node.exe', 'C:\\ext\\dist\\terminalRunner.js', payload);
  assert.ok(script.includes('"C:\\tools\\100%%\\node.exe"'));
});

test('createExternalScript 拒绝非 base64url 负载', () => {
  assert.throws(() => createExternalScript('node', 'runner.js', 'a && calc'), /base64url/);
});

test('shellKindFromProfile 识别 PowerShell（pwsh 与 powershell）', () => {
  assert.equal(shellKindFromProfile('PowerShell'), 'powershell');
  assert.equal(shellKindFromProfile('pwsh'), 'powershell');
  assert.equal(shellKindFromProfile('Windows PowerShell', 'linux'), 'powershell');
  assert.equal(shellKindFromProfile('PowerShell Preview'), 'powershell');
});

test('shellKindFromProfile 识别 cmd', () => {
  assert.equal(shellKindFromProfile('Command Prompt'), 'cmd');
  assert.equal(shellKindFromProfile('cmd'), 'cmd');
  assert.equal(shellKindFromProfile('CMD', 'linux'), 'cmd');
});

test('shellKindFromProfile 识别 posix 家族', () => {
  assert.equal(shellKindFromProfile('bash'), 'posix');
  assert.equal(shellKindFromProfile('zsh'), 'posix');
  assert.equal(shellKindFromProfile('sh'), 'posix');
  assert.equal(shellKindFromProfile('WSL Bash', 'win32'), 'posix');
  assert.equal(shellKindFromProfile('Ubuntu (WSL)'), 'posix');
});

test('shellKindFromProfile 在无法识别时按平台取默认值', () => {
  assert.equal(shellKindFromProfile(undefined, 'win32'), 'powershell');
  assert.equal(shellKindFromProfile(undefined, 'darwin'), 'posix');
  assert.equal(shellKindFromProfile(undefined, 'linux'), 'posix');
  assert.equal(shellKindFromProfile('Unknown Profile', 'win32'), 'powershell');
  assert.equal(shellKindFromProfile('', 'linux'), 'posix');
});

test('startExternalConsole 在非 Windows 平台抛错，交由上层回退终端', async () => {
  await assert.rejects(
    () => startExternalConsole(createTrickyRequest(), 'node', 'runner.js', 'linux'),
    /仅在 Windows 上可用/,
  );
  await assert.rejects(
    () => startExternalConsole(createTrickyRequest(), 'node', 'runner.js', 'darwin'),
    /仅在 Windows 上可用/,
  );
});

test('EXTERNAL_CONSOLE_TITLE 非空，可安全作为 start 的窗口标题', () => {
  assert.ok(EXTERNAL_CONSOLE_TITLE.length > 0);
  assert.ok(!EXTERNAL_CONSOLE_TITLE.includes('"'));
});
