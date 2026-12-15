const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const G = require('./game');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const BOT_DELAY = +process.env.BOT_DELAY || 800;      // ms a bot "thinks"
const TRICK_PAUSE = +process.env.TRICK_PAUSE || 1400; // ms a finished trick stays on the table
const REVEAL_MS = +process.env.REVEAL_MS || 3200;     // ms a revealed card (guess / bada-jyada) is shown
const DEAL_MS = +process.env.DEAL_MS || 1700;         // ms each packet (5, then 4, then 4) takes to deal
const TAKEOVER_MS = 30_000;       // bot plays for a disconnected player after this
const ROOM_IDLE_MS = 15 * 60_000; // empty rooms are deleted after this
const CHAT_MAX = 100;
const GIVEUP_ASK_MS = 30_000;   // a give-up request lapses if the partner doesn't answer
const CLAIM_MIN_TRICKS = 4; // "4 haath": tricks a team needs before a player may throw the cards
const BOT_NAMES = ['Bot Rani', 'Bot Raja', 'Bot Ghulam', 'Bot Ikka'];
const TEAM = ['A', 'B'];
const SYM = { S: '♠', H: '♥', D: '♦', C: '♣' };
const SUIT_NAME = { S: '♠ Spades', H: '♥ Hearts', D: '♦ Diamonds', C: '♣ Clubs' };
const pretty = (c) => c.slice(0, -1) + SYM[c.slice(-1)];

// Seats go 0,1,2,3 clockwise around the table; partners are s and s+2.
const next = (s) => (s + 1) % 4;
const partnerOf = (s) => (s + 2) % 4;

// ---------- Static file server ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.webm': 'audio/webm', '.txt': 'text/plain; charset=utf-8',
};

// ---------- Soundboard ----------
// Built-in effects are synthesised in the browser. Clips are whatever audio files sit in public/sounds/
// (read fresh each time, so new files show up without a restart).
const SFX_BUILTIN = ['airhorn', 'rimshot', 'drumroll', 'boing', 'trombone', 'fanfare'];
const SFX_DIR = path.join(PUBLIC, 'sounds');
const SFX_EXT = new Set(['.mp3', '.ogg', '.wav', '.m4a', '.webm']);
const SFX_GAP_MS = 1500; // per player, so nobody can spam the table
function soundClips() {
  try {
    return fs.readdirSync(SFX_DIR)
      .filter((f) => SFX_EXT.has(path.extname(f).toLowerCase()) && fs.statSync(path.join(SFX_DIR, f)).isFile())
      .sort()
      .map((f) => ({ id: f, label: path.basename(f, path.extname(f)).replace(/[_-]+/g, ' ').trim().slice(0, 24) }));
  } catch { return []; }
}
// BUILD changes whenever any file in public/ changes. It is stamped into asset URLs
// (client.js?v=BUILD) so browsers can never run a stale script against a newer server,
// and sent to clients on connect so an already-open tab reloads itself after an update.
const BUILD = (() => {
  const h = crypto.createHash('sha1');
  for (const f of fs.readdirSync(PUBLIC).sort()) {
    const p = path.join(PUBLIC, f);
    if (fs.statSync(p).isFile()) h.update(f).update(fs.readFileSync(p));
  }
  return h.digest('hex').slice(0, 10);
})();

const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400); return res.end(); }
  if (urlPath === '/sounds.json') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify(soundClips()));
  }
  const file = path.normalize(path.join(PUBLIC, urlPath === '/' ? 'index.html' : urlPath));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(file);
    if (ext === '.html') {
      data = data.toString()
        .replace(/(src|href)="(client\.js|style\.css)"/g, `$1="$2?v=${BUILD}"`)
        .replace('<head>', `<head>\n  <meta name="build" content="${BUILD}">`);
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache', // always revalidate: players get updates on a normal refresh
    });
    res.end(data);
  });
});

// ---------- Rooms ----------
const rooms = new Map();

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do { code = Array.from({ length: 4 }, () => A[crypto.randomInt(A.length)]).join(''); }
  while (rooms.has(code));
  return code;
}

class Room {
  constructor(code) {
    this.code = code;
    this.seats = [null, null, null, null]; // {token, name, isBot, ws, connected, botControl, timer}
    this.hostSeat = 0;
    this.state = 'lobby';
    this.score = { games: [0, 0], coats: [0, 0] };
    this.gameStreak = { team: null, len: 0 }; // consecutive game wins (for game-based Coat Chadhana)
    this.roundNo = 0;
    this.speaker = null;   // the opening player; set by the colour toss at the start of the match
    this.chat = [];
    this.lastActive = Date.now();
    this.busy = false;     // true during trick pause
  }

