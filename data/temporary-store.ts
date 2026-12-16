import { shop } from '@/data/shop';
import { jpDate, jstEndOf, jstStartOf } from '@/lib/jst';

/**
 * 仮店舗での営業のお知らせ。
 *
 * 2026年12月3日に店舗から届いた案内による：
 *   「仮店舗での営業のお知らせお願い致します。住所は和歌山市駿河町2です。
 *     年内は通常通り今の場所で営業して、1月中旬仮店舗が完成でき次第営業再開致します。
 *     その際はホームページ又はInstagramでお知らせ致します。」
 * 2026年12月16日に届いた案内による：
 *   「2027年夏頃新店舗が完成次第、今営業している和歌山市南大工町20（フォルテワジマさんの西隣）に
 *     戻ってくる事ホームページにお願い致します」
 *   → どの時期のお知らせにも「2027年夏ごろ、新しい店舗が完成しだい南大工町に戻る」を添える
 *     （本文の最後の行と、よくあるご質問の答え）。returnExpectedThrough を過ぎたら「夏ごろ」を外す
 *
 * ── 出る場所 ──────────────────────────────
 *  - すべてのページの最上部の細い帯（スクロールすると隠れる）
 *  - トップのお知らせ（ヒーローのすぐ下）と、店舗・アクセスの最初（#temporary-store）。
 *    仮店舗の場所の略図付き（components/sections/TemporaryStoreMap.tsx。2026年12月7日に届いた案内図による）
 *  - 住所を載せているところの注記（店舗情報・フッター・スマホのメニュー）
 *  - よくあるご質問の先頭（FAQPage の構造化データにも同じ内容）
 *
 * ── 文言は日付で自動的に切り替わります ──────────────
 *  1. 年内（currentStoreThrough まで）
 *     「年内は南大工町の店舗で営業し、1月中旬からは仮店舗で営業する予定です」
 *  2. 年明けから営業再開まで
 *     「ただいまお休みをいただいています。1月中旬、仮店舗が完成しだい営業を再開いたします」
 *     expectedThrough を過ぎても reopensOn が空なら、「1月中旬」を外して「完成しだい」だけにする
 *  3. 営業再開日から
 *     「令和9年1月〇日（〇）から、仮店舗で営業しています」
 *
 * ── 営業再開の日にちが決まったら ──────────────────
 * reopensOn に 'YYYY-MM-DD' を入れるだけで、すべての場所が「1月〇日（〇）から」に変わります。
 *
 * ── 南大工町に戻ったら ─────────────────────────
 * 戻った日の前日を noticeThrough に入れて、このお知らせを終えます（住所は南大工町20のままなので、
 * 仮店舗のあいだに data/shop.ts などを仮店舗に直していたら、元に戻します）。
 *
 * このファイルが受け持つのは「お知らせ」だけで、住所そのものは切り替えません。
 * 仮店舗で営業を始めたら、data/shop.ts（住所・目印・地図）、verified-facts.json、
 * 各ページの「南大工町」の記述を、店舗に確認した仮店舗の情報に合わせて直してください。
 *
 * 期間の決まった情報なので、data/verified-facts.json の facts には入れません
 * （ブログ記事に書かれると、終わったあとも記事に残ってしまうため）。
 * ───────────────────────────────────────────
 */

type TemporaryStore = {
  /** 仮店舗の住所。店舗から聞いたまま（郵便番号は聞いていないので書かない） */
  address: string;
  /** 今の店舗で営業するのは「年内」。この日（日本時間）を含む */
  currentStoreThrough: string;
  /** 営業再開の目安。店舗の案内のまま */
  expected: string;
  /** 目安の最後の日（中旬＝20日まで）。過ぎても reopensOn が空なら、目安を外して「完成しだい」とだけ書く */
  expectedThrough: string;
  /** 仮店舗で営業を再開する日（日本時間・YYYY-MM-DD）。店舗から日にちを聞いたら入れる */
  reopensOn: string | null;
  /**
   * 営業を再開したあと、このお知らせを出しておく最後の日（この日を含む）。null なら出し続ける。
   * 再開前（休業中）は、この日を過ぎても消えない。
   */
  noticeThrough: string | null;
  /** 新しい店舗が完成して、南大工町（今と同じ住所）に戻る時期の目安。店舗の案内のまま */
  returnExpected: string;
  /** 戻る目安の最後の日。過ぎたら目安を外して「新しい店舗の完成後」とだけ書く */
  returnExpectedThrough: string;
};

