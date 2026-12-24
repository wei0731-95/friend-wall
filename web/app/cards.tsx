'use client';
import { useState, type FormEvent } from 'react';
import type { Card } from '../lib/cards.ts';
import type { State } from '../lib/service.ts';
import { ago, Modal, Person, until, type Act } from './parts.tsx';

const KINDS: Record<Card['kind'], string> = { help: '需要幫忙', choice: '重大選擇', plan: '改計劃', swap: '換順序' };
const RECEIPT = { received: '已收到', waiting: '還沒收到', ignored: '收到了，但還在改取消的東西' };

function who(c: Card): string {
  if (c.kind === 'help') return c.helper ? `${c.helper} 正在幫忙` : '任何人都可以幫忙';
  if (c.kind === 'plan') return '影響全員，每個人都要投票';
  if (c.kind === 'swap') return `等 ${c.voters.join('、')} 決定`;
  return c.everyone ? `影響 ${c.voters.join('、')}${c.voters.length > 1 ? '，要全部同意' : ''}` : '目前沒有影響到誰，任何一位隊友同意就可以';
}
function fallback(c: Card, now: number): string {
  if (c.kind === 'help') return 'AI 停在這裡，等人來幫忙';
  if (c.kind === 'swap') return '照原本的順序';
  if (c.kind === 'choice') return 'AI 在自己的分支繼續做，但不能併回主線';
  return `${until(c.deadline!, now)}用已投的多數決定，平手就維持原樣`;
}