  // --- seats ---
  seatOfToken(token) { return this.seats.findIndex((p) => p && p.token === token); }
  isBotSeat(s) { const p = this.seats[s]; return !!p && (p.isBot || p.botControl); }
  activeHuman(s) { const p = this.seats[s]; return !!p && !p.isBot && !p.botControl; }
  name(s) { return this.seats[s]?.name || `Seat ${s + 1}`; }
  teamNames(t) { return `${this.name(t)} & ${this.name(t + 2)}`; }

  addHuman(name, ws) {
    const s = this.seats.findIndex((p) => p === null);
    if (s === -1) return -1;
    this.seats[s] = { token: crypto.randomUUID(), name, isBot: false, ws, connected: true, botControl: false };
    return s;
  }

  addBot() {
    const s = this.seats.findIndex((p) => p === null);
    if (s === -1) return;
    const used = this.seats.filter(Boolean).map((p) => p.name);
    const name = BOT_NAMES.find((n) => !used.includes(n)) || 'Bot';
    this.seats[s] = { token: null, name, isBot: true, connected: true };
  }

  removeSeat(s) {
    this.seats[s] = null;
    if (s === this.hostSeat) {
      const h = this.seats.findIndex((p) => p && !p.isBot);
      this.hostSeat = h === -1 ? 0 : h;
    }
  }

  // --- chat ---
  addChat(item) {
    item.t = Date.now();
    this.chat.push(item);
    if (this.chat.length > CHAT_MAX) this.chat.shift();
    this.sendAll({ type: 'chat', item });
  }
  sys(text) { this.addChat({ sys: true, text }); }

  // --- game flow (see RULES / public/rules.html) ---
  //  guess (first game only) → reveal → deal 5 → trump [speaker → partner → method (→ free)] → (fourResult) → playing → roundOver
  startRound() {
    this.roundNo++;
    this.deck = G.newDeck();
    this.hands = [[], [], [], []];
    this.trump = null;
    this.caller = null;
    this.trick = [];
    this.lastTrick = null;
    this.tricksLog = [];     // [{cards, winner, team}]
    this.history = [];       // team id of each trick winner, in order
    this.tricksWon = [0, 0];
    this.trickWinnerSeat = null;
    this.result = null;
    this.guess = null;
    this.four = null;        // {cards, method, trump} when the Four-Card Trump Selection is used
    this.trumpStage = null;  // 'speaker' | 'partner' | 'method' | 'free'
    this.trumpTurn = -1;
    this.turn = -1;
    this.clearGiveUp();

    if (this.speaker === null) {
      // §2 Initial toss (first game of the match): a random team calls the colour; either partner may call.
      this.guessTeam = crypto.randomInt(2);
      this.state = 'guess';
      this.sys(`Game ${this.roundNo}: Team ${TEAM[this.guessTeam]} (${this.teamNames(this.guessTeam)}) calls the toss: red or black.`);
      this.broadcast();
      return this.scheduleBot();
    }
    this.guessTeam = null;
    this.sys(`Game ${this.roundNo}: ${this.name(this.speaker)} is the opening player.`);
    this.dealFirstFive();
  }

  makeGuess(seat, color) {
    if (this.state !== 'guess' || G.teamOf(seat) !== this.guessTeam || !['red', 'black'].includes(color)) return;
    // §2.1 A random card is drawn and revealed. §2.2 It goes back into the deck, which is reshuffled.
    const card = G.newDeck()[0];
    const correct = G.colorOf(card) === color;
    this.deck = G.newDeck();
    // Right → the caller opens. Wrong → the player to the caller's left (next clockwise) opens.
    this.speaker = correct ? seat : next(seat);
    this.guess = { seat, color, card, correct };
    this.state = 'reveal';
    this.sys(`${this.name(seat)} called ${color.toUpperCase()}. The card is ${pretty(card)}, ${correct ? 'right' : 'wrong'}. ${this.name(this.speaker)} is the opening player.`);
    this.broadcast();
    const round = this.roundNo;
    setTimeout(() => {
      if (this.roundNo === round && this.state === 'reveal') this.dealFirstFive();
    }, REVEAL_MS);
  }

