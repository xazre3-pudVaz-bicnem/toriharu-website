import { shop } from '@/data/shop';

type Props = {
  /** 地図での今の店舗の呼び方（年内は「現店舗」。data/temporary-store.ts で日付に合わせて決める） */
  currentStoreLabel: string;
  /** 仮店舗の住所（読み上げ用の説明に入れる） */
  address: string;
  className?: string;
};

/**
 * 仮店舗の場所の略図。
 *
 * 2026年12月7日に店舗から届いた案内図（「仮店舗のご案内」）をもとに、サイトの色で描き直したもの。
 * 案内図の下にあった「掲載前に現地・店舗位置をご確認ください」は作った人向けの注意書きなので載せない。
 *
 * 座標の 1 は約 1 メートル。原点は今の店舗の真ん中で、x は東、y は南が正（上が北）。
 * 道の位置と、フォルテワジマ・紀陽銀行本店・今の店舗の位置と形は、OpenStreetMap のデータに
 * 合わせてある（国土地理院の住所検索でも、町の並びが合うことを確かめた）。
 *  - 仮店舗の位置は、店舗の案内図のとおり（駿河町の通りの北側の街区の、西の端）。
 *    地図のデータでは番地までは確かめられないので、違っていたら TEMP_STORE を直す
 *  - 案内図にあった「フォルテワジマ第1駐車場」「サーパス本町通り」は、地図のデータで
 *    場所を確かめられなかったので載せていない
 *  - 案内図の「本町商店街」は、地図のデータの通りの名前「本町通り」にした
 * OpenStreetMap のデータを使っているので、出典（© OpenStreetMap contributors）を必ず添える。
 */

/** 表示する範囲（x, y, 幅, 高さ） */
const VIEW = [-125, -56, 230, 166] as const;

/** 街区（道と道のあいだ）。[西, 東, 北, 南] */
const BLOCKS: [number, number, number, number][] = [
  // 西の通りより西
  [-125, -118.5, -56, -30.5],
  [-125, -118.5, -23.5, 8.5],
  [-125, -118.5, 15.5, 46.5],
  [-125, -118.5, 53.5, 83.5],
  [-125, -118.5, 90.5, 110],
  // 西の通り〜南大工町の通り
  [-111.5, -17.5, -56, -30.5],
  [-111.5, -17.5, -23.5, 8.5],
  [-111.5, -17.5, 15.5, 46.5],
  [-111.5, -17.5, 53.5, 83.5],
  [-111.5, -17.5, 90.5, 110],
  // 南大工町の通り〜本町通り
  [-10.5, 52, -56, 8.5],
  [-10.5, 52, 15.5, 83.5],
  [-10.5, 52, 90.5, 110],
  // 本町通りより東
  [64, 105, -56, 8.5],
  [64, 105, 15.5, 110],
];

const FORTE_WAJIMA = '-6.3,-49 -6.3,-15.1 4.5,-15.1 4.5,5.5 45.5,5.5 51.7,0.5 51.7,-52.5 -2.2,-52.5';
/** 紀陽銀行本店は、表示する範囲の東の端（x=105）で切る。範囲の外にある南東の出っ張りは描かない */
const KIYO_BANK = '67.2,29.6 67.5,92 105,91.7 105,28.8';
/** 今の店舗。実際の間口（約5.4m）より少し太くして、見つけやすくしている */
const CURRENT_STORE = { x: -4, y: -7.5, width: 8, height: 15 };
/** 仮店舗（店舗の案内図のとおりの位置） */
const TEMP_STORE = { x: -108, y: 62, width: 14, height: 12 };

/** 道の名前など、街区や道に重なる文字。下地と同じ色で縁取りして読みやすくする */
const HALO = { className: 'fill-sumi/75 stroke-washi', strokeWidth: 2.4, strokeLinejoin: 'round', paintOrder: 'stroke' } as const;