export function Decisions({ state, act, now, slot, onEdit }: { state: State; act: Act; now: number; slot: (id: number | null) => number; onEdit: (c: Card) => void }) {
  const open = state.cards.filter((c) => c.status === 'open');
  const past = state.cards.filter((c) => c.status !== 'open');
  if (!open.length && !past.length) return null;
  return (
    <section className="decisions">
      <h2>待決定 <span className="count">{open.length}</span></h2>
      {open.length === 0 && <p className="empty">現在沒有要決定的事。</p>}
      <ul className="cards">
        {open.map((c) => <Decision key={`${c.id}.${c.version}`} c={c} me={state.me.id} act={act} now={now} slot={slot} onEdit={onEdit} />)}
      </ul>
      {past.length > 0 && (
        <details>
          <summary>最近 7 天的決定 <span className="count">{past.length}</span></summary>
          <ul className="past">
            {past.map((c) => (
              <li key={c.id}>
                <strong>{c.status === 'yes' ? '同意' : c.kind === 'plan' ? '維持原樣' : '不同意'}</strong>：{c.title}
                <span className="meta"> #{c.id} · {KINDS[c.kind]} · {ago(c.at, now)}{c.result && ` · ${c.result}`}</span>
                {c.receipts.length > 0 && (
                  <ul className="receipts">
                    {c.receipts.map((r, i) => <li key={i} className={r.state}>{r.who} 的 {r.tool}{r.title && `（${r.title}）`}：{RECEIPT[r.state]}</li>)}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function Decision({ c, me, act, now, slot, onEdit }: { c: Card; me: number; act: Act; now: number; slot: (id: number | null) => number; onEdit: (c: Card) => void }) {
  const [note, setNote] = useState('');
  const mine = c.memberId === me;
  const asks = (c.canVote && c.myChoice === null) || (c.kind === 'help' && !mine && !c.helper);
  const vote = (choice: number) => act('POST', `cards/${c.id}/vote`, { choice, note, version: c.version });
  const details = c.lines.filter((l) => l !== c.title);
  return (
    <li className={`decision ${asks ? 'asks' : ''}`}>
      <div className="line">
        <strong className="kind">{KINDS[c.kind]}{c.urgent && '・急'}</strong>
        <span className="meta">#{c.id} · {ago(c.at, now)}</span>
      </div>
      <h3>{c.title}</h3>
      <p className="meta"><Person name={c.who} slot={slot(c.memberId)} />{c.tool && ` 的 ${c.tool}`}</p>
      {c.detail && <p className="detail">{c.detail}</p>}
      {details.length > 0 && <ul className="lines">{details.map((l, i) => <li key={i} className={l.startsWith('+ ') ? 'plus' : l.startsWith('- ') ? 'minus' : ''}>{l}</li>)}</ul>}
      {c.kind === 'help' && c.options.length > 0 && <p>想到的做法：{c.options.join('、')}</p>}
      <dl>
        <dt>誰決定</dt><dd>{who(c)}</dd>
        <dt>沒人回</dt><dd>{fallback(c, now)}</dd>
        {c.votes.length > 0 && <><dt>已投票</dt><dd>{c.votes.map((v) => `${v.who}：${c.options[v.choice]}${v.note ? `（${v.note}）` : ''}`).join('、')}</dd></>}
      </dl>
      {(c.canVote || c.kind === 'help') && (
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} aria-label="補充說明" placeholder={c.kind === 'help' ? '怎麼解決的（AI 會看到）' : '補充說明，可以不寫（AI 會看到）'} />
      )}
      <div className="choices">
        {c.canVote && c.options.map((o, i) => <button key={i} aria-pressed={c.myChoice === i} onClick={() => vote(i)}>{c.myChoice === i && '✓ '}{o}</button>)}
        {c.kind === 'help' && !mine && !c.helper && <button className="primary" onClick={() => act('POST', `cards/${c.id}/help`)}>我來幫忙</button>}
        {c.kind === 'help' && <button onClick={() => act('POST', `cards/${c.id}/close`, { note })}>解決了</button>}
        {mine && c.kind === 'plan' && !c.fromFile && <button className="quiet" onClick={() => onEdit(c)}>修改內容</button>}
        {mine && (c.kind === 'swap' || (c.kind === 'plan' && !c.fromFile)) && <button className="quiet" onClick={() => act('POST', `cards/${c.id}/close`, {})}>收回</button>}
      </div>
      {mine && c.kind === 'choice' && <p className="meta">這是你的 AI 提出的，要由隊友決定。</p>}
    </li>
  );
}

/** 提議改計劃，或修改自己的提議。 */
export function PlanForm({ state, act, editing, open, onClose }: { state: State; act: Act; editing: Card | null; open: boolean; onClose: () => void }) {
  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const body = { title: data.get('title'), reason: data.get('reason'), urgent: data.get('urgent') === 'on', cancels: data.getAll('cancels').map(Number) };
    onClose();
    await act(editing ? 'PATCH' : 'POST', editing ? `cards/${editing.id}` : 'cards', body);
  }
  const tasks = state.board.filter((t) => t.status !== 'done');
  return (
    <Modal open={open} title={editing ? '修改提議' : '改計劃'} onClose={onClose}>
      <form key={editing ? `${editing.id}.${editing.version}` : `new.${open}`} className="form" onSubmit={send}>
        <label>要改成什麼<input name="title" required maxLength={120} defaultValue={editing?.title} placeholder="例如：先不做登入，改用連結分享" /></label>
        <label>原因<textarea name="reason" maxLength={500} rows={3} defaultValue={editing?.detail} /></label>
        {tasks.length > 0 && (
          <fieldset>
            <legend>通過後要取消的任務</legend>
            {tasks.map((t) => <label key={t.id} className="check"><input type="checkbox" name="cancels" value={t.id} defaultChecked={editing?.cancels.includes(t.id)} />{t.title ?? `任務 ${t.id}`}{t.who && `（${t.who}）`}</label>)}
          </fieldset>
        )}
        <label className="check"><input type="checkbox" name="urgent" defaultChecked={editing?.urgent} />急件，2 小時後就結束投票（平常是 24 小時）</label>
        <p className="meta">{editing ? '改了之後，大家之前投的票會失效，要重新投。' : '全員投票，你算同意一票。通過後會寫進 PLAN.md，每個人的 AI 下次改檔前都會先讀到。'}</p>
        <div className="actions"><button type="button" onClick={onClose}>取消</button><button className="primary">{editing ? '重新投票' : '開始投票'}</button></div>
      </form>
    </Modal>
  );
}

export type SwapTarget = { id: number; what: string; who: string; mode: 'yield' | 'together' };
export function SwapForm({ target, act, onClose }: { target: SwapTarget | null; act: Act; onClose: () => void }) {
  const together = target?.mode === 'together';
  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const note = new FormData(e.currentTarget).get('note');
    onClose();
    await act('POST', `blocks/${target!.id}/swap`, { mode: target!.mode, note });
  }
  return (
    <Modal open={Boolean(target)} title={together ? `請 ${target?.who} 一起改` : `請 ${target?.who} 先讓`} onClose={onClose}>
      <form key={target?.id} className="form" onSubmit={send}>
        <p>{together ? `${target?.who} 同意後，對方的 AI 會一起改 ${target?.what}，你就不用等。` : `${target?.who} 同意後，你的 AI 先改 ${target?.what}，對方已經寫好的會留著，之後再合併。`}</p>
        <label>{together ? '要對方幫你改什麼' : '想跟對方說的話'}<textarea name="note" rows={3} maxLength={300} required={together} /></label>
        <div className="actions"><button type="button" onClick={onClose}>取消</button><button className="primary">送出</button></div>
      </form>
    </Modal>
  );
}
