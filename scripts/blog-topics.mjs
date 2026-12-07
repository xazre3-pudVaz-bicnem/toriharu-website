/**
 * トリハル｜ブログの題材を足す（2026-12-07 夕から。依頼者「補充しなくても全てのページ完全自動で投稿されるようにして」）
 *
 * 毎日の記事の題材は、scripts/topics.mjs（人が用意した題材）を先に使い、書き終えたら、ここで Claude が足した題材
 * （Vercel Blob の blog/state/topics-auto.json）を古い順に使う（scripts/generate-blog-post.mjs の pickTopic）。
 * 人が題材を足さなくても、毎日の投稿が止まらないようにするためのもの。
 *
 * いつ足すか
 *   - 毎朝 6:20（日本時間）の Vercel Cron：GET /api/cron/daily-post?slot=topics
 *     まだ書いていない題材が TOPICS_MIN_UNUSED（30本）未満のときだけ Claude を呼ぶ（最大 MAX_TOPIC_CALLS＝2回）。
 *     30本以上なら Claude を呼ばずに skipped を記録する
 *   - 記事を書く回（9:20・予備 14:20）で、まだ書いていない題材が1つも無いとき：その場で1回だけ足してから選ぶ
 *
 * 足し方
 *   1. 書き手と同じクライアント・モデル・設定（createClient・MODEL・writerSettings）で、12〜20 個の候補を JSON で出させる
 *      （構造化出力。渡すもの：店の事実の一覧＝data/verified-facts.json、書いてはいけないこと、これまでの題材（用意した題材＋足した題材）、
 *      公開した記事の題名・slug・検索語、最近検査に落ちた題材、サイトのページが受け持つ検索語、弾く表現、今日の日付と季節）
 *   2. 機械で確かめて、通らない候補は捨てる（理由は実行の記録に残す）：形・カテゴリ・id（slug と同じ）が未使用・検索語が既存と重ならない・
 *      ページが受け持つ検索語でない・弾く表現（BANNED と TOPIC_BANNED）・数字や日付・factsUsed が事実の一覧にある・
 *      題名が既存の題名（記事・用意した題材・足した題材・同じ回の候補）とバイグラムの Dice 係数で TITLE_DICE_MAX 未満
 *   3. 通った候補を blog/state/topics-auto.json に足す（消さない・上書きしない）。書くのは鍵 blog/locks/topics.json を持っている間だけ
 *      （その日の鍵と同じ作り：無いときだけ作る・15分より古い鍵は ETag が同じときだけ引き継ぐ・どの結果でも消す）
 *   4. 実行の記録 blog/runs/<日付>/<時刻>-topics-<added|skipped|failed>.json（数・通った題名・落ちた候補と理由・モデル・使ったトークン・秒数）
 *
 * 足した題材も、用意した題材と同じように書かせ、同じ機械の検査・事実確認を通ったものだけが公開される。
 */
import { randomUUID } from 'node:crypto';

import {
  AUTO_TOPICS_PATH,
  TOPICS_LOCK_PATH,
  acquireBlobLock,
  readAutoTopics,
  readTopicFailures,
  releaseBlobLock,
  runPath,
  updateJsonState,
} from './blog-blob.mjs';
import { BANNED, MODEL, countUnusedTopics, similarity, slugify, todayJst, topicId, writerSettings } from './generate-blog-post.mjs';
import { categoryLinks, topics } from './topics.mjs';

/** まだ書いていない題材がこの数を切ったら足す（毎朝の slot=topics） */
export const TOPICS_MIN_UNUSED = 30;
/** 1回の補充で Claude を呼ぶ回数の上限（毎朝の slot=topics。記事を書く回の中では1回） */
export const MAX_TOPIC_CALLS = 2;

