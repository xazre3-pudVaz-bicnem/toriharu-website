/**
 * トリハル｜ブログの題材を足す（2026-12-07 夕から。依頼者「補充しなくても全てのページ完全自動で投稿されるようにして」）
 *
 * 毎日の記事の題材は、scripts/topics.mjs（人が用意した題材）を先に使い、書き終えたら、ここで Claude が足した題材
 * （Vercel Blob の blog/state/topics-auto.json）を古い順に使う（scripts/generate-blog-post.mjs の pickTopic）。
 * 人が題材を足さなくても、毎日の投稿が止まらないようにするためのもの。
 *
 * いつ足すか
 *   - 毎朝 6:20（日本時間）の Vercel Cron：GET /api/cron/daily-post?slot=topics
 *     まだ書いていない題材（今日選べるもの。季節の期間の外の題材は数えない）が TOPICS_MIN_UNUSED（30本）未満のときだけ Claude を呼ぶ
 *     （最大 MAX_TOPIC_CALLS＝2回。出力が上限で止まったときの頼み直しを入れて最大3回）。30本以上なら Claude を呼ばずに skipped を記録する
 *   - 記事を書く回（9:20・予備 14:20）で、今日選べる題材が1つも無いとき：その場で1回だけ足してから選ぶ（頼み直しを入れて最大2回）
 *
 * 足し方
 *   1. 書き手と同じクライアント（createClient）で、題材の生成だけのモデル TOPICS_MODEL（既定 claude-haiku-5-5・考える量 medium・
 *      ストリーミング・max_tokens 64000。topicSettings）に、12〜20 個の候補を JSON で出させる
 *      （記事を書くのは generate-blog-post.mjs の MODEL。2026-12-07 夜から claude-haiku-5-5・考える量 high）
 *      （構造化出力。渡すもの：店の事実の一覧＝data/verified-facts.json、書いてはいけないこと、これまでの題材（用意した題材＋足した題材）、
 *      公開した記事の題名・slug・検索語、最近検査に落ちた題材、サイトのページが受け持つ検索語、弾く表現、今日の日付と季節）。
 *      季節の行事の題材には、記事にしてよい期間（seasonFrom・seasonTo＝MM-DD）も出させる（期間の外の日には選ばない。generate-blog-post.mjs の inSeason）。
 *      出力が上限（max_tokens）で止まったら、途中までの答えは使わず（保存しない）、候補を半分にして同じ回のうちに1度だけ頼み直す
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
import {
  BANNED,
  SEASON_WINDOWS,
  SEASON_WINDOW_MAX_DAYS,
  acceptsEffort,
  countUnusedTopics,
  inSeason,
  isSeasonWindow,
  seasonWindowOf,
  similarity,
  slugify,
  todayJst,
  topicId,
  writerSettings,
} from './generate-blog-post.mjs';
import { categoryLinks, topics } from './topics.mjs';

/**
 * 題材を出させるモデル（記事を書くモデルとは別。記事は scripts/generate-blog-post.mjs の MODEL＝2026-12-07 夜から claude-haiku-5-5・考える量 high）。
 * 2026-12-07 夜：Haiku 4.5 の題材案は既存の記事の言い換えが多く（3回で104候補 → 通った23のうち20が言い換え）、
 * このままでは題材が尽きるため、題材の生成だけ Haiku 5.5 にした（依頼者の「Haiku のまま」の範囲）。
 * 考える量は medium：high の最初の本番の実行（19候補）で出力が 63,649／64,000 トークンと上限すれすれだった（考える分も出力に数える）。
 * ほかのサイト（SOLAR SHIFT）では medium にして、質を落とさずに同じ問題が止まった。
 * 確かめ（checkTopicCandidate）はモデルにかかわらず同じ。環境変数 ANTHROPIC_TOPICS_MODEL で替えられる
 */
export const TOPICS_MODEL = process.env.ANTHROPIC_TOPICS_MODEL?.trim() || 'claude-haiku-5-5';
const TOPICS_EFFORT = 'medium';
/**
 * 考える量を受け付けるモデルの max_tokens。考える分も出力に数える（ほかのサイトで 32000 だと考える分で尽きた）。使った分だけの課金。
 * 上げずに 64000 のまま：それでも上限で止まったら、途中までの答えは使わず、候補を半分にして1度だけ頼み直す（replenishTopics）
 */