  // §3.1 First round of the deal: five cards each, then trump selection begins.
  dealFirstFive() {
    for (let s = 0; s < 4; s++) this.hands[s] = this.deck.splice(0, 5);
    this.hands = this.hands.map((h) => G.sortHand(h));
    this.state = 'dealing'; // clients animate the packet flying out of the deck
    this.dealPacket = 1;
    this.broadcast();
    const round = this.roundNo;
    setTimeout(() => {
      if (this.roundNo !== round || this.state !== 'dealing') return;
      this.state = 'trump';
      this.trumpStage = 'speaker';
      this.trumpTurn = this.speaker;
      this.broadcast();
      this.scheduleBot();
    }, DEAL_MS);
  }

  // §4.2 The opening player passes the decision to their teammate (only once).
  pass(seat) {
    if (this.state !== 'trump' || seat !== this.trumpTurn || this.trumpStage !== 'speaker') return;
    this.trumpStage = 'partner';
    this.trumpTurn = partnerOf(this.speaker);
    this.sys(`${this.name(seat)} passed the trump decision to ${this.name(this.trumpTurn)}.`);
    this.broadcast();
    this.scheduleBot();
  }

  // §4.2 The teammate asks for the four-card reveal (§5).
  // Table rule: the opening player must say BADA or JYADA *before* the four cards are opened.
  requestFour(seat) {
    if (this.state !== 'trump' || seat !== this.trumpTurn || this.trumpStage !== 'partner') return;
    this.trumpStage = 'method';
    this.trumpTurn = this.speaker;
    this.sys(`${this.name(seat)} asked for the four-card reveal. ${this.name(this.speaker)} must say BADA or JYADA before the cards are opened.`);
    this.broadcast();
    this.scheduleBot();
  }

  // BADA = Highest Card (§5.2), JYADA = Suit Majority (§5.1). Then open the cards.
  // §5.3 ties fall back to the other method, then free choice by the opening player.
  chooseMethod(seat, method) {
    if (this.state !== 'trump' || seat !== this.trumpTurn || this.trumpStage !== 'method' || !['majority', 'highest'].includes(method)) return;
    const cards = this.deck.splice(0, 4); // the opening player's second packet, face up for everyone
    this.hands[this.speaker].push(...cards);
    this.four = { cards, method, trump: null };
    const label = method === 'majority' ? 'JYADA (Suit Majority)' : 'BADA (Highest Card)';
    const suit = G.resolveFour(cards, method);
    if (!suit) {
      this.four.tied = true;
      this.trumpStage = 'free';
      this.sys(`${this.name(seat)} said ${label}. Opened ${cards.map(pretty).join(' ')}. Still tied after the tie-break, so ${this.name(seat)} picks any suit.`);
      this.broadcast();
      return this.scheduleBot();
    }
    this.four.trump = suit;
    this.sys(`${this.name(seat)} said ${label}. Opened ${cards.map(pretty).join(' ')}, so ${SUIT_NAME[suit]} is trump.`);
    this.finaliseTrump(seat, suit, true);
  }

  // §4.1 direct declaration (opening player or teammate), or §5.3 free choice after an unbreakable tie.
  chooseTrump(seat, suit) {
    if (this.state !== 'trump' || seat !== this.trumpTurn || !G.SUITS.includes(suit)) return;
    if (!['speaker', 'partner', 'free'].includes(this.trumpStage)) return;
    if (this.four) this.four.trump = suit;
    this.sys(`${this.name(seat)} declared ${SUIT_NAME[suit]} as trump.`);
    this.finaliseTrump(seat, suit, !!this.four);
  }

  // §6 Complete the deal (5–4–4); §7 the opening player leads the first trick.
  finaliseTrump(seat, suit, showFour) {
    this.caller = seat;
    this.trump = suit;
    this.trumpStage = null;
    this.trumpTurn = -1;
    const round = this.roundNo;
    const ok = () => this.roundNo === round && this.state === 'dealing'; // e.g. nobody gave up meanwhile
    // §3.2 second packet: 4 each (the opener's 4 were the revealed ones if the four-card reveal was used)
    const second = () => {
      for (let s = 0; s < 4; s++) if (this.hands[s].length < 9) this.hands[s].push(...this.deck.splice(0, 4));
      this.hands = this.hands.map((h) => G.sortHand(h, suit));
      this.state = 'dealing';
      this.dealPacket = 2;
      this.broadcast();
      setTimeout(() => { if (ok()) third(); }, DEAL_MS);
    };
    // §3.3 third packet: the final 4 each
    const third = () => {
      for (let s = 0; s < 4; s++) this.hands[s].push(...this.deck.splice(0, 4));
      this.hands = this.hands.map((h) => G.sortHand(h, suit));
      this.dealPacket = 3;
      this.broadcast();
      setTimeout(() => { if (ok()) this.startPlay(); }, DEAL_MS);
    };
    if (!showFour) return second();
    this.state = 'fourResult'; // everyone sees the result of the four-card selection
    this.broadcast();
    setTimeout(() => { if (this.roundNo === round && this.state === 'fourResult') second(); }, REVEAL_MS);
  }

