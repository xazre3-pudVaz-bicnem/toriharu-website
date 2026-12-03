/**
 * 日本時間の日付まわり。期間で出し入れするお知らせ（data/vouchers.ts・data/temporary-store.ts）で使う。
 * サーバーの時刻帯に左右されないよう、日付は必ず日本時間として扱う。
 */

export const DAY = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

/** 'YYYY-MM-DD' を、日本時間のその日の 0:00 として扱う */
export function jstStartOf(ymd: string) {
  return new Date(`${ymd}T00:00:00+09:00`).getTime();
}

/** 'YYYY-MM-DD' の日が終わる時刻（日本時間の翌日 0:00）。「この日を含む」期間の終わりに使う */
export function jstEndOf(ymd: string) {
  return jstStartOf(ymd) + DAY;
}

/** '2026-10-20' → '令和8年10月20日（火）'。year: false で年を省く */
export function jpDate(ymd: string, { year = true } = {}) {
  const [y, m, d] = ymd.split('-').map(Number);
  const w = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${year ? `令和${y - 2018}年` : ''}${m}月${d}日（${w}）`;
}
