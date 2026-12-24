// 還原已經併回主線的任務。網站只記錄要還原哪幾段，真正動手的是接上這個專案的電腦。
import type { Db, Query, Row } from './db.ts';
import { describeTask, idList, lock, notify, UserError, type Device } from './shared.ts';

/** 把主線從 from 變成 to 的修改，疊到現在的主線上 */
export type UndoJob = { id: number; title: string; back: boolean; steps: { from: string; to: string }[] };
export type UndoReport = { id: number; state: 'running' | 'failed' | 'done'; note: string; main: string };
export type UndoState = {
  /** ready 可以還原；undone 已經還原，可以加回來 */
  state: 'ready' | 'undone' | 'asked' | 'running' | 'failed';
  back: boolean;
  note: string | null;
  who: string | null;
  /** 當時一起併回主線、會一起還原的其他任務 */
  with: string[];
  /** 隊友正在改同一個地方，還原後他們合併時會衝突 */
  clash: string[];
  /** 最後一次併回前後的版本，在 GitHub 上看改了什麼 */
  diff: string;
};

/** 電腦做到一半關掉，就不會再回報了。 */
const LOST = `state = 'running' and updated_at < now() - interval '30 minutes'`;

/** 併回主線時記下前後的版本，以及這次包含哪些任務。 */
export async function recordMerge(q: Query, task: Row, from: string, to: string, note: string) {
  const [merge] = await q(
    `insert into wall.merges (project_id, member_id, from_sha, to_sha, note) values ($1, $2, $3, $4, $5) returning id`,
    [task.project_id, task.member_id, from, to, note],
  );
  await q(
    `update wall.claims set merge_id = $1 where device_id = $2 and workspace = $3 and release_reason = 'merged' and merge_id is null and released_at > now() - interval '10 minutes'`,
    [merge.id, task.device_id, task.workspace],
  );
}

const mergesOf = (q: Query, task: number, undone: boolean) =>
  q(
    `select m.* from wall.merges m where (m.undone_at is not null) = $2 and exists (select 1 from wall.claims c where c.merge_id = m.id and c.task_id = $1) order by m.id`,
    [task, undone],
  );

async function ask(q: Query, project: number, task: number, me: number, back: boolean) {
  await q(`update wall.undos set state = 'failed', note = '那台電腦沒有回報' where ${LOST}`);
  if (!(await mergesOf(q, task, back)).length) throw new UserError(back ? '這個任務沒有被還原過' : '找不到這個任務併回主線的紀錄，不能自動還原', 409);
  const [open] = await q(`select t.title from wall.undos u join wall.tasks t on t.id = u.task_id where u.project_id = $1 and u.state in ('asked','running')`, [project]);
  if (open) throw new UserError(`正在處理「${open.title ?? '另一個任務'}」，等它好了再按`, 409);
  await q(`insert into wall.undos (project_id, task_id, member_id, back) values ($1, $2, $3, $4)`, [project, task, me, back]);
}

/** 在網頁上按「還原」或「加回來」。任何成員都可以按，因為還原本身也能加回來。 */
export async function askUndo(db: Db, id: number, me: Row, back: boolean) {
  await db.tx(async (q) => {
    await lock(q);
    const [task] = await q(`select id, project_id from wall.tasks where id = $1 and project_id is not null`, [id]);
    if (!task) throw new UserError('找不到這個任務', 404);
    await ask(q, task.project_id, id, me.id, back);
  });
}

/** 還沒開始就取消；失敗的就把訊息收起來。 */
export async function dropUndo(db: Db, id: number) {
  await db.tx(async (q) => {
    await lock(q);
    const [running] = await q(`select 1 from wall.undos where task_id = $1 and state = 'running' and not (${LOST})`, [id]);
    if (running) throw new UserError('已經在做了，現在不能取消', 409);
    await q(`delete from wall.undos where task_id = $1 and state in ('asked','failed','running')`, [id]);
  });
}

/** 使用者跟 AI 說要還原。沒說哪一個，就是他最近併回主線的那個。做不到就告訴 AI，不能讓同步失敗。 */
export async function askUndoByAi(q: Query, task: Row, want: { task: number | null; back: boolean }) {
  const [found] = await q(
    `select t.id, t.title from wall.tasks t join wall.claims c on c.task_id = t.id join wall.merges m on m.id = c.merge_id
     where t.project_id = $1 and (m.undone_at is not null) = $2 and (t.id = $3 or ($3::int is null and t.member_id = $4)) order by m.id desc limit 1`,
    [task.project_id, want.back, want.task, task.member_id],
  );
  const say = (text: string) => notify(q, task.id, `undo:${task.id}:${Date.now()}`, text);
  if (!found) return say(`找不到可以${want.back ? '加回來' : '還原'}的任務。請告訴使用者到協作牆的「完成」看有哪些。`);
  try {
    await ask(q, task.project_id, found.id, task.member_id, want.back);
    await say(`開始${want.back ? '加回來' : '還原'}：任務 ${found.id}「${found.title ?? ''}」。`);
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    await say(`沒有${want.back ? '加回來' : '還原'}：${err.message}`);
  }
}

