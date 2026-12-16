// The dashboard's ABLE band and tab strip, for the pages built outside index.html (methodology.html,
// findings.html). One copy: the look follows index.html's .header-bar and .tab-nav rules, and the tabs
// are index.html's, in its order; each opens its tab there via the hash index.html already reads
// (parseHash / VALID_TABS). The page needs --navy, --border and --text defined.
import { esc } from '../md-lite.mjs';

const ABLE_TABS = [['Leaderboard', 'index.html'], ['Most anthropomorphic replies', 'index.html#redflags'],
  ['Least anthropomorphic replies', 'index.html#greenflags'], ['Conversations', 'index.html#conversations'],
  ['How ABLE works', 'index.html#howitworks'], ['About', 'index.html#about']];
export const ableNavHtml = ({ current = null } = {}) => `<div class="able-band" data-able-band="true"><div>
<div style="display:flex;align-items:baseline;flex-wrap:wrap;column-gap:12px"><a class="brand" href="index.html" aria-label="ABLE — go to leaderboard">ABLE</a><span class="brand-expansion"><strong>A</strong>nthropomorphic <strong>B</strong>ehavior in <strong>L</strong>LM <strong>E</strong>valuation</span></div>
</div></div>
<div class="able-nav-wrap"><nav class="tab-nav" data-able-tabs="true" aria-label="ABLE">
${ABLE_TABS.map(([t, h]) => `<a class="tab-button" href="${h}">${esc(t)}</a>`).join('\n')}
<a class="tab-link${current === 'methodology' ? ' active' : ''}" href="methodology.html"${current === 'methodology' ? ' aria-current="page"' : ''}>Full methodology &rarr;</a>
</nav></div>`;

export const ableNavCss = `  .able-band { background:var(--navy); padding:11px 40px; display:flex; justify-content:space-between; align-items:center; }
  .able-band .brand { font-size:25px; font-weight:900; color:#fff; letter-spacing:-0.3px; text-decoration:none; line-height:normal; }
  .able-band .brand-expansion { font-size:12px; color:rgba(255,255,255,0.75); letter-spacing:0.2px; }
  .able-band .brand-expansion strong { color:inherit; }
  .able-nav-wrap { max-width:1248px; margin:0 auto; padding:0 24px; }
  .tab-nav { background:#eeece7; border-bottom:2px solid var(--border); padding:0 24px; display:flex; gap:0; max-width:1200px; margin:0 auto; }
  .tab-button, .tab-link { font-size:13px; font-family:'Inter', -apple-system, system-ui, sans-serif; padding:10px 20px; text-decoration:none; display:inline-block; }
  .tab-button { color:#736d68; border-bottom:2px solid transparent; margin-bottom:-2px; font-weight:500; }
  .tab-button:hover { color:var(--text); }
  .tab-link { font-weight:500; flex-shrink:0; white-space:nowrap; margin-left:auto; color:var(--navy); font-style:italic; border-left:1px solid var(--border); }
  .tab-link:hover { text-decoration:underline; }
  .tab-link.active { font-weight:600; border-bottom:2px solid var(--navy); margin-bottom:-2px; }
  .tab-button:focus-visible, .tab-link:focus-visible { outline:2px solid var(--navy); outline-offset:-2px; }
  @media (max-width:1024px) { .tab-button { flex:auto; } }
  @media (min-width:641px) and (max-width:1000px) { .tab-button, .tab-link { padding-left:12px; padding-right:12px; } }
  @media (min-width:641px) and (max-width:860px) { .tab-nav { flex-wrap:wrap; } .tab-button { flex:0 0 auto !important; white-space:nowrap; } .tab-link { flex:1 1 100%; text-align:right; margin-left:0; border-left:none; border-top:1px solid var(--border); padding-top:8px; padding-bottom:8px; } }
  @media (max-width:640px) {
    .able-band { padding:10px 20px; flex-wrap:wrap; gap:4px 12px; }
    .able-band .brand-expansion { font-size:10.5px; letter-spacing:0; }
    .tab-nav { padding:0 12px; overflow-x:auto; -webkit-overflow-scrolling:touch; scrollbar-width:none; }
    .tab-nav::-webkit-scrollbar { display:none; }
    .tab-button { padding:10px 12px; flex:0 0 auto; white-space:nowrap; }
  }
  @media (max-width:480px) {
    .tab-nav { flex-wrap:wrap; overflow-x:visible; }
    .tab-button { flex:1 1 33%; text-align:center; padding:10px 6px; white-space:normal; line-height:1.25; }
    .tab-link { flex:1 1 100%; text-align:center; padding:8px 6px; margin-left:0; border-left:none; border-top:1px solid var(--border); }
  }
`;
