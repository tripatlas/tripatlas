/**
 * 安全字面量解析（尽力解析启发式）。
 * ---------------------------------------------------------------
 * 目的：从自由 HTML 里捞出 `const XXX = {…}` 这类**顶层字面量**，
 * 供 通道复用旧格式数据。
 *
 * 【安全红线】
 * - **绝不**使用 `eval` 或动态函数构造（用户提供的代码一律不执行）；
 * - 纯词法扫描 + 自建递归下降解析器，只支持 JSON 超集；
 * - 允许：尾逗号、单引号、无引号键、行注释与块注释；
 * - 不允许：函数、模板字符串插值、运算符 —— 遇到即报错（由调用方记 issue，不中断整体解析）。
 */

import type { LiteralValue } from './types.js';

export type { LiteralValue };

/** 词法单元类型。 */
type TokenType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'ident'
  | 'punct'
  | 'eof';

interface Token {
  type: TokenType;
  value: string;
  /** 字符串字面量的已解码值。 */
  decoded?: string;
}

/** 词法扫描错误。 */
export class LiteralParseError extends Error {
  constructor(message: string, readonly position: number) {
    super(message);
    this.name = 'LiteralParseError';
  }
}

/** 扫描器。 */
class Scanner {
  private index = 0;

  constructor(private readonly source: string) {}

  /** 当前是否已到末尾。 */
  get done(): boolean {
    return this.index >= this.source.length;
  }

  /** 跳过空白与注释。 */
  skipTrivia(): void {
    while (this.index < this.source.length) {
      const ch = this.source[this.index] ?? '';
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        this.index += 1;
        continue;
      }
      if (ch === '/' && this.source[this.index + 1] === '/') {
        while (this.index < this.source.length && this.source[this.index] !== '\n') {
          this.index += 1;
        }
        continue;
      }
      if (ch === '/' && this.source[this.index + 1] === '*') {
        this.index += 2;
        while (
          this.index < this.source.length &&
          !(this.source[this.index] === '*' && this.source[this.index + 1] === '/')
        ) {
          this.index += 1;
        }
        this.index += 2;
        continue;
      }
      return;
    }
  }

  /** 读下一个 token。 */
  next(): Token {
    this.skipTrivia();
    if (this.done) return { type: 'eof', value: '' };
    const ch = this.source[this.index] ?? '';

    if (ch === '"' || ch === "'") return this.readString(ch);
    if (ch === '`') throw new LiteralParseError('不支持模板字符串', this.index);
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(this.source[this.index + 1] ?? ''))) {
      return this.readNumber();
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let value = '';
      while (this.index < this.source.length && /[A-Za-z0-9_$]/.test(this.source[this.index] ?? '')) {
        value += this.source[this.index];
        this.index += 1;
      }
      if (value === 'true' || value === 'false') return { type: 'boolean', value };
      if (value === 'null') return { type: 'null', value };
      if (value === 'undefined') return { type: 'null', value };
      return { type: 'ident', value };
    }
    if ('{}[]:,.'.includes(ch)) {
      this.index += 1;
      return { type: 'punct', value: ch };
    }
    if (ch === '-' || ch === '+') {
      this.index += 1;
      return { type: 'punct', value: ch };
    }
    throw new LiteralParseError(`无法识别的字符「${ch}」`, this.index);
  }

  /** 读字符串。 */
  private readString(quote: string): Token {
    const start = this.index;
    this.index += 1;
    let decoded = '';
    while (this.index < this.source.length) {
      const ch = this.source[this.index] ?? '';
      if (ch === '\\') {
        const next = this.source[this.index + 1] ?? '';
        const escapes: Record<string, string> = {
          n: '\n',
          t: '\t',
          r: '\r',
          b: '\b',
          f: '\f',
          v: '\v',
          '0': '\0',
        };
        if (next === 'u') {
          const hex = this.source.slice(this.index + 2, this.index + 6);
          decoded += String.fromCharCode(Number.parseInt(hex, 16));
          this.index += 6;
          continue;
        }
        decoded += escapes[next] ?? next;
        this.index += 2;
        continue;
      }
      if (ch === quote) {
        this.index += 1;
        return { type: 'string', value: this.source.slice(start, this.index), decoded };
      }
      decoded += ch;
      this.index += 1;
    }
    throw new LiteralParseError('字符串未闭合', start);
  }

  /** 读数字。 */
  private readNumber(): Token {
    const start = this.index;
    if (this.source[this.index] === '-') this.index += 1;
    while (this.index < this.source.length && /[0-9]/.test(this.source[this.index] ?? '')) {
      this.index += 1;
    }
    if (this.source[this.index] === '.') {
      this.index += 1;
      while (this.index < this.source.length && /[0-9]/.test(this.source[this.index] ?? '')) {
        this.index += 1;
      }
    }
    const raw = this.source.slice(start, this.index);
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new LiteralParseError(`非法数字「${raw}」`, start);
    return { type: 'number', value: raw };
  }
}

