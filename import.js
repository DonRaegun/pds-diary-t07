// 6번 기록 가져오기: 6번 다이어리의 내보내기(JSON)를 로그인한 내 계정으로 옮긴다.
// 번호(id)는 새로 매기고 서로 가리키는 번호도 같이 바꾼다. 한 번에 다 들어가거나 하나도 안 들어간다(batch).
const MAX_ROWS = 5000;
// 표마다: 내 번호를 붙일 열(own), 다른 표를 가리키는 열(refs: 열 → 가리키는 표)
const TABLES = [
  ['plans', { own: true, refs: { carried_from_plan_id: 'plans' } }],
  ['plan_revisions', { refs: { plan_id: 'plans' } }],
  ['tasks', { own: true, refs: { plan_id: 'plans' } }],
  ['task_tags', { refs: { task_id: 'tasks' }, noId: true }],
  ['work_logs', { refs: { task_id: 'tasks' } }],
  ['completions', { refs: { task_id: 'tasks' } }],
  ['diary_entries', { own: true }],
];

export function importRoutes({ q, batch, uid, HttpError, bad }) {
  return [['POST', /^\/api\/import$/, async (_, b) => {
    const u = uid();
    for (const [t] of TABLES) if (b[t] !== undefined && (!Array.isArray(b[t]) || b[t].length > MAX_ROWS)) bad(`${t}: 목록(${MAX_ROWS}건 이하)이어야 합니다. 6번의 「내보내기(JSON)」 파일을 그대로 올려 주세요`);
    if (!Array.isArray(b.plans) && !Array.isArray(b.tasks) && !Array.isArray(b.diary_entries)) bad('6번 내보내기 파일이 아닙니다');
    // 이미 쓰던 계정에 섞이면 번호·날짜가 부딪히므로 비어 있는 계정에만 가져온다
    for (const t of ['plans', 'tasks', 'diary_entries']) if ((await q(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?`).get(u)).n) throw new HttpError(409, '이미 자료가 있는 계정입니다. 6번 기록은 새로 가입한 빈 계정에만 가져올 수 있습니다');
    const maps = {}, stmts = [], counts = {};
    for (const [t, opt] of TABLES) {
      const cols = (await q(`PRAGMA table_info(${t})`).all()).map((c) => c.name); // 열 이름은 실제 DB에서만 가져온다(올린 파일의 이름은 쓰지 않음)
      const base = opt.noId ? 0 : (await q(`SELECT COALESCE(MAX(id), 0) AS m FROM ${t}`).get()).m;
      maps[t] = new Map();
      counts[t] = 0;
      for (const row of b[t] ?? []) {
        if (!row || typeof row !== 'object') bad(`${t}: 잘못된 줄이 있습니다`);
        const r = {};
        for (const c of cols) if (c in row && (row[c] === null || ['string', 'number'].includes(typeof row[c]))) r[c] = row[c];
        if (!opt.noId) { if (!Number.isInteger(row.id)) bad(`${t}: id가 없는 줄이 있습니다`); r.id = base + maps[t].size + 1; maps[t].set(row.id, r.id); }
        if (opt.own) r.user_id = u;
        for (const [c, to] of Object.entries(opt.refs ?? {})) {
          if (r[c] === null || r[c] === undefined) continue;
          const nid = maps[to].get(r[c]);
          if (!nid) { if (c === 'carried_from_plan_id') { r[c] = null; continue; } bad(`${t}: 파일 안에 없는 ${to} 번호(${r[c]})를 가리킵니다`); }
          r[c] = nid;
        }
        if (t === 'completions') r.request_key = `import-${u}-${row.request_key ?? row.id}`; // 요청 키는 전체에서 하나뿐이어야 한다
        const keys = Object.keys(r);
        stmts.push([`INSERT INTO ${t} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map((k) => r[k])]);
        counts[t]++;
      }
    }
    if (!stmts.length) bad('가져올 자료가 없습니다');
    try { await batch(stmts); } catch (e) { throw new HttpError(400, '가져오지 못했습니다(아무것도 들어가지 않았습니다): ' + String(e.message).slice(0, 160)); }
    return [201, { imported: counts }];
  }]];
}
