// 인증과 "남의 자료는 거부" 시험. 사람 둘(A·B)이 서로의 자료를 건드릴 수 없는지 서버에서 확인한다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../db.js';
import { createApp } from '../server.js';

let server, base, db, dir;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pds-auth-'));
  db = await openDb('file:' + join(dir, 'a.db').split(String.fromCharCode(92)).join('/'));
  server = createServer(createApp(db, { regMax: 1000 }));
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  db.close();
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
});

const send = async (path, { body, method = body ? 'POST' : 'GET', cookie, headers = {} } = {}) => {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null), setCookie: res.headers.get('set-cookie') };
};
const join2 = async (email, password = 'password-1234') => {
  const r = await send('/api/auth/register', { body: { email, password } });
  assert.equal(r.status, 201);
  return r.setCookie.split(';')[0];
};
const plan = { title: '내 계획', goal: '', success_criteria: '끝내기', priority: 2, estimate_min: 60, start_date: '2026-12-01', end_date: '2026-12-31' };

test('로그인하지 않으면 자료 API는 401이고, 열려 있는 건 가입·로그인·로그아웃뿐', async () => {
  for (const p of ['/api/plans', '/api/tasks', '/api/export', '/api/days/2026-12-10', '/api/calendar/2026-12', '/api/year/2026', '/api/auth/me'])
    assert.equal((await send(p)).status, 401, p);
  assert.equal((await send('/api/plans', { body: plan })).status, 401);
  assert.equal((await send('/api/nope')).status, 401); // 없는 주소도 로그인 전에는 존재 여부를 알려 주지 않는다
  assert.equal((await fetch(base + '/')).status, 200); // 로그인 화면(정적 파일)은 열린다
});

