import { randomBytes } from 'node:crypto';
import manifest from '../public/bin/manifest.json' with { type: 'json' };
import {
  cardLines, checkMajor, cleanItems, cleanPlan, cleanText, closeHelp, markRecorded, raiseHelp, readCards, settleCards, stuck, takeRecords, writeCard,
  type Card, type CardText, type Item, type PlanEdit,
} from './cards.ts';
import { lookAt, readAway, type Away } from './away.ts';
import type { Db, Query, Row } from './db.ts';
import {
  asUnit, claimsOf, describeTask, idList, idleMinutes, ids, int, lock, notify, sameWorkspace, settleBlocks, sha256, str, TOOL_NAMES, UserError, wanted, where, type Device,
} from './shared.ts';
import { askUndoByAi, readUndos, recordMerge, reportUndo, takeUndo, type UndoJob, type UndoReport, type UndoState } from './undo.ts';
import { overlaps, unitLabel, type Unit } from './units.ts';

export { UserError };

const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

/** 這台電腦正在做的專案。第一次出現就建立，不用另外設定。 */
async function openProject(q: Query, device: Device, repo: string, watching: boolean): Promise<Row> {
  if (!REPO.test(repo)) throw new UserError('看不懂專案名稱');
  const find = () => q(`select * from wall.projects where lower(repo) = lower($1)`, [repo]);
  let [project] = await find();
  if (!project) {
    await q(`insert into wall.projects (repo) values ($1) on conflict do nothing`, [repo]); // 兩台電腦可能同時第一次接上
    [project] = await find();
    await q(`update wall.tasks set project_id = $1 where project_id is null`, [project.id]); // 還沒有專案時先寫下的待辦
  }
  if (project.hidden_at && !watching) await q(`update wall.projects set hidden_at = null where id = $1`, [project.id]);
  await q(
    `insert into wall.device_projects (device_id, project_id) values ($1, $2) on conflict (device_id, project_id) do update set last_seen_at = now()`,
    [device.id, project.id],
  );
  return project;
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
export type OpenClaim = { id: number; file: string; unit: string; hash: string | null; lines: number | null; main: string | null; branch: string; mine: boolean; who: string; sig: boolean };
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
  /** 做完的白話說明 */
  summary?: string;
  /** 使用者跟 AI 說要還原 */
  undo?: { task: number | null; back: boolean };
  /** 還原做到哪 */
  undone?: UndoReport;
  /** 併回主線做到哪 */
  report?: MergeReport;
  /** 這個工作目錄拿到最新主線了沒 */
  place?: 'latest' | 'dirty' | 'conflict';
  recorded?: number[];
  unrecorded?: number[];
};
export type MergeReport = { state: 'running' | 'gated' | 'failed' | 'merged'; note: string; help?: string; /** 併回前後的主線版本 */ from?: string; to?: string };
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
  /** 要由這台電腦還原的任務 */
  undo: UndoJob | null;
  /** 網站上小程式的版本，不一樣就會自動更新 */
  cli: string | null;
};
const cliVersion = () => (process.env.WALL_CLI_VERSION ?? manifest.version) || null;

function cleanUnits(list: unknown): Unit[] {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 2000).flatMap((u) => {
    const file = str(u?.file, 500).replaceAll('\\', '/');
    const unit = str(u?.unit, 200);
    if (!file || !/^(\*|L|[SCV]:.+)$/.test(unit)) return [];
    return [{ file, unit, start: int(u.start), end: int(u.end), hash: str(u.hash, 64) || null, lines: int(u.lines), sig: u.sig === true }];
  });
}

const sha = (v: unknown) => (/^[0-9a-f]{40,64}$/.test(String(v)) ? String(v) : '');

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

