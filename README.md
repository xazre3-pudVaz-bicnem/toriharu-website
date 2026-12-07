# トリハル 公式サイト

和歌山市南大工町の焼き鳥・鰻の持ち帰り専門店「有限会社 トリハル」の公式サイトです。

- Next.js 16（App Router）／ TypeScript ／ Tailwind CSS v4
- ページはすべて静的生成（Server Components 中心。本文はJavaScriptなしで読めます）。
  期間限定の案内を期間どおりに出し入れするため、1時間ごとに作り直しています
- ブログは Markdown ＋ 1日1本の自動投稿（2026年12月7日から Vercel Cron。新しい記事は Vercel Blob に置く）

---

## 開発

```bash
npm install
npm run dev          # http://localhost:3000

npm run build        # 本番ビルド
npm run typecheck    # 型チェック
npm run lint         # ESLint
```

### 環境変数

`.env.example` をコピーして `.env.local` を作ってください。

| 変数 | 用途 |
| --- | --- |
| `NEXT_PUBLIC_SITE_URL` | 省略可。本番の絶対URL。**Vercel の本番デプロイでは、未設定でもプロジェクトの本番ドメイン（現在は `https://www.toriharu-wakayama.com`）が自動で使われます。**それ以外（手元・プレビュー）で未設定の場合は、canonical・OG・sitemap を出力せず、robots.txt が全面 Disallow になります。プレビューURLが誤ってインデックスされるのを防ぐための仕組みです。 |
| `ANTHROPIC_API_KEY` | ブログ自動生成用。Vercel の環境変数（Production・Sensitive）に設定済み（ソースには書かない） |
| `ANTHROPIC_MODEL` | 省略可。既定は `claude-haiku-4-5`（Vercel の環境変数に設定済み） |
| `CRON_SECRET` | 自動投稿の Cron の合言葉。Vercel の環境変数（Production・Sensitive）。Vercel Cron が自動で送る |
| `BLOB_READ_WRITE_TOKEN` | 自動投稿の記事の置き場所（Vercel Blob）。ストアをプロジェクトにつなぐと Vercel が入れる。手元に無ければ `content/blog` の記事だけを出す |

---

## 店舗情報の直し方

**住所・電話・営業時間は [`data/shop.ts`](data/shop.ts) の1か所だけ**にあります。
ヘッダー・フッター・各ページ・構造化データ（JSON-LD）はすべてここを参照しているので、
ここを直せば全ページの表記が同時に変わります。個別のページに直接書かないでください。

```text
data/
  shop.ts             店舗情報（NAPの唯一の正）
  verified-facts.json 「事実として書いてよいこと」「絶対に書いてはいけないこと」
                      ※ ブログ自動生成スクリプトも同じファイルを読みます
  menu.ts             商品と価格
  seasonal.ts         季節限定商品
  vouchers.ts         期間限定で使える商品券（プレミアム付商品券など）
  temporary-store.ts  仮店舗での営業のお知らせ（日付で文言が切り替わる）
  photos.ts           写真とalt
  faq.ts              よくあるご質問（画面表示とFAQPage構造化データの両方）
  nav.ts              ナビゲーション
```

### 価格を変えるとき

`data/menu.ts` を編集します。**確認できていない価格は `price: null`** にしてください。
`null` の商品は画面に「店頭にてご確認ください」と表示され、価格を出しません。

現在掲載している価格は、2026年8月時点の店頭掲示（ショーケースの品書き）と店舗確認にもとづいています。
鰻は一尾3,800円〜（税込・秘伝ダレ込み）です。

### 季節限定商品を出す・引っ込める

`data/seasonal.ts` の `seasonalItems` に追記するだけです。トップページの「季節の一品」と
`/seasonal` に自動で反映されます。

- `status: 'onsale'` … 販売中
- `status: 'upcoming'` … まもなく
- `status: 'ended'` … 販売終了（控えめに表示）
- `status: 'draft'` … 画面に出さない

**季節商品がひとつも無い期間でもレイアウトは崩れません。**「現在、季節限定商品の販売は
ありません」という案内に切り替わります。

### 使える商品券（期間限定）を出す・引っ込める

`data/vouchers.ts` の `vouchers` に追記するだけです。利用期間のあいだだけ、次の場所に自動で表示されます。

