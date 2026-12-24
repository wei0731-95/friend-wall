'use client';
import { useState } from 'react';
import type { ConnectRequest } from '../../lib/service.ts';

export default function Approve({ request, me }: { request: ConnectRequest | null; me: string }) {
  const [done, setDone] = useState<'yes' | 'no' | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function answer(allow: boolean) {
    const res = await fetch('/api/connect', { method: 'POST', body: JSON.stringify({ code: request!.code, allow }) }).catch(() => null);
    if (res?.ok) setDone(allow ? 'yes' : 'no');
    else setError((await res?.json().catch(() => null))?.error ?? '沒有成功，請再試一次。');
  }
  if (done) {
    return (
      <main className="gate" role="status">
        <h1>{done === 'yes' ? '好了，可以回到電腦' : '沒有連接'}</h1>
        <p>{done === 'yes' ? 'AI 或終端機會自動接著完成，這個分頁可以關掉。' : '那台電腦不會連上協作牆。'}</p>
        <a className="button" href="/">打開協作牆</a>
      </main>
    );
  }
  if (!request) {
    return (
      <main className="gate">
        <h1>這個代碼不能用了</h1>
        <p>代碼 10 分鐘內有效，只能用一次。回到電腦再執行一次同樣的指令，就會有新的。</p>
        <a className="button" href="/">打開協作牆</a>
      </main>
    );
  }
  return (
    <main className="gate">
      <h1>要連接這台電腦嗎？</h1>
      <dl className="facts">
        <dt>電腦</dt><dd>{request.device}</dd>
        <dt>專案</dt><dd>{request.repo}{!request.known && <span className="meta"> · 第一次接上</span>}</dd>
        <dt>代碼</dt><dd><code>{request.code}</code></dd>
      </dl>
      <p>請確認代碼和電腦上顯示的一樣。連接後，這台電腦會用 <strong>{me}</strong> 的身分同步。</p>
      {!request.known && <p className="meta">專案會多幾個協作牆的設定檔，並推上 GitHub，朋友的電腦才會一起生效。</p>}
      {error && <p className="alert" role="alert">{error}</p>}
      <div className="choices">
        <button className="primary" onClick={() => answer(true)}>連接</button>
        <button onClick={() => answer(false)}>不是我</button>
      </div>
      <p className="meta">如果你沒有正在連接電腦，或這個連結是別人傳給你的，請按「不是我」。</p>
    </main>
  );
}
