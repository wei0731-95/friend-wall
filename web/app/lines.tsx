'use client';
import { useState, type FormEvent } from 'react';
import type { State, Worker } from '../lib/service.ts';
import type { SwapTarget } from './cards.tsx';
import { ago, Modal, Move, Person, tint, type Act, type Slot } from './parts.tsx';

type Task = State['board'][number];
type Shared = { state: State; act: Act; now: number; slot: Slot };

const STATES: Record<Worker['state'], [icon: string, label: string]> = {
  working: ['●', 'AI 正在做'],
  waiting: ['○', '等下一步'],
  blocked: ['■', '停下等隊友'],
  ready: ['▶', '可以繼續了'],
  offline: ['–', '離線'],
  stuck: ['!', '需要幫忙'],
};
const STOPS = ['開始', '改檔', '檢查', '主線'];
const MERGE = { asked: '等 AI 做完這一輪，就會開始檢查並併回主線', running: '正在併回主線', gated: '還不能併回主線', failed: '沒有併回主線' };
/** 輪到自己處理的排前面 */
const rank = (w: Worker, me: number) => (w.memberId === me ? 0 : 10) + (w.state === 'ready' || w.state === 'stuck' || w.merge?.state === 'failed' ? 0 : w.state === 'offline' ? 2 : 1);

/** 還沒併回主線的任務：每個一條支線，看得到開到哪一站。 */
export function Branches({ state, act, now, slot, onSwap }: Shared & { onSwap: (t: SwapTarget) => void }) {
  const [release, setRelease] = useState<{ id: number; what: string; who: string } | null>(null);
  const [talk, setTalk] = useState<Worker | null>(null);
  function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void act('POST', `tasks/${talk!.id}/message`, { text: new FormData(e.currentTarget).get('text') });
    setTalk(null);
  }
  const idle = state.board.filter((t) => t.status === 'doing' && !state.workers.some((w) => w.id === t.id));
  const workers = [...state.workers].sort((a, b) => rank(a, state.me.id) - rank(b, state.me.id));
  return (
    <section>
      <h2>進行中 <span className="count">{workers.length + idle.length}</span></h2>
      {workers.length + idle.length === 0 && (
        <p className="empty">現在沒有人在改這個專案。打開 Claude Code 或 Codex，照平常說要做什麼，就會自動出現在這裡。</p>
      )}
      <ul className="branches">
        {workers.map((w) => (
          <Branch key={w.id} w={w} mine={w.memberId === state.me.id} act={act} now={now} slot={slot(w.memberId)} onSwap={onSwap} onTalk={() => setTalk(w)} onRelease={(id, what) => setRelease({ id, what, who: w.who })} />
        ))}
        {idle.map((t) => (
          <li key={t.id} className={`branch ${tint(slot(t.memberId))}`}>
            <div className="line">{t.who ? <Person name={t.who} slot={slot(t.memberId)} /> : <span className="meta">還沒有人做</span>}<Move id={t.id} title={t.title ?? String(t.id)} status="doing" act={act} /></div>
            <h3>{t.title ?? 'AI 還沒寫任務名稱'}</h3>
          </li>
        ))}
      </ul>
      <Modal open={Boolean(talk)} title={`留話給 ${talk?.who ?? ''}`} onClose={() => setTalk(null)}>
        <form key={talk?.id} className="form" onSubmit={send}>
          <label>對方的 AI 會原文轉告，不會自己照做。這面牆上的人都看得到。<textarea name="text" rows={3} maxLength={200} required placeholder="例如：優惠碼的欄位名稱請用 coupon" /></label>
          <div className="actions"><button type="button" onClick={() => setTalk(null)}>取消</button><button className="primary">送出</button></div>
        </form>
      </Modal>
      <Modal open={Boolean(release)} title={`釋出 ${release?.what ?? ''}？`} onClose={() => setRelease(null)}>
        <p>釋出後，隊友的 AI 就能改這裡。{release?.who} 的修改不會不見，但如果還沒併回主線，合併時可能要處理衝突。</p>
        <div className="actions">
          <button onClick={() => setRelease(null)}>取消</button>
          <button className="primary" onClick={() => { void act('POST', `claims/${release!.id}/release`); setRelease(null); }}>釋出</button>
        </div>
      </Modal>
    </section>
  );
}

function Track({ w }: { w: Worker }) {
  const at = w.merge ? 2 : w.files.some((f) => f.units.length) ? 1 : 0;
  const halt = w.state === 'blocked' || w.state === 'stuck' || w.merge?.state === 'failed' || w.merge?.state === 'gated';
  const live = w.state === 'working' || w.merge?.state === 'running';
  return (
    <ol className={`track ${halt ? 'halt' : ''} ${live ? 'live' : ''}`} aria-label={`進度：${STOPS[at]}`}>
      {STOPS.map((name, i) => <li key={name} className={i < at ? 'past' : i === at ? 'here' : ''} aria-current={i === at ? 'step' : undefined}>{name}</li>)}
    </ol>
  );
}

