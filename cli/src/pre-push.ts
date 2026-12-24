import { findRepo, mainName, mainRef } from './git.ts';
import { log, readConfig, readLogin } from './state.ts';
import { sync } from './sync.ts';

/** Git 推送前執行。推的是主線、而且還有決定沒人同意，就不讓它推。 */
export async function prePush() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const repo = findRepo(process.cwd());
  const config = repo && readConfig(repo.root);
  if (process.env.WALL_PUSH || !repo || !config || !readLogin(config.server)) return;
  const main = mainRef(repo.root, config.base);
  const base = main ? mainName(main.ref) : config.base;
  if (!input.split('\n').some((line) => line.split(' ')[2] === `refs/heads/${base}`)) return;
  try {
    const result = await sync(repo, config, { event: 'watch', scan: true, force: true, timeout: 8000 });
    if (!result?.gate?.length) return;
    console.error(`協作牆：先不要推到主線。\n${result.gate.map((g) => `- ${g}`).join('\n')}\n到 ${config.server} 看卡片。`);
    process.exitCode = 1;
  } catch (err) {
    log(`pre-push: ${err instanceof Error ? err.message : err}`);
    console.error('協作牆：目前連不上，這次沒有檢查有沒有等人同意的決定。');
  }
}
