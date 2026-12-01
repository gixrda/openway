import { MotionConfig, useReducedMotion, type Variants } from 'motion/react';
import * as minimal from 'motion/react-m';
import type { ReactNode } from 'react';
import { Icon } from '../components/Icon.tsx';
import { useCopy } from './copy.ts';

// Piccole interfacce costruite con lo stesso vocabolario dell'app (marker, verdetto, stati, dettatura).
// Sono illustrazioni: testi e stati sono quelli reali dell'app, l'esempio di percorso è via Roma.

const list: Variants = { hidden: {}, shown: { transition: { staggerChildren: 0.09, delayChildren: 0.15 } } };
const item: Variants = {
  hidden: { opacity: 0, y: 14, filter: 'blur(6px)' },
  shown: { opacity: 1, y: 0, filter: 'blur(0px)', transition: { type: 'spring', stiffness: 260, damping: 24 } },
};
const view = { once: true, amount: 0.25 } as const;

// Con "riduci movimento" le interfacce partono già complete: nessun contenuto deve dipendere da un'animazione.
function useReveal() {
  const reduce = useReducedMotion();
  return reduce ? { initial: false as const, animate: 'shown' } : { initial: 'hidden', whileInView: 'shown', viewport: view };
}

function ExploreUi() {
  const ui = useCopy().features.ui;
  const marks: Record<string, ReactNode> = {
    known: <span className="mk mk--known mk--inline" />,
    report: <span className="pin-mini">?</span>,
    possible: <span className="mk mk--possible mk--inline" />,
    positive: <span className="mk mk--positive mk--inline" />,
    info: <span className="mk mk--info mk--inline" />,
    place: <span className="mk mk--place mk--inline" />,
  };
  return (
    <minimal.ul className="ow-mini-chips" variants={list} {...useReveal()}>
      {ui.layers.map((l) => (
        <minimal.li key={l.label} variants={item} whileHover={{ y: -3, scale: 1.03 }} transition={{ type: 'spring', stiffness: 400, damping: 22 }}>
          {marks[l.mark]}{l.label}
        </minimal.li>
      ))}
    </minimal.ul>
  );
}

function ReportUi() {
  const ui = useCopy().features.ui;
  return (
    <minimal.div className="ow-mini-card" variants={list} {...useReveal()}>
      <minimal.p variants={item} className="ow-mini-quote">{ui.report.text}</minimal.p>
      <minimal.p variants={item} className="ow-mini-label">{ui.report.understood}</minimal.p>
      <minimal.p variants={item} className="ow-mini-strong"><Icon name="barrier" size={16} />{ui.report.category}</minimal.p>
      <minimal.p variants={item} className="ow-mini-label">{ui.report.question}</minimal.p>
      <minimal.div variants={item} className="ow-mini-choice">
        <span>{ui.report.yes}</span><span className="is-on">{ui.report.no}</span>
      </minimal.div>
      <minimal.p variants={item} className="ow-mini-status"><span className="pin-mini">?</span>{ui.report.status}</minimal.p>
    </minimal.div>
  );
}

function RouteUi() {
  const ui = useCopy().features.ui;
  return (
    <minimal.div className="ow-mini-card" variants={list} {...useReveal()}>
      <minimal.p variants={item} className="ow-mini-verdict"><Icon name="warning" size={18} />{ui.route.verdict}</minimal.p>
      <minimal.ol className="ow-mini-alerts" variants={list}>
        {ui.route.alerts.map((a, i) => (
          <minimal.li key={i} variants={item}><span className="route-num">{i + 1}</span>{a}</minimal.li>
        ))}
      </minimal.ol>
      <minimal.p variants={item} className="ow-mini-note">{ui.route.note}</minimal.p>
    </minimal.div>
  );
}

function VoiceUi() {
  const ui = useCopy().features.ui;
  return (
    <minimal.div className="ow-mini-voice" variants={list} {...useReveal()}>
      <minimal.span variants={item} className="ow-mini-mic">
        <span className="ow-mini-mic__ring" /><Icon name="mic" size={18} />{ui.voice.button}
      </minimal.span>
      <minimal.p variants={item} className="ow-mini-bubble">{ui.voice.said}</minimal.p>
      <minimal.p variants={item} className="ow-mini-bubble is-app"><Icon name="search" size={16} />{ui.voice.searched}</minimal.p>
    </minimal.div>
  );
}

const UIS: Record<string, () => ReactNode> = { esplora: ExploreUi, segnala: ReportUi, naviga: RouteUi, voce: VoiceUi };

export function FeatureBento() {
  const f = useCopy().features;
  return (
    <section id="come-funziona" className="ow-section ow-features" aria-labelledby="ow-features-title">
      <MotionConfig reducedMotion="user">
        <div className="ow-container">
          <header className="ow-features__head">
            <h2 id="ow-features-title" className="ow-h1" data-reveal>{f.title}</h2>
            <p className="ow-lead" data-reveal>{f.lead}</p>
          </header>
          <div className="ow-bento">
            {f.items.map((it) => {
              const Ui = UIS[it.id];
              return (
                <minimal.article key={it.id} id={it.id} className={`ow-bento__card ow-bento__card--${it.id}`} aria-labelledby={`${it.id}-title`}
                  whileHover={{ y: -6 }} transition={{ type: 'spring', stiffness: 300, damping: 24 }}>
                  <div className="ow-bento__text">
                    <h3 id={`${it.id}-title`} className="ow-h3">{it.title}</h3>
                    <p>{it.text}</p>
                  </div>
                  <div className="ow-bento__ui" aria-hidden="true"><Ui /></div>
                </minimal.article>
              );
            })}
          </div>
          <p className="ow-caption ow-bento__caption">{f.uiNote}</p>
        </div>
      </MotionConfig>
    </section>
  );
}
