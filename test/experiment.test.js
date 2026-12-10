import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../db.js';
import { createApp, seoulToday } from '../server.js';

let server, base, db, dir;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pds-exp-'));
  db = await openDb('file:' + join(dir, 't.db').split(String.fromCharCode(92)).join('/'));
  server = createServer(createApp(db, { regMax: 1000 }));
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); db.close(); try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {} });

const user = async (email) => {
  const r = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'exp-test-pass-1' }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return async (path, body) => { const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
};
const day = (n) => { const d = new Date(seoulToday() + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };

test('5일 점검: 정하기 → 2일 기록 → 규칙 한 번 변경 → 5일 → 전후 비교, 모든 거절 규칙', async () => {
  const a = await user('exp-a@example.com');
  assert.equal((await a('/api/experiment/records', { record_date: day(4), planned_minutes: 360, actual_minutes: 300 })).status, 409, '정하기 전 기록 거절');
  assert.equal((await a('/api/experiment', { question: '', plan_rule: 'x' })).status, 400);
  assert.equal((await a('/api/experiment', { question: '계획을 줄이면 오차가 줄까?', plan_rule: '하루 6시간으로 계획한다' })).status, 201);
  assert.equal((await a('/api/experiment', { question: '또', plan_rule: '또' })).status, 409, '질문·규칙은 한 번만');
  const rec = (n, p, c, extra = {}) => a('/api/experiment/records', { record_date: day(n), planned_minutes: p, actual_minutes: c, ...extra });
  assert.equal((await rec(4, '', 300)).status, 400, '빈 값은 0으로 채우지 않고 거절');
  assert.equal((await rec(4, 1441, 300)).status, 400, '24시간 초과 거절');
  assert.equal((await a('/api/experiment/records', { record_date: '2999-01-01', planned_minutes: 1, actual_minutes: 1 })).status, 400, '미래 날짜');
  assert.equal((await rec(4, 360, 300)).status, 201);
  assert.equal((await rec(4, 100, 100)).status, 409, '같은 날짜는 한 건');
  const two = await rec(3, 360, 420);
  assert.deepEqual(two.body.records.map((r) => r.error_minutes), [60, 60]);
  assert.equal((await rec(2, 360, 360)).status, 409, '3일차 전에 규칙을 바꿔야 함');
  assert.equal((await a('/api/experiment/rule-change', { new_rule: '하루 6시간으로 계획한다', reason: '같음' })).status, 400, '같은 규칙');
  assert.equal((await a('/api/experiment/rule-change', { new_rule: '하루 4시간으로 계획한다', reason: '못 해낸 날이 많았다' })).status, 201);
  assert.equal((await a('/api/experiment/rule-change', { new_rule: '또 바꿈', reason: '또' })).status, 409, '규칙 변경은 한 번');
  await rec(2, 240, 250); await rec(1, 240, 180);
  const last = await rec(0, 240, 1000);
  assert.equal(last.status, 201);
  assert.equal(last.body.records[4].outlier, true, '60분 이상이면서 나머지 평균의 3배를 넘으면 튀는 값 표시');
  assert.equal(last.body.summary.error_avg, 190, '평균은 튀는 값도 빼지 않는다: (60+60+10+60+760)/5');
  assert.ok(last.body.comparison.before.days === 2 && last.body.comparison.after.days === 3);
  assert.equal((await a('/api/experiment/records', { record_date: day(5), planned_minutes: 1, actual_minutes: 1 })).status, 409, '6번째 기록 거절');
});

test('5일 점검은 사람마다 따로이고 내보내기에 내 것만, user_id 없이 들어간다', async () => {
  const a = await user('exp-c@example.com'), b = await user('exp-d@example.com');
  await a('/api/experiment', { question: 'C의 질문', plan_rule: 'C의 규칙' });
  await a('/api/experiment/records', { planned_minutes: 100, actual_minutes: 130 });
  const mine = (await b('/api/experiment')).body;
  assert.equal(mine.experiment, null); assert.deepEqual(mine.records, []);
  assert.equal((await b('/api/experiment/records', { planned_minutes: 1, actual_minutes: 1 })).status, 409, 'B는 아직 정하지 않음');
  const exp = (await a('/api/export')).body;
  assert.equal(exp.experiments.length, 1); assert.equal(exp.day_records.length, 1);
  assert.ok(!JSON.stringify(exp).includes('user_id'));
  assert.equal((await b('/api/export')).body.day_records.length, 0);
  const anon = await fetch(base + '/api/experiment'); assert.equal(anon.status, 401);
});
