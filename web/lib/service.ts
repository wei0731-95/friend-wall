import { randomBytes } from 'node:crypto';
import {
  cardLines, checkMajor, cleanItems, cleanPlan, cleanText, closeHelp, markRecorded, raiseHelp, readCards, settleCards, stuck, takeRecords, writeCard,
  type Card, type CardText, type Item, type PlanEdit,
} from './cards.ts';
import type { Db, Query, Row } from './db.ts';
import {
  asUnit, CLAIM, describeTask, idList, idleMinutes, ids, int, lock, notify, sameWorkspace, settleBlocks, sha256, str, TOOL_NAMES, UserError, where, type Device,
} from './shared.ts';
import { overlaps, unitLabel, type Unit } from './units.ts';

export { UserError };

/** 一面牆只給一個 repo 用，避免不同專案的檔名混在一起。 */
async function checkRepo(q: Query, repo: string) {
  if (!repo) return;
  await q(`insert into wall.meta (key, value) values ('repo', $1) on conflict (key) do nothing`, [repo]);
  const [row] = await q(`select value from wall.meta where key = 'repo'`);
  if (row.value.toLowerCase() !== repo.toLowerCase()) throw new UserError(`這面牆是給 ${row.value} 用的，不能連到 ${repo}`, 409);
}

export type Conflict = {
  file: string;
  unit: string;
  who: string;
  tool: string;
  title: string | null;
  idleMinutes: number;
  kind: 'hold' | 'edit';
  /** 對方也正在等我：兩邊互等 */
  mutual: boolean;
};
export type OpenClaim = { id: number; file: string; unit: string; hash: string | null; lines: number | null; main: string | null; branch: string; mine: boolean };
export type SyncBody = {
  repo?: string;
  event: 'start' | 'prompt' | 'tool' | 'stop' | 'end' | 'watch';
  session?: string;
  tool?: string;
  workspace: string;
  branch: string;
  check?: Unit[];
  /** 目前所有還沒併回主線的修改；main 是比對時的主線版本 */
  scan?: { units: Unit[]; main: string; items?: Item[]; plan?: PlanEdit | null };
  /** 內容已經出現在主線上的登記 */
  merged?: number[];
  /** 分支已經刪掉的登記 */
  dropped?: number[];
  begin?: { title: string; files: string[]; todo?: number };
  /** AI 寫的卡片文字、求助、改計劃 */
  cards?: CardText[];
  /** 同一個指令連續失敗三次；後來成功了就送 fixed */
  stuck?: string;
  fixed?: string;
  /** 使用者說可以併回主線了 */
  mergeAsked?: boolean;
  /** 併回主線做到哪 */
  report?: MergeReport;
  /** 這個工作目錄拿到最新主線了沒 */
  place?: 'latest' | 'dirty' | 'conflict';
  recorded?: number[];
  unrecorded?: number[];
};
export type MergeReport = { state: 'running' | 'gated' | 'failed' | 'merged'; note: string; help?: string };
export type SyncResult = {
  decision: 'allow' | 'deny';
  conflicts: Conflict[];
  notices: string[];
  /** 一定要先讀到才能繼續改的事 */
  urgent: string[];
  overview: string | null;
  needsTitle: boolean;
  claims: OpenClaim[];
  /** 有人看過的最新主線。本機沒有這個版本，就代表該抓新的了。 */
  main: string | null;
  /** 這個工作目錄還有沒有需要背景程式顧著的事 */
  busy: boolean;
  /** 這個工作目錄有 AI 正在做，先不要動它的檔案 */
  working: boolean;
  /** 還不能併回主線的原因；只有送了 scan 才算得出來 */
  gate: string[] | null;
  /** 背景程式現在可以開始併回主線 */
  merge: boolean;
  title: string | null;
  /** 要寫進 PLAN.md 的決定 */
  records: { id: number; text: string }[];
};

function cleanUnits(list: unknown): Unit[] {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 2000).flatMap((u) => {
    const file = str(u?.file, 500).replaceAll('\\', '/');
    const unit = str(u?.unit, 200);
    if (!file || !/^(\*|L|[SCV]:.+)$/.test(unit)) return [];
    return [{ file, unit, start: int(u.start), end: int(u.end), hash: str(u.hash, 64) || null, lines: int(u.lines) }];
  });
}

/** 沒動手的登記逾時就釋出。沒有排程，靠每次有人同步或看儀表時順便做。 */
async function sweep(q: Query) {
  const rows = await q(
    `update wall.claims c set released_at = now(), release_reason = 'idle' from wall.tasks t
     where t.id = c.task_id and c.released_at is null and c.kind in ('plan','hold')
       and greatest(t.last_active_at, c.created_at) < now() - make_interval(secs => $1::float8)
     returning c.*`,
    [idleMinutes() * 60],
  );
  for (const r of rows) {
    await notify(q, r.task_id, `idle:${r.id}`, `你登記的 ${where(r)} 太久沒有動作，已自動釋出。要繼續改的話直接改，會重新登記。`);
  }
  if (rows.length) await settleBlocks(q, 'idle');
  await settleCards(q);
}

// 還在等隊友，或隊友剛好了、但還沒叫 AI 繼續
const NOT_WAITING = `not exists (select 1 from wall.blocks b where b.blocked_task = t.id and (b.resolved_at is null or b.resolved_at > (
           select max(n.last_active_at) from wall.tasks n where n.device_id = t.device_id and n.workspace = t.workspace)))`;

