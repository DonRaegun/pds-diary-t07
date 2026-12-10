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
  dir = mkdtempSync(join(tmpdir(), 'pds-imp-'));
  db = await openDb('file:' + join(dir, 't.db').split(String.fromCharCode(92)).join('/'));
  server = createServer(createApp(db, { regMax: 1000 }));
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); db.close(); try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {} });

const user = async (email) => {
  const r = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'imp-test-pass-1' }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return async (path, body) => { const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
};
// 6번 내보내기 모양(번호는 6번 DB의 것, user_id 없음)
const T06 = {
  schema: 'pds-schema-v2',
  plans: [{ id: 7, title: '기말고사 준비', goal: '', start_date: '2026-12-01', end_date: '2026-12-20', priority: 1, success_criteria: '80점', estimate_min: 600, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }],
  plan_revisions: [{ id: 3, plan_id: 7, before_json: null, after_json: '{}', reason: '', changed_at: '2026-12-01T00:00:00Z' }],
  tasks: [
    { id: 11, plan_id: 7, title: '수학 3장', due_date: '2026-12-09', estimate_min: 60, priority: 2, created_at: '2026-12-01T00:00:00Z' },
    { id: 12, plan_id: null, title: '방 청소', due_date: '2026-12-09', estimate_min: 20, priority: 3, created_at: '2026-12-01T00:00:00Z' }],
  task_tags: [{ task_id: 11, tag: '수학' }],
  work_logs: [{ id: 5, task_id: 11, work_date: '2026-12-09', minutes: 70, note: '', blocked_reason: '', created_at: '2026-12-09T00:00:00Z' }],
  completions: [{ id: 9, task_id: 11, request_key: 'k-1', done_date: '2026-12-09', completed_at: '2026-12-09T01:00:00Z' }],
  diary_entries: [{ id: 2, entry_date: '2026-12-08', mood: 'tired', title: '비 오는 월요일', body: '본문', went_well: '', to_change: '', created_at: '2026-12-08T00:00:00Z', updated_at: '2026-12-08T00:00:00Z' }],
};

test('6번 내보내기를 내 계정으로 가져온다: 번호는 새로, 관계는 그대로, 두 번째와 다른 사람은 따로', async () => {
  const a = await user('imp-a@example.com'), b = await user('imp-b@example.com');
  const r = await a('/api/import', T06);
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.imported, { plans: 1, plan_revisions: 1, tasks: 2, task_tags: 1, work_logs: 1, completions: 1, diary_entries: 1 });
  const plans = (await a('/api/plans')).body; assert.equal(plans.length, 1);
  const p = (await a('/api/plans/' + plans[0].id)).body;
  assert.equal(p.tasks.length, 1, '계획에 묶인 할 일만 계획 안에');
  assert.equal(p.tasks[0].title, '수학 3장'); assert.equal(p.tasks[0].done, true, '완료도 함께');
  assert.equal((await a('/api/days/2026-12-08')).body.entry.title, '비 오는 월요일');
  assert.equal((await a('/api/days/2026-12-09')).body.logs[0].minutes, 70);
  assert.equal((await a('/api/import', T06)).status, 409, '이미 자료가 있으면 거절');
  assert.equal((await b('/api/plans')).body.length, 0, '다른 사람에게는 안 보임');
  assert.equal((await b('/api/import', T06)).status, 201, '같은 파일을 다른 계정이 가져와도 부딪히지 않음(요청 키 분리)');
  assert.equal((await user('imp-c@example.com').then((c) => c('/api/import', { plans: [{ id: 1 }], tasks: [{ id: 1, plan_id: 99, title: 'x', due_date: '2026-01-01', estimate_min: 1 }] }))).status, 400, '가리키는 계획이 없으면 거절');
  assert.equal((await user('imp-d@example.com').then((c) => c('/api/import', { hello: 1 }))).status, 400);
});
