import { installScript } from '../../lib/install.ts';

export const dynamic = 'force-dynamic';
export const GET = (req: Request) => installScript(req, 'ps1');
