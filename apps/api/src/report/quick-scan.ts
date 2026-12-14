import { adaptScore, evaluatedAreas, hasInsufficientEvidence, type Layer1Result, type SignalView } from '@arca/contracts';
import { ATTORNEYS_OUTSIDE_FLORIDA, WEBSITE_UNAVAILABLE, outsideBarState } from '@arca/scoring';
import { BRAND_STYLE, COLORS, LOGO_SVG, escape, isoDay, longDate } from './layout.js';

// The Quick Scan Report: the /score screen on one A4 page. Every sentence about the firm comes from adaptScore and
// signalsToCards, the same code the screen renders, so the PDF can never say more, or other, than the screen showed:
// the firm, the score and tier, the category labels, the signals and the sources. The page is self-contained: the
// fonts and the logo travel inside it (layout.ts), and nothing is fetched.


// What the report says in the place of the score when the firm website could not be read at all (WEBSITE_UNAVAILABLE): the
// /score notice in the third person (DN-12 §14). Low confidence, not high risk: no number, no tier, no manual review.
export const WEBSITE_UNREAD_NOTE = "We could not read the firm's website, so there is no public evidence to score. " +
  "A full assessment gives a score based on the firm's answers, marked as low confidence.";

/**
 * What the report says when some of the firm's attorneys are licensed outside Florida (flag ATTORNEYS_OUTSIDE_FLORIDA,
 * DN-12 §15): the Bar rules counted only the others. The count comes from the B3 rule's reason; without it the sentence
 * says the same without a number. /score says it in the second person (floridaOnlyNote in Arca-front lib/api/adapt.ts).
 */
export const FLORIDA_ONLY_NOTE = (count: { outside: number; total: number } | null) => count
  ? `Professional Standing covers Florida only. ${count.outside} of the firm's ${count.total} attorneys are licensed outside ` +
    'Florida, so they were not scored against the Florida Bar.'
  : 'Professional Standing covers Florida only. Attorneys licensed outside Florida were not scored against the Florida Bar.';

type PreScore = Pick<Layer1Result['preScore'], 'confidence' | 'categories' | 'flags'>;

// The thin-evidence rule and the count of evaluated areas are the ones /score uses, from @arca/contracts (views.ts).

/**
 * Why the report shows no number and no tier, or null when it shows them. An unreadable website comes first: there is no
 * public evidence at all, and the assessment scores the answers alone (DN-12 §14). Then thin evidence (§12). The front
 * draws the same two states (`notRated` in Arca-front lib/api/adapt.ts).
 */
export function scoreWithheld(preScore: PreScore): 'WEBSITE_UNAVAILABLE' | 'INSUFFICIENT_EVIDENCE' | null {
  if (preScore.flags.includes(WEBSITE_UNAVAILABLE)) return 'WEBSITE_UNAVAILABLE';
  return hasInsufficientEvidence(preScore) ? 'INSUFFICIENT_EVIDENCE' : null;
}

// The words /score shows in the place of the score, with the assessment named the way the footer names it.
function notRatedNote(evaluated: number) {
  return [evaluated === 0
    ? 'We could not evaluate any of the 4 areas from public sources, so we are not showing a score.'
    : `We could evaluate only ${evaluated} of 4 areas from public sources, so we are not showing a score.`,
  'A full assessment fills in what public sources cannot show.'].join(' ');
}

const SOURCE_NAMES = { website: 'Firm website', bar: 'Florida Bar' } as const;
// The sources that score. The review directory feeds only the context block, which names no source.
const SCORED_SOURCES = ['website', 'bar'] as const;

/** How a source answered, as the Sources section prints it beside the source's name. */
export function sourceState(source: Layer1Result['sources'][keyof Layer1Result['sources']]) {
  const searched = source.attorneysSearched ?? null;
  const found = source.attorneysFound ?? null;
  const coverage = searched && found !== null ? ` \u2014 ${found} of ${searched} attorneys matched` : '';
  // A directory that was skipped was never asked, so it was not unavailable. It is said the way /score says it ("We
  // could not look your firm up in the Florida Bar register."), whatever the reason: INSUFFICIENT_IDENTITY also covers a
  // firm that was identified but has no attorney names and no verified city, so "the firm could not be identified" would
  // be false.
  const state = source.status === 'ok' ? 'Complete' : source.status === 'partial' ? 'Partial'
    : source.status === 'skipped' ? 'Not searched; we could not look the firm up there' : 'Unavailable';
  return `${state}${coverage}`;
}