test('가입하면 쿠키가 생기고, 쿠키는 HttpOnly·SameSite이며 비밀번호는 해시로만 저장된다', async () => {
  const r = await send('/api/auth/register', { body: { email: 'Kim@Example.com', password: 'password-1234' } });
  assert.equal(r.status, 201);
  assert.match(r.setCookie, /^sid=[\w-]{40,}; HttpOnly; SameSite=Lax; Path=\//);
  assert.deepEqual(Object.keys(r.body).sort(), ['email', 'id']);
  assert.equal(r.body.email, 'kim@example.com'); // 소문자로 저장
  const me = await send('/api/auth/me', { cookie: r.setCookie.split(';')[0] });
  assert.equal(me.body.email, 'kim@example.com');
  const row = await db.q('SELECT pw_hash FROM users WHERE email = ?').get('kim@example.com');
  assert.match(row.pw_hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.ok(!row.pw_hash.includes('password-1234'));
  const sess = await db.q('SELECT token_hash FROM sessions').all();
  assert.ok(sess.every((s) => s.token_hash.length === 64 && !r.setCookie.includes(s.token_hash))); // DB에는 토큰이 아니라 해시만
});

test('가입 입력 검사: 이메일 형식·비밀번호 길이·중복 이메일', async () => {
  assert.equal((await send('/api/auth/register', { body: { email: 'not-email', password: 'password-1234' } })).status, 400);
  assert.equal((await send('/api/auth/register', { body: { email: 'short@example.com', password: '1234567' } })).status, 400);
  await join2('dup@example.com');
  assert.equal((await send('/api/auth/register', { body: { email: 'DUP@example.com', password: 'password-1234' } })).status, 409);
});

test('로그인: 맞으면 새 쿠키, 틀린 비밀번호와 없는 이메일은 똑같은 401 문구', async () => {
  await join2('login@example.com');
  const ok = await send('/api/auth/login', { body: { email: 'login@example.com', password: 'password-1234' } });
  assert.equal(ok.status, 200);
  assert.ok(ok.setCookie);
  const wrong = await send('/api/auth/login', { body: { email: 'login@example.com', password: 'wrong-password' } });
  const none = await send('/api/auth/login', { body: { email: 'nobody@example.com', password: 'wrong-password' } });
  assert.equal(wrong.status, 401);
  assert.equal(none.status, 401);
  assert.deepEqual(wrong.body, none.body);
  assert.equal(wrong.setCookie, null);
});

test('로그인에 5번 틀리면 429로 잠그고, 그동안은 맞는 비밀번호도 받지 않는다', async () => {
  await join2('lock@example.com');
  for (let i = 0; i < 5; i++) assert.equal((await send('/api/auth/login', { body: { email: 'lock@example.com', password: 'bad-password' } })).status, 401);
  assert.equal((await send('/api/auth/login', { body: { email: 'lock@example.com', password: 'password-1234' } })).status, 429);
});

test('로그아웃하면 그 쿠키는 바로 쓸 수 없다', async () => {
  const cookie = await join2('out@example.com');
  assert.equal((await send('/api/plans', { cookie })).status, 200);
  const out = await send('/api/auth/logout', { body: {}, cookie });
  assert.equal(out.status, 200);
  assert.match(out.setCookie, /Max-Age=0/);
  assert.equal((await send('/api/plans', { cookie })).status, 401);
});

test('만료된 세션은 401', async () => {
  const cookie = await join2('old@example.com');
  await db.q("UPDATE sessions SET expires_at = '2020-01-01T00:00:00.000Z'").run();
  assert.equal((await send('/api/plans', { cookie })).status, 401);
});

test('다른 사이트에서 온 쓰기 요청은 쿠키가 있어도 403(CSRF)', async () => {
  const cookie = await join2('csrf@example.com');
  const bad = await send('/api/plans', { body: plan, cookie, headers: { Origin: 'https://evil.example' } });
  assert.equal(bad.status, 403);
  const same = await send('/api/plans', { body: plan, cookie, headers: { Origin: base } });
  assert.equal(same.status, 201);
});

test('남의 자료는 읽기·고치기·지우기 모두 404이고, 목록·달력·내보내기에는 내 것만 나온다', async () => {
  const A = await join2('a@example.com'), B = await join2('b@example.com');
  const pa = (await send('/api/plans', { body: { ...plan, title: 'A의 비밀 계획' }, cookie: A })).body;
  const ta = (await send('/api/tasks', { body: { plan_id: pa.id, title: 'A의 할 일', due_date: '2026-12-10', estimate_min: 30 }, cookie: A })).body;
  await send(`/api/tasks/${ta.id}/logs`, { body: { work_date: '2026-12-10', minutes: 20, note: 'A의 기록' }, cookie: A });
  await send(`/api/tasks/${ta.id}/complete`, { body: { request_key: 'a-key-1' }, cookie: A });
  await send('/api/days/2026-12-10/entry', { method: 'PUT', body: { title: 'A의 일기', body: '비밀' }, cookie: A });

  // B가 A의 자료 번호로 접근: 존재 여부도 알려 주지 않는 404
  const attempts = [
    ['GET', `/api/plans/${pa.id}`], ['PUT', `/api/plans/${pa.id}`, { ...plan, title: '해킹', reason: 'x' }],
    ['DELETE', `/api/plans/${pa.id}`], ['POST', `/api/plans/${pa.id}/close`, {}], ['POST', `/api/plans/${pa.id}/reopen`, {}],
    ['POST', `/api/plans/${pa.id}/restore`, {}], ['PUT', `/api/plans/${pa.id}/improvement`, { improvement: 'x' }],
    ['GET', `/api/plans/${pa.id}/review/planned`],
    ['PUT', `/api/tasks/${ta.id}`, { title: '해킹', due_date: '2026-12-10', estimate_min: 1 }], ['DELETE', `/api/tasks/${ta.id}`],
    ['GET', `/api/tasks/${ta.id}/logs`], ['POST', `/api/tasks/${ta.id}/logs`, { work_date: '2026-12-10', minutes: 5 }],
    ['POST', `/api/tasks/${ta.id}/complete`, { request_key: 'b-key-1' }], ['DELETE', `/api/tasks/${ta.id}/complete`],
  ];
  for (const [method, path, body] of attempts) {
    const r = await send(path, { method, body, cookie: B });
    assert.equal(r.status, 404, `${method} ${path} → ${r.status}`);
  }
  assert.equal((await send('/api/tasks', { body: { plan_id: pa.id, title: 'B가 남의 계획에', due_date: '2026-12-10', estimate_min: 1 }, cookie: B })).status, 404);
  assert.equal((await send('/api/plans', { body: { ...plan, from_plan_id: pa.id }, cookie: B })).status, 404);

  // 목록·달력·하루·내보내기에는 B의 것만(지금은 아무것도 없음)
  assert.deepEqual((await send('/api/plans', { cookie: B })).body, []);
  assert.deepEqual((await send('/api/tasks', { cookie: B })).body, []);
  assert.deepEqual((await send('/api/calendar/2026-12', { cookie: B })).body, []);
  assert.deepEqual((await send('/api/year/2026', { cookie: B })).body, []);
  const day = (await send('/api/days/2026-12-10', { cookie: B })).body;
  assert.deepEqual([day.tasks.length, day.logs.length, day.entry], [0, 0, null]);
  const exp = (await send('/api/export', { cookie: B })).body;
  for (const k of ['plans', 'tasks', 'work_logs', 'completions', 'diary_entries', 'plan_revisions']) assert.deepEqual(exp[k], [], k);
  assert.ok(!JSON.stringify(exp).includes('A의'));

  // B가 같은 날 일기를 써도 A의 일기는 그대로(일기는 사람마다 한 장)
  await send('/api/days/2026-12-10/entry', { method: 'PUT', body: { title: 'B의 일기', body: 'B만' }, cookie: B });
  assert.equal((await send('/api/days/2026-12-10', { cookie: A })).body.entry.title, 'A의 일기');
  assert.equal((await send('/api/days/2026-12-10', { cookie: B })).body.entry.title, 'B의 일기');

  // A의 자료는 그대로 남아 있다
  assert.equal((await send(`/api/plans/${pa.id}`, { cookie: A })).body.title, 'A의 비밀 계획');
  assert.equal((await send(`/api/tasks/${ta.id}/logs`, { cookie: A })).body.length, 1);
  assert.equal((await send(`/api/tasks/${ta.id}`, { cookie: A, method: 'PUT', body: { title: 'A의 할 일', due_date: '2026-12-10', estimate_min: 30 } })).status, 200);
});

test('내보내기에는 내 자료만 있고 비밀번호 해시·세션·user_id는 없다', async () => {
  const A = await join2('exp@example.com');
  await send('/api/plans', { body: plan, cookie: A });
  const res = await fetch(base + '/api/export', { headers: { Cookie: A } });
  const text = await res.text();
  assert.equal(res.status, 200);
  for (const bad of ['pw_hash', 'scrypt$', 'token_hash', 'user_id', 'sessions', 'users']) assert.ok(!text.includes(bad), bad);
  assert.equal(JSON.parse(text).plans.length, 1);
});

test('응답에는 내부 user_id가 실리지 않는다', async () => {
  const A = await join2('noid@example.com');
  const pl = (await send('/api/plans', { body: plan, cookie: A })).body;
  const t = (await send('/api/tasks', { body: { plan_id: pl.id, title: 'x', due_date: '2026-12-10', estimate_min: 5 }, cookie: A })).body;
  await send('/api/days/2026-12-10/entry', { method: 'PUT', body: { title: '일기' }, cookie: A });
  for (const r of [pl, t, (await send('/api/plans', { cookie: A })).body, (await send(`/api/plans/${pl.id}`, { cookie: A })).body, (await send('/api/tasks', { cookie: A })).body, (await send('/api/days/2026-12-10', { cookie: A })).body, (await send('/api/days/2026-12-10/entry', { method: 'PUT', body: { title: '일기2' }, cookie: A })).body])
    assert.ok(!JSON.stringify(r).includes('user_id'));
});