  startPlay() {
    this.state = 'playing';
    this.turn = this.speaker; // the opening player always leads the first trick
    this.broadcast();
    this.scheduleBot();
  }

  play(seat, card) {
    if (this.state !== 'playing' || this.busy || seat !== this.turn) return;
    const hand = this.hands[seat];
    if (!G.legalCards(hand, this.trick, this.trump, this.isOpeningLead()).includes(card)) return;
    hand.splice(hand.indexOf(card), 1);
    this.trick.push({ seat, card });

    if (this.trick.length < 4) {
      this.turn = next(this.turn); // clockwise
      this.broadcast();
      return this.scheduleBot();
    }

    const win = G.trickWinner(this.trick, this.trump);
    const team = G.teamOf(win.seat);
    this.tricksWon[team]++;
    this.history.push(team);
    this.tricksLog.push({ cards: this.trick.slice(), winner: win.seat, team });
    this.trickWinnerSeat = win.seat;
    this.turn = -1;
    this.busy = true;
    this.broadcast();

    const round = this.roundNo;
    setTimeout(() => {
      if (this.roundNo !== round || this.state !== 'playing') return; // e.g. someone gave up during the pause
      this.busy = false;
      this.lastTrick = { cards: this.trick, winner: win.seat };
      this.trick = [];
      this.trickWinnerSeat = null;
      if (this.tricksWon[team] >= G.TRICKS_TO_WIN) return this.endRound(team);
      if (this.trickCoatChance() != null) {
        this.sys(`🔥 COAT CHANCE! Team ${TEAM[team]} has won the first 6 tricks. One more for Coat Chadhana!`);
      }
      this.turn = win.seat;
      this.broadcast();
      this.scheduleBot();
    }, TRICK_PAUSE);
  }

  // House rule: the first card of the game (the opener's lead of trick 1) may not be a trump.
  isOpeningLead() { return this.tricksLog.length === 0 && this.trick.length === 0; }

  // §10.1 A team that has won the first 6 tricks is one trick from Coat Chadhana.
  trickCoatChance() {
    if (this.state !== 'playing') return null;
    const [a, b] = this.tricksWon;
    if (a === G.TRICKS_TO_WIN - 1 && b === 0) return 0;
    if (b === G.TRICKS_TO_WIN - 1 && a === 0) return 1;
    return null;
  }

  // --- Table rules: claim ("throw the cards") and give up ---

  // How many more tricks this player's own hand is CERTAIN to win, using only what they can know
  // (their hand + cards already collected in finished tricks). Cards on the table right now still count
  // as "outstanding", which keeps this conservative.
  //  1. Top trumps: a trump higher than every outstanding trump wins whatever trick it's played in,
  //     so holding the top k outstanding trumps = k certain tricks (each is played in a different trick).
  //  2. On lead with enough top trumps to pull every outstanding trump (each trump lead forces at least
  //     one out), ALL their trumps win, and so do their side-suit cards above every outstanding card of that suit.
  guaranteedTricks(seat) {
    if (!this.trump || seat < 0) return 0;
    const hand = this.hands[seat], rk = G.rankOf;
    const done = new Set(this.tricksLog.flatMap((t) => t.cards.map((x) => x.card)));
    const outstanding = (suit) => G.RANKS.map((r) => r + suit).filter((c) => !done.has(c) && !hand.includes(c));
    const maxRank = (cards) => (cards.length ? Math.max(...cards.map(rk)) : -1);
    const myTrumps = hand.filter((c) => G.suitOf(c) === this.trump);
    const outT = outstanding(this.trump);
    const topRun = myTrumps.filter((c) => rk(c) > maxRank(outT)).length;
    const onLead = this.turn === seat && this.trick.length === 0;
    if (!onLead || topRun < outT.length) return topRun;
    let sure = myTrumps.length;
    for (const s of G.SUITS) {
      if (s === this.trump) continue;
      const top = maxRank(outstanding(s));
      sure += hand.filter((c) => G.suitOf(c) === s && rk(c) > top).length;
    }
    return sure;
  }

