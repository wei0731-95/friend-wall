# 協作牆

**給 2–5 個一起用 AI 寫程式的朋友。** 打開一個網頁就看到誰的 AI 在做什麼；兩個人的 AI 要改同一個地方時，後來的那個會先被擋下。

支援 **Claude Code** 和 **Codex**，可以在 Windows、Mac、Linux 上用。

> A shared wall that keeps a small group's AI coding agents (Claude Code, Codex) from editing the same code at the same time. The interface and docs are in Traditional Chinese.

![協作牆的網頁：上面是輪到你的事，下面是每個人正在做的任務，右邊是待辦和避開的衝突](docs/images/desktop.png)

（圖裡是範例資料）

## 它解決什麼

幾個人各自叫 AI 改同一個專案，常常會這樣：兩個 AI 同時改同一個函式，合併時才發現撞在一起；不知道朋友做到哪；有人把改壞的東西推上去，大家一起卡住。

接上協作牆之後，照平常那樣跟 AI 說話就好，它會自動做這些事：

- **看到誰在做什麼**：AI 一開始工作就出現在網頁上，手機也能看。
- **動手前先避開衝突**：比對到函式。兩個人改同一個檔案的不同函式，通常不會互相擋。
- **幫你併回主線**：按一下按鈕，或跟 AI 說「可以併了」。會先合併最新版本、跑測試，沒過就不併。
- **改壞了可以還原**：主線退回那個任務之前的樣子，後來其他人的修改會留著。
- **大事一起決定**：改計劃要投票；加套件、改資料庫這類修改，要隊友同意才能併。
- **離開再回來也跟得上**：先列出你不在時完成了什麼，附上 AI 寫的白話說明。

<img src="docs/images/mainline.png" width="700" alt="主線：每個完成的任務是一站，附白話說明，可以看改了什麼，也可以還原">

## 開始用

