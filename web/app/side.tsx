'use client';
import { useState, type FormEvent } from 'react';
import type { News } from '../lib/away.ts';
import type { State } from '../lib/service.ts';
import { ago, lasting, Modal, Move, Person, type Act, type Slot } from './parts.tsx';
import { InviteFriend } from './setup.tsx';

type Shared = { state: State; act: Act; now: number; slot: Slot };

const NEWS: Record<News['kind'], string> = { merged: '完成了', undone: '還原了', restored: '加回了', decided: '提的決定有結果', helped: '的問題解決了', joined: '加入了' };
const FIRST = 4;

/** 離開一陣子再回來，先看這段時間發生了什麼。 */
export function AwayNews({ state, act, now, slot }: Shared) {
  const [all, setAll] = useState(false);
  if (!state.away) return null;
  const { since, items, more } = state.away;
  const shown = all ? items : items.slice(0, FIRST);
  return (
    <section className="away" aria-label="你不在時發生的事">
      <div className="line">
        <h2>你不在的 {lasting(since, now)}</h2>
        <button className="small" onClick={() => act('POST', 'away/read')}>知道了</button>
      </div>
      <ul>
        {shown.map((n, i) => (
          <li key={i}>
            <p><Person name={n.who} slot={slot(n.memberId)} /> {NEWS[n.kind]}{n.title && <strong> {n.title}</strong>} <span className="meta">{ago(n.at, now)}</span></p>
            {n.text && <p className="say">{n.text}</p>}
          </li>
        ))}
      </ul>
      {!all && items.length > FIRST && <button className="quiet" onClick={() => setAll(true)}>還有 {items.length - FIRST} 件</button>}
      {more > 0 && (all || items.length <= FIRST) && <p className="meta">更早還有 {more} 件，在下面的主線看得到。</p>}
    </section>
  );
}

export function Todos({ state, act }: Shared) {
  const todos = state.board.filter((t) => t.status === 'todo');
  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    await act('POST', 'tasks', { title: new FormData(form).get('title') });
    form.reset();
  }
  return (
    <section>
      <h2>待辦 <span className="count">{todos.length}</span></h2>
      <form onSubmit={add} className="inline">
        <input name="title" aria-label="新任務" placeholder="想做什麼？" maxLength={80} required />
        <button>新增</button>
      </form>
      {todos.length > 0 && (
        <ul className="rows">
          {todos.map((t) => (
            <li key={t.id} className="line"><span><span className="meta">{t.id}</span> {t.title}</span><Move id={t.id} title={t.title ?? String(t.id)} status="todo" act={act} /></li>
          ))}
        </ul>
      )}
      <p className="meta">{todos.length ? `跟 AI 說「做任務 ${todos[0].id}」就會開始。` : '寫下來，大家的 AI 開始工作時都看得到。'}</p>
    </section>
  );
}

