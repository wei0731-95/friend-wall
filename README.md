# 協作牆

給 2–5 個一起用 AI 寫程式的朋友：同一個網頁看到誰在做什麼，AI 動手前先避開衝突，大事一起決定，做好自動檢查再併回主線。

支援 Claude Code 和 Codex。可以比對 **Rust**、JavaScript、TypeScript、Python 的函式，其他語言比行號。程式碼只走 GitHub，協作牆只存任務名稱、檔名、函式名、行號和內容雜湊。

## 先在自己電腦試

需要 Node.js 22.18 以上和 Git。（這只有架網站和開發的人需要，使用的人不用裝。）

```
npm install
npm run dev
```

打開 http://localhost:4310 ，輸入任何英文名字就能進去。資料存在 `web/.data`，刪掉就重來。這個模式只有自己的電腦連得到。

## 上線給朋友用

大約要準備三個免費帳號：GitHub、Supabase、Vercel。先把這個資料夾推到你的 GitHub（私人 repo 就好）。

**1. Supabase（資料庫）**
建立專案，地區選離你們近的（例如 Tokyo）。按 Connect，複製 **Transaction pooler** 的連線字串（連接埠 6543），把 `[YOUR-DATABASE-PASSWORD]` 換成資料庫密碼。連線一律加密。資料表會自動建立。

**2. Vercel（網頁）**
匯入 repo，**Root Directory 選 `web`**。先部署一次，記下網址。

**3. GitHub 登入**
到 GitHub → Settings → Developer settings → OAuth Apps → New OAuth App：
- Homepage URL：Vercel 的網址
- Authorization callback URL：`<Vercel 的網址>/api/auth/callback`

建立後按 Generate a new client secret。

**4. 回 Vercel 填環境變數，再重新部署**

| 名稱 | 內容 |
|---|---|
| `DATABASE_URL` | Supabase 的連線字串 |
| `WALL_OWNER` | 你的 GitHub 帳號，第一個能登入的人 |
| `WALL_SECRET` | 一串隨機文字，可以用 `node -p "crypto.randomBytes(32).toString('hex')"` 產生 |
| `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET` | 上一步拿到的 |
| `WALL_URL` | 選填。有自己的網域才需要，例如 `https://wall.example.com` |

登入只確認「你是哪個 GitHub 帳號」，不要求任何 repo 權限。

**卡住時**
- 登入後說「GitHub 不接受這個網站的登入設定」：`GITHUB_CLIENT_SECRET` 貼錯了，重新產生一組貼上，再重新部署。
- Vercel 顯示 Deployment Blocked：commit 的 email 沒有登記在你的 GitHub 帳號，免費方案會擋。用 `git config user.email` 改成 GitHub → Settings → Emails 裡的 noreply 信箱，再推一次。

## 開始用

只需要 Git 和 Claude Code 或 Codex。不用裝 Node.js，也不需要系統管理員權限。

**第一個人**
1. 打開網站，用 GitHub 登入，按「連接電腦」。
2. 用 AI 打開專案資料夾，把畫面上那句話貼給它，像這樣：
   > 幫我把這個專案接上協作牆，請執行：`powershell -c "irm https://你的網址/install.ps1 | iex"`

   Mac 和 Linux 是 `curl -fsSL "https://你的網址/install.sh" | sh`。也可以自己貼到終端機。
3. 瀏覽器會打開，確認代碼一樣，按「連接」。

小程式（約 3 MB）會放在家目錄的 `.wall`，設定檔會自動放進專案並推上 GitHub。之後小程式會自己更新。

**朋友**
1. 你在網頁按「邀請朋友」，把連結傳給他，再到 GitHub 把他加進專案。
2. 他用 GitHub 登入後，一樣貼那句話、按「連接」。專案還沒下載過會自動下載。

**每個人只要做一次**
- **Codex**：在專案裡輸入 `/hooks`，把協作牆的項目按信任。沒按就不會生效，這是 Codex 的安全規定，不能替你按。
- **Claude Code**：第一次打開會問要不要信任資料夾，按信任。

一面牆可以放很多專案。在另一個專案做同樣的事就會加進來，網頁右上角可以切換。已經連過的電腦不用再按一次「連接」。

在專案裡執行 `git wall status` 可以檢查有沒有接好。

## 新專案推薦用 Rust