const TOPICS_MAX_TOKENS_EFFORT = 64000;

/**
 * 題材を出させる呼び出しの設定。考える量を受け付けるモデル（Haiku 5.5 など）：max_tokens 64000・effort medium（temperature は送らない）。
 * それ以外（Haiku 4.5 など）：書き手と同じ（writerSettings：max_tokens 16000・temperature 0.85）。どちらもストリーミングで呼ぶ
 */
export function topicSettings(model) {
  if (acceptsEffort(model)) return { max_tokens: TOPICS_MAX_TOKENS_EFFORT, output_config: { effort: TOPICS_EFFORT } };
  return writerSettings(model, 0);
}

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
  { path: '/seasonal', title: '季節の一品｜クリスマスチキン・土用の丑の日のご用意', owns: [['クリスマスチキン', '和歌山'], ['クリスマスチキン', '予約'], ['土用の丑の日', '予約']] },
  {
    path: '/access',
    title: '店舗・アクセス｜和歌山市南大工町20（フォルテワジマ西隣）',
    owns: [['アクセス'], ['営業時間'], ['定休日'], ['駐車場'], ['行き方'], ['場所'], ['立地'], ['最寄り'], ['道順']],
  },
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
  // 2026-12-07 の最初の実行で、「品質につながる」「焼き手の判断と経験」「持ち帰りのための工夫」のような切り口が出た。
  // 事実の一覧に無い店の理由・手順を、書き手に推測させることになる（記事の事実確認で落ちる）
  {
    re: /工夫|こだわり|秘訣|技術|技量|職人の(手|技|経験|判断|勘)|焼き手の|経験と勘|品質|鮮度|新鮮さ/,
    msg: '事実の一覧に無い店の工夫・技術・品質を、書き手に推測させる切り口です',
  },
  { re: /チャンス|お得|お見逃し|今だけ/, msg: '販促の言い方です' },
  // 2026-12-07 の3回目の実行の「鰻と焼き鳥が温かいままで持ち帰れる」。持ち帰りの間の温かさ・保温は事実の一覧に無い
  { re: /温かいまま|あたたかいまま|冷めない|冷めにくい|保温/, msg: '事実の一覧に無い、持ち帰りの間の温かさの言い方です' },
];

/** 題名だけで弾く、事実の一覧より強い言い方（「秘伝のタレを毎日、継ぎ足す」など。毎朝捌くのは事実なので「毎朝」は弾かない） */
export const TITLE_BANNED = /毎日|いつでも|必ず|確実|常に/;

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

/** 同じものを指す語（1語まるごと置きかえる。「正月 うなぎ 焼き鳥」と「年末年始 うなぎ 焼き鳥」を同じ検索意図とみなす） */
const TOKEN_SYNONYMS = {
  正月: '年末年始',
  お正月: '年末年始',
  年末: '年末年始',
  年始: '年末年始',
  大晦日: '年末年始',
  骨: '骨せんべい',
  中骨: '骨せんべい',
  焼き直し: '温め方',
  温め直し: '温め方',
  あたため方: '温め方',
  あたため直し: '温め方',
  // 2026-12-07 の2回目の実行で、言い換えで通ったもの（鶏皮＝皮、焼き台＝焼き場）と、部位の別名（data/verified-facts.json の部位の書き方）
  鶏皮: '皮',
  とり皮: '皮',
  焼き台: '焼き場',
  心臓: 'ハツ',
  はつ: 'ハツ',
  とり肝: 'レバー',
  鶏肝: 'レバー',
  肝: 'レバー',
  軟骨: 'なんこつ',
  ねぎ串: 'ねぎま',
  むね肉: 'むね',
  胸肉: 'むね',
  もも肉: 'もも',
  砂ずり: '砂肝',
  // 2026-12-07 の3回目の実行で、言い換えで通ったもの（「父の日 うなぎ 贈る」＝「父の日 うなぎ 贈り物」、「クリスマス 焼き鶏」＝「クリスマス チキン」）
  贈る: '贈り物',
  ギフト: '贈り物',
  プレゼント: '贈り物',
  贈答: '贈り物',
  焼き鶏: 'チキン',
  鶏: 'チキン',
};

