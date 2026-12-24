import { cookies } from 'next/headers';
import { currentMember, getDb } from './api.ts';

/** 正在看網頁的人；還沒登入就是 null。 */
export async function visitor() {
  const db = await getDb();
  return { db, me: await currentMember(new Request('http://local', { headers: { cookie: (await cookies()).toString() } }), db) };
}