/** 递归下降解析器。 */
class Parser {
  private token: Token;

  constructor(private readonly scanner: Scanner) {
    this.token = scanner.next();
  }

  /** 取下一个 token。 */
  private advance(): void {
    this.token = this.scanner.next();
  }

  /** 解析一个值。 */
  parseValue(): LiteralValue {
    const token = this.token;
    switch (token.type) {
      case 'string':
        this.advance();
        return token.decoded ?? '';
      case 'number':
        this.advance();
        return Number(token.value);
      case 'boolean':
        this.advance();
        return token.value === 'true';
      case 'null':
        this.advance();
        return null;
      case 'punct':
        if (token.value === '{') return this.parseObject();
        if (token.value === '[') return this.parseArray();
        break;
      case 'ident':
        throw new LiteralParseError(`不支持的标识符「${token.value}」`, 0);
      case 'eof':
        break;
    }
    throw new LiteralParseError(`意外的记号「${token.value}」`, 0);
  }

  /** 解析对象。 */
  private parseObject(): Record<string, LiteralValue> {
    this.advance(); // {
    const result: Record<string, LiteralValue> = {};
    for (;;) {
      if (this.token.type === 'punct' && this.token.value === '}') {
        this.advance();
        return result;
      }
      let key: string;
      if (this.token.type === 'string') {
        key = this.token.decoded ?? '';
        this.advance();
      } else if (this.token.type === 'ident') {
        key = this.token.value;
        this.advance();
      } else if (this.token.type === 'number') {
        key = this.token.value;
        this.advance();
      } else {
        throw new LiteralParseError(`非法的对象键「${this.token.value}」`, 0);
      }
      const colon = this.token;
      if (!(colon.type === 'punct' && colon.value === ':')) {
        throw new LiteralParseError(`对象键后缺少冒号（${key}）`, 0);
      }
      this.advance();
      result[key] = this.parseValue();
      const after = this.token;
      if (after.type === 'punct' && after.value === ',') {
        this.advance();
        continue;
      }
      if (after.type === 'punct' && after.value === '}') {
        this.advance();
        return result;
      }
      throw new LiteralParseError(`对象成员后缺少分隔符（${key}）`, 0);
    }
  }

  /** 解析数组。 */
  private parseArray(): LiteralValue[] {
    this.advance(); // [
    const result: LiteralValue[] = [];
    for (;;) {
      if (this.token.type === 'punct' && this.token.value === ']') {
        this.advance();
        return result;
      }
      result.push(this.parseValue());
      if (this.token.type === 'punct' && this.token.value === ',') {
        this.advance();
        continue;
      }
      if (this.token.type === 'punct' && this.token.value === ']') {
        this.advance();
        return result;
      }
      throw new LiteralParseError('数组元素后缺少分隔符', 0);
    }
  }
}

/**
 * 解析一个字面量文本（JSON 超集）。
 *
 * @param source 字面量文本
 * @returns 解析结果
 * @throws LiteralParseError 解析失败
 */
export function parseLiteral(source: string): LiteralValue {
  const scanner = new Scanner(source);
  const parser = new Parser(scanner);
  const value = parser.parseValue();
  const trailing = scanner.next();
  if (trailing.type !== 'eof') {
    throw new LiteralParseError(`字面量之后存在多余内容「${trailing.value}」`, 0);
  }
  return value;
}

/**
 * 从任意文本中提取**顶层** `const|let|var NAME = <字面量>` 并安全解析。
 *
 * 只处理顶层赋值（不在函数体内），且只接受对象/数组字面量。
 *
 * @param text 待扫描文本（通常是 `<script>` 内容）
 * @returns 名称 → 解析结果（解析失败的条目会被跳过）
 */
export function extractTopLevelLiterals(text: string): Record<string, LiteralValue> {
  const result: Record<string, LiteralValue> = {};
  const declarationRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?=[[{])/g;
  let match: RegExpExecArray | null = declarationRe.exec(text);
  while (match !== null) {
    const name = match[1] ?? '';
    const start = match.index + match[0].length;
    try {
      const literal = sliceLiteral(text, start);
      if (literal !== null) {
        result[name] = parseLiteral(literal);
      }
    } catch {
      /* 解析失败：跳过该条目，不中断整体扫描 */
    }
    match = declarationRe.exec(text);
  }
  return result;
}

/**
 * 从 `start` 开始截取一个完整的对象/数组字面量（括号配对 + 字符串感知）。
 * @returns 字面量文本；未闭合返回 null
 */
export function sliceLiteral(text: string, start: number): string | null {
  const open = text[start];
  if (open !== '{' && open !== '[') return null;
  const stack: string[] = [];
  let quote: string | null = null;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']');
      continue;
    }
    if (ch === '}' || ch === ']') {
      const expected = stack.pop();
      if (expected !== ch) return null;
      if (stack.length === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}
