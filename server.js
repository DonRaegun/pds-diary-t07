import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { openDb } from './db.js';
import { experimentRoutes } from './experiment.js';
import { importRoutes } from './import.js';
import { hashPassword, verifyPassword, DUMMY_HASH, newToken, tokenHash, SESSION_DAYS, readCookie, makeLimiter } from './auth.js';

const PUBLIC = join(import.meta.dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

const now = () => new Date().toISOString();
export const seoulToday = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(d);

export const MOODS = ['', 'great', 'good', 'soso', 'tired', 'sad'];

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => { throw new HttpError(400, msg); };

// 입력 검사: 신뢰 경계
function text(v, name, { required = true, max = 200 } = {}) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (required && !s) bad(`${name}을(를) 입력하세요`);
  if (s.length > max) bad(`${name}은(는) ${max}자 이하로 입력하세요`);
  return s;
}
function date(v, name) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v + 'T00:00:00Z')) || new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) !== v)
    bad(`${name}은(는) YYYY-MM-DD 형식의 실제 날짜여야 합니다`);
  return v;
}
function minutes(v, name, min = 0, max = 10000) {
  const n = Number(v);
  if (v === '' || v == null || !Number.isInteger(n) || n < min || n > max) bad(`${name}은(는) ${min}~${max} 사이의 정수(분)여야 합니다`);
  return n;
}
// 우선순위: 1 높음 · 2 보통 · 3 낮음 (비우면 보통)
function priority(v) {
  const n = v === undefined || v === null || v === '' ? 2 : Number(v);
  if (![1, 2, 3].includes(n)) bad('우선순위는 1(높음)·2(보통)·3(낮음) 중 하나여야 합니다');
  return n;
}
// 태그: 쉼표로 구분, 5개까지, 하나당 20자까지
function tagList(v) {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  const tags = [...new Set(raw.map((t) => String(t).trim()).filter(Boolean))];
  if (tags.length > 5) bad('태그는 5개까지 붙일 수 있습니다');
  if (tags.some((t) => t.length > 20)) bad('태그는 하나당 20자 이하로 입력하세요');
  return tags;
}
// 서울 시각 입력('YYYY-MM-DDTHH:mm') → UTC 시각
function seoulTime(v, name) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(v)) bad(`${name}은(는) 날짜와 시각(YYYY-MM-DDTHH:mm)이어야 합니다`);
  date(v.slice(0, 10), name);
  return new Date(v + ':00+09:00');
}
const id = (v, name) => { if (!/^\d+$/.test(String(v))) bad(`${name}이(가) 올바르지 않습니다`); return Number(v); };

// 할 일 정렬 기준(화면에 같은 이름으로 표시). 같은 값이면 마감일 → 우선순위 → 번호 순
const SORTS = { due: 't.due_date', priority: 't.priority', estimate: 't.estimate_min', title: 't.title COLLATE NOCASE', created: 't.id' };
const TIE = 't.due_date ASC, t.priority ASC, t.id ASC';