/**
 * 題名の近さ（バイグラムの Dice 係数。scripts/generate-blog-post.mjs の similarity）の上限。これ以上は「似すぎ」として捨てる。
 * 2026-12-07 に既存の記事の題名 35 本の組で測った最大は 0.531（「敬老の日に鰻を贈る。選ぶときに知っておきたいこと」と
 * 「国産鶏と輸入鶏の違い。焼き鳥を選ぶときに知っておきたいこと」）。min(0.531 + 0.05, 0.5) = 0.5
 */
export const TITLE_DICE_MAX = 0.5;

/** 候補の数（1回の呼び出しで頼む数） */
export const CANDIDATES_MIN = 12;
export const CANDIDATES_MAX = 20;

/** カテゴリ（lib/blog.ts の blogCategories と同じキー。試験で一致を確かめる） */
export const CATEGORY_LABELS = {
  unagi: '鰻のはなし（国産鰻、蒲焼と白焼き、炭火の焼き方）',
  yakitori: '焼き鳥のはなし（部位ごとの味わいと、紀州備長炭の焼き）',
  wakayama: '和歌山のこと（南大工町、和歌山市のテイクアウト、紀州の食文化）',
  shokunin: '店と仕事（毎朝の仕込み、秘伝のタレ、老舗の仕事）',
  season: '季節と行事（土用の丑の日、お盆、年末年始、贈りもの）',
};
export const CATEGORIES = Object.keys(categoryLinks);

/**
 * サイトのページが受け持つ検索語（1つの検索意図＝1つの URL）。題材の検索語には使わない。
 * owns の1組の語がすべて検索語に含まれたら捨てる（語は normWord で表記をそろえてから比べる）
 */
export const PAGE_KEYWORDS = [
  { path: '/', title: 'トリハル｜和歌山市の老舗 焼き鳥・国産鰻の持ち帰り専門店', owns: [['トリハル'], ['和歌山市', '焼き鳥', 'うなぎ']] },
  {
    path: '/unagi',
    title: '国産うなぎの蒲焼・白焼き｜和歌山市で毎朝捌く鰻',
    owns: [['和歌山', 'うなぎ', '蒲焼'], ['和歌山', 'うなぎ', '白焼き'], ['和歌山', 'うなぎ', '持ち帰り'], ['和歌山', 'うなぎ', '店']],
  },
  {
    path: '/yakitori',
    title: '紀州備長炭の焼き鳥｜和歌山市で焼き鳥を持ち帰るなら',
    owns: [['和歌山', '焼き鳥', '持ち帰り'], ['和歌山', '焼き鳥', '店'], ['和歌山', '焼き鳥', '備長炭']],
  },
  { path: '/menu', title: '商品一覧・価格｜和歌山市の焼き鳥と鰻のテイクアウト', owns: [['メニュー'], ['価格'], ['値段'], ['料金']] },
  {
    path: '/takeout',
    title: '持ち帰り・全国発送について｜和歌山市のテイクアウト',
    owns: [['発送'], ['通販'], ['取り寄せ'], ['配送'], ['和歌山', '持ち帰り']],
  },
  { path: '/seasonal', title: '季節の一品｜クリスマスチキン・土用の丑の日のご用意', owns: [['クリスマスチキン', '和歌山'], ['クリスマスチキン', '予約']] },
  { path: '/access', title: '店舗・アクセス｜和歌山市南大工町20（フォルテワジマ西隣）', owns: [['アクセス'], ['営業時間'], ['定休日'], ['駐車場'], ['行き方']] },
  { path: '/faq', title: 'よくあるご質問｜営業時間・予約・鰻の価格・全国発送', owns: [['よくある質問'], ['faq']] },
  { path: '/about', title: '店と仕事のこと｜明治創業、和歌山市南大工町の老舗', owns: [['トリハル', '歴史'], ['明治創業']] },
];

/**
 * 題材で弾く表現（記事の BANNED に加えて）。data/verified-facts.json の「書いてはいけないこと」のうち、題材の段階で止められるもの：
 * キャンペーン・期間のある告知・在庫・休業・移転・口コミ・他の店・産地の具体名・健康効果・店内飲食
 */