/** 有修改併回主線、手上也沒有其他修改，任務就算完成。 */
async function finishTasks(q: Query) {
  await q(
    `update wall.tasks t set status = 'done', done_at = now()
     where t.status = 'doing' and t.turn <> 'working'
       and exists (select 1 from wall.claims c where c.task_id = t.id and c.release_reason = 'merged')
       and not exists (select 1 from wall.claims c where c.task_id = t.id and c.released_at is null and c.kind in ('hold','edit'))
       and ${NOT_WAITING}`,
  );
  // 對話關掉一小時、手上什麼都沒有、也沒在等人的，不用一直留在「進行中」。
  await q(
    `update wall.tasks t set status = 'archived'
     where t.status = 'doing' and t.turn = 'ended' and t.session_id is not null and t.last_active_at < now() - interval '1 hour'
       and not exists (select 1 from wall.claims c where c.task_id = t.id and c.released_at is null)
       and ${NOT_WAITING}`,
  );
}

async function currentTask(q: Query, device: Device, body: SyncBody, create: boolean): Promise<Row | null> {
  const [found] = body.event === 'watch'
    ? await q(
        `select * from wall.tasks where device_id = $1 and workspace = $2 and status not in ('archived','todo')
         order by id desc limit 1`,
        [device.id, body.workspace],
      )
    : await q(
        `select * from wall.tasks where device_id = $1 and session_id = $2 and status not in ('done','archived')
         order by id desc limit 1`,
        [device.id, body.session],
      );
  if (found || !create) return found ?? null;
  const [made] = await q(
    `insert into wall.tasks (member_id, device_id, tool, session_id, workspace, branch, status)
     values ($1, $2, $3, $4, $5, $6, 'session') returning *`,
    [device.member_id, device.id, body.tool ?? 'manual', body.session ?? null, body.workspace, body.branch],
  );
  return made;
}