/** 輪到這台電腦做嗎？優先給按的人自己的電腦；他的電腦都沒開，就給任何一台有開的。 */
export async function takeUndo(q: Query, project: number, device: Device): Promise<UndoJob | null> {
  const [undo] = await q(
    `update wall.undos u set state = 'running', device_id = $2, updated_at = now(), note = null
     where u.project_id = $1 and u.state = 'asked' and (u.member_id = $3 or not exists (
       select 1 from wall.devices d join wall.device_projects x on x.device_id = d.id
       where d.member_id = u.member_id and d.revoked_at is null and x.project_id = $1 and x.last_seen_at > now() - interval '2 minutes'))
     returning u.*`,
    [project, device.id, device.member_id],
  );
  if (!undo) return null;
  const [task] = await q(`select title from wall.tasks where id = $1`, [undo.task_id]);
  const merges = await mergesOf(q, undo.task_id, undo.back);
  // 還原從最新的往回退；加回來照原本的順序。
  const steps = undo.back ? merges.map((m) => ({ from: m.from_sha, to: m.to_sha })) : merges.reverse().map((m) => ({ from: m.to_sha, to: m.from_sha }));
  return { id: undo.id, title: task.title ?? `任務 ${undo.task_id}`, back: undo.back, steps };
}

export async function reportUndo(q: Query, device: Device, report: UndoReport) {
  const [undo] = await q(
    `update wall.undos set state = $3, note = $4, updated_at = now() where id = $1 and device_id = $2 and state = 'running' returning *`,
    [report.id, device.id, report.state, report.note],
  );
  if (!undo || report.state !== 'done') return;
  const merges = await q(
    `update wall.merges m set undone_at = case when $2 then null else now() end
     where (m.undone_at is not null) = $2 and exists (select 1 from wall.claims c where c.merge_id = m.id and c.task_id = $1) returning id`,
    [undo.task_id, undo.back],
  );
  if (report.main) await q(`update wall.projects set main_sha = $2 where id = $1`, [undo.project_id, report.main]);
  // 正在改同一個地方的人，合併時會衝突，先讓他的 AI 知道。
  const [task] = await q(`select t.*, m.name as who from wall.tasks t join wall.members m on m.id = t.member_id where t.id = $1`, [undo.task_id]);
  const [me] = await q(`select name from wall.members where id = $1`, [undo.member_id]);
  const touched = await q(
    `select distinct o.task_id, o.file from wall.claims c join wall.claims o on o.file = c.file and ${SAME_SPOT}
     where c.merge_id in ${idList} and o.released_at is null and o.kind in ('hold','edit')`,
    [JSON.stringify(merges.map((m) => m.id))],
  );
  for (const t of touched) {
    await notify(q, t.task_id, `undone:${undo.id}:${t.file}`, `${me.name} 把 ${describeTask(task)} ${undo.back ? '加回主線' : '從主線還原'}了，動到你也在改的 ${t.file}。先把最新主線合併進你的分支，再繼續改。`, true);
  }
}

const SAME_SPOT = `(c.unit = o.unit or c.unit = '*' or o.unit = '*')`;

/** 任務牆上每個任務的還原狀態。沒有紀錄的（例如自己用 Git 推的）就沒有。 */
export async function readUndos(q: Query, project: number): Promise<Map<number, UndoState>> {
  const merged = await q(
    `select c.task_id, bool_and(m.undone_at is not null) as undone, (array_agg(m.from_sha || '...' || m.to_sha order by m.id desc))[1] as diff,
       (select string_agg(distinct coalesce(t.title, '任務 ' || t.id), '；') from wall.claims x join wall.tasks t on t.id = x.task_id
         where x.merge_id = any(array_agg(m.id)) and x.task_id <> c.task_id) as others
     from wall.claims c join wall.merges m on m.id = c.merge_id where m.project_id = $1 and m.created_at > now() - interval '14 days' group by c.task_id`,
    [project],
  );
  if (!merged.length) return new Map();
  const clashes = await q(
    `select distinct c.task_id, o.file, m.name as who from wall.claims c join wall.claims o on o.file = c.file and ${SAME_SPOT}
     join wall.tasks t on t.id = o.task_id join wall.members m on m.id = t.member_id
     where c.merge_id is not null and t.project_id = $1 and o.released_at is null and o.kind in ('hold','edit')`,
    [project],
  );
  const asks = await q(
    `select distinct on (u.task_id) u.*, m.name as who, (${LOST}) as lost from wall.undos u join wall.members m on m.id = u.member_id where u.project_id = $1 order by u.task_id, u.id desc`,
    [project],
  );
  return new Map(
    merged.map((row) => {
      const last = asks.find((u) => u.task_id === row.task_id);
      const open = last && last.state !== 'done' ? last : null;
      return [row.task_id, {
        state: open ? (open.lost ? 'failed' : open.state) : row.undone ? 'undone' : 'ready',
        back: open ? open.back : row.undone,
        note: open?.lost ? '那台電腦沒有回報' : open?.note ?? null,
        who: last?.who ?? null,
        diff: row.diff,
        with: row.others?.split('；') ?? [],
        clash: clashes.filter((c) => c.task_id === row.task_id).map((c) => `${c.who} 的 ${c.file}`),
      }];
    }),
  );
}
