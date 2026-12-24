# 開發

網站是 TypeScript（Next.js），電腦上的小程式是 Rust。需要 Git、[Node.js](https://nodejs.org) 22.18 以上和 [Rust](https://rustup.rs)。只改網站的話不用裝 Rust。

```
npm install
npm run dev          # http://localhost:4310 ，資料放在 web/.data
npm test             # 模擬兩台電腦、走真正的 hooks
npm run typecheck
npm run build
```

Windows 上如果建置說路徑太長，先設定 `CARGO_TARGET_DIR` 到短一點的資料夾。

## 發佈小程式

推一個 `cli-` 開頭的標籤，GitHub 會在 Windows、Mac、Linux 上建置並跑全部測試。都通過後：

```
gh run download --dir <暫存資料夾>
node scripts/pack.mjs <暫存資料夾>
```

再 commit `web/public/bin` 並推上主線。大家的電腦會在 AI 沒在工作時自動換成新版，下載後會先核對檔案指紋。

## 程式碼在哪裡

- `web/lib/service.ts`：登記、比對、釋出的所有規則
- `web/lib/cards.ts`：卡片、投票、換順序
- `cli/src/diff.rs`、`parse.rs`：找出改到哪些函式
- `cli/src/hook.rs`：AI 工具的 hooks 進入點
- `cli/src/connect.rs`、`setup.rs`：連接電腦、專案設定檔、小程式自動更新
- `cli/src/merge.rs`、`undo.rs`、`update.rs`：併回主線、還原、拿到最新主線
- `web/lib/undo.ts`、`away.ts`：還原的規則、你不在時發生的事
- [`docs/decisions.md`](decisions.md)：設計決定和原因