安裝好 [Rust](https://rustup.rs) 後，在空資料夾執行，再推上 GitHub、連接協作牆：

```
cargo init
```

很多錯誤在編譯時就會被抓到，AI 寫錯時比較早發現；`cargo test` 是內建的，併回主線前會自動跑，不用另外設定。協作牆認得 Rust 的函式、`impl`、trait、struct、enum 和巨集，兩個人改同一個檔案的不同方法不會互相擋。

專案裡還沒有程式碼、也沒指定語言時，AI 會先建議用 Rust 並說明適不適合，由你決定。

## 平常怎麼運作

不用學新指令，照常跟 AI 說話就好。

- AI 開始工作後會自動出現在儀表上。關掉對話再開，接著做的還是同一個任務。
- 兩個人改同一個函式，後來的 AI 在寫入前就被擋下，先做別的；沒得做就停下來告訴你在等誰。
- 對方併回主線後，儀表顯示「可以繼續了」。跟 AI 說一聲就會接著做。
- 主線有新版、你的分支還是舊的，AI 會被要求先合併。Codex 的沙盒通常不能合併，這時它會請你在終端機執行 `git merge origin/main`。
- 改過但還沒併回主線的地方會一直擋著，就算對方關了電腦。急的話在儀表按「釋出」。
- 只是打算改、還沒動手的登記，30 分鐘沒動作就自動釋出。
- 在主線上開始新任務時，會自動從最新主線開一個 `wall/…` 分支。

### 要大家決定的事

會出現在網頁最上面的「待決定」：

| 卡片 | 什麼時候出現 | 怎麼決定 |
|---|---|---|
| 需要幫忙 | 同一個測試或指令連續失敗 3 次，或 AI 自己求助 | 任何人按「我來幫忙」或「解決了」 |
| 重大選擇 | 增刪套件、改資料庫結構、改環境設定、改權限檔、一次刪 6 個以上檔案 | 影響到的隊友都要同意；沒影響到誰就任何一位隊友同意。沒同意前不能併回主線 |
| 改計劃 | 按「改計劃」、跟 AI 說要改計劃，或改到 `PLAN.md` | 全員投票 24 小時，急件 2 小時；大家都投了就提早結束。看多數，平手就維持原樣 |
| 換順序 | 在等隊友時按「請對方先讓」或「請對方一起改」 | 對方同意才換 |

投票後內容又改過，舊的票作廢，要重投。結果連同原因和日期寫進 `PLAN.md` 的「決定紀錄」。計劃通過後，每個人的 AI 下一次改檔前都會先讀到，網頁會顯示誰的 AI 已經收到。

### 併回主線

AI 做完會停下來。你在網頁按「**併回主線**」，或直接跟 AI 說「可以併了」，電腦就會依序：存檔 → 跑檢查 → 合併最新主線 → 再檢查一次 → 推上 GitHub。隊友的電腦接著自動更新；手上有還沒存好的修改就先不動。

- **檢查什麼**：自動找 `cargo test`、`npm test`、Python 測試；沒有測試就跑 build。都沒有也會併，但標示「沒有檢查」。想自己指定，在 `.wall/config.json` 加 `"check": "指令"`。
- **沒過或有衝突**：不會併，貼出「需要幫忙」，兩邊的修改都留著。完整訊息在 `.wall/local/check.log`。
- **可能有密碼的檔案**（`.env`、金鑰檔）不會自動加進去，會停下來告訴你。

| 指令 | 用途 |
|---|---|
| `git wall status` | 檢查設定，馬上同步一次 |
| `git wall merge` | 把這個資料夾的修改併回主線，跟按網頁上的按鈕一樣 |
| `git wall allow-stale` | 先不合併主線，直接在舊版本上改 |
| `git wall connect` | 重新連接這台電腦 |
| `git wall leave` | 這台電腦停止使用 |
| `git wall init` | 重新產生專案裡的設定檔 |

這些平常都用不到，AI 會自己執行需要的部分。

## 已知限制

- AI 用終端機指令改檔時事前擋不到，只能事後警告兩邊。
- 斷線時不擋修改，恢復後自動補登記。
- 兩個人在檔案同一個位置各加一個新函式，協作牆不會擋，但 Git 合併時可能衝突。
- Codex 官方說明 hooks 是輔助防線，不保證攔到每一種工具。
- 「沒人同意不能併」由協作牆自己的併回流程，加上每台電腦上 push 前的檢查把關。直接在 GitHub 網頁上合併，或用 `git push --no-verify`，還是繞得過；免費的私人 repo 沒有分支保護可以擋。
- 併回和更新由各自的電腦執行，電腦關著就要等它打開。
- 併回前的檢查會在你的電腦上執行專案裡的測試，包含朋友寫的程式碼。只跟信得過的人用同一面牆。
- 通知只有網頁通知，網頁要開著。
- 登入相關的程式碼只有改到權限專用的檔案（例如 `permissions`、`roles`、`middleware`、`CODEOWNERS`）才會要求同意，不是每次改 `auth.js` 都問。
- Supabase 免費專案閒置一週會暫停，要手動恢復。
- 牆上的成員看得到所有專案的任務和檔名。不想讓某些朋友看到的專案，另外架一面牆。
- 小程式沒有買程式碼簽章。Windows 開著「智慧型應用程式控制」或公司電腦有限制時，可能會被擋下。

## 開發

網站是 TypeScript（Next.js），電腦上的小程式是 Rust。開發時需要 [Rust](https://rustup.rs)。

```
npm test             # 模擬兩台電腦、走真正的 hooks
npm run typecheck
npm run build
```

Windows 上如果建置說路徑太長，先設定 `CARGO_TARGET_DIR` 到短一點的資料夾。

**改了小程式之後要發佈**：推一個 `cli-` 開頭的標籤，GitHub 會在 Windows、Mac、Linux 上建置並跑全部測試。都通過後：

```
gh run download --dir <暫存資料夾>
node scripts/pack.mjs <暫存資料夾>
```

再 commit `web/public/bin` 並推上主線。大家的電腦會在 AI 沒在工作時自動換成新版，下載後會先核對檔案指紋。

- `web/lib/service.ts`：登記、比對、釋出的所有規則
- `web/lib/cards.ts`：卡片、投票、換順序
- `cli/src/diff.rs`、`parse.rs`：找出改到哪些函式
- `cli/src/hook.rs`：AI 工具的 hooks 進入點
- `cli/src/connect.rs`、`setup.rs`：連接電腦、專案設定檔、小程式自動更新
- `cli/src/merge.rs`、`update.rs`：併回主線、拿到最新主線
- `docs/spec-changes.md`：跟原始 spec 不同的地方和原因
