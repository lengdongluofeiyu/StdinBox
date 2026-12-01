import { createHash } from 'node:crypto';
import * as path from 'node:path';

import type { LanguageChoice } from './fileState';
import { resolveLanguage } from './language';
import type { ResolvedLanguage } from './language';

/** 编译器/解释器路径与额外参数配置（对应插件设置项）。 */
export interface CompilerSettings {
  gppPath: string;
  gccPath: string;
  pythonPath: string;
  cppArgs: string[];
  cArgs: string[];
  pythonArgs: string[];
  /** Windows 上追加 `-Wl,--stack,<N>` 的栈大小（MB）；0/undefined 表示不改。 */
  stackSizeMB?: number;
  /**
   * 构建产物根目录（可选）。非空时优先于 `workspaceRoot` 与源文件目录；
   * 相对路径按 `workspaceRoot`（若提供）解析，否则按当前进程目录解析。
   */
  outputDirectory?: string;
}

/** 一次运行所需的完整编译/执行规划。 */
export interface CompilePlan {
  language: ResolvedLanguage;
  compiler: string;
  compilerArgs: string[];
  program: string;
  programArgs: string[];
  stdinPath: string;
  needsCompile: boolean;
}

const OUTPUT_DIR_NAME = '.vsc-runner';
const OUTPUT_BIN_NAME = 'bin';
const HASH_LENGTH = 16;
const STEM_MAX_LENGTH = 40;

/** 源文件目录下的构建输出目录：`<源文件目录>/.vsc-runner/bin`。 */
export function outputDirectoryFor(sourcePath: string): string {
  return path.join(path.dirname(path.resolve(sourcePath)), OUTPUT_DIR_NAME, OUTPUT_BIN_NAME);
}

/** 显式语言选择对应的 `-std=` 值；`auto` 与 `python` 返回 null。 */
export function standardForChoice(choice: LanguageChoice): string | null {
  switch (choice) {
    case 'cpp11':
      return 'c++11';
    case 'cpp17':
      return 'c++17';
    case 'cpp20':
      return 'c++20';
    case 'cpp23':
      return 'c++23';
    case 'c11':
      return 'c11';
    case 'c17':
      return 'c17';
    default:
      return null;
  }
}

/** 栈大小设置允许的最大 MB 数；超出视为配置错误，直接忽略。 */
const MAX_STACK_SIZE_MB = 512;

/**
 * 生成 Windows 下的栈大小链接参数 `-Wl,--stack,<字节数>`。
 *
 * Windows 的 PE 可执行文件默认栈只有 1MB，深递归会在运行时直接崩溃且不打印任何信息；
 * 用链接参数把栈抬高即可对齐常见 OJ 的 64MB 内存限制。Linux / macOS 的栈由
 * `ulimit -s` 在运行时控制，编译参数不起作用，因此只在 `win32` 上返回参数。
 *
 * @param platform 目标平台
 * @param stackSizeMB 期望的栈大小（MB）；小数先向下取整到整 MB
 * @returns 需要追加的编译参数；不适用或取值非法（非有限数、≤0、超过 512）时返回 null
 */
export function stackSizeArg(platform: NodeJS.Platform, stackSizeMB: number | undefined): string | null {
  if (platform !== 'win32') {
    return null;
  }
  if (typeof stackSizeMB !== 'number' || !Number.isFinite(stackSizeMB)) {
    return null;
  }
  if (stackSizeMB <= 0 || stackSizeMB > MAX_STACK_SIZE_MB) {
    return null;
  }
  const wholeMB = Math.floor(stackSizeMB);
  if (!Number.isFinite(wholeMB) || wholeMB <= 0) {
    return null;
  }
  return `-Wl,--stack,${wholeMB * 1024 * 1024}`;
}

/** auto 模式下的默认标准：C++ 用 c++17，C 用 c11。 */
function defaultStandard(language: ResolvedLanguage): string | null {
  if (language === 'cpp') {
    return 'c++17';
  }
  if (language === 'c') {
    return 'c11';
  }
  return null;
}

/** 仅保留可安全用于文件名的字符，避免路径穿越与非法字符。 */
function sanitizeStem(filePath: string): string {
  const base = path.basename(filePath);
  const withoutExtension = base.slice(0, base.length - path.extname(base).length);
  const safe = withoutExtension.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  const trimmed = safe.slice(0, STEM_MAX_LENGTH);
  return trimmed === '' ? 'program' : trimmed;
}

