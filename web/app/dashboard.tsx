'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Card } from '../lib/cards.ts';
import type { State } from '../lib/service.ts';
import { Decisions, PlanForm, SwapForm, type SwapTarget } from './cards.tsx';
import { Branches, MainLine } from './lines.tsx';
import { Emblem, lasting, Modal, type Act } from './parts.tsx';
import { Connect, InviteFriend } from './setup.tsx';
import { Avoided, AwayNews, Logout, Members, Phrases, Todos } from './side.tsx';

const FAST = 4000;
const SLOW = 20_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** 看著畫面時每 4 秒更新。切到背景、放著 10 分鐘沒動，或沒有 AI 在做又放著 2 分鐘，就放慢，省下雲端用量。 */
function useLive(initial: State) {
  const [state, setState] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(0);
  const project = useRef(initial.project);
  const calm = useRef(false);
  calm.current = !state.workers.some((w) => w.state === 'working' || w.merge?.state === 'running');

  const load = useCallback(async (looking = true) => {
    const started = busy.current;
    try {
      const res = await fetch(`/api/state?project=${project.current ?? ''}${looking ? '&look' : ''}`, { signal: AbortSignal.timeout(10_000) });
      if (res.status === 401) return location.reload();
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (busy.current === started) {
        project.current = data.project;
        setState(data);
      }
      setError(null);
    } catch {
      setError('連線中斷，畫面可能是舊的。正在重試…');
    }
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let touched = Date.now();
    let loading = false;
    const tick = async () => {
      clearTimeout(timer);
      const watched = !document.hidden || (typeof Notification !== 'undefined' && Notification.permission === 'granted');
      if (watched && !loading) {
        loading = true;
        // 放著很久沒碰，就當作人不在；回來時才看得到這段時間發生的事
        await load(!document.hidden && Date.now() - touched < 10 * MINUTE);
        loading = false;
      }
      clearTimeout(timer);
      timer = setTimeout(tick, document.hidden || Date.now() - touched > (calm.current ? 2 : 10) * MINUTE ? SLOW : FAST);
    };
    const touch = () => {
      const slept = Date.now() - touched > 2 * MINUTE;
      touched = Date.now();
      if (slept) void tick();
    };
    const show = () => {
      if (document.hidden) return;
      touched = Date.now();
      void tick();
    };
    timer = setTimeout(tick, FAST);
    document.addEventListener('visibilitychange', show);
    addEventListener('pointerdown', touch);
    addEventListener('keydown', touch);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', show);
      removeEventListener('pointerdown', touch);
      removeEventListener('keydown', touch);
    };
  }, [load]);

  const act: Act = async (method, route, body) => {
    busy.current++;
    const res = await fetch(`/api/${route}?project=${project.current ?? ''}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }).catch(() => null);
    busy.current++;
    const data = await res?.json().catch(() => null);
    if (!res?.ok) return setError(data?.error ?? '沒有成功，請再試一次。');
    setError(null);
    project.current = data.project;
    setState(data);
  };
  const choose = async (id: number) => {
    busy.current++; // 正在路上的舊專案資料不要蓋過來
    project.current = id;
    history.replaceState(null, '', `/?project=${id}`);
    await load();
  };
  return { state, error, act, choose };
}

type Need = { id: string; title: string; body: string; href: string };

/** 輪到自己處理的事：投票、幫忙、有人在等、留話、可以繼續了、停下來等、沒併成功、放太久、沒還原成功。 */
function needs(state: State): Need[] {
  const now = Date.parse(state.now);
  const mine = state.workers.filter((w) => w.memberId === state.me.id);
  const of = (title: string, list: typeof mine, say: (w: (typeof mine)[number]) => string) =>
    list.map((w) => ({ id: `${title}-${w.id}`, title, body: `${w.title ?? w.tool}：${say(w)}`, href: `#task-${w.id}` }));
  return [
    ...state.cards.filter((c) => c.status === 'open' && ((c.canVote && c.myChoice === null) || (c.kind === 'help' && c.memberId !== state.me.id && !c.helper)))
      .map((c) => ({ id: `card-${c.id}-${c.version}`, title: c.kind === 'help' ? `${c.who} 需要幫忙` : '等你決定', body: c.title, href: `#card-${c.id}` })),
    ...state.workers.flatMap((w) => w.waitingFor.filter((b) => b.who === state.me.name && w.memberId !== state.me.id)
      .map((b) => ({ id: `wanted-${b.id}`, title: `${w.who} 在等你`, body: `${b.file} 的 ${b.label} 做好的話先併回主線，對方就能繼續`, href: `#task-${b.task}` }))),
    ...mine.flatMap((w) => w.said.filter((n) => !n.seen).map((n) => ({ id: `said-${n.id}`, title: `${n.who} 留話`, body: n.text, href: `#task-${w.id}` }))),
    ...of('可以繼續了', mine.filter((w) => w.state === 'ready'), () => '跟 AI 說一聲就能接著做'),
    ...of('AI 停下來等', mine.filter((w) => w.state === 'blocked'), (w) => (w.waitingFor[0] ? `等 ${w.waitingFor[0].who} 先改完 ${w.waitingFor[0].file}` : '等隊友先改完')),
    ...of('沒有併回主線', mine.filter((w) => w.merge?.state === 'failed'), (w) => w.merge!.note ?? '看看原因'),
    ...of('還沒併回主線', mine.filter((w) => !w.merge && !w.cancelled && w.state !== 'working' && now - Date.parse(w.lastActiveAt) > DAY && w.files.some((f) => f.units.length)),
      (w) => `放了 ${lasting(w.lastActiveAt, now)}，隊友改到同一處會被擋。做好就併回，不要了就請 AI 改回來`),
    ...state.board.filter((t) => t.undo?.state === 'failed' && t.undo.who === state.me.name)
      .map((t) => ({ id: `undo-${t.id}`, title: `沒有${t.undo!.back ? '加回來' : '還原'}`, body: `${t.title ?? `任務 ${t.id}`}：${t.undo!.note ?? ''}`, href: `#task-${t.id}` })),
  ];
}

/** 有新的事輪到自己：改分頁標題，也可以跳桌面通知。 */
function useAlerts(events: Need[]) {
  const seen = useRef(new Set(events.map((e) => e.id)));
  const ids = events.map((e) => e.id).join();
  useEffect(() => {
    document.title = events.length ? `（${events.length}）${events[0].title} · 協作牆` : '協作牆';
    for (const e of events) {
      if (seen.current.has(e.id)) continue;
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          new Notification(e.title, { body: e.body, tag: e.id });
        } catch {
          // 手機瀏覽器不支援這種通知，分頁標題仍會更新
        }
      }
    }
    seen.current = new Set(events.map((e) => e.id));
  }, [ids]);
}