/** 2語に分ける語（「クリスマスチキン」は「クリスマス」と「チキン」） */
const TOKEN_SPLIT = {
  クリスマスチキン: ['クリスマス', 'チキン'],
};

/** 検索語の語の集まり（空白で分ける） */
export function intentWords(intent) {
  return new Set(
    String(intent)
      .split(/[\s　]+/)
      .map(normWord)
      .filter(Boolean)
      .flatMap((w) => TOKEN_SPLIT[w] ?? [w])
      .map((w) => TOKEN_SYNONYMS[w] ?? w),
  );
}

/** 問いの形を表すだけの語（「とは」「違い」「理由」など）。検索意図の中心を比べるときは除く */
const QUESTION_WORDS = new Set([
  'とは', '違い', '理由', '意味', '由来', '特徴', '種類', 'コツ', 'おすすめ', '選び方', '方法', '仕事', 'なぜ', '何',
  '魅力', '楽しみ方', '基本', 'ポイント', '知識', '場所', '立地', '見分け方', '注意点', '話', '選ぶ',
]);

/**
 * どの題材にも出てくる一般的な語（店の品物・地域・焼き方や味の言い方）。検索意図の主題を比べるときは除く。
 * 「焼き鳥 ささみ 焼き方」と「焼き鳥 皮 焼き方」は主題（ささみ／皮）が違うので別の題材
 */
const GENERIC_WORDS = new Set([
  'うなぎ', '焼き鳥', '和歌山', '和歌山市', '持ち帰り', '蒲焼', '白焼き', '炭火', '焼き', '焼き方', '焼き加減', '食感', '香り',
  '香ばしさ', '脂', '味', '店', '家', '国産', '紀州', '食べ物', '食事', '食べ方', '作り方',
]);

/** 検索語の中心の語（問いの形の語を除く）。「焼き鳥 タレ 塩 違い」と「焼き鳥 塩 タレ 選び方」は同じ中心 */
export function coreWords(intent) {
  return new Set([...intentWords(intent)].filter((w) => !QUESTION_WORDS.has(w)));
}

const subset = (a, b) => a.size > 0 && [...a].every((w) => b.has(w));
/** 店の2つの品物。片方だけの検索語どうしは、同じ主題の語があっても別の題材（うなぎの温め方／焼き鳥の温め方） */
const PRODUCT_WORDS = ['うなぎ', '焼き鳥'];

/**
 * 2つの検索語が同じ検索意図か（1つの検索意図＝1つの URL）。
 * 1. 語（同じ意味の語はそろえる）の集まりが、同じ・含む・含まれる
 * 2. 主題の語（問いの形の語と一般的な語を除く）が、同じ・含む・含まれる、または半分以上が共通
 *    （「焼き鳥 手羽先 温め直し」は「焼き鳥 持ち帰り 温め方」の主題「温め方」を含む。「焼き場 火 判断」は「焼き場 仕事」の「焼き場」を含む）
 * 3. どちらかの主題が空（うなぎ・蒲焼 などの一般的な語だけ）なら、中心の語（問いの形の語を除く）が2語以上で、含む・含まれる
 * 2・3 は、品物（うなぎ／焼き鳥）が分かれているとき（片方がうなぎだけ、もう片方が焼き鳥だけ）は見ない
 * （「うなぎ 温め方 家」と「焼き鳥 持ち帰り 温め方」は別の題材。用意した題材48本の1,128組で、重なりになるのは4組だけ。2026-12-07 に測った）
 */
