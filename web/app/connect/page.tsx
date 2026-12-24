import { isLocal, safeNext } from '../../lib/auth.ts';
import { readConnect } from '../../lib/service.ts';
import { visitor } from '../../lib/visitor.ts';
import Login from '../login.tsx';
import Approve from './approve.tsx';

export const dynamic = 'force-dynamic';

export default async function Page({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const code = String((await searchParams).code ?? '');
  const { db, me } = await visitor();
  if (!me) return <Login local={isLocal()} next={safeNext(`/connect?code=${code}`)} title="連接電腦" text="先登入，確認是你本人。" />;
  return <Approve request={await readConnect(db, code)} me={me.name} />;
}
