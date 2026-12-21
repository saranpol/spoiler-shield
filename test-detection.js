/**
 * Spoiler Shield — detection + masking tests.
 *
 * Tests the ACTUAL patterns and decision logic shipped in content/blocker.js.
 * The previous version of this file replicated a legacy pipeline built on
 * data/keywords.json, which blocker.js no longer uses — so it tested nothing
 * real. To prevent that drift from happening again, this harness extracts the
 * relevant sections of blocker.js source and evaluates them in-process:
 *
 *   1. The pattern block (SCORE_G, SCORE_X_G, SCORE_VS_G, OUTCOME_G, MATCHUP,
 *      SPORTS_FOOTBALL/SPORTS_PRO + buildSportsRegex)
 *   2. isDateLike() + hasRealScore() — the date/duration guards shared by
 *      masking and detection
 *   3. shieldTextNode() — the text masking logic (run against a fake node)
 *   4. The signal computation + isFull/isBlur decision inside shieldElement()
 *
 * If blocker.js is refactored and a marker disappears, the harness fails
 * loudly instead of silently testing stale logic.
 *
 * Not covered here (DOM-dependent, needs a browser): container discovery,
 * thumbnail blurring, the 3–2000 char length guards around shieldElement,
 * scan scheduling, and YouTube SPA handling.
 *
 * Run: node test-detection.js
 * Exit 0 = all expectations met. KNOWN-ISSUE tests document real shortcomings
 * of the shipped logic: they are expected to fail, don't affect the exit code,
 * and flip to a hard failure if they unexpectedly start passing (so the
 * markers stay honest).
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Extract the real detection code from content/blocker.js
// ---------------------------------------------------------------------------

const BLOCKER_PATH = path.join(__dirname, 'content', 'blocker.js');
const src = fs.readFileSync(BLOCKER_PATH, 'utf-8');

function mustFind(marker, from = 0) {
  const idx = src.indexOf(marker, from);
  if (idx === -1) {
    throw new Error(
      `Extraction marker not found in content/blocker.js: ${JSON.stringify(marker)}\n` +
      'blocker.js was probably refactored — update the markers in test-detection.js.'
    );
  }
  return idx;
}

// Extract `function name(...) {...}` by brace matching (regex literals in
// blocker.js only contain balanced braces like {1,2}, so counting works).
function extractFunction(name) {
  const start = mustFind('function ' + name);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces while extracting function ${name} from blocker.js`);
}

// 1. Pattern definitions: SCORE_G ... let SPORTS = buildSportsRegex(tier);
const patternsStart = mustFind('// --- Patterns ---');
const patternsEndMarker = 'let SPORTS = buildSportsRegex(tier);';
const patternsEnd = mustFind(patternsEndMarker) + patternsEndMarker.length;
const patternsSrc = src.slice(patternsStart, patternsEnd);

// 2. Pure helpers
const isDateLikeSrc = extractFunction('isDateLike');
const hasRealScoreSrc = extractFunction('hasRealScore');
const shieldTextNodeSrc = extractFunction('shieldTextNode');

// 3. Signal computation + isFull/isBlur decision from inside shieldElement().
//    Starts at the score signal, ends after the isBlur declaration —
//    everything in between is pure text logic (no DOM access).
const shieldElementStart = mustFind('function shieldElement');
const decisionStart = mustFind('// Signals: score, outcome', shieldElementStart);
const isBlurStart = mustFind('const isBlur', decisionStart);
const decisionEnd = mustFind(';', isBlurStart) + 1;
const decisionSrc = src.slice(decisionStart, decisionEnd);

const lib = new Function(`
  ${patternsSrc}

  ${isDateLikeSrc}

  ${hasRealScoreSrc}

  let originals = new Map();
  let written = new WeakMap();

  ${shieldTextNodeSrc}

  // shieldElement()'s signal + decision logic, lifted verbatim (DOM parts excluded)
  function analyze(fullText) {
    ${decisionSrc}
    return { hasScore, hasOutcome, hasMatchup, hasContext, signals, strongSignals, isFull, isBlur, bigOk };
  }

  // shieldTextNode() against a fake text node. inSportsContainer simulates the
  // node living inside a confirmed [data-ss="1"] sports container, which
  // enables the extra masking rules (team-digit pairs, hype words, emojis...).
  function maskText(text, { inSportsContainer = false, bigScores = false } = {}) {
    originals = new Map();
    written = new WeakMap();
    const node = {
      nodeValue: text,
      parentElement: inSportsContainer ? { closest: () => true } : null,
    };
    shieldTextNode(node, bigScores);
    return node.nodeValue;
  }

  function setTier(t) { tier = t; SPORTS = buildSportsRegex(t); }

  return { analyze, maskText, setTier, buildSportsRegex };
`)();

const { analyze, maskText, setTier, buildSportsRegex } = lib;

// ---------------------------------------------------------------------------
// Tiny test framework
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
let known = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL   ${name}`);
    console.log(`         ${e.message}`);
  }
}

// Documents a real shortcoming of the shipped logic: the assertion states the
// DESIRED behavior and is expected to fail today. If blocker.js is improved
// and the assertion starts passing, the run fails so the marker gets removed.
function knownIssue(name, why, fn) {
  try {
    fn();
    failed++;
    console.log(`  XPASS  ${name}`);
    console.log(`         Marked as a known issue but now passes — blocker.js improved?`);
    console.log(`         Convert this knownIssue() into a regular test().`);
  } catch (e) {
    known++;
    console.log(`  KNOWN  ${name}`);
    console.log(`         ${why}`);
    console.log(`         Actual: ${e.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function debugStr(a) {
  return `score=${a.hasScore} outcome=${a.hasOutcome} matchup=${a.hasMatchup} ` +
         `context=${a.hasContext} → full=${a.isFull} blur=${a.isBlur}`;
}

function assertDetected(title, { full } = {}) {
  const a = analyze(title);
  assert(a.isFull || a.isBlur, `expected detection, got: ${debugStr(a)}`);
  if (full === true) assert(a.isFull, `expected FULL, got: ${debugStr(a)}`);
  if (full === false) assert(!a.isFull && a.isBlur, `expected BLUR only, got: ${debugStr(a)}`);
  return a;
}

// What a headline looks like after the real FULL path: decide, then mask each
// text node with the element's own big-score permission.
function maskHeadline(title) {
  const a = analyze(title);
  return a.isFull ? maskText(title, { bigScores: a.bigOk }) : title;
}

function assertNotFull(title) {
  const a = analyze(title);
  assert(!a.isFull, `expected no text masking (blur at most), got: ${debugStr(a)}`);
  return a;
}

function assertNotDetected(title) {
  const a = analyze(title);
  assert(!a.isFull && !a.isBlur, `expected no detection, got: ${debugStr(a)}`);
  return a;
}

// ---------------------------------------------------------------------------
// SHOULD DETECT — full masking tier
// ---------------------------------------------------------------------------

console.log('\n=== SHOULD DETECT (full: text masked + blur) ===\n');

test('Outcome word + matchup: "ANOTHER Šeško Winner! 😍 | Man Utd v Palace | Highlights"', () => {
  const title = 'ANOTHER Šeško Winner! 😍 | Man Utd v Palace | Highlights';
  assertDetected(title, { full: true });
  const masked = maskText(title);
  assert(!masked.includes('Winner'), `"Winner" not masked: "${masked}"`);
  assert(masked.includes('🛡️'), `no shield in output: "${masked}"`);
});

test('Outcome word + matchup: "Defeat Away From Home | Newcastle v Man Utd"', () => {
  const title = 'Defeat Away From Home | Newcastle v Man Utd';
  assertDetected(title, { full: true });
  const masked = maskText(title);
  assert(!masked.includes('Defeat'), `"Defeat" not masked: "${masked}"`);
});

test('Score between team names: "A Classic Counterattack! 😍 Everton 0-1 Man Utd | Extended Highlights"', () => {
  const title = 'A Classic Counterattack! 😍 Everton 0-1 Man Utd | Extended Highlights';
  const a = assertDetected(title, { full: true });
  assert(a.hasScore, `expected hasScore: ${debugStr(a)}`);
  assert(a.hasMatchup, `expected implicit matchup (Team 0-1 Team): ${debugStr(a)}`);
  const masked = maskText(title);
  assert(!masked.includes('0-1'), `score not masked: "${masked}"`);
  assert(masked.includes('🛡️-🛡️'), `expected 🛡️-🛡️: "${masked}"`);
});

test('Thai: "ไฮไลท์ฟุตบอล ... หมอนทองวิทยา พบ อบจ.ชัยนาท" (context + พบ matchup)', () => {
  const title = 'ไฮไลท์ฟุตบอล Black Hunter High School 2026 สัปดาห์ที่ 1 : หมอนทองวิทยา พบ อบจ.ชัยนาท';
  const a = assertDetected(title, { full: true });
  assert(a.hasContext, `expected Thai sports context (ไฮไลท์/ฟุตบอล): ${debugStr(a)}`);
  assert(a.hasMatchup, `expected matchup via "พบ": ${debugStr(a)}`);
});

test('Score + outcome + competition: "Liverpool beat Chelsea 3-0 in Premier League"', () => {
  const title = 'Liverpool beat Chelsea 3-0 in Premier League';
  const a = assertDetected(title, { full: true });
  assert(a.hasScore && a.hasOutcome && a.hasContext, `expected all signals: ${debugStr(a)}`);
  const masked = maskText(title);
  assert(!masked.includes('beat'), `"beat" not masked: "${masked}"`);
  assert(!masked.includes('3-0'), `score not masked: "${masked}"`);
});

test('Spanish: "Resumen: Real Madrid 2-1 Barcelona | La Liga"', () => {
  const title = 'Resumen: Real Madrid 2-1 Barcelona | La Liga';
  assertDetected(title, { full: true });
  const masked = maskText(title);
  assert(!masked.includes('2-1'), `score not masked: "${masked}"`);
});

test('Japanese: "ハイライト：レアル・マドリード 対 バルセロナ" (context + 対 matchup)', () => {
  assertDetected('ハイライト：レアル・マドリード 対 バルセロナ', { full: true });
});

test('German: "Bayern Sieg gegen Dortmund | Bundesliga" (outcome + context)', () => {
  const title = 'Bayern Sieg gegen Dortmund | Bundesliga';
  const a = assertDetected(title, { full: true });
  assert(a.hasOutcome, `expected "Sieg" as outcome: ${debugStr(a)}`);
  const masked = maskText(title);
  assert(!masked.includes('Sieg'), `"Sieg" not masked: "${masked}"`);
});

test('Pro sports (trial tier): "Lakers vs Celtics | NBA Finals Highlights"', () => {
  assertDetected('Lakers vs Celtics | NBA Finals Highlights', { full: true });
});

test('Decisive outcome verb between names: "PSG thrashed Bayern Munich" → full', () => {
  const title = 'PSG thrashed Bayern Munich';
  const a = assertDetected(title, { full: true });
  assert(a.hasMatchup, `expected implicit matchup (Name thrashed Name): ${debugStr(a)}`);
  const masked = maskText(title);
  assert(!masked.includes('thrashed'), `"thrashed" not masked: "${masked}"`);
});

test('Spelled-out vs score: "Arsenal 3 vs 1 Chelsea" → full', () => {
  const title = 'Arsenal 3 vs 1 Chelsea';
  const a = assertDetected(title, { full: true });
  assert(a.hasScore, `expected hasScore: ${debugStr(a)}`);
  const masked = maskText(title);
  assert(!masked.includes('3 vs 1'), `score not masked: "${masked}"`);
});

// ---------------------------------------------------------------------------
// SHOULD DETECT — blur-only tier
// ---------------------------------------------------------------------------

console.log('\n=== SHOULD DETECT (blur only: thumbnail hidden, text kept) ===\n');

test('Matchup alone: "Arsenal vs Chelsea" → blur, not full', () => {
  assertDetected('Arsenal vs Chelsea', { full: false });
});

test('Context alone: "Premier League action tonight" → blur, not full', () => {
  assertDetected('Premier League action tonight', { full: false });
});

test('Decisive outcome word alone: "Humiliated Again At Home" → blur, not full', () => {
  // No matchup (verb not between two names), but a word this loaded is a
  // near-certain result spoiler — over-blurring beats leaking.
  assertDetected('Humiliated Again At Home', { full: false });
});

test('Tier gating: NBA matchup is full on trial, blur-only on free (football-only patterns)', () => {
  // No "Highlights" here — that word is a football-tier context pattern.
  const title = 'Lakers vs Celtics | NBA Finals';
  try {
    setTier('free');
    const a = analyze(title);
    assert(!a.hasContext, `free tier should not match NBA context: ${debugStr(a)}`);
    assertEqual(a.isFull, false, 'isFull on free tier');
    assertEqual(a.isBlur, true, 'isBlur on free tier (matchup alone)');
  } finally {
    setTier('trial');
  }
  assertDetected(title, { full: true });
  assert(buildSportsRegex('trial').test('NBA Finals'), 'trial regex should match NBA');
  assert(!buildSportsRegex('free').test('NBA Finals'), 'free regex should not match NBA');
  assert(buildSportsRegex('free').test('Premier League'), 'free regex should match football');
});

// ---------------------------------------------------------------------------
// SHOULD NOT DETECT
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// NFL playoffs / US scores (trial tier) — the 14 headlines from the 22 Dec
// probe, plus team-name false positives that must stay unmasked.
// ---------------------------------------------------------------------------

console.log('\n=== NFL PLAYOFFS / US SCORES (trial) ===\n');

function assertFullAndHidden(title, hidden) {
  setTier('trial');
  assertDetected(title, { full: true });
  const m = maskHeadline(title);
  for (const h of hidden) assert(!m.includes(h), `"${h}" still visible after masking: "${m}"`);
}

test('NFL: "Chiefs beat Bills 27-24 to reach Super Bowl" → score hidden', () => {
  assertFullAndHidden('Chiefs beat Bills 27-24 to reach Super Bowl', ['27', '24', 'beat']);
});
test('NFL: "Eagles advance to the NFC Championship after overtime thriller"', () => {
  assertFullAndHidden('Eagles advance to the NFC Championship after overtime thriller', ['advance']);
});
test('NFL: "Ravens stun Steelers in Wild Card round"', () => {
  assertFullAndHidden('Ravens stun Steelers in Wild Card round', ['stun']);
});
knownIssue('NFL: "Bills eliminated: Josh Allen falls short again"',
  '"Bills" alone is an ordinary word ("Senate Bills Eliminated in Budget Deal"), so a nickname that is also a word needs its city or a league term',
  () => assertFullAndHidden('Bills eliminated: Josh Allen falls short again', ['eliminated']));
test('NFL: "Lions 31, Packers 17: Detroit rolls into Divisional round" → both numbers hidden', () => {
  assertFullAndHidden('Lions 31, Packers 17: Detroit rolls into Divisional round', ['31', '17']);
});
test('NFL: "Super Bowl LXI: Chiefs lift the Lombardi Trophy"', () => {
  assertFullAndHidden('Super Bowl LXI: Chiefs lift the Lombardi Trophy', ['lift the Lombardi']);
});
test('NFL: "Mahomes throws 3 touchdowns as Kansas City wins AFC title"', () => {
  assertFullAndHidden('Mahomes throws 3 touchdowns as Kansas City wins AFC title', ['wins']);
});
test('NFL: "Highlights: 49ers vs Cowboys | NFL Wild Card" → full', () => {
  setTier('trial');
  assertDetected('Highlights: 49ers vs Cowboys | NFL Wild Card', { full: true });
});
test('NBA: "Lakers 112-104 Celtics | NBA Christmas Day" → 3-digit score hidden', () => {
  assertFullAndHidden('Lakers 112-104 Celtics | NBA Christmas Day', ['112', '104']);
});
test('NFL: "Patrick Mahomes is the Super Bowl MVP"', () => {
  assertFullAndHidden('Patrick Mahomes is the Super Bowl MVP', ['MVP']);
});
test('NFL: "Seahawks crush 49ers 34-10, advance to NFC title game" → score hidden', () => {
  assertFullAndHidden('Seahawks crush 49ers 34-10, advance to NFC title game', ['34-10', '34', 'crush']);
});
test('No result in it: "NFL playoff bracket: who plays who in the Divisional round" → blur at most', () => {
  setTier('trial'); assertNotFull('NFL playoff bracket: who plays who in the Divisional round');
});
test('No result in it: "Super Bowl halftime show review: Jay-Z" → blur at most', () => {
  setTier('trial'); assertNotFull('Super Bowl halftime show review: Jay-Z');
});
test('No result in it: "Best Super Bowl ads 2027" → blur at most', () => {
  setTier('trial'); assertNotFull('Best Super Bowl ads 2027');
});

console.log('\n=== NFL TEAM NAMES — FALSE POSITIVES (trial) ===\n');

test('Team news, no result: "Chiefs sign veteran kicker ahead of the playoffs" → text kept', () => {
  setTier('trial'); assertNotFull('Chiefs sign veteran kicker ahead of the playoffs');
});
test('Team news, no result: "Eagles injury report: three starters questionable for Sunday" → text kept', () => {
  setTier('trial'); assertNotFull('Eagles injury report: three starters questionable for Sunday');
});
test('Not sports: "Senate Passes Two Bills 52-48" → not detected', () => {
  setTier('trial'); assertNotDetected('Senate Passes Two Bills 52-48');
});
test('Not sports: "Tech Giants Win Antitrust Case" → not detected', () => {
  setTier('trial'); assertNotDetected('Tech Giants Win Antitrust Case');
});
test('Not sports: "Pay your bills on time and win rewards" → not detected', () => {
  setTier('trial'); assertNotDetected('Pay your bills on time and win rewards');
});
test('Not sports: "Cardinals gather in Rome as conclave begins" → not detected', () => {
  setTier('trial'); assertNotDetected('Cardinals gather in Rome as conclave begins');
});
test('Not sports: "Pages 120-130 of the report" → not detected', () => {
  setTier('trial'); assertNotDetected('Pages 120-130 of the report');
});
test('Not sports: "Model 300-400 Series review" → not detected', () => {
  setTier('trial'); assertNotDetected('Model 300-400 Series review');
});
test('Season label kept: "NBA 2026-27 season preview" → "2026-27" not masked', () => {
  setTier('trial');
  const m = maskText('NBA 2026-27 season preview', { bigScores: true });
  assert(m.includes('2026-27'), `season label masked: "${m}"`);
});
test('NBA: "Celtics beat Lakers 112-104" (no league word) → score hidden', () => {
  assertFullAndHidden('Celtics beat Lakers 112-104', ['112', '104']);
});
test('NBA: "Lakers 112, Celtics 104" → both numbers hidden', () => {
  assertFullAndHidden('Lakers 112, Celtics 104', ['112', '104']);
});
test('NBA: "Warriors top Suns 121-115" → score hidden', () => {
  assertFullAndHidden('Warriors top Suns 121-115', ['121', '115']);
});
test('NBA with cities: "Golden State Warriors top Phoenix Suns 121-115" → score hidden', () => {
  assertFullAndHidden('Golden State Warriors top Phoenix Suns 121-115', ['121', '115']);
});
test('NBA: "Nuggets eliminate Lakers in Game 5"', () => {
  assertFullAndHidden('Nuggets eliminate Lakers in Game 5', ['eliminate']);
});
test('NBA: "Knicks 110-102 Pacers: Brunson scores 40" → score hidden', () => {
  assertFullAndHidden('Knicks 110-102 Pacers: Brunson scores 40', ['110', '102']);
});
test('NFL: "49ers 34, Cowboys 10" → both numbers hidden', () => {
  assertFullAndHidden('49ers 34, Cowboys 10', ['34', '10']);
});
test('NFL: "Buccaneers clinch NFC South" → result word hidden', () => {
  assertFullAndHidden('Buccaneers clinch NFC South', ['clinch']);
});
test('NFL: "Packers win 27-24 in overtime" (one team, generic win) → score hidden', () => {
  assertFullAndHidden('Packers win 27-24 in overtime', ['27', '24']);
});
test('NFL with city: "Buffalo Bills eliminated in Wild Card round"', () => {
  assertFullAndHidden('Buffalo Bills eliminated in Wild Card round', ['eliminated']);
});

console.log('\n=== US SPORTS — FALSE POSITIVES FROM REVIEW (trial) ===\n');

for (const t of [
  'Tech Giants Crush Earnings Expectations',
  'Bears Crush Bulls as Stocks Tumble',
  'Senate Bills Eliminated in Budget Deal',
  'Retail Giants Upset Investors With Price Hikes',
  'Vikings and Saints: Medieval History Documentary Wins Award',
  'Fire Chiefs Clinch Funding Deal After Vote',
  'Best Phone Chargers and Cables for Your Jets Trip',
  'Police Chiefs and Saints Parish deputies team up',
  'NFC tags: the best ones for home automation',
  'Apple Pay NFC payments win EU antitrust case',
  'Plane touchdown at JFK delayed by storms',
  'The technology advanced to the point where results improved',
  'Click Advance to checkout to see your results',
  'Lift the cup gently and pour the batter',
  'Texans Upset Over Power Grid Failures',
  'Dolphins Stun Scientists With Mirror Test',
  'Raptors Crushed Their Prey, New Fossils Show',
  'Jaguars Crushed by Electric Car Market Slump',
  'Political Mavericks Upset Party Leaders',
  'Make Big Bucks: Startups Clinch Funding Round',
  'Chicken Nuggets Recall: Tyson clinches settlement',
  'Hair Clippers Tested: Wahl edges out Andis',
  'Ravens and Eagles: birds of prey win conservation award',
  'Dolphins and Pelicans: coastal wildlife wins new protection',
  'Texans and Cowboys celebrate rodeo season wins',
  'Miami Heat Wave Crushes Temperature Records',
  'Orlando Magic Kingdom Crowds Crush Park Records',
  'Utah Jazz Festival Clinches Record Attendance',
  'Oklahoma City Thunder Storms Knock Out Power Across the Metro',
  'New York Giants of Finance Upset by Rate Cut',
]) {
  test(`Not sports: "${t}" → text kept`, () => { setTier('trial'); assertNotFull(t); });
}
test('Schedule, not a score: "Week 16, Dec 22: Chiefs vs Raiders preview" → numbers kept', () => {
  setTier('trial');
  const m = maskHeadline('Week 16, Dec 22: Chiefs vs Raiders preview');
  assert(m.includes('16') && m.includes('22'), `schedule numbers masked: "${m}"`);
});
test('Schedule, not a score: "NFL schedule Week 18, Jan 4 kickoff times" → numbers kept', () => {
  setTier('trial');
  const m = maskHeadline('NFL schedule Week 18, Jan 4 kickoff times');
  assert(m.includes('18') && m.includes('4'), `schedule numbers masked: "${m}"`);
});
test('Not a score: "Cowboys and Texans: Rodeo Prize 120-130 points" → numbers kept', () => {
  setTier('trial');
  const m = maskHeadline('Cowboys and Texans: Rodeo Prize 120-130 points');
  assert(m.includes('120-130'), `masked: "${m}"`);
});
test('AP dates: "NFL Week 16 schedule: Saturday Dec. 21, Sunday Dec. 22" → dates kept', () => {
  setTier('trial');
  const m = maskHeadline('NFL Week 16 schedule: Saturday Dec. 21, Sunday Dec. 22');
  assert(m.includes('21') && m.includes('22'), `dates masked: "${m}"`);
});
test('Rejected pair does not hide the next: "Week 16, Lions 31, Packers 17" → 31 and 17 hidden', () => {
  setTier('trial');
  const m = maskText('NFL Week 16, Lions 31, Packers 17', { bigScores: true });
  assert(!m.includes('31') && !m.includes('17') && m.includes('16'), `got: "${m}"`);
});
test('Asian football: "AFC Champions League attendance 45-50 thousand" → numbers kept', () => {
  setTier('trial');
  const m = maskHeadline('AFC Champions League attendance 45-50 thousand');
  assert(m.includes('45-50'), `masked: "${m}"`);
});
for (const [t, hidden] of [
  ['Chiefs vs Bills 27-24 highlights', ['27', '24']],
  ['Chiefs defeat Bills, 27–24', ['27', '24']],
  ['Cowboys lose to Eagles 34-6', ['34']],
  ['Chiefs edge Bills 27-24', ['27', '24']],
  ['Rams edge past Saints 20-17', ['20', '17']],
]) {
  test(`Two word-like names linked to a score: "${t}" → score hidden`, () => assertFullAndHidden(t, hidden));
}
test('City makes a word-name a team: "Dallas Cowboys stun Philadelphia Eagles 27-24" → score hidden', () => {
  assertFullAndHidden('Dallas Cowboys stun Philadelphia Eagles 27-24', ['27', '24', 'stun']);
});
test('No US context: "let us open the presentation with 20-30 slides" → numbers kept', () => {
  setTier('trial');
  const m = maskHeadline('let us open the presentation with 20-30 slides');
  assert(m.includes('20-30'), `masked: "${m}"`);
});
test('No US context: "Press F1 for help: pages 120-130 of the manual" → numbers kept', () => {
  setTier('trial');
  const m = maskHeadline('Press F1 for help: pages 120-130 of the manual');
  assert(m.includes('120-130'), `masked: "${m}"`);
});
test('No US context: "Grand Prix tickets from 250-400 dollars" → not full', () => {
  setTier('trial'); assertNotFull('Grand Prix tickets from 250-400 dollars');
});
test('Long title-case text stays fast (comma rule is length-capped)', () => {
  setTier('trial');
  const big = 'Alpha Beta Gamma Delta, January 1, 2026 '.repeat(250);
  const t0 = Date.now();
  maskText(big, { bigScores: true });
  assert(Date.now() - t0 < 200, `took ${Date.now() - t0} ms`);
});

test('Free tier is unchanged: team names and big scores add nothing', () => {
  setTier('free');
  const a = analyze('Bills eliminated: Josh Allen falls short again');
  assert(!a.isFull, `free tier should not use NFL team context: ${debugStr(a)}`);
  assert(!a.bigOk, 'free tier must not allow big-score masking');
  setTier('trial');
});

console.log('\n=== SHOULD NOT DETECT ===\n');

test('Coaching video: "The Art of Body Feint by Coach Ahmadreza | 11-Year-Old Barcelona Academy Player"', () => {
  assertNotDetected('The Art of Body Feint by Coach Ahmadreza | 11-Year-Old Barcelona Academy Player');
});

test('Generic title: "Playing With Time"', () => {
  assertNotDetected('Playing With Time');
});

test('Outcome word in non-sports context: "How to win at chess"', () => {
  assertNotDetected('How to win at chess');
});

test('Bare score, no surrounding words: "10-4 good buddy"', () => {
  assertNotDetected('10-4 good buddy');
});

test('Date: "Event on 3-2-26"', () => {
  assertNotDetected('Event on 3-2-26');
});

test('Training drill: "Coach Kompany pushes squad in 2 vs 2 drills | FC Bayern Training"', () => {
  // "2 vs 2" is one token — it must not count as score AND matchup at once.
  assertNotDetected('Coach Kompany pushes squad in 2 vs 2 drills | FC Bayern Training');
});

test('Clock time: "My Morning Routine 5:30 AM"', () => {
  // The duration guard (":" + 2-digit right side) applies at detection too,
  // and "Routine" is not an outcome word.
  assertNotDetected('My Morning Routine 5:30 AM');
});

// ---------------------------------------------------------------------------
// MASKING GUARDS (shieldTextNode)
// ---------------------------------------------------------------------------

console.log('\n=== MASKING ===\n');

test('Duration guard: "5:30" and "2:11" are never masked (2-digit seconds)', () => {
  assertEqual(maskText('Wake up at 5:30 AM every day'), 'Wake up at 5:30 AM every day', 'masked');
  assertEqual(maskText('Watch until 2:11 for it'), 'Watch until 2:11 for it', 'masked');
});

test('"Routine" is not an outcome word (rout/routed only): text untouched', () => {
  assertEqual(maskText('My Morning Routine 5:30 AM'), 'My Morning Routine 5:30 AM', 'masked');
  assertEqual(maskText('PSG routed Bayern'), 'PSG 🛡️ Bayern', 'routed still masked');
});

test('Date guard: "Event on 3-2-26" untouched even inside a sports container', () => {
  assertEqual(
    maskText('Event on 3-2-26', { inSportsContainer: true }),
    'Event on 3-2-26',
    'masked'
  );
});

test('Big-number guard: "20-13" kept when masking without US/pro context (football pages)', () => {
  assertEqual(maskText('Patriots 20-13 Jets'), 'Patriots 20-13 Jets', 'masked without bigScores');
});

test('NFL score over 15 is masked in a headline: "Patriots 20-13 Jets"', () => {
  setTier('trial');
  assertDetected('Patriots 20-13 Jets', { full: true });
  const m = maskHeadline('Patriots 20-13 Jets');
  assert(!/20|13/.test(m), `score still visible: "${m}"`);
});

test('"x" score format: "Brasil 3 x 1 Argentina" → "🛡️ x 🛡️"', () => {
  assertDetected('Brasil 3 x 1 Argentina', { full: true });
  const masked = maskText('Brasil 3 x 1 Argentina');
  assert(masked.includes('🛡️ x 🛡️'), `expected shielded x-score: "${masked}"`);
});

test('Thai outcome + score: "ลิเวอร์พูล ชนะ เชลซี 2-0" fully masked', () => {
  const masked = maskText('ลิเวอร์พูล ชนะ เชลซี 2-0');
  assert(!masked.includes('ชนะ'), `"ชนะ" not masked: "${masked}"`);
  assert(!masked.includes('2-0'), `score not masked: "${masked}"`);
});

test('Container-only rule: "Chelsea 0 Newcastle United 1" masked inside container only', () => {
  const title = 'Chelsea 0 Newcastle United 1';
  assertEqual(maskText(title), title, 'outside container');
  assertEqual(
    maskText(title, { inSportsContainer: true }),
    'Chelsea 🛡️ Newcastle United 🛡️',
    'inside container'
  );
});

test('Container-only rule: hype words + sentiment emoji stripped inside container only', () => {
  const title = 'ANOTHER Šeško Winner! 😍';
  const outside = maskText(title);
  assert(outside.includes('ANOTHER'), `"ANOTHER" should survive outside container: "${outside}"`);
  assert(!outside.includes('Winner'), `"Winner" should always be masked: "${outside}"`);
  const inside = maskText(title, { inSportsContainer: true });
  assert(!inside.includes('ANOTHER'), `"ANOTHER" not masked in container: "${inside}"`);
  assert(!inside.includes('😍'), `emoji not stripped in container: "${inside}"`);
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log('\n========================================');
console.log(`  TOTAL: ${passed + failed + known}  |  PASSED: ${passed}  |  FAILED: ${failed}  |  KNOWN ISSUES: ${known}`);
console.log('========================================\n');

if (failed > 0) {
  console.log('Unexpected failures — see above.\n');
  process.exit(1);
}
process.exit(0);
