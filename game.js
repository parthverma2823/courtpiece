// Pure Court Piece rules + bot logic. No networking here.
const crypto = require('crypto');

const SUITS = ['S', 'H', 'D', 'C'];
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const TRICKS_TO_WIN = 7;

const suitOf = (c) => c.slice(-1);
const rankOf = (c) => RANKS.indexOf(c.slice(0, -1));
const teamOf = (seat) => seat % 2;
const colorOf = (c) => (/[HD]$/.test(c) ? 'red' : 'black');

// Fisher–Yates shuffle driven by the OS's cryptographically secure RNG,
// so every one of the 52! orderings is equally likely and unpredictable.
function newDeck() {
  const deck = [];
  for (const s of SUITS) for (const r of RANKS) deck.push(r + s);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

// Length of the current winning streak at the end of a trick history (array of team ids).
function streak(history) {
  if (!history.length) return { team: null, len: 0 };
  const team = history[history.length - 1];
  let len = 0;
  for (let i = history.length - 1; i >= 0 && history[i] === team; i--) len++;
  return { team, len };
}

function sortHand(hand, trump) {
  // Group by suit (trump first), high to low within suit.
  const order = trump ? [trump, ...SUITS.filter((s) => s !== trump)] : SUITS;
  return hand.slice().sort((a, b) => {
    const d = order.indexOf(suitOf(a)) - order.indexOf(suitOf(b));
    return d !== 0 ? d : rankOf(b) - rankOf(a);
  });
}

// opening = the very first lead of the game: it may not be a trump (house rule), unless the hand is all trumps.
function legalCards(hand, trick, trump = null, opening = false) {
  if (trick.length === 0) {
    if (opening && trump) {
      const nonTrump = hand.filter((c) => suitOf(c) !== trump);
      if (nonTrump.length) return nonTrump;
    }
    return hand.slice();
  }
  const led = suitOf(trick[0].card);
  const follow = hand.filter((c) => suitOf(c) === led);
  return follow.length ? follow : hand.slice();
}

// Does card a beat card b, given the led suit and trump?
function beats(a, b, led, trump) {
  const sa = suitOf(a), sb = suitOf(b);
  if (sa === sb) return rankOf(a) > rankOf(b);
  if (sa === trump) return true;
  if (sb === trump) return false;
  return sa === led; // b is off-suit non-trump
}

function trickWinner(trick, trump) {
  const led = suitOf(trick[0].card);
  let best = trick[0];
  for (const t of trick.slice(1)) if (beats(t.card, best.card, led, trump)) best = t;
  return best;
}

// Four-Card Trump Selection (rulebook §5).
//  majority → suit appearing most often among the 4 revealed cards
//  highest  → suit of the highest-ranking revealed card
// A tie is broken with the other method. If still tied, returns null: the opening player chooses any suit.
function resolveFour(cards, method) {
  const suits = [...new Set(cards.map(suitOf))];
  const count = (s) => cards.filter((c) => suitOf(c) === s).length;
  const best = (s) => Math.max(...cards.filter((c) => suitOf(c) === s).map(rankOf));
  const byCount = (pool) => { const m = Math.max(...pool.map(count)); return pool.filter((s) => count(s) === m); };
  const byBest = (pool) => { const m = Math.max(...pool.map(best)); return pool.filter((s) => best(s) === m); };
  let pool = method === 'majority' ? byCount(suits) : byBest(suits);
  if (pool.length > 1) pool = method === 'majority' ? byBest(pool) : byCount(pool);
  return pool.length === 1 ? pool[0] : null;
}

// ---------- Bot logic ----------

function suitStrength(hand, s) {
  const cards = hand.filter((c) => suitOf(c) === s);
  return cards.length * 20 + cards.reduce((n, c) => n + rankOf(c), 0);
}

// Returns a suit, or null to pass. Passing is only allowed when canPass.
function botTrumpDecision(hand5, canPass) {
  const suit = botChooseTrump(hand5);
  const n = hand5.filter((c) => suitOf(c) === suit).length;
  const strong = n >= 3 || (n === 2 && suitStrength(hand5, suit) >= 60);
  return strong || !canPass ? suit : null;
}

function botChooseTrump(hand5) {
  let best = SUITS[0], bestScore = -1;
  for (const s of SUITS) {
    const cards = hand5.filter((c) => suitOf(c) === s);
    const score = cards.length * 20 + cards.reduce((n, c) => n + rankOf(c), 0);
    if (score > bestScore) { bestScore = score; best = s; }
  }
  return best;
}

function lowest(cards, trump) {
  // Prefer throwing a low non-trump.
  const nonTrump = cards.filter((c) => suitOf(c) !== trump);
  const pool = nonTrump.length ? nonTrump : cards;
  return pool.reduce((lo, c) => (rankOf(c) < rankOf(lo) ? c : lo));
}

function botPlay(seat, hand, trick, trump, opening = false) {
  const legal = legalCards(hand, trick, trump, opening);
  if (legal.length === 1) return legal[0];

  if (trick.length === 0) {
    // Lead an off-suit ace if we have one, otherwise a low off-suit card.
    const aces = legal.filter((c) => rankOf(c) === 12 && suitOf(c) !== trump);
    if (aces.length) return aces[0];
    return lowest(legal, trump);
  }

  const led = suitOf(trick[0].card);
  const winning = trickWinner(trick, trump);
  const partnerWinning = teamOf(winning.seat) === teamOf(seat);
  const isLast = trick.length === 3;

  if (partnerWinning && (isLast || rankOf(winning.card) >= 11 || suitOf(winning.card) === trump)) {
    return lowest(legal, trump);
  }

  const winners = legal.filter((c) => beats(c, winning.card, led, trump));
  if (winners.length) {
    // Cheapest card that wins; when not last, prefer a strong card in the led suit.
    return winners.reduce((lo, c) => {
      const loT = suitOf(lo) === trump, cT = suitOf(c) === trump;
      if (loT !== cT) return cT ? lo : c;
      return rankOf(c) < rankOf(lo) ? c : lo;
    });
  }
  return lowest(legal, trump);
}

module.exports = {
  SUITS, RANKS, TRICKS_TO_WIN,
  suitOf, rankOf, teamOf, colorOf, streak,
  newDeck, sortHand, legalCards, trickWinner, resolveFour, botChooseTrump, botTrumpDecision, botPlay,
};
