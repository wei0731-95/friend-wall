import { redirect } from 'next/navigation';
import { isLocal, safeNext } from '../../lib/auth.ts';
import { readInvite } from '../../lib/service.ts';
import { visitor } from '../../lib/visitor.ts';
import Login from '../login.tsx';

export const dynamic = 'force-dynamic';

export default async function Page({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const code = String((await searchParams).code ?? '');
  const { db, me } = await visitor();
  if (me) redirect('/');
  const from = await readInvite(db, code);
  if (!from) redirect('/?error=invite');
  return <Login local={isLocal()} next={safeNext(`/invite?code=${code}`)} title={`${from} 邀請你加入協作牆`} text="大家一起用 AI 寫同一個專案時，可以看到誰在做什麼，AI 也不會改到同一個地方。" button="用 GitHub 登入並加入" />;
}
