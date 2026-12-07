import Link from 'next/link';
import Reveal from '@/components/ui/Reveal';
import SectionLabel from '@/components/ui/SectionLabel';
import TemporaryStoreMap from '@/components/sections/TemporaryStoreMap';
import { shop } from '@/data/shop';
import { temporaryStoreNotice } from '@/data/temporary-store';

type Props = {
  /**
   * 置き場所。'access'（店舗・アクセス）では「店舗・アクセス」へのリンクを出さず、
   * 次の店舗情報（和紙色）との境目に罫線が重ならないよう、下にも余白を取る。
   */
  placement?: 'home' | 'access';
};

/**
 * 仮店舗での営業のお知らせ（data/temporary-store.ts）。トップのヒーローのすぐ下と、
 * 店舗・アクセスの最初に置く。ヘッダーの帯や住所の注記は、店舗・アクセスのこれにリンクしている。
 * 文言は日付で切り替わり、出さない時期には何も出さない。
 */
export default function TemporaryStoreNotice({ placement = 'home' }: Props) {
  const notice = temporaryStoreNotice();
  if (!notice) return null;

  const titleId = `${notice.anchor}-title`;

  return (
    <section
      id={notice.anchor}
      aria-labelledby={titleId}
      className={`washi-grain relative scroll-mt-16 bg-kinari px-5 pt-14 md:scroll-mt-20 md:px-10 md:pt-20 ${
        placement === 'access' ? 'pb-14 md:pb-20' : ''
      }`}
    >
      <div className="mx-auto grid max-w-[92rem] gap-10 border-y border-sumi/15 py-12 md:py-16 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] lg:gap-20">
        {/* 左は「どこで」（住所と略図）。右の「いつ」より長くなるので、右の方を sticky にする */}
        <Reveal>
          <SectionLabel en="NOTICE" className="text-tan" />
          <h2
            id={titleId}
            className="display mt-7 break-keep text-[clamp(1.5rem,5.6vw,2.5rem)] leading-[1.55] tracking-[0.08em]"
          >
            仮店舗での
            <wbr />
            営業のお知らせ
          </h2>

          {/* いちばん覚えてほしいのは、仮店舗の場所 */}
          <dl className="mt-8">
            <dt className="text-[0.74rem] tracking-[0.16em] opacity-75">仮店舗</dt>
            <dd className="display mt-2 text-[clamp(1.35rem,5.2vw,2rem)] tracking-[0.08em] text-tan">
              {notice.address}
            </dd>
          </dl>

          <TemporaryStoreMap
            currentStoreLabel={notice.currentStoreLabel}
            address={notice.address}
            className="mt-8 max-w-[30rem]"
          />
        </Reveal>

        <Reveal delay={120} className="lg:sticky lg:top-28 lg:self-start">
          <dl className="border-t border-sumi/15">
            {notice.steps.map((step) => (
              <div
                key={step.when}
                className="grid gap-2 border-b border-sumi/12 py-6 sm:grid-cols-[11rem_1fr] sm:gap-8 md:py-7"
              >
                <dt className="display text-[1.05rem] tracking-[0.08em]">
                  {step.dateTime ? <time dateTime={step.dateTime}>{step.when}</time> : step.when}
                </dt>
                <dd className="text-pretty text-[0.94rem] leading-[2]">
                  {step.text}
                  {step.note && (
                    <span className="mt-1 block text-[0.82rem] leading-[1.9] opacity-75">{step.note}</span>
                  )}
                </dd>
              </div>
            ))}
          </dl>

          {notice.followUp.length > 0 && (
            <div className="mt-7 max-w-[36rem] space-y-2 text-pretty text-[0.9rem] leading-[2.05]">
              {notice.followUp.map((line) => (
                <p key={line}>{line}</p>
              ))}
            </div>
          )}

          <div className="mt-8 flex flex-wrap gap-x-10 gap-y-4">
            <a
              href={shop.instagram}
              target="_blank"
              rel="noopener noreferrer"
              className="rule-link text-tan"
              aria-label={`Instagram ${shop.instagramHandle} を開く（外部サイト）`}
            >
              Instagram {shop.instagramHandle}
            </a>
            {placement === 'home' && (
              <Link href="/access" className="rule-link text-tan">
                店舗・アクセス
              </Link>
            )}
          </div>
        </Reveal>
      </div>
    </section>
  );
}