export default function TemporaryStoreMap({ currentStoreLabel, address, className = '' }: Props) {
  // 今の店舗の札の幅。文字数に合わせる（文字の大きさ 8.5 ＋字間 0.1em、左右の余白）
  const labelWidth = Math.round(currentStoreLabel.length * 8.5 * 1.1 + 7);
  const half = labelWidth / 2;
  const tempCenter = TEMP_STORE.x + TEMP_STORE.width / 2;
  const description =
    `仮店舗の場所を示した略図。仮店舗（${address}）は、${currentStoreLabel}` +
    `（${shop.address.town}、${shop.landmark}）から見て南西、万町の通りを渡った先にあります。`;

  return (
    <figure className={className}>
      <svg
        role="img"
        aria-label={description}
        viewBox={VIEW.join(' ')}
        width={VIEW[2]}
        height={VIEW[3]}
        className="block h-auto w-full border border-sumi/15 bg-washi"
      >
        {BLOCKS.map(([w, e, n, s]) => (
          <rect key={`${w},${n}`} x={w} y={n} width={e - w} height={s - n} className="fill-sumi/6" />
        ))}

        {/* 目印の建物 */}
        <polygon points={FORTE_WAJIMA} className="fill-sumi/14" />
        <polygon points={KIYO_BANK} className="fill-sumi/14" />
        <g className="fill-sumi/75" fontSize={7.5} textAnchor="middle" dominantBaseline="central">
          <text x={23} y={-36} letterSpacing="0.04em">
            フォルテワジマ
          </text>
          <text x={86} y={54} letterSpacing="0.1em">
            紀陽銀行
          </text>
          <text x={86} y={64.5} letterSpacing="0.1em">
            本店
          </text>
        </g>

        {/* 道の名前（本町通りは縦に並べる。SVG の縦書きは端末によって崩れるので、1字ずつ置く） */}
        <g fontSize={7.5} textAnchor="middle" dominantBaseline="central">
          <text x={58} {...HALO}>
            {[...'本町通り'].map((c, i) => (
              <tspan key={i} x={58} y={30 + i * 9}>
                {c}
              </tspan>
            ))}
          </text>
          <text x={-64} y={12} letterSpacing="0.2em" {...HALO}>
            万町
          </text>
          <text x={-64} y={87} letterSpacing="0.2em" {...HALO}>
            駿河町
          </text>
        </g>

        {/* 北 */}
        <g className="fill-sumi/75">
          <text x={95} y={-49} fontSize={7.5} textAnchor="middle" dominantBaseline="central">
            N
          </text>
          <path d="M92 -38 L95 -44 L98 -38 Z" />
          <path d="M95 -38 V -27" className="stroke-sumi/75" strokeWidth={0.8} />
        </g>

        {/* 今の店舗 */}
        <rect {...CURRENT_STORE} className="fill-sumi" />
        <path
          d={`M${-half} -27 H${half} V-13 H2.5 L0 -9 L-2.5 -13 H${-half} Z`}
          className="fill-sumi"
        />
        <text
          x={0}
          y={-20}
          fontSize={8.5}
          fontWeight={700}
          letterSpacing="0.1em"
          textAnchor="middle"
          dominantBaseline="central"
          className="fill-kinari"
        >
          {currentStoreLabel}
        </text>

        {/* 仮店舗 */}
        <rect
          x={TEMP_STORE.x - 3}
          y={TEMP_STORE.y - 3}
          width={TEMP_STORE.width + 6}
          height={TEMP_STORE.height + 6}
          fill="none"
          className="stroke-tan"
          strokeWidth={0.8}
        />
        <rect {...TEMP_STORE} className="fill-tan" />
        <path
          d={`M${tempCenter - 20} 39.5 H${tempCenter + 20} V55.5 H${tempCenter + 3} L${tempCenter} 60.5 L${tempCenter - 3} 55.5 H${tempCenter - 20} Z`}
          className="fill-tan"
        />
        <text
          x={tempCenter}
          y={47.5}
          fontSize={10}
          textAnchor="middle"
          dominantBaseline="central"
          className="display fill-kinari"
        >
          仮店舗
        </text>
      </svg>

      <figcaption className="mt-3 text-pretty text-[0.78rem] leading-[1.9] opacity-75">
        仮店舗の場所（略図）。建物の形や大きさは、実際とは異なります。
        <span className="block text-[0.7rem]">
          地図データ ©{' '}
          <a
            href="https://www.openstreetmap.org/copyright"
            target="_blank"
            rel="noopener noreferrer"
            className="underline decoration-1 underline-offset-[0.28em]"
          >
            OpenStreetMap
          </a>{' '}
          contributors
        </span>
      </figcaption>
    </figure>
  );
}