// The contract's source names in the short form of the pills, as /score shortens them (SOURCE_SHORT in Arca-front
// app/score/page.tsx), in the third person. The contract's value is never changed.
const SOURCE_SHORT: Record<string, string> = {
  'Website scan': 'Firm website', 'Florida Bar': 'Florida Bar', 'Lawyer review directory': 'Review directory',
};
const shortSource = (source: string) => SOURCE_SHORT[source] ?? source;

// The engine names its rules by source: W for the website (W9_A2 reads the website and checks it against the directory,
// so it counts as a website rule), as /score reads them.
const isWebsiteRule = (id: string) => id.startsWith('W');

/** A score as /score draws it: a whole number within its range (ScoreDial and the category rows in Arca-front). */
const whole = (score: number, max: number) => Math.min(max, Math.max(0, Math.round(score)));

const titleCase = (word: string) => word.charAt(0) + word.slice(1).toLowerCase();

// The ring around the score: the share of 100 it fills. Red only for the critical tier, as the design reserves it.
const RING = 2 * Math.PI * 41;
function dial(score: number, tier: string) {
  const color = tier === 'CRITICAL' ? COLORS.rojo : COLORS.cielo;
  return `<div class="dial">
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="41" fill="none" stroke="#FFFFFF" stroke-width="7"/>
      <circle cx="50" cy="50" r="41" fill="none" stroke="${color}" stroke-width="7" stroke-linecap="round"
        stroke-dasharray="${RING.toFixed(1)}" stroke-dashoffset="${(RING * (1 - score / 100)).toFixed(1)}" transform="rotate(-90 50 50)"/>
    </svg>
    <div class="disc"></div>
    <div class="n"><b>${score}</b><i>out of 100</i></div>
  </div>`;
}