  // Throwing the cards: only after the team has 4 tricks, and only when the win is guaranteed.
  canClaim(seat) {
    if (this.state !== 'playing' || this.busy || seat < 0) return false;
    const have = this.tricksWon[G.teamOf(seat)];
    if (have < CLAIM_MIN_TRICKS) return false;
    return have + this.guaranteedTricks(seat) >= G.TRICKS_TO_WIN;
  }

  claim(seat) {
    if (!this.canClaim(seat)) return;
    const hand = G.sortHand(this.hands[seat], this.trump);
    const need = G.TRICKS_TO_WIN - this.tricksWon[G.teamOf(seat)];
    this.sys(`🃏 ${this.name(seat)} threw their cards on the table: ${hand.map(pretty).join(' ')}. That hand is sure of the ${need} trick${need === 1 ? '' : 's'} their team needed.`);
    this.endRound(G.teamOf(seat), { how: 'claim', seat, hand, need });
  }

  // Giving up needs the partner's OK. A bot partner (or a bot playing for an absent one) agrees at once.
  // If the partner asks while a request from the other side is open, that counts as agreeing.
  concede(seat) {
    if (!['dealing', 'trump', 'fourResult', 'playing'].includes(this.state) || seat < 0) return;
    const mate = partnerOf(seat), req = this.giveUp;
    if (req && req.seat === seat) return; // already waiting
    if ((req && req.seat === mate) || this.isBotSeat(mate)) {
      const by = req && req.seat === mate ? mate : seat;
      this.clearGiveUp();
      this.sys(`🏳️ ${this.name(by)} gave up the game for Team ${TEAM[G.teamOf(seat)]}${this.isBotSeat(mate) && by === seat ? '' : ` and ${this.name(partnerOf(by))} agreed`}.`);
      return this.endRound(1 - G.teamOf(seat), { how: 'concede', seat: by });
    }
    this.clearGiveUp();
    const round = this.roundNo;
    this.giveUp = { seat, timer: setTimeout(() => {
      if (this.roundNo !== round || !this.giveUp || this.giveUp.seat !== seat) return;
      this.giveUp = null;
      this.sys(`${this.name(mate)} didn't answer, so ${this.name(seat)}'s request to give up was dropped.`);
      this.broadcast();
    }, GIVEUP_ASK_MS) };
    this.sys(`🏳️ ${this.name(seat)} wants to give up this game. Waiting for ${this.name(mate)} to agree.`);
    this.broadcast();
  }

  // The partner says no, or the asker takes it back.
  rejectConcede(seat) {
    const req = this.giveUp;
    if (!req || (seat !== req.seat && seat !== partnerOf(req.seat))) return;
    this.clearGiveUp();
    this.sys(seat === req.seat ? `${this.name(seat)} took back the request to give up.` : `${this.name(seat)} said no. The game goes on!`);
    this.broadcast();
  }

  clearGiveUp() {
    if (this.giveUp) clearTimeout(this.giveUp.timer);
    this.giveUp = null;
  }

  endRound(team, end = { how: 'tricks' }) {
    this.busy = false;
    this.clearGiveUp();
    // §10.1 Trick-based Coat Chadhana: the first seven tricks, opponents with none (7–0). Only by actually playing them.
    const coatTricks = end.how === 'tricks' && this.tricksWon[1 - team] === 0;
    // §10.2 Game-based Coat Chadhana: seven consecutive game wins.
    const gs = this.gameStreak;
    if (gs.team === team) gs.len++; else { gs.team = team; gs.len = 1; }
    const coatGames = gs.len >= 7;
    const streakLen = gs.len;
    if (coatGames) gs.len = 0; // the streak is cashed in; a new one starts from zero
    this.score.games[team]++;
    if (coatTricks) this.score.coats[team]++;
    if (coatGames) this.score.coats[team]++;
    const callerTeam = G.teamOf(this.speaker);
    // House rule: opening team wins → same opening player. Loses → passes to the next player clockwise (left).
    if (team !== callerTeam) this.speaker = next(this.speaker);
    this.result = {
      team, coatTricks, coatGames, streakLen, tricks: this.tricksWon.slice(), callerTeam, nextSpeaker: this.speaker,
      how: end.how, bySeat: end.seat ?? null, claimHand: end.hand || null, claimNeed: end.need ?? null,
    };
    this.trick = [];
    this.trickWinnerSeat = null;
    this.turn = -1;
    this.state = 'roundOver';
    const how = end.how === 'claim' ? ' by throwing the cards' : end.how === 'concede' ? ' (the other team gave up)' : '';
    this.sys(`Team ${TEAM[team]} wins game ${this.roundNo}${how} (${this.tricksWon[team]}–${this.tricksWon[1 - team]}).`);
    if (coatTricks) this.sys(`👑 COAT CHADHANA! Team ${TEAM[team]} took the first 7 tricks. 7–0!`);
    if (coatGames) this.sys(`👑 COAT CHADHANA! Team ${TEAM[team]} won 7 games in a row!`);
    this.sys(`Next game: ${this.name(this.speaker)} is the opening player.`);
    this.broadcast();
  }

