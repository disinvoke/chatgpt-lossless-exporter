// Sandboxed evaluator for the small expression language in ChatGPT's interactive answers
// ({@body const x = …}, {#each list as x}, {#if cond}, {expr}, attribute={expr}).
//
// The answer is rendered in its initial state, the way ChatGPT first shows it. Safety:
//   - nothing is ever passed to eval/Function; the source is parsed into a tree and walked here;
//   - the only reachable globals are an allow-list of pure helpers (Math, Number, Object.keys, …)
//     and DIL.useState/useMemo, which return the initial value (state setters do nothing);
//   - properties are read only from plain data (own properties) or from allow-listed methods;
//     __proto__/constructor/prototype are unreachable, and mutating array methods work on copies;
//   - a step budget and size caps stop runaway loops, recursion and huge strings/arrays.
// Anything outside this subset raises DilError and the caller keeps the markup as written.

export class DilError extends Error {}

const STEP_LIMIT = 250_000;
const SIZE_LIMIT = 20_000;

// ------------------------------------------------------------------ lexer

type Tok =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'tpl'; quasis: string[]; exprs: Node[] }
  | { t: 'id'; v: string }
  | { t: 'p'; v: string }
  | { t: 'eof' };

const PUNCT = ['...', '===', '!==', '**', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '(', ')', '[', ']', '{', '}', ',', '.', ':', ';', '?', '+', '-', '*', '/', '%', '<', '>', '!', '='];

function readEscape(src: string, i: number): { ch: string; next: number } {
  const c = src[i];
  const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
  if (c in simple && !(c === '0' && /\d/.test(src[i + 1] ?? ''))) return { ch: simple[c], next: i + 1 };
  if (c === 'x') { const h = src.slice(i + 1, i + 3); if (!/^[0-9a-fA-F]{2}$/.test(h)) throw new DilError('bad escape'); return { ch: String.fromCharCode(parseInt(h, 16)), next: i + 3 }; }
  if (c === 'u') {
    if (src[i + 1] === '{') { const e = src.indexOf('}', i); const cp = parseInt(src.slice(i + 2, e), 16); if (!(cp >= 0 && cp <= 0x10ffff)) throw new DilError('bad escape'); return { ch: String.fromCodePoint(cp), next: e + 1 }; }
    const h = src.slice(i + 1, i + 5); if (!/^[0-9a-fA-F]{4}$/.test(h)) throw new DilError('bad escape'); return { ch: String.fromCharCode(parseInt(h, 16)), next: i + 5 };
  }
  if (c === '\n') return { ch: '', next: i + 1 };
  return { ch: c ?? '', next: i + 1 };
}

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) throw new DilError('unclosed comment'); i = e + 2; continue; }
    const num = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)/.exec(src.slice(i, i + 64));
    if (num && (/\d/.test(c) || (c === '.' && /\d/.test(src[i + 1] ?? '')))) {
      const s = num[0].replace(/_/g, '');
      out.push({ t: 'num', v: /^0[bB]/.test(s) ? parseInt(s.slice(2), 2) : Number(s) });
      i += num[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1, v = '';
      for (; j < src.length && src[j] !== c; ) {
        if (src[j] === '\\') { const e = readEscape(src, j + 1); v += e.ch; j = e.next; continue; }
        if (src[j] === '\n') throw new DilError('newline in string');
        v += src[j++];
      }
      if (j >= src.length) throw new DilError('unclosed string');
      out.push({ t: 'str', v });
      i = j + 1;
      continue;
    }
    if (c === '`') {
      const quasis: string[] = [], exprs: Node[] = [];
      let j = i + 1, cur = '';
      for (;;) {
        if (j >= src.length) throw new DilError('unclosed template');
        const d = src[j];
        if (d === '`') { j++; break; }
        if (d === '\\') { const e = readEscape(src, j + 1); cur += e.ch; j = e.next; continue; }
        if (d === '$' && src[j + 1] === '{') {
          const end = matchBrace(src, j + 1);
          if (end < 0) throw new DilError('unclosed ${');
          quasis.push(cur); cur = '';
          exprs.push(parseExpression(src.slice(j + 2, end)));
          j = end + 1;
          continue;
        }
        cur += d; j++;
      }
      quasis.push(cur);
      out.push({ t: 'tpl', quasis, exprs });
      i = j;
      continue;
    }
    const id = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 256));
    if (id) { out.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    const p = PUNCT.find(x => src.startsWith(x, i));
    if (!p) throw new DilError(`unexpected character ${JSON.stringify(c)}`);
    if (p === '?.' && /\d/.test(src[i + 2] ?? '')) { out.push({ t: 'p', v: '?' }); i++; continue; }
    out.push({ t: 'p', v: p });
    i += p.length;
  }
  out.push({ t: 'eof' });
  return out;
}

/** Index of the brace matching src[i] === '{', skipping strings and templates; -1 if none. */
export function matchBrace(src: string, i: number): number {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '"' || c === "'") { j++; while (j < src.length && src[j] !== c) { if (src[j] === '\\') j++; j++; } continue; }
    if (c === '`') {
      j++;
      while (j < src.length && src[j] !== '`') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '{') { const e = matchBrace(src, j + 1); if (e < 0) return -1; j = e + 1; continue; }
        j++;
      }
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return j;
  }
  return -1;
}