export const TOPIC_BANNED = [
  { re: /キャンペーン|割引|値引|セール|イベント|フェア|クーポン|商品券|ポイント還元|期間限定|新発売|新商品|新メニュー/, msg: 'キャンペーン・期間のある告知です' },
  { re: /入荷|売り切れ|在庫|臨時休業|休業|移転|仮店舗|営業再開/, msg: '在庫・休業・移転などの告知です' },
  { re: /口コミ|ランキング|人気店|おすすめ店|名店|食べ比べ|比較サイト|行列/, msg: '口コミ・他の店との比較に触れています' },
  { re: /鹿児島|宮崎|愛知|三河|一色|浜名湖|静岡|四万十|徳島|高知|中国産|台湾産|地鶏|銘柄鶏|ブランド鶏/, msg: '産地・銘柄の具体名に触れています' },
  { re: /効能|ダイエット|カロリー|ビタミン|コラーゲン|美容|免疫|健康/, msg: '健康・効能に触れています' },
  { re: /イートイン|座席|宴会|食べ放題|飲み放題/, msg: '店内飲食に触れています' },
  { re: /何人前|人数分|一人あたり|何本|何尾/, msg: '分量の目安に触れています' },
];

/* ───────────── 表記をそろえる ───────────── */

/** 検索語の1語の表記をそろえる（鰻／うなぎ、焼鳥／焼き鳥、テイクアウト／持ち帰り など） */
export function normWord(w) {
  return String(w)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/鰻|ウナギ/g, 'うなぎ')
    .replace(/焼鳥|やきとり|ヤキトリ/g, '焼き鳥')
    .replace(/お持ち帰り|持ち帰り|持帰り|テイクアウト/g, '持ち帰り')
    .replace(/かば焼き|蒲焼き/g, '蒲焼')
    .replace(/白焼き?/g, '白焼き');
}

/** 検索語の語の集まり（空白で分ける） */
export function intentWords(intent) {
  return new Set(
    String(intent)
      .split(/[\s　]+/)
      .map(normWord)
      .filter(Boolean),
  );
}

const subset = (a, b) => a.size > 0 && [...a].every((w) => b.has(w));

/** 打ち消しの文（「〜は書かない」「断定しない」など、書き手への注意書き） */
const NEGATED = /書かない|触れない|断定しない|断定せず|断定を避け|言い切らない|扱わない|しない|せず|ではなく|ではない|避け|控え/;
/** 切り口のうち、打ち消しでない文だけ（弾く表現・数字の確かめに使う） */
export const affirmativeSentences = (s) =>
  String(s)
    .split(/[。．\n]/)
    .filter((x) => x.trim() && !NEGATED.test(x))
    .join('。');
const normText = (s) => String(s).normalize('NFKC').replace(/[\s　「」『』]/g, '');

/** 今日の季節（日本時間の月から） */
export function seasonOf(date) {
  const m = Number(date.slice(5, 7));
  if (m === 12 || m <= 2) return '冬';
  if (m <= 5) return '春';
  if (m <= 8) return '夏';
  return '秋';
}

/* ───────────── 候補の形（構造化出力） ───────────── */

export const topicCandidatesSchema = {
  type: 'object',
  properties: {
    topics: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: CATEGORIES },
          title: { type: 'string' },
          intent: { type: 'string' },
          searchIntent: { type: 'string' },
          angle: { type: 'string' },
          factsUsed: { type: 'array', items: { type: 'string' } },
        },
        required: ['category', 'title', 'intent', 'searchIntent', 'angle', 'factsUsed'],
        additionalProperties: false,
      },
    },
  },
  required: ['topics'],
  additionalProperties: false,
};

/* ───────────── プロンプト ───────────── */

/** 事実の番号（F1〜）。factsUsed はこの番号で答えさせる */
const factId = (i) => `F${i + 1}`;