export function createApp(db, { regMax = 10 } = {}) {
  const { q, batch } = db;
  // 지금 요청을 보낸 사람(로그인한 user id). 모든 자료 조회가 이 값으로 걸러진다
  const als = new AsyncLocalStorage();
  const uid = () => als.getStore();
  const pub = ({ user_id, ...r }) => r; // 응답에는 내부 user_id를 싣지 않는다
  const plan = async (pid) => (await q('SELECT * FROM plans WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(pid, uid())) ?? (() => { throw new HttpError(404, '없는 계획입니다'); })();
  const task = async (tid) => (await q('SELECT * FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(tid, uid())) ?? (() => { throw new HttpError(404, '없는 할 일입니다'); })();

  function planInput(b) {
    const p = {
      title: text(b.title, '계획 이름'), goal: text(b.goal, '목표', { required: false, max: 1000 }),
      success_criteria: text(b.success_criteria, '성공 기준', { max: 1000 }), priority: priority(b.priority),
      estimate_min: minutes(b.estimate_min ?? 0, '예상 시간', 0, 100000),
      start_date: date(b.start_date, '시작일'), end_date: date(b.end_date, '종료일'),
    };
    if (p.end_date < p.start_date) bad('종료일은 시작일보다 빠를 수 없습니다');
    return p;
  }
  const planFields = (p) => ({ title: p.title, goal: p.goal, success_criteria: p.success_criteria, priority: p.priority, estimate_min: p.estimate_min, start_date: p.start_date, end_date: p.end_date });
  async function planOut(pid) {
    const p = pub(await plan(pid));
    const src = p.carried_from_plan_id ? await q('SELECT title FROM plans WHERE id = ?').get(p.carried_from_plan_id) : null; // 출처가 삭제됐어도 제목은 보인다
    return { ...p, carried_from_title: src?.title ?? null };
  }

  // 할 일 목록 + 상태(완료·지연·막힘·실제 분·태그). 지운 할 일은 어디에도 나오지 않는다
  async function tasksWhere(where, params = [], order = 't.due_date, t.id') {
    const today = seoulToday();
    return (await q(`SELECT t.*, p.title AS plan_title, c.done_date, c.completed_at,
                COALESCE((SELECT SUM(minutes) FROM work_logs w WHERE w.task_id = t.id), 0) AS actual_min,
                (SELECT COUNT(*) FROM work_logs w WHERE w.task_id = t.id AND w.blocked_reason <> '') AS blocked_count,
                (SELECT group_concat(tag, ',') FROM task_tags g WHERE g.task_id = t.id) AS tag_list
              FROM tasks t LEFT JOIN completions c ON c.task_id = t.id LEFT JOIN plans p ON p.id = t.plan_id
              WHERE t.user_id = ? AND t.deleted_at IS NULL AND (${where}) ORDER BY ${order}`).all(uid(), ...params)).map(({ tag_list, user_id, ...t }) => ({
      ...t,
      tags: tag_list ? tag_list.split(',').sort() : [],
      done: !!t.done_date,
      delayed: !t.done_date && t.due_date < today, // 지연 = 미완료 + 마감일이 오늘(서울)보다 앞. 완료한 할 일은 지연으로 세지 않는다
      blocked: t.blocked_count > 0,
    }));
  }

  const METRICS = {
    planned: () => true, done: (t) => t.done, delayed: (t) => t.delayed, blocked: (t) => t.blocked,
    estimate: (t) => t.estimate_min > 0, actual: (t) => t.actual_min > 0,
  };
  const tasksOf = (planId) => tasksWhere('t.plan_id = ?', [planId]);
  const tasksOn = (day) => tasksWhere('t.due_date = ?', [day]);
  function review(ts) {
    const estimate = ts.reduce((s, t) => s + t.estimate_min, 0), actual = ts.reduce((s, t) => s + t.actual_min, 0);
    return {
      planned: ts.length,
      done: ts.filter(METRICS.done).length,
      delayed: ts.filter(METRICS.delayed).length,
      blocked: ts.filter(METRICS.blocked).length,
      estimate, actual, diff: actual - estimate, // 차이 = 실제 − 예상
      as_of: seoulToday(),
    };
  }

  // 할 일 입력 검사(만들 때·고칠 때 같이). 계획에 묶인 할 일은 계획 기간 안이어야 한다
  function taskInput(b, p) {
    const due = date(b.due_date, '할 날짜');
    if (p && (due < p.start_date || due > p.end_date)) bad('할 날짜는 고른 계획 기간 안이어야 합니다');
    return { title: text(b.title, '할 일 이름'), due, estimate: minutes(b.estimate_min, '예상 시간'), priority: priority(b.priority), tags: tagList(b.tags) };
  }

  // ---- 가입·로그인 ----
  const loginLimit = makeLimiter(5), regLimit = makeLimiter(regMax);
  // shortcut: Render 같은 프록시 뒤에서는 x-forwarded-for의 첫 값을 믿는다. 프록시 없이 공개하면 이 값은 속일 수 있다
  const ipOf = (req) => String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();
  async function startSession(ctx, userId) {
    const token = newToken(), t = now();
    await q('DELETE FROM sessions WHERE expires_at < ?').run(t);
    await q('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)').run(tokenHash(token), userId, t, new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString());
    ctx.headers['Set-Cookie'] = `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${ctx.secure ? '; Secure' : ''}`;
  }
  const authRoutes = [
    ['POST', /^\/api\/auth\/register$/, async (_, b, __, ctx) => {
      if (regLimit.blocked(ctx.ip)) throw new HttpError(429, '잠시 뒤에 다시 시도해 주세요');
      regLimit.fail(ctx.ip);
      const email = text(b.email, '이메일', { max: 200 }).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad('이메일 형식이 올바르지 않습니다');
      if (typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 200) bad('비밀번호는 8자 이상 200자 이하로 입력하세요');
      const r = await q('INSERT INTO users (email, pw_hash, created_at) VALUES (?,?,?) ON CONFLICT(email) DO NOTHING').run(email, await hashPassword(b.password), now());
      if (!r.changes) throw new HttpError(409, '이미 가입된 이메일입니다'); // shortcut: 가입 화면에서는 이미 쓰는 이메일임을 알려 준다(로그인 화면은 알려 주지 않는다)
      await startSession(ctx, r.lastInsertRowid);
      return [201, { id: r.lastInsertRowid, email }];
    }],
    ['POST', /^\/api\/auth\/login$/, async (_, b, __, ctx) => {
      const email = typeof b.email === 'string' ? b.email.trim().toLowerCase().slice(0, 200) : '', pw = typeof b.password === 'string' ? b.password.slice(0, 200) : '';
      const key = ctx.ip + '|' + email;
      if (loginLimit.blocked(key)) throw new HttpError(429, '로그인에 여러 번 실패했습니다. 10분 뒤에 다시 시도해 주세요');
      const u = await q('SELECT id, email, pw_hash FROM users WHERE email = ?').get(email);
      const ok = await verifyPassword(pw, u?.pw_hash ?? DUMMY_HASH) && !!u; // 없는 이메일도 같은 시간·같은 문구
      if (!ok) { loginLimit.fail(key); throw new HttpError(401, '이메일 또는 비밀번호가 맞지 않습니다'); }
      loginLimit.reset(key);
      await startSession(ctx, u.id);
      return { id: u.id, email: u.email };
    }],
    ['POST', /^\/api\/auth\/logout$/, async (_, __, ___, ctx) => {
      if (ctx.sid) await q('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(ctx.sid));
      ctx.headers['Set-Cookie'] = `sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${ctx.secure ? '; Secure' : ''}`;
      return { ok: true };
    }],
    ['GET', /^\/api\/auth\/me$/, async (_, __, ___, ctx) => ctx.user],
  ];
  const PUBLIC_API = /^\/api\/auth\/(register|login|logout)$/; // 로그인 없이 부를 수 있는 API는 이 셋뿐

  const routes = [
    ...authRoutes,
    ...importRoutes({ q, batch, uid, HttpError, bad }),
    ...experimentRoutes({ q, uid, now, seoulToday, HttpError, bad, text, date, minutes }),
    // ?status=open(진행 중) | closed(끝남) | deleted(삭제 표시) — 없으면 삭제하지 않은 계획 전부
    ['GET', /^\/api\/plans$/, async (_, __, sp) => {
      const st = sp.get('status') ?? '';
      const where = { '': 'deleted_at IS NULL', open: 'deleted_at IS NULL AND closed_at IS NULL', closed: 'deleted_at IS NULL AND closed_at IS NOT NULL', deleted: 'deleted_at IS NOT NULL' }[st];
      if (!where) bad('status는 open·closed·deleted 중 하나여야 합니다');
      return (await q(`SELECT * FROM plans WHERE user_id = ? AND ${where} ORDER BY start_date DESC, id DESC`).all(uid())).map(pub);
    }],
    // 계획과 첫 이력은 한 트랜잭션(batch)으로: 이력은 방금 넣은 계획 id(last_insert_rowid)를 쓴다
    ['POST', /^\/api\/plans$/, async (_, b) => {
      const p = planInput(b), t = now();
      let carried = '', from = null;
      if (b.from_plan_id) { // 지난 계획 회고에서 정한 개선점을 이 계획으로 가져온다
        const src = await plan(id(b.from_plan_id, '지난 계획 번호'));
        if (!src.improvement) bad('그 계획에는 회고에서 정한 개선점이 없습니다');
        carried = src.improvement; from = src.id;
      }
      const [r] = await batch([
        ['INSERT INTO plans (user_id, title, goal, success_criteria, priority, estimate_min, start_date, end_date, carried_improvement, carried_from_plan_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          uid(), p.title, p.goal, p.success_criteria, p.priority, p.estimate_min, p.start_date, p.end_date, carried, from, t, t],
        ['INSERT INTO plan_revisions (plan_id, before_json, after_json, reason, changed_at) VALUES (last_insert_rowid(), NULL, ?, ?, ?)', JSON.stringify(p), '처음 계획', t],
      ]);
      return [201, await planOut(Number(r.lastInsertRowid))];
    }],
    ['GET', /^\/api\/plans\/(\d+)$/, async ([pid]) => {
      const p = await planOut(pid), tasks = await tasksOf(pid);
      return { ...p, revisions: await q('SELECT * FROM plan_revisions WHERE plan_id = ? ORDER BY id').all(pid), tasks, review: review(tasks) };
    }],
    ['PUT', /^\/api\/plans\/(\d+)$/, async ([pid], b) => {
      const old = await plan(pid), p = planInput(b), t = now();
      const before = planFields(old);
      if (JSON.stringify(before) === JSON.stringify(planFields(p))) bad('바뀐 내용이 없습니다');
      const reason = text(b.reason, '고친 이유', { max: 500 });
      const { n } = await q('SELECT COUNT(*) n FROM tasks WHERE plan_id = ? AND deleted_at IS NULL AND (due_date < ? OR due_date > ?)').get(pid, p.start_date, p.end_date);
      if (n) bad(`새 기간 밖에 이 계획의 할 일이 ${n}개 있습니다. 할 일 날짜를 먼저 옮기거나 기간을 넓혀 주세요`);
      // 읽은 뒤 다른 곳에서 먼저 고쳤으면(updated_at이 바뀜) 수정도 이력도 남기지 않는다
      const [u] = await batch([
        ['UPDATE plans SET title=?, goal=?, success_criteria=?, priority=?, estimate_min=?, start_date=?, end_date=?, updated_at=? WHERE id=? AND updated_at=?',
          p.title, p.goal, p.success_criteria, p.priority, p.estimate_min, p.start_date, p.end_date, t, pid, old.updated_at],
        ['INSERT INTO plan_revisions (plan_id, before_json, after_json, reason, changed_at) SELECT ?,?,?,?,? WHERE changes() > 0', pid, JSON.stringify(before), JSON.stringify(planFields(p)), reason, t],
      ]);
      if (!u.rowsAffected) throw new HttpError(409, '그사이 다른 곳에서 이 계획을 고쳤습니다. 새로고침한 뒤 다시 고쳐 주세요');
      return planOut(pid);
    }],
    // 끝내기(보관) / 다시 열기: 끝난 계획도 기록은 그대로이고, 목록에서 '끝남'으로 따로 모인다
    ['POST', /^\/api\/plans\/(\d+)\/close$/, async ([pid]) => { await plan(pid); await q('UPDATE plans SET closed_at = COALESCE(closed_at, ?) WHERE id = ?').run(now(), pid); return planOut(pid); }],
    ['POST', /^\/api\/plans\/(\d+)\/reopen$/, async ([pid]) => { await plan(pid); await q('UPDATE plans SET closed_at = NULL WHERE id = ?').run(pid); return planOut(pid); }],
    // 삭제는 표시만(deleted_at). 아직 지워지지 않은 할 일에 같은 시각을 찍어, 복구할 때 그 할 일만 되살린다
    ['DELETE', /^\/api\/plans\/(\d+)$/, async ([pid]) => {
      await plan(pid); const t = now();
      const [u] = await batch([['UPDATE plans SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', t, pid], ['UPDATE tasks SET deleted_at = ? WHERE plan_id = ? AND deleted_at IS NULL AND changes() > 0', t, pid]]);
      if (!u.rowsAffected) throw new HttpError(404, '없는 계획입니다'); // 동시에 먼저 삭제됨
      return { id: Number(pid), deleted: true, message: '계획을 삭제했습니다. 삭제한 계획에서 복구할 수 있습니다' };
    }],
    ['POST', /^\/api\/plans\/(\d+)\/restore$/, async ([pid]) => {
      const p = await q('SELECT * FROM plans WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL').get(pid, uid());
      if (!p) throw new HttpError(404, '삭제한 계획이 아닙니다');
      await batch([['UPDATE tasks SET deleted_at = NULL WHERE plan_id = ? AND deleted_at = ?', pid, p.deleted_at], ['UPDATE plans SET deleted_at = NULL WHERE id = ?', pid]]);
      return planOut(pid);
    }],
    // 회고에서 정한 개선점 한 줄 (계획 수정이 아니라 회고 기록이라 수정 이력에는 넣지 않는다)
    ['PUT', /^\/api\/plans\/(\d+)\/improvement$/, async ([pid], b) => {
      await plan(pid);
      await q('UPDATE plans SET improvement = ? WHERE id = ?').run(text(b.improvement, '개선점', { max: 300 }), pid);
      return planOut(pid);
    }],

    // 할 일: 검색·거르기·정렬은 서버에서 SQL로 한다. 예) /api/tasks?plan_id=1&q=수학&status=open&tag=시험&priority=1&sort=due&dir=asc
    ['GET', /^\/api\/tasks$/, async (_, __, sp) => {
      const w = ['1=1'], args = [], today = seoulToday();
      if (sp.get('plan_id')) { w.push('t.plan_id = ?'); args.push(id(sp.get('plan_id'), '계획 번호')); }
      if (sp.get('q')) {
        const like = '%' + text(sp.get('q'), '검색어', { max: 100 }).replace(/[\\%_]/g, '\\$&') + '%';
        w.push(`(t.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM task_tags g WHERE g.task_id = t.id AND g.tag LIKE ? ESCAPE '\\'))`); args.push(like, like);
      }
      const status = sp.get('status');
      if (status) {
        const S = { open: 'c.id IS NULL', done: 'c.id IS NOT NULL', delayed: 'c.id IS NULL AND t.due_date < ?', blocked: "EXISTS (SELECT 1 FROM work_logs w WHERE w.task_id = t.id AND w.blocked_reason <> '')" };
        if (!S[status]) bad('상태는 open·done·delayed·blocked 중 하나여야 합니다');
        w.push(S[status]); if (status === 'delayed') args.push(today);
      }
      if (sp.get('tag')) { w.push('EXISTS (SELECT 1 FROM task_tags g WHERE g.task_id = t.id AND g.tag = ?)'); args.push(text(sp.get('tag'), '태그', { max: 20 })); }
      if (sp.get('priority')) { w.push('t.priority = ?'); args.push(priority(sp.get('priority'))); }
      const key = sp.get('sort') || 'due', dir = sp.get('dir') === 'desc' ? 'DESC' : 'ASC';
      if (!SORTS[key]) bad('정렬은 due·priority·estimate·title·created 중 하나여야 합니다');
      return tasksWhere(w.join(' AND '), args, `${SORTS[key]} ${dir}, ${TIE}`);
    }],
    ['POST', /^\/api\/tasks$/, async (_, b) => {
      if (b.plan_id && !/^\d+$/.test(String(b.plan_id))) bad('계획 번호가 올바르지 않습니다');
      const p = b.plan_id ? await plan(Number(b.plan_id)) : null;
      const x = taskInput(b, p), t = now();
      const [r] = await batch([
        ['INSERT INTO tasks (user_id, plan_id, title, due_date, estimate_min, priority, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', uid(), p?.id ?? null, x.title, x.due, x.estimate, x.priority, t, t],
        ...x.tags.map((tag) => ['INSERT INTO task_tags (task_id, tag) VALUES (last_insert_rowid(), ?)', tag]),
      ]);
      return [201, (await tasksWhere('t.id = ?', [Number(r.lastInsertRowid)]))[0]];
    }],
    ['PUT', /^\/api\/tasks\/(\d+)$/, async ([tid], b) => {
      const old = await task(tid);
      const x = taskInput(b, old.plan_id ? await plan(old.plan_id) : null);
      await batch([
        ['UPDATE tasks SET title=?, due_date=?, estimate_min=?, priority=?, updated_at=? WHERE id=?', x.title, x.due, x.estimate, x.priority, now(), tid],
        ['DELETE FROM task_tags WHERE task_id = ?', tid],
        ...x.tags.map((tag) => ['INSERT INTO task_tags (task_id, tag) VALUES (?, ?)', tid, tag]),
      ]);
      return (await tasksWhere('t.id = ?', [tid]))[0];
    }],
    // 삭제는 표시만 한다(deleted_at). 집계·목록에서는 빠지고 내보내기 파일에는 기록이 남는다
    ['DELETE', /^\/api\/tasks\/(\d+)$/, async ([tid]) => {
      await task(tid);
      await q('UPDATE tasks SET deleted_at = ? WHERE id = ?').run(now(), tid);
      return { id: Number(tid), deleted: true, message: '할 일을 삭제했습니다' };
    }],

    // 하루 일기 한 장: 그날의 계획(할 일)·한 일(실행 기록)·돌아보기
    ['GET', /^\/api\/days\/([\d-]+)$/, async ([d]) => {
      date(d, '날짜');
      const tasks = await tasksOn(d);
      return {
        date: d, tasks, review: review(tasks),
        overdue: d === seoulToday() ? await tasksWhere('t.due_date < ? AND c.id IS NULL', [d]) : [],
        logs: await q('SELECT w.*, t.title AS task_title FROM work_logs w JOIN tasks t ON t.id = w.task_id WHERE w.work_date = ? AND t.user_id = ? AND t.deleted_at IS NULL ORDER BY w.id').all(d, uid()),
        entry: (await q('SELECT * FROM diary_entries WHERE entry_date = ? AND user_id = ?').get(d, uid()).then((e) => e && pub(e))) ?? null,
      };
    }],
    ['GET', /^\/api\/days\/([\d-]+)\/review\/(\w+)$/, async ([d, metric]) => {
      date(d, '날짜');
      if (!METRICS[metric]) throw new HttpError(404, '없는 돌아보기 항목입니다');
      return (await tasksOn(d)).filter(METRICS[metric]);
    }],
    // 하루 일기 한 장 쓰기/고치기 (같은 날 다시 저장하면 덮어씀)
    ['PUT', /^\/api\/days\/([\d-]+)\/entry$/, async ([d], b) => {
      date(d, '날짜');
      const mood = b.mood ?? '';
      if (!MOODS.includes(mood)) bad('기분 값이 올바르지 않습니다');
      const e = { title: text(b.title, '제목', { required: false, max: 100 }), body: text(b.body, '일기', { required: false, max: 10000 }),
        went_well: text(b.went_well, '잘된 점', { required: false, max: 2000 }), to_change: text(b.to_change, '바꿀 점', { required: false, max: 2000 }) };
      if (!e.title && !e.body && !e.went_well && !e.to_change) bad('일기에 한 글자라도 적어 주세요');
      const t = now();
      await q(`INSERT INTO diary_entries (user_id, entry_date, mood, title, body, went_well, to_change, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(user_id, entry_date) DO UPDATE SET mood=excluded.mood, title=excluded.title, body=excluded.body,
           went_well=excluded.went_well, to_change=excluded.to_change, updated_at=excluded.updated_at`)
        .run(uid(), d, mood, e.title, e.body, e.went_well, e.to_change, t, t);
      return pub(await q('SELECT * FROM diary_entries WHERE entry_date = ? AND user_id = ?').get(d, uid()));
    }],
    // 한 해 달력: 달마다 일기 장수와 할 일 완료/전체
    ['GET', /^\/api\/year\/(\d{4})$/, async ([y]) => {
      const rows = {};
      const row = (m) => (rows[m] ??= { month: m, entries: 0, tasks: 0, done: 0 });
      (await q("SELECT substr(entry_date, 1, 7) m, COUNT(*) n FROM diary_entries WHERE user_id = ? AND entry_date LIKE ? GROUP BY m").all(uid(), y + '-%')).forEach((r) => { row(r.m).entries = r.n; });
      (await q("SELECT substr(t.due_date, 1, 7) m, COUNT(*) n, COUNT(c.id) d FROM tasks t LEFT JOIN completions c ON c.task_id = t.id WHERE t.user_id = ? AND t.deleted_at IS NULL AND t.due_date LIKE ? GROUP BY m").all(uid(), y + '-%'))
        .forEach((r) => { Object.assign(row(r.m), { tasks: r.n, done: r.d }); });
      return Object.values(rows).sort((a, b) => a.month.localeCompare(b.month));
    }],
    // 한 달 일기 목록: 날짜별 일기 요약 + 할 일/완료/기록 수
    ['GET', /^\/api\/calendar\/(\d{4}-\d{2})$/, async ([m]) => {
      date(m + '-01', '달');
      const rows = {};
      const row = (d) => (rows[d] ??= { date: d, tasks: 0, done: 0, logs: 0, entry: null });
      const add = async (sql, key) => (await q(sql).all(uid(), m + '-%')).forEach((r) => { row(r.d)[key] = r.n; });
      await add('SELECT due_date d, COUNT(*) n FROM tasks WHERE user_id = ? AND deleted_at IS NULL AND due_date LIKE ? GROUP BY d', 'tasks');
      await add('SELECT t.due_date d, COUNT(*) n FROM tasks t JOIN completions c ON c.task_id = t.id WHERE t.user_id = ? AND t.deleted_at IS NULL AND t.due_date LIKE ? GROUP BY d', 'done');
      await add('SELECT w.work_date d, COUNT(*) n FROM work_logs w JOIN tasks t ON t.id = w.task_id WHERE t.user_id = ? AND t.deleted_at IS NULL AND w.work_date LIKE ? GROUP BY d', 'logs');
      (await q('SELECT entry_date d, mood, title, substr(body, 1, 120) AS excerpt FROM diary_entries WHERE user_id = ? AND entry_date LIKE ?').all(uid(), m + '-%'))
        .forEach(({ d, ...e }) => { row(d).entry = e; });
      return Object.values(rows).sort((a, b) => b.date.localeCompare(a.date));
    }],
    // 실행 기록: 계획 값은 건드리지 않고 시작·종료 시각, 걸린 시간, 막힌 이유를 따로 남긴다.
    // 시작·종료를 둘 다 적으면 걸린 시간은 비워도 계산된다(적으면 그 값을 쓴다)
    ['POST', /^\/api\/tasks\/(\d+)\/logs$/, async ([tid], b) => {
      await task(tid);
      const hasStart = !!b.started_at, hasEnd = !!b.ended_at;
      if (hasStart !== hasEnd) bad('시작 시각과 종료 시각은 함께 적어 주세요');
      let started = null, ended = null, workDate, min = b.minutes;
      if (hasStart) {
        const s = seoulTime(b.started_at, '시작 시각'), e = seoulTime(b.ended_at, '종료 시각');
        if (e <= s) bad('종료 시각은 시작 시각보다 늦어야 합니다');
        started = s.toISOString(); ended = e.toISOString(); workDate = b.started_at.slice(0, 10);
        if (min === undefined || min === null || min === '') min = Math.max(1, Math.round((e - s) / 60000));
      } else workDate = date(b.work_date, '한 날짜');
      const r = await q('INSERT INTO work_logs (task_id, work_date, started_at, ended_at, minutes, note, blocked_reason, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(tid, workDate, started, ended, minutes(min, '걸린 시간', 1), text(b.note, '한 일', { required: false, max: 1000 }), text(b.blocked_reason, '막힌 이유', { required: false, max: 500 }), now());
      return [201, await q('SELECT * FROM work_logs WHERE id = ?').get(r.lastInsertRowid)];
    }],
    ['GET', /^\/api\/tasks\/(\d+)\/logs$/, async ([tid]) => (await task(tid), q('SELECT * FROM work_logs WHERE task_id = ? ORDER BY work_date, id').all(tid))],
    // 완료: 요청 키 + task_id 유일 인덱스로 두 번 눌러도 한 번만 기록
    ['POST', /^\/api\/tasks\/(\d+)\/complete$/, async ([tid], b) => {
      await task(tid);
      const key = text(b.request_key, '요청 키', { max: 100 });
      const r = await q('INSERT INTO completions (task_id, request_key, done_date, completed_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING').run(tid, key, date(b.done_date ?? seoulToday(), '완료일'), now());
      const c = await q('SELECT * FROM completions WHERE task_id = ?').get(tid);
      if (!c) throw new HttpError(409, '이 요청 키는 다른 할 일에 이미 쓰였습니다. 새로고침한 뒤 다시 눌러 주세요');
      return r.changes ? [201, { ...c, message: '완료로 바꿨습니다' }] : [200, { ...c, message: '이미 완료로 기록되어 있습니다' }];
    }],
    // 완료 취소: 진행 중으로 되돌린다(완료 기록을 지우므로 회고 완료 수도 함께 줄어든다)
    ['DELETE', /^\/api\/tasks\/(\d+)\/complete$/, async ([tid]) => {
      await task(tid);
      const r = await q('DELETE FROM completions WHERE task_id = ?').run(tid);
      return { task_id: Number(tid), message: r.changes ? '진행 중으로 되돌렸습니다' : '이미 진행 중입니다' };
    }],
    ['GET', /^\/api\/plans\/(\d+)\/review\/(\w+)$/, async ([pid, metric]) => {
      await plan(pid);
      if (!METRICS[metric]) throw new HttpError(404, '없는 돌아보기 항목입니다');
      return (await tasksOf(pid)).filter(METRICS[metric]);
    }],
    // 내 자료만. user_id·비밀번호 해시·세션은 내보내지 않는다
    ['GET', /^\/api\/export$/, async () => {
      const u = uid(), mine = 'SELECT id FROM tasks WHERE user_id = ' + Number(u);
      const all = async (t, where, order = 'id') => (await q(`SELECT * FROM ${t} WHERE ${where} ORDER BY ${order}`).all()).map(({ user_id, ...r }) => r);
      const plans = await all('plans', 'user_id = ' + Number(u));
      return { schema: 'pds-schema-v2', exported_at: now(), timezone: 'Asia/Seoul',
        plans, plan_revisions: await all('plan_revisions', 'plan_id IN (SELECT id FROM plans WHERE user_id = ' + Number(u) + ')'),
        tasks: await all('tasks', 'user_id = ' + Number(u)), task_tags: await all('task_tags', 'task_id IN (' + mine + ')', 'task_id, tag'),
        work_logs: await all('work_logs', 'task_id IN (' + mine + ')'), completions: await all('completions', 'task_id IN (' + mine + ')'),
        diary_entries: await all('diary_entries', 'user_id = ' + Number(u)),
        experiments: await all('experiments', 'user_id = ' + Number(u)), day_records: await all('day_records', 'user_id = ' + Number(u)),
        rule_changes: await all('rule_changes', 'user_id = ' + Number(u)),
        reviews: await Promise.all(plans.filter((p) => !p.deleted_at).map(async (p) => ({ plan_id: p.id, ...review(await tasksOf(p.id)) }))) };
    }],
  ];

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', ...headers });
      res.end(JSON.stringify(body));
    };
    try {
      if (url.pathname.startsWith('/api/')) {
        // 다른 사이트가 보낸 쓰기 요청 거부(CSRF): 브라우저가 붙이는 Origin이 이 서버 주소와 다르면 막는다
        const origin = req.headers.origin;
        if (origin && req.method !== 'GET' && req.method !== 'HEAD' && new URL(origin).host !== req.headers.host) return send(403, { error: '허용되지 않는 출처의 요청입니다' });
        const sid = readCookie(req, 'sid');
        const user = sid ? (await q('SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?').get(tokenHash(sid), now())) ?? null : null;
        if (!user && !PUBLIC_API.test(url.pathname)) return send(401, { error: '로그인이 필요합니다' });
        const ctx = { user, sid, ip: ipOf(req), secure: req.headers['x-forwarded-proto'] === 'https', headers: {} };
        const matches = routes.map(([m, re, fn]) => [m, url.pathname.match(re), fn]).filter(([, m]) => m);
        if (!matches.length) return send(404, { error: '없는 주소입니다' });
        const hit = matches.find(([m]) => m === req.method);
        if (!hit) return send(405, { error: '허용되지 않는 요청입니다' }, { Allow: matches.map(([m]) => m).join(', ') });
        let body = {};
        if (req.method === 'POST' || req.method === 'PUT') {
          let raw = '';
          for await (const chunk of req) { raw += chunk; if (raw.length > 100_000) throw new HttpError(413, '요청이 너무 큽니다'); }
          try { body = raw ? JSON.parse(raw) : {}; } catch { bad('JSON 형식이 잘못되었습니다'); }
          if (!body || typeof body !== 'object') bad('JSON 객체를 보내 주세요');
        }
        const out = await als.run(user?.id, () => hit[2](hit[1].slice(1), body, url.searchParams, ctx));
        const [status, data] = Array.isArray(out) && typeof out[0] === 'number' ? out : [200, out];
        const extra = url.pathname === '/api/export' ? { 'Content-Disposition': `attachment; filename="pds-export-${seoulToday()}.json"` } : {};
        return send(status, data, { ...extra, ...ctx.headers });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: '허용되지 않는 요청입니다' });
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!/^[\w.-]+$/.test(file)) return send(404, { error: '없는 주소입니다' });
      const data = await readFile(join(PUBLIC, file)).catch(() => null);
      if (!data) return send(404, { error: '없는 주소입니다' });
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Security-Policy': "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com", 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' }); // 고친 화면 파일이 새로고침 때 바로 반영되게
      res.end(data);
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message });
      console.error(e);
      send(500, { error: '서버 오류가 났습니다' });
    }
  };
}

if (import.meta.main) {
  const port = Number(process.env.PORT || 3000);
  createServer(createApp(await openDb())).listen(port, () => console.log(`http://localhost:${port}`));
}