// ------------------------------------------------------------------ parser

type Pattern =
  | { k: 'pid'; n: string; def?: Node }
  | { k: 'parr'; items: (Pattern | null)[]; rest?: Pattern; def?: Node }
  | { k: 'pobj'; props: { key: string; value: Pattern }[]; rest?: string; def?: Node };

type Item = Node | { spread: Node };

type Node =
  | { k: 'lit'; v: unknown }
  | { k: 'id'; n: string }
  | { k: 'arr'; items: (Item | null)[] }
  | { k: 'obj'; props: ({ key: string | Node; value: Node } | { spread: Node })[] }
  | { k: 'tpl'; quasis: string[]; exprs: Node[] }
  | { k: 'un'; op: string; a: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'cond'; c: Node; a: Node; b: Node }
  | { k: 'mem'; o: Node; p: Node | string; opt: boolean }
  | { k: 'call'; f: Node; args: Item[]; opt: boolean }
  | { k: 'fn'; params: Pattern[]; rest?: Pattern; body: Node | Stmt[] };

type Stmt =
  | { k: 'decl'; decls: { p: Pattern; init: Node | null }[] }
  | { k: 'assign'; n: string; op: string; v: Node }
  | { k: 'ret'; v: Node | null }
  | { k: 'if'; c: Node; a: Stmt; b: Stmt | null }
  | { k: 'block'; body: Stmt[] }
  | { k: 'expr'; e: Node };

const BP: Record<string, number> = { '??': 1, '||': 2, '&&': 3, '===': 6, '!==': 6, '==': 6, '!=': 6, '<': 7, '>': 7, '<=': 7, '>=': 7, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10, '**': 11 };

class Parser {
  private i = 0;
  private toks: Tok[];
  constructor(toks: Tok[]) { this.toks = toks; }
  private peek(o = 0): Tok { return this.toks[Math.min(this.i + o, this.toks.length - 1)]; }
  private isP(v: string, o = 0): boolean { const t = this.peek(o); return t.t === 'p' && t.v === v; }
  private isId(v: string, o = 0): boolean { const t = this.peek(o); return t.t === 'id' && t.v === v; }
  private eat(v: string): boolean { if (this.isP(v)) { this.i++; return true; } return false; }
  private expect(v: string): void { if (!this.eat(v)) throw new DilError(`expected ${v}`); }
  private ident(): string { const t = this.peek(); if (t.t !== 'id') throw new DilError('expected name'); this.i++; return t.v; }
  atEnd(): boolean { return this.peek().t === 'eof'; }

  // --- statements
  statements(endBrace: boolean): Stmt[] {
    const out: Stmt[] = [];
    while (!this.atEnd() && !(endBrace && this.isP('}'))) {
      if (this.eat(';')) continue;
      out.push(this.statement());
    }
    return out;
  }
  private statement(): Stmt {
    const t = this.peek();
    if (t.t === 'id' && (t.v === 'const' || t.v === 'let' || t.v === 'var')) {
      this.i++;
      const decls: { p: Pattern; init: Node | null }[] = [];
      do { const p = this.pattern(false); decls.push({ p, init: this.eat('=') ? this.expr() : null }); } while (this.eat(','));
      this.eat(';');
      return { k: 'decl', decls };
    }
    if (t.t === 'id' && t.v === 'return') {
      this.i++;
      const v = this.isP(';') || this.isP('}') || this.atEnd() ? null : this.expr();
      this.eat(';');
      return { k: 'ret', v };
    }
    if (t.t === 'id' && t.v === 'if') {
      this.i++; this.expect('(');
      const c = this.expr(); this.expect(')');
      const a = this.statement();
      const b = this.isId('else') ? (this.i++, this.statement()) : null;
      return { k: 'if', c, a, b };
    }
    if (t.t === 'id' && t.v === 'function') {
      this.i++;
      const name = this.ident();
      const { params, rest } = this.paramList();
      this.expect('{');
      const body = this.statements(true); this.expect('}');
      return { k: 'decl', decls: [{ p: { k: 'pid', n: name }, init: { k: 'fn', params, rest, body } }] };
    }
    if (this.isP('{')) { this.i++; const body = this.statements(true); this.expect('}'); return { k: 'block', body }; }
    if (t.t === 'id' && this.peek(1).t === 'p' && ['=', '+=', '-='].includes((this.peek(1) as any).v) && !this.isP('==', 1)) {
      this.i += 2;
      const v = this.expr(); this.eat(';');
      return { k: 'assign', n: t.v, op: '=', v };
    }
    const e = this.expr(); this.eat(';');
    return { k: 'expr', e };
  }

