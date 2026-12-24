// 「你不在時發生的事」：離開超過半小時再回來，先看到這段時間的結果。
import type { Db, Query, Row } from './db.ts';

export type News = {
  kind: 'merged' | 'undone' | 'restored' | 'decided' | 'helped' | 'joined';
  at: string;
  who: string;
  memberId: number;
  title: string;
  /** 任務的白話說明，或決定的結果 */
  text: string | null;
};
export type Away = { since: string; items: News[]; more: number };

const LIMIT = 12;

/** 使用者正在看這個專案。離開夠久才算「不在」，不然每次切分頁都跳出來。 */
export async function lookAt(q: Query, member: number, project: number) {
  await q(
    `insert into wall.visits (member_id, project_id) values ($1, $2) on conflict (member_id, project_id) do update
       set away_from = case when wall.visits.seen_at < now() - interval '30 minutes' then wall.visits.seen_at else wall.visits.away_from end, seen_at = now()
       where wall.visits.seen_at < now() - interval '30 seconds'`,
    [member, project],
  );
}

export async function markRead(db: Db, me: Row, project: number) {
  await db.tx((q) => q(`update wall.visits set away_from = null where member_id = $1 and project_id = $2`, [me.id, project]));
}

export async function readAway(q: Query, member: number, project: number): Promise<Away | null> {
  const [visit] = await q(`select greatest(away_from, now() - interval '14 days') as since from wall.visits where member_id = $1 and project_id = $2 and away_from is not null`, [member, project]);
  if (!visit) return null;
  const rows = await q(
    `select 'merged' as kind, t.done_at as at, m.name as who, m.id as member_id, t.title, coalesce(t.summary, case when t.merge_state = 'merged' then t.merge_note end) as text
       from wall.tasks t join wall.members m on m.id = t.member_id where t.project_id = $1 and t.status = 'done' and t.done_at > $2 and t.title is not null
     union all
     select case when u.back then 'restored' else 'undone' end, u.updated_at, m.name, m.id, t.title, null
       from wall.undos u join wall.members m on m.id = u.member_id join wall.tasks t on t.id = u.task_id where u.project_id = $1 and u.state = 'done' and u.updated_at > $2
     union all
     select case when c.kind = 'help' then 'helped' else 'decided' end, c.decided_at, m.name, m.id, c.title,
         case when c.kind = 'help' then c.result when c.status = 'yes' then '同意' when c.kind = 'plan' then '維持原樣' else '不同意' end
       from wall.cards c join wall.members m on m.id = c.member_id where c.project_id = $1 and c.decided_at > $2
         and (c.status in ('yes','no') or (c.kind = 'help' and c.status = 'closed'))
     union all
     select 'joined', min(d.created_at), m.name, m.id, '', null from wall.members m join wall.devices d on d.member_id = m.id join wall.device_projects x on x.device_id = d.id
       where x.project_id = $1 and m.active and m.id <> $3 group by m.id having min(d.created_at) > $2
     order by at desc`,
    [project, visit.since, member],
  );
  if (!rows.length) return null;
  return {
    since: new Date(visit.since).toISOString(),
    items: rows.slice(0, LIMIT).map((r) => ({ kind: r.kind, at: new Date(r.at).toISOString(), who: r.who, memberId: r.member_id, title: r.title ?? '', text: r.text ?? null })),
    more: Math.max(0, rows.length - LIMIT),
  };
}
