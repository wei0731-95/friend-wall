import { isLocal, missingConfig } from '../lib/auth.ts';
import { readState } from '../lib/service.ts';
import { visitor } from '../lib/visitor.ts';
import Dashboard from './dashboard.tsx';
import Login from './login.tsx';

export const dynamic = 'force-dynamic';

const ERRORS: Record<string, string> = {
  not_member: '這個 GitHub 帳號不在名單上。請已經加入的朋友傳邀請連結給你。',
  invite: '這個邀請連結用過了，或已經過期。請朋友再傳一個新的給你。',
  github: 'GitHub 登入沒有成功，請再試一次。',
  config: 'GitHub 不接受這個網站的登入設定。請管理員檢查 Vercel 的 GITHUB_CLIENT_ID、GITHUB_CLIENT_SECRET，以及 OAuth App 的網址。',
  expired: '登入逾時，請再試一次。',
};

export default async function Page({ searchParams }: { searchParams: Promise<{ error?: string; project?: string }> }) {
  const missing = missingConfig();
  if (missing.length) {
    return (
      <main className="gate">
        <h1>協作牆還沒設定好</h1>
        <p>到 Vercel 專案的 Settings → Environment Variables 補上這些，再重新部署：</p>
        <ul>{missing.map((name) => <li key={name}><code>{name}</code></li>)}</ul>
        <p>每一項怎麼取得，寫在專案的 README。</p>
      </main>
    );
  }
  const { db, me } = await visitor();
  const { error, project } = await searchParams;
  if (me) return <Dashboard initial={await readState(db, me, Number(project) || null, true)} />;
  return <Login local={isLocal()} error={error ? ERRORS[error] : undefined} />;
}