  // --- patterns
  private pattern(allowDefault: boolean): Pattern {
    let p: Pattern;
    if (this.eat('[')) {
      const items: (Pattern | null)[] = []; let rest: Pattern | undefined;
      while (!this.isP(']')) {
        if (this.isP(',')) { this.i++; items.push(null); continue; }
        if (this.eat('...')) { rest = this.pattern(false); break; }
        items.push(this.pattern(true));
        if (!this.isP(']')) this.expect(',');
      }
      this.expect(']');
      p = { k: 'parr', items, rest };
    } else if (this.eat('{')) {
      const props: { key: string; value: Pattern }[] = []; let rest: string | undefined;
      while (!this.isP('}')) {
        if (this.eat('...')) { rest = this.ident(); break; }
        const kt = this.peek();
        const key = kt.t === 'id' ? kt.v : kt.t === 'str' ? kt.v : kt.t === 'num' ? String(kt.v) : null;
        if (key == null) throw new DilError('bad pattern key');
        this.i++;
        const value: Pattern = this.eat(':') ? this.pattern(true) : (this.isP('=') ? (this.i++, { k: 'pid', n: key, def: this.expr() }) : { k: 'pid', n: key });
        props.push({ key, value });
        if (!this.isP('}')) this.expect(',');
      }
      this.expect('}');
      p = { k: 'pobj', props, rest };
    } else {
      p = { k: 'pid', n: this.ident() };
    }
    if (allowDefault && this.eat('=')) p.def = this.expr();
    return p;
  }
  private paramList(): { params: Pattern[]; rest?: Pattern } {
    this.expect('(');
    const params: Pattern[] = []; let rest: Pattern | undefined;
    while (!this.isP(')')) {
      if (this.eat('...')) { rest = this.pattern(false); break; }
      params.push(this.pattern(true));
      if (!this.isP(')')) this.expect(',');
    }
    this.expect(')');
    return { params, rest };
  }

  // --- expressions
  expr(): Node {
    // arrow functions
    if (this.peek().t === 'id' && this.isP('=>', 1)) {
      const n = this.ident(); this.i++;
      return { k: 'fn', params: [{ k: 'pid', n }], body: this.arrowBody() };
    }
    if (this.isP('(')) {
      let depth = 0, j = this.i;
      for (; j < this.toks.length; j++) {
        const t = this.toks[j];
        if (t.t !== 'p') continue;
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if ((t.v === ')' || t.v === ']' || t.v === '}') && --depth === 0) break;
      }
      const after = this.toks[j + 1];
      if (after && after.t === 'p' && after.v === '=>') {
        const { params, rest } = this.paramList();
        this.expect('=>');
        return { k: 'fn', params, rest, body: this.arrowBody() };
      }
    }
    const c = this.binary(1);
    if (this.eat('?')) {
      const a = this.expr(); this.expect(':');
      const b = this.expr();
      return { k: 'cond', c, a, b };
    }
    return c;
  }
  private arrowBody(): Node | Stmt[] {
    if (this.isP('{')) { this.i++; const body = this.statements(true); this.expect('}'); return body; }
    return this.expr();
  }
  private binary(min: number): Node {
    let left = this.unary();
    for (;;) {
      const t = this.peek();
      if (t.t !== 'p' || !(t.v in BP) || BP[t.v] < min) break;
      const op = t.v, bp = BP[op];
      this.i++;
      const right = op === '**' ? this.binary(bp) : this.binary(bp + 1);
      left = { k: 'bin', op, a: left, b: right };
    }
    return left;
  }
  private unary(): Node {
    const t = this.peek();
    if (t.t === 'p' && (t.v === '!' || t.v === '-' || t.v === '+')) { this.i++; return { k: 'un', op: t.v, a: this.unary() }; }
    if (t.t === 'id' && t.v === 'typeof') { this.i++; return { k: 'un', op: 'typeof', a: this.unary() }; }
    return this.postfix(this.primary());
  }
  private args(): Item[] {
    const out: Item[] = [];
    while (!this.isP(')')) {
      out.push(this.eat('...') ? { spread: this.expr() } : this.expr());
      if (!this.isP(')')) this.expect(',');
    }
    this.expect(')');
    return out;
  }
  private postfix(n: Node): Node {
    for (;;) {
      if (this.eat('.')) { const t = this.peek(); if (t.t !== 'id') throw new DilError('expected property'); this.i++; n = { k: 'mem', o: n, p: t.v, opt: false }; continue; }
      if (this.eat('?.')) {
        if (this.eat('[')) { const p = this.expr(); this.expect(']'); n = { k: 'mem', o: n, p, opt: true }; continue; }
        if (this.eat('(')) { n = { k: 'call', f: n, args: this.args(), opt: true }; continue; }
        const t = this.peek(); if (t.t !== 'id') throw new DilError('expected property'); this.i++;
        n = { k: 'mem', o: n, p: t.v, opt: true };
        continue;
      }
      if (this.eat('[')) { const p = this.expr(); this.expect(']'); n = { k: 'mem', o: n, p, opt: false }; continue; }
      if (this.eat('(')) { n = { k: 'call', f: n, args: this.args(), opt: false }; continue; }
      return n;
    }
  }
  private primary(): Node {
    const t = this.peek();
    this.i++;
    switch (t.t) {
      case 'num': return { k: 'lit', v: t.v };
      case 'str': return { k: 'lit', v: t.v };
      case 'tpl': return { k: 'tpl', quasis: t.quasis, exprs: t.exprs };
      case 'id':
        switch (t.v) {
          case 'true': return { k: 'lit', v: true };
          case 'false': return { k: 'lit', v: false };
          case 'null': return { k: 'lit', v: null };
          case 'undefined': return { k: 'lit', v: undefined };
          case 'NaN': return { k: 'lit', v: NaN };
          case 'Infinity': return { k: 'lit', v: Infinity };
          case 'new': case 'class': case 'this': case 'await': case 'yield': case 'import': case 'delete': case 'in': case 'instanceof':
            throw new DilError(`unsupported: ${t.v}`);
        }
        return { k: 'id', n: t.v };
      case 'p':
        if (t.v === '(') { const e = this.expr(); this.expect(')'); return e; }
        if (t.v === '[') {
          const items: (Item | null)[] = [];
          while (!this.isP(']')) {
            if (this.isP(',')) { this.i++; items.push(null); continue; }
            items.push(this.eat('...') ? { spread: this.expr() } : this.expr());
            if (!this.isP(']')) this.expect(',');
          }
          this.expect(']');
          return { k: 'arr', items };
        }
        if (t.v === '{') {
          const props: ({ key: string | Node; value: Node } | { spread: Node })[] = [];
          while (!this.isP('}')) {
            if (this.eat('...')) props.push({ spread: this.expr() });
            else if (this.eat('[')) { const key = this.expr(); this.expect(']'); this.expect(':'); props.push({ key, value: this.expr() }); }
            else {
              const kt = this.peek();
              const key = kt.t === 'id' ? kt.v : kt.t === 'str' ? kt.v : kt.t === 'num' ? String(kt.v) : null;
              if (key == null) throw new DilError('bad object key');
              this.i++;
              if (this.eat(':')) props.push({ key, value: this.expr() });
              else if (kt.t === 'id') props.push({ key, value: { k: 'id', n: key } });
              else throw new DilError('bad object literal');
            }
            if (!this.isP('}')) this.expect(',');
          }
          this.expect('}');
          return { k: 'obj', props };
        }
    }
    throw new DilError('unexpected token');
  }
}