async function currentTask(q: Query, project: Row, device: Device, body: SyncBody, create: boolean): Promise<Row | null> {
  const [found] = body.event === 'watch'
    ? await q(
        `select * from wall.tasks where device_id = $1 and workspace = $2 and status not in ('archived','todo')
         order by id desc limit 1`,
        [device.id, body.workspace],
      )
    : await q(
        // 同一個對話可能同時改兩個專案，各算各的。
        `select * from wall.tasks where device_id = $1 and session_id = $2 and project_id = $3 and status not in ('done','archived')
         order by id desc limit 1`,
        [device.id, body.session, project.id],
      );
  if (found || !create) return found ?? null;
  const [made] = await q(
    `insert into wall.tasks (member_id, device_id, tool, session_id, workspace, branch, status, project_id)
     values ($1, $2, $3, $4, $5, $6, 'session', $7) returning *`,
    [device.member_id, device.id, body.tool ?? 'manual', body.session ?? null, body.workspace, body.branch, project.id],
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
      ? { state: input.report.state, note: str(input.report.note, 300), help: str(input.report.help, 120), from: sha(input.report.from), to: sha(input.report.to) } : undefined,
    summary: str(input.summary, 400),
    undo: input.undo && { task: int(input.undo.task), back: input.undo.back === true },
    undone: input.undone && ['running', 'failed', 'done'].includes(input.undone.state)
      ? { id: int(input.undone.id) ?? 0, state: input.undone.state, note: str(input.undone.note, 300), main: sha(input.undone.main) } : undefined,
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
    const project = await openProject(q, device, str(input.repo, 200), body.event === 'watch');
    await q(`update wall.devices set last_seen_at = now() where id = $1`, [device.id]);

    const quiet = body.event === 'stop' || body.event === 'end' || body.event === 'watch';
    let task = await currentTask(q, project, device, body, !quiet || Boolean(body.scan?.units.length));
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
      if (body.scan?.main) [project.main_sha] = [body.scan.main, await q(`update wall.projects set main_sha = $2 where id = $1`, [project.id, body.scan.main])];
    }
    if (body.dropped!.length) await dropClaims(q, device, body);
    if (body.undone) await reportUndo(q, device, body.undone);
    if (task && body.begin) task = await beginTask(q, device, body, task);
    if (task && body.summary) await q(`update wall.tasks set summary = $2 where id = $1`, [task.id, body.summary]);
    if (task && body.undo) await askUndoByAi(q, task, body.undo);
    if (task && body.scan) await applyScan(q, device, body, task);
    const gate = body.scan ? await checkMajor(q, project.id, device, body, task, body.scan.items!, body.scan.plan ?? null) : null;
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
        `insert into wall.places (device_id, workspace, state, project_id) values ($1, $2, $3, $4)
         on conflict (device_id, workspace) do update set state = excluded.state, project_id = excluded.project_id, updated_at = now()`,
        [device.id, body.workspace, body.place, project.id],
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

    const open = await q(claimsOf(project.id));
    const mine = open.filter((c) => sameWorkspace(c, device.id, body.workspace));
    const waiting = task ? await q(`select 1 from wall.blocks where blocked_task = $1 and resolved_at is null limit 1`, [task.id]) : [];
    const [now] = await q(
      `select bool_or(turn = 'working' and last_active_at > now() - make_interval(secs => $3::float8) and ($4::int is null or id <> $4)) as working,
         bool_or(merge_state = 'asked') as asked, bool_or(merge_state in ('asked','gated')) as pending
       from wall.tasks where device_id = $1 and workspace = $2 and status in ('session','doing')`,
      [device.id, body.workspace, idleMinutes() * 60, body.event === 'watch' ? null : task?.id ?? null],
    );
    const undo = body.event === 'watch' && !body.undone ? await takeUndo(q, project.id, device) : null;
    return {
      decision: conflicts.length ? 'deny' : 'allow',
      conflicts,
      notices: notices.filter((n) => !n.urgent).map((n) => n.text),
      urgent: notices.filter((n) => n.urgent).map((n) => n.text),
      overview,
      needsTitle: Boolean(task && !task.title),
      claims: open
        .filter((c) => c.kind === 'edit')
        .map((c) => ({ id: c.id, file: c.file, unit: c.unit, hash: c.hash, lines: c.line_count, main: c.main_sha, branch: c.branch, mine: sameWorkspace(c, device.id, body.workspace), who: describeTask(c), sig: c.signature })),
      main: project.main_sha ?? null,
      busy: mine.some((c) => c.kind !== 'plan') || waiting.length > 0 || Boolean(now.pending) || Boolean(undo),
      working: Boolean(now.working),
      gate,
      merge: body.event === 'watch' && Boolean(now.asked) && !now.working,
      title: (body.event === 'watch' && (await changedBy(q, device, body.workspace))) || (task?.title ?? null),
      records: body.event === 'watch' ? await takeRecords(q, project.id) : [],
      undo,
      cli: cliVersion(),
    };
  });
}