const STYLE = `
.band{ display:flex; align-items:flex-end; justify-content:space-between; gap:8mm; padding-bottom:2mm; margin-bottom:4mm; border-bottom:1.1pt solid var(--oro); }
body{ font-size:9.6pt; line-height:1.4; }
table.doc{ width:100%; border-collapse:collapse; }
table.doc thead{ display:table-header-group; }
table.doc td{ padding:0; vertical-align:top; }
.band .logo{ width:21mm; height:auto; display:block; }
.band .who{ font-family:var(--display); font-weight:600; font-size:7.4pt; letter-spacing:.14em; text-transform:uppercase; color:var(--marino-80); text-align:right; padding-bottom:.4mm; }
.ident{ margin:0 0 3.4mm; }
.ident h1{ margin:0; font-family:var(--display); font-weight:700; font-size:19pt; line-height:1.1; letter-spacing:-.025em; }
.ident .sub{ margin:1.6mm 0 0; font-size:9.6pt; color:var(--marino-80); }
.ident .stamp{ margin:.9mm 0 0; font-family:var(--display); font-weight:600; font-size:7pt; letter-spacing:.16em; text-transform:uppercase; color:var(--marino-80); }
.standing{ display:flex; align-items:center; gap:7mm; padding:4.4mm 5.4mm; border-radius:3mm; background:var(--bruma); break-inside:avoid; }
.dial{ position:relative; flex:0 0 27mm; height:27mm; }
.dial .disc{ position:absolute; left:2.7mm; top:2.7mm; width:21.6mm; height:21.6mm; border-radius:50%; background:#FFFFFF; }
.dial svg{ position:absolute; inset:0; width:100%; height:100%; }
.dial .n{ position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; }
.dial .n b{ font-family:var(--display); font-weight:700; font-size:22pt; line-height:1; letter-spacing:-.04em; font-variant-numeric:tabular-nums; font-feature-settings:"tnum" 1; }
.dial .n i{ margin-top:1.1mm; font-family:var(--display); font-weight:600; font-style:normal; font-size:6.2pt; letter-spacing:.16em; text-transform:uppercase; color:var(--marino-80); }
.st-text{ flex:1 1 auto; min-width:0; }
.tier{ display:flex; align-items:center; gap:2.4mm; }
.tier .dot{ width:2.4mm; height:2.4mm; border-radius:50%; flex:0 0 auto; }
.tier h2{ margin:0; font-family:var(--display); font-weight:700; font-size:16pt; line-height:1.1; letter-spacing:-.025em; }
.st-text .lead{ margin:1.6mm 0 0; font-size:9.6pt; }
.st-text .conf{ margin:1.6mm 0 0; font-size:9.6pt; }
.st-text .conf b{ font-weight:700; }
.st-text .frame{ margin:2.4mm 0 0; padding-top:2.2mm; border-top:.6pt solid rgba(28,44,91,.16); font-size:8.8pt; line-height:1.5; color:var(--marino-80); }
.st-text .frame p{ margin:0; }
.st-text .frame p + p{ margin-top:1mm; }
h3.sec{ margin:3.4mm 0 1.8mm; padding-bottom:1.2mm; border-bottom:.6pt solid var(--marino-10); font-family:var(--display); font-weight:600; font-size:7.6pt; letter-spacing:.16em; text-transform:uppercase; color:var(--marino-80); display:flex; align-items:baseline; justify-content:space-between; gap:6mm; }
h3.sec span{ font-family:var(--body); font-weight:400; font-size:8pt; letter-spacing:0; text-transform:none; color:var(--marino-80); }
.cat{ padding:2mm 0; border-bottom:.6pt solid var(--marino-10); break-inside:avoid; }
.cat:first-of-type{ padding-top:1.4mm; }
.cat-head{ display:flex; align-items:center; gap:4mm; }
.cat-name{ flex:0 0 46mm; font-family:var(--display); font-weight:700; font-size:11pt; letter-spacing:-.015em; }
.pill{ flex:0 0 auto; padding:.9mm 2.4mm; border:.6pt solid var(--marino-20); border-radius:99mm; font-family:var(--display); font-weight:600; font-size:6.2pt; letter-spacing:.13em; text-transform:uppercase; color:var(--marino-80); white-space:nowrap; }
.state{ flex:0 0 auto; font-size:8pt; color:var(--marino-80); white-space:nowrap; }
.bar{ flex:1 1 auto; min-width:10mm; height:1.5mm; border-radius:99mm; background:var(--marino-10); overflow:hidden; }
.bar i{ display:block; height:1.5mm; border-radius:99mm; background:var(--cielo); }
.cat-num{ flex:0 0 auto; font-family:var(--display); font-weight:700; font-size:11pt; letter-spacing:-.02em; font-variant-numeric:tabular-nums; font-feature-settings:"tnum" 1; white-space:nowrap; text-align:right; min-width:15mm; }
.cat-num span{ font-weight:500; color:var(--marino-80); }
.sigs{ margin:1.8mm 0 0 50mm; padding:0; list-style:none; }
.sigs li{ display:flex; align-items:baseline; gap:2.6mm; padding:.35mm 0; }
.mk{ flex:0 0 auto; width:3mm; font-family:var(--display); font-weight:700; font-size:8.4pt; line-height:1.4; }
.mk.ok{ color:var(--verde); }
.mk svg{ width:2.6mm; height:2.6mm; display:block; transform:translateY(.35mm); }
.sigs li{ align-items:flex-start; }
.mk.gap{ color:var(--oro-oscuro); }
.sigs .t{ flex:1 1 auto; font-size:9.2pt; }
.sigs .src{ flex:0 0 auto; font-family:var(--display); font-weight:600; font-size:6.2pt; letter-spacing:.13em; text-transform:uppercase; color:var(--marino-80); white-space:nowrap; }
.empty{ margin:1.8mm 0 0 50mm; padding:2.2mm 3mm; border-radius:2mm; background:var(--bruma); font-size:9pt; color:var(--marino-80); }
.rep{ padding:3mm 5mm; border-radius:3mm; background:var(--bruma); break-inside:avoid; }
.rep ul{ margin:0; padding:0; list-style:none; }
.rep li{ padding:.5mm 0; font-size:9.2pt; display:flex; gap:2.6mm; align-items:baseline; }
.rep li::before{ content:"\\00B7"; flex:0 0 auto; width:2mm; color:var(--marino-80); font-weight:700; }
.rep p{ margin:0; font-size:9.2pt; color:var(--marino-80); }
.src-row{ display:flex; gap:4mm; align-items:baseline; padding:1.2mm 0; border-bottom:.6pt solid var(--marino-10); }
.src-row:last-of-type{ border-bottom:0; }
.src-row b{ flex:0 0 46mm; font-family:var(--display); font-weight:700; font-size:9.6pt; }
.src-row span{ flex:1 1 auto; font-size:9.2pt; color:var(--marino-80); }
.next{ font-size:9.4pt; line-height:1.55; margin:0; }
.closing{ break-inside:avoid; }
.legal{ margin-top:3.4mm; padding-top:2.2mm; border-top:.6pt solid var(--marino-10); display:flex; align-items:baseline; justify-content:space-between; gap:8mm; font-size:7.6pt; line-height:1.45; color:var(--marino-80); break-inside:avoid; }
.legal p{ margin:0; flex:1 1 auto; }
.legal .scan{ flex:0 0 auto; white-space:nowrap; font-family:var(--display); font-weight:600; letter-spacing:.06em; }
`;

