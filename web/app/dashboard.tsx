'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { State, Worker } from '../lib/service.ts';

type Act = (method: string, route: string, body?: unknown) => Promise<void>;
type Status = State['board'][number]['status'];

const STATES: Record<Worker['state'], [icon: string, label: string]> = {
  working: ['●', 'AI 正在做'],
  waiting: ['○', '等使用者下一步'],
  blocked: ['■', '停下等隊友'],
  ready: ['▶', '可以繼續了'],
  offline: ['–', '離線'],
  stuck: ['!', '需要幫忙'],
};
const COLUMNS: [Status, string, string][] = [
  ['todo', '待辦', '還沒有待辦。新增一張，AI 開始時也會看到。'],
  ['doing', '進行中', 'AI 開始改檔後會自動出現。'],
  ['done', '完成', '併回主線後會自動移過來。'],
];

function ago(iso: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return '剛剛';
  if (minutes < 60) return `${minutes} 分鐘前`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)} 小時前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

const FAST = 3000;
const SLOW = 20_000;

/** 看著畫面時每 3 秒更新；放著 10 分鐘沒動或切到背景就放慢，省下雲端用量。 */
function useLive(initial: State) {
  const [state, setState] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(0);

  const load = useCallback(async () => {
    const started = busy.current;
    try {
      const res = await fetch('/api/state', { signal: AbortSignal.timeout(10_000) });
      if (res.status === 401) return location.reload();
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (busy.current === started) setState(data);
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
        await load();
        loading = false;
      }
      clearTimeout(timer);
      timer = setTimeout(tick, document.hidden || Date.now() - touched > 600_000 ? SLOW : FAST);
    };
    const touch = () => {
      const slept = Date.now() - touched > 600_000;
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
    const res = await fetch(`/api/${route}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }).catch(() => null);
    busy.current++;
    const data = await res?.json().catch(() => null);
    if (!res?.ok) return setError(data?.error ?? '沒有成功，請再試一次。');
    setError(null);
    setState(data);
  };
  return { state, error, act };
}

/** 等待的事可以繼續時，改分頁標題，也可以跳桌面通知。 */
function useReadyAlert(state: State) {
  const ready = state.workers.filter((w) => w.memberId === state.me.id && w.state === 'ready');
  const seen = useRef(new Set(ready.map((w) => w.id)));
  const ids = ready.map((w) => w.id).join();
  useEffect(() => {
    document.title = ready.length ? `（${ready.length}）可以繼續了 · 協作牆` : '協作牆';
    for (const w of ready) {
      if (seen.current.has(w.id)) continue;
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          new Notification('可以繼續了', { body: `${w.title ?? w.tool}：隊友已經併回主線，跟 AI 說一聲就能接著做。`, tag: `ready-${w.id}` });
        } catch {
          // 手機瀏覽器不支援這種通知，分頁標題仍會更新
        }
      }
    }
    seen.current = new Set(ready.map((w) => w.id));
  }, [ids]);
}

export default function Dashboard({ initial }: { initial: State }) {
  const { state, error, act } = useLive(initial);
  const [release, setRelease] = useState<{ id: number; what: string; who: string } | null>(null);
  useReadyAlert(state);
  const now = Date.parse(state.now);
  const slot = (id: number | null) => state.members.findIndex((m) => m.id === id) + 1;
  const editing = state.workers.filter((w) => w.files.some((f) => f.units.length));
  const waiting = state.workers.filter((w) => w.state === 'blocked');

  return (
    <>
      <header className="top">
        <div>
          <h1>{state.repo ?? '協作牆'}</h1>
          <p>
            {editing.length ? `${new Set(editing.map((w) => w.memberId)).size} 個人有還沒併回主線的修改` : '目前沒有人在改'}
            {waiting.length > 0 && `，${waiting.length} 個 AI 停下在等`}
            {state.collisions.length > 0 ? `，${state.collisions.length} 處相撞` : editing.length > 0 && '，沒有相撞'}
          </p>
        </div>
        <NotifyButton />
      </header>
      {error && <p className="alert" role="alert">{error}</p>}
      {state.collisions.length > 0 && (
        <section className="alert" aria-label="相撞警告">
          <strong>有兩邊改到同一處，合併時會衝突</strong>
          <ul>{state.collisions.map((c, i) => <li key={i}><code>{c.file}</code> 的 {c.label}：{c.who.join(' 和 ')}</li>)}</ul>
        </section>
      )}
      <main className="wall">
        <div className="stack">
          <section>
            <h2>現在誰在做什麼</h2>
            {state.workers.length === 0 && (
              <p className="empty">{state.members.some((m) => m.devices.length) ? '現在沒有人在用 AI 改這個專案。' : '先在「成員和電腦」連接你的電腦，AI 開始工作後會自動出現在這裡。'}</p>
            )}
            <ul className="workers">
              {state.workers.map((w) => (
                <WorkerRow key={w.id} w={w} now={now} slot={slot(w.memberId)} onRelease={(id, what) => setRelease({ id, what, who: w.who })} />
              ))}
            </ul>
          </section>
          <Board state={state} act={act} slot={slot} />
        </div>
        <div className="stack">
          <Avoided data={state.avoided} now={now} />
          <Members state={state} act={act} now={now} slot={slot} />
        </div>
      </main>
      <Modal open={Boolean(release)} title={`釋出 ${release?.what ?? ''}？`} onClose={() => setRelease(null)}>
        <p>釋出後，隊友的 AI 就能改這裡。{release?.who} 的修改不會不見，但如果還沒併回主線，合併時可能要處理衝突。</p>
        <div className="actions">
          <button onClick={() => setRelease(null)}>取消</button>
          <button className="primary" onClick={() => { void act('POST', `claims/${release!.id}/release`); setRelease(null); }}>釋出</button>
        </div>
      </Modal>
    </>
  );
}

const Person = ({ name, slot }: { name: string; slot: number }) => <span className={`person p${slot > 8 ? 0 : slot}`}>{name}</span>;

function WorkerRow({ w, now, slot, onRelease }: { w: Worker; now: number; slot: number; onRelease: (id: number, what: string) => void }) {
  const [icon, label] = STATES[w.state];
  return (
    <li className="worker">
      <div className="line">
        <Person name={w.who} slot={slot} />
        <span className={`state ${w.state}`}><span aria-hidden="true">{icon}</span> {label}</span>
      </div>
      <h3>{w.title ?? (w.files.length ? 'AI 還沒寫任務名稱' : '還沒開始改檔')}</h3>
      <p className="meta">{w.tool}{w.branch && w.branch !== 'HEAD' && <> · 分支 <code>{w.branch}</code></>} · {ago(w.lastActiveAt, now)}</p>
      {w.waitingFor.map((b, i) => (
        <p key={i} className="wait">在等 {b.who} 的 <code>{b.file}</code> {b.label}</p>
      ))}
      {w.mutual && <p className="wait"><strong>兩邊正在互等。</strong>請其中一邊先併回主線，或釋出自己的登記。</p>}
      {w.files.length > 0 && (
        <ul className="files">
          {w.files.map((f) => (
            <li key={f.file}>
              <code>{f.file}</code>
              {f.plan ? <span className="plan">打算改</span> : f.units.map((u) => (
                <span key={u.id} className="unit">
                  {u.label}
                  <button aria-label={`釋出 ${f.file} 的 ${u.label}`} title="釋出，讓隊友可以改" onClick={() => onRelease(u.id, `${f.file} 的 ${u.label}`)}>釋出</button>
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Board({ state, act, slot }: { state: State; act: Act; slot: (id: number | null) => number }) {
  const [over, setOver] = useState<Status | null>(null);
  const move = (id: number, status: string) => act('PATCH', `tasks/${id}`, { status });
  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    await act('POST', 'tasks', { title: new FormData(form).get('title') });
    form.reset();
  }
  return (
    <section>
      <h2>任務牆</h2>
      <div className="columns">
        {COLUMNS.map(([status, name, empty]) => {
          const cards = state.board.filter((t) => t.status === status);
          return (
            <div
              key={status}
              className={`column ${over === status ? 'over' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setOver(status); }}
              onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null); }}
              onDrop={(e) => {
                e.preventDefault();
                setOver(null);
                const id = Number(e.dataTransfer.getData('text/plain'));
                if (state.board.some((t) => t.id === id && t.status !== status)) void move(id, status);
              }}
            >
              <h3>{name} <span className="count">{cards.length}</span></h3>
              {status === 'todo' && (
                <form onSubmit={add} className="inline">
                  <input name="title" aria-label="新任務" placeholder="新任務" maxLength={80} required />
                  <button>新增</button>
                </form>
              )}
              {cards.length === 0 && <p className="empty">{empty}</p>}
              <ul>
                {cards.map((t) => (
                  <li key={t.id} className="card" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', String(t.id))}>
                    <p>{t.title ?? 'AI 還沒寫任務名稱'}</p>
                    <div className="line">
                      <span className="meta">#{t.id} {t.who && <Person name={t.who} slot={slot(t.memberId)} />}</span>
                      <select aria-label={`移動「${t.title ?? t.id}」`} value={t.status} onChange={(e) => move(t.id, e.target.value)}>
                        {COLUMNS.map(([s, n]) => <option key={s} value={s}>{n}</option>)}
                        <option value="archived">移除</option>
                      </select>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Avoided({ data, now }: { data: State['avoided']; now: number }) {
  const max = Math.max(1, ...data.days.map((d) => d.count));
  const week = data.days.reduce((n, d) => n + d.count, 0);
  return (
    <section>
      <h2>避開的衝突</h2>
      <p className="hero">{data.total}<span> 次</span></p>
      <p className="meta">最近 7 天 {week} 次。同一個地方重試不會重複算。</p>
      <div className="bars" role="img" aria-label={`最近 7 天每天避開的次數：${data.days.map((d) => `${d.day.slice(5)} ${d.count} 次`).join('、')}`}>
        {data.days.map((d) => (
          <div key={d.day} className="bar" tabIndex={0}>
            <span className="tip">{d.day.slice(5).replace('-', '/')}：{d.count} 次</span>
            <i style={{ height: `${(d.count / max) * 100}%` }} />
            <small>{Number(d.day.slice(8))}</small>
          </div>
        ))}
      </div>
      {data.recent.length > 0 && (
        <ul className="recent">
          {data.recent.map((r, i) => (
            <li key={i}><code>{r.file}</code> {r.label}<br /><span className="meta">{r.blocked} 讓 {r.blocker} 先改 · {ago(r.at, now)}</span></li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Members({ state, act, now, slot }: { state: State; act: Act; now: number; slot: (id: number) => number }) {
  const [invite, setInvite] = useState<{ code: string; server: string } | null>(null);
  const [removing, setRemoving] = useState<{ route: string; name: string } | null>(null);
  const [failed, setFailed] = useState(false);
  async function connect() {
    const res = await fetch('/api/invites', { method: 'POST' }).catch(() => null);
    setFailed(!res?.ok);
    if (res?.ok) setInvite(await res.json());
  }
  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    await act('POST', 'members', { login: new FormData(form).get('login') });
    form.reset();
  }
  return (
    <section className="members">
      <h2>成員和電腦</h2>
      <ul>
        {state.members.map((m) => (
          <li key={m.id}>
            <div className="line">
              <Person name={m.name} slot={slot(m.id)} />
              {m.id !== state.me.id && <button className="quiet" onClick={() => setRemoving({ route: `members/${m.id}`, name: m.name })}>移除</button>}
            </div>
            {m.devices.length === 0 && <p className="meta">還沒連接電腦</p>}
            {m.devices.map((d) => (
              <div key={d.id} className="line meta">
                <span>{d.name} · {d.lastSeenAt ? `${ago(d.lastSeenAt, now)}同步` : '還沒同步'}</span>
                {m.id === state.me.id && <button className="quiet" onClick={() => setRemoving({ route: `devices/${d.id}`, name: d.name })}>移除</button>}
              </div>
            ))}
          </li>
        ))}
      </ul>
      <button className="primary" onClick={connect}>連接這台電腦</button>
      {failed && <p className="alert" role="alert">沒有成功，請再試一次。</p>}
      <form onSubmit={add} className="inline">
        <label htmlFor="login">加朋友</label>
        <input id="login" name="login" placeholder="GitHub 帳號" required autoCapitalize="none" autoCorrect="off" />
        <button>加入</button>
      </form>
      <button className="quiet" onClick={async () => { await fetch('/api/auth/logout', { method: 'POST' }); location.reload(); }}>登出 {state.me.name}</button>

      <Modal open={Boolean(invite)} title="連接這台電腦" onClose={() => setInvite(null)}>
        <p>需要先裝好 Node.js 和 Git。打開終端機，<strong>先 cd 到專案資料夾</strong>，再依序執行：</p>
        <Copy text={`npm install -g ${invite?.server}/wall-cli.tgz`} />
        <Copy text={`wall join ${invite?.server} ${invite?.code}`} />
        <p className="meta">連線碼 10 分鐘內有效，只能用一次，代表你的身分，不要傳給別人。朋友要自己登入後按這個按鈕。</p>
      </Modal>
      <Modal open={Boolean(removing)} title={`移除 ${removing?.name ?? ''}？`} onClose={() => setRemoving(null)}>
        <p>{removing?.route.startsWith('members') ? '這位成員會馬上不能登入，登記的檔案也會全部釋出。' : '這台電腦會停止同步。之後可以用新的連線碼重新連接。'}</p>
        <div className="actions">
          <button onClick={() => setRemoving(null)}>取消</button>
          <button className="danger" onClick={() => { void act('DELETE', removing!.route); setRemoving(null); }}>移除</button>
        </div>
      </Modal>
    </section>
  );
}

function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="copy">
      <code>{text}</code>
      <button onClick={async () => {
        await navigator.clipboard.writeText(text).then(() => setDone(true), () => {});
        setTimeout(() => setDone(false), 1500);
      }}>{done ? '已複製' : '複製'}</button>
    </div>
  );
}

function NotifyButton() {
  const [ask, setAsk] = useState(false);
  useEffect(() => setAsk(typeof Notification !== 'undefined' && Notification.permission === 'default'), []);
  return ask ? <button onClick={async () => { await Notification.requestPermission(); setAsk(false); }}>可以繼續時通知我</button> : null;
}

function Modal({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open && !ref.current?.open) ref.current?.showModal();
    if (!open && ref.current?.open) ref.current.close();
  }, [open]);
  return (
    <dialog ref={ref} onClose={onClose} onClick={(e) => e.target === e.currentTarget && onClose()} aria-label={title}>
      <div className="modal">
        <div className="line"><h2>{title}</h2><button className="quiet" onClick={onClose}>關閉</button></div>
        {children}
      </div>
    </dialog>
  );
}