/** 使用者說可以併了。AI 做完這一輪，那台電腦的背景程式就會開始檢查。 */
/** 在網頁上留話給隊友。由他的 AI 轉告，要不要照做由他自己決定。 */
export async function leaveMessage(db: Db, id: number, me: Row, text: unknown) {
  const said = str(text, 200);
  if (!said) throw new UserError('先寫想說的話');
  await db.tx(async (q) => {
    const [task] = await q(`select id from wall.tasks where id = $1 and status in ('session','doing') and device_id is not null and tool <> 'manual'`, [id]);
    if (!task) throw new UserError('這個任務已經結束了，留話不會有人看到', 409);
    await q(`insert into wall.notices (task_id, key, text, sender, said) values ($1, $2, $3, $4, $5)`, [
      id, `said:${me.id}:${Date.now()}`, `${me.name} 留話給使用者：「${said}」。原文轉告使用者就好，要不要照做由使用者決定。`, me.id, said,
    ]);
  });
}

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
  if (report.state === 'merged' && report.from && report.to) await recordMerge(q, task, report.from, report.to, report.note);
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
    const [card] = await q(`select title from wall.tasks where id = $1 and status = 'todo' and project_id = $2`, [todo, task.project_id]);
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
        `insert into wall.tasks (member_id, device_id, tool, session_id, workspace, branch, status, project_id)
         values ($1, $2, $3, $4, $5, $6, 'doing', $7) returning *`,
        [device.member_id, device.id, body.tool, body.session, body.workspace, body.branch, task.project_id],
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
    `insert into wall.claims (task_id, device_id, workspace, branch, kind, file, unit, line_start, line_end, hash, line_count, main_sha, signature)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning *`,
    [task.id, device.id, body.workspace, body.branch, kind, u.file, u.unit, u.start ?? null, u.end ?? null, u.hash ?? null, u.lines ?? null, body.scan?.main || null, Boolean(u.sig)],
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
  if (task.title || !task.branch?.startsWith('wall/')) return;
  // 這個分支是替某個任務開的。換了新對話接著做，就算同一個任務。
  const [before] = await q(
    `select title from wall.tasks where device_id = $1 and workspace = $2 and branch = $3 and id <> $4 and title is not null and turn = 'ended' and status = 'doing' order by id desc limit 1`,
    [task.device_id, task.workspace, task.branch, task.id],
  );
  if (!before) return;
  task.title = before.title;
  await q(`update wall.tasks set title = $2 where id = $1`, [task.id, task.title]);
  await adoptOrphans(q, task);
}

/** 同一個檔案、不同位置：兩邊都能改，但都要知道。每一對任務每個檔案只提醒一次。 */
async function remindSameFile(q: Query, device: Device, body: SyncBody, task: Row, units: Unit[]) {
  const files = new Set(units.map((u) => u.file));
  const others = (await q(claimsOf(task.project_id))).filter((c) => files.has(c.file) && !sameWorkspace(c, device.id, body.workspace));
  if (!others.length) return;
  const [me] = await q(`select t.*, m.name as who from wall.tasks t join wall.members m on m.id = t.member_id where t.id = $1`, [task.id]);
  for (const c of others) {
    const doing = c.kind === 'plan' ? `打算改 ${c.file}` : `正在改 ${where(c)}`;
    await notify(q, task.id, `same:${c.task_id}:${c.file}`, `${describeTask(c)} ${doing}，還沒併回主線。你可以改同檔案的其他地方，但不要動到對方的部分。`);
    const parts = units.filter((u) => u.file === c.file && u.unit !== '*').map(unitLabel);
    await notify(q, c.task_id, `same:${task.id}:${c.file}`, `${describeTask(me)} 也在改 ${c.file}${parts.length ? ` 的 ${parts.join('、')}` : ''}。不要動到對方的部分。`);
  }
}

