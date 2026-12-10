// 5일 점검: 질문 한 문장·지표 한 개·계산 규칙·계획 규칙을 1일차에 정하고, 서로 다른 날짜 5일을 기록하며,
// 2일차 뒤·3일차 앞에서 계획 규칙을 딱 한 번 바꾼다. 모든 SQL에 user_id 조건이 붙는다(내 것만).
export const METRIC = {
  metric_name: '하루 계획 오차',
  unit: '분',
  calc_rule: '하루 계획 오차(분) = |그날 실제로 일한 시간(분) − 그날 계획했던 시간(분)|. 작을수록 계획이 현실에 가깝다. 비교는 항상 이 계산으로만 한다.',
};
export const RULES = {
  missing: '계획 시간이나 실제 시간이 비어 있으면 저장하지 않고 거절합니다(0으로 채우지 않음). 기록 없는 날은 평균에서 빼고 「기록 없음」으로 둡니다.',
  duplicate: '같은 날짜(서울 기준)에는 기록 한 건만 둘 수 있습니다. 두 번째 입력은 409로 거절하고 첫 기록을 그대로 둡니다.',
  outlier: '그날 오차가 60분 이상이면서 나머지 날 오차 평균의 3배를 넘으면 「튀는 값」 표시만 합니다. 평균에서 빼지 않습니다. 하루 1440분(24시간)을 넘는 값은 거절합니다.',
  rounding: '평균은 소수 둘째 자리에서 반올림(0.05는 올림)하여 소수 첫째 자리까지 보여 줍니다. 개별 값은 정수 분입니다.',
};
export const MAX_DAYS = 5;
const MAX_MIN = 1440;
const round1 = (x) => Math.round((x + 1e-9) * 10) / 10;
const avg = (a) => (a.length ? round1(a.reduce((s, v) => s + v, 0) / a.length) : null);