function summary(state: State): string {
  const editing = new Set(state.workers.filter((w) => w.files.some((f) => f.units.length)).map((w) => w.memberId)).size;
  const waiting = state.workers.filter((w) => w.state === 'blocked').length;
  return [
    editing ? `${editing} 個人有還沒併回主線的修改` : '目前沒有人在改',
    waiting && `${waiting} 個 AI 停下在等`,
    state.collisions.length ? `${state.collisions.length} 處相撞` : editing > 0 && '沒有相撞',
  ].filter(Boolean).join('，');
}

export default function Dashboard({ initial }: { initial: State }) {
  const { state, error, act, choose } = useLive(initial);
  const [connecting, setConnecting] = useState(false);
  const [plan, setPlan] = useState<{ open: boolean; card: Card | null }>({ open: false, card: null });
  const [swap, setSwap] = useState<SwapTarget | null>(null);
  const yours = needs(state);
  useAlerts(yours);
  const now = Date.parse(state.now);
  const slot = (id: number | null) => state.members.findIndex((m) => m.id === id) + 1;
  const connected = state.members.some((m) => m.id === state.me.id && m.devices.some((d) => d.here));
  const shared = { state, act, now, slot };

  if (!state.project) return <Start state={state} act={act} error={error} />;
  const [owner, name] = state.repo!.split('/');
  return (
    <>
      <header className="band">
        <div>
          <div>
            <h1><small>{owner}</small>{name}</h1>
            <p>{summary(state)}</p>
          </div>
          <div className="tools">
            {state.projects.length > 1 && (
              <select aria-label="換專案" value={state.project} onChange={(e) => choose(Number(e.target.value))}>
                {state.projects.map((p) => <option key={p.id} value={p.id}>{p.repo}</option>)}
              </select>
            )}
            <NotifyButton />
            <button onClick={() => setPlan({ open: true, card: null })}>改計劃</button>
          </div>
        </div>
      </header>
      <main className="wall">
        <div className="top-notes">
          {error && <p className="alert" role="alert">{error}</p>}
          {!connected && (
            <section className="notice">
              <p><strong>你的電腦還沒接上這個專案。</strong>接上後，你的 AI 才會避開隊友正在改的地方。</p>
              <button className="primary" onClick={() => setConnecting(true)}>連接電腦</button>
            </section>
          )}
          {state.collisions.length > 0 && (
            <section className="alert" aria-label="相撞警告">
              <strong>有兩邊改到同一處，合併時會衝突</strong>
              <ul>{state.collisions.map((c, i) => <li key={i}><code>{c.file}</code> 的 {c.label}：{c.who.join(' 和 ')}</li>)}</ul>
            </section>
          )}
          {yours.length > 0 && (
            <section className="yours">
              <h2>輪到你 <span className="count">{yours.length}</span></h2>
              <ul>{yours.map((n) => <li key={n.id}><a href={n.href}><strong>{n.title}</strong><span>{n.body}</span></a></li>)}</ul>
            </section>
          )}
          <AwayNews {...shared} />
        </div>
        <div className="stack">
          <Decisions {...shared} onEdit={(card) => setPlan({ open: true, card })} />
          <Branches {...shared} onSwap={setSwap} />
          <MainLine {...shared} />
        </div>
        <div className="stack side">
          <Todos {...shared} />
          <Avoided {...shared} />
          <Phrases />
          <Members {...shared} onConnect={() => setConnecting(true)} />
        </div>
      </main>
      <Modal open={connecting} title="連接電腦" onClose={() => setConnecting(false)}><Connect key={state.project} state={state} /></Modal>
      <PlanForm state={state} act={act} editing={plan.card} open={plan.open} onClose={() => setPlan((p) => ({ ...p, open: false }))} />
      <SwapForm target={swap} act={act} onClose={() => setSwap(null)} />
    </>
  );
}

/** 還沒有任何專案：只顯示接下來要做的兩件事。 */
function Start({ state, act, error }: { state: State; act: Act; error: string | null }) {
  return (
    <main className="start">
      <Emblem />
      <header>
        <h1>接上第一個專案</h1>
        <p>{state.me.name}，只要做一次，之後照平常跟 AI 說要做什麼就好。</p>
      </header>
      {error && <p className="alert" role="alert">{error}</p>}
      <Connect state={state} />
      <section className="form">
        <h2>找朋友一起</h2>
        <p>{state.members.length > 1 ? `已經加入：${state.members.map((m) => m.name).join('、')}` : '現在就可以先邀請，不用等專案接好。'}</p>
        <div><InviteFriend state={state} act={act} /></div>
      </section>
      <Logout name={state.me.name} />
    </main>
  );
}

/** 手機瀏覽器不能跳這種通知，就不顯示按鈕。 */
function NotifyButton() {
  const [ask, setAsk] = useState(false);
  useEffect(() => setAsk(typeof Notification !== 'undefined' && Notification.permission === 'default' && !matchMedia('(pointer: coarse)').matches), []);
  return ask ? <button onClick={async () => { await Notification.requestPermission(); setAsk(false); }}>有事時通知我</button> : null;
}
