# 架一面自己的牆

一群朋友只要一個人做一次。需要三個帳號，免費方案就可以：[GitHub](https://github.com)、[Supabase](https://supabase.com)（資料庫）、[Vercel](https://vercel.com)（網站）。架網站不用在電腦上安裝東西。

如果你在公司使用，請先看 Vercel 免費方案的條款能不能用在工作上。

## 1. 複製一份到你的 GitHub

在[這個專案的 GitHub 頁面](https://github.com/wei0731-95/friend-wall)按右上角的 **Fork**，再按 **Create fork**。

用 Fork 的好處是，之後有新版本時按一個按鈕就能更新。金鑰和密碼都填在 Vercel，不會出現在這份程式碼裡。

## 2. 建資料庫

1. 在 Supabase 按 **New project**。地區選 Tokyo（網站也在東京，連線比較快），資料庫密碼記下來。
2. 建好後按上方的 **Connect**，複製 **Transaction pooler** 的連線字串，連接埠是 `6543`。
3. 把字串裡的 `[YOUR-PASSWORD]` 換成剛才的密碼，先留著。

資料表會自動建立，不用自己做。

> 你們不在東京附近的話，把 Supabase 選在離你們近的地區，再把 [`web/vercel.json`](../web/vercel.json) 裡的 `hnd1` 改成附近的 [Vercel 地區代碼](https://vercel.com/docs/regions)。

## 3. 建網站

1. 在 Vercel 按 **Add New → Project**，匯入剛才 Fork 的專案。
2. **Root Directory 選 `web`**。這一步最容易漏掉。
3. 按 **Deploy**，完成後記下網址，像 `https://你的專案.vercel.app`。

現在打開網址會看到「協作牆還沒設定好」，這是正常的，下面兩步就會補上。

## 4. 設定 GitHub 登入

到 GitHub 的 [Settings → Developer settings → OAuth Apps](https://github.com/settings/developers)，按 **New OAuth App**：

| 欄位 | 填什麼 |
|---|---|
| Application name | 隨意，例如「我們的協作牆」 |
| Homepage URL | Vercel 的網址 |
| Authorization callback URL | Vercel 的網址加上 `/api/auth/callback` |

建立後會看到 **Client ID**。再按 **Generate a new client secret**，把那串字複製下來，它只會出現一次。

登入只用來確認「你是哪個 GitHub 帳號」，不會要求任何專案的權限。

## 5. 把設定填進 Vercel

在 Vercel 專案的 **Settings → Environment Variables** 加上這五個：

| 名稱 | 內容 |
|---|---|
| `DATABASE_URL` | 第 2 步的連線字串 |
| `WALL_OWNER` | 你的 GitHub 帳號名稱，第一個能登入的人 |
| `WALL_SECRET` | 一串隨機文字，產生方式在下面 |
| `GITHUB_CLIENT_ID` | 第 4 步的 Client ID |
| `GITHUB_CLIENT_SECRET` | 第 4 步的 client secret |

`WALL_SECRET` 可以在自己電腦的終端機產生。Windows（PowerShell）：

```powershell
[guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
```

Mac 或 Linux：

```sh
openssl rand -hex 32
```

這些是密碼，不要貼到聊天室、issue，也不要貼給 AI。

填好後到 **Deployments**，在最新的一筆按 **⋯ → Redeploy**。要重新部署，設定才會生效。

## 6. 接上第一個專案

1. 打開網站，用 GitHub 登入。
2. 專案要先放在 GitHub 上。用 Claude Code 或 Codex 打開專案資料夾，把畫面上那句話貼給它。
3. 瀏覽器會打開，確認代碼一樣，按「連接」。
4. 讓 AI 工具信任這個專案：Codex 輸入 `/hooks` 按信任；Claude Code 第一次打開資料夾時按信任。
5. 在專案裡執行 `git wall status`，沒有出現 ✗ 就完成了。

設定檔會自動放進專案並推上 GitHub。

## 7. 邀請朋友

在網頁按「邀請朋友」，把連結傳給對方。一個連結只能給一個人用，三天內有效。也要到 GitHub 把他加進專案，不然他拿不到程式碼。

一面牆可以放很多專案，在另一個專案做一次第 6 步就會加進來。牆上的人看得到所有專案的任務和檔名；不想讓某些朋友看到的專案，請另外架一面牆。

## 更新到新版

打開你 Fork 的那份專案，按 **Sync fork → Update branch**。Vercel 會自動重新部署，每個人電腦上的小程式也會在 AI 沒在工作時自己換成新版。

## 卡住的時候

| 看到什麼 | 怎麼處理 |
|---|---|
| 「協作牆還沒設定好」 | 畫面上會列出還缺哪幾個設定。補上後要重新部署 |
| 「GitHub 不接受這個網站的登入設定」 | `GITHUB_CLIENT_SECRET` 貼錯，或 callback URL 和網址不一樣。重新產生一組貼上，再重新部署 |
| 「這個 GitHub 帳號不在名單上」 | 第一個人要和 `WALL_OWNER` 一樣；其他人要用邀請連結進來 |
| Vercel 找不到 Next.js 或建置失敗 | 檢查 Root Directory 是不是 `web` |
| Vercel 顯示 Deployment Blocked | 把專案改成私人時，免費方案會檢查 commit 的作者是不是你。用 `git config user.email` 改成 GitHub → Settings → Emails 裡的 noreply 信箱，再推一次 |
| 一陣子沒用，網站突然打不開 | Supabase 的免費專案一週沒什麼活動就會暫停，到 Supabase 按恢復 |

有自己的網域時，多加一個 `WALL_URL`，例如 `https://wall.example.com`，並把 OAuth App 的兩個網址一起改掉。