function buildTopicsSystemPrompt(facts) {
  return `あなたは、和歌山市南大工町にある焼き鳥・鰻の持ち帰り専門店「トリハル」の公式サイトで、読みもの（ブログ）の題材を考える編集者です。
ここで考えた題材は、別の書き手が1本ずつ記事にします。記事は店の事実の一覧だけを根拠に書かれ、事実確認を通ったものだけが公開されます。

## 店について確認できている事実（これがすべてです。番号で参照してください）
${facts.facts.map((f, i) => `- [${factId(i)}] ${f}`).join('\n')}

店舗情報:
- 店名: ${facts.shop.name}（${facts.shop.legalName}）
- 住所: ${facts.shop.address}（${facts.shop.landmark}）
- 営業時間: ${facts.shop.hours}／定休日: ${facts.shop.closedDays}

## 記事に書いてはいけないこと（この内容になる題材は出さない）
${facts.forbidden.map((f) => `- ${f}`).join('\n')}

## 題材の決まり
- 毎年いつ読んでも古くならない題材にする。価格・日付・年・キャンペーン・イベント・入荷や在庫・営業の変更を題材にしない。
- 題名・検索語に数字を入れない。切り口に数字を書くのは、上の事実にある数字だけ。
- 上の事実にない商品・メニュー・サービス・工夫・理由・歴史を前提にしない。一般的な料理の知識や行事の由来は題材にしてよいが、
  それを「トリハルではこうしている」とする切り口にしない。
- 健康・栄養・効能、口コミや評判、他の店や周辺の施設、産地や仕入れ先の具体名、分量の目安（何人で何尾など）は題材にしない。
- 1つの検索語（検索意図）には1つのページだけを当てる。サイトのページが受け持つ検索語と、すでにある題材・記事の検索語は使わない。
- 店の口調：老舗の静かな自信。大げさな広告表現（究極・絶品・最高品質・至高・極上など）は使わない。`;
}

function buildTopicsUserPrompt({ date, existingPosts, staticTopics, autoTopics, failures, accepted, want }) {
  const line = (t) => `- ${t.title}／検索語「${t.intent}」`;
  const recentFailures = failures.slice(-20);
  return `今日は ${date}（日本時間。季節は${seasonOf(date)}）です。トリハルの読みものの新しい題材を ${want} 個考えてください。

## カテゴリ（category はこの5つのどれか。偏らせず、どのカテゴリからも2個以上）
${Object.entries(CATEGORY_LABELS)
  .map(([k, v]) => `- ${k}: ${v}`)
  .join('\n')}

## サイトのページが受け持つ検索語（題材の検索語にしない）
${PAGE_KEYWORDS.map((p) => `- ${p.path}「${p.title}」: ${p.owns.map((o) => o.join(' ')).join('／')}`).join('\n')}

## すでにある題材（同じ題材・同じ検索語・似た題名は出さない）
${[...staticTopics, ...autoTopics, ...accepted].map(line).join('\n') || '（まだありません）'}

## 公開した記事（題名／slug／検索語。同じ内容・似た題名は出さない）
${existingPosts.map((p) => `- ${p.title}／${p.slug}／検索語「${p.intent || '（なし）'}」`).join('\n') || '（まだありません）'}

## 最近、記事が検査に通らなかった題材（同じ方向の題材は出さない）
${recentFailures.map((f) => `- ${f.title ?? ''}／検索語「${f.intent ?? ''}」：${(f.reasons ?? []).join(' / ').slice(0, 160)}`).join('\n') || '（ありません）'}

## 弾かれる表現（題名・検索語・切り口に使わない）
${[...BANNED, ...TOPIC_BANNED].map((b) => `- ${b.msg}`).filter((v, i, a) => a.indexOf(v) === i).join('\n')}

## 1つの題材の形（JSON の各項目）
- category: 上の5つのどれか
- title: 題材の名前。8〜24文字。数字を入れない（例：「白焼きの食べ方」「せせりという部位」）
- intent: 想定する検索語。2〜4語を半角スペースで区切る（例：「うなぎ 白焼き 食べ方」）。数字を入れない。すでにある検索語を含む・含まれる語の組み合わせにしない
- searchIntent: その検索をする人が知りたいことを1文で（20〜80文字）
- angle: 書き手への切り口の指示（40〜160文字）。何を説明するか。断定を避けるところ・書いてはいけないことがあれば「〜は書かない」と添える
- factsUsed: その記事で使う店の事実の番号（例：["F7", "F9"]）。1〜4個。上の一覧にある番号だけ

JSON の topics に ${want} 個を入れて返してください。`;
}