| 你的情況 | 怎麼做 |
|---|---|
| 朋友給了你邀請連結 | 看下面的「[加入朋友的牆](#加入朋友的牆)」 |
| 想和朋友一起用，還沒有牆 | 先照「[架一面自己的牆](docs/setup.md)」做，用免費方案就可以 |
| 只想先看看長什麼樣子 | 看下面的「[在自己電腦試看](#在自己電腦試看)」 |

每群朋友用自己架的牆，資料放在自己的帳號裡，沒有共用的網站。

### 加入朋友的牆

電腦上要有 Git，還有 Claude Code 或 Codex。不用裝 Node.js，也不需要系統管理員權限。

1. 打開邀請連結，用 GitHub 登入。也請朋友在 GitHub 上把你加進專案。
2. 複製畫面上那句話，貼給你的 AI（沒看到的話，按「連接電腦或別的專案」）。它長得像這樣：

   > 幫我把這個專案接上協作牆，請執行：`powershell -c "irm https://你們的網址/install.ps1 | iex"`

3. 瀏覽器會打開，確認代碼和電腦上的一樣，按「連接」。專案還沒下載過，會自動下載。
4. 讓 AI 工具信任這個專案，只要做一次：
   - **Codex**：在專案裡輸入 `/hooks`，把協作牆的項目按信任。沒按就不會生效。
   - **Claude Code**：第一次打開資料夾時按信任。

想確認有沒有接好，在專案資料夾執行 `git wall status`。

### 在自己電腦試看

需要 [Node.js](https://nodejs.org) 22.18 以上和 Git。

```
git clone https://github.com/wei0731-95/friend-wall.git
cd friend-wall
npm install
npm run dev
```

打開 http://localhost:4310 ，輸入任何英文名字就能進去。這個模式只有你自己的電腦連得到，資料放在 `web/.data`，刪掉就重來。

## 平常怎麼用

不用學新指令，用說的就好：

| 跟 AI 說 | 會發生什麼 |
|---|---|
| （照平常說要做什麼） | 自動登記任務，出現在網頁上 |
| 「可以併了」 | 合併最新主線、跑檢查，通過就推上 GitHub，隊友的電腦會自動更新 |
| 「做任務 12」 | 從待辦挑一個開始 |
| 「還原剛剛併回的」 | 主線退回之前的樣子 |
| 「我卡住了，請隊友幫忙」 | 貼一張求助卡 |
| 「我想改計劃：先不做登入」 | 請大家投票 |

<img src="docs/images/phone.png" width="280" alt="手機上的協作牆，深色模式">

每個功能的細節寫在「[使用說明](docs/guide.md)」。

## 原理

Claude Code 和 Codex 都可以設定「做某件事之前，先執行一個小程式」（這叫 hooks）。協作牆就是掛在這裡：AI 每次要寫檔案前，你電腦上的小程式會先去網站查那個地方有沒有人在改。

```mermaid
sequenceDiagram
    participant A as amy 的 AI
    participant W as 協作牆
    participant B as 你的 AI
    A->>W: 我要改 cart.ts 的 total()
    W-->>A: 可以，已登記
    B->>W: 我也要改 total()
    W-->>B: amy 正在改，先不要寫入
    Note over B: 檔案沒有被改，先做別的部分
    A->>W: 改好了，併回主線
    W-->>B: 可以繼續了
```

擋下來的是電腦上的小程式，不是拜託 AI 自己小心。改過但還沒併回主線的地方會一直保留給那個人，急的話可以在網頁上按「釋出」。

**網站會存**：GitHub 帳號和電腦名稱、專案和分支名稱、任務名稱、AI 寫的說明、留話和投票、檔名、函式名、行號、版本編號和內容雜湊、檢查結果、連續失敗的指令名稱、增刪的套件名稱，還有計劃檔 `PLAN.md` 改到的那幾行（投票時給大家看）。

**網站不會存**：程式碼（只走 GitHub），還有你跟 AI 的對話。

## 常見問題

**要錢嗎？** 協作牆免費。網站和資料庫用 Vercel、Supabase 的免費方案就能跑。Claude Code 和 Codex 用你自己的帳號。

**會多用很多 token 嗎？** 不會。協作牆自己不呼叫 AI，只在對話裡加幾句提示：一個對話大約 600 token（估計值），加上 AI 執行兩三個短指令。

**支援哪些程式語言？** Rust、JavaScript、TypeScript、Python 會比對到函式，其他語言比行號。

**新專案推薦用什麼？** 推薦 [Rust](https://rustup.rs)。很多錯誤在編譯時就會被抓到，AI 寫錯時比較早發現；`cargo test` 是內建的，併回主線前會自動跑，不用另外設定。

**會在我的專案裡放什麼？** 一個 `.wall` 資料夾，`.claude/settings.json` 和 `.codex/hooks.json` 裡的 hooks 設定，還有 `AGENTS.md` 裡的一小段說明。原本的內容會留著。

**不想用了怎麼移除？** 在專案裡執行 `git wall leave`，再刪掉家目錄的 `.wall` 資料夾。整個專案都不用的話，把上面那些檔案和設定一起刪掉。

**網站掛了會不會不能工作？** 不會。連不上時不擋修改，恢復後自動補登記。

## 用之前要知道

- **只跟信得過的人用同一面牆。** 併回前的檢查會在你的電腦上執行專案裡的測試，包含朋友寫的程式碼；牆上的成員也看得到所有專案的任務和檔名。
- **不是百分之百擋得住。** AI 用終端機指令改檔時，事前擋不到，改完才會警告兩邊。沒接上的人和自己手動改的檔案也擋不到，靠併回前的合併和檢查把關。
- **這是新專案。** 自動測試在 Windows、Mac、Linux 上跑過，也用真的 Codex 走過整個流程；Claude Code 目前只用模擬的對話測過。遇到問題請開 [issue](https://github.com/wei0731-95/friend-wall/issues)。

完整清單在「[已知限制](docs/guide.md#已知限制)」。

## 其他文件

- [架一面自己的牆](docs/setup.md)：從 GitHub、Supabase、Vercel 開始，一步一步做，還有怎麼更新
- [使用說明](docs/guide.md)：卡片和投票、併回、還原、指令、限制
- [開發](docs/development.md)：怎麼跑測試、程式碼在哪裡、怎麼發佈
- [設計決定](docs/decisions.md)：為什麼這樣做

## 類似的工具

做這個工具時參考過這些專案，它們的做法各有不同，也值得看看：[wit](https://github.com/amaar-mc/wit)、[grove](https://github.com/NathanDrake2406/grove)、[dibs](https://github.com/polymatx/dibs)、[coord](https://github.com/amittell/coord)、[mcp_agent_mail](https://github.com/Dicklesworthstone/mcp_agent_mail)、[clash](https://github.com/clash-sh/clash)、[gitguardex](https://github.com/opencue/gitguardex)。

## 授權

[MIT](LICENSE)。可以自由使用、修改和散布，保留授權說明就好。