export function Avoided({ state, act, now }: Shared) {
  const data = state.avoided;
  const split = data.hot && `把 ${data.hot.file} 拆成幾個小檔案`;
  const max = Math.max(1, ...data.days.map((d) => d.count));
  const week = data.days.reduce((n, d) => n + d.count, 0);
  return (
    <section>
      <h2>避開的衝突</h2>
      <div className="avoided">
        <p className="hero">{data.total}<span> 次</span></p>
        <div className="bars" role="img" aria-label={`最近 7 天每天避開的次數：${data.days.map((d) => `${d.day.slice(5)} ${d.count} 次`).join('、')}`}>
          {data.days.map((d) => (
            <div key={d.day} className="bar" tabIndex={0}>
              <span className="tip">{d.day.slice(5).replace('-', '/')}：{d.count} 次</span>
              <i style={{ height: `${(d.count / max) * 100}%` }} />
              <small>{Number(d.day.slice(8))}</small>
            </div>
          ))}
        </div>
      </div>
      <p className="meta">最近 7 天 {week} 次。同一個地方重試不會重複算。</p>
      {data.hot && (
        <div className="note">
          最常撞到 <code>{data.hot.file}</code>（{data.hot.count} 次）。請 AI 拆成幾個小檔案，大家就比較不用等。
          {!state.board.some((t) => t.title === split && t.status !== 'done') && <div className="choices"><button className="small" onClick={() => act('POST', 'tasks', { title: split })}>加到待辦</button></div>}
        </div>
      )}
      {data.recent.length > 0 && (
        <details>
          <summary>最近避開的</summary>
          <ul className="rows">
            {data.recent.map((r, i) => (
              <li key={i}><code>{r.file}</code> {r.label}<br /><span className="meta">{r.blocked} 讓 {r.blocker} 先改 · {ago(r.at, now)}</span></li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

const PHRASES = [
  ['併回主線', '檢查沒問題就放進主線，隊友會自動拿到'],
  ['做任務 12', '從待辦挑一個開始'],
  ['還原剛剛併回的', '主線退回之前的樣子'],
  ['我卡住了，請隊友幫忙', '貼一張求助卡，附上問題'],
  ['我想改計劃：先不做登入', '請大家投票'],
];
/** 剛加入的朋友不用記指令，照著說就好。 */
export const Phrases = () => (
  <section>
    <h2>跟 AI 這樣說就好</h2>
    <dl className="phrases">{PHRASES.map(([say, what]) => <div key={say}><dt>「{say}」</dt><dd className="meta">{what}</dd></div>)}</dl>
  </section>
);

const PLACES = { latest: '已是最新的主線', dirty: '有新版，但有沒存好的修改，先沒更新', conflict: '和新版衝突，先沒更新' };
const REMOVE = {
  members: '這位成員會馬上不能登入，登記的檔案也會全部釋出。',
  devices: '這台電腦會停止同步。之後可以重新連接。',
  projects: '這面牆不再顯示這個專案，登記的檔案也會全部釋出。GitHub 上的專案不受影響。之後有人再用 AI 做它，就會自己回來。',
};
type Removing = { kind: keyof typeof REMOVE; id: number; name: string };

export const Logout = ({ name }: { name: string }) => <button className="quiet" onClick={async () => { await fetch('/api/auth/logout', { method: 'POST' }); location.href = '/'; }}>登出 {name}</button>;

export function Members({ state, act, now, slot, onConnect }: Shared & { onConnect: () => void }) {
  const [removing, setRemoving] = useState<Removing | null>(null);
  return (
    <section className="members">
      <h2>成員和電腦</h2>
      <ul className="rows">
        {state.members.map((m) => (
          <li key={m.id}>
            <div className="line">
              <Person name={m.name} slot={slot(m.id)} />
              {m.id !== state.me.id && <button className="quiet" aria-label={`移除 ${m.name}`} onClick={() => setRemoving({ kind: 'members', id: m.id, name: m.name })}>移除</button>}
            </div>
            {!m.devices.some((d) => d.here) && <p className="meta">還沒接上這個專案</p>}
            {m.devices.filter((d) => d.here || m.id === state.me.id).map((d) => (
              <div key={d.id} className="line meta">
                <span>{d.name}{!d.here && '（接在別的專案）'} · {d.lastSeenAt ? `${ago(d.lastSeenAt, now)}同步` : '還沒同步'}{d.place && <><br />{PLACES[d.place]}</>}</span>
                {m.id === state.me.id && <button className="quiet" aria-label={`移除 ${d.name}`} onClick={() => setRemoving({ kind: 'devices', id: d.id, name: d.name })}>移除</button>}
              </div>
            ))}
          </li>
        ))}
      </ul>
      <div className="choices">
        <InviteFriend state={state} act={act} />
        <button onClick={onConnect}>連接電腦或別的專案</button>
      </div>
      <div className="choices">
        <Logout name={state.me.name} />
        <button className="quiet" onClick={() => setRemoving({ kind: 'projects', id: state.project!, name: state.repo! })}>從牆上移除這個專案</button>
      </div>
      <Modal open={Boolean(removing)} title={`移除 ${removing?.name ?? ''}？`} onClose={() => setRemoving(null)}>
        <p>{removing && REMOVE[removing.kind]}</p>
        <div className="actions">
          <button onClick={() => setRemoving(null)}>取消</button>
          <button className="danger" onClick={() => { void act('DELETE', `${removing!.kind}/${removing!.id}`); setRemoving(null); }}>移除</button>
        </div>
      </Modal>
    </section>
  );
}