/* ───────────── 機械の確かめ ───────────── */

/**
 * 候補を1つ確かめる。問題の一覧を返す（空なら通る）。
 * ctx：facts、usedIds（id＝slug。既存の記事・用意した題材・足した題材・同じ回に通った候補）、intents（既存の検索語）、titles（既存の題名）
 */
export function checkTopicCandidate(c, ctx) {
  const errors = [];
  if (!c || typeof c !== 'object') return ['形が違います'];
  const str = (k) => (typeof c[k] === 'string' ? c[k].trim() : '');
  const title = str('title');
  const intent = str('intent');
  const angle = str('angle');
  const searchIntent = str('searchIntent');

  // 形
  if (!CATEGORIES.includes(c.category)) errors.push(`カテゴリ「${String(c.category)}」はサイトにありません`);
  if (title.length < 4 || title.length > 30) errors.push('title が短すぎるか長すぎます（4〜30文字）');
  if (angle.length < 15 || angle.length > 220) errors.push('angle が短すぎるか長すぎます（15〜220文字）');
  if (searchIntent.length < 10 || searchIntent.length > 140) errors.push('searchIntent が短すぎるか長すぎます（10〜140文字）');
  const words = intentWords(intent);
  if (words.size < 2 || words.size > 5 || intent.length > 40) errors.push('intent は2〜5語・40文字以内にしてください');
  if (!Array.isArray(c.factsUsed) || c.factsUsed.length === 0 || c.factsUsed.length > 6) errors.push('factsUsed は1〜6個にしてください');
  if (errors.length > 0) return errors;

  // id（記事の slug と同じ）：英小文字・数字・ハイフンで、まだ使っていないこと
  const id = slugify(intent, c.category);
  if (!/^[a-z0-9-]+$/.test(id)) errors.push(`id「${id}」が URL に使えない形です`);
  if (ctx.usedIds.has(id)) errors.push(`id「${id}」はすでに使われています`);

  // 検索語：既存の検索語と同じ・含む・含まれる組み合わせは、同じ検索意図（1つの検索意図＝1つの URL）
  for (const other of ctx.intents) {
    const ow = intentWords(other);
    if (subset(ow, words) || subset(words, ow)) {
      errors.push(`検索語が既存の「${other}」と重なります`);
      break;
    }
  }
  // サイトのページが受け持つ検索語
  const tokens = [...words];
  for (const p of PAGE_KEYWORDS) {
    const hit = p.owns.find((set) => set.every((w) => tokens.some((t) => t.includes(normWord(w)))));
    if (hit) {
      errors.push(`検索語が ${p.path} の受け持ち（${hit.join(' ')}）と重なります`);
      break;
    }
  }

  // 弾く表現（記事と同じ BANNED と、題材の TOPIC_BANNED）。切り口は「〜は書かない」のような打ち消しの文を除いて見る
  // （書き手への注意書きは、用意した題材と同じく歓迎する。書かれた記事は、記事の検査と事実確認でもう一度確かめる）
  const angleAffirmative = affirmativeSentences(angle);
  const text = [title, intent, angleAffirmative, searchIntent].join('\n');
  for (const b of [...BANNED, ...TOPIC_BANNED]) {
    if (b.re.test(text)) errors.push(b.msg);
  }

  // 数字：題名と検索語には入れない。切り口・検索意図の数字は、事実の一覧にある数字だけ
  if (/[0-9０-９]/.test(title + intent)) errors.push('題名か検索語に数字があります');
  const factDigits = normText(ctx.facts.facts.join('\n') + JSON.stringify(ctx.facts.shop));
  for (const n of (angleAffirmative + searchIntent).normalize('NFKC').match(/[0-9][0-9,:]*/g) ?? []) {
    if (!factDigits.includes(n.replace(/[,:]$/, ''))) {
      errors.push(`事実の一覧にない数字「${n}」があります`);
      break;
    }
  }

  // factsUsed：事実の番号（F1〜）か、事実の一覧の文の一部をそのまま
  const factTexts = [...ctx.facts.facts, ...Object.values(ctx.facts.shop)].map(normText);
  const badFacts = c.factsUsed.filter((f) => {
    const s = String(f).trim();
    const m = /^F(\d{1,3})$/i.exec(s);
    if (m) return Number(m[1]) < 1 || Number(m[1]) > ctx.facts.facts.length;
    const q = normText(s);
    return q.length < 6 || !factTexts.some((t) => t.includes(q));
  });
  if (badFacts.length > 0) errors.push(`factsUsed に、事実の一覧に無いものがあります（${badFacts.slice(0, 3).join('、')}）`);

  // 題名の近さ：既存の題名（記事・用意した題材・足した題材・同じ回に通った候補）と
  for (const t of ctx.titles) {
    const d = similarity(title, t);
    if (d >= TITLE_DICE_MAX) {
      errors.push(`題名が「${t}」と似すぎています（${d.toFixed(2)}）`);
      break;
    }
  }
  return errors;
}