type BranchProps = { w: Worker; mine: boolean; act: Act; now: number; slot: number; onSwap: (t: SwapTarget) => void; onTalk: () => void; onRelease: (id: number, what: string) => void };
function Branch({ w, mine, act, now, slot, onSwap, onTalk, onRelease }: BranchProps) {
  const [icon, label] = STATES[w.state];
  const byHand = w.tool === '手動修改';
  const spots = w.files.flatMap((f) => f.units.map((u) => ({ ...u, file: f.file })));
  const send = (method: string) => act(method, `tasks/${w.id}/merge`);
  const title = w.title ?? (byHand ? w.tool : w.files.length ? 'AI 還沒寫任務名稱' : '還沒開始改檔');
  return (
    <li id={`task-${w.id}`} className={`branch ${tint(slot)}`}>
      <div className="line">
        <Person name={w.who} slot={slot} />
        <span className={`state ${w.state}`}><span aria-hidden="true">{icon}</span> {byHand && w.state === 'working' ? '正在改' : label}</span>
      </div>
      <h3>{title}</h3>
      {w.summary && <p className="say">{w.summary}</p>}
      <Track w={w} />
      {w.cancelled && <p className="note wait">這個任務已經投票取消{spots.length > 0 && '，但還有沒改回來的修改'}</p>}
      {w.waitingFor.map((b) => (
        <div key={b.id} className="note wait">
          在等 {b.who} 的 <code>{b.file}</code> {b.label}
          {b.asked && <span className="meta"> · 已經問過 {b.who}，等回覆</span>}
          {mine && !b.asked && (
            <div className="choices">
              <button onClick={() => onSwap({ id: b.id, what: `${b.file} 的 ${b.label}`, who: b.who, mode: 'yield' })}>請對方先讓</button>
              <button onClick={() => onSwap({ id: b.id, what: `${b.file} 的 ${b.label}`, who: b.who, mode: 'together' })}>請對方一起改</button>
            </div>
          )}
        </div>
      ))}
      {w.mutual && <p className="note wait"><strong>兩邊正在互等。</strong>請其中一邊先併回主線，或釋出自己的登記。</p>}
      {w.state === 'ready' && mine && <p className="note go">跟 AI 說「可以繼續了」，它就會接著做。</p>}
      {w.said.map((n) => <p key={n.id} className="note"><strong>{n.who} 留話</strong>：{n.text}<span className="meta"> · {n.seen ? 'AI 已經看到' : 'AI 還沒看到'}</span></p>)}
      {w.merge && <p className={`note ${w.merge.state === 'failed' ? 'stop' : w.merge.state === 'gated' ? 'wait' : ''}`}><strong>{MERGE[w.merge.state]}</strong>{w.merge.note && `：${w.merge.note}`}</p>}
      <div className="foot">
        {mine && !w.merge && spots.length > 0 && !w.cancelled && <button className="primary" onClick={() => send('POST')}>併回主線</button>}
        {mine && w.merge?.state === 'failed' && <button className="primary" onClick={() => send('POST')}>再併一次</button>}
        {mine && w.merge && w.merge.state !== 'running' && <button className="quiet" onClick={() => send('DELETE')}>{w.merge.state === 'failed' ? '先不併' : '取消'}</button>}
        {!mine && !byHand && <button className="small" onClick={onTalk}>留話</button>}
        <details>
          <summary>{spots.length ? `改到 ${spots.length} 個地方` : w.files.length ? `打算改 ${w.files.length} 個檔案` : '詳細'}</summary>
          <ul className="files">
            {w.files.map((f) => (
              <li key={f.file}>
                <code>{f.file}</code>
                {f.plan ? <span className="meta">打算改</span> : f.units.map((u) => (
                  <span key={u.id} className="unit">
                    {u.label}
                    <button aria-label={`釋出 ${f.file} 的 ${u.label}`} title="釋出，讓隊友可以改" onClick={() => onRelease(u.id, `${f.file} 的 ${u.label}`)}>釋出</button>
                  </span>
                ))}
              </li>
            ))}
          </ul>
          <p className="meta">任務 {w.id}{w.branch && w.branch !== 'HEAD' && <> · 分支 <code>{w.branch}</code></>}</p>
        </details>
        <span className="meta when">{!byHand && `${w.tool} · `}{ago(w.lastActiveAt, now)}</span>
      </div>
    </li>
  );
}

// 固定用台北時間，伺服器和瀏覽器算出來才會一樣
const DAY = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', weekday: 'short', timeZone: 'Asia/Taipei' });
function dayOf(iso: string, now: number) {
  const day = DAY.format(new Date(iso));
  return day === DAY.format(now) ? '今天' : day === DAY.format(now - 86_400_000) ? '昨天' : day;
}
const FIRST = 6;