export const temporaryStore: TemporaryStore = {
  address: '和歌山市駿河町2',
  currentStoreThrough: '2026-12-31',
  expected: '1月中旬',
  expectedThrough: '2027-01-20',
  reopensOn: null,
  noticeThrough: null,
  returnExpected: '2027年夏ごろ',
  returnExpectedThrough: '2027-09-30',
};

export type TemporaryStoreStep = {
  /** 「年内」「1月中旬」「1月15日（金）から」「2027年夏ごろ」 */
  when: string;
  /** 日にちが決まっているときの <time dateTime>（YYYY-MM-DD） */
  dateTime?: string;
  text: string;
  /** 補足（その時期の店の住所など） */
  note?: string;
};

export type TemporaryStoreNotice = {
  /** before: 年内（今の店で営業中）／closed: 年明けから再開まで／open: 仮店舗で営業中 */
  phase: 'before' | 'closed' | 'open';
  title: string;
  /** 仮店舗の住所 */
  address: string;
  /** トップと店舗・アクセスのお知らせに付ける id */
  anchor: string;
  /** お知らせの本文へのリンク（ヘッダーの帯・住所の注記から） */
  href: string;
  /** お知らせの本文に並べる「いつ・どうなる」 */
  steps: TemporaryStoreStep[];
  /** 1〜2文の要約（PCのヘッダーの帯・住所の注記） */
  summary: string;
  /** スマホのヘッダーの帯に入る長さの要約 */
  short: string;
  /** よくあるご質問に出す問いと答え */
  faq: { q: string; a: string };
  /** 本文の最後に添える文 */
  followUp: string[];
  /** 略図（components/sections/TemporaryStoreMap.tsx）での今の店舗の呼び方 */
  currentStoreLabel: string;
};

const ANCHOR = 'temporary-store';
const TITLE = '仮店舗での営業のお知らせ';
const FAQ_Q = '仮店舗での営業について教えてください。';
const ANNOUNCE = '営業再開の日にちは、このホームページまたはInstagramでお知らせいたします。';
const APOLOGY = 'ご不便をおかけしますが、どうぞよろしくお願いいたします。';
/** 年明けからの、略図での今の店舗の呼び方（年内は「現店舗」） */
const PAST_STORE = 'これまでの店舗';

/**
 * いま出すお知らせと、その文言。出さない時期なら null。
 * 日付で文言が変わるので、必ず描画のたびに呼ぶこと（モジュールの最上位で結果を持っておかない）。
 */
