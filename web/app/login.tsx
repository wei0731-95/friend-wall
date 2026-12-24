'use client';
import { useState, type FormEvent } from 'react';

export default function Login({ local, error: initial }: { local: boolean; error?: string }) {
  const [error, setError] = useState(initial);
  async function enter(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = new FormData(e.currentTarget).get('name');
    const res = await fetch('/api/auth/local', { method: 'POST', body: JSON.stringify({ name }) });
    if (res.ok) location.reload();
    else setError((await res.json()).error);
  }
  return (
    <main className="gate">
      <h1>協作牆</h1>
      <p>看到誰在做什麼，AI 動手前先避開衝突。</p>
      {error && <p className="alert" role="alert">{error}</p>}
      {local ? (
        <form onSubmit={enter} className="inline">
          <label htmlFor="name">本機試用：輸入 GitHub 帳號或任何英文名字</label>
          <input id="name" name="name" required autoFocus autoComplete="username" placeholder="例如 wei" />
          <button className="primary">進入</button>
        </form>
      ) : (
        <a className="button primary" href="/api/auth/login">用 GitHub 登入</a>
      )}
    </main>
  );
}