export async function sync(db: Db, device: Device, input: SyncBody): Promise<SyncResult> {
  const body: SyncBody = {
    event: input.event,
    session: str(input.session, 200),
    tool: input.tool && input.tool in TOOL_NAMES ? input.tool : 'manual',
    workspace: str(input.workspace, 100),
    branch: str(input.branch, 300) || 'HEAD',
    check: input.check && cleanUnits(input.check),
    scan: input.scan && { units: cleanUnits(input.scan.units), main: str(input.scan.main, 64), items: cleanItems(input.scan.items), plan: cleanPlan(input.scan.plan) },
    cards: (Array.isArray(input.cards) ? input.cards : []).slice(0, 10).map(cleanText),
    stuck: str(input.stuck, 80),
    fixed: str(input.fixed, 80),
    report: input.report && ['running', 'gated', 'failed', 'merged'].includes(input.report.state)
      ? { state: input.report.state, note: str(input.report.note, 300), help: str(input.report.help, 120) } : undefined,
    place: ['latest', 'dirty', 'conflict'].includes(input.place as string) ? input.place : undefined,
    merged: ids(input.merged),
    dropped: ids(input.dropped),
    begin: input.begin && {
      title: str(input.begin.title, 80),
      files: (Array.isArray(input.begin.files) ? input.begin.files : []).slice(0, 50).map((f) => str(f, 500)).filter(Boolean),
      todo: int(input.begin.todo) ?? undefined,
    },
  };
  if (!['start', 'prompt', 'tool', 'stop', 'end', 'watch'].includes(body.event)) throw new UserError('不認得的事件');
  if (!body.workspace || (body.event !== 'watch' && !body.session)) throw new UserError('缺少 workspace 或 session');

  return db.tx(async (q) => {
    await lock(q);
    await checkRepo(q, str(input.repo, 200));
    await q(`update wall.devices set last_seen_at = now() where id = $1`, [device.id]);

    const quiet = body.event === 'stop' || body.event === 'end' || body.event === 'watch';
    let task = await currentTask(q, device, body, !quiet || Boolean(body.scan?.units.length));
    if (task && body.event !== 'watch') {
      const turn = { start: 'waiting', stop: 'waiting', end: 'ended' }[body.event as string] ?? 'working';
      [task] = await q(
        `update wall.tasks set last_active_at = now(), turn = $2, branch = $3, workspace = $4 where id = $1 returning *`,
        [task!.id, turn, body.branch, body.workspace],
      );
    }
    await sweep(q);

    if (body.merged!.length) {
      await markMerged(q, body.merged!);
      if (body.scan?.main) await q(`insert into wall.meta (key, value) values ('main', $1) on conflict (key) do update set value = excluded.value`, [body.scan.main]);
    }
    if (body.dropped!.length) await dropClaims(q, device, body);
    if (task && body.begin) task = await beginTask(q, device, body, task);
    if (task && body.scan) await applyScan(q, device, body, task);
    const gate = body.scan ? await checkMajor(q, device, body, task, body.scan.items!, body.scan.plan ?? null) : null;
    if (task) {
      for (const card of body.cards!) await writeCard(q, task, card);
      if (body.stuck) await stuck(q, task, body.stuck);
      if (body.fixed) await closeHelp(q, task.id, '已經修好', (data) => data.command === body.fixed);
      if (input.mergeAsked === true) {
        if (task.cancelled_by) await notify(q, task.id, `cancelled:${task.cancelled_by}`, '這個任務已經被投票取消，不會併回主線。請告訴使用者。');
        else await requestMerge(q, task);
      }
      if (body.report) task = await reportMerge(q, task, body.report);
      if (task!.cancelled_by) gate?.unshift('這個任務已經被投票取消');
    }
    if (body.place) {
      await q(
        `insert into wall.places (device_id, workspace, state) values ($1, $2, $3)
         on conflict (device_id, workspace) do update set state = excluded.state, updated_at = now()`,
        [device.id, body.workspace, body.place],
      );
    }
    await markRecorded(q, ids(input.recorded), ids(input.unrecorded));
    await settleCards(q);

    let conflicts: Conflict[] = [];
    if (task && body.check?.length) conflicts = await checkUnits(q, device, body, task);

    if (task && ['prompt', 'stop', 'end'].includes(body.event)) {
      // 上一輪結束，還沒寫入的登記不會再發生；session 關掉時連預告一起收回。
      const gone = await q(
        `update wall.claims set released_at = now(), release_reason = 'ended'
         where task_id = $1 and released_at is null and not reserved and (kind = 'hold' or ($2::boolean and kind = 'plan')) returning id`,
        [task.id, body.event === 'end'],
      );
      if (gone.length) await settleBlocks(q, 'other');
    }
    await finishTasks(q);

    let notices: Row[] = [];
    let overview: string | null = null;
    if (task && !quiet) {
      notices = (
        await q(
          // 同一個工作目錄裡，已經關掉的對話沒收到的通知，由新對話接手。
          `update wall.notices set delivered_at = now() where delivered_at is null and (task_id = $1
             or task_id in (select id from wall.tasks where device_id = $2 and workspace = $3 and turn = 'ended')) returning id, text, urgent`,
          [task.id, device.id, body.workspace],
        )
      ).sort((a, b) => a.id - b.id);
      if (body.event === 'prompt') overview = await freshOverview(q, device, body, task);
    }

    const open = await q(`select id, file, unit, hash, line_count, main_sha, branch, device_id, workspace, kind from wall.claims where released_at is null`);
    const mine = open.filter((c) => sameWorkspace(c, device.id, body.workspace));
    const [main] = await q(`select value from wall.meta where key = 'main'`);
    const waiting = task ? await q(`select 1 from wall.blocks where blocked_task = $1 and resolved_at is null limit 1`, [task.id]) : [];
    const [now] = await q(
      `select bool_or(turn = 'working' and last_active_at > now() - make_interval(secs => $3::float8) and ($4::int is null or id <> $4)) as working,
         bool_or(merge_state = 'asked') as asked, bool_or(merge_state in ('asked','gated')) as pending
       from wall.tasks where device_id = $1 and workspace = $2 and status in ('session','doing')`,
      [device.id, body.workspace, idleMinutes() * 60, body.event === 'watch' ? null : task?.id ?? null],
    );
    return {
      decision: conflicts.length ? 'deny' : 'allow',
      conflicts,
      notices: notices.filter((n) => !n.urgent).map((n) => n.text),
      urgent: notices.filter((n) => n.urgent).map((n) => n.text),
      overview,
      needsTitle: Boolean(task && !task.title),
      claims: open
        .filter((c) => c.kind === 'edit')
        .map((c) => ({ id: c.id, file: c.file, unit: c.unit, hash: c.hash, lines: c.line_count, main: c.main_sha, branch: c.branch, mine: sameWorkspace(c, device.id, body.workspace) })),
      main: main?.value ?? null,
      busy: mine.some((c) => c.kind !== 'plan') || waiting.length > 0 || Boolean(now.pending),
      working: Boolean(now.working),
      gate,
      merge: body.event === 'watch' && Boolean(now.asked) && !now.working,
      title: task?.title ?? null,
      records: body.event === 'watch' ? await takeRecords(q, device, body.workspace) : [],
    };
  });
}

/** 使用者說可以併了。AI 做完這一輪，那台電腦的背景程式就會開始檢查。 */
async function requestMerge(q: Query, task: Row) {
  if (task.cancelled_by) throw new UserError('這個任務已經被投票取消，不能併回主線');
  await q(`update wall.tasks set merge_state = 'asked', merge_note = null where id = $1 and merge_state is distinct from 'running'`, [task.id]);
}

/** 整個工作目錄一起併，所以同一個目錄裡的任務都更新。 */
async function reportMerge(q: Query, task: Row, report: MergeReport): Promise<Row> {
  await q(
    `update wall.tasks set merge_state = $3, merge_note = $4 where device_id = $1 and workspace = $2 and status in ('session','doing')`,
    [task.device_id, task.workspace, report.state, report.note],
  );
  if (report.state === 'merged') await closeHelp(q, task.id, '已經併回主線', (data) => data.merge);
  if (report.state === 'failed') {
    if (report.help) await raiseHelp(q, task, { title: report.help, detail: report.note, data: { merge: true } });
    await notify(q, task.id, `merge:${task.id}:${Date.now()}`, `這次沒有併回主線：${report.help || report.note}。${report.help ? report.note : ''}`);
  }
  return (await q(`select * from wall.tasks where id = $1`, [task.id]))[0];
}

async function markMerged(q: Query, ids: number[]) {
  const rows = await q(
    `update wall.claims set released_at = now(), release_reason = 'merged'
     where id in ${idList} and released_at is null and kind = 'edit' returning id`,
    [JSON.stringify(ids)],
  );
  if (rows.length) await settleBlocks(q, 'merged');
}

