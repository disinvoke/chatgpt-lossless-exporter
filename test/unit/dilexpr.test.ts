import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScope, childScope, evaluate, run, bindPattern } from '../../src/model/dilexpr.ts';

test('interactive-answer expressions evaluate to their initial state', () => {
  const s = createScope();
  for (const src of [
    'const [input,setInput]=DIL.useState("1000")',
    'const [cache,setCache]=DIL.useState(90)',
    'const providers=[{n:"A",i:0.16/7.2,c:0.01/7.2},{n:"B",i:0.0248,c:0.0248}]',
    'const results=providers.map(p=>({...p,cost:Number(input)*((1-cache/100)*p.i+cache/100*p.c)})).sort((a,b)=>a.cost-b.cost)',
    'function fact(n){ if (n <= 1) return 1; return n * fact(n-1) }',
  ]) assert.deepEqual(run(src, s), { ok: true }, src);
  const v = (e: string) => { const r = evaluate(e, s); assert.ok(r.ok, `${e}: ${!r.ok && r.error}`); return r.ok ? r.value : undefined; };
  assert.equal(v('results.map(r=>r.n).join(",")'), 'A,B');
  assert.equal(v('results[0].cost.toFixed(2)'), '3.47');
  assert.equal(v('`${Math.round(results[0].cost/Math.max(0.0001,...results.map(r=>r.cost))*100)}%`'), '14%');
  assert.equal(v('(1800).toLocaleString("en-US",{maximumFractionDigits:2})'), '1,800');
  assert.equal(v('cache > 50 ? "high" : "low"'), 'high');
  assert.equal(v('providers?.[5]?.n ?? "none"'), 'none');
  assert.equal(v('fact(5)'), 120);
  const c = childScope(s, { i: 1 });
  assert.ok(bindPattern('{n, cost}', { n: 'X', cost: 2 }, c));
  assert.equal(evaluate('`${n}:${cost}:${i}`', c).ok && (evaluate('`${n}:${cost}:${i}`', c) as any).value, 'X:2:1');
});

test('the evaluator cannot reach prototypes, globals, eval, the network or unbounded work', () => {
  const s = createScope();
  run('const xs = [1,2]; const f = x => x', s);
  for (const e of [
    'xs.constructor', 'xs["constructor"]', '"".constructor', 'f.constructor', '({}).__proto__', 'xs["__proto__"]', 'Math.constructor',
    '[].map.constructor("return 1")()', 'globalThis', 'window', 'self', 'document', 'process', 'require("fs")', 'eval("1")', 'Function("return 1")()',
    'fetch("https://example.com")', 'setTimeout(f, 1)', 'import("x")', 'new Function("1")', 'this', 'Object.getPrototypeOf(xs)',
    '({["__proto__"]: 1})', '"x".repeat(1e9)', 'Array.from({length: 1e9})', '(() => { const g = n => g(n + 1); return g(0) })()',
  ]) assert.equal(evaluate(e, s).ok, false, e);
  // object-supplied toString is never invoked by string conversion
  assert.deepEqual(evaluate('({toString: () => "pwn"}) + ""', s), { ok: true, value: '[object Object]' });
  // state setters do nothing; mutating array methods work on copies
  run('const [v, setV] = DIL.useState(1); setV(5); const ys = [3,1,2]; const zs = ys.sort()', s);
  assert.deepEqual(evaluate('[v, ys.join(""), zs.join("")]', s), { ok: true, value: [1, '312', '123'] });
});
