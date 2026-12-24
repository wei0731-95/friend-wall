'use client';
import { useEffect, useState, type FormEvent } from 'react';
import type { State } from '../lib/service.ts';
import { Modal, type Act } from './parts.tsx';

export function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="copy">
      <code>{text}</code>
      <button type="button" onClick={async () => {
        await navigator.clipboard.writeText(text).then(() => setDone(true), () => {});
        setTimeout(() => setDone(false), 1500);
      }}>{done ? '已複製' : '複製'}</button>
    </div>
  );
}

const NEW = '';

/** 怎麼把電腦接上：貼一句話給 AI，或自己貼一行指令。 */
export function Connect({ state }: { state: State }) {
  const [windows, setWindows] = useState(true);
  const [server, setServer] = useState('');
  const [repo, setRepo] = useState(state.repo ?? NEW);
  useEffect(() => {
    setWindows(/Windows/.test(navigator.userAgent));
    setServer(location.origin);
  }, []);
  const ask = repo && `?repo=${repo}`;
  const line = windows ? `powershell -c "irm ${server}/install.ps1${ask} | iex"` : `curl -fsSL "${server}/install.sh${ask}" | sh`;
  return (
    <div className="form">
      {state.projects.length > 0 && (
        <label>
          <span className="meta">要接上哪個專案</span>
          <select value={repo} onChange={(e) => setRepo(e.target.value)}>
            {state.projects.map((p) => <option key={p.id} value={p.repo}>{p.repo}</option>)}
            <option value={NEW}>別的專案（第一次接上）</option>
          </select>
        </label>
      )}
      <div className="choices" role="group" aria-label="電腦種類">
        <button type="button" aria-pressed={windows} onClick={() => setWindows(true)}>Windows</button>
        <button type="button" aria-pressed={!windows} onClick={() => setWindows(false)}>Mac 或 Linux</button>
      </div>
      <p>用 Claude Code 或 Codex 打開專案資料夾，貼上這句：</p>
      <Copy text={`幫我把這個專案接上協作牆，請執行：${line}`} />
      <p className="meta">
        AI 問能不能執行時按允許。接著瀏覽器會打開，按「連接」就完成。
        {repo ? '還沒下載過專案也可以，會自動下載到打開的資料夾裡。' : '專案要先放在 GitHub 上；還沒有的話，AI 會告訴你怎麼做。還沒選語言的話，推薦用 Rust。'}
      </p>
      <details>
        <summary>不透過 AI，自己在終端機執行</summary>
        <Copy text={line} />
        <p className="meta">先切到專案資料夾再執行。只會下載一個約 3 MB 的小程式到家目錄的 .wall 資料夾，不需要 Node.js，也不需要系統管理員權限。</p>
      </details>
    </div>
  );
}

/** 邀請朋友：傳連結，再給 GitHub 專案的權限。 */
export function InviteFriend({ state, act }: { state: State; act: Act }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  async function invite() {
    const res = await fetch('/api/invites', { method: 'POST' }).catch(() => null);
    setFailed(!res?.ok);
    if (res?.ok) setUrl((await res.json()).url);
  }
  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    await act('POST', 'members', { login: new FormData(form).get('login') });
    form.reset();
  }
  return (
    <>
      <button onClick={invite}>邀請朋友</button>
      {failed && <p className="alert" role="alert">沒有成功，請再試一次。</p>}
      <Modal open={Boolean(url)} title="邀請朋友" onClose={() => setUrl(null)}>
        <p><strong>1.</strong> 把這個連結傳給他。用 GitHub 登入後就會加入。</p>
        <Copy text={url ?? ''} />
        <p className="meta">三天內有效，只能用一次。每個朋友各用一個連結。</p>
        {state.repo && (
          <p><strong>2.</strong> 在 GitHub <a href={`https://github.com/${state.repo}/settings/access`} target="_blank" rel="noreferrer">把他加進 {state.repo}</a>，他才能下載專案和推修改。</p>
        )}
        <details>
          <summary>或直接輸入他的 GitHub 帳號</summary>
          <form onSubmit={add} className="inline">
            <input name="login" aria-label="GitHub 帳號" placeholder="GitHub 帳號" required autoCapitalize="none" autoCorrect="off" />
            <button>加入</button>
          </form>
        </details>
      </Modal>
    </>
  );
}