export function intentsOverlap(a, b) {
  const wa = intentWords(a);
  const wb = intentWords(b);
  if (subset(wa, wb) || subset(wb, wa)) return true;
  const pa = PRODUCT_WORDS.filter((w) => wa.has(w));
  const pb = PRODUCT_WORDS.filter((w) => wb.has(w));
  if (pa.length > 0 && pb.length > 0 && !pa.some((w) => pb.includes(w))) return false;
  const ca = coreWords(a);
  const cb = coreWords(b);
  const sa = new Set([...ca].filter((w) => !GENERIC_WORDS.has(w)));
  const sb = new Set([...cb].filter((w) => !GENERIC_WORDS.has(w)));
  if (sa.size === 0 || sb.size === 0) return Math.min(ca.size, cb.size) >= 2 && (subset(ca, cb) || subset(cb, ca));
  if (subset(sa, sb) || subset(sb, sa)) return true;
  const shared = [...sa].filter((w) => sb.has(w)).length;
  return shared / new Set([...sa, ...sb]).size >= 0.5;
}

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
          // 季節の行事の題材だけ、記事にしてよい期間（MM-DD）。季節に結びつかない題材は両方とも空文字
          seasonFrom: { type: 'string' },
          seasonTo: { type: 'string' },
        },
        required: ['category', 'title', 'intent', 'searchIntent', 'angle', 'factsUsed', 'seasonFrom', 'seasonTo'],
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
- すでにある題材・記事と同じ内容を、別の言い方にした題材は出さない（例：「継ぎ足しのタレとは」があるので「秘伝のタレを継ぎ足す」は出さない。
  「年末年始のごちそう」があるので「お正月の食卓」は出さない。「焼き鳥のタレと塩」があるので「塩とタレの選び方」は出さない）。
- 検索語の主題（うなぎ・焼き鳥・焼き方などの一般的な語と、とは・違い・選び方などの問いの形の語を除いた語）が、すでにある題材の主題と同じ・含む・含まれるものは出さない
  （例：「焼き場 仕事」があるので「焼き台 火 判断」は出さない。「焼き鳥 持ち帰り 温め方」があるので「焼き鳥 手羽先 温め直し」は出さない。焼き台＝焼き場、鶏皮＝皮として扱う）。
- 店の仕事（毎朝捌く・焼き場・継ぎ足しのタレ・竹皮・ショーケース・骨せんべい・店の場所）は、すでにある題材で書いている。
  新しい題材は、一般的な料理・食材・部位・行事・和歌山の土地の知識を中心にし、店の事実は記事の中で1〜2か所、上の一覧の言葉のとおりに触れる形にする。
- 店の工夫・こだわり・技術・品質・鮮度や、店がなぜそうしているかを、書き手に推測させる切り口にしない（上の一覧に無いことを書かせることになる）。
- 題名に「毎日」「いつでも」「必ず」など、上の事実より強い言い方を入れない。
- 店の口調：老舗の静かな自信。大げさな広告表現（究極・絶品・最高品質・至高・極上など）は使わない。`;
}

function buildTopicsUserPrompt({ date, existingPosts, staticTopics, autoTopics, failures, accepted, want }) {
  // 切り口も渡す（題名だけだと、同じ内容を別の言い方にした題材が出る。2026-12-07 の最初の実行）
  // retired（使わないことにした題材）は、切り口を見せない（通らなかった切り口をまねさせない）
  const line = (t) => `- ${t.title}／検索語「${t.intent}」／${t.retired ? '（使わないことにした題材）' : String(t.angle ?? '').slice(0, 70)}`;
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
- 題名に、事実の一覧より強い言い方（毎日・いつでも・必ず・確実・常に）

## 1つの題材の形（JSON の各項目）
- category: 上の5つのどれか
- title: 題材の名前。8〜24文字。数字を入れない（例：「白焼きの食べ方」「せせりという部位」）
- intent: 想定する検索語。2〜4語を半角スペースで区切る（例：「うなぎ 白焼き 食べ方」）。数字を入れない。すでにある検索語を含む・含まれる語の組み合わせにしない
- searchIntent: その検索をする人が知りたいことを1文で（20〜80文字）
- angle: 書き手への切り口の指示（40〜160文字）。何を説明するか。断定を避けるところ・書いてはいけないことがあれば「〜は書かない」と添える
- factsUsed: その記事で使う店の事実の番号（例：["F7", "F9"]）。1〜4個。上の一覧にある番号だけ
- seasonFrom・seasonTo: 季節の行事や時期に結びつく題材だけ、記事にしてよい期間を「MM-DD」で入れる（その時期の少し前から当日まで。${SEASON_WINDOW_MAX_DAYS}日以内）。
  期間の外の日には、その題材は選ばれない（次の季節にまた選ばれる）。決まっている期間：${SEASON_WINDOWS.map((s) => `${s.name} ${s.from}〜${s.to}`).join('／')}。
  季節に結びつかない題材は、両方とも空文字 ""

JSON の topics に ${want} 個を入れて返してください。`;
}