/** 這個工作目錄還沒併回的修改是哪些任務做的，併回主線時寫進存檔訊息。 */
async function changedBy(q: Query, device: Device, workspace: string): Promise<string | null> {
  const [row] = await q(
    `select string_agg(distinct t.title, '；') as titles from wall.claims c join wall.tasks t on t.id = c.task_id
     where c.device_id = $1 and c.workspace = $2 and c.released_at is null and c.kind in ('hold','edit')`,
    [device.id, workspace],
  );
  return row.titles?.slice(0, 200) ?? null;
}

async function checkUnits(q: Query, device: Device, body: SyncBody, task: Row): Promise<Conflict[]> {
  const open = await q(`${claimsOf(task.project_id)} and c.kind in ('hold','edit')`);
  const others = open.filter((c) => !sameWorkspace(c, device.id, body.workspace));
  const hits = others.filter((c) => body.check!.some((u) => overlaps(asUnit(c), u)));

  if (hits.length) {
    const waitingOnMe = new Set(
      (await q(`select blocked_task from wall.blocks where blocker_task = $1 and resolved_at is null`, [task.id])).map((r) => r.blocked_task),
    );
    await q(`update wall.tasks set status = 'doing' where id = $1 and status = 'session'`, [task.id]);
    const [me] = await q(`select name from wall.members where id = $1`, [device.member_id]);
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
      // 擋到人的那一邊也要知道，才會先把做好的部分併回去。
      if (c.tool !== 'manual') await notify(q, c.task_id, wanted(task.id), `${describeTask({ ...task, who: me.name })} 在等你改的 ${where(c)}。這部分做好了，就先問使用者要不要併回主線（git wall merge），不用等整個任務做完。`);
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
  const open = await q(`${claimsOf(task.project_id)} and c.kind in ('hold','edit')`);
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
        `update wall.claims set kind = 'edit', hash = $2, line_start = $3, line_end = $4, line_count = $5, main_sha = $6, branch = $7, signature = $8, updated_at = now() where id = $1`,
        [same.id, u.hash ?? null, u.start ?? null, u.end ?? null, u.lines ?? null, body.scan!.main, body.branch, Boolean(u.sig)],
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
    // 剛併回主線的話，不見了就是已經在主線上（太短的修改沒有雜湊可以比對）；平常不見了是改回來了。
    const merged = body.report?.state === 'merged' && Boolean(body.report.to);
    await q(`update wall.claims set released_at = now(), release_reason = $2 where id in ${idList}`, [JSON.stringify(gone), merged ? 'merged' : 'reverted']);
    await settleBlocks(q, merged ? 'merged' : 'other');
  }
  if (fresh.length) {
    await started(q, task, fresh.map((u) => u.file));
    await remindSameFile(q, device, body, task, fresh);
  }
}