// h: server.js의 HttpError·검사 함수 묶음. 반환값은 server.js의 routes 배열에 이어 붙인다
export function experimentRoutes({ q, uid, now, seoulToday, HttpError, bad, text, date, minutes }) {
  const records = async () => (await q('SELECT id, record_date, planned_minutes, actual_minutes, note, created_at FROM day_records WHERE user_id = ? ORDER BY record_date, id').all(uid()))
    .map((r, i) => ({ ...r, day_no: i + 1, error_minutes: Math.abs(r.actual_minutes - r.planned_minutes) }));
  const part = (rs) => ({ days: rs.length, planned_sum: rs.reduce((s, r) => s + r.planned_minutes, 0), actual_sum: rs.reduce((s, r) => s + r.actual_minutes, 0),
    error_sum: rs.reduce((s, r) => s + r.error_minutes, 0), error_avg: avg(rs.map((r) => r.error_minutes)) });

  async function view() {
    const exp = await q('SELECT * FROM experiments WHERE user_id = ?').get(uid());
    const rs = await records();
    for (const r of rs) { // 튀는 값: 표시만 한다(평균에서 빼지 않음)
      const others = rs.filter((x) => x !== r).map((x) => x.error_minutes), base = others.length ? others.reduce((s, v) => s + v, 0) / others.length : 0;
      r.outlier = others.length > 0 && r.error_minutes >= 60 && r.error_minutes > 3 * base;
    }
    const ch = await q('SELECT changed_at, reason, old_rule, new_rule, after_record1_id, after_record2_id FROM rule_changes WHERE user_id = ?').get(uid()) ?? null;
    const out = { today: seoulToday(), max_days: MAX_DAYS, metric: METRIC, rules: RULES, experiment: null, records: rs, rule_change: ch, summary: part(rs) };
    if (exp) out.experiment = { question: exp.question, plan_rule_at_start: exp.plan_rule, created_at: exp.created_at, current_plan_rule: ch ? ch.new_rule : exp.plan_rule };
    if (ch) {
      const before = part(rs.filter((r) => r.day_no <= 2)), after = part(rs.filter((r) => r.day_no >= 3));
      out.comparison = { metric: METRIC.metric_name, unit: METRIC.unit, calc_rule: METRIC.calc_rule, before, after,
        diff_error_avg: before.days && after.days ? round1(after.error_avg - before.error_avg) : null };
    }
    return out;
  }
  const started = async () => { if (!await q('SELECT 1 AS x FROM experiments WHERE user_id = ?').get(uid())) throw new HttpError(409, '먼저 1일차에 질문과 계획 규칙을 정하세요'); };

  return [
    ['GET', /^\/api\/experiment$/, async () => view()],
    ['POST', /^\/api\/experiment$/, async (_, b) => {
      const question = text(b.question, '이 점검으로 답하려는 질문 한 문장', { max: 300 }), rule = text(b.plan_rule, '계획 규칙', { max: 300 });
      // user_id가 UNIQUE라 동시에 두 번 눌러도 하나만 들어간다
      const r = await q('INSERT INTO experiments (user_id, question, plan_rule, created_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO NOTHING').run(uid(), question, rule, now());
      if (!r.changes) throw new HttpError(409, '이미 정했습니다. 질문과 계획 규칙은 1일차에 한 번만 정하고 고치지 않습니다');
      return [201, await view()];
    }],
    ['POST', /^\/api\/experiment\/records$/, async (_, b) => {
      const day = b.record_date === undefined || b.record_date === '' ? seoulToday() : date(b.record_date, '날짜');
      if (day > seoulToday()) bad('오늘(서울)보다 뒤의 날짜는 기록할 수 없습니다');
      for (const [k, name] of [['planned_minutes', '계획한 시간'], ['actual_minutes', '실제로 일한 시간']]) if (b[k] === undefined || b[k] === null || b[k] === '') bad(`${name}(분)은(는) 비워 둘 수 없습니다`);
      const planned = minutes(b.planned_minutes, '계획한 시간(분)', 0, MAX_MIN), actual = minutes(b.actual_minutes, '실제로 일한 시간(분)', 0, MAX_MIN);
      const note = text(b.note, '메모', { required: false, max: 500 });
      await started();
      const rs = await records();
      if (rs.length >= MAX_DAYS) throw new HttpError(409, `${MAX_DAYS}일 기록이 이미 찼습니다`);
      if (rs.some((r) => r.record_date === day)) throw new HttpError(409, '이 날짜에는 이미 기록이 있습니다. 같은 날짜는 한 건만 둡니다');
      if (rs.length && day < rs[rs.length - 1].record_date) bad('이전 기록보다 앞선 날짜는 넣을 수 없습니다');
      if (rs.length === 2 && !await q('SELECT 1 AS x FROM rule_changes WHERE user_id = ?').get(uid())) throw new HttpError(409, '3일차 기록 전에 계획 규칙을 하나만 바꿔 기록하세요');
      // 개수 확인과 넣기를 한 문장으로 해서 동시에 눌러도 5건을 넘지 않는다. (user_id, record_date)는 UNIQUE
      const r = await q('INSERT INTO day_records (user_id, record_date, planned_minutes, actual_minutes, note, created_at) SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM day_records WHERE user_id = ?) < ? ON CONFLICT DO NOTHING')
        .run(uid(), day, planned, actual, note, now(), uid(), MAX_DAYS);
      if (!r.changes) throw new HttpError(409, '이 날짜에는 이미 기록이 있거나 5일 기록이 찼습니다');
      return [201, await view()];
    }],
    ['POST', /^\/api\/experiment\/rule-change$/, async (_, b) => {
      const reason = text(b.reason, '바꾼 이유', { max: 500 }), rule = text(b.new_rule, '새 계획 규칙', { max: 300 });
      await started();
      const exp = await q('SELECT plan_rule FROM experiments WHERE user_id = ?').get(uid()), rs = await records();
      if (rs.length !== 2) throw new HttpError(409, `2일차 기록을 남긴 뒤, 3일차 기록 전에만 바꿀 수 있습니다 (지금 기록 ${rs.length}일)`);
      if (rule === exp.plan_rule) bad('새 계획 규칙이 기존 규칙과 같습니다');
      const r = await q('INSERT INTO rule_changes (user_id, changed_at, reason, old_rule, new_rule, after_record1_id, after_record2_id) VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id) DO NOTHING')
        .run(uid(), now(), reason, exp.plan_rule, rule, rs[0].id, rs[1].id);
      if (!r.changes) throw new HttpError(409, '계획 규칙은 한 번만 바꿉니다');
      return [201, await view()];
    }],
  ];
}