  scheduleBot() {
    const round = this.roundNo, state = this.state;

    if (state === 'guess') {
      // Either partner may guess; a bot only guesses if no human on that team can.
      const seats = [this.guessTeam, this.guessTeam + 2];
      if (seats.some((s) => this.activeHuman(s))) return;
      const s = seats.find((x) => this.isBotSeat(x));
      if (s === undefined) return;
      return setTimeout(() => {
        if (this.roundNo === round && this.state === 'guess' && !seats.some((x) => this.activeHuman(x))) {
          this.makeGuess(s, crypto.randomInt(2) ? 'red' : 'black');
        }
      }, BOT_DELAY * 1.5);
    }

    if (state === 'trump') {
      const s = this.trumpTurn, stage = this.trumpStage;
      if (s < 0 || !this.isBotSeat(s)) return;
      return setTimeout(() => {
        if (this.roundNo !== round || this.state !== 'trump' || this.trumpTurn !== s || this.trumpStage !== stage || !this.isBotSeat(s)) return;
        const hand = this.hands[s];
        if (stage === 'method') return this.chooseMethod(s, crypto.randomInt(2) ? 'majority' : 'highest'); // blind choice
        if (stage === 'free') return this.chooseTrump(s, G.botChooseTrump(hand));
        const suit = G.botTrumpDecision(hand, true);
        if (suit) return this.chooseTrump(s, suit);
        if (stage === 'speaker') this.pass(s); else this.requestFour(s);
      }, BOT_DELAY * 1.5);
    }

    const s = this.turn;
    if (state !== 'playing' || s < 0 || !this.isBotSeat(s)) return;
    setTimeout(() => {
      if (this.roundNo !== round || this.state !== 'playing' || this.turn !== s || !this.isBotSeat(s)) return;
      if (this.canClaim(s)) return this.claim(s);
      this.play(s, G.botPlay(s, this.hands[s], this.trick, this.trump, this.isOpeningLead()));
    }, BOT_DELAY);
  }

  // Table rule: the opener's partner may not look at their first 5 cards until the opener passes
  // (or declares trump). Otherwise they could say "pass it to me". Opponents see theirs as usual.
  handHiddenFor(seat) {
    if (this.speaker == null || seat !== partnerOf(this.speaker) || this.trump) return false;
    return this.state === 'dealing' || (this.state === 'trump' && this.trumpStage === 'speaker');
  }

