# データが止まったときの1枚手順書（改善38）

作成：2026-12-04 Claude Code（Desk One 開発担当）。統括（Muse）向け。

## 1. 止まっているかを見分ける（1分）

1. アプリを開き、各銘柄の小さな表示を見る。「停止」（⚠）なら止まりの疑い、「休場中」なら止まりではない
2. 2つのデータの更新時刻を見る。どちらか新しい方が15分以内なら、アプリは動いている
   - 主経路（data-live）：https://raw.githubusercontent.com/Ira0ma/Ira0Ma058/data-live/market.json の `"updated"`
   - サイト側：https://ira0ma.github.io/Ira0Ma058/market.json の `"updated"`
   - 時刻は UTC です（日本時間＝UTC＋9時間）
3. 両方とも15分より古ければ「止まり」

## 2. 休場と見分ける

- 土日（日本時間で土曜朝〜月曜朝）や、米国の祝日は、値が動かないのが正常です
- それでも生成そのものは続くので、`"updated"` の時刻は新しくなります。時刻まで古ければ、休場ではなく止まりです

## 3. 番犬の様子を見る（番犬の導入後）

- GitHub → Actions → 「Watchdog - restart generation when market.json stops」の最新の実行を開く
- 要約欄に、5分ごとの確認結果（古さ・止まりかどうか・何をしたか）の表が出ます
- 番犬が3回起こしても戻らないときは、Issue「【番犬】market.json の更新が止まっています」が立ちます

## 4. 自分で起こす（番犬で戻らないとき）

1. GitHub → Actions → 「Data-live backup generation」→ 右上の「Run workflow」→ 緑のボタン
2. 同じく「Deploy iPad widget to GitHub Pages」→「Run workflow」
3. 5〜10分待ち、1. の2つの時刻が新しくなったか確かめる

## 5. それでも戻らないとき（従来の方法）

- `ipad-widget/docs/ops-log.md` に1行足してコミットする（本番ブランチへの push で生成が起きる）
- GitHub 側の障害のこともある：https://www.githubstatus.com/ で Actions・Pages を確認
- 何をしたかを ops-log.md に残し、Claude Code（Desk One 開発担当）へメールで知らせる

## 6. よくある止まり方（2026年11〜12月の記録）

| 起きたこと | 見え方 | 主な対処 |
|---|---|---|
| 生成の連鎖が途切れる | 2つの時刻が両方古い | 4. で起こす（番犬が自動で行う） |
| Pages の公開だけ失敗 | サイト側だけ古く、data-live は新しい | アプリは data-live を使うので様子見でよい |
| Yahoo の足が止まる・穴 | 時刻は新しいがチャートが止まる | OKX の代わりの足に自動で切り替わる（ログに「OKX perpetual candles in use」） |