const parseCache = new Map<string, Node>();
export function parseExpression(src: string): Node {
  const hit = parseCache.get(src);
  if (hit) return hit;
  const p = new Parser(lex(src));
  const n = p.expr();
  if (!p.atEnd()) throw new DilError('trailing input');
  if (parseCache.size > 2000) parseCache.clear();
  parseCache.set(src, n);
  return n;
}
function parseStatements(src: string): Stmt[] {
  const p = new Parser(lex(src));
  const s = p.statements(false);
  if (!p.atEnd()) throw new DilError('trailing input');
  return s;
}
function parsePattern(src: string): Pattern {
  const p = new Parser(lex(`const ${src} = 0`));
  const s = p.statements(false);
  if (s.length !== 1 || s[0].k !== 'decl' || s[0].decls.length !== 1) throw new DilError('bad pattern');
  return s[0].decls[0].p;
}

// ------------------------------------------------------------------ runtime

const BLOCKED = new Set(['__proto__', 'constructor', 'prototype', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__', 'caller', 'callee', 'arguments', 'valueOf', 'toJSON']);
const SAFE_FNS = new WeakSet<Function>();
const NS = new WeakMap<object, Record<string, unknown>>(); // namespace objects / callable namespaces -> members
const RETURN = Symbol('return');
const SHORT = Symbol('short-circuit');

class Ctx { steps = 0; tick(n = 1): void { if ((this.steps += n) > STEP_LIMIT) throw new DilError('step budget exceeded'); } }

class Env {
  private vars = new Map<string, unknown>();
  readonly parent: Env | null;
  readonly ctx: Ctx;
  constructor(parent: Env | null, ctx: Ctx) { this.parent = parent; this.ctx = ctx; }
  has(n: string): boolean { return this.vars.has(n) || !!this.parent?.has(n); }
  get(n: string): unknown {
    for (let e: Env | null = this; e; e = e.parent) if (e.vars.has(n)) return e.vars.get(n);
    if (n in GLOBALS) return GLOBALS[n];
    throw new DilError(`unknown name ${n}`);
  }
  declare(n: string, v: unknown): void { if (BLOCKED.has(n)) throw new DilError('blocked name'); this.vars.set(n, v); }
  assign(n: string, v: unknown): void {
    for (let e: Env | null = this; e; e = e.parent) if (e.vars.has(n)) { e.vars.set(n, v); return; }
    this.declare(n, v);
  }
}

function safe<T extends Function>(f: T): T { SAFE_FNS.add(f); return f; }
function namespace(members: Record<string, unknown>, call?: Function): object {
  const o = call ? safe(call) : Object.freeze(Object.create(null));
  NS.set(o, members);
  return o;
}

function capLen(n: unknown): number {
  const v = Math.trunc(Number(n));
  if (!Number.isFinite(v) || v < 0) return 0;
  if (v > SIZE_LIMIT) throw new DilError('size limit');
  return v;
}

export function toStr(v: unknown): string {
  if (typeof v === 'function') return '';
  if (Array.isArray(v)) return v.map(x => (x == null ? '' : toStr(x))).join(',');
  if (v !== null && typeof v === 'object') return '[object Object]';
  return String(v);
}
function toNum(v: unknown): number {
  if (v === null || typeof v !== 'object' && typeof v !== 'function') return Number(v);
  if (Array.isArray(v)) return Number(toStr(v));
  return NaN;
}
function truthy(v: unknown): boolean { return !!v; }

function plainCopy(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o)) if (!BLOCKED.has(k)) out[k] = o[k];
  return out;
}
function setProp(o: Record<string, unknown>, k: string, v: unknown): void {
  if (BLOCKED.has(k)) throw new DilError('blocked key');
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
}