async function freshOverview(q: Query, device: Device, body: SyncBody, task: Row): Promise<string | null> {
  const claims = (await q(`${claimsOf(task.project_id)} order by c.id`)).filter((c) => !sameWorkspace(c, device.id, body.workspace));
  const todos = await q(`select id, title from wall.tasks where status = 'todo' and project_id = $1 order by id limit 10`, [task.project_id]);
  const byTask = Map.groupBy(claims, (c) => c.task_id as number);
  // 只列檔案、不列函式：改到同一處時 hook 會擋，這裡寫太細只是多花 token，也會一直變、一直重送。
  const some = (list: Row[]) => {
    const files = [...new Set(list.map((c) => c.file as string))];
    return files.slice(0, 5).join('、') + (files.length > 5 ? ' 等檔案' : '');
  };
  const lines = [...byTask.values()].slice(0, 12).map((list) => {
    const edits = some(list.filter((c) => c.kind !== 'plan'));
    const plans = some(list.filter((c) => c.kind === 'plan'));
    return `- ${describeTask(list[0])}：${[edits && `正在改：${edits}`, plans && `打算改：${plans}`].filter(Boolean).join('；')}`;
  });
  if (todos.length) lines.push(`- 待辦：${todos.map((t) => `任務 ${t.id} ${t.title}`).join('、')}`);
  lines.push(...(await cardLines(q, device.member_id, task.project_id)));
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
  summary: string | null;
  branch: string | null;
  state: 'working' | 'waiting' | 'blocked' | 'ready' | 'offline' | 'stuck';
  /** 併回主線做到哪 */
  merge: { state: 'asked' | 'running' | 'gated' | 'failed'; note: string | null } | null;
  cancelled: boolean;
  mutual: boolean;
  lastActiveAt: string;
  files: { file: string; plan: boolean; units: { id: number; label: string }[] }[];
  /** task 是擋住的那個任務 */
  waitingFor: { id: number; task: number; file: string; label: string; who: string; asked: boolean }[];
  /** 最近一天隊友留的話；seen 是 AI 看到了沒 */
  said: { id: number; who: string; text: string; seen: boolean }[];
};
export type State = {
  me: { id: number; login: string; name: string };
  /** 目前看的專案；還沒接上任何專案就是 null */
  project: number | null;
  repo: string | null;
  projects: { id: number; repo: string; mine: boolean }[];
  now: string;
  workers: Worker[];
  cards: Card[];
  board: { id: number; title: string | null; who: string | null; memberId: number | null; status: 'todo' | 'doing' | 'done'; note: string | null; summary: string | null; undo: UndoState | null; at: string }[];
  /** 離開一陣子再回來，先看這段時間的結果 */
  away: Away | null;
  collisions: { file: string; label: string; who: string[] }[];
  avoided: { total: number; days: { day: string; count: number }[]; /** 最近 30 天最常撞到的檔案 */ hot: { file: string; count: number } | null; recent: { file: string; label: string; blocked: string; blocker: string; at: string }[] };
  members: { id: number; login: string; name: string; devices: { id: number; name: string; lastSeenAt: string | null; here: boolean; place: 'latest' | 'dirty' | 'conflict' | null }[] }[];
};

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