/** 只能放掉自己工作目錄的登記。 */
async function dropClaims(q: Query, device: Device, body: SyncBody) {
  const rows = await q(
    `update wall.claims set released_at = now(), release_reason = 'dropped'
     where id in ${idList} and device_id = $2 and workspace = $3 and released_at is null returning id`,
    [JSON.stringify(body.dropped), device.id, body.workspace],
  );
  if (rows.length) await settleBlocks(q, 'other');
}

async function beginTask(q: Query, device: Device, body: SyncBody, task: Row): Promise<Row> {
  const { title, files, todo } = body.begin!;
  if (todo) {
    const [card] = await q(`select title from wall.tasks where id = $1 and status = 'todo'`, [todo]);
    if (card) {
      await q(`update wall.tasks set status = 'archived' where id = $1`, [todo]);
      body.begin!.title = card.title;
    }
  }
  const name = body.begin!.title || title;
  if (name) {
    // 同一個對話換了新任務：舊的還有沒併回的修改就留著，另開一張。
    const [held] = task.title && task.title !== name
      ? await q(`select 1 from wall.claims where task_id = $1 and released_at is null and kind <> 'plan' limit 1`, [task.id])
      : [];
    if (held) {
      [task] = await q(
        `insert into wall.tasks (member_id, device_id, tool, session_id, workspace, branch, status)
         values ($1, $2, $3, $4, $5, $6, 'doing') returning *`,
        [device.member_id, device.id, body.tool, body.session, body.workspace, body.branch],
      );
    }
    [task] = await q(
      `update wall.tasks set title = $2, status = 'doing', cancelled_by = case when title = $2 then cancelled_by end where id = $1 returning *`,
      [task.id, name],
    );
  }
  await adoptOrphans(q, task);
  await q(`update wall.claims set released_at = now(), release_reason = 'replanned' where task_id = $1 and kind = 'plan' and released_at is null`, [task.id]);
  for (const file of new Set(files.map((f) => f.replaceAll('\\', '/').replace(/^\.\//, '')))) {
    await insertClaim(q, device, body, task, 'plan', { file, unit: '*' });
  }
  await remindSameFile(q, device, body, task, files.map((file) => ({ file, unit: '*' })));
  return task;
}

/** 上一個對話沒寫名稱、或做的是同一件事，然後關掉了：它留下的修改和卡片，接到現在這個任務。有人正在等它的話先不動。 */
async function adoptOrphans(q: Query, task: Row) {
  const rows = await q(
    `select t.id from wall.tasks t where t.device_id = $1 and t.workspace = $2 and t.id <> $3 and (t.title is null or t.title = $4) and t.turn = 'ended' and t.status in ('session','doing')
       and not exists (select 1 from wall.blocks b where t.id in (b.blocked_task, b.blocker_task) and b.resolved_at is null)`,
    [task.device_id, task.workspace, task.id, task.title],
  );
  if (!rows.length || !task.title) return;
  const old = JSON.stringify(rows.map((r) => r.id));
  await q(`update wall.claims set task_id = $2 where released_at is null and task_id in ${idList}`, [old, task.id]);
  await q(`update wall.cards set task_id = $2 where status = 'open' and kind <> 'help' and task_id in ${idList}`, [old, task.id]);
  await q(`update wall.tasks set status = 'archived' where id in ${idList}`, [old]);
}

async function insertClaim(q: Query, device: Device, body: SyncBody, task: Row, kind: string, u: Unit): Promise<Row> {
  const [row] = await q(
    `insert into wall.claims (task_id, device_id, workspace, branch, kind, file, unit, line_start, line_end, hash, line_count, main_sha)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning *`,
    [task.id, device.id, body.workspace, body.branch, kind, u.file, u.unit, u.start ?? null, u.end ?? null, u.hash ?? null, u.lines ?? null, body.scan?.main || null],
  );
  return row;
}

/** 真的要改了：任務移到「進行中」，這個檔案的預告也不用再留。 */
async function started(q: Query, task: Row, files: string[]) {
  await q(`update wall.tasks set status = 'doing', done_at = null where id = $1 and status in ('session','done')`, [task.id]);
  await q(
    `update wall.claims set released_at = now(), release_reason = 'started'
     where task_id = $2 and kind = 'plan' and released_at is null
       and file in (select value from json_array_elements_text($1::text::json))`,
    [JSON.stringify(files), task.id],
  );
}

/** 同一個檔案、不同位置：兩邊都能改，但都要知道。每一對任務每個檔案只提醒一次。 */
async function remindSameFile(q: Query, device: Device, body: SyncBody, task: Row, units: Unit[]) {
  const files = new Set(units.map((u) => u.file));
  const others = (await q(CLAIM)).filter((c) => files.has(c.file) && !sameWorkspace(c, device.id, body.workspace));
  if (!others.length) return;
  const [me] = await q(`select t.*, m.name as who from wall.tasks t join wall.members m on m.id = t.member_id where t.id = $1`, [task.id]);
  for (const c of others) {
    const doing = c.kind === 'plan' ? `打算改 ${c.file}` : `正在改 ${where(c)}`;
    await notify(q, task.id, `same:${c.task_id}:${c.file}`, `${describeTask(c)} ${doing}，還沒併回主線。你可以改同檔案的其他地方，但不要動到對方的部分。`);
    const parts = units.filter((u) => u.file === c.file && u.unit !== '*').map(unitLabel);
    await notify(q, c.task_id, `same:${task.id}:${c.file}`, `${describeTask(me)} 也在改 ${c.file}${parts.length ? ` 的 ${parts.join('、')}` : ''}。不要動到對方的部分。`);
  }
}

async function checkUnits(q: Query, device: Device, body: SyncBody, task: Row): Promise<Conflict[]> {
  const open = await q(`${CLAIM} and c.kind in ('hold','edit')`);
  const others = open.filter((c) => !sameWorkspace(c, device.id, body.workspace));
  const hits = others.filter((c) => body.check!.some((u) => overlaps(asUnit(c), u)));

  if (hits.length) {
    const waitingOnMe = new Set(
      (await q(`select blocked_task from wall.blocks where blocker_task = $1 and resolved_at is null`, [task.id])).map((r) => r.blocked_task),
    );
    await q(`update wall.tasks set status = 'doing' where id = $1 and status = 'session'`, [task.id]);
    for (const c of hits) {
      // 用「想改的位置」記錄，之後才知道等的是哪裡；重試只加次數，不會多算一次避開。
      const want = body.check!.find((u) => overlaps(asUnit(c), u))!;
      await q(
        `insert into wall.blocks (blocked_task, blocker_task, file, unit, line_start, line_end) values ($1, $2, $3, $4, $5, $6)
         on conflict (blocked_task, blocker_task, file, unit) do update
           set attempts = wall.blocks.attempts + 1, last_at = now(), resolved_at = null,
               line_start = excluded.line_start, line_end = excluded.line_end`,
        [task.id, c.task_id, want.file, want.unit, want.start ?? null, want.end ?? null],
      );
      if (waitingOnMe.has(c.task_id)) {
        await notify(q, c.task_id, `mutual:${task.id}`, `你和另一位隊友正在互相等待。先把已經完成的部分併回主線，或請使用者到協作牆決定誰先釋出。`);
      }
    }
    return hits.map((c) => ({
      file: c.file,
      unit: unitLabel(asUnit(c)),
      who: c.who,
      tool: TOOL_NAMES[c.tool] ?? c.tool,
      title: c.title,
      idleMinutes: c.idle,
      kind: c.kind,
      mutual: waitingOnMe.has(c.task_id),
    }));
  }

  const mine = open.filter((c) => sameWorkspace(c, device.id, body.workspace));
  for (const u of body.check!) {
    if (!mine.some((c) => (c.unit === u.unit || c.unit === '*') && overlaps(asUnit(c), u))) await insertClaim(q, device, body, task, 'hold', u);
  }
  await started(q, task, body.check!.map((u) => u.file));
  // 之前被擋的地方現在改得了，就不算在等了。可能是同一台電腦開了新對話接著做。
  const waits = await q(
    `select b.* from wall.blocks b join wall.tasks t on t.id = b.blocked_task where t.device_id = $1 and t.workspace = $2 and b.resolved_at is null`,
    [device.id, body.workspace],
  );
  const over = waits.filter((b) => body.check!.some((u) => overlaps(asUnit(b), u))).map((b) => b.id);
  if (over.length) await q(`update wall.blocks set resolved_at = now() where id in ${idList}`, [JSON.stringify(over)]);
  await remindSameFile(q, device, body, task, body.check!);
  return [];
}

/** 用這個工作目錄實際的修改，對齊伺服器上的登記。 */
async function applyScan(q: Query, device: Device, body: SyncBody, task: Row) {
  const units = body.scan!.units;
  const open = await q(`${CLAIM} and c.kind in ('hold','edit')`);
  // 沒 commit 的修改會跟著換分支，所以其他分支的登記也拿來對，對上就移過來。
  const mine = open.filter((c) => sameWorkspace(c, device.id, body.workspace));
  const others = open.filter((c) => !sameWorkspace(c, device.id, body.workspace));
  const released = await q(
    `select file, unit, hash from wall.claims where device_id = $1 and workspace = $2 and branch = $3 and release_reason = 'manual'`,
    [device.id, body.workspace, body.branch],
  );
  const matched = new Set<number>();
  const fresh: Unit[] = [];

  for (const u of units) {
    const same = mine.find((c) => !matched.has(c.id) && c.unit === u.unit && overlaps(asUnit(c), u));
    if (same) {
      matched.add(same.id);
      await q(
        `update wall.claims set kind = 'edit', hash = $2, line_start = $3, line_end = $4, line_count = $5, main_sha = $6, branch = $7, updated_at = now() where id = $1`,
        [same.id, u.hash ?? null, u.start ?? null, u.end ?? null, u.lines ?? null, body.scan!.main, body.branch],
      );
      continue;
    }
    // 手動釋出過、內容也沒再變，就不要自己又登記回去。
    if (released.some((r) => r.file === u.file && r.unit === u.unit && r.hash === (u.hash ?? null))) continue;
    const claim = await insertClaim(q, device, body, task, 'edit', u);
    fresh.push(u);
    for (const c of others.filter((c) => overlaps(asUnit(c), u))) {
      // 用終端機指令改檔、或斷線時改的，事前擋不到，只能事後說。
      await notify(q, task.id, `hit:${claim.id}:${c.id}`, `注意：剛才的修改動到 ${where(c)}，但 ${describeTask(c)} 正在改同一處、還沒併回主線。先停下來告訴使用者，不要繼續改這裡。`);
      await notify(q, c.task_id, `hit:${claim.id}:${c.id}`, `注意：有隊友也改到 ${where(c)}，合併時會衝突。請告訴使用者去協作牆看。`);
    }
  }

  // 剛登記、還沒寫入的先留著（可能有好幾個修改同時在跑），等這一輪結束再收。
  const gone = mine.filter((c) => !matched.has(c.id) && c.kind === 'edit' && [body.branch, 'HEAD'].includes(c.branch)).map((c) => c.id);
  if (gone.length) {
    await q(`update wall.claims set released_at = now(), release_reason = 'reverted' where id in ${idList}`, [JSON.stringify(gone)]);
    await settleBlocks(q, 'other');
  }
  if (fresh.length) {
    await started(q, task, fresh.map((u) => u.file));
    await remindSameFile(q, device, body, task, fresh);
  }
}

async function freshOverview(q: Query, device: Device, body: SyncBody, task: Row): Promise<string | null> {
  const claims = (await q(`${CLAIM} order by c.id`)).filter((c) => !sameWorkspace(c, device.id, body.workspace));
  const todos = await q(`select id, title from wall.tasks where status = 'todo' order by id limit 10`);
  const byTask = Map.groupBy(claims, (c) => c.task_id as number);
  const lines = [...byTask.values()].slice(0, 12).map((list) => {
    const edits = list.filter((c) => c.kind !== 'plan').slice(0, 15).map(where);
    const plans = list.filter((c) => c.kind === 'plan').slice(0, 10).map((c) => c.file);
    return `- ${describeTask(list[0])}：${[edits.length && `正在改、還沒併回主線：${edits.join('、')}`, plans.length && `打算改：${plans.join('、')}`].filter(Boolean).join('；')}`;
  });
  if (todos.length) lines.push(`- 待辦：${todos.map((t) => `任務 ${t.id} ${t.title}`).join('、')}`);
  lines.push(...(await cardLines(q, device.member_id)));
  const text = lines.join('\n');
  const hash = sha256(text);
  if (hash === task.overview_hash || (!text && !task.overview_hash)) return null;
  await q(`update wall.tasks set overview_hash = $2 where id = $1`, [task.id, hash]);
  return text || '隊友目前都沒有進行中的修改。';
}

// ── 儀表 ────────────────────────────────────────────────

export type Worker = {
  id: number;
  memberId: number;
  who: string;
  tool: string;
  title: string | null;
  branch: string | null;
  state: 'working' | 'waiting' | 'blocked' | 'ready' | 'offline' | 'stuck';
  /** 併回主線做到哪 */
  merge: { state: 'asked' | 'running' | 'gated' | 'failed'; note: string | null } | null;
  cancelled: boolean;
  mutual: boolean;
  lastActiveAt: string;
  files: { file: string; plan: boolean; units: { id: number; label: string }[] }[];
  waitingFor: { id: number; file: string; label: string; who: string; asked: boolean }[];
};
export type State = {
  me: { id: number; login: string; name: string };
  repo: string | null;
  now: string;
  workers: Worker[];
  cards: Card[];
  board: { id: number; title: string | null; who: string | null; memberId: number | null; status: 'todo' | 'doing' | 'done'; note: string | null; at: string }[];
  collisions: { file: string; label: string; who: string[] }[];
  avoided: { total: number; days: { day: string; count: number }[]; recent: { file: string; label: string; blocked: string; blocker: string; at: string }[] };
  members: { id: number; login: string; name: string; devices: { id: number; name: string; lastSeenAt: string | null; place: 'latest' | 'dirty' | 'conflict' | null }[] }[];
};

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

export async function readState(db: Db, me: Row): Promise<State> {
  return db.tx(async (q) => {
    await lock(q);
    await sweep(q);
    await finishTasks(q);
    const claims = await q(`${CLAIM} order by c.file, c.line_start, c.unit`);
    const blocks = await q(
      `select b.*, m.name as who from wall.blocks b join wall.tasks t on t.id = b.blocker_task join wall.members m on m.id = t.member_id
       where b.resolved_at is null or b.resolved_at > now() - interval '1 day' order by b.id`,
    );
    const tasks = await q(
      `select t.*, m.name as who, extract(epoch from now() - t.last_active_at) / 60 as idle,
         (select max(n.last_active_at) from wall.tasks n where n.device_id = t.device_id and n.workspace = t.workspace) as touched_at
       from wall.tasks t join wall.members m on m.id = t.member_id where t.status in ('session','doing') and t.session_id is not null
          or exists (select 1 from wall.claims c where c.task_id = t.id and c.released_at is null)
       order by t.last_active_at desc`,
    );
    const cards = await readCards(q, me);
    const swaps = await q(`select (data->>'block')::int as block from wall.cards where kind = 'swap' and status = 'open'`);
    const helps = await q(`select task_id, kind, status, decided_at from wall.cards where (kind = 'help' and status = 'open')
         or (decided_at > now() - interval '1 day' and (kind = 'help' and helper_id is not null or kind = 'choice' and status in ('yes','no')))`);
    const workers: Worker[] = [];
    for (const t of tasks) {
      const own = claims.filter((c) => c.task_id === t.id);
      const away = t.turn === 'ended' || Number(t.idle) > idleMinutes();
      const mine = blocks.filter((b) => b.blocked_task === t.id);
      const pending = mine.filter((b) => !b.resolved_at);
      const help = helps.some((h) => h.task_id === t.id && h.kind === 'help' && h.status === 'open');
      const freed = !pending.length && !help && (mine.some((b) => b.resolved_at > t.touched_at) || helps.some((h) => h.task_id === t.id && h.status !== 'open' && h.decided_at > t.touched_at));
      // 對話關掉了，但還有沒併回的修改、或還在等隊友，就要繼續顯示。
      if (away && !own.length && !pending.length && !freed && !help) continue;
      const files = Map.groupBy(own, (c) => c.file as string);
      workers.push({
        id: t.id,
        memberId: t.member_id,
        who: t.who,
        tool: TOOL_NAMES[t.tool] ?? t.tool,
        title: t.title,
        branch: t.branch,
        state: help ? 'stuck' : freed ? 'ready' : away ? 'offline' : t.turn === 'working' ? 'working' : pending.length ? 'blocked' : 'waiting',
        merge: ['asked', 'running', 'gated', 'failed'].includes(t.merge_state) ? { state: t.merge_state, note: t.merge_note } : null,
        cancelled: Boolean(t.cancelled_by),
        mutual: pending.some((b) => blocks.some((o) => !o.resolved_at && o.blocked_task === b.blocker_task && o.blocker_task === t.id)),
        lastActiveAt: iso(t.last_active_at)!,
        files: [...files].map(([file, list]) => ({
          file,
          plan: list.every((c) => c.kind === 'plan'),
          units: list.filter((c) => c.kind !== 'plan').map((c) => ({ id: c.id, label: unitLabel(asUnit(c)) })),
        })),
        waitingFor: pending.map((b) => ({ id: b.id, file: b.file, label: unitLabel(asUnit(b)), who: b.who, asked: swaps.some((s) => s.block === b.id) })),
      });
    }

    const blocking = claims.filter((c) => c.kind === 'edit');
    const collisions: State['collisions'] = [];
    blocking.forEach((a, i) => {
      for (const b of blocking.slice(i + 1)) {
        if (sameWorkspace(a, b.device_id, b.workspace) || !overlaps(asUnit(a), asUnit(b))) continue;
        collisions.push({ file: a.file, label: unitLabel(asUnit(a.unit === '*' ? b : a)), who: [a.who, b.who] });
      }
    });

    const board = await q(
      `select t.id, t.title, t.status, t.member_id, t.merge_state, t.merge_note, m.name as who, coalesce(t.done_at, t.last_active_at) as at from wall.tasks t
       left join wall.members m on m.id = t.member_id
       where t.status in ('todo','doing') or (t.status = 'done' and t.done_at > now() - interval '14 days')
       order by coalesce(t.done_at, t.created_at) desc limit 200`,
    );
    const [{ total }] = await q(`select count(*)::int as total from wall.blocks`);
    const days = await q(
      `select to_char(d, 'YYYY-MM-DD') as day, (select count(*)::int from wall.blocks b where (b.created_at at time zone 'Asia/Taipei')::date = d::date) as count
       from generate_series((now() at time zone 'Asia/Taipei')::date - 6, (now() at time zone 'Asia/Taipei')::date, interval '1 day') d order by d`,
    );
    const recent = await q(
      `select b.*, m1.name as blocked, m2.name as blocker from wall.blocks b
       join wall.tasks t1 on t1.id = b.blocked_task join wall.members m1 on m1.id = t1.member_id
       join wall.tasks t2 on t2.id = b.blocker_task join wall.members m2 on m2.id = t2.member_id
       order by b.created_at desc limit 5`,
    );
    const members = await q(`select id, login, name from wall.members where active order by id`);
    const [repo] = await q(`select value from wall.meta where key = 'repo'`);
    const devices = await q(
      `select d.id, d.member_id, d.name, d.last_seen_at, (select state from wall.places p where p.device_id = d.id order by updated_at desc limit 1) as place
       from wall.devices d where revoked_at is null order by id`,
    );
    return {
      me: { id: me.id, login: me.login, name: me.name },
      repo: repo?.value ?? null,
      now: new Date().toISOString(),
      workers,
      cards,
      board: board.map((t) => ({ id: t.id, title: t.title, who: t.who, memberId: t.member_id, status: t.status, note: t.status === 'done' && t.merge_state === 'merged' ? t.merge_note : null, at: iso(t.at)! })),
      collisions,
      avoided: {
        total,
        days: days as { day: string; count: number }[],
        recent: recent.map((b) => ({ file: b.file, label: unitLabel(asUnit(b)), blocked: b.blocked, blocker: b.blocker, at: iso(b.created_at)! })),
      },
      members: members.map((m) => ({
        id: m.id,
        login: m.login,
        name: m.name,
        devices: devices.filter((d) => d.member_id === m.id).map((d) => ({ id: d.id, name: d.name, lastSeenAt: iso(d.last_seen_at), place: d.place ?? null })),
      })),
    };
  });
}

export async function addTodo(db: Db, title: unknown) {
  const name = str(title, 80);
  if (!name) throw new UserError('請輸入任務名稱');
  await db.tx((q) => q(`insert into wall.tasks (title, status, turn) values ($1, 'todo', 'ended')`, [name]));
}

export async function moveTask(db: Db, id: number, status: unknown) {
  if (!['todo', 'doing', 'done', 'archived'].includes(status as string)) throw new UserError('不認得的狀態');
  await db.tx(async (q) => {
    await lock(q);
    const [row] = await q(
      `update wall.tasks set status = $2, done_at = case when $2 = 'done' then now() end where id = $1 and status <> 'session' returning id`,
      [id, status],
    );
    if (!row) throw new UserError('找不到這個任務', 404);
    if (status === 'done' || status === 'archived') {
      // 還沒動手的登記可以收回；已經改過的仍然擋著，直到併回主線。
      await q(`update wall.claims set released_at = now(), release_reason = 'ended' where task_id = $1 and released_at is null and kind = 'plan'`, [id]);
      await settleBlocks(q, 'other');
    }
  });
}

/** 在網頁上按「併回主線」或取消。只能決定自己的修改。 */
export async function setMerge(db: Db, id: number, me: Row, on: boolean) {
  await db.tx(async (q) => {
    await lock(q);
    const [task] = await q(`select * from wall.tasks where id = $1 and member_id = $2 and device_id is not null`, [id, me.id]);
    if (!task) throw new UserError('只能併回自己的修改', 403);
    if (on) await requestMerge(q, task);
    else if (task.merge_state === 'running') throw new UserError('已經在檢查了，現在不能取消', 409);
    else await q(`update wall.tasks set merge_state = null, merge_note = null where device_id = $1 and workspace = $2 and merge_state in ('asked','gated','failed')`, [task.device_id, task.workspace]);
  });
}

export async function releaseClaim(db: Db, id: number, me: Row) {
  await db.tx(async (q) => {
    await lock(q);
    const [row] = await q(
      `update wall.claims set released_at = now(), release_reason = 'manual', released_by = $2 where id = $1 and released_at is null returning *`,
      [id, me.id],
    );
    if (!row) throw new UserError('這個登記已經釋出了', 404);
    await notify(q, row.task_id, `manual:${row.id}`, `${me.name} 在協作牆手動釋出了 ${where(row)}，隊友現在可以改這裡。請盡快把你的修改併回主線。`);
    await settleBlocks(q, 'manual');
  });
}

// ── 成員與電腦 ──────────────────────────────────────────

const LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/;

export async function addMember(db: Db, input: unknown) {
  const login = str(input, 60).replace(/^@/, '').toLowerCase();
  if (!LOGIN.test(login)) throw new UserError('這不是有效的 GitHub 帳號');
  await db.tx((q) =>
    q(`insert into wall.members (login, name) values ($1, $2) on conflict (login) do update set active = true`, [login, str(input, 60).replace(/^@/, '')]),
  );
}

export async function removeMember(db: Db, id: number, me: Row) {
  if (id === me.id) throw new UserError('不能移除自己');
  await db.tx(async (q) => {
    await lock(q);
    await q(`update wall.members set active = false where id = $1`, [id]);
    await q(`update wall.devices set revoked_at = now() where member_id = $1 and revoked_at is null`, [id]);
    await q(`update wall.claims c set released_at = now(), release_reason = 'removed' from wall.tasks t where t.id = c.task_id and t.member_id = $1 and c.released_at is null`, [id]);
    await settleBlocks(q, 'manual');
  });
}

export async function findMember(db: Db, by: { id?: number; login?: string }): Promise<Row | null> {
  const [row] = await db.tx((q) =>
    q(`select id, login, name from wall.members where active and (id = $1 or login = $2)`, [by.id ?? null, by.login?.toLowerCase() ?? null]),
  );
  return row ?? null;
}

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** 一次性連線碼，10 分鐘有效，只能替自己的電腦產生。 */
export async function createInvite(db: Db, me: Row): Promise<string> {
  const code = [...randomBytes(12)].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join('').replace(/(.{4})(?=.)/g, '$1-');
  await db.tx(async (q) => {
    await q(`delete from wall.invites where expires_at < now()`);
    await q(`insert into wall.invites (code_hash, member_id, expires_at) values ($1, $2, now() + interval '10 minutes')`, [sha256(code), me.id]);
  });
  return code;
}

export async function joinDevice(db: Db, code: unknown, deviceName: unknown, repo: unknown) {
  const token = `wall_${randomBytes(32).toString('base64url')}`;
  const name = await db.tx(async (q) => {
    await checkRepo(q, str(repo, 200));
    const [invite] = await q(
      `update wall.invites i set used_at = now() from wall.members m
       where m.id = i.member_id and m.active and i.code_hash = $1 and i.used_at is null and i.expires_at > now() returning i.member_id, m.name`,
      [sha256(str(code, 40).toUpperCase())],
    );
    if (!invite) throw new UserError('連線碼不對、用過了，或已經過期。請到協作牆重新產生。', 401);
    await q(`insert into wall.devices (member_id, name, token_hash, last_seen_at) values ($1, $2, $3, now())`, [invite.member_id, str(deviceName, 60) || '未命名電腦', sha256(token)]);
    return invite.name as string;
  });
  return { token, name };
}

export async function findDevice(db: Db, token: string): Promise<Device | null> {
  const [row] = await db.tx((q) =>
    q(`select d.id, d.member_id from wall.devices d join wall.members m on m.id = d.member_id where d.token_hash = $1 and d.revoked_at is null and m.active`, [sha256(token)]),
  );
  return (row as Device) ?? null;
}

export async function revokeDevice(db: Db, id: number, me: Row) {
  const [row] = await db.tx((q) => q(`update wall.devices set revoked_at = now() where id = $1 and member_id = $2 and revoked_at is null returning id`, [id, me.id]));
  if (!row) throw new UserError('只能移除自己的電腦', 403);
}