export function temporaryStoreNotice(now: Date = new Date()): TemporaryStoreNotice | null {
  const t = now.getTime();
  const {
    address,
    currentStoreThrough,
    expected,
    expectedThrough,
    reopensOn,
    noticeThrough,
    returnExpected,
    returnExpectedThrough,
  } = temporaryStore;
  const town = shop.address.town;
  const place = `仮店舗（${address}）`;
  const base = { title: TITLE, address, anchor: ANCHOR, href: `/access#${ANCHOR}` };

  // 新しい店舗が完成したら、南大工町の同じ住所に戻る（どの時期にも添える）
  const home = `${shop.address.city}${shop.address.street}（${shop.landmark}）`;
  /** 戻る時期の目安。目安の時期を過ぎたら出さない */
  const returnSoon = t < jstEndOf(returnExpectedThrough) ? returnExpected : null;
  /** 本文の行。年内は「今の場所」で足りる。年明けからは住所を添える */
  const returnStep = (stillHere: boolean): TemporaryStoreStep => ({
    when: returnSoon ?? '新しい店舗の完成後',
    text: `${returnSoon !== null ? '新しい店舗が完成しだい、' : ''}${town}の${stillHere ? '今の場所' : '元の場所'}に戻って営業いたします。`,
    ...(stillHere ? {} : { note: home }),
  });
  const returnFaq = `${returnSoon !== null ? `${returnSoon}、` : ''}新しい店舗が完成しだい、${home}に戻って営業いたします。`;

  // 3. 仮店舗で営業を再開したあと
  if (reopensOn !== null && t >= jstStartOf(reopensOn)) {
    if (noticeThrough !== null && t >= jstEndOf(noticeThrough)) return null;
    // 長く出しておくこともあるので、文章には年も付ける（本文の「いつ」の欄は幅が狭いので年を省く）
    const date = jpDate(reopensOn);
    const summary = `${date}から、${place}で営業しています。`;
    return {
      ...base,
      phase: 'open',
      steps: [
        {
          when: `${jpDate(reopensOn, { year: false })}から`,
          dateTime: reopensOn,
          text: '仮店舗で営業しています。',
        },
        returnStep(false),
      ],
      summary,
      short: '仮店舗で営業しています',
      faq: { q: FAQ_Q, a: summary + returnFaq },
      followUp: [],
      currentStoreLabel: PAST_STORE,
    };
  }

  /** 決まった再開日（年は省く） */
  const date = reopensOn !== null ? jpDate(reopensOn, { year: false }) : null;
  /** 再開の目安。日にちが決まっておらず、まだ目安の時期のうちだけ出す */
  const soon = date === null && t < jstEndOf(expectedThrough) ? expected : null;

  const reopenStep: TemporaryStoreStep =
    reopensOn !== null && date !== null
      ? { when: `${date}から`, dateTime: reopensOn, text: '仮店舗で営業を再開いたします。' }
      : soon !== null
        ? { when: soon, text: '仮店舗が完成しだい、そちらで営業を再開いたします。' }
        : { when: '仮店舗の完成後', text: 'そちらで営業を再開いたします。' };
  const followUp = date !== null ? [APOLOGY] : [ANNOUNCE, APOLOGY];

  // 1. 年内（今の店舗で営業している間）
  if (t < jstEndOf(currentStoreThrough)) {
    return {
      ...base,
      phase: 'before',
      steps: [
        {
          when: '年内',
          text: `これまでどおり、${town}の店舗で営業いたします。`,
          note: `${shop.address.city}${shop.address.street}（${shop.landmark}）`,
        },
        reopenStep,
        returnStep(true),
      ],
      summary:
        date !== null
          ? `年内は${town}の店舗で営業し、${date}からは${place}で営業いたします。`
          : `年内は${town}の店舗で営業し、${soon ?? '年明け'}からは${place}で営業する予定です。`,
      short: date !== null ? `${date}から仮店舗で営業` : `${soon ?? '年明け'}から仮店舗で営業予定`,
      faq: {
        q: FAQ_Q,
        a:
          `年内は、これまでどおり${town}の店舗（${shop.landmark}）で営業いたします。` +
          (date !== null
            ? `${date}からは、${place}で営業を再開いたします。`
            : `${soon !== null ? `${soon}に` : ''}${place}が完成しだい、そちらで営業を再開いたします。${ANNOUNCE}`) +
          returnFaq,
      },
      followUp,
      currentStoreLabel: '現店舗',
    };
  }

  // 2. 年明けから、仮店舗で営業を再開するまで
  const reopen =
    date !== null
      ? `${date}から、${place}で営業を再開いたします。`
      : `${soon !== null ? `${soon}、` : ''}${place}が完成しだい、営業を再開いたします。`;
  return {
    ...base,
    phase: 'closed',
    steps: [{ when: 'ただいま', text: 'お休みをいただいています。' }, reopenStep, returnStep(false)],
    summary: `ただいまお休みをいただいています。${reopen}`,
    // スマホの帯は幅 360px でも切れない長さに（全角15字ほど）
    short: date !== null ? `${date}から仮店舗で再開` : '仮店舗の完成までお休みします',
    faq: {
      q: FAQ_Q,
      a: `ただいまお休みをいただいています。${reopen}${date !== null ? '' : ANNOUNCE}${returnFaq}`,
    },
    followUp,
    currentStoreLabel: PAST_STORE,
  };
}
