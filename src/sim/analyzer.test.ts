import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCode } from './analyzer.ts';

test('NestJS Prisma queries in a for loop are multiplied and flagged', () => {
  const result = analyzeCode(`@Get()
async list() {
  const users = [];
  for (const id of ids) {
    users.push(await this.prisma.user.findUnique({ where: { id } }));
  }
  return users;
}`, 1, 12);
  assert.equal(result.language, 'ts');
  assert.equal(result.dbCalls, 12);
  assert.ok(result.findings.some(f => f.level === 'bad' && f.line === 5 && f.message.includes('N+1: DB')));
  assert.ok(result.findings.some(f => f.level === 'info' && f.line === 5 && f.message.includes('Promise.all')));
});

test('Go SQL and HTTP calls each count once', () => {
  const result = analyzeCode(`func handler(w http.ResponseWriter, r *http.Request) {
  row := db.QueryRow("SELECT * FROM users WHERE id = $1", id)
  response, err := http.Get(url)
}`);
  assert.equal(result.language, 'go');
  assert.equal(result.dbCalls, 1);
  assert.equal(result.httpCalls, 1);
  assert.ok(result.findings.some(f => f.line === 2 && f.message.includes('SELECT *')));
  assert.ok(!result.findings.some(f => f.message.includes('LIMIT')));
});

test('FastAPI bcrypt work contributes at least 60 CPU ms', () => {
  const result = analyzeCode(`@app.post('/register')
async def register(user):
    password = bcrypt.hashpw(user.password, bcrypt.gensalt())
    return {"password": password}`);
  assert.equal(result.language, 'python');
  assert.ok(result.cryptoMs >= 60);
  assert.ok(result.findings.some(f => f.level === 'warn' && f.line === 3));
});

test('Laravel Eloquent counts a chained query once', () => {
  const result = analyzeCode(`<?php
public function index() {
    $users = User::where('active', true)->get();
    return response()->json($users);
}`);
  assert.equal(result.language, 'php');
  assert.equal(result.dbCalls, 1);
});

test('literal sleep arguments use the corresponding time units', () => {
  const go = analyzeCode('func handler() { time.Sleep(200 * time.Millisecond) }');
  assert.equal(go.waitMs, 200);
  assert.ok(go.findings.some(f => f.level === 'warn' && f.line === 1));
  assert.equal(analyzeCode('func handler() { time.Sleep(2 * time.Second) }').waitMs, 2000);
  assert.equal(analyzeCode('def run():\n    time.sleep(0.25)').waitMs, 250);
  assert.equal(analyzeCode('public class Handler { void run() { Thread.sleep(123); } }').waitMs, 123);
  assert.equal(analyzeCode('const t = setTimeout(() => run(1, 2), 300);').waitMs, 300);
  assert.equal(analyzeCode('const t = setTimeout(cb, delay);').waitMs, 100);
});

test('empty and malformed input never throw', () => {
  const empty = analyzeCode('');
  assert.equal(empty.language, 'unknown');
  assert.equal(empty.cpuMs, 0.05);
  assert.equal(empty.dbCalls, 0);
  assert.ok(empty.findings.some(f => f.message === 'pure CPU handler'));
  let state = 12345;
  for (let i = 0; i < 100; i++) {
    let garbage = '';
    for (let j = 0; j < 120; j++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      garbage += String.fromCharCode(state % 128);
    }
    assert.doesNotThrow(() => analyzeCode(garbage));
  }
  assert.doesNotThrow(() => analyzeCode('for ( { [ / "\n'.repeat(2000)));
});

test('cpuSpeed scales CPU cost while I/O counts stay the same', () => {
  const code = 'const p = JSON.parse(body);\nconst rows = await prisma.user.findMany();\nreturn rows;';
  const normal = analyzeCode(code);
  const slower = analyzeCode(code, 2);
  assert.equal(slower.cpuMs, normal.cpuMs * 2);
  assert.equal(slower.dbCalls, normal.dbCalls);
  assert.equal(analyzeCode(code, 0).cpuMs, 0.05);
});

test('indentation and inline callbacks identify loop bodies', () => {
  const python = analyzeCode(`def handler():
    for user in users:
        for item in user.items:
            cursor.execute('SELECT * FROM items')
    cursor.execute('SELECT * FROM users LIMIT 10')`);
  assert.equal(python.dbCalls, 101, "a query inside two nested loops runs 10 × 10 times");
  assert.ok(python.findings.some(f => f.line === 3 && f.message.includes('O(n^2)')));
  assert.ok(python.findings.some(f => f.line === 4 && f.message.includes('LIMIT')));
  const ruby = analyzeCode(`def index
  users.each do |user|
    Account.where(user_id: user.id)
  end
  Account.find(1)
end`);
  assert.equal(ruby.language, 'ruby');
  assert.equal(ruby.dbCalls, 11);
  const ts = analyzeCode('const a = items.map(item => prisma.item.findUnique({ where: { id: item.id } })); fetch(url);');
  assert.equal(ts.dbCalls, 10);
  assert.equal(ts.httpCalls, 1);
  const go = analyzeCode('func run() { for i := 0; i < len(items); i++ { db.Exec(sql) }; db.Exec(sql) }');
  assert.equal(go.dbCalls, 11);
});