function callable(f: unknown): f is Function { return typeof f === 'function' && SAFE_FNS.has(f); }
function fnArg(f: unknown): Function { if (!callable(f)) throw new DilError('not a function'); return f; }

const NUMBER_OPTS = /^(minimum|maximum)(Integer|Fraction|Significant)Digits$|^(style|currency|currencyDisplay|unit|unitDisplay|notation|compactDisplay|signDisplay|useGrouping)$/;

function arrayMethod(a: unknown[], k: string, ctx: Ctx): Function | undefined {
  ctx.tick(a.length);
  const m: Record<string, (...x: any[]) => unknown> = {
    map: f => a.map((x, i) => fnArg(f)(x, i, a)),
    filter: f => a.filter((x, i) => truthy(fnArg(f)(x, i, a))),
    forEach: f => { a.forEach((x, i) => fnArg(f)(x, i, a)); return undefined; },
    reduce: (f, ...init) => (init.length ? a.reduce((acc, x, i) => fnArg(f)(acc, x, i, a), init[0]) : a.reduce((acc, x, i) => fnArg(f)(acc, x, i, a))),
    find: f => a.find((x, i) => truthy(fnArg(f)(x, i, a))),
    findIndex: f => a.findIndex((x, i) => truthy(fnArg(f)(x, i, a))),
    findLast: f => [...a].reverse().find((x, i) => truthy(fnArg(f)(x, a.length - 1 - i, a))),
    some: f => a.some((x, i) => truthy(fnArg(f)(x, i, a))),
    every: f => a.every((x, i) => truthy(fnArg(f)(x, i, a))),
    flatMap: f => a.flatMap((x, i) => fnArg(f)(x, i, a) as any),
    sort: f => [...a].sort(f === undefined ? undefined : (x, y) => toNum(fnArg(f)(x, y))),
    toSorted: f => [...a].sort(f === undefined ? undefined : (x, y) => toNum(fnArg(f)(x, y))),
    reverse: () => [...a].reverse(),
    toReversed: () => [...a].reverse(),
    slice: (s, e) => a.slice(s, e),
    concat: (...xs) => { const r = a.concat(...xs.map(x => (Array.isArray(x) ? x : [x]))); capLen(r.length); return r; },
    join: s => a.map(x => (x == null ? '' : toStr(x))).join(s === undefined ? ',' : toStr(s)),
    includes: x => a.includes(x),
    indexOf: x => a.indexOf(x),
    lastIndexOf: x => a.lastIndexOf(x),
    at: i => a.at(toNum(i)),
    flat: d => a.flat(d === undefined ? 1 : Math.min(10, toNum(d))),
    fill: (v, s, e) => [...a].fill(v, s, e),
  };
  return m[k] ? safe(m[k]) : undefined;
}
function stringMethod(s: string, k: string): Function | undefined {
  const str = (x: unknown) => { if (typeof x !== 'string') throw new DilError('string argument required'); return x; };
  const m: Record<string, (...x: any[]) => unknown> = {
    toUpperCase: () => s.toUpperCase(), toLowerCase: () => s.toLowerCase(),
    trim: () => s.trim(), trimStart: () => s.trimStart(), trimEnd: () => s.trimEnd(),
    slice: (a, b) => s.slice(a, b), substring: (a, b) => s.substring(a, b), charAt: i => s.charAt(i), at: i => s.at(toNum(i)),
    split: (sep, lim) => s.split(sep === undefined ? undefined as any : str(sep), lim),
    replace: (a, b) => s.replace(str(a), () => str(b)), replaceAll: (a, b) => s.split(str(a)).join(str(b)),
    includes: x => s.includes(str(x)), startsWith: x => s.startsWith(str(x)), endsWith: x => s.endsWith(str(x)),
    indexOf: x => s.indexOf(str(x)), lastIndexOf: x => s.lastIndexOf(str(x)),
    padStart: (n, f) => s.padStart(capLen(n), f === undefined ? ' ' : str(f)), padEnd: (n, f) => s.padEnd(capLen(n), f === undefined ? ' ' : str(f)),
    repeat: n => { capLen(s.length * toNum(n)); return s.repeat(capLen(n)); },
    concat: (...xs: unknown[]) => s + xs.map(toStr).join(''), localeCompare: (x: unknown) => s.localeCompare(str(x)), toString: () => s,
  };
  return m[k] ? safe(m[k]) : undefined;
}
function numberMethod(n: number, k: string): Function | undefined {
  const m: Record<string, (...x: any[]) => unknown> = {
    toFixed: d => n.toFixed(Math.min(20, Math.max(0, Math.trunc(toNum(d ?? 0)) || 0))),
    toPrecision: d => (d === undefined ? n.toString() : n.toPrecision(Math.min(21, Math.max(1, Math.trunc(toNum(d)) || 1)))),
    toString: (r?: unknown) => n.toString(r === undefined ? 10 : Math.min(36, Math.max(2, Math.trunc(toNum(r)) || 10))),
    toLocaleString: (loc?: unknown, opts?: unknown) => {
      const o = opts && typeof opts === 'object' ? Object.fromEntries(Object.entries(opts).filter(([key]) => NUMBER_OPTS.test(key))) : undefined;
      const locale = typeof loc === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(loc) ? loc : 'en-US';
      try { return n.toLocaleString(locale, o as Intl.NumberFormatOptions); } catch { throw new DilError('bad number format'); }
    },
  };
  return m[k] ? safe(m[k]) : undefined;
}

