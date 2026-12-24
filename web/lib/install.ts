import { baseUrl } from './auth.ts';

// 一行指令就能裝好：下載一個執行檔到家目錄，再由它帶使用者連接。
const sh = (server: string, repo: string) => `#!/bin/sh
# 協作牆：下載一個小程式到 ~/.wall/bin，然後把這台電腦接上協作牆。不需要系統管理員權限。
set -eu
exe=''
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) target=mac-arm64 ;;
  Darwin-x86_64) target=mac-x64 ;;
  Linux-x86_64) target=linux-x64 ;;
  Linux-aarch64 | Linux-arm64) target=linux-arm64 ;;
  MINGW* | MSYS* | CYGWIN*) target=windows-x64 exe=.exe ;;
  *) echo "協作牆還不支援這種電腦：$(uname -s) $(uname -m)" >&2; exit 1 ;;
esac
bin="\${WALL_HOME:-$HOME/.wall}/bin"
mkdir -p "$bin"
echo '… 下載協作牆小程式'
curl -fsSL "${server}/bin/wall-$target.gz" | gunzip > "$bin/new-install$exe" || { echo '沒有下載成功，請確認網路後再執行一次。' >&2; exit 1; }
chmod +x "$bin/new-install$exe"
exec "$bin/new-install$exe" connect ${server}${repo && ` --repo ${repo}`} < /dev/null
`;

const ps1 = (server: string, repo: string) => `# 協作牆：下載一個小程式到家目錄的 .wall\\bin，然後把這台電腦接上協作牆。不需要系統管理員權限。
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$base = if ($env:WALL_HOME) { $env:WALL_HOME } else { Join-Path $env:USERPROFILE '.wall' }
$bin = Join-Path $base 'bin'
$new = Join-Path $bin 'new-install.exe'
[void](New-Item -ItemType Directory -Force $bin)
Write-Host '… 下載協作牆小程式'
$data = (New-Object Net.WebClient).DownloadData('${server}/bin/wall-windows-x64.gz')
$zip = [IO.Compression.GZipStream]::new([IO.MemoryStream]::new($data), [IO.Compression.CompressionMode]::Decompress)
$file = [IO.File]::Create($new)
$zip.CopyTo($file)
$file.Close()
& $new connect ${server}${repo && ` --repo ${repo}`}
`;

export function installScript(req: Request, kind: 'sh' | 'ps1'): Response {
  const server = baseUrl(req);
  const repo = new URL(req.url).searchParams.get('repo') ?? '';
  // 這些字會直接放進腳本，所以只收單純的網址和專案名稱。
  if (!/^https?:\/\/[\w.:[\]-]+$/.test(server) || !/^([\w.-]+\/[\w.-]+)?$/.test(repo) || repo.startsWith('-')) return new Response('網址不對\n', { status: 400 });
  return new Response((kind === 'sh' ? sh : ps1)(server, repo), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}