- トップページのお知らせ（ヒーローのすぐ下）
- 店舗情報・持ち帰り・商品一覧の「お支払い」
- よくあるご質問（FAQPage の構造化データにも同じ内容）

期間は日本時間で、`startsOn`〜`endsOn` の両日を含みます。表示用の「令和8年10月20日（火）」と
いった文言は日付から自動で作られます。**期間が過ぎると自動で消えるので、終わったあとに
消し忘れても大丈夫です。**（`app/layout.tsx` の `revalidate` で、ページを1時間ごとに作り直しています）

期間の決まった情報は `verified-facts.json` の facts には入れません。ブログ記事に書かれると、
期間が終わったあとも記事に残ってしまうためです。

### 仮店舗での営業のお知らせ

2026年12月の店舗の案内（年内は南大工町で通常どおり営業し、1月中旬に仮店舗＝和歌山市駿河町2が
完成しだい、そちらで営業を再開。再開日はホームページまたはInstagramで知らせる）を、
[`data/temporary-store.ts`](data/temporary-store.ts) から次の場所に出しています。

- すべてのページの最上部の細い帯（スクロールすると隠れる）
- トップのお知らせ（ヒーローのすぐ下）と、店舗・アクセスの最初（`/access#temporary-store`）。
  仮店舗の場所の略図付き（下の「仮店舗の略図」）
- 住所を載せているところの注記（店舗情報・フッター・スマホのメニュー）
- よくあるご質問のいちばん上（FAQPage の構造化データにも同じ内容）

文言は日付で自動で切り替わります。年明けにサイトを触らなくても、「年内は南大工町で営業」の
表示が残ることはありません。

| 時期 | 表示 |
| --- | --- |
| 年内（`currentStoreThrough` まで） | 年内は南大工町の店舗で営業し、1月中旬からは仮店舗で営業する予定です |
| 年明け〜営業再開 | ただいまお休みをいただいています。1月中旬、仮店舗が完成しだい営業を再開いたします（`expectedThrough` を過ぎても再開日が空なら「1月中旬」を外す） |
| 営業再開日から | 令和9年1月〇日（〇）から、仮店舗で営業しています |

**営業再開の日にちが決まったら**、`reopensOn` に `'2027-01-15'` のように入れるだけで、
すべての場所が「1月15日（金）から」に変わります。再開後しばらくしてお知らせを下げたいときは
`noticeThrough` に最後の日を入れます。

**このファイルは住所を切り替えません。**仮店舗で営業を始めたら、`data/shop.ts`（住所・目印・地図）、
`verified-facts.json`、各ページの「南大工町」「フォルテワジマの西隣」の記述を、
店舗に確認した仮店舗の情報に合わせて直してください。

#### 仮店舗の略図

[`components/sections/TemporaryStoreMap.tsx`](components/sections/TemporaryStoreMap.tsx)（SVG）。
2026年12月7日に店舗から届いた案内図をもとに、サイトの色で描き直したものです。

- 道の位置と、フォルテワジマ・紀陽銀行本店・今の店舗の位置と形は OpenStreetMap のデータに合わせています。
  そのため図の下の出典（© OpenStreetMap contributors）は外さないでください
- 仮店舗の位置は店舗の案内図のとおりです（地図のデータでは番地まで確かめられないため）。
  違っていたら、ファイル内の `TEMP_STORE` の座標を直します
- 案内図にあった「フォルテワジマ第1駐車場」「サーパス本町通り」は、場所を確かめられなかったので
  載せていません。「本町商店街」は、地図のデータの通りの名前「本町通り」にしています
- 今の店舗の札は、年内は「現店舗」、年明けからは「これまでの店舗」（`data/temporary-store.ts`）
- 届いた画像そのものは使っていません（下に「掲載前に現地・店舗位置をご確認ください」という
  作った人向けの注意書きが入っているため）

### 写真を差し替える・追加する

1. 画像を `public/photos/` に置く
2. `data/photos.ts` に `src` / `alt` / `width` / `height` / `kind` を追記
3. 使いたい場所で `photos.〇〇` を参照

`kind` は2種類あります（内部管理用で、画面には表示されません）。

- `'shop'` … トリハルの実写
- `'image'` … イメージ写真（店舗の実写ではない）

> 現在は `img-` で始まる4点だけがイメージ写真です（トップのヒーローを含め、
> ほかはすべて店舗の実写です）。実写が用意できたら `data/photos.ts` の該当箇所を
> 差し替えてください。`kind: 'image'` で検索すれば対象がすべて見つかります。