/** 由规范化绝对路径生成稳定短 hash，用于隔离不同目录的同名文件。 */
function pathHash(filePath: string, platform: NodeJS.Platform): string {
  const absolute = path.resolve(filePath);
  const normalized = platform === 'win32' ? absolute.replace(/\//g, '\\').toLowerCase() : absolute;
  return createHash('sha256').update(normalized).digest('hex').slice(0, HASH_LENGTH);
}

function resolveOutputBase(
  sourcePath: string,
  settings: CompilerSettings,
  workspaceRoot: string | undefined,
): string {
  const configured = typeof settings.outputDirectory === 'string' ? settings.outputDirectory.trim() : '';
  if (configured !== '') {
    if (path.isAbsolute(configured)) {
      return configured;
    }
    return path.resolve(workspaceRoot ?? process.cwd(), configured);
  }
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim() !== '') {
    return path.join(path.resolve(workspaceRoot.trim()), OUTPUT_DIR_NAME, OUTPUT_BIN_NAME);
  }
  return outputDirectoryFor(sourcePath);
}

function requireExecutable(value: string, settingName: string, languageLabel: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed === '') {
    throw new Error(`未配置 ${languageLabel} 的可执行文件路径（设置项 ${settingName} 为空）。`);
  }
  return trimmed;
}

function normalizeExtraArgs(value: string[] | undefined, settingName: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`设置项 ${settingName} 必须是字符串数组。`);
  }
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * 生成运行规划。
 *
 * @param sourcePath 源文件路径
 * @param choice 用户语言选择；`auto` 时按扩展名推断
 * @param settings 编译器/解释器设置
 * @param platform 目标平台，仅用于决定可执行文件后缀；默认当前进程平台
 * @param workspaceRoot VS Code 当前工作区根目录；提供时构建产物落在
 *        `<workspaceRoot>/.vsc-runner/bin`，避免污染竞赛源码目录
 * @returns 规划对象；语言无法识别（如 `auto` 遇到未知后缀）时返回 null
 */
export function createCompilePlan(
  sourcePath: string,
  choice: LanguageChoice,
  settings: CompilerSettings,
  platform: NodeJS.Platform = process.platform,
  workspaceRoot?: string,
): CompilePlan | null {
  const language = resolveLanguage(sourcePath, choice);
  if (language === null) {
    return null;
  }

  const outputBase = resolveOutputBase(sourcePath, settings, workspaceRoot);
  const stem = `${sanitizeStem(sourcePath)}-${pathHash(sourcePath, platform)}`;
  const stdinPath = path.join(outputBase, `${stem}.stdin.txt`);

  if (language === 'python') {
    const pythonPath = requireExecutable(settings.pythonPath, 'cpRunner.pythonPath', 'Python');
    const pythonArgs = normalizeExtraArgs(settings.pythonArgs, 'cpRunner.pythonArgs');
    return {
      language,
      compiler: pythonPath,
      compilerArgs: [],
      program: pythonPath,
      programArgs: [...pythonArgs, path.resolve(sourcePath)],
      stdinPath,
      needsCompile: false,
    };
  }

  const chosen = standardForChoice(choice);
  const standard = chosen === null ? defaultStandard(language) : chosen;
  if (standard === null) {
    return null;
  }

  const isCpp = language === 'cpp';
  const compiler = requireExecutable(
    isCpp ? settings.gppPath : settings.gccPath,
    isCpp ? 'cpRunner.gppPath' : 'cpRunner.gccPath',
    isCpp ? 'C++ 编译器' : 'C 编译器',
  );
  const extraArgs = normalizeExtraArgs(
    isCpp ? settings.cppArgs : settings.cArgs,
    isCpp ? 'cpRunner.cppArgs' : 'cpRunner.cArgs',
  );

  const absoluteSource = path.resolve(sourcePath);
  const program = path.join(outputBase, platform === 'win32' ? `${stem}.exe` : stem);
  const stackArg = stackSizeArg(platform, settings.stackSizeMB);
  const stackArgs = stackArg === null ? [] : [stackArg];

  return {
    language,
    compiler,
    compilerArgs: [
      `-std=${standard}`,
      '-g',
      '-O0',
      '-Wall',
      ...extraArgs,
      ...stackArgs,
      absoluteSource,
      '-o',
      program,
    ],
    program,
    programArgs: [],
    stdinPath,
    needsCompile: true,
  };
}
