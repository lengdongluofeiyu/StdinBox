import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';

import {
  displayLanguage,
  languageFromExtension,
  resolveLanguage,
  supportsLanguageId,
} from '../core/language';

test('显式选择优先于语言模式与扩展名', () => {
  strictEqual(resolveLanguage('main.py', 'cpp20', 'python'), 'cpp');
  strictEqual(resolveLanguage('main.cpp', 'c11', 'cpp'), 'c');
  strictEqual(resolveLanguage('main.c', 'python', 'c'), 'python');
});

test('auto 优先使用 VS Code 语言模式', () => {
  strictEqual(resolveLanguage('solution.txt', 'auto', 'cpp'), 'cpp');
  strictEqual(resolveLanguage('solution.txt', 'auto', 'c'), 'c');
  strictEqual(resolveLanguage('solution.txt', 'auto', 'python'), 'python');
});

test('auto 在语言模式未知时回退扩展名', () => {
  strictEqual(resolveLanguage('main.cpp', 'auto', 'plaintext'), 'cpp');
  strictEqual(resolveLanguage('main.c', 'auto'), 'c');
  strictEqual(resolveLanguage('main.py', 'auto'), 'python');
});

test('扩展名识别覆盖常见 C/C++ 与 Python 后缀', () => {
  for (const file of ['a.cpp', 'a.cc', 'a.cxx', 'a.c++', 'a.C', 'a.cp', 'a.cppm', 'a.ixx']) {
    strictEqual(languageFromExtension(file), 'cpp', file);
  }
  strictEqual(languageFromExtension('a.c'), 'c');
  strictEqual(languageFromExtension('a.py'), 'python');
  strictEqual(languageFromExtension('a.PY'), 'python');
  strictEqual(languageFromExtension('a.PYw'), 'python');
});

test('未知后缀且无语言模式时为 null', () => {
  strictEqual(resolveLanguage('main.txt', 'auto'), null);
  strictEqual(resolveLanguage('main', 'auto'), null);
  strictEqual(resolveLanguage('main.rs', 'auto', 'rust'), null);
});

test('displayLanguage 展示标准或自动标签', () => {
  strictEqual(displayLanguage('cpp17', 'cpp'), 'C++17');
  strictEqual(displayLanguage('cpp11', 'cpp'), 'C++11');
  strictEqual(displayLanguage('cpp20', 'cpp'), 'C++20');
  strictEqual(displayLanguage('cpp23', 'cpp'), 'C++23');
  strictEqual(displayLanguage('c11', 'c'), 'C11');
  strictEqual(displayLanguage('c17', 'c'), 'C17');
  strictEqual(displayLanguage('python', 'python'), 'Python');
  strictEqual(displayLanguage('auto', 'cpp'), 'C++（自动）');
  strictEqual(displayLanguage('auto', 'python'), 'Python（自动）');
  strictEqual(displayLanguage('auto', null), '未识别');
});

test('supportsLanguageId 仅接受 cpp/c/python', () => {
  strictEqual(supportsLanguageId('cpp'), true);
  strictEqual(supportsLanguageId('c'), true);
  strictEqual(supportsLanguageId('python'), true);
  strictEqual(supportsLanguageId('cpp '), true);
  strictEqual(supportsLanguageId('javascript'), false);
  strictEqual(supportsLanguageId(''), false);
});