/** 候補の一覧を確かめて、通ったもの（保存する形）と落ちたもの（理由つき）に分ける。同じ回の候補どうしも比べる */
export function screenCandidates(candidates, { facts, existingPosts, autoTopics, now = new Date() }) {
  const usedIds = new Set([
    ...existingPosts.map((p) => p.slug),
    ...topics.map((t) => topicId(t)),
    ...autoTopics.map((t) => topicId(t)),
  ]);
  const intents = [...existingPosts.map((p) => p.intent), ...topics.map((t) => t.intent), ...autoTopics.map((t) => t.intent)].filter(Boolean);
  const titles = [...existingPosts.map((p) => p.title), ...topics.map((t) => t.title), ...autoTopics.map((t) => t.title)].filter(Boolean);
  const accepted = [];
  const rejected = [];
  const createdAt = now.toISOString();
  for (const c of Array.isArray(candidates) ? candidates : []) {
    const reasons = checkTopicCandidate(c, { facts, usedIds, intents, titles });
    if (reasons.length > 0) {
      rejected.push({ title: c?.title ?? null, intent: c?.intent ?? null, category: c?.category ?? null, reasons });
      continue;
    }
    const t = {
      id: slugify(c.intent.trim(), c.category),
      category: c.category,
      title: c.title.trim(),
      intent: c.intent.trim().replace(/[\s　]+/g, ' '),
      searchIntent: c.searchIntent.trim(),
      angle: c.angle.trim(),
      factsUsed: c.factsUsed.map((f) => String(f).trim()),
      source: 'auto',
      createdAt,
    };
    accepted.push(t);
    usedIds.add(t.id);
    intents.push(t.intent);
    titles.push(t.title);
  }
  return { accepted, rejected };
}

/* ───────────── Claude に候補を出させる ───────────── */

async function askCandidates(client, { model, facts, want, signal, ...ctx }) {
  const settings = writerSettings(model, 0);
  const res = await client.messages.create(
    {
      model,
      // 書き手と同じ max_tokens・temperature・考える量（writerSettings）。形は構造化出力で決める
      ...settings,
      output_config: { ...(settings.output_config ?? {}), format: { type: 'json_schema', schema: topicCandidatesSchema } },
      system: buildTopicsSystemPrompt(facts),
      messages: [{ role: 'user', content: buildTopicsUserPrompt({ ...ctx, want }) }],
    },
    { signal },
  );
  const usage = { input_tokens: res.usage?.input_tokens ?? 0, output_tokens: res.usage?.output_tokens ?? 0 };
  if (res.stop_reason !== 'end_turn') {
    const err = new Error(`題材の候補が最後まで出ませんでした（${res.stop_reason}）`);
    err.usage = usage;
    throw err;
  }
  const text = res.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const err = new Error('題材の候補が JSON として読めませんでした');
    err.usage = usage;
    throw err;
  }
  return { candidates: Array.isArray(parsed?.topics) ? parsed.topics : [], usage };
}

