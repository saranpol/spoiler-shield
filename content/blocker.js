/**
 * Spoiler Shield
 * Runs at document_start → hides page → scans as DOM appears → reveals
 * Toggle on/off takes effect instantly on the current page
 */
(async () => {
  // The service worker re-injects this script into tabs that were already open
  // when the extension was installed or updated (otherwise they stay unprotected
  // until reloaded — a buyer had to restart Vivaldi). A copy already running in
  // THIS world comes from the same extension load and is still live: keep it.
  if (window.__spoilerShield) return;
  window.__spoilerShield = true;

  // --- State ---
  let enabled = true;
  let siteDisabled = false; // user paused this hostname from the popup
  // Normalized so www.espn.com and espn.com are the same site (popup stores it normalized)
  const SITE_HOST = location.hostname.replace(/^www\./, '');
  let processed = new WeakSet();
  // text an element had when we last decided on it (re-check if the site rewrites it)
  let decidedText = new WeakMap();
  // text node → the value we last wrote into it (tells our own edits from the site's)
  let written = new WeakMap();
  let originals = new Map(); // TextNode → original nodeValue
  // Set once this copy hands the page over to the copy of a newer version
  let stopped = false;

  function isActive() { return !stopped && enabled && !siteDisabled; }

  // After an update the new copy runs in a NEW isolated world and can't reach
  // this one's variables, only the shared DOM. It fires this event right before
  // its first scan; a copy whose extension is gone (orphaned: it can no longer
  // hear settings changes) undoes its masking and stops, so the new copy owns
  // every mask and "off" restores the whole page. A live copy ignores it.
  // Until then an orphan keeps protecting with its last settings.
  document.addEventListener('spoiler-shield-handoff', () => {
    if (!chrome.runtime?.id) stop();
  });

  // --- Patterns ---

  // Scores: "3-1", "2:0", "1–1"
  const SCORE_G = /\b(\d{1,2})\s*([-–—:])\s*(\d{1,2})\b/g;
  // Scores: "3 x 1"
  const SCORE_X_G = /\b(\d{1,2})\s*(x)\s*(\d{1,2})\b/gi;
  // Scores: "1 vs 1", "2 v 0"
  const SCORE_VS_G = /\b(\d{1,2})\s*(vs?\.?)\s*(\d{1,2})\b/gi;

  // Outcome words (multi-language)
  const OUTCOME_G = new RegExp([
    // EN
    '\\b(?:winners?|wins?|won|victor(?:y|ious))\\b',
    '\\b(?:beats?|beaten)\\b',
    '\\b(?:loses?|lost|loss|loser)\\b',
    '\\b(?:draws?|drew|ties?|tied)\\b',
    '\\b(?:defeats?|defeated)\\b',
    '\\b(?:thrash\\w*|destroy\\w*|demolish\\w*|crush\\w*|humiliat\\w*)\\b',
    '\\b(?:routs?|routed|hammer\\w*|smash\\w*|wallop\\w*)\\b',
    '\\b(?:stun(?:ned|s|ning)?|upsets?|comeback)\\b',
    '\\b(?:dominat\\w*|outclass\\w*|outplay\\w*)\\b',
    '\\b(?:knock(?:ed)?\\s*out|eliminat\\w*|relegat\\w*)\\b',
    // US playoff results: "Eagles advance to the NFC Championship",
    // "Chiefs lift the Lombardi Trophy", "is the Super Bowl MVP"
    // (advance needs a playoff target: "advanced to the point" is not a result)
    '\\badvanc(?:e|es|ed)\\s+(?:to|into|past)\\s+(?:the\\s+)?(?:NFC|AFC|Super\\s*Bowl|Conference|Finals?|semi\\w*|quarter\\w*|second\\s+round|Divisional|\\w+\\s+(?:Championship|title\\s+game|Finals?))',
    '\\blift(?:s|ed)?\\s+the\\s+(?:trophy|Lombardi(?:\\s+Trophy)?|Stanley\\s+Cup|Larry\\s+O\\W?Brien(?:\\s+Trophy)?|World\\s+Cup|FA\\s+Cup|Champions\\s+League(?:\\s+trophy)?)\\b',
    '\\bclinch(?:es|ed)?\\b', '\\bedge[sd]?\\s+(?:out|past)\\b', '\\bseason\\s+(?:is\\s+)?over\\b',
    '\\b(?:Super\\s*Bowl|Finals?|World\\s*Series|Stanley\\s*Cup)\\s+MVP\\b',
    '\\b(?:clean\\s*sheet|shutout|hat[- ]?trick|brace|assists?)\\b',
    '\\b\\d+\\s*(?:goals?|assists?)\\b',
    '\\b(?:(?:all\\s+)?three\\s+\\w*\\s*points|one\\s+\\w*\\s*point|a\\s+point|no\\s+\\w*\\s*points?|full\\s+\\w*\\s*points)\\b',
    '\\b(?:[0-3]\\s+\\w*\\s*points?)\\b',
    // ES
    '\\b(?:victoria|ganar|gan[oó]|perder|perdi[oó]|empate|goleada|derrota|remontada)\\b',
    // PT
    '\\b(?:vit[oó]ria|vencer|venceu|perder|perdeu|empate|goleada|virada|derrota)\\b',
    // FR
    '\\b(?:victoire|gagner|perdre|d[eé]faite|nul|racl[eé]e|[eé]craser)\\b',
    // DE
    '\\b(?:Sieg|gewinnen|gewonnen|verlieren|verloren|Niederlage|Unentschieden|Kantersieg)\\b',
    // IT
    '\\b(?:vittoria|vincere|perdere|sconfitta|pareggio)\\b',
    // NL
    '\\b(?:winst|winnen|verliezen|verlies|nederlaag|gelijkspel)\\b',
    // TR
    '\\b(?:galibiyet|kazan\\w*|kaybetmek|ma[gğ]lubiyet|beraberlik)\\b',
    // ID
    '\\b(?:menang|kemenangan|kalah|kekalahan|seri|imbang)\\b',
    // RU (no \b — word boundaries don't work around Cyrillic, same as AR/TH below)
    'победа', 'побед(?:ил|или|ой)', 'выиграл', 'проиграл', 'поражение',
    'ничья', 'вничью', 'разгром', 'обыграл', 'уступил', 'камбэк',
    // AR
    'فوز', 'هزيمة', 'خسارة', 'تعادل', 'سحق',
    // JA
    '勝利', '敗北', '引き分け', '大勝', '大敗', '完勝', '圧勝', '逆転',
    // KO
    '승리', '패배', '무승부', '대승', '대패', '역전승',
    // ZH
    '胜', '负', '赢', '输', '平局', '大胜', '大败', '逆転',
    // TH
    'ชนะ', 'เอาชนะ', 'แพ้', 'พ่าย', 'พ่ายแพ้', 'เสมอ', 'เจ๊า',
    'ถล่ม', 'ถลุง', 'บุกอัด',
    'พลิก', 'พลิกแซง', 'พลิกล็อค', 'พลิกล็อก', 'ตกรอบ', 'ลิ่ว', 'ซิว',
    'สามแต้ม', 'แต้มเต็ม', 'หนึ่งแต้ม', 'ไม่ได้แต้ม', 'ไร้แต้ม',
    'เข้ารอบ',
    'โค่น', 'บดขยี้', 'ไล่เจ๊า', 'กู้หน้า',
    'ปิดเกม', 'พลิกเกม',
    'แอสซิสต์', 'แอสซิส', 'ฟอร์มแรง', 'ฟอร์มดี', 'ฟอร์มห่วย', 'ฟอร์มโหด',
    'ติดลมบน',
    'ยึดอันดับ', 'รั้งอันดับ', 'ขยับอันดับ', 'หล่นอันดับ', 'อันดับ\\s*\\d+',
    'ยึดที่', 'รั้งที่', 'ขยับที่', 'หล่นที่', 'ที่\\s*\\d+',
    'ต้องมาแล้ว',
    '\\d+\\s*แอสซิสต์', '\\d+\\s*ประตู', '\\d+\\s*ลูก',
    '\\d+แต้ม'
  ].join('|'), 'gi');

  // Decisive result verbs — near-certain spoilers even with no second signal.
  // Deliberately narrow subset of OUTCOME_G: generic words (win, beat, lost)
  // still need a second signal so "How to win at chess" stays untouched.
  const OUTCOME_DECISIVE_G = /\b(?:thrash\w*|demolish\w*|humiliat\w*|wallop\w*|routs?|routed|goleada|Kantersieg)\b/gi;

  // Matchup: "TeamA vs TeamB" — words on both sides of a versus-like connector
  // Matches: "Barcelona VS Real Madrid", "Liverpool v Arsenal", "แมนยู พบ ลิเวอร์พูล"
  const MATCHUP = new RegExp(
    '[A-Za-z\\u0400-\\u04FF\\u0E00-\\u0E7F\\u0600-\\u06FF\\u3000-\\u9FFF\\uAC00-\\uD7AF]\\S*' +
    '.*?' +
    '(?:\\bvs?\\.?\\b|\\bversus\\b|พบ|ดวล|เยือน|แข่ง|\\bcontra\\b|против|ضد|対|대)' +
    '.*?' +
    '[A-Za-z\\u0400-\\u04FF\\u0E00-\\u0E7F\\u0600-\\u06FF\\u3000-\\u9FFF\\uAC00-\\uD7AF]\\S*',
    'i'
  );

  // Sports context — split into FREE (football) and PRO (all other sports)
  const SPORTS_FOOTBALL = [
    // Generic match terms
    '\\bagainst\\b',
    '\\bhighlights?\\b', '\\bgoals?\\b', '\\bmatch\\b', '\\bderby\\b',
    '\\bscore[sd]?\\b', '\\bresults?\\b',
    '\\bfull[- ]?time\\b', '\\bhalf[- ]?time\\b', '\\bFT\\b', '\\bHT\\b',
    '\\bfootball\\b', '\\bsoccer\\b', '\\bpenalt(?:y|ies)\\b',
    '\\bcontra\\b', '\\bcontre\\b', '\\bgegen\\b',
    'ضد', '対', '대', 'เปิดบ้าน',
    // ES/PT/FR/DE/IT/NL/TR football terms
    '\\bresumen\\b', '\\bgoles?\\b', '\\bpartido\\b', '\\bf[uú]tbol\\b',
    '\\bgols?\\b', '\\bfutebol\\b', '\\br[eé]sum[eé]\\b', '\\bbuts?\\b',
    '\\bTore?\\b', '\\bSpiel\\b', '\\bFu[sß]ball\\b',
    '\\bpartita\\b', '\\bcalcio\\b', '\\bwedstrijd\\b', '\\bvoetbal\\b',
    '\\bma[cç]\\b', '\\bfutbol\\b',
    // RU football terms
    'футбол', 'обзор\\s*матча', 'голы', 'матч', 'лига\\s*чемпионов', 'РПЛ',
    // AR/JA/KO/ZH
    'ملخص', 'مباراة', 'كرة\\s*القدم',
    'ハイライト', '試合', 'サッカー',
    '하이라이트', '경기', '축구',
    '集锦', '比赛', '足球',
    // TH
    'ไฮไลท์', 'ไฮไลต์', 'ผลบอล', 'สกอร์', 'ฟุตบอล', 'บอล', 'ประตู',
    'นัดชิง', 'ดาร์บี้', 'แต้ม', 'แข่งขัน',
    'สถิติ', 'วิเคราะห์', 'พรีวิว', 'ก่อนเกม', 'หลังเกม', 'สรุปผล',
    'รอบแบ่งกลุ่ม', 'รอบ\\s*\\d+', 'เลก', 'นัดที่',
    // Football leagues & competitions
    'Premier\\s*League', 'Champions\\s*League',
    'La\\s*Liga', 'Bundesliga', 'Serie\\s*A', 'Ligue\\s*1',
    'Eredivisie', 'FA\\s*Cup', 'World\\s*Cup', 'Europa\\s*League',
    'Copa', 'DFB', 'Coppa', 'Coupe',
    '\\b(?:Pro|Super|First|Second|Third|National)\\s+League\\b',
    '\\bConference\\s*League\\b', '\\bLeague\\s*Cup\\b',
    'الدوري', 'دوري', 'كأس',
    '\\bEPL\\b', '\\bUCL\\b', '\\bUEL\\b', '\\bUEFA\\b', '\\bFIFA\\b',
    '\\bACL\\b', '\\bAFC\\b', '\\bAFF\\b',
    // TH football leagues
    'พรีเมียร์ลีก', 'แชมเปี้ยนส์ลีก', 'แชมเปี้ยนส์\\s*ลีก',
    'ลาลีกา', 'บุนเดสลีกา', 'กัลโช่', 'ลีกเอิง', 'ไทยลีก'
  ];

  const SPORTS_PRO = [
    // Basketball
    '\\bNBA\\b', '\\bWNBA\\b', 'EuroLeague', 'March\\s*Madness', '\\bNCAAB?\\b',
    // American Football
    '\\bNFL\\b', 'Super\\s*Bowl', 'Lombardi\\s*Trophy', '\\b\\d+\\s+touchdowns?\\b',
    '\\b[NA]FC\\s+(?:Championship|title|East|West|North|South|Wild\\s*Card|Divisional|playoffs?)\\b',
    'Wild[- ]?Card\\s+(?:round|weekend|game|playoffs?)', 'Divisional\\s+(?:round|playoffs?|game)',
    '\\bplayoffs?\\b',
    // Baseball
    '\\bMLB\\b', 'World\\s*Series',
    // Hockey
    '\\bNHL\\b', 'Stanley\\s*Cup',
    // Tennis
    '\\bATP\\b', '\\bWTA\\b', '\\bWimbledon\\b', 'Grand\\s*Slam',
    'Australian\\s*Open', 'French\\s*Open', 'Roland\\s*Garros', 'US\\s*Open',
    // Motorsport
    '\\bF1\\b', 'Formula\\s*[1O]', 'Grand\\s*Prix', '\\bMotoGP\\b',
    '\\bNASCAR\\b', '\\bIndyCar\\b', '\\bWRC\\b',
    // Combat sports
    '\\bUFC\\b', '\\bBoxing\\b', '\\bBellator\\b', '\\bPFL\\b',
    'ONE\\s*Championship', '\\bWBA\\b', '\\bWBC\\b', '\\bWBO\\b', '\\bIBF\\b',
    // Cricket
    '\\bIPL\\b', '\\bCricket\\b', '\\bT20\\b', '\\bODI\\b', 'The\\s*Ashes',
    // Rugby
    '\\bRugby\\b', 'Six\\s*Nations', 'Super\\s*Rugby',
    // Golf
    '\\bPGA\\b', 'Ryder\\s*Cup', 'The\\s*Masters', 'LIV\\s*Golf',
    // MLS & other football
    '\\bMLS\\b',
    // Esports
    '\\bLoL\\b', 'League\\s*of\\s*Legends', 'Dota\\s*2', '\\bCS2\\b',
    'Counter[- ]?Strike', '\\bValorant\\b', '\\bVCT\\b',
    // TH other sports
    'บาสเกตบอล', 'เทนนิส', 'กอล์ฟ', 'มวย', 'อีสปอร์ต'
  ];

  // Build SPORTS regex based on tier
  let tier = 'trial'; // default, will be set from storage

  function buildSportsRegex(currentTier) {
    const patterns = (currentTier === 'trial' || currentTier === 'pro')
      ? [...SPORTS_FOOTBALL, ...SPORTS_PRO]
      : SPORTS_FOOTBALL;
    return new RegExp(patterns.join('|'), 'i');
  }

  // --- US pro scores and team names (trial/pro tier only) ---
  // Football scores stay under 16, so the masker skips bigger numbers. US
  // scores don't ("Chiefs 27-24", "Lakers 112-104", "Lions 31, Packers 17"),
  // so those are allowed only when the same text has US-league context.
  const US_LEAGUE_RE = /\b(?:NFL|NBA|WNBA|NCAA[BF]?|MLB|NHL)\b|Super\s*Bowl|Stanley\s*Cup|World\s*Series|Lombardi\s*Trophy|Wild[- ]?Card\s+(?:round|weekend|game|playoffs?)|Divisional\s+(?:round|playoffs?|game)|\bplayoffs?\b|\b\d+\s+touchdowns?\b/i;
  const US_CONF_RE = /\b[NA]FC\s+(?:Championship|title|East|West|North|South|Wild\s*Card|Divisional|[Pp]layoffs?)\b/;
  const SCORE_BIG_G = /\b(\d{2,3})\s*([-–—])\s*(\d{2,3})\b/g;
  // "Lions 31, Packers 17" — up to 3 capitalised words per side ("49ers" too)
  const SCORE_COMMA_G = /\b((?:[A-Z]|\d+[a-z])[\w.']*(?:\s+[A-Z][\w.']*){0,2})\s+(\d{1,3}),\s+((?:[A-Z]|\d+[a-z])[\w.']*(?:\s+[A-Z][\w.']*){0,2})\s+(\d{1,3})\b/g;
  // "Week 16, Dec 22" / "Game 5, Round 2" are not scores
  const NOT_A_TEAM = /(?:^|\s)(?:Week|Game|Round|Chapter|Section|Page|Gate|Route|Highway|Hwy|Day|Year|Season|Vol|No|Room|Level|Episode|Ep|Part|Act|Track|Exit|Floor|Unit|Pick|Psalm|Verse|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec|January|February|March|April|June|July|August|September|October|November|December|Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\.?$/;
  // Team nicknames, case-sensitive. Names that are also ordinary words
  // ("Bills", "Giants", "Heat") only count with their city in front.
  // Only names that are never ordinary words count alone.
  const TEAMS_PLAIN = 'Bengals|Packers|Steelers|Seahawks|Buccaneers|49ers|Niners|' +
    'Celtics|Lakers|Knicks|Timberwolves|76ers|Sixers|Cavs|Mavs|Trail\\s+Blazers';
  const TEAMS_WORDS = 'Cardinals|Bills|Panthers|Bears|Browns|Colts|Lions|Chiefs|Raiders|Chargers|Rams|Vikings|Patriots|Saints|Giants|Jets|Eagles|Titans|Commanders|' +
    'Texans|Dolphins|Cowboys|Ravens|Falcons|Jaguars|Broncos|Bucs|' +
    'Heat|Magic|Thunder|Kings|Nets|Jazz|Suns|Bulls|Hawks|Rockets|Wizards|Spurs|' +
    'Warriors|Bucks|Nuggets|Raptors|Hornets|Pelicans|Grizzlies|Pistons|Clippers|Mavericks|Cavaliers|Pacers';
  const US_CITIES = 'Arizona|Buffalo|Carolina|Chicago|Cleveland|Indianapolis|Indiana|Indy|Kansas\\s+City|KC|Las\\s+Vegas|Los\\s+Angeles|L\\.?A\\.?|Minnesota|New\\s+England|New\\s+Orleans|New\\s+York|N\\.?Y\\.?|Philadelphia|Philly|Detroit|Tennessee|Washington|Miami|Orlando|Oklahoma\\s+City|OKC|Sacramento|Brooklyn|Utah|Phoenix|Atlanta|Houston|San\\s+Antonio|' +
    'Dallas|Baltimore|Jacksonville|Denver|Golden\\s+State|Milwaukee|Tampa\\s+Bay|Toronto|Charlotte|Memphis|Portland|Boston|Green\\s+Bay|Pittsburgh|Seattle|San\\s+Francisco|Cincinnati';
  // "Miami Heat Wave", "Orlando Magic Kingdom", "Giants of Finance" are not teams
  const TEAM_G = new RegExp('\\b(?:(' + TEAMS_PLAIN + ')|(?:' + US_CITIES + ')\\s+(' + TEAMS_WORDS + ')|(' + TEAMS_WORDS + '))\\b(?!\\s+(?:Wave|Waves|Storms?|Kingdom|Festival|Advisory|Warning|Watch|Index|of)\\b)', 'g');
  // Two word-like nicknames with the score right between them:
  // "Patriots 20-13 Jets", "Bears 24, Lions 20"
  const LOOSE_DASH_RE = new RegExp('\\b(?:' + TEAMS_WORDS + ')\\s+\\d{2,3}\\s*[-–—]\\s*\\d{2,3}\\s+(?:' + TEAMS_WORDS + ')\\b');
  // "Chiefs vs Bills 27-24", "Chiefs defeat Bills, 27–24", "Cowboys lose to Eagles 34-6"
  const LOOSE_LINK_RE = new RegExp('\\b(?:' + TEAMS_WORDS + ')\\s+(?:vs?\\.?|beat|beats|defeat\\w*|tops?|topped|edge[sd]?(?:\\s+(?:out|past))?|(?:lose|loses|lost|fall|falls|fell)\\s+to)\\s+(?:' + TEAMS_WORDS + ')\\b[^0-9]{0,15}\\d{1,3}\\s*[-–—]\\s*\\d{1,3}\\b');
  const LOOSE_COMMA_RE = new RegExp('\\b(?:' + TEAMS_WORDS + ')\\s+\\d{1,3},\\s+(?:' + TEAMS_WORDS + ')\\s+\\d{1,3}\\b');

  // A result word that settles a game even with one team named
  const RESULT_STRONG = /\b(?:eliminat\w*|advanc(?:e|es|ed)\s+(?:to|into|past)|stun(?:s|ned)?|upsets?|clinch\w*|knock(?:ed|s)?\s+out|crush\w*|routs?|routed|thrash\w*|edge[sd]?\s+(?:out|past)|season\s+(?:is\s+)?over|lift(?:s|ed)?\s+the)\b/i;

  // { sure, loose }: distinct teams named unambiguously ("Packers", "Buffalo
  // Bills") and teams named by an ordinary word alone ("Bills")
  function teamsIn(text) {
    const sure = new Set(), loose = new Set();
    TEAM_G.lastIndex = 0;
    let m;
    while ((m = TEAM_G.exec(text))) {
      if (m[1]) sure.add(m[1]);
      else if (m[2]) sure.add(m[2]);
      else loose.add(m[3]);
    }
    TEAM_G.lastIndex = 0;
    for (const t of sure) loose.delete(t);
    return { sure: sure.size, loose: loose.size };
  }

  function realBigScore(text, m) {
    return parseInt(m[1]) <= 199 && parseInt(m[3]) <= 199 && !isDateLike(text, m[0], m.index);
  }

  function hasCommaScore(text) {
    if (text.length > 2000 || !/\d,\s/.test(text)) return false; // cheap gate
    SCORE_COMMA_G.lastIndex = 0;
    let m, ok = false;
    while ((m = SCORE_COMMA_G.exec(text))) {
      if (!NOT_A_TEAM.test(m[1]) && !NOT_A_TEAM.test(m[3])) { ok = true; break; }
      SCORE_COMMA_G.lastIndex = m.index + 1; // "Week 16, Lions 31, Packers 17"
    }
    SCORE_COMMA_G.lastIndex = 0;
    return ok;
  }

  // A 2–3 digit score ("27-24", "112-104") or a "Lions 31, Packers 17" pair
  function hasUsScore(text) {
    SCORE_BIG_G.lastIndex = 0;
    let m;
    while ((m = SCORE_BIG_G.exec(text))) {
      if (realBigScore(text, m)) { SCORE_BIG_G.lastIndex = 0; return true; }
    }
    SCORE_BIG_G.lastIndex = 0;
    return hasCommaScore(text);
  }

  // A big score sitting between two names: "Lakers 112-104 Celtics"
  function bigScoreBetweenNames(text) {
    SCORE_BIG_G.lastIndex = 0;
    let m, ok = false;
    while ((m = SCORE_BIG_G.exec(text))) {
      if (realBigScore(text, m) &&
          /[A-Za-z]\S*\s+$/.test(text.slice(0, m.index)) &&
          /^\s+\S*[A-Za-z]/.test(text.slice(m.index + m[0].length))) { ok = true; break; }
    }
    SCORE_BIG_G.lastIndex = 0;
    return ok;
  }

  // US-league context for this text: a league term, two teams (one named
  // unambiguously, or two word-like ones with a score), or one sure team next
  // to a result. Never on the free tier.
  function usContext(text) {
    if (tier !== 'trial' && tier !== 'pro') return false;
    if (US_LEAGUE_RE.test(text) || US_CONF_RE.test(text)) return true;
    const t = teamsIn(text);
    // two word-like nicknames around a score: "Patriots 20-13 Jets", "Bears 24, Lions 20"
    if (t.sure === 0) return t.loose >= 2 && (LOOSE_DASH_RE.test(text) || LOOSE_COMMA_RE.test(text) || LOOSE_LINK_RE.test(text));
    if (t.sure + t.loose >= 2) return true;
    if (RESULT_STRONG.test(text)) return true;
    OUTCOME_G.lastIndex = 0;
    const outcome = OUTCOME_G.test(text);
    OUTCOME_G.lastIndex = 0;
    return outcome && hasUsScore(text); // "Packers win 27-24"
  }

  let SPORTS = buildSportsRegex(tier);

  // --- Init ---

  function reveal() {
    document.documentElement.setAttribute('data-ss-ready', '1');
  }

  // Safety: always reveal after 1.5s even if something fails
  setTimeout(reveal, 1500);

  const stored = await chrome.storage.local.get(['enabled', 'tier', 'disabledSites']);
  enabled = stored.enabled !== false;
  tier = stored.tier || 'trial';
  siteDisabled = Array.isArray(stored.disabledSites) && stored.disabledSites.includes(SITE_HOST);
  SPORTS = buildSportsRegex(tier);

  // Trial expired → force disabled, extension does nothing
  if (tier === 'free') enabled = false;

  // Cleanly re-apply the current on/off state:
  // restore everything first, then re-scan if active
  // (only runs from storage events, after the whole script has evaluated,
  // so the hover-preview state below is always initialized)
  function applyActiveState() {
    // Reset YouTube hover-preview kill state
    killTimers.forEach(t => clearTimeout(t));
    killTimers = [];
    overShielded = false;
    restorePreview();

    unshieldAll();
    if (isActive()) {
      // Body not parsed yet — scan() would no-op and reveal would expose
      // spoilers; stay hidden, the scheduled scans / safety reveal take over
      if (!document.body) return;
      scan();
    }
    reveal();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    // A stopped copy must not touch the page: its unshieldAll() would strip
    // the newer copy's blur/badges from the shared DOM
    if (stopped || area !== 'local') return;
    let dirty = false;
    if (changes.tier) {
      tier = changes.tier.newValue;
      SPORTS = buildSportsRegex(tier);
      // Trial expired → force disabled
      if (tier === 'free') enabled = false;
      dirty = true;
    }
    if (changes.enabled) {
      // Block enabling if trial expired
      if (!(tier === 'free' && changes.enabled.newValue)) {
        enabled = changes.enabled.newValue;
        dirty = true;
      }
    }
    if (changes.disabledSites) {
      const list = Array.isArray(changes.disabledSites.newValue) ? changes.disabledSites.newValue : [];
      const nowDisabled = list.includes(SITE_HOST);
      // Only re-apply when THIS site's pause state changed — otherwise pausing
      // one site would force a rescan (and re-blur revealed widgets) in every tab
      if (nowDisabled !== siteDisabled) {
        siteDisabled = nowDisabled;
        dirty = true;
      }
    }
    if (dirty) applyActiveState();
  });

  // Even when starting disabled, keep going: observers and listeners must be
  // registered so toggling ON later works fully (incl. dynamic content)
  if (!isActive()) reveal();

  // --- Replace scores/outcomes in a text node ---

  // Check if a score match at position `idx` in string `str` is part of a date (X-Y-Z)
  function isDateLike(str, matchStr, idx) {
    // Look ahead: is the match followed by [-/.]digits? e.g., "3-2-69"
    const after = str.slice(idx + matchStr.length);
    if (/^\s*[-–—:/\.]\s*\d{2,4}/.test(after)) return true;
    // Look behind: is it preceded by digits[-/.]? e.g., "2025-03-02"
    const before = str.slice(0, idx);
    if (/\d{2,4}\s*[-–—:/\.]\s*$/.test(before)) return true;
    return false;
  }

  // A score match that survives the semantic guards: dates ("3-2-26") and
  // clock times ("5:30") are not scores. Big numbers are NOT excluded here —
  // "Patriots 20-13 Jets" must still be detected even though masking skips it.
  function hasRealScore(text) {
    for (const re of [SCORE_G, SCORE_X_G, SCORE_VS_G]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) {
        const [full, , sep, b] = m;
        if (isDateLike(text, full, m.index)) continue;
        // "2:11" = duration (seconds are 2 digits), "2:0" / "3:1" = score
        if (sep === ':' && b.length >= 2) continue;
        re.lastIndex = 0;
        return true;
      }
      re.lastIndex = 0;
    }
    return false;
  }

  // bigScores: the element has US/pro context (see usContext), so scores
  // above 15 ("27-24", "112-104", "Lions 31, Packers 17") are real and masked.
  function shieldTextNode(textNode, bigScores = false) {
    const orig = textNode.nodeValue;
    if (!orig || orig.trim().length < 2) return false;

    let text = orig;
    let changed = false;
    const maxScore = bigScores ? 199 : 15;

    if (bigScores) {
      if (text.length <= 2000 && /\d,\s/.test(text)) {
        // manual loop: a rejected pair ("Week 16, Lions 31") must not hide the next one
        let out = '', last = 0, m;
        SCORE_COMMA_G.lastIndex = 0;
        while ((m = SCORE_COMMA_G.exec(text))) {
          if (NOT_A_TEAM.test(m[1]) || NOT_A_TEAM.test(m[3])) { SCORE_COMMA_G.lastIndex = m.index + 1; continue; }
          out += text.slice(last, m.index) + m[1] + ' 🛡️, ' + m[3] + ' 🛡️';
          last = SCORE_COMMA_G.lastIndex;
          changed = true;
        }
        SCORE_COMMA_G.lastIndex = 0;
        if (last) text = out + text.slice(last);
      }
      text = text.replace(SCORE_BIG_G, (m, a, sep, b, offset, fullStr) => {
        if (parseInt(a) > maxScore || parseInt(b) > maxScore) return m;
        if (isDateLike(fullStr, m, offset)) return m;
        changed = true;
        return '🛡️' + sep + '🛡️';
      });
    }

    text = text.replace(SCORE_G, (m, a, sep, b, offset, fullStr) => {
      if (parseInt(a) > maxScore || parseInt(b) > maxScore) return m;
      if (isDateLike(fullStr, m, offset)) return m;
      // "2:11" = duration (seconds are 2 digits), "2:0" / "3:1" = score (1 digit)
      if (sep === ':' && b.length >= 2) return m;
      changed = true;
      return '🛡️' + sep + '🛡️';
    });

    text = text.replace(SCORE_X_G, (m, a, sep, b, offset, fullStr) => {
      if (parseInt(a) > maxScore || parseInt(b) > maxScore) return m;
      if (isDateLike(fullStr, m, offset)) return m;
      changed = true;
      return '🛡️ ' + sep + ' 🛡️';
    });

    text = text.replace(SCORE_VS_G, (m, a, sep, b, offset, fullStr) => {
      if (parseInt(a) > maxScore || parseInt(b) > maxScore) return m;
      if (isDateLike(fullStr, m, offset)) return m;
      changed = true;
      return '🛡️ ' + sep + ' 🛡️';
    });

    text = text.replace(OUTCOME_G, () => { changed = true; return '🛡️'; });

    // Inside confirmed sports containers: extra masking (safe since context is confirmed)
    if (textNode.parentElement && textNode.parentElement.closest('[data-ss="1"]')) {
      // "Chelsea 0 Newcastle United 1" — Team[s] digit Team[s] digit pattern only
      text = text.replace(/([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\s+)(\d{1,2})(\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\s+)(\d{1,2})\b/g, (m, t1, s1, t2, s2) => {
        if (parseInt(s1) > maxScore || parseInt(s2) > maxScore) return m;
        changed = true;
        return t1 + '🛡️' + t2 + '🛡️';
      });
      // Thai action/result words — too ambiguous globally but safe inside sports containers
      text = text.replace(/(?:อัด|ทุบ|คว่ำ|(?<!อ)สังหาร|ปะทะ|เจอ|ไล่บี้|เร่งเครื่อง|เฉือน|เชือด|ต้อน|เหยียบ|ขยี้|(?<!แม่น)ยำ|บุก|ไล่ถล่ม|ไล่อัด|ไล่ทุบ|ดับ|สอย|จัดหนัก|ฟาด|หยุดไม่อยู่|โหดจัด|สุดโหด|จัดเต็ม)/g, () => { changed = true; return '🛡️'; });
      // English hype/sentiment words that reveal outcome
      text = text.replace(/\b(?:HUGE|ANOTHER|MASSIVE|INCREDIBLE|BRILLIANT|STUNNING|PERFECT|DOMINANT|CLINICAL|MASTERCLASS|HEROIC|SUPERB|UNSTOPPABLE|SENSATIONAL)\b/gi, () => { changed = true; return '🛡️'; });
      // Sentiment emojis that reveal outcome (positive/negative)
      text = text.replace(/[🔥😍😭💪🎉🏆👏🙌😤🤩🥳😢💔😱😡🤣😂🥲✨💥]/gu, () => { changed = true; return ''; });
      // Color-team spoilers: "is RED", "is BLUE" etc.
      text = text.replace(/\b(?:is|are|go(?:es)?)\s+(?:RED|BLUE|WHITE|GREEN|YELLOW)\b/gi, () => { changed = true; return '🛡️'; });
      // Flag emojis (regional indicators)
      text = text.replace(/[\u{1F1E6}-\u{1F1FF}]{2}/gu, () => { changed = true; return '🛡️'; });
    }

    if (changed) {
      // Keep the page's real text as the restore value: if this node still holds
      // what WE wrote last time (a re-check of an element we already masked),
      // don't overwrite the true original with half-masked text
      if (!originals.has(textNode) || written.get(textNode) !== orig) originals.set(textNode, orig);
      written.set(textNode, text);
      textNode.nodeValue = text;
    }
    return changed;
  }

  // --- Force-mask all text inside a confirmed sports container ---
  function forceMaskContainer(container) {
    const bigOk = usContext(container.textContent || '');
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      // already masked — but a title masked before we knew the card was US
      // sports may still show a big score ("Chiefs win 27-24" + "NFL" channel)
      if (originals.has(n) && !bigOk) continue;
      shieldTextNode(n, bigOk);
    }
  }

  // --- Detect sports content and optionally mask text ---
  // Returns: 'full' (text masked + blur), 'blur' (sports detected, blur only), false (not sports)

  function shieldElement(el) {
    if (processed.has(el)) return false;

    const fullText = el.textContent || '';
    if (fullText.length < 3 || fullText.length > 2000) return false;

    // Signals: score, outcome, matchup ("A vs B"), sports context
    // US/pro context also allows big scores ("27-24") and NFL team names
    const bigOk = usContext(fullText);
    const hasUsScoreHere = bigOk && hasUsScore(fullText);
    const hasScore = hasRealScore(fullText) || hasUsScoreHere;
    OUTCOME_G.lastIndex = 0;
    const hasOutcome = OUTCOME_G.test(fullText);
    OUTCOME_G.lastIndex = 0;
    OUTCOME_DECISIVE_G.lastIndex = 0;
    const hasDecisive = OUTCOME_DECISIVE_G.test(fullText);
    OUTCOME_DECISIVE_G.lastIndex = 0;
    // "2 vs 2" is a single token (a drill/format, not a matchup) — strip
    // digit-vs-digit before the matchup test so its "vs" can't double-count
    // as both a score and a matchup connector.
    SCORE_VS_G.lastIndex = 0;
    let hasMatchup = MATCHUP.test(fullText.replace(SCORE_VS_G, ' '));
    SCORE_VS_G.lastIndex = 0;
    const hasContext = SPORTS.test(fullText) || bigOk;

    // "Team1 4-2 Team2" → score between words = implicit matchup.
    // ":" followed by 2 digits is a clock time, and a digit-vs-digit score
    // only counts when flanked by capitalized names ("Arsenal 3 vs 1 Chelsea").
    // "Lakers 112-104 Celtics", "Lions 31, Packers 17" → implicit matchup
    if (hasUsScoreHere && !hasMatchup) {
      hasMatchup = hasCommaScore(fullText) || bigScoreBetweenNames(fullText);
    }
    if (hasScore && !hasMatchup) {
      hasMatchup = /[A-Za-z\u0E00-\u0E7F]\S*\s+\d{1,2}\s*(?:[-–—x]\s*\d{1,2}|:\s*\d(?!\d))\s+\S*[A-Za-z\u0E00-\u0E7F]/i.test(fullText) ||
        /[A-Z]\S*\s+\d{1,2}\s*vs?\.?\s*\d{1,2}\s+[A-Z]/.test(fullText);
    }

    // "PSG thrashed Bayern Munich" → decisive verb between two capitalized
    // names = implicit matchup (mirrors the score-between-teams rule)
    if (hasDecisive && !hasMatchup) {
      OUTCOME_DECISIVE_G.lastIndex = 0;
      let dm;
      while ((dm = OUTCOME_DECISIVE_G.exec(fullText))) {
        if (/(?:^|\s)[A-Z]\S*\s+$/.test(fullText.slice(0, dm.index)) &&
            /^\s+[A-Z]/.test(fullText.slice(dm.index + dm[0].length))) {
          hasMatchup = true;
          break;
        }
      }
      OUTCOME_DECISIVE_G.lastIndex = 0;
    }

    const signals = (hasScore ? 1 : 0) + (hasOutcome ? 1 : 0) + (hasMatchup ? 1 : 0) + (hasContext ? 1 : 0);
    // Strong signals = score/outcome/matchup (directly indicate sports content)
    const strongSignals = (hasScore ? 1 : 0) + (hasOutcome ? 1 : 0) + (hasMatchup ? 1 : 0);

    // Decision:
    // - 2+ strong signals (e.g., "Defeat" + "Newcastle v Man Utd") → FULL (no context needed)
    // - hasContext + any other signal → FULL
    // - hasMatchup alone → BLUR (matchup like "TeamA vs TeamB" is strong sports indicator)
    // - hasContext alone → BLUR (thumbnail only, score might be in image)
    // - decisive outcome word alone ("Humiliated!") → BLUR (leaking beats over-blurring)
    // - 1 other strong signal, no context (e.g., random "2-1") → SKIP
    const isFull = (strongSignals >= 2) || (hasContext && signals >= 2);
    const isBlur = (hasContext && signals === 1) || (hasMatchup && signals === 1) || (hasDecisive && signals === 1);

    if (!isFull && !isBlur) return false;

    processed.add(el);

    if (isFull) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const nodes = [];
      let n;
      while ((n = walker.nextNode())) nodes.push(n);
      for (const tn of nodes) shieldTextNode(tn, bigOk);
      el.setAttribute('data-ss', '1');
      return 'full';
    }

    // blur only
    el.setAttribute('data-ss', '1');
    return 'blur';
  }

  // --- Find container for image blurring ---

  function findContainer(el) {
    let node = el.parentElement;
    let bestCustom = null;
    for (let i = 0; i < 12 && node; i++) {
      const tag = node.tagName;
      if (tag === 'ARTICLE' || tag === 'LI' || tag === 'TR') return node;
      if (node.getAttribute('role') === 'article') return node;
      const cls = (node.className || '').toString();
      if (/\b(post|card|item|entry|story|tweet|fixture|match|result)\b/i.test(cls)) return node;
      // Custom elements: prefer renderer/item level, skip broad containers
      if (tag.includes('-')) {
        if (/renderer|item|card/i.test(tag) && !/shelf|section|grid|list|content|menu|button|badge/i.test(tag)) {
          // Only accept if it has a reasonable number of images (not a whole section)
          const imgCount = node.querySelectorAll('img').length;
          if (imgCount <= 3) return node;
        }
        // Fallback: first custom element with exactly 1 thumbnail
        if (!bestCustom && node.querySelector('img') && node.querySelectorAll('img').length === 1) {
          bestCustom = node;
        }
      }
      node = node.parentElement;
    }
    return bestCustom || el.parentElement;
  }

  // --- Blur thumbnails in a container ---

  function blurThumbnails(container) {
    if (!container) return;
    const inPlayer = container.closest('#movie_player, #player, ytd-player, #player-container');
    if (inPlayer && !container.closest('.ytp-endscreen-content, .ytp-ce-element, .ytp-autonav-endscreen-upnext-container, .ytp-autonav-endscreen')) return;

    // Find actual <img> elements (NOT wrappers — wrappers can be way bigger than the image)
    container.querySelectorAll('img').forEach(img => {
      if (processed.has(img)) return;
      if (img.width > 0 && img.width < 50) return;
      const imgInPlayer = img.closest('#movie_player, #player, ytd-player');
      if (img.closest('#avatar, #channel-thumbnail, #author-thumbnail') || (imgInPlayer && !img.closest('.ytp-ce-element, .ytp-autonav-endscreen-upnext-container, .ytp-autonav-endscreen'))) return;
      processed.add(img);

      // Blur the image
      img.classList.add('spoiler-shield-blurred');

      // Badge as sibling of img (not child — avoids inheriting blur filter)
      const wrapper = img.parentElement;
      if (!wrapper || wrapper.querySelector('.spoiler-shield-badge')) return;
      if (getComputedStyle(wrapper).position === 'static') wrapper.style.position = 'relative';

      const badge = document.createElement('span');
      badge.className = 'spoiler-shield-badge';
      badge.textContent = '🛡️ Spoiler Shield';

      // Position badge at center of the IMAGE (not wrapper)
      // Use img dimensions to calculate exact center
      const imgRect = img.getBoundingClientRect();
      const wrapRect = wrapper.getBoundingClientRect();
      const topOffset = imgRect.top - wrapRect.top + imgRect.height / 2;
      const leftOffset = imgRect.left - wrapRect.left + imgRect.width / 2;
      badge.style.cssText = `position:absolute;top:${topOffset}px;left:${leftOffset}px;transform:translate(-50%,-50%);`;

      const tw = img.offsetWidth || img.clientWidth || 0;
      if (tw > 0 && tw < 200) badge.setAttribute('data-ss-size', 'sm');
      else if (tw >= 400) badge.setAttribute('data-ss-size', 'lg');

      wrapper.appendChild(badge);
    });
  }

  // --- Browser tab title ---
  // YouTube (and most news sites) put the full headline in <title>, so the tab
  // strip showed "Roma-Juventus 3-3 | Highlights - YouTube" even with the page
  // masked (GitHub issue #1). Run it through the same decision as page text.
  let maskedTitle = null;   // what we last wrote
  let originalTitle = null; // what the page had before we wrote it

  function shieldDocTitle() {
    const current = document.title;
    if (!current || current === maskedTitle) return;
    const tn = document.createTextNode(current);
    const holder = document.createElement('span');
    holder.appendChild(tn);
    if (shieldElement(holder) !== 'full') return;
    const masked = holder.textContent;
    if (masked === current) return;
    originalTitle = current;
    maskedTitle = masked;
    document.title = masked;
  }

  function unshieldDocTitle() {
    if (maskedTitle !== null && document.title === maskedTitle && originalTitle !== null) {
      document.title = originalTitle;
    }
    maskedTitle = null;
    originalTitle = null;
  }

  // --- Main scan ---

  function scan() {
    if (!isActive() || !document.body) return;

    shieldDocTitle();

    // 1. Google score widgets — blur entirely
    document.querySelectorAll(
      '[data-attrid*="score"], .imso_mh, [data-sports-game-id]'
    ).forEach(w => {
      if (w.hasAttribute('data-ss')) return;
      w.setAttribute('data-ss', '1');
      w.classList.add('spoiler-shield-blurred');
      w.style.cursor = 'pointer';
      w.addEventListener('click', () => w.classList.remove('spoiler-shield-blurred'), { once: true });
    });

    // 2. YouTube end screen cards — blur individually
    document.querySelectorAll('.ytp-ce-element').forEach(card => {
      if (card.hasAttribute('data-ss')) return;
      const title = (card.textContent || '').trim();
      if (!title || title.length < 3) return;
      const result = shieldElement(card);
      if (result) {
        card.setAttribute('data-ss', '1');
        card.querySelectorAll('img, .ytp-ce-covering-image').forEach(img => {
          if (processed.has(img)) return;
          processed.add(img);
          img.classList.add('spoiler-shield-blurred');
        });
      }
    });

    // 2b. YouTube "Up Next" autoplay endscreen
    document.querySelectorAll('.ytp-autonav-endscreen-upnext-container, .ytp-autonav-endscreen').forEach(container => {
      if (container.hasAttribute('data-ss')) return;
      const title = (container.textContent || '').trim();
      if (!title || title.length < 3) return;
      const result = shieldElement(container);
      if (result) {
        container.setAttribute('data-ss', '1');
        container.querySelectorAll('img, .ytp-autonav-endscreen-upnext-thumbnail').forEach(img => {
          if (processed.has(img)) return;
          processed.add(img);
          img.classList.add('spoiler-shield-blurred');
        });
      }
    });

    // 3. Scan ALL text elements
    document.querySelectorAll(
      'h1, h2, h3, h4, h5, h6, a, p, span, td, li, ' +
      'yt-formatted-string, [id*="title"], [class*="title"], [class*="text"]'
    ).forEach(el => {
      if (el.children.length > 5) return;
      if (el.hasAttribute('data-ss')) {
        // Already decided — unless the site rewrote the text since (YouTube
        // re-renders the watch-page title in place when playback starts, which
        // brought the score back on an element we'd marked done: issue #1)
        if (decidedText.get(el) === undefined || decidedText.get(el) === (el.textContent || '').trim()) return;
        processed.delete(el);
        el.removeAttribute('data-ss');
      }
      // Never touch elements inside the video player — EXCEPT end screen cards
      const inPlayer = el.closest('#movie_player, #player, ytd-player, #player-container');
      if (inPlayer && !el.closest('.ytp-endscreen-content, .ytp-ce-element, .ytp-autonav-endscreen-upnext-container, .ytp-autonav-endscreen')) return;

      const text = (el.textContent || '').trim();
      if (!text || text.length < 3 || text.length > 1000) return;

      const result = shieldElement(el);
      decidedText.set(el, (el.textContent || '').trim());

      if (result) {
        // Both 'full' and 'blur' → blur the thumbnail
        const container = findContainer(el);
        if (container) {
          container.setAttribute('data-ss', '1');
          blurThumbnails(container);
          // Force-mask ALL text inside confirmed sports container
          // (catches description, metadata, etc. that might contain scores/outcomes)
          if (result === 'full') forceMaskContainer(container);
        }
        // our own masking just changed the text — record it so the next scan
        // doesn't mistake it for a site rewrite
        decidedText.set(el, (el.textContent || '').trim());
      } else {
        el.setAttribute('data-ss', '0');
      }
    });
  }

  // --- Undo (instant) ---

  function unshieldAll() {
    // Restore original text node values (non-destructive, preserves DOM)
    originals.forEach((origValue, textNode) => {
      if (textNode.parentNode) textNode.nodeValue = origValue;
    });
    originals.clear();
    // Remove blur, overlays + badges
    document.querySelectorAll('.spoiler-shield-blurred').forEach(el =>
      el.classList.remove('spoiler-shield-blurred'));
    document.querySelectorAll('.spoiler-shield-badge').forEach(el => el.remove());
    document.querySelectorAll('[data-ss]').forEach(el => el.removeAttribute('data-ss'));
    processed = new WeakSet();
    decidedText = new WeakMap();
    unshieldDocTitle();
  }

  // --- Start observing + scanning ---

  // Observe documentElement (never replaced) instead of body
  let scanTimer = null;
  const mainObserver = new MutationObserver(() => {
    if (!isActive()) return;
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 150);
  });

  function startObserving() {
    // characterData: catch sites that rewrite a text node's value in place
    // (our own writes cost one extra scan that changes nothing)
    mainObserver.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  // Hand the page over to a newer copy (see 'spoiler-shield-handoff' above).
  // try: a copy can be asked before it finished starting up.
  function stop() {
    if (stopped) return;
    stopped = true;
    try {
      mainObserver.disconnect();
      clearTimeout(scanTimer);
      killTimers.forEach(t => clearTimeout(t));
      restorePreview();
      unshieldAll();
    } catch {}
  }

  // An orphaned copy from before an update undoes its masks now; we re-mask in
  // the same task below, so no frame shows the score in between
  document.dispatchEvent(new CustomEvent('spoiler-shield-handoff'));

  // At document_start, body may not exist yet
  if (document.body) {
    scan();
    reveal();
  }
  // Always start observing documentElement (available at document_start)
  startObserving();

  // Rescan a few times to catch late-loading content
  setTimeout(() => { scan(); reveal(); }, 100);
  setTimeout(scan, 500);
  setTimeout(scan, 1000);
  setTimeout(scan, 2000);
  setTimeout(scan, 4000);

  // --- Kill YouTube hover video preview on shielded cards ONLY ---

  let overShielded = false; // true while mouse is over a shielded card
  let killTimers = [];

  function killPreview() {
    const preview = document.querySelector('ytd-video-preview');
    if (preview) {
      preview.setAttribute('hidden', '');
      preview.setAttribute('data-ss-hidden', '');
      preview.style.display = 'none';
    }
  }

  function restorePreview() {
    const preview = document.querySelector('ytd-video-preview');
    if (preview && preview.hasAttribute('data-ss-hidden')) {
      preview.removeAttribute('hidden');
      preview.removeAttribute('data-ss-hidden');
      preview.style.display = '';
    }
  }

  function killInlineVideos(container) {
    if (!container) return;
    container.querySelectorAll('ytd-thumbnail video, a#thumbnail video, yt-thumbnail-view-model video').forEach(v => {
      v.pause();
      v.removeAttribute('src');
      v.style.display = 'none';
    });
  }

  document.addEventListener('mouseover', (e) => {
    if (!isActive() || !e.target || !e.target.closest) return;
    const shielded = e.target.closest('[data-ss="1"]');

    if (shielded) {
      // Entering a shielded card → kill preview
      overShielded = true;
      killTimers.forEach(t => clearTimeout(t));
      killTimers = [];
      killPreview();
      killInlineVideos(shielded);
      [30, 80, 150, 300, 600, 1000].forEach(ms => {
        killTimers.push(setTimeout(() => {
          if (overShielded) {
            killPreview();
            killInlineVideos(shielded);
          }
        }, ms));
      });
    } else if (overShielded) {
      // Left a shielded card → restore preview for normal cards
      overShielded = false;
      killTimers.forEach(t => clearTimeout(t));
      killTimers = [];
      restorePreview();
    }
  }, true);

  // --- YouTube SPA navigation ---

  function ytReset() {
    // Remove ready flag to briefly hide page during re-scan
    document.documentElement.removeAttribute('data-ss-ready');
    processed = new WeakSet();
    decidedText = new WeakMap();
    maskedTitle = null;
    originalTitle = null;
    originals.clear();
    // Remove blur/badges from old page
    document.querySelectorAll('.spoiler-shield-blurred').forEach(el =>
      el.classList.remove('spoiler-shield-blurred'));
    document.querySelectorAll('.spoiler-shield-badge').forEach(el => el.remove());
    document.querySelectorAll('[data-ss]').forEach(el => el.removeAttribute('data-ss'));
  }

  let ytScanTimers = [];

  function ytScheduleScans() {
    // Cancel any previous scheduled scans
    ytScanTimers.forEach(t => clearTimeout(t));
    ytScanTimers = [];
    // Aggressive scan schedule: YouTube content loads lazily
    const delays = [50, 150, 300, 500, 800, 1200, 2000, 3000, 5000];
    delays.forEach(ms => {
      ytScanTimers.push(setTimeout(() => {
        scan();
        if (ms === 150) reveal(); // reveal early but keep scanning
      }, ms));
    });
  }

  // Primary: fires after YouTube SPA navigation completes
  document.addEventListener('yt-navigate-finish', () => {
    if (!isActive()) return;
    ytReset();
    ytScheduleScans();
  });

  // Secondary: fires when YouTube page data is updated (sometimes after yt-navigate-finish)
  document.addEventListener('yt-page-data-updated', () => {
    if (!isActive()) return;
    ytScheduleScans();
  });

  // Tertiary: catch YouTube re-renders (e.g., scrolling loads more items)
  document.addEventListener('yt-visibility-refresh', () => {
    if (!isActive()) return;
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 100);
  });

  // YouTube also uses popstate for back/forward
  window.addEventListener('popstate', () => {
    if (!isActive() || !location.hostname.includes('youtube.com')) return;
    ytReset();
    ytScheduleScans();
  });
})();