/** want 沒指定或已經不在了，就看自己最近在做的專案。 */
export async function readState(db: Db, me: Row, want?: number | null, looking = false): Promise<State> {
  return db.tx(async (q) => {
    await lock(q);
    await sweep(q);
    await finishTasks(q);
    const projects = await q(
      `select p.id, p.repo, max(x.last_seen_at) as seen from wall.projects p
       left join (wall.device_projects x join wall.devices d on d.id = x.device_id and d.member_id = $1 and d.revoked_at is null) on x.project_id = p.id
       where p.hidden_at is null group by p.id order by seen desc nulls last, p.id`,
      [me.id],
    );
    const project: Row | undefined = projects.find((p) => p.id === want) ?? projects[0];
    const here = project?.id ?? 0;
    if (looking && here) await lookAt(q, me.id, here);
    const claims = await q(`${claimsOf(here)} order by c.file, c.line_start, c.unit`);
    const blocks = await q(
      `select b.*, m.name as who from wall.blocks b join wall.tasks t on t.id = b.blocker_task join wall.members m on m.id = t.member_id
       where t.project_id = $1 and (b.resolved_at is null or b.resolved_at > now() - interval '1 day') order by b.id`,
      [here],
    );
    const tasks = await q(
      `select t.*, m.name as who, extract(epoch from now() - t.last_active_at) / 60 as idle,
         (select max(n.last_active_at) from wall.tasks n where n.device_id = t.device_id and n.workspace = t.workspace) as touched_at
       from wall.tasks t join wall.members m on m.id = t.member_id where t.project_id = $1 and (t.status in ('session','doing') and t.session_id is not null
          or exists (select 1 from wall.claims c where c.task_id = t.id and c.released_at is null))
       order by t.last_active_at desc`,
      [here],
    );
    const cards = await readCards(q, me, here);
    const swaps = await q(`select (data->>'block')::int as block from wall.cards where kind = 'swap' and status = 'open'`);
    const helps = await q(`select task_id, kind, status, decided_at from wall.cards where (kind = 'help' and status = 'open')
         or (decided_at > now() - interval '1 day' and (kind = 'help' and helper_id is not null or kind = 'choice' and status in ('yes','no')))`);
    const said = await q(
      `select n.id, n.task_id, n.said, n.delivered_at, m.name as who from wall.notices n join wall.members m on m.id = n.sender join wall.tasks t on t.id = n.task_id
       where t.project_id = $1 and n.said is not null and (n.delivered_at is null or n.created_at > now() - interval '1 day') order by n.id`,
      [here],
    );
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
        summary: t.summary,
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
        said: said.filter((n) => n.task_id === t.id).map((n) => ({ id: n.id, who: n.who, text: n.said, seen: Boolean(n.delivered_at) })),
        waitingFor: pending.map((b) => ({ id: b.id, task: b.blocker_task, file: b.file, label: unitLabel(asUnit(b)), who: b.who, asked: swaps.some((s) => s.block === b.id) })),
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
      `select t.id, coalesce(t.title, case when t.tool = 'manual' and t.device_id is not null then '手動修改' end) as title, t.status, t.member_id, t.merge_state, t.merge_note, t.summary, m.name as who, coalesce(t.done_at, t.last_active_at) as at from wall.tasks t
       left join wall.members m on m.id = t.member_id
       where t.project_id = $1 and (t.status in ('todo','doing') or (t.status = 'done' and t.done_at > now() - interval '14 days'))
       order by coalesce(t.done_at, t.created_at) desc limit 200`,
      [here],
    );
    const undos = await readUndos(q, here);
    const away = here ? await readAway(q, me.id, here) : null;
    const [{ total }] = await q(`select count(*)::int as total from wall.blocks b join wall.tasks t on t.id = b.blocked_task where t.project_id = $1`, [here]);
    const days = await q(
      `select to_char(d, 'YYYY-MM-DD') as day, (select count(*)::int from wall.blocks b join wall.tasks t on t.id = b.blocked_task where t.project_id = $1 and (b.created_at at time zone 'Asia/Taipei')::date = d::date) as count
       from generate_series((now() at time zone 'Asia/Taipei')::date - 6, (now() at time zone 'Asia/Taipei')::date, interval '1 day') d order by d`,
      [here],
    );
    const recent = await q(
      `select b.*, m1.name as blocked, m2.name as blocker from wall.blocks b
       join wall.tasks t1 on t1.id = b.blocked_task join wall.members m1 on m1.id = t1.member_id
       join wall.tasks t2 on t2.id = b.blocker_task join wall.members m2 on m2.id = t2.member_id
       where t1.project_id = $1 order by b.created_at desc limit 5`,
      [here],
    );
    // 同一個檔案一直撞到，拆開比較快
    const [hot] = await q(
      `select b.file, count(*)::int as count from wall.blocks b join wall.tasks t on t.id = b.blocked_task
       where t.project_id = $1 and b.created_at > now() - interval '30 days' group by b.file having count(*) >= 3 order by 2 desc, max(b.created_at) desc limit 1`,
      [here],
    );
    const members = await q(`select id, login, name from wall.members where active order by id`);
    const devices = await q(
      `select d.id, d.member_id, d.name, d.last_seen_at, exists (select 1 from wall.device_projects x where x.device_id = d.id and x.project_id = $1) as here,
         (select state from wall.places p where p.device_id = d.id and p.project_id = $1 order by updated_at desc limit 1) as place
       from wall.devices d where revoked_at is null order by id`,
      [here],
    );
    return {
      me: { id: me.id, login: me.login, name: me.name },
      project: project?.id ?? null,
      repo: project?.repo ?? null,
      projects: projects.map((p) => ({ id: p.id, repo: p.repo, mine: Boolean(p.seen) })).sort((a, b) => a.repo.localeCompare(b.repo)),
      now: new Date().toISOString(),
      workers,
      cards,
      board: board.map((t) => ({ id: t.id, title: t.title, who: t.who, memberId: t.member_id, status: t.status, note: t.status === 'done' && t.merge_state === 'merged' ? t.merge_note : null, summary: t.summary, undo: t.status === 'done' ? undos.get(t.id) ?? null : null, at: iso(t.at)! })),
      away,
      collisions,
      avoided: {
        total,
        days: days as { day: string; count: number }[],
        hot: hot ? { file: hot.file, count: hot.count } : null,
        recent: recent.map((b) => ({ file: b.file, label: unitLabel(asUnit(b)), blocked: b.blocked, blocker: b.blocker, at: iso(b.created_at)! })),
      },
      members: members.map((m) => ({
        id: m.id,
        login: m.login,
        name: m.name,
        devices: devices.filter((d) => d.member_id === m.id).map((d) => ({ id: d.id, name: d.name, lastSeenAt: iso(d.last_seen_at), here: d.here, place: d.place ?? null })),
      })),
    };
  });
}