#### 写真を追加・差し替えするときの注意

- 提供写真は撮影時の向き情報（EXIF）が失われていることがあります。縦横が違って見える
  場合は90度回転で直ることが多いので、置く前に必ず目視で確認してください
- **鰻は頭が右を向く向きで揃えています。** 秤は立った状態が正しい向きです
- 何が写っているかを必ず確認してください。過去に秋刀魚の炭火焼きを「鰻の白焼き」として
  掲載していた誤りがありました
- 鰻を捌いている写真は掲載しない方針です（店舗の意向）
- **写真を差し替えたら `.next/cache/images` を消してから再ビルドしてください。**
  ファイル名が同じだと、最適化済みの古い画像がキャッシュから返り続けます

---

## ブログの自動投稿

**2026年12月7日から、Vercel の中で完結しています**（GitHub のアカウントの制限で、GitHub Actions と
Vercel への push の通知が止まったため。依頼者の方針）。GitHub への push も再デプロイも要りません。

1. **Vercel Cron**（`vercel.json` の `crons`）が **日本時間で毎朝9:20** に `/api/cron/daily-post` を呼ぶ
2. `scripts/topics.mjs` から、まだ書いていないテーマを1つ選ぶ（`content/blog` と Vercel Blob の記事の両方を見る）
3. Claude（Vercel の環境変数 `ANTHROPIC_MODEL`。未設定なら `claude-haiku-4-5`）で記事を生成
4. 検証（文字数・内部リンク・重複タイトル・禁止表現）と事実確認を通ったものだけ採用
5. **Vercel Blob**（非公開のストア `toriharu-website-blog`）の `blog/posts/YYYY-MM-DD/スラッグ.md` に保存し、
   サイトを描き直す（ISR。トップの新着・一覧・記事・sitemap.xml）

中身は `scripts/generate-blog-post.mjs` の `runDailyPost()`（もとの GitHub Actions と同じ処理）。
Cron の入口は `app/api/cron/daily-post/route.ts`、保存先と二重投稿の防止は `scripts/blog-blob.mjs`。
サイトは `content/blog`（手書きの記事と、12月5日までの自動投稿）と Blob の記事を合わせて出します
（`lib/blog.ts`。同じ slug・同じテーマなら `content/blog` を優先）。

- **予備の回**：日本時間 14:20 に `/api/cron/daily-post?slot=backup`。その日の記事がまだ無ければ書く
  （朝に通らなかったときは、別のテーマにずらす）。あれば、本番のページに出ているかを確かめる
- **その日の記事があれば何もしない**（Blob と `content/blog` の両方を見る）。同時に2つ動かないよう、
  Blob に鍵（`blog/locks/YYYY-MM-DD.json`）を置く
- **検査・事実確認に通らなかった日は、何も公開しない**（下書きも公開しない）。最後の原稿と指摘は、実行の記録に残る

### 記録を見る

毎回の結果は Vercel Blob の `blog/runs/YYYY-MM-DD/時刻-回-結果-テーマ.json` に残ります
（結果は published・skipped・draft・failed。draft は検査に通らなかった日で、最後の原稿と指摘つき）。

- Vercel のダッシュボード → プロジェクト toriharu-website → Storage → `toriharu-website-blog` → Browse
- 経過のログ：Vercel の Logs で `blog.daily` を検索

### 手で動かす・止める

```bash
# 本番で1回動かす（その日の記事があれば何もしない）。プロジェクトに link したフォルダで
vercel crons run /api/cron/daily-post
```

- Git Bash では先頭に `MSYS_NO_PATHCONV=1` を付けてください（パスが書き換えられるため）
- 止める：`vercel.json` の `crons` を消して本番に公開する（またはダッシュボード → Settings → Cron Jobs で止める）
- GitHub Actions の方式（`.github/workflows/daily-blog.yml`）は、定時の実行（schedule）を外してあります。
  手で動かすときだけ入力 `legacy` に `yes`。**2つの方式を同時に使わない**
  （Blob の記事は `content/blog` からは見えないので、同じ日に2本になりうる）
- Blob の記事を Git に移すときは、`content/blog/YYYY-MM-DD-スラッグ.md` としてそのまま置けます（同じ形）

### 準備（済み）