  // --- views ---
  viewFor(seat) {
    const inGame = this.state !== 'lobby';
    const hidden = this.handHiddenFor(seat);
    const myTeam = G.teamOf(seat);
    const gs = this.gameStreak;
    return {
      code: this.code,
      you: seat,
      hostSeat: this.hostSeat,
      state: this.state,
      players: this.seats.map((p) => p && {
        name: p.name, isBot: p.isBot, connected: p.connected, botControl: !!p.botControl,
      }),
      hand: inGame && !hidden ? this.hands[seat] : [], // only your own cards; everyone else (incl. partner) stays hidden
      handHidden: hidden, // opener's partner: own cards stay face down until the opener passes
      legal: this.state === 'playing' && this.turn === seat ? G.legalCards(this.hands[seat], this.trick, this.trump, this.isOpeningLead()) : [],
      openingLead: this.state === 'playing' && this.isOpeningLead(),
      canClaim: this.canClaim(seat),
      claimSure: this.state === 'playing' ? this.guaranteedTricks(seat) : 0,
      handCounts: inGame ? this.hands.map((h) => h.length) : [0, 0, 0, 0],
      guessTeam: this.guessTeam ?? null,
      guess: this.state === 'guess' ? null : this.guess || null,
      speaker: this.speaker,
      trumpStage: this.trumpStage ?? null,
      trumpTurn: this.trumpTurn ?? -1,
      four: this.four || null, // the four revealed cards are public
      caller: this.caller ?? null,
      trump: ['fourResult', 'dealing', 'playing', 'roundOver'].includes(this.state) ? this.trump : null,
      dealPacket: this.state === 'dealing' ? this.dealPacket : null,
      turn: this.turn ?? -1,
      trick: this.trick || [],
      trickWinnerSeat: this.trickWinnerSeat ?? null,
      lastTrick: this.lastTrick || null,
      teamTricks: inGame ? this.tricksLog.filter((t) => t.team === myTeam) : [], // only your team's made hands
      tricksWon: this.tricksWon || [0, 0],
      // Public: how many tricks each player has collected (shown as face-down piles; cards stay hidden)
      seatTricks: [0, 1, 2, 3].map((s) => (inGame ? this.tricksLog.filter((t) => t.winner === s).length : 0)),
      coatChance: this.trickCoatChance(),                     // 6–0 in tricks: the 7th trick is a Coat
      gameStreak: { team: gs.team, len: gs.len },             // 6 straight games: this game could be a Coat
      gameCoatChance: ['guess', 'reveal', 'dealing', 'trump', 'fourResult', 'playing'].includes(this.state) && gs.len === 6 ? gs.team : null,
      score: this.score,
      result: this.result || null,
      roundNo: this.roundNo,
      giveUp: this.giveUp ? { seat: this.giveUp.seat } : null,
    };
  }

  sendAll(msg) {
    const data = JSON.stringify(msg);
    for (const p of this.seats) if (p && !p.isBot && p.ws && p.ws.readyState === 1) p.ws.send(data);
  }

  broadcast() {
    this.lastActive = Date.now();
    this.seats.forEach((p, s) => {
      if (p && !p.isBot && p.ws && p.ws.readyState === 1) {
        p.ws.send(JSON.stringify({ type: 'state', state: this.viewFor(s) }));
      }
    });
  }
}

// ---------- WebSocket protocol ----------
const wss = new WebSocketServer({ server, perMessageDeflate: { threshold: 512 } }); // compress state updates

function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function cleanName(n) { return String(n || '').trim().slice(0, 16) || 'Player'; }

