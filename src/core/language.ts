import * as path from 'node:path';

import type { LanguageChoice } from './fileState';

/** 解析后的实际语言，与编译器/解释器一一对应。 */
export type ResolvedLanguage = 'cpp' | 'c' | 'python';

const LANGUAGE_ID_MAP: Readonly<Record<string, ResolvedLanguage>> = {
  cpp: 'cpp',
  c: 'c',
  python: 'python',
};

/** 显式选择对应的语言；`auto` 返回 null，表示需要继续推断。 */
export function explicitLanguage(choice: LanguageChoice): ResolvedLanguage | null {
  switch (choice) {
    case 'cpp11':
    case 'cpp17':
    case 'cpp20':
    case 'cpp23':
      return 'cpp';
    case 'c11':
    case 'c17':
      return 'c';
    case 'python':
      return 'python';
    default:
      return null;
  }
}

/**
 * 按扩展名推断语言。
 *
 * 大小写敏感：`.C` 在 Unix 习惯中表示 C++，因此先精确匹配再回退到小写匹配。
 */
export function languageFromExtension(filePath: string): ResolvedLanguage | null {
  const extension = path.extname(filePath);
  if (extension === '') {
    return null;
  }
  const exact: Readonly<Record<string, ResolvedLanguage>> = {
    '.c': 'c',
    '.cpp': 'cpp',
    '.cc': 'cpp',
    '.cxx': 'cpp',
    '.c++': 'cpp',
    '.cp': 'cpp',
    '.cppm': 'cpp',
    '.ixx': 'cpp',
    '.C': 'cpp',
    '.py': 'python',
    '.pyw': 'python',
  };
  const hit: ResolvedLanguage | undefined = exact[extension];
  if (hit !== undefined) {
    return hit;
  }
  const lower: ResolvedLanguage | undefined = exact[extension.toLowerCase()];
  if (lower !== undefined) {
    return lower;
  }
  return null;
}

/**
 * 解析实际语言。
 *
 * 顺序：显式选择 > VS Code 语言模式 > 文件扩展名；仍无法判断时返回 null。
 */
export function resolveLanguage(
  filePath: string,
  choice: LanguageChoice,
  vscodeLanguageId?: string,
): ResolvedLanguage | null {
  const explicit = explicitLanguage(choice);
  if (explicit !== null) {
    return explicit;
  }
  if (typeof vscodeLanguageId === 'string') {
    const byId = LANGUAGE_ID_MAP[vscodeLanguageId.trim().toLowerCase()];
    if (byId !== undefined) {
      return byId;
    }
  }
  return languageFromExtension(filePath);
}

const RESOLVED_LABEL: Readonly<Record<ResolvedLanguage, string>> = {
  cpp: 'C++',
  c: 'C',
  python: 'Python',
};

/**
 * 供状态栏/菜单展示的语言名。
 *
 * 显式选择展示具体标准（如 `C++17`），自动模式展示 `C++（自动）`。
 */
export function displayLanguage(choice: LanguageChoice, resolved: ResolvedLanguage | null): string {
  switch (choice) {
    case 'cpp11':
      return 'C++11';
    case 'cpp17':
      return 'C++17';
    case 'cpp20':
      return 'C++20';
    case 'cpp23':
      return 'C++23';
    case 'c11':
      return 'C11';
    case 'c17':
      return 'C17';
    case 'python':
      return 'Python';
    default:
      return resolved === null ? '未识别' : `${RESOLVED_LABEL[resolved]}（自动）`;
  }
}

/** 判断 VS Code 语言模式是否在插件支持范围内。 */
export function supportsLanguageId(languageId: string): boolean {
  return LANGUAGE_ID_MAP[languageId.trim().toLowerCase()] !== undefined;
}