function getMember(o: unknown, key: unknown, ctx: Ctx): unknown {
  const k = typeof key === 'number' ? String(key) : typeof key === 'string' ? key : toStr(key);
  if (BLOCKED.has(k)) throw new DilError('blocked property');
  if (o == null) throw new DilError('property of null');
  if (Array.isArray(o)) {
    if (k === 'length') return o.length;
    if (/^\d+$/.test(k)) return o[Number(k)];
    return arrayMethod(o, k, ctx);
  }
  if (typeof o === 'string') {
    if (k === 'length') return o.length;
    if (/^\d+$/.test(k)) return o[Number(k)];
    return stringMethod(o, k);
  }
  if (typeof o === 'number') return numberMethod(o, k);
  if (typeof o === 'boolean') return undefined;
  const ns = NS.get(o as object);
  if (ns) return Object.prototype.hasOwnProperty.call(ns, k) ? ns[k] : undefined;
  if (typeof o === 'function') return undefined;
  return Object.prototype.hasOwnProperty.call(o, k) ? (o as Record<string, unknown>)[k] : undefined;
}

const noop = safe(() => undefined);
const GLOBALS: Record<string, unknown> = Object.assign(Object.create(null), {
  Math: namespace({
    abs: safe(Math.abs), min: safe((...x: unknown[]) => Math.min(...x.map(toNum))), max: safe((...x: unknown[]) => Math.max(...x.map(toNum))),
    round: safe(Math.round), floor: safe(Math.floor), ceil: safe(Math.ceil), trunc: safe(Math.trunc), sign: safe(Math.sign),
    sqrt: safe(Math.sqrt), cbrt: safe(Math.cbrt), pow: safe(Math.pow), exp: safe(Math.exp), log: safe(Math.log), log10: safe(Math.log10), log2: safe(Math.log2), log1p: safe(Math.log1p),
    hypot: safe((...x: unknown[]) => Math.hypot(...x.map(toNum))), sin: safe(Math.sin), cos: safe(Math.cos), tan: safe(Math.tan), atan: safe(Math.atan), atan2: safe(Math.atan2), asin: safe(Math.asin), acos: safe(Math.acos),
    PI: Math.PI, E: Math.E,
  }),
  Number: namespace({ isFinite: safe(Number.isFinite), isNaN: safe(Number.isNaN), isInteger: safe(Number.isInteger), parseFloat: safe((x: unknown) => parseFloat(toStr(x))), parseInt: safe((x: unknown, r?: number) => parseInt(toStr(x), r)), MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER, EPSILON: Number.EPSILON }, (x: unknown) => toNum(x)),
  String: namespace({}, (x: unknown) => (x === undefined ? '' : toStr(x))),
  Boolean: namespace({}, (x: unknown) => !!x),
  parseFloat: safe((x: unknown) => parseFloat(toStr(x))),
  parseInt: safe((x: unknown, r?: number) => parseInt(toStr(x), r)),
  isNaN: safe((x: unknown) => isNaN(toNum(x))),
  isFinite: safe((x: unknown) => isFinite(toNum(x))),
  Object: namespace({
    keys: safe((o: unknown) => (o && typeof o === 'object' ? Object.keys(o).filter(k => !BLOCKED.has(k)) : [])),
    values: safe((o: unknown) => (o && typeof o === 'object' ? Object.keys(o).filter(k => !BLOCKED.has(k)).map(k => (o as any)[k]) : [])),
    entries: safe((o: unknown) => (o && typeof o === 'object' ? Object.keys(o).filter(k => !BLOCKED.has(k)).map(k => [k, (o as any)[k]]) : [])),
    fromEntries: safe((e: unknown) => { const out: Record<string, unknown> = {}; if (Array.isArray(e)) for (const p of e) if (Array.isArray(p)) setProp(out, toStr(p[0]), p[1]); return out; }),
    assign: safe((...os: unknown[]) => { const out: Record<string, unknown> = {}; for (const o of os) if (o && typeof o === 'object' && !Array.isArray(o)) for (const k of Object.keys(o)) if (!BLOCKED.has(k)) setProp(out, k, (o as any)[k]); return out; }),
  }),
  Array: namespace({
    isArray: safe(Array.isArray),
    of: safe((...x: unknown[]) => x),
    from: safe((src: unknown, f?: unknown) => {
      const base: unknown[] = Array.isArray(src) ? [...src] : typeof src === 'string' ? [...src] : src && typeof src === 'object' ? Array.from({ length: capLen((src as any).length) }) : [];
      return f === undefined ? base : base.map((x, i) => fnArg(f)(x, i));
    }),
  }),
  JSON: namespace({ stringify: safe((v: unknown, _r?: unknown, sp?: unknown) => JSON.stringify(v, null, typeof sp === 'number' ? Math.min(10, sp) : undefined)) }),
  DIL: namespace({
    useState: safe((init: unknown) => [callable(init) ? init() : init, noop]),
    useMemo: safe((f: unknown) => fnArg(f)()),
    useCallback: safe((f: unknown) => f),
    useRef: safe((v: unknown) => ({ current: v })),
    useEffect: noop, useLayoutEffect: noop,
  }),
});

