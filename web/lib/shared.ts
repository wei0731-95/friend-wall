import { createHash } from 'node:crypto';
import type { Query, Row } from './db.ts';
import { overlaps, unitLabel, type Unit } from './units.ts';

export const TOOL_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', manual: '手動修改' };
export const idleMinutes = () => Number(process.env.WALL_IDLE_MINUTES) || 30;

export class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export type Device = { id: number; member_id: number };
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
// 這些文字會出現在隊友 AI 看到的內容裡，拿掉換行和控制字元，避免有人混進假的指令。
export const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, max) : '');
export const int = (v: unknown) => (Number.isInteger(v) ? (v as number) : null);
export const ids = (v: unknown): number[] => (Array.isArray(v) ? v.filter(Number.isInteger).slice(0, 5000) : []);
export const idList = `(select value::int from json_array_elements_text($1::text::json))`;
// 所有會改登記的動作排隊執行，兩個人同時登記也只有一個會先成功。
export const lock = (q: Query) => q('select pg_advisory_xact_lock(727002)');

export const CLAIM = `select c.*, t.member_id as owner, t.title, t.tool, t.status, t.last_active_at, m.name as who,
    greatest(0, extract(epoch from now() - t.last_active_at) / 60)::int as idle
  from wall.claims c join wall.tasks t on t.id = c.task_id join wall.members m on m.id = t.member_id
  where c.released_at is null`;

/** 一個專案裡還沒釋出的登記 */
export const claimsOf = (project: number) => `${CLAIM} and t.project_id = ${Math.trunc(project)}`;

/** 會參與這個專案的人：有電腦接上它的成員。 */
export const participants = (q: Query, project: number) =>
  q(
    `select distinct m.id, m.name from wall.members m join wall.devices d on d.member_id = m.id and d.revoked_at is null
     join wall.device_projects p on p.device_id = d.id where m.active and p.project_id = $1 order by m.id`,
    [project],
  );

export const asUnit = (r: Row): Unit => ({ file: r.file, unit: r.unit, start: r.line_start, end: r.line_end });
export const sameWorkspace = (r: Row, deviceId: number, workspace: string) => r.device_id === deviceId && r.workspace === workspace;

export async function notify(q: Query, taskId: number, key: string, text: string, urgent = false) {
  await q(`insert into wall.notices (task_id, key, text, urgent) values ($1, $2, $3, $4) on conflict (task_id, key) do nothing`, [taskId, key, text, urgent]);
}

export const describeTask = (r: Row) => `${r.who} 的 ${TOOL_NAMES[r.tool] ?? r.tool}${r.title ? `（${r.title}）` : ''}`;
export const where = (r: Row) =>
  `${r.file} 的 ${unitLabel({ unit: r.unit, start: r.line_start, end: r.line_end })}`;

/** 「有人在等你」的通知，同一個人等同一個任務只說一次 */
export const wanted = (blocked: number) => `wanted:${blocked}`;

const FREED: Record<string, (what: string, who: string) => string> = {
  merged: (what, who) => `${who} 已經把 ${what} 併回主線，可以繼續了。改之前先把最新主線合併進你的分支。`,
  manual: (what, who) => `${what} 已被手動釋出，可以改了。但 ${who} 可能還有沒併回主線的修改，合併時要留意。`,
  other: (what, who) => `${who} 已經不再改 ${what}，可以繼續了。`,
};

/** 擋住別人的登記消失後，把等待的人標成「可以繼續」。 */
export async function settleBlocks(q: Query, reason: string) {
  const blocks = await q(
    `select b.*, bt.status as blocked_status, m.name as who, t.tool, t.title from wall.blocks b
     join wall.tasks bt on bt.id = b.blocked_task
     join wall.tasks t on t.id = b.blocker_task join wall.members m on m.id = t.member_id
     where b.resolved_at is null`,
  );
  if (!blocks.length) return;
  const open = await q(`${CLAIM} and c.kind in ('hold','edit')`);
  for (const b of blocks) {
    const over = ['done', 'archived'].includes(b.blocked_status);
    if (!over && open.some((c) => c.task_id === b.blocker_task && overlaps(asUnit(c), asUnit(b)))) continue;
    await q(`update wall.blocks set resolved_at = now() where id = $1`, [b.id]);
    await q(`delete from wall.notices where task_id = $1 and key = $2 and delivered_at is null`, [b.blocker_task, wanted(b.blocked_task)]);
    if (over) continue;
    const text = (FREED[reason] ?? FREED.other)(where(b), describeTask(b));
    await notify(q, b.blocked_task, `free:${b.id}:${b.attempts}`, text);
  }
}