// The scan day in Florida, where the firms are (layout.ts): the same day the report prints.
export function reportFilename(result: Layer1Result) {
  return `arca-quick-scan-${result.domain}-${isoDay(result.meta.completedAt)}.pdf`;
}

// The check mark is drawn, not typed: the brand fonts' latin subset has no U+2713, and the fallback that would print it
// depends on the fonts of the machine.
const CHECK = '<svg viewBox="0 0 10 10" aria-label="Positive"><path d="M1.6 5.3 4 7.6 8.4 2.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const EMPTY_CATEGORY = 'The scan could not confirm any individual signal in this category.';

export function renderQuickScanHtml(result: Layer1Result, status: 'COMPLETED' | 'PARTIAL') {
  const view = adaptScore(result, status);
  const date = longDate(result.meta.completedAt);
  const firm = view.firm.name ?? result.domain;
  const place = [view.firm.city, view.firm.state].filter(Boolean).join(', ');
  // When the firm name fell back to the domain, the title already is the domain: the line under it does not repeat it.
  const details = [...(firm === result.domain ? [] : [result.domain]), place, view.firm.practice].filter(Boolean) as string[];
  // signalsToCards already says the bar-record share is of the Florida attorneys when some are licensed elsewhere.
  const floridaOnly = result.preScore.flags.includes(ATTORNEYS_OUTSIDE_FLORIDA);
  const websiteUnread = view.evidence.kind === 'website_unavailable';

  // Each signal's id is the id of the rule behind it, so it goes under the category that lists that rule, as /score
  // groups them. A signal no category lists is still printed, after the categories, rather than dropped.
  const rules = (key: string) => result.preScore.categories[key as keyof Layer1Result['preScore']['categories']]
    ?.rules.map(rule => rule.id) ?? [];
  const owner = new Map<string, string>();
  for (const category of view.categories) for (const id of rules(category.key)) owner.set(id, category.key);
  const grouped = new Map<string, SignalView[]>();
  const orphans: SignalView[] = [];
  for (const signal of view.signals) {
    const key = owner.get(signal.id);
    if (key) grouped.set(key, [...(grouped.get(key) ?? []), signal]); else orphans.push(signal);
  }
  const signalList = (signals: SignalView[]) => `<ul class="sigs">${signals.map(signal =>
    `<li><span class="mk ${signal.positive ? 'ok' : 'gap'}">${signal.positive ? CHECK : '&minus;'}</span>` +
    `<span class="t">${escape(signal.label)}</span><span class="src">${escape(shortSource(signal.source))}</span></li>`).join('')}</ul>`;

  // The breakdown holds the scored categories only: Reputation has been context only since bank 4.0 (contracts 0.6.0),
  // and adaptScore marks it scored: false. It is printed apart, with no bar, no points and no source.
  const scored = view.categories.filter(category => category.scored);
  const context = view.categories.filter(category => !category.scored);
  const ledger = scored.map(category => {
    const signals = grouped.get(category.key) ?? [];
    const value = category.score === null ? null : whole(category.score, category.max);
    const caption = category.status === 'KNOWN' ? null : category.status === 'UNKNOWN' ? 'no evidence' : 'partial evidence';
    // A pill only when every signal of the category comes from one place, as /score shows it. With the website unread, a
    // category fed by the website alone says so; the others are empty for another reason and name no source.
    const sources = new Set(signals.map(signal => signal.source));
    const fromWebsite = rules(category.key).length > 0 && rules(category.key).every(isWebsiteRule);
    const pill = websiteUnread && fromWebsite && signals.length === 0 ? 'Site not reachable'
      : sources.size === 1 ? shortSource([...sources][0]!) : null;
    return `<div class="cat">
    <div class="cat-head">
      <div class="cat-name">${escape(category.label)}</div>
      ${pill ? `<div class="pill">${escape(pill)}</div>` : ''}
      ${caption ? `<div class="state">${caption}</div>` : ''}
      <div class="bar"><i style="width:${value === null ? 0 : ((value / category.max) * 100).toFixed(1)}%"></i></div>
      <div class="cat-num">${value ?? '\u2014'}<span>&thinsp;/&thinsp;${category.max}</span></div>
    </div>
    ${signals.length ? signalList(signals) : `<p class="empty">${EMPTY_CATEGORY}</p>`}
  </div>`;
  }).join('\n');

  // The notices /score gives about the evidence, under the score where the design frames it. With the website unread the
  // score block says why, so the generic notice about incomplete sources is not repeated. Nothing here names a decision
  // or a price.
  const withheld = scoreWithheld(result.preScore);
  const notes = [
    withheld === 'WEBSITE_UNAVAILABLE' ? null
      : view.evidence.kind !== 'complete' ? `Some sources did not answer in full${withheld ? '.' : ', so this score rests on partial evidence.'}` : null,
    view.decisionWithheld ? 'There is not enough public evidence yet for an underwriting decision.' : null,
    floridaOnly && withheld !== 'WEBSITE_UNAVAILABLE' ? FLORIDA_ONLY_NOTE(outsideBarState(result.preScore)) : null,
  ].filter(Boolean) as string[];
  const frame = notes.length ? `<div class="frame">${notes.map(note => `<p>${escape(note)}</p>`).join('')}</div>` : '';

  const standing = withheld === 'WEBSITE_UNAVAILABLE'
    // No number and no tier: with no public evidence a 0 and CRITICAL would read as a verdict. Low confidence instead.
    ? `<div class="st-text">
      <div class="tier"><h2>No score from public evidence</h2></div>
      <p class="lead">${escape(WEBSITE_UNREAD_NOTE)}</p>
      <p class="conf"><b>Confidence: low.</b></p>${frame}
    </div>`
    : withheld || view.score === null
    // No number and no tier: on this little evidence they would read as a judgement of the firm.
    ? `<div class="st-text">
      <div class="tier"><h2>Not enough evidence to rate</h2></div>
      <p class="lead">${escape(notRatedNote(evaluatedAreas(result.preScore)))}</p>${frame}
    </div>`
    : `${dial(whole(view.score, 100), view.tier)}
    <div class="st-text">
      <div class="tier"><span class="dot" style="background:${view.tier === 'CRITICAL' ? COLORS.rojo : COLORS.cielo}"></span><h2>${escape(titleCase(view.tier))}</h2></div>
      <p class="conf"><b>Confidence: ${escape(view.confidence.toLowerCase())}.</b></p>${frame}
    </div>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Arca Quick Scan Report: ${escape(firm)}</title>
<style>${BRAND_STYLE}${STYLE}</style></head>
<body>
<table class="doc">
<thead><tr><td>
  <div class="band">${LOGO_SVG}<div class="who">${escape(firm)} &middot; Quick Scan Report</div></div>
</td></tr></thead>
<tbody><tr><td>

<section class="ident">
  <h1>${escape(firm)}</h1>
  ${details.length ? `<p class="sub">${details.map(escape).join(' &middot; ')}</p>` : ''}
  <p class="stamp">Scanned ${escape(date)}</p>
</section>

<section class="standing">
  ${standing}
</section>

<h3 class="sec">Score breakdown <span>Scored against each category&rsquo;s ceiling</span></h3>
${ledger}
${orphans.length ? signalList(orphans) : ''}

${context.map(category => {
    const labels = (grouped.get(category.key) ?? []).map(signal => signal.label);
    return `<h3 class="sec">${escape(category.label)} <span>Context only &mdash; not scored</span></h3>
<div class="rep">${labels.length ? `<ul>${labels.map(label => `<li>${escape(label)}</li>`).join('')}</ul>` : `<p>${EMPTY_CATEGORY}</p>`}</div>`;
  }).join('\n')}

<h3 class="sec">Sources</h3>
${SCORED_SOURCES.map(name => `<div class="src-row"><b>${SOURCE_NAMES[name]}</b><span>${escape(sourceState(result.sources[name]))}</span></div>`).join('\n')}

<div class="closing">
<h3 class="sec">What a full assessment adds</h3>
<p class="next">Public sources show what a firm publishes, not how it works. The questionnaire captures what they cannot: which tools the team uses and for what, how AI-assisted work is reviewed before it leaves the firm, and the controls already in place. Where governance carries no public evidence, that is where the score moves most.</p>

<div class="legal">
  <p>A first reading based only on public information observed on ${escape(date)} &mdash; not a coverage, pricing or underwriting decision. Figures are the values the scan returned on that date.</p>
  <span class="scan">Scan ${escape(result.scanId)}</span>
</div>
</div>

</td></tr></tbody>
</table>
</body></html>`;
}