function spreadInto(out: unknown[], v: unknown, ctx: Ctx): void {
  if (Array.isArray(v)) { ctx.tick(v.length); capLen(out.length + v.length); out.push(...v); return; }
  if (typeof v === 'string') { ctx.tick(v.length); out.push(...v); return; }
  throw new DilError('spread of non-array');
}

function bind(p: Pattern, v: unknown, env: Env): void {
  if (v === undefined && p.def) v = ev(p.def, env);
  switch (p.k) {
    case 'pid': env.declare(p.n, v); return;
    case 'parr': {
      if (!Array.isArray(v)) throw new DilError('array destructuring of non-array');
      p.items.forEach((q, i) => { if (q) bind(q, v[i], env); });
      if (p.rest) bind(p.rest, v.slice(p.items.length), env);
      return;
    }
    case 'pobj': {
      if (v == null) throw new DilError('destructuring of null');
      for (const { key, value } of p.props) bind(value, getMember(v, key, env.ctx), env);
      if (p.rest) { const used = new Set(p.props.map(x => x.key)); const r: Record<string, unknown> = {}; if (typeof v === 'object') for (const k of Object.keys(v as object)) if (!used.has(k) && !BLOCKED.has(k)) setProp(r, k, (v as any)[k]); env.declare(p.rest, r); }
      return;
    }
  }
}

function makeFn(n: Extract<Node, { k: 'fn' }>, env: Env): Function {
  return safe((...args: unknown[]) => {
    env.ctx.tick();
    const local = new Env(env, env.ctx);
    n.params.forEach((p, i) => bind(p, args[i], local));
    if (n.rest) bind(n.rest, args.slice(n.params.length), local);
    if (!Array.isArray(n.body)) return ev(n.body, local);
    const r = execStmts(n.body, local);
    return r && typeof r === 'object' && RETURN in r ? (r as any)[RETURN] : undefined;
  });
}

function ev(n: Node, env: Env): unknown {
  const v = evRaw(n, env);
  return v === SHORT ? undefined : v;
}

