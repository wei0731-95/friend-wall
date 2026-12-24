import { parseArgs } from 'node:util';
import { hook } from './hook.ts';
import { prePush } from './pre-push.ts';
import { allowStale, init, join, leave, needRepo, rememberSelf, status, Stop } from './setup.ts';
import { readConfig } from './state.ts';
import { ApiError } from './sync.ts';
import { mergeAndReport, watch } from './watch.ts';

const HELP = `協作牆小程式

  wall join <網址> <連線碼>   把這台電腦連到協作牆（在專案資料夾裡執行）
  wall merge                 把這個資料夾的修改併回主線（自動存檔、檢查、合併、推上 GitHub）
  wall status                檢查設定，並馬上同步一次
  wall init                  重新產生專案裡的設定檔
  wall allow-stale           先不合併主線，直接在舊版本上改（可能會衝突）
  wall leave                 這台電腦停止使用協作牆`;

export async function main(argv: string[]) {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'hook':
        return await hook(rest[0]);
      case 'watch':
        return await watch(rest[0]);
      case 'join': {
        const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { name: { type: 'string' } } });
        if (positionals.length !== 2) throw new Stop('用法：wall join <網址> <連線碼>');
        return await join(positionals[0], positionals[1], values.name);
      }
      case 'init': {
        const repo = needRepo();
        const config = readConfig(repo.root);
        if (!config) throw new Stop('請先執行 wall join。');
        init(repo, config.server);
        rememberSelf();
        return console.log('設定檔已更新，請 commit 並推上 GitHub。');
      }
      case 'merge': {
        const repo = needRepo();
        if (!readConfig(repo.root)) throw new Stop('請先執行 wall join。');
        const result = await mergeAndReport(repo.root, (note) => console.log(`… ${note}`));
        if (result.state === 'merged') return console.log(result.nothing ? '沒有要併的修改。' : `✓ 已併回主線。${result.note}`);
        throw new Stop(`✗ 沒有併回主線：${[result.help, result.note].filter(Boolean).join('。')}`);
      }
      case 'pre-push':
        return await prePush();
      case 'status':
        if (!(await status())) process.exitCode = 1;
        return;
      case 'allow-stale':
        return allowStale();
      case 'leave':
        return leave();
      default:
        console.log(HELP);
        if (command && command !== 'help' && command !== '--help') process.exitCode = 1;
    }
  } catch (err) {
    if (!(err instanceof Stop || err instanceof ApiError || err instanceof TypeError)) throw err;
    console.error(err instanceof TypeError ? `沒有成功：${(err.cause as Error)?.message || err.message}` : err.message);
    process.exitCode = 1;
  }
}