/** 已經併回主線的任務，一個一站，最新的在上面。可以還原，也可以加回來。 */
export function MainLine({ state, act, now, slot }: Shared) {
  const [all, setAll] = useState(false);
  const [target, setTarget] = useState<Task | null>(null);
  const done = state.board.filter((t) => t.status === 'done');
  const shown = all ? done : done.slice(0, FIRST);
  return (
    <section id="main-line">
      <h2>主線 <span className="count">最近 14 天完成 {done.length} 件</span></h2>
      {done.length === 0 && <p className="empty">併回主線的任務會一站一站出現在這裡，改壞了可以從這裡還原。</p>}
      <ol className="mainline">
        {shown.map((t, i) => {
          const day = dayOf(t.at, now);
          return (
            <li key={t.id} id={`task-${t.id}`} className={`stop ${tint(slot(t.memberId))} ${t.undo?.state === 'undone' ? 'undone' : ''}`}>
              {(i === 0 || dayOf(shown[i - 1].at, now) !== day) && <p className="day">{day}</p>}
              <h3>{t.title ?? 'AI 沒有寫任務名稱'}{t.undo?.state === 'undone' && <span className="tag">已還原</span>}</h3>
              {t.summary && <p className="say">{t.summary}</p>}
              <div className="foot">
                {t.who && <Person name={t.who} slot={slot(t.memberId)} />}
                <span className="meta">{ago(t.at, now)}{t.note && ` · ${t.note}`} · 任務 {t.id}</span>
                <div className="choices">
                  {t.undo && <a className="small" href={`https://github.com/${state.repo}/compare/${t.undo.diff}`} target="_blank" rel="noreferrer">看改了什麼</a>}
                  {(t.undo?.state === 'ready' || t.undo?.state === 'undone') && <button className="small" onClick={() => setTarget(t)}>{t.undo.back ? '加回來' : '還原'}</button>}
                  <Move id={t.id} title={t.title ?? String(t.id)} status="done" act={act} />
                </div>
              </div>
              <UndoLine t={t} act={act} onAsk={() => setTarget(t)} />
            </li>
          );
        })}
      </ol>
      {done.length > FIRST && !all && <button onClick={() => setAll(true)}>看更早的 {done.length - FIRST} 件</button>}
      <UndoForm t={target} act={act} onClose={() => setTarget(null)} />
    </section>
  );
}

function UndoLine({ t, act, onAsk }: { t: Task; act: Act; onAsk: () => void }) {
  const u = t.undo;
  if (!u) return null;
  const word = u.back ? '加回來' : '還原';
  const drop = () => act('DELETE', `tasks/${t.id}/undo`);
  if (u.state === 'asked') return <div className="note"><strong>等電腦來{word}</strong>：你或隊友的電腦開著 AI 工具時就會開始。<button className="quiet" onClick={drop}>取消</button></div>;
  if (u.state === 'running') return <p className="note" role="status"><strong>正在{word}</strong>{u.note && `：${u.note}`}</p>;
  if (u.state === 'failed') return <div className="note stop"><strong>沒有{word}</strong>：{u.note}<div className="choices"><button onClick={onAsk}>再試一次</button><button className="quiet" onClick={drop}>知道了</button></div></div>;
  return null;
}

function UndoForm({ t, act, onClose }: { t: Task | null; act: Act; onClose: () => void }) {
  const back = t?.undo?.back ?? false;
  return (
    <Modal open={Boolean(t)} title={`${back ? '加回' : '還原'}「${t?.title ?? ''}」？`} onClose={onClose}>
      <p>{back ? '會把還原掉的修改重新加回主線。' : '主線會退回這個任務之前的樣子，後來其他人的修改會留著。'}會先跑檢查，沒過就不動主線。</p>
      {t?.undo && t.undo.with.length > 0 && <p className="note wait">這幾個是一起併回的，也會一起{back ? '加回來' : '還原'}：{t.undo.with.join('、')}</p>}
      {t?.undo && t.undo.clash.length > 0 && <p className="note wait">有人正在改同一個地方：{t.undo.clash.join('、')}。{back ? '加回來' : '還原'}後，對方的 AI 會收到提醒，先合併最新主線再繼續。</p>}
      <p className="meta">{back ? '' : '之後可以再加回來。'}大家的電腦會自動更新，手上還沒存好的修改不會動。</p>
      <div className="actions">
        <button onClick={onClose}>取消</button>
        <button className={back ? 'primary' : 'danger'} onClick={() => { void act('POST', `tasks/${t!.id}/undo`, { back }); onClose(); }}>{back ? '加回來' : '還原'}</button>
      </div>
    </Modal>
  );
}