/**
 * @typedef {{
 *   status: 'added' | 'skipped' | 'failed';
 *   reason: string;
 *   date: string;
 *   model: string;
 *   trigger: string;
 *   usage: { input_tokens: number; output_tokens: number };
 *   seconds: number;
 *   calls: number;
 *   unusedBefore?: number | null;
 *   unusedAfter?: number | null;
 *   added?: any[];
 *   rejected?: any[];
 *   candidates?: number;
 *   errors?: string[];
 * }} TopicsRunResult
 */

/**
 * 題材を足す（鍵を取る → まだ書いていない題材を数える → 足りなければ Claude に候補を出させて確かめる → 保存 → 鍵を消す）。
 * ops：Blob の口（scripts/blog-blob.mjs）。existing：公開した記事（content/blog と Blob。store.listExisting()）。
 * force：数にかかわらず足す（記事を書く回で、題材が1つも無いとき）。maxCalls：Claude を呼ぶ回数の上限。
 * 返す形：{ status: added | skipped | failed, reason, date, model, trigger, calls, usage, unusedBefore, unusedAfter,
 *          added（足した題材）, rejected（落ちた候補と理由）, candidates, errors, seconds }
 * @returns {Promise<TopicsRunResult>}
 */
export async function replenishTopics({
  ops,
  client,
  facts,
  existing,
  model = MODEL,
  now = new Date(),
  trigger = 'cron',
  force = false,
  maxCalls = MAX_TOPIC_CALLS,
  minUnused = TOPICS_MIN_UNUSED,
  deadline = Infinity,
  log = /** @type {{ log: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void }} */ (console),
}) {
  const started = Date.now();
  const date = todayJst(now);
  const base = { date, model, trigger };
  const usage = { input_tokens: 0, output_tokens: 0 };
  const done = (r) => ({ ...base, usage, ...r, seconds: Math.round((Date.now() - started) / 1000) });

  const lock = await acquireBlobLock(ops, TOPICS_LOCK_PATH, randomUUID(), '題材を足す実行が進行中です');
  if (!lock.ok) return done({ status: 'skipped', reason: lock.reason, calls: 0 });

  let calls = 0;
  const added = [];
  const rejected = [];
  const errors = [];
  let candidatesCount = 0;
  let unusedBefore = null;
  let unusedAfter = null;
  try {
    // 読めない（壊れた）topics-auto.json は上書きしない（足した題材を消さないため）→ 失敗にする
    const autoTopics = await readAutoTopics(ops);
    const failures = await readTopicFailures(ops);
    unusedBefore = countUnusedTopics(existing, autoTopics, failures);
    if (!force && unusedBefore >= minUnused) {
      return done({
        status: 'skipped',
        reason: `まだ書いていない題材が ${unusedBefore} 本あります（${minUnused} 本以上）。Claude は呼びません。`,
        calls,
        unusedBefore,
        unusedAfter: unusedBefore,
      });
    }
    if (!client) return done({ status: 'failed', reason: 'ANTHROPIC_API_KEY が設定されていません。', calls, unusedBefore });

    const staticTopics = topics;
    while (calls < maxCalls) {
      const unusedNow = unusedBefore + added.length;
      if (calls > 0 && unusedNow >= minUnused) break;
      if (Date.now() + 120_000 > deadline) {
        errors.push('時間が足りないため、Claude をもう一度は呼びませんでした');
        break;
      }
      const want = Math.max(CANDIDATES_MIN, Math.min(CANDIDATES_MAX, minUnused - unusedNow + 4));
      calls += 1;
      try {
        const r = await askCandidates(client, {
          model,
          facts,
          want,
          date,
          existingPosts: existing,
          staticTopics,
          autoTopics,
          failures,
          accepted: added,
          signal: Number.isFinite(deadline) ? AbortSignal.timeout(Math.max(1000, deadline - Date.now())) : undefined,
        });
        usage.input_tokens += r.usage.input_tokens;
        usage.output_tokens += r.usage.output_tokens;
        candidatesCount += r.candidates.length;
        const s = screenCandidates(r.candidates, { facts, existingPosts: existing, autoTopics: [...autoTopics, ...added], now });
        added.push(...s.accepted);
        rejected.push(...s.rejected);
        log.log(`題材の候補 ${r.candidates.length} 個のうち ${s.accepted.length} 個が通りました（${calls} 回目）`);
      } catch (e) {
        if (e?.usage) {
          usage.input_tokens += e.usage.input_tokens;
          usage.output_tokens += e.usage.output_tokens;
        }
        const msg = e instanceof Error ? e.message : String(e);
        errors.push(msg);
        log.warn(`題材の候補を出せませんでした（${calls} 回目）: ${msg}`);
      }
    }

    if (added.length === 0) {
      return done({
        status: 'failed',
        reason: errors.length ? `題材を足せませんでした: ${errors.join(' / ')}` : '確かめに通った候補がありませんでした。',
        calls,
        unusedBefore,
        unusedAfter: unusedBefore,
        added,
        rejected,
        candidates: candidatesCount,
        errors,
      });
    }

    // 保存：今の中身に足す（消さない。同じ id・同じ検索語は足さない）。鍵を持っている間だけ書く
    await updateJsonState(ops, AUTO_TOPICS_PATH, (cur) => {
      const list = Array.isArray(cur?.topics) ? cur.topics : [];
      const ids = new Set(list.map((t) => topicId(t)));
      const intents = new Set(list.map((t) => t.intent));
      return { ...(cur && typeof cur === 'object' ? cur : {}), version: 1, topics: [...list, ...added.filter((t) => !ids.has(t.id) && !intents.has(t.intent))] };
    });
    unusedAfter = countUnusedTopics(existing, [...autoTopics, ...added], failures);
    return done({
      status: 'added',
      reason: `題材を ${added.length} 個足しました（まだ書いていない題材 ${unusedBefore} → ${unusedAfter} 本）。`,
      calls,
      unusedBefore,
      unusedAfter,
      added,
      rejected,
      candidates: candidatesCount,
      errors,
    });
  } catch (e) {
    return done({
      status: 'failed',
      reason: e instanceof Error ? e.message : String(e),
      calls,
      unusedBefore,
      added: [],
      rejected,
      candidates: candidatesCount,
      errors,
    });
  } finally {
    await releaseBlobLock(ops, lock.ref);
  }
}

/**
 * 題材を足した回の記録 blog/runs/<日付>/<時刻（日本時間）>-topics-<結果>.json（失敗しても本体は止めない）
 * @param {any} ops
 * @param {TopicsRunResult} result
 * @param {{ now?: Date; log?: string[] }} [opts]
 * @returns {Promise<string>}
 */
export async function recordTopicsRun(ops, result, { now = new Date(), log: lines } = {}) {
  const time = new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(11, 19).replaceAll(':', '');
  const body = {
    at: now.toISOString(),
    slot: 'topics',
    ...result,
    addedCount: result.added?.length ?? 0,
    rejectedCount: result.rejected?.length ?? 0,
    acceptedTitles: (result.added ?? []).map((t) => t.title),
    ...(lines ? { log: lines } : {}),
  };
  const p = runPath(result.date, time, 'topics', result.status);
  await ops.create(p, JSON.stringify(body, null, 2), 'application/json').catch((e) => console.warn('[blog] 題材の記録を残せませんでした', e));
  return p;
}