wss.on('connection', (ws) => {
  ws.room = null; ws.seat = -1; ws.lastChat = 0;
  send(ws, { type: 'hello', build: BUILD });

  const attach = (room, seat) => {
    ws.room = room; ws.seat = seat;
    const p = room.seats[seat];
    send(ws, { type: 'joined', code: room.code, token: p.token });
    send(ws, { type: 'chatHistory', items: room.chat });
    room.broadcast();
  };

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const room = ws.room, seat = ws.seat;
    const isHost = room && seat === room.hostSeat;

    switch (msg.type) {
      case 'create': {
        const r = new Room(makeCode());
        rooms.set(r.code, r);
        const s = r.addHuman(cleanName(msg.name), ws);
        r.hostSeat = s;
        attach(r, s);
        return r.sys(`${r.name(s)} created the room.`);
      }
      case 'join': {
        const r = rooms.get(String(msg.code || '').toUpperCase().trim());
        if (!r) return send(ws, { type: 'error', message: 'Room not found.' });
        if (r.state !== 'lobby') return send(ws, { type: 'error', message: 'That game has already started.' });
        const s = r.addHuman(cleanName(msg.name), ws);
        if (s === -1) return send(ws, { type: 'error', message: 'Room is full.' });
        attach(r, s);
        return r.sys(`${r.name(s)} joined.`);
      }
      case 'resume': {
        const r = rooms.get(msg.code);
        const s = r ? r.seatOfToken(msg.token) : -1;
        if (s === -1) return send(ws, { type: 'resumeFailed' });
        const p = r.seats[s];
        if (p.ws && p.ws !== ws) try { p.ws.close(); } catch {}
        clearTimeout(p.timer);
        Object.assign(p, { ws, connected: true, botControl: false });
        return attach(r, s);
      }
      case 'leave': {
        if (!room) return;
        const p = room.seats[seat];
        room.sys(`${p.name} left${room.state === 'lobby' ? '' : ', and a bot takes over'}.`);
        if (room.state === 'lobby') room.removeSeat(seat);
        else Object.assign(p, { ws: null, connected: false, botControl: true, token: null });
        ws.room = null; ws.seat = -1;
        room.broadcast();
        room.scheduleBot();
        return;
      }
      case 'chat': {
        if (!room) return;
        const text = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        const now = Date.now();
        if (!text || now - ws.lastChat < 400) return;
        ws.lastChat = now;
        return room.addChat({ seat, name: room.name(seat), text });
      }
      case 'sfx': {
        if (!room) return;
        const id = String(msg.id || '');
        const ok = SFX_BUILTIN.includes(id) || soundClips().some((c) => c.id === id);
        const now = Date.now();
        if (!ok || now - (ws.lastSfx || 0) < SFX_GAP_MS) return;
        ws.lastSfx = now;
        return room.sendAll({ type: 'sfx', id, seat, name: room.name(seat) });
      }
      case 'addBot':
        if (isHost && room.state === 'lobby') { room.addBot(); room.broadcast(); }
        return;
      case 'kick':
        if (isHost && room.state === 'lobby' && msg.seat !== seat && room.seats[msg.seat]) {
          const p = room.seats[msg.seat];
          if (p.ws) { send(p.ws, { type: 'kicked' }); p.ws.room = null; }
          room.removeSeat(msg.seat);
          room.broadcast();
        }
        return;
      case 'swap':
        // Host moves a player between seats (to choose teams).
        if (isHost && room.state === 'lobby') {
          const a = msg.from, b = msg.to;
          if ([a, b].every((x) => Number.isInteger(x) && x >= 0 && x < 4)) {
            [room.seats[a], room.seats[b]] = [room.seats[b], room.seats[a]];
            if (room.hostSeat === a) room.hostSeat = b; else if (room.hostSeat === b) room.hostSeat = a;
            room.seats.forEach((p, i) => { if (p && p.ws) p.ws.seat = i; });
            room.broadcast();
          }
        }
        return;
      case 'start':
        if (isHost && room.state === 'lobby' && room.seats.every(Boolean)) room.startRound();
        return;
      case 'guess':
        if (room) room.makeGuess(seat, msg.color);
        return;
      case 'trump':
        if (room) room.chooseTrump(seat, msg.suit);
        return;
      case 'pass':
        if (room) room.pass(seat);
        return;
      case 'requestFour':
        if (room) room.requestFour(seat);
        return;
      case 'method':
        if (room) room.chooseMethod(seat, msg.method);
        return;
      case 'play':
        if (room) room.play(seat, msg.card);
        return;
      case 'claim':
        if (room) room.claim(seat);
        return;
      case 'concede':
        if (room) room.concede(seat);
        return;
      case 'concedeNo':
        if (room) room.rejectConcede(seat);
        return;
      case 'next':
        if (room && room.state === 'roundOver') room.startRound();
        return;
    }
  });

  ws.on('close', () => {
    const room = ws.room;
    if (!room) return;
    const p = room.seats[ws.seat];
    if (!p || p.ws !== ws) return;
    p.ws = null;
    p.connected = false;
    if (room.state === 'lobby') {
      // Give them a moment to refresh before freeing the seat.
      p.timer = setTimeout(() => {
        if (!p.connected && room.seats.includes(p)) { room.removeSeat(room.seats.indexOf(p)); room.broadcast(); }
      }, 10_000);
    } else {
      p.timer = setTimeout(() => {
        if (!p.connected) { p.botControl = true; room.broadcast(); room.scheduleBot(); }
      }, TAKEOVER_MS);
    }
    room.broadcast();
  });
});

// Clean up abandoned rooms.
setInterval(() => {
  for (const [code, r] of rooms) {
    const anyone = r.seats.some((p) => p && !p.isBot && p.connected);
    if (!anyone && Date.now() - r.lastActive > ROOM_IDLE_MS) rooms.delete(code);
  }
}, 60_000);

server.listen(PORT, () => {
  console.log(`\n  Court Piece is running!\n`);
  console.log(`  On this computer:   http://localhost:${PORT}`);
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === 'IPv4' && !i.internal) console.log(`  On your Wi-Fi/LAN:  http://${i.address}:${PORT}`);
    }
  }
  console.log('');
});