function evRaw(n: Node, env: Env): unknown {
  env.ctx.tick();
  switch (n.k) {
    case 'lit': return n.v;
    case 'id': return env.get(n.n);
    case 'tpl': {
      let s = n.quasis[0];
      n.exprs.forEach((e, i) => { s += toStr(ev(e, env)) + n.quasis[i + 1]; });
      if (s.length > SIZE_LIMIT * 10) throw new DilError('size limit');
      return s;
    }
    case 'arr': {
      const out: unknown[] = [];
      for (const it of n.items) {
        if (it === null) out.push(undefined);
        else if ('spread' in it) spreadInto(out, ev(it.spread, env), env.ctx);
        else out.push(ev(it, env));
      }
      return out;
    }
    case 'obj': {
      const out: Record<string, unknown> = {};
      for (const p of n.props) {
        if ('spread' in p) {
          const v = ev(p.spread, env);
          if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k, x] of Object.entries(plainCopy(v as Record<string, unknown>))) setProp(out, k, x);
          else if (v != null && typeof v === 'object') throw new DilError('spread of array into object');
          continue;
        }
        const key = typeof p.key === 'string' ? p.key : toStr(ev(p.key, env));
        setProp(out, key, ev(p.value, env));
      }
      return out;
    }
    case 'un': {
      if (n.op === 'typeof') {
        let v: unknown;
        try { v = ev(n.a, env); } catch (e) { if (n.a.k === 'id' && e instanceof DilError) return 'undefined'; throw e; }
        return typeof v;
      }
      const v = ev(n.a, env);
      return n.op === '!' ? !v : n.op === '-' ? -toNum(v) : toNum(v);
    }
    case 'bin': {
      if (n.op === '&&') { const a = ev(n.a, env); return a ? ev(n.b, env) : a; }
      if (n.op === '||') { const a = ev(n.a, env); return a ? a : ev(n.b, env); }
      if (n.op === '??') { const a = ev(n.a, env); return a ?? ev(n.b, env); }
      const a = ev(n.a, env), b = ev(n.b, env);
      switch (n.op) {
        case '+': {
          const pa = typeof a === 'object' && a !== null || typeof a === 'function' ? toStr(a) : a;
          const pb = typeof b === 'object' && b !== null || typeof b === 'function' ? toStr(b) : b;
          const r = typeof pa === 'string' || typeof pb === 'string' ? toStr(pa) + toStr(pb) : toNum(pa) + toNum(pb);
          if (typeof r === 'string' && r.length > SIZE_LIMIT * 10) throw new DilError('size limit');
          return r;
        }
        case '-': return toNum(a) - toNum(b);
        case '*': return toNum(a) * toNum(b);
        case '/': return toNum(a) / toNum(b);
        case '%': return toNum(a) % toNum(b);
        case '**': return toNum(a) ** toNum(b);
        case '===': return a === b;
        case '!==': return a !== b;
        // eslint-disable-next-line eqeqeq
        case '==': return (a === null || typeof a !== 'object') && (b === null || typeof b !== 'object') && typeof a !== 'function' && typeof b !== 'function' ? a == b : a === b;
        // eslint-disable-next-line eqeqeq
        case '!=': return (a === null || typeof a !== 'object') && (b === null || typeof b !== 'object') && typeof a !== 'function' && typeof b !== 'function' ? a != b : a !== b;
        case '<': case '>': case '<=': case '>=': {
          const [x, y] = typeof a === 'string' && typeof b === 'string' ? [a, b] : [toNum(a), toNum(b)];
          return n.op === '<' ? x < y : n.op === '>' ? x > y : n.op === '<=' ? x <= y : x >= y;
        }
      }
      throw new DilError('operator');
    }
    case 'cond': return ev(n.c, env) ? ev(n.a, env) : ev(n.b, env);
    case 'mem': {
      const o = evRaw(n.o, env);
      if (o === SHORT) return SHORT;
      if (o == null && n.opt) return SHORT;
      return getMember(o, typeof n.p === 'string' ? n.p : ev(n.p, env), env.ctx);
    }
    case 'call': {
      const f = evRaw(n.f, env);
      if (f === SHORT) return SHORT;
      if (f == null && n.opt) return SHORT;
      if (!callable(f)) throw new DilError('call of a non-function');
      const args: unknown[] = [];
      for (const a of n.args) { if ('spread' in a) spreadInto(args, ev(a.spread, env), env.ctx); else args.push(ev(a, env)); }
      return f(...args);
    }
    case 'fn': return makeFn(n, env);
  }
}

function execStmts(stmts: Stmt[], env: Env): unknown {
  for (const s of stmts) {
    env.ctx.tick();
    switch (s.k) {
      case 'decl': for (const d of s.decls) bind(d.p, d.init ? ev(d.init, env) : undefined, env); break;
      case 'assign': env.assign(s.n, ev(s.v, env)); break;
      case 'ret': return { [RETURN]: s.v ? ev(s.v, env) : undefined };
      case 'if': { const r = execStmts([ev(s.c, env) ? s.a : s.b].filter(Boolean) as Stmt[], env); if (r) return r; break; }
      case 'block': { const r = execStmts(s.body, new Env(env, env.ctx)); if (r) return r; break; }
      case 'expr': ev(s.e, env); break;
    }
  }
  return undefined;
}

// ------------------------------------------------------------------ public API

export interface Scope { readonly env: Env }

export function createScope(vars: Record<string, unknown> = {}): Scope {
  const env = new Env(null, new Ctx());
  for (const [k, v] of Object.entries(vars)) if (/^[A-Za-z_$][\w$]*$/.test(k) && !BLOCKED.has(k)) env.declare(k, v);
  return { env };
}
export function childScope(parent: Scope, vars: Record<string, unknown> = {}): Scope {
  const env = new Env(parent.env, parent.env.ctx);
  for (const [k, v] of Object.entries(vars)) env.declare(k, v);
  return { env };
}

export type EvalResult = { ok: true; value: unknown } | { ok: false; error: string };

export function evaluate(src: string, scope: Scope): EvalResult {
  try { return { ok: true, value: ev(parseExpression(src), scope.env) }; } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

/** Runs {@body …}/{@const …} statements, declaring their names in the scope. */
export function run(src: string, scope: Scope): { ok: true } | { ok: false; error: string } {
  try { execStmts(parseStatements(src), scope.env); return { ok: true }; } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

/** Binds a loop variable pattern ("x", "{name, v}", "[k, v]") to an item. */
export function bindPattern(patternSrc: string, value: unknown, scope: Scope): boolean {
  try { bind(parsePattern(patternSrc), value, scope.env); return true; } catch { return false; }
}