export async function addTodo(db: Db, project: number, title: unknown) {
  const name = str(title, 80);
  if (!name) throw new UserError('請輸入任務名稱');
  await db.tx((q) => q(`insert into wall.tasks (title, status, turn, project_id) values ($1, 'todo', 'ended', $2)`, [name, project]));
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

export const rememberGithub = (db: Db, id: number, githubId: number) => db.tx((q) => q(`update wall.members set github_id = $2 where id = $1`, [id, githubId]));

export async function findMember(db: Db, by: { id?: number; login?: string }): Promise<Row | null> {
  const [row] = await db.tx((q) =>
    q(`select id, login, name from wall.members where active and (id = $1 or login = $2)`, [by.id ?? null, by.login?.toLowerCase() ?? null]),
  );
  return row ?? null;
}

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const randomCode = (size: number) => [...randomBytes(size)].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join('').replace(/(.{4})(?=.)/g, '$1-');
const codeOf = (v: unknown) => str(v, 40).toUpperCase();

/** 邀請朋友的連結：三天內有效，只能用一次。 */
export async function createInvite(db: Db, me: Row): Promise<string> {
  const code = randomCode(20);
  await db.tx(async (q) => {
    await q(`delete from wall.invites where expires_at < now()`);
    await q(`insert into wall.invites (code_hash, member_id, expires_at) values ($1, $2, now() + interval '3 days')`, [sha256(code), me.id]);
  });
  return code;
}

/** 誰邀請的；連結失效就是 null。 */
export async function readInvite(db: Db, code: unknown): Promise<string | null> {
  const [row] = await db.tx((q) =>
    q(`select m.name from wall.invites i join wall.members m on m.id = i.member_id and m.active where i.code_hash = $1 and i.used_at is null and i.expires_at > now()`, [sha256(codeOf(code))]),
  );
  return row?.name ?? null;
}

/** GitHub 已經確認過這個人是誰，再用連結讓他加入。 */
export async function acceptInvite(db: Db, code: unknown, login: string): Promise<boolean> {
  const [row] = await db.tx((q) =>
    q(
      `update wall.invites i set used_at = now() from wall.members m where m.id = i.member_id and m.active and i.code_hash = $1 and i.used_at is null and i.expires_at > now() returning 1`,
      [sha256(codeOf(code))],
    ),
  );
  if (row) await addMember(db, login);
  return Boolean(row);
}

const PENDING = 200;

/** 一台電腦想連接：先給它代碼，等成員在瀏覽器按同意。還沒有人登入，所以限制數量。 */
export async function askConnect(db: Db, deviceName: unknown, repo: unknown) {
  const [name, project] = [str(deviceName, 60) || '未命名電腦', str(repo, 200)];
  if (!REPO.test(project)) throw new UserError('看不懂專案名稱');
  const [code, secret] = [randomCode(8), randomBytes(32).toString('base64url')];
  await db.tx(async (q) => {
    await q(`delete from wall.connects where expires_at < now()`);
    const [{ n }] = await q(`select count(*)::int as n from wall.connects`);
    if (n >= PENDING) throw new UserError('現在太多電腦在等連接，請 10 分鐘後再試', 429);
    await q(`insert into wall.connects (code, secret_hash, device, repo, expires_at) values ($1, $2, $3, $4, now() + interval '10 minutes')`, [code, sha256(secret), name, project]);
  });
  return { code, secret };
}

export type ConnectRequest = { code: string; device: string; repo: string; known: boolean };
export async function readConnect(db: Db, code: unknown): Promise<ConnectRequest | null> {
  const [row] = await db.tx((q) =>
    q(
      `select c.code, c.device, c.repo, exists (select 1 from wall.projects p where lower(p.repo) = lower(c.repo)) as known
       from wall.connects c where c.code = $1 and c.member_id is null and c.expires_at > now()`,
      [codeOf(code)],
    ),
  );
  return (row as ConnectRequest) ?? null;
}

export async function answerConnect(db: Db, me: Row, code: unknown, allow: boolean) {
  const [row] = await db.tx((q) =>
    allow
      ? q(`update wall.connects set member_id = $2 where code = $1 and member_id is null and expires_at > now() returning 1`, [codeOf(code), me.id])
      : q(`delete from wall.connects where code = $1 and member_id is null returning 1`, [codeOf(code)]),
  );
  if (!row) throw new UserError('這個代碼已經用過或過期了，請在電腦上重新執行一次', 410);
}

/** 電腦來問按了沒。金鑰只給一次。 */
export async function takeConnect(db: Db, secret: unknown) {
  return db.tx(async (q) => {
    const [row] = await q(
      `select c.*, m.name, m.active from wall.connects c left join wall.members m on m.id = c.member_id where c.secret_hash = $1 and c.expires_at > now() for update of c`,
      [sha256(str(secret, 100))],
    );
    if (!row) throw new UserError('沒有連接：代碼過期了，或在瀏覽器按了「不是我」。請再執行一次。', 410);
    if (!row.member_id) return {};
    await q(`delete from wall.connects where code = $1`, [row.code]);
    if (!row.active) throw new UserError('你已經不在成員名單裡了', 403);
    const token = `wall_${randomBytes(32).toString('base64url')}`;
    const [device] = await q(`insert into wall.devices (member_id, name, token_hash, last_seen_at) values ($1, $2, $3, now()) returning id`, [row.member_id, row.device, sha256(token)]);
    await openProject(q, device as Device, row.repo, false); // 馬上出現在牆上，不用等 AI 開始工作
    return { token, name: row.name as string };
  });
}

/** 沒設定過 Git 的人，用 GitHub 的匿名信箱存檔，紀錄才會算在他的帳號。 */
export async function whoIs(db: Db, device: Device) {
  const [m] = await db.tx((q) => q(`select login, name, github_id from wall.members where id = $1`, [device.member_id]));
  return { name: m.name, email: `${m.github_id ? `${m.github_id}+` : ''}${m.login}@users.noreply.github.com` };
}

/** 從牆上拿掉一個專案。之後有人再用 AI 做它，就會自己回來。 */
export async function hideProject(db: Db, id: number) {
  await db.tx(async (q) => {
    await lock(q);
    await q(`update wall.projects set hidden_at = now() where id = $1`, [id]);
    await q(`update wall.claims c set released_at = now(), release_reason = 'removed' from wall.tasks t where t.id = c.task_id and t.project_id = $1 and c.released_at is null`, [id]);
    await settleBlocks(q, 'manual');
  });
}

export async function findDevice(db: Db, token: string): Promise<Device | null> {
  const [row] = await db.tx((q) =>
    q(`select d.id, d.member_id from wall.devices d join wall.members m on m.id = d.member_id where d.token_hash = $1 and d.revoked_at is null and m.active`, [sha256(token)]),
  );
  return (row as Device) ?? null;
}

export async function revokeDevice(db: Db, id: number, memberId: number) {
  const [row] = await db.tx((q) => q(`update wall.devices set revoked_at = now() where id = $1 and member_id = $2 and revoked_at is null returning id`, [id, memberId]));
  if (!row) throw new UserError('只能移除自己的電腦', 403);
}