/* ───────────── 機械の確かめ ───────────── */

/**
 * 候補・題材の季節の期間（Claude が出した seasonFrom・seasonTo。保存した題材は season）。
 * { window: { from, to } | null }（null は季節に結びつかない題材）か、形が違えば { error }。
 * 期間の無い題材（前に足した題材・試験の候補など）は null（期間を求めない。決まった季節の語は読み込むときに seasonWindowOf が当てる）
 */
export function candidateSeason(c) {
  if (c?.season !== undefined && c?.season !== null) {
    return isSeasonWindow(c.season) ? { window: { from: c.season.from, to: c.season.to } } : { error: '季節の期間（season）の形が違います' };
  }
  const from = typeof c?.seasonFrom === 'string' ? c.seasonFrom.trim() : '';
  const to = typeof c?.seasonTo === 'string' ? c.seasonTo.trim() : '';
  if (!from && !to) return { window: null };
  if (!isSeasonWindow({ from, to })) {
    return { error: `季節の期間は seasonFrom・seasonTo の両方に MM-DD を入れ、${SEASON_WINDOW_MAX_DAYS}日以内にしてください（「${from}」〜「${to}」）` };
  }
  return { window: { from, to } };
}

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
  const season = candidateSeason(c);
  if (season.error) errors.push(season.error);
  if (errors.length > 0) return errors;

  // id（記事の slug と同じ）：英小文字・数字・ハイフンで、まだ使っていないこと
  const id = slugify(intent, c.category);
  if (!/^[a-z0-9-]+$/.test(id)) errors.push(`id「${id}」が URL に使えない形です`);
  if (ctx.usedIds.has(id)) errors.push(`id「${id}」はすでに使われています`);

  // 検索語：既存の検索語と同じ検索意図（1つの検索意図＝1つの URL）。intentsOverlap の決まり
  // （「焼き鳥 塩 タレ 選び方」は「焼き鳥 タレ 塩 違い」と、「焼き鳥 鶏皮 焼き方」は「焼き鳥 皮 焼き方」と同じ）
  for (const other of ctx.intents) {
    if (intentsOverlap(intent, other)) {
      errors.push(`検索語が既存の「${other}」と重なります`);
      break;
    }
  }
  // 題名：事実の一覧より強い言い方
  if (TITLE_BANNED.test(title)) errors.push('題名が事実の一覧より強い言い方です（毎日・いつでも・必ず など）');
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
    const title = c.title.trim();
    const intent = c.intent.trim().replace(/[\s　]+/g, ' ');
    // 季節の期間：決まった季節の語（SEASON_WINDOWS）があればその期間、無ければ Claude が出した期間。季節に結びつかなければ付けない
    const season = seasonWindowOf({ title, intent, season: candidateSeason(c).window });
    const t = {
      id: slugify(c.intent.trim(), c.category),
      category: c.category,
      title,
      intent,
      searchIntent: c.searchIntent.trim(),
      angle: c.angle.trim(),
      factsUsed: c.factsUsed.map((f) => String(f).trim()),
      ...(season ? { season } : {}),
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

/**
 * 前に足した題材を、いまの確かめでもう一度見る（確かめを強めたとき、前に足した題材にも効かせる）。
 * まだ書いていない・retired でない題材を古い順に、用意した題材・記事・それより古い足した題材と比べる。
 * 通らない題材の一覧（id・題名・理由）を返す。呼ぶ側は retired の印を付けるだけで、消さない
 */
export function rescreenAutoTopics(autoTopics, { facts, existingPosts }) {
  const usedIntents = new Set(existingPosts.map((p) => p.intent).filter(Boolean));
  const usedSlugs = new Set(existingPosts.map((p) => p.slug));
  const usedIds = new Set([...usedSlugs, ...topics.map((t) => topicId(t))]);
  const intents = [...existingPosts.map((p) => p.intent), ...topics.map((t) => t.intent)].filter(Boolean);
  const titles = [...existingPosts.map((p) => p.title), ...topics.map((t) => t.title)].filter(Boolean);
  const retire = [];
  const ordered = [...autoTopics]
    .filter((t) => t && typeof t === 'object' && !t.retired)
    .sort((a, b) => (String(a.createdAt ?? '') < String(b.createdAt ?? '') ? -1 : String(a.createdAt ?? '') > String(b.createdAt ?? '') ? 1 : 0));
  for (const t of ordered) {
    // 書いた題材は記事として比べる側にいる（ここでは見ない）
    if (usedIntents.has(t.intent) || usedSlugs.has(topicId(t))) continue;
    const reasons = checkTopicCandidate(t, { facts, usedIds, intents, titles });
    if (reasons.length > 0) {
      retire.push({ id: topicId(t), title: t.title, intent: t.intent, reasons });
      continue;
    }
    usedIds.add(topicId(t));
    intents.push(t.intent);
    titles.push(t.title);
  }
  return retire;
}

/* ───────────── Claude に候補を出させる ───────────── */

async function askCandidates(client, { model, facts, want, signal, ...ctx }) {
  const settings = topicSettings(model);
  // ストリーミングで呼び、最後のメッセージだけを使う（max_tokens 64000 の呼び出しは、ストリーミングでないと SDK に止められる。
  // 考える分のブロック（thinking）は先頭に来ることがあるので、text のブロックだけを読む）
  const res = await client.messages
    .stream(
      {
        model,
        // max_tokens・考える量（topicSettings）。形は構造化出力で決める
        ...settings,
        output_config: { ...(settings.output_config ?? {}), format: { type: 'json_schema', schema: topicCandidatesSchema } },
        system: buildTopicsSystemPrompt(facts),
        messages: [{ role: 'user', content: buildTopicsUserPrompt({ ...ctx, want }) }],
      },
      { signal },
    )
    .finalMessage();
  const usage = { input_tokens: res.usage?.input_tokens ?? 0, output_tokens: res.usage?.output_tokens ?? 0 };
  // 最後まで出なかった答え（max_tokens・refusal など）は読まない・使わない（途中で切れた JSON の一部を保存しない）
  if (res.stop_reason !== 'end_turn') {
    const err = new Error(`題材の候補が最後まで出ませんでした（${res.stop_reason}）`);
    err.usage = usage;
    err.stopReason = res.stop_reason;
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
 *   retired?: any[];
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
  model = TOPICS_MODEL,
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
  /** 前に足した題材のうち、いまの確かめに通らず retired にしたもの */
  let retired = [];
  const done = (r) => ({ ...base, usage, retired, ...r, seconds: Math.round((Date.now() - started) / 1000) });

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
    const autoAll = await readAutoTopics(ops);
    const failures = await readTopicFailures(ops);
    // 確かめを強めたとき、前に足した題材にも効かせる：通らない題材に retired の印を付ける（消さない。鍵を持っている間に書く）
    retired = rescreenAutoTopics(autoAll, { facts, existingPosts: existing });
    const retiredAt = new Date().toISOString();
    const reasonsById = new Map(retired.map((r) => [r.id, r.reasons]));
    const markRetired = (t) => (t && typeof t === 'object' && !t.retired && reasonsById.has(topicId(t)) ? { ...t, retired: { at: retiredAt, reasons: reasonsById.get(topicId(t)) } } : t);
    if (retired.length > 0) {
      await updateJsonState(ops, AUTO_TOPICS_PATH, (cur) => {
        const list = Array.isArray(cur?.topics) ? cur.topics : [];
        return {
          ...(cur && typeof cur === 'object' ? cur : {}),
          version: 1,
          topics: list.map(markRetired),
        };
      });
      log.log(`前に足した題材のうち ${retired.length} 個が、いまの確かめに通らないため使わないことにしました（retired の印。消してはいません）`);
    }
    // 数える・選ぶのは retired でない題材だけ。候補と比べる・プロンプトに「すでにある題材」として渡すのは retired も含めた全部
    // （同じ id・同じ検索語は保存のときに足さないので、retired と重なる候補は確かめの段階で落とす）
    const autoMarked = autoAll.filter((t) => t && typeof t === 'object').map(markRetired);
    const autoTopics = autoMarked.filter((t) => !t.retired);
    // 数えるのは、今日選べる題材（季節の期間の外の題材は数えない。季節が来れば、また数える）
    unusedBefore = countUnusedTopics(existing, autoTopics, failures, date);
    if (!force && unusedBefore >= minUnused) {
      return done({
        status: 'skipped',
        reason: `まだ書いていない題材（今日選べるもの）が ${unusedBefore} 本あります（${minUnused} 本以上）。Claude は呼びません。`,
        calls,
        unusedBefore,
        unusedAfter: unusedBefore,
      });
    }
    if (!client) return done({ status: 'failed', reason: 'ANTHROPIC_API_KEY が設定されていません。', calls, unusedBefore });

    const staticTopics = topics;
    // 出力が上限（max_tokens）で止まったとき：途中までの答えは使わず（保存もしない）、候補の数を半分にして、同じ回のうちに1度だけ頼み直す。
    // 頼み直しは、maxCalls を使い切っていてもできる（記事を書く回の「1回だけ足す」でも頼み直せる。合わせて最大 maxCalls＋1 回）。
    // 考える分も出力に数えるので、候補が少ないほど出力は短い
    let retryWant = null;
    let retriedAfterMaxTokens = false;
    while (calls < maxCalls || retryWant !== null) {
      const unusedNow = unusedBefore + added.filter((t) => inSeason(t, date)).length;
      if (calls > 0 && retryWant === null && unusedNow >= minUnused) break;
      // 考える量のあるモデルの呼び出しは数分かかることがあるので、残りが4分を切ったら次の呼び出しを始めない（途中で打ち切ると、出た分だけ課金される）
      if (Date.now() + 240_000 > deadline) {
        errors.push('時間が足りないため、Claude をもう一度は呼びませんでした');
        break;
      }
      const want = retryWant ?? Math.max(CANDIDATES_MIN, Math.min(CANDIDATES_MAX, minUnused - unusedNow + 4));
      retryWant = null;
      calls += 1;
      try {
        const r = await askCandidates(client, {
          model,
          facts,
          want,
          date,
          existingPosts: existing,
          staticTopics,
          autoTopics: autoMarked,
          failures,
          accepted: added,
          signal: Number.isFinite(deadline) ? AbortSignal.timeout(Math.max(1000, deadline - Date.now())) : undefined,
        });
        usage.input_tokens += r.usage.input_tokens;
        usage.output_tokens += r.usage.output_tokens;
        candidatesCount += r.candidates.length;
        const s = screenCandidates(r.candidates, { facts, existingPosts: existing, autoTopics: [...autoMarked, ...added], now });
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
        if (e?.stopReason === 'max_tokens' && !retriedAfterMaxTokens) {
          retriedAfterMaxTokens = true;
          retryWant = Math.max(1, Math.floor(want / 2));
          const note = `出力が上限（max_tokens）で止まったため、途中までの答えは使わず、候補を ${retryWant} 個（半分）にして頼み直します`;
          errors.push(note);
          log.warn(note);
        }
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
    unusedAfter = countUnusedTopics(existing, [...autoTopics, ...added], failures, date);
    return done({
      status: 'added',
      reason: `題材を ${added.length} 個足しました（まだ書いていない題材のうち今日選べるもの ${unusedBefore} → ${unusedAfter} 本）。`,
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
    retiredCount: result.retired?.length ?? 0,
    acceptedTitles: (result.added ?? []).map((t) => t.title),
    ...(lines ? { log: lines } : {}),
  };
  const p = runPath(result.date, time, 'topics', result.status);
  await ops.create(p, JSON.stringify(body, null, 2), 'application/json').catch((e) => console.warn('[blog] 題材の記録を残せませんでした', e));
  return p;
}