test('detects additional languages and service calls', () => {
  const java = analyzeCode('@GetMapping("/")\npublic class Handler { void run() { repo.findByName(name); restTemplate.getForObject(url); } }');
  assert.equal(java.language, 'java');
  assert.equal(java.dbCalls, 1);
  assert.equal(java.httpCalls, 1);
  const csharp = analyzeCode('[HttpGet]\npublic async Task<List<User>> Users() { return await context.Users.Where(u => u.Active).ToListAsync(); }');
  assert.equal(csharp.language, 'csharp');
  assert.equal(csharp.dbCalls, 1);
  const rust = analyzeCode('async fn run() { sqlx::query!("SELECT * FROM users LIMIT 10").fetch_all(&pool).await; reqwest::get(url).await; }');
  assert.equal(rust.language, 'rust');
  assert.equal(rust.dbCalls, 1);
  assert.equal(rust.httpCalls, 1);
  const services = analyzeCode('const run = async () => { await redis.get(key); cache.set(key, data); await fetch(url); await producer.send(data); queue.add(job); }');
  assert.equal(services.cacheCalls, 2);
  assert.equal(services.httpCalls, 1);
  assert.equal(services.publishes, 2);
});

test('findings ignore calls in comments and strings and remain ordered', () => {
  const result = analyzeCode(`const fake = 'for (x) { fetch(url); }';
// prisma.user.findMany();
const re = /(a+)+/;
fs.readFileSync(path);
const sql = 'SELECT * FROM users';`);
  assert.equal(result.dbCalls, 1);
  assert.equal(result.httpCalls, 0);
  assert.ok(result.findings.some(f => f.level === 'warn' && f.line === 3 && f.message.includes('ReDoS')));
  assert.ok(result.findings.some(f => f.level === 'bad' && f.line === 4 && f.message.includes('blocks the event loop')));
  assert.deepEqual(result.findings.map(f => f.line), [3, 4, 5, 5]);
});

test('analysis time grows linearly with input (no backtracking blowups)', () => {
  // timed as a ratio, so a slow CI runner doesn't matter: 10x input should be ~10x time, quadratic would be ~100x
  const code = (n: number) => ['async function handler() {', ...Array.from({ length: n }, (_, i) => `  const user${i} = await prisma.user.findUnique({ where: { id: ${i} } });`), '}'].join('\n');
  const time = (src: string) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      analyzeCode(src);
      best = Math.min(best, performance.now() - t);
    }
    return best;
  };
  const small = code(2_000);
  const big = code(20_000);
  assert.equal(analyzeCode(small).dbCalls, 2_000);
  time(small); // warm up the JIT
  const ratio = time(big) / time(small);
  assert.ok(ratio < 30, `10x input took ${ratio.toFixed(1)}x as long`);
});

test('bcrypt cost sets the hashing time; blocking on Tasks and synchronized I/O are flagged', () => {
  assert.equal(analyzeCode(`const hash = await bcrypt.hash(password, 12);`).cryptoMs, 260);
  assert.equal(analyzeCode(`hash, _ := bcrypt.GenerateFromPassword(pw, bcrypt.DefaultCost)`).cryptoMs, 65);
  const cs = analyzeCode(`public IActionResult Get(int id) {
    var order = _db.Orders.FindAsync(id).Result;
    return Ok(order);
  }`);
  assert.equal(cs.syncOverAsync, true);
  const java = analyzeCode(`public synchronized Order load(long id) {
    return jdbcTemplate.queryForObject("SELECT * FROM orders WHERE id = ?", mapper, id);
  }`);
  assert.equal(java.pinned, true);
  assert.equal(analyzeCode(`public synchronized int add(int a) { return a + 1; }`).pinned, false);
  const outside = analyzeCode(`public List<Order> all() {
    synchronized (lock) { count++; }
    return jdbcTemplate.query("SELECT id FROM orders LIMIT 10", mapper);
  }`);
  assert.equal(outside.pinned, false, 'the query runs after the lock is released');
  const inside = analyzeCode(`public void save(Order o) {
    synchronized (lock) {
      jdbcTemplate.update("UPDATE orders SET total = ? WHERE id = ?", o.total, o.id);
    }
  }`);
  assert.equal(inside.pinned, true);
  const blocking = analyzeCode(`const hash = bcrypt.hashSync(password, 12);`);
  assert.equal(blocking.cryptoMs, 0);
  assert.ok(blocking.cpuMs >= 130, 'hashSync runs on the event loop');
});