Vercel のプロジェクトの環境変数（Production）に `ANTHROPIC_API_KEY`・`ANTHROPIC_MODEL`・`CRON_SECRET`・
`BLOB_READ_WRITE_TOKEN` があります。値はチャットやソースに書かないでください。

### 試験・手元で内容だけ確認する

```bash
npm run blog:test    # 偽の Claude とメモリーの Blob で流れを確かめる（お金も通信も使わない）
ANTHROPIC_API_KEY=xxx DRY_RUN=1 npm run blog:generate
```

`DRY_RUN=1` はファイルを書かず、生成された記事を標準出力に表示します（`DRY_RUN` なしで動かすと
`content/blog` に書きます。Vercel Cron と二重にならないよう、ふだんは使わない）。

### 記事が創作しないための仕組み

生成AIには `data/verified-facts.json` の内容だけを「店の事実」として渡しています。
さらに、生成後に次のようなものを機械的に弾いています。

- 店内飲食・通販サイトの記述
- 健康効果の断定
- 「究極」「絶品」などの誇大表現
- 未確認の創業年、「〇代目」
- 年によって変わる具体的な日付
- 部位と価格の取り違え（とり肝を324円と書く、など）
- 保存できる期間、「何人で一尾」といった分量の目安
- 「予約不要」「確実に用意できる」など、事実より強い言い方
- 存在しないページへのリンク、見出しの中のリンク、だ・である調

機械的な検証を通った記事は、もう一度AIに渡して「店について書いた文が、事実の一覧で裏づけられるか」を
確かめています（事実確認）。正規表現では拾えない創作、たとえば「持ち帰りを見越してタレの濃さを変えている」
のような文を止めるためです。問題が見つかったときは、その指摘を添えて同じ記事を直させ、最初の1回と直し4回（計5回）で直らなければ
その日は投稿しません（2026年12月7日に、直しを2回から4回に増やしました）。

**店の情報が変わったら `data/verified-facts.json` も更新してください。**
ここを直さないと、AIは古い情報のまま書き続けます。サイトの各ページに書いている店の事実（価格、予約の目安、
蒲焼を竹皮に載せること、温め直しの方法など）もここに入れてあるので、ページの記載を変えたときは合わせてください。

> 2026年10月に、それまでの25本を見直しました。価格の誤り（とり肝を324円）、「うなぎは予約不要」、
> 確認できていない保存期間・焼き方の工夫、存在しないページへのリンクなどを直しています。

### テーマを増やす

`scripts/topics.mjs` に追記します。現在46テーマあり、1日1本で約1か月半ぶんです。
書き切ると「すべてのトピックを書き終えています」と表示して何もしません。

---

## SEO まわり

- 本番ドメインは `https://www.toriharu-wakayama.com` です。`toriharu-website.vercel.app` へのアクセスは
  `vercel.json` で本番ドメインへ転送しています（ドメインを変えるときは、ここも直してください）
- **公開後は、本番の `/robots.txt` が `Allow: /` になっていることを確認してください。**
  以前、本番URLが未設定のまま公開され、サイト全体が検索から締め出されていました
  （robots.txt が全面 Disallow、全ページ noindex、sitemap.xml が空）。いまは Vercel の本番なら
  自動で本番ドメインになりますが、インデックスの状況は Google Search Console で見てください
- 各ページの `title` / `description` / OG / canonical は `lib/seo.ts` の `buildMetadata()` 経由
- 構造化データは `lib/jsonld.ts`
  - 全ページ … `Store` + `FoodEstablishment`（持ち帰り専門なので `takeoutAvailable: true`）、`WebSite`
  - 下層ページ … `BreadcrumbList`
  - `/faq` … `FAQPage`（**画面に出しているFAQと完全に同じ内容だけ**）
  - 記事 … `BlogPosting`
- `sitemap.xml` はブログ記事が増えると自動で反映されます
- `geo`（緯度経度）は一次情報で確認できていないため出力していません。確認できたら
  `data/shop.ts` の `geo` に入れれば自動で構造化データに載ります

---

## 注意していること

- **店内飲食の店だと誤解させない。** 「持ち帰り専門店」「店内に客席はありません」を
  複数箇所で明記しています。文言を減らすときは注意してください
- **確認できていないことは書かない。** 創業年（明治とだけ）、座標、駐車場の有無、
  仕入れ先などは、確認できるまで書かない方針です
- 写真の `alt` は「写っているもの」を書きます。キーワードを詰め込まない
