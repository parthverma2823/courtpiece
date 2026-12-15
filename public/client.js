(() => {
  const $ = (id) => document.getElementById(id);
  const $$ = (sel) => document.querySelectorAll(sel);
  const SUIT_SYM = { S: '♠', H: '♥', D: '♦', C: '♣' };
  const SUIT_NAME = { S: 'Spades', H: 'Hearts', D: 'Diamonds', C: 'Clubs' };
  const TEAM = ['A', 'B'];

  let ws = null;
  let S = null;            // latest state from server
  let prev = null;         // previous state (for sounds/animations)
  let swapFrom = null;     // lobby seat selected for swapping
  let retry = 0;
  let wantSession = loadSession();
  let chatOpen = false, unread = 0;
  let chatItems = [];
  let pending = null;          // card played optimistically, waiting for the server: {card, ghost, timer}
  let optimisticCard = null;   // last card we animated locally (so its sound isn't played twice)
  const EASE_OUT = 'cubic-bezier(.2,.8,.3,1)';
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------- storage helpers ----------
  function store(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }
  function read(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function loadSession() { try { return JSON.parse(read('cp.session')); } catch { return null; } }
  function saveSession(s) { wantSession = s; store('cp.session', s ? JSON.stringify(s) : null); }

  // ---------- Sound (synthesized, no audio files) ----------
  const Sound = {
    ctx: null,
    muted: read('cp.muted') === '1',
    unlock() {
      try {
        if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
        if (this.ctx.state === 'suspended') this.ctx.resume();
      } catch {}
    },
    // One shared second of white noise, generated once and reused by every whoosh.
    noise() {
      const ctx = this.ctx;
      if (!this.buf) {
        this.buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
        const d = this.buf.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      }
      const src = ctx.createBufferSource();
      src.buffer = this.buf;
      return src;
    },
    // A filtered noise sweep = "whoosh".
    whoosh({ dur = 0.28, from = 2800, to = 500, vol = 0.45, q = 1.2, delay = 0 } = {}) {
      if (this.muted || !this.ctx) return;
      const ctx = this.ctx, t = ctx.currentTime + delay;
      const src = this.noise();
      const f = ctx.createBiquadFilter();
      f.type = 'bandpass'; f.Q.value = q;
      f.frequency.setValueAtTime(from, t);
      f.frequency.exponentialRampToValueAtTime(to, t + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + dur * 0.25);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(f).connect(g).connect(ctx.destination);
      src.start(t, Math.random() * 0.5); src.stop(t + dur + 0.02);
    },
    tone(freq, dur = 0.15, delay = 0, type = 'sine', vol = 0.2) {
      if (this.muted || !this.ctx) return;
      const ctx = this.ctx, t = ctx.currentTime + delay;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type; o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(ctx.destination);
      o.start(t); o.stop(t + dur + 0.02);
    },
    play() { this.whoosh({ dur: 0.26, from: 3200, to: 700, vol: 0.5 }); },
    sweep() { this.whoosh({ dur: 0.5, from: 1200, to: 250, vol: 0.4, q: 0.8 }); },
    shuffle() { for (let i = 0; i < 9; i++) this.whoosh({ dur: 0.09, from: 4500, to: 2200, vol: 0.18, q: 2, delay: i * 0.055 }); },
    deal(n = 8) { for (let i = 0; i < n; i++) this.whoosh({ dur: 0.14, from: 3800, to: 1400, vol: 0.25, delay: i * 0.08 }); },
    flip() { this.whoosh({ dur: 0.35, from: 900, to: 3500, vol: 0.4 }); },
    good() { [523, 659, 784].forEach((f, i) => this.tone(f, 0.18, 0.9 + i * 0.09)); },
    bad() { [392, 311].forEach((f, i) => this.tone(f, 0.25, 0.9 + i * 0.14, 'triangle')); },
    alarm() { for (let i = 0; i < 3; i++) { this.tone(880, 0.12, i * 0.22, 'square', 0.08); this.tone(660, 0.12, i * 0.22 + 0.11, 'square', 0.08); } },
    win() { [523, 659, 784, 1047].forEach((f, i) => this.tone(f, 0.25, i * 0.12, 'triangle', 0.18)); },
    pop() { this.tone(1200, 0.06, 0, 'sine', 0.12); },
    // "Ti-ding": your turn while you're in another tab or app
    ding() { this.tone(1319, 0.18, 0, 'sine', 0.32); this.tone(1760, 0.45, 0.13, 'sine', 0.32); },
    // Coat Chadhana: royal fanfare, then fireworks (rocket whistles + bangs)
    fanfare() {
      [[523, 0], [523, .14], [523, .28], [659, .42], [784, .7], [659, .98], [784, 1.12], [1047, 1.4]].forEach(([f, t]) => {
        this.tone(f, 0.24, t, 'triangle', 0.22);
        this.tone(f / 2, 0.24, t, 'sawtooth', 0.05);
      });
      [1047, 1319, 1568].forEach((f) => this.tone(f, 1.4, 1.4, 'triangle', 0.13));
      for (let i = 0; i < 6; i++) {
        this.whoosh({ dur: 0.5, from: 600, to: 5200, vol: 0.22, q: 3, delay: 2 + i * 0.38 });
        this.whoosh({ dur: 0.4, from: 2600, to: 200, vol: 0.45, q: 0.5, delay: 2.45 + i * 0.38 });
      }
    },
    // The team a Coat lands on: a sad slide down
    // A card hitting the table: low thump + short slap of noise
    thud(delay = 0, big = false) {
      if (this.muted || !this.ctx) return;
      this.tone(big ? 70 : 110, big ? 0.35 : 0.16, delay, 'sine', big ? 0.5 : 0.3);
      this.whoosh({ dur: big ? 0.25 : 0.1, from: 1800, to: 300, vol: big ? 0.5 : 0.3, q: 0.7, delay });
    },
    // Pitch glide (for the soundboard's synth effects)
    glide(from, to, dur, delay = 0, type = 'sine', vol = 0.2) {
      if (this.muted || !this.ctx) return;
      const ctx = this.ctx, t = ctx.currentTime + delay;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(from, t);
      o.frequency.exponentialRampToValueAtTime(to, t + dur);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(ctx.destination);
      o.start(t); o.stop(t + dur + 0.02);
    },
    airhorn() {
      [0, 0.32, 0.64].forEach((d, i) => [466, 587, 698].forEach((f) => this.tone(f, i === 2 ? 0.75 : 0.26, d, 'sawtooth', 0.07)));
    },
    rimshot() { // ba-dum-tss
      this.glide(190, 90, 0.18, 0, 'sine', 0.5);
      this.glide(150, 70, 0.22, 0.2, 'sine', 0.5);
      this.whoosh({ dur: 0.7, from: 9000, to: 6000, vol: 0.35, q: 0.7, delay: 0.42 });
    },
    drumroll() {
      for (let i = 0; i < 22; i++) this.whoosh({ dur: 0.06, from: 2200, to: 1400, vol: 0.12 + i * 0.012, q: 1.5, delay: i * 0.055 });
      this.glide(140, 60, 0.3, 1.25, 'sine', 0.5);
      this.whoosh({ dur: 1.1, from: 8000, to: 4000, vol: 0.4, q: 0.6, delay: 1.25 });
    },
    boing() {
      this.glide(180, 720, 0.12, 0, 'sine', 0.3);
      this.glide(720, 260, 0.45, 0.12, 'triangle', 0.25);
    },
    sadTrombone() { [392, 370, 349, 311].forEach((f, i) => this.tone(f, i === 3 ? 0.9 : 0.32, i * 0.36, 'sawtooth', 0.07)); },
  };
  window.addEventListener('pointerdown', () => Sound.unlock(), { capture: true });
  window.addEventListener('keydown', () => Sound.unlock(), { capture: true });

  // ---------- connection ----------
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}`);
    ws.onopen = () => {
      retry = 0;
      $('connBar').classList.add('hidden');
      if (wantSession) send({ type: 'resume', ...wantSession });
    };
    ws.onmessage = (e) => handle(JSON.parse(e.data));
    ws.onclose = () => {
      if (S) $('connBar').classList.remove('hidden');
      setTimeout(connect, Math.min(5000, 500 * 2 ** retry++));
    };
  }
  function send(msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); else toast('Not connected yet…'); }

  // If the server was updated while this tab was open, reload to get the matching code.
  // (Your seat is kept: the session token is in localStorage, so you rejoin automatically.)
  const MY_BUILD = document.querySelector('meta[name="build"]')?.content;
  function checkBuild(build) {
    if (!build || build === MY_BUILD) { try { sessionStorage.removeItem('cp.reloaded'); } catch {} return; }
    let tried = null;
    try { tried = sessionStorage.getItem('cp.reloaded'); } catch {}
    if (tried === build) return; // already reloaded once for this build; don't loop
    try { sessionStorage.setItem('cp.reloaded', build); } catch {}
    location.reload();
  }

  function handle(msg) {
    switch (msg.type) {
      case 'hello':
        checkBuild(msg.build);
        break;
      case 'joined':
        saveSession({ code: msg.code, token: msg.token });
        history.replaceState(null, '', `?room=${msg.code}`);
        break;
      case 'state':
        prev = S;
        S = msg.state;
        sounds(prev, S);
        render();
        break;
      case 'chatHistory':
        chatItems = msg.items || [];
        renderChat();
        break;
      case 'chat':
        onChat(msg.item);
        break;
      case 'resumeFailed':
        saveSession(null);
        S = null; show('home');
        break;
      case 'kicked':
        saveSession(null);
        S = null; show('home');
        toast('You were removed from the room.');
        break;
      case 'error':
        toast(msg.message);
        break;
      case 'sfx':
        playSfx(msg.id);
        toast(`🎵 ${msg.seat === S?.you ? 'You' : msg.name}: ${sfxLabel(msg.id)}`);
        break;
    }
  }

  // Is it this player's move? (play a card, make the trump call, or call the toss)
  const myMove = (x) => !!x && ((x.state === 'playing' && x.turn === x.you)
    || (x.state === 'trump' && x.trumpTurn === x.you)
    || (x.state === 'guess' && x.guessTeam === x.you % 2));
  const away = () => document.hidden || !document.hasFocus();

  function sounds(a, b) {
    if (!a || !b) return;
    if (myMove(b) && !(myMove(a) && a.roundNo === b.roundNo && a.state === b.state) && away()) {
      Sound.ding();
      flashTitle();
    }
    if (b.state === 'guess' && (a.state !== 'guess' || a.roundNo !== b.roundNo)) Sound.shuffle();
    if (b.state === 'reveal' && a.state !== 'reveal') {
      Sound.flip();
      if (b.guess && b.guess.seat === b.you) b.guess.correct ? Sound.good() : Sound.bad(); // only the guesser hears it
    }
    if (b.state === 'trump' && a.state === 'trump' && b.trumpTurn !== a.trumpTurn) Sound.pop();
    if (b.four && !a.four) Sound.flip();
    if (b.state === 'fourResult' && a.state !== 'fourResult') Sound.good();
    const last = b.trick[b.trick.length - 1];
    if (b.trick.length > a.trick.length && !(last.seat === b.you && last.card === optimisticCard)) Sound.play();
    if (b.trickWinnerSeat != null && a.trickWinnerSeat == null) setTimeout(() => Sound.sweep(), 700);
    if (b.coatChance != null && a.coatChance == null) Sound.alarm();
    if (b.state === 'roundOver' && a.state !== 'roundOver') {
      const r = b.result;
      if (r && (r.coatTricks || r.coatGames)) (r.team === b.you % 2 ? Sound.fanfare() : Sound.sadTrombone());
      else Sound.win();
    }
  }

  // ---------- Soundboard ----------
  const SFX_BUILTIN = [
    { id: 'airhorn', label: '📯 Airhorn' }, { id: 'rimshot', label: '🥁 Ba-dum-tss' }, { id: 'drumroll', label: '🥁 Drum roll' },
    { id: 'boing', label: '🤸 Boing' }, { id: 'trombone', label: '😢 Wah wah' }, { id: 'fanfare', label: '🎺 Fanfare' },
  ];
  let sfxClips = [];
  const sfxAudio = new Map(); // id -> <audio>, loaded once
  const sfxLabel = (id) => (SFX_BUILTIN.find((s) => s.id === id) || sfxClips.find((s) => s.id === id) || { label: id.replace(/\.[^.]+$/, '') }).label;
  function playSfx(id) {
    if (Sound.muted) return;
    const fn = { airhorn: 'airhorn', rimshot: 'rimshot', drumroll: 'drumroll', boing: 'boing', trombone: 'sadTrombone', fanfare: 'fanfare' }[id];
    if (fn) return Sound[fn]();
    let a = sfxAudio.get(id);
    if (!a) { a = new Audio(`/sounds/${encodeURIComponent(id)}`); a.preload = 'auto'; sfxAudio.set(id, a); }
    a.currentTime = 0;
    a.volume = 0.9;
    a.play().catch(() => {});
  }
  async function loadClips() {
    try { sfxClips = await (await fetch('/sounds.json', { cache: 'no-store' })).json(); } catch { sfxClips = []; }
    const list = $('sbList');
    list.innerHTML = '';
    const add = (s, cls) => {
      const b = document.createElement('button');
      b.className = `sb-btn ${cls}`;
      b.textContent = s.label;
      b.onclick = () => { Sound.unlock(); send({ type: 'sfx', id: s.id }); };
      list.appendChild(b);
    };
    sfxClips.forEach((s) => add(s, 'clip'));
    SFX_BUILTIN.forEach((s) => add(s, ''));
    if (!sfxClips.length) list.insertAdjacentHTML('afterbegin', '<p class="muted small sb-note">Apni clips (mp3) <b>public/sounds/</b> folder me daalo, wo yahan button ban jayengi.</p>');
  }
  $('sbBtn').onclick = () => {
    const open = $('soundboard').classList.toggle('hidden') === false;
    if (open) loadClips();
  };
  $('sbClose').onclick = () => $('soundboard').classList.add('hidden');

  // Blink the tab title until the player comes back
  const baseTitle = document.title;
  let titleTimer = null;
  function flashTitle() {
    if (titleTimer) return;
    let on = false;
    titleTimer = setInterval(() => {
      if (!away()) { clearInterval(titleTimer); titleTimer = null; document.title = baseTitle; return; }
      on = !on;
      document.title = on ? '🔔 Your turn!' : baseTitle;
    }, 900);
  }

  // ---------- helpers ----------
  const rel = (seat) => (seat - S.you + 4) % 4;
  const myTeam = () => S.you % 2;
  const isRed = (c) => /[HD]$/.test(c);
  const suitOf = (c) => c.slice(-1);
  const rankOf = (c) => c.slice(0, -1);
  const nameOf = (seat) => (seat === S.you ? 'You' : S.players[seat]?.name || '—');
  const teamLabel = (t) => (t === myTeam() ? 'Your team' : 'Opponents');
  const teamNames = (t) => `${nameOf(t)} & ${nameOf(t + 2)}`;
  const pretty = (c) => rankOf(c) + SUIT_SYM[suitOf(c)];

  // Classic pip layouts (x%, y%) — bottom-half pips are drawn upside down like real cards.
  // Pip columns sit at 36%/64% so they never touch the corner indices (which occupy the outer ~22%).
  const L = 36, R = 64, T = 20, B = 80;
  const PIPS = {
    2: [[50, T], [50, B]],
    3: [[50, T], [50, 50], [50, B]],
    4: [[L, T], [R, T], [L, B], [R, B]],
    5: [[L, T], [R, T], [50, 50], [L, B], [R, B]],
    6: [[L, T], [R, T], [L, 50], [R, 50], [L, B], [R, B]],
    7: [[L, T], [R, T], [50, 35], [L, 50], [R, 50], [L, B], [R, B]],
    8: [[L, T], [R, T], [50, 35], [L, 50], [R, 50], [50, 65], [L, B], [R, B]],
    9: [[L, T], [R, T], [L, 40], [R, 40], [50, 50], [L, 60], [R, 60], [L, B], [R, B]],
    10: [[L, T], [R, T], [50, 30], [L, 40], [R, 40], [L, 60], [R, 60], [50, 70], [L, B], [R, B]],
  };
  const FACE_CROWN = { K: '♔', Q: '♕', J: '⚜' };

  // Suit symbols are drawn shapes (SVG sprite in index.html), not font glyphs, so ♠ and ♣ never look alike.
  const suitSvg = (x) => `<svg class="s" viewBox="0 0 100 100" aria-hidden="true"><use href="#suit-${x}"/></svg>`;

  function cardEl(c, extra = '', { mini = false } = {}) {
    const d = document.createElement('div');
    const r = rankOf(c), s = suitSvg(suitOf(c));
    const isTrump = S && S.trump && suitOf(c) === S.trump;
    d.className = `card suit-${suitOf(c)} ${isRed(c) ? 'red' : ''} ${isTrump ? 'trump' : ''} ${mini ? 'mini' : ''} ${extra}`;
    d.setAttribute('aria-label', `${r} of ${SUIT_NAME[suitOf(c)]}`);
    if (r === 'A' && suitOf(c) === 'S') d.classList.add('ace-spade');
    d.dataset.card = c;
    if (mini) {
      d.innerHTML = `<span class="mr">${r}</span><span class="ms">${s}</span>`;
      return d;
    }
    let body;
    if (PIPS[r]) {
      body = PIPS[r].map(([x, y]) => `<span class="p ${y > 50 ? 'inv' : ''}" style="left:${x}%;top:${y}%">${s}</span>`).join('');
    } else if (r === 'A') {
      body = `<span class="ace"><span>${s}</span></span>`;
    } else {
      // Traditional two-headed court card: the top half is mirrored upside down at the bottom.
      const half = `<span class="crown">${FACE_CROWN[r]}</span><span class="fl">${r}</span><span class="fs">${s}</span>`;
      body = `<div class="face face-${r}"><div class="half">${half}</div><div class="half flip180">${half}</div></div>`;
    }
    d.innerHTML = `<span class="corner">${r}<small>${s}</small></span>${body}<span class="corner br">${r}<small>${s}</small></span>`;
    return d;
  }
  function backEl() { const d = document.createElement('div'); d.className = 'card back'; return d; }

  function show(id) {
    for (const s of ['home', 'lobby', 'game']) $(s).classList.toggle('hidden', s !== id);
    if (id === 'home') { document.body.classList.remove('court-chance'); setChat(false); }
  }

  let toastTimer;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2600);
  }

  function inviteLink() { return `${location.origin}/?room=${S.code}`; }
  async function copy(text, okMsg) {
    try { await navigator.clipboard.writeText(text); toast(okMsg); }
    catch { prompt('Copy this:', text); }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------- render ----------
  function render() {
    if (!S) return show('home');
    if (S.state === 'lobby') { show('lobby'); renderLobby(); document.body.classList.remove('court-chance'); }
    else { show('game'); renderGame(); }
  }

  function renderLobby() {
    $('lobbyCode').textContent = S.code;
    const isHost = S.you === S.hostSeat;
    const full = S.players.every(Boolean);

    $$('#lobby .seat-slot').forEach((el) => {
      const seat = +el.dataset.seat;
      const p = S.players[seat];
      el.className = 'seat-slot';
      el.innerHTML = '';
      if (p) {
        el.classList.add('filled');
        if (seat === S.you) el.classList.add('me');
        const tags = [];
        if (seat === S.hostSeat) tags.push('Host');
        if (seat === S.you) tags.push('You');
        if (p.isBot) tags.push('Bot');
        if (!p.connected) tags.push('Disconnected');
        el.innerHTML = `<div class="name">${escapeHtml(p.name)}</div><div class="tags">Seat ${seat + 1}${tags.length ? ' · ' + tags.join(' · ') : ''}</div>`;
        if (isHost && seat !== S.you) {
          const x = document.createElement('button');
          x.className = 'x'; x.textContent = '✕'; x.title = 'Remove';
          x.onclick = (e) => { e.stopPropagation(); send({ type: 'kick', seat }); };
          el.appendChild(x);
        }
      } else {
        el.innerHTML = `<div class="tags">Seat ${seat + 1} · Empty</div>`;
        if (isHost) {
          const b = document.createElement('button');
          b.className = 'btn small add-bot'; b.textContent = '+ Add bot';
          b.onclick = (e) => { e.stopPropagation(); send({ type: 'addBot' }); };
          el.appendChild(b);
        }
      }
      if (isHost) {
        el.classList.add('selectable');
        if (swapFrom === seat) el.classList.add('selected');
        el.onclick = () => {
          if (swapFrom === null) { if (p) swapFrom = seat; }
          else { if (swapFrom !== seat) send({ type: 'swap', from: swapFrom, to: seat }); swapFrom = null; }
          renderLobby();
        };
      } else el.onclick = null;
    });

    $('swapHint').textContent = isHost
      ? (swapFrom === null ? 'Tip: tap a player, then another seat, to change teams.' : 'Now tap the seat to move them to.')
      : '';
    $('startBtn').classList.toggle('hidden', !isHost);
    $('startBtn').disabled = !full;
    $('startBtn').textContent = full ? 'Start game' : `Waiting for players (${S.players.filter(Boolean).length}/4)`;
    $('lobbyHint').textContent = isHost
      ? 'Share the code with 3 friends. You can fill empty seats with bots.'
      : 'Waiting for the host to start the game…';
  }

  // Hand order: trump suit on the far left, then suits alternate colour (black, red, black, red),
  // high to low within each suit. Missing suits are skipped while keeping colours apart where possible.
  const RANK_ORDER = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
  const isRedSuit = (s) => s === 'H' || s === 'D';
  const clashes = (order) => order.slice(1).filter((s, i) => isRedSuit(s) === isRedSuit(order[i])).length;

  // Default: trump first, then alternate colours greedily.
  function defaultOrder(suits, trump) {
    let rest = ['S', 'H', 'C', 'D'].filter((s) => suits.includes(s) && s !== trump);
    const order = [];
    let prevRed = trump ? isRedSuit(trump) : null;
    if (trump && suits.includes(trump)) order.push(trump);
    while (rest.length) {
      let i = prevRed === null ? 0 : rest.findIndex((s) => isRedSuit(s) !== prevRed);
      if (i < 0) i = 0;
      const s = rest.splice(i, 1)[0];
      order.push(s);
      prevRed = isRedSuit(s);
    }
    return order;
  }

  // Rearranged: the order with the fewest same-colour neighbours (e.g. red–black–red),
  // keeping trump as far left as that allows.
  function bestOrder(suits, trump) {
    const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
    const base = defaultOrder(suits, trump);
    // Stable sort: among equally good orders, the one closest to the default wins.
    return perms(base).sort((a, b) => clashes(a) - clashes(b) || a.indexOf(trump) - b.indexOf(trump))[0];
  }

  let altArrange = false, altRound = -1;
  function arrangeInfo(hand, trump) {
    const suits = [...new Set(hand.map(suitOf))];
    const def = defaultOrder(suits, trump), best = bestOrder(suits, trump);
    return { def, best, canImprove: clashes(best) < clashes(def) };
  }

  function displaySort(hand, trump) {
    const by = {};
    for (const c of hand) (by[suitOf(c)] ||= []).push(c);
    for (const s in by) by[s].sort((a, b) => RANK_ORDER.indexOf(rankOf(b)) - RANK_ORDER.indexOf(rankOf(a)));
    const info = arrangeInfo(hand, trump);
    const order = altArrange && info.canImprove ? info.best : info.def;
    return order.flatMap((s) => by[s]);
  }

  // ---------- motion helpers (Web Animations API: transform/opacity only, GPU-composited) ----------
  const seatRect = (seat) => $$(`.seat[data-pos="${rel(seat)}"]`)[0].getBoundingClientRect();
  const center = (r) => [r.left + r.width / 2, r.top + r.height / 2];

  function flyFrom(el, from, scale = 0.55) {
    if (reduceMotion) return;
    const [fx, fy] = center(from), [tx, ty] = center(el.getBoundingClientRect());
    el.animate(
      [{ transform: `translate(${fx - tx}px, ${fy - ty}px) scale(${scale}) rotate(-10deg)`, opacity: 0.5 },
       { transform: 'none', opacity: 1 }],
      { duration: 340, easing: EASE_OUT },
    );
  }

  function sweepTrickTo(seat) {
    if (reduceMotion) return;
    const [tx, ty] = center(seatRect(seat));
    $$('.slot .card').forEach((c) => {
      const [cx, cy] = center(c.getBoundingClientRect());
      c.animate(
        [{ transform: 'none', opacity: 1 },
         { transform: `translate(${tx - cx}px, ${ty - cy}px) scale(.3)`, opacity: 0 }],
        { duration: 450, easing: 'cubic-bezier(.5,0,.75,0)', fill: 'forwards' },
      );
    });
  }

  // Dealing: a packet of cards flies from the deck in the centre to each player in turn (opener first,
  // then clockwise). Other players get face-down cards; your own new cards fly into your hand face up.
  function animateDeal(oldCounts, newCounts) {
    const gains = newCounts.map((n, s) => n - (oldCounts[s] || 0));
    if (!gains.some((g) => g > 0)) return;
    if (reduceMotion) return;
    const deckEl = $('deckPile');
    const from = (!deckEl.classList.contains('hidden') ? deckEl : $$('.center')[0]).getBoundingClientRect();
    const [fx, fy] = center(from);
    const first = S.speaker ?? S.you;
    const STEP = 75, PAUSE = 110, FLY = 380;
    const myNew = [...$('hand').querySelectorAll('.card.dealt')];
    let t = 0;
    for (let k = 0; k < 4; k++) {
      const seat = (first + k) % 4, d = gains[seat];
      if (d <= 0) continue;
      if (seat === S.you) {
        myNew.forEach((el, i) => {
          const [tx, ty] = center(el.getBoundingClientRect());
          el.animate(
            [{ transform: `translate(${fx - tx}px, ${fy - ty}px) scale(.5) rotate(-18deg)`, opacity: 0 },
             { opacity: 1, offset: 0.12 },
             { transform: 'none', opacity: 1 }],
            { duration: FLY + 80, delay: t + i * STEP, easing: EASE_OUT, fill: 'backwards' },
          );
        });
      } else {
        const [tx, ty] = center(seatRect(seat));
        for (let i = 0; i < d; i++) {
          const g = backEl();
          g.classList.add('deal-ghost');
          g.style.left = `${fx}px`; g.style.top = `${fy}px`;
          document.body.appendChild(g);
          const a = g.animate(
            [{ transform: 'translate(-50%, -50%) rotate(0deg) scale(.9)', opacity: 1 },
             { transform: `translate(calc(-50% + ${tx - fx}px), calc(-50% + ${ty - fy}px)) rotate(${(i % 2 ? -1 : 1) * 160}deg) scale(.5)`, opacity: 0.9 }],
            { duration: FLY, delay: t + i * STEP, easing: 'cubic-bezier(.3,.6,.3,1)', fill: 'both' },
          );
          a.onfinish = () => g.remove();
        }
      }
      for (let i = 0; i < d; i++) Sound.whoosh({ dur: 0.12, from: 3800, to: 1400, vol: 0.2, delay: (t + i * STEP) / 1000 });
      t += d * STEP + PAUSE;
    }
  }

  // Play a card instantly on screen; the server confirms in the background.
  function playCard(c, el) {
    if (pending) return;
    optimisticCard = c;
    send({ type: 'play', card: c });
    $('hand').classList.remove('active');
    Sound.play();
    const r = el.getBoundingClientRect();
    const slot = $$('.slot[data-pos="0"]')[0].getBoundingClientRect();
    const ghost = cardEl(c, 'ghost');
    Object.assign(ghost.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    document.body.appendChild(ghost);
    el.style.visibility = 'hidden';
    const end = `translate(${slot.left - r.left}px, ${slot.top - r.top}px)`;
    if (reduceMotion) ghost.style.transform = end;
    else ghost.animate([{ transform: 'none' }, { transform: end }], { duration: 260, easing: EASE_OUT, fill: 'forwards' });
    // Safety net: if the server never confirms (e.g. connection drop), put things back.
    pending = { card: c, ghost, timer: setTimeout(() => { clearPending(); if (S) render(); }, 5000) };
  }
  function clearPending() {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.ghost.remove();
    pending = null;
  }

  function renderGame() {
    const me = myTeam();
    // Remember where each hand card was, so cards can glide to their new spots (FLIP).
    const oldHand = new Map();
    $$('#hand .card').forEach((el) => oldHand.set(el.dataset.card, el.getBoundingClientRect()));

    // HUD
    $('hudCode').textContent = S.code;
    const tc = $('hudTrump');
    tc.querySelector('.suit').innerHTML = S.trump ? suitSvg(S.trump) : '?';
    tc.title = S.trump ? `${SUIT_NAME[S.trump]} are trump` : 'Trump not chosen yet';
    tc.classList.toggle('red', S.trump === 'H' || S.trump === 'D');
    tc.classList.toggle('set', !!S.trump);
    const scoreHtml = (us, them) =>
      `<span class="us" title="Your team">${us}</span><span class="dash">:</span><span class="them" title="Opponents">${them}</span>`;
    $('hudTricks').innerHTML = scoreHtml(S.tricksWon[me], S.tricksWon[1 - me]);
    $('hudRounds').innerHTML = scoreHtml(S.score.games[me], S.score.games[1 - me]);

    // Coat chance. 6–0 in tricks: the whole table goes red. 6 straight games: a red banner all game.
    const cc = S.coatChance, gc = S.gameCoatChance;
    document.body.classList.toggle('court-chance', cc != null);
    $('courtBar').classList.toggle('hidden', cc == null && gc == null);
    if (cc != null) {
      $('courtBar').textContent = cc === me
        ? '🔥 COAT CHANCE! Your team won the first 6 tricks. Take this one for Coat Chadhana!'
        : '🔥 COAT CHANCE! Opponents won the first 6 tricks. Stop them!';
    } else if (gc != null) {
      $('courtBar').textContent = gc === me
        ? '🔥 COAT CHANCE! Your team has won 6 games in a row. Win this game for Coat Chadhana!'
        : '🔥 COAT CHANCE! Opponents have won 6 games in a row. Break the streak!';
    }

    // Who is deciding right now: the whole guessing team, or the one player whose trump call it is
    const isActing = (seat) => (S.state === 'guess' && seat % 2 === S.guessTeam) || (S.state === 'trump' && seat === S.trumpTurn);
    const actingLabel = S.state === 'guess' ? 'Toss'
      : S.trumpStage === 'method' ? 'Bada / Jyada' : 'Choosing trump';

    // Seats
    for (let seat = 0; seat < 4; seat++) {
      const pos = rel(seat);
      const el = $$(`.seat[data-pos="${pos}"]`)[0];
      const p = S.players[seat];
      const team = seat % 2;
      const badges = [];
      if (seat === S.caller) badges.push('<span class="badge caller">Trump caller</span>');
      if (isActing(seat)) badges.push(`<span class="badge guess">${actingLabel}</span>`);
      if (p && !p.connected && !p.isBot) badges.push(`<span class="badge off">${p.botControl ? 'Bot playing' : 'Offline'}</span>`);

      el.innerHTML = `
        <div class="pname"><span class="team-dot ${team ? 'b' : 'a'}"></span>${escapeHtml(pos === 0 ? 'You' : p?.name || '—')}</div>
        ${pos === 2 ? '<div class="pmeta">Partner</div>' : ''}
        <div class="cards-area"></div>
        <div class="pmeta">${badges.join('')}</div>`;
      const area = el.querySelector('.cards-area');
      if (pos !== 0) {
        // Everyone else's cards — partner included — are face down.
        const n = S.handCounts[seat];
        const backs = document.createElement('div');
        backs.className = 'backs';
        for (let i = 0; i < Math.min(n, 7); i++) backs.appendChild(backEl());
        area.appendChild(backs);
        area.insertAdjacentHTML('beforeend', `<div class="pmeta">${n} cards</div>`);
      }
      el.classList.toggle('turn', S.turn === seat);
      el.classList.toggle('acting', isActing(seat));
    }

    // Trick: new cards fly in from whoever played them
    const prevTrick = prev && prev.roundNo === S.roundNo ? prev.trick : [];
    const isNew = (t) => !prevTrick.some((p) => p.seat === t.seat && p.card === t.card);
    $$('.slot').forEach((s) => (s.innerHTML = ''));
    S.trick.forEach((t) => {
      const slot = $$(`.slot[data-pos="${rel(t.seat)}"]`)[0];
      const el = cardEl(t.card, t.seat === S.trickWinnerSeat ? 'winner' : '');
      slot.appendChild(el);
      if (!isNew(t)) return;
      if (t.seat === S.you && pending && pending.card === t.card) return; // already flew there locally
      if (t.seat === S.you && oldHand.has(t.card)) flyFrom(el, oldHand.get(t.card), 1);
      else flyFrom(el, seatRect(t.seat));
    });
    if (pending && (S.trick.some((t) => t.seat === S.you && t.card === pending.card) || !S.hand.includes(pending.card))) {
      clearPending();
    }
    // Finished trick: sweep the cards to the winner just before the table clears
    if (S.trickWinnerSeat != null && (!prev || prev.trickWinnerSeat == null)) {
      const w = S.trickWinnerSeat, round = S.roundNo;
      setTimeout(() => { if (S && S.roundNo === round && S.trickWinnerSeat === w) sweepTrickTo(w); }, 650);
    }

    // Center message
    let msg = '';
    const g = S.guess;
    if (S.state === 'guess' && S.guessTeam !== me) msg = `${teamNames(S.guessTeam)} are calling the toss: red or black…`;
    else if (S.state === 'reveal' && g && g.seat !== S.you) {
      msg = `${nameOf(g.seat)} called ${g.color.toUpperCase()}. Card: ${pretty(g.card)}, ${g.correct ? 'right' : 'wrong'}. ${nameOf(S.speaker)} ${S.speaker === S.you ? 'are' : 'is'} the opening player.`;
    } else if (S.state === 'trump' && S.trumpTurn !== S.you && S.trumpStage !== 'free') {
      const who = nameOf(S.trumpTurn);
      msg = S.trumpStage === 'speaker' ? `${who} is choosing trump…`
        : S.trumpStage === 'partner' ? `${nameOf(S.speaker)} passed. ${who} is choosing trump or the four-card reveal…`
        : `Four-card reveal! ${who} is choosing BADA or JYADA…`;
    } else if (S.state === 'dealing') {
      msg = S.dealPacket === 1 ? 'Dealing: 5 cards each…' : S.dealPacket === 2 ? 'Dealing: 4 more each…' : 'Dealing: the last 4 each…';
    } else if (S.trickWinnerSeat != null) msg = `${nameOf(S.trickWinnerSeat)} ${S.trickWinnerSeat === S.you ? 'win' : 'wins'} the trick`;
    $('centerMsg').textContent = msg;

    // Status line
    const st = $('status');
    const myTurn = S.state === 'playing' && S.turn === S.you;
    st.classList.toggle('your-turn', myTurn);
    if (S.state === 'guess') st.textContent = S.guessTeam === me ? 'Your team calls the toss: red or black?' : 'Waiting for the toss…';
    else if (S.state === 'reveal' || S.state === 'fourResult') st.textContent = '';
    else if (S.state === 'trump') st.textContent = S.trumpTurn === S.you ? 'Your call!' : `Waiting for ${nameOf(S.trumpTurn)}…`;
    else if (myTurn) st.textContent = S.trick.length ? `Your turn. Follow ${SUIT_NAME[suitOf(S.trick[0].card)]} if you can.`
      : S.openingLead ? `Your lead. The first card can't be a trump (${SUIT_NAME[S.trump]}).` : 'Your lead.';
    else if (S.state === 'playing' && S.turn >= 0) st.textContent = `${nameOf(S.turn)}'s turn`;
    else st.textContent = '';

    // Hand
    const hand = $('hand');
    // Compare only with this same game's hand: a card left over from the last game is NOT "already held".
    const prevHand = prev && prev.roundNo === S.roundNo ? prev.hand : [];
    const prevHandLen = prevHand.length;
    if (!prev || prev.roundNo !== S.roundNo) oldHand.clear(); // no gliding from last game's positions
    hand.innerHTML = '';
    hand.classList.toggle('active', myTurn);
    // ⇄ Rearrange: offered only when trump-first forces two same-colour suits side by side
    if (altRound !== S.roundNo) { altRound = S.roundNo; altArrange = false; }
    const arr = arrangeInfo(S.hand, S.trump);
    $('arrangeBtn').classList.toggle('hidden', !arr.canImprove);
    $('arrangeBtn').textContent = altArrange ? '↺ Trump first' : '⇄ Rearrange';
    $('arrangeBtn').title = altArrange ? 'Put the trump suit back on the left' : 'Alternate the colours (red, black, red), with trump in the middle';
    let prevSuit = null;
    displaySort(S.hand, S.trump).forEach((c, i) => {
      const legal = S.legal.includes(c);
      const isNewDeal = S.hand.length > prevHandLen && !prevHand.includes(c);
      const el = cardEl(c, `${legal ? 'legal' : ''} ${prevSuit && prevSuit !== suitOf(c) ? 'gap' : ''} ${isNewDeal ? 'dealt' : ''}`);
      prevSuit = suitOf(c);
      if (pending && pending.card === c) el.style.visibility = 'hidden';
      if (legal) el.onclick = () => playCard(c, el);
      hand.appendChild(el);
    });
    // FLIP: slide remaining cards from their old position instead of jumping.
    if (!reduceMotion) {
      hand.querySelectorAll('.card').forEach((el) => {
        const o = oldHand.get(el.dataset.card);
        if (!o) return;
        const dx = o.left - el.getBoundingClientRect().left;
        if (Math.abs(dx) < 1) return;
        const t = getComputedStyle(el).transform;
        const base = t === 'none' ? '' : t;
        el.animate([{ transform: `translateX(${dx}px) ${base}` }, { transform: base || 'none' }], { duration: 260, easing: EASE_OUT });
      });
    }
    // Opener's partner: your own cards stay face down until the opener passes (or declares trump)
    if (S.handHidden) {
      const prevBacks = prev && prev.roundNo === S.roundNo && prev.handHidden ? prev.handCounts[S.you] : 0;
      for (let i = 0; i < S.handCounts[S.you]; i++) {
        const b = backEl();
        if (i >= prevBacks) b.classList.add('dealt');
        hand.appendChild(b);
      }
    }
    const justRevealed = prev && prev.roundNo === S.roundNo && prev.handHidden && !S.handHidden
      && prev.handCounts[S.you] === S.handCounts[S.you]; // (if more cards came too, they all fly in from the deck)
    if (justRevealed && !reduceMotion) {
      hand.querySelectorAll('.card').forEach((el, i) => el.animate(
        [{ transform: 'rotateY(90deg)', opacity: 0.4 }, { transform: 'none', opacity: 1 }],
        { duration: 320, delay: i * 50, easing: EASE_OUT, fill: 'backwards' },
      ));
    }
    if (S.handHidden && S.state === 'trump') st.textContent = `${nameOf(S.speaker)} is choosing trump. Your cards open if they pass to you.`;
    if (S.hand.length === 0 && S.state === 'guess') {
      hand.innerHTML = '<span class="muted small" style="align-self:center">Cards are dealt after the red/black guess.</span>';
    }

    // The deck (gaddi) sits in the middle of the table until everyone has 13 cards
    const total = S.handCounts.reduce((a, b) => a + b, 0);
    const deckVisible = ['reveal', 'dealing', 'trump', 'fourResult'].includes(S.state) && total < 52;
    $('deckPile').classList.toggle('hidden', !deckVisible);
    // Cards fly out of the deck to each player, packet by packet
    if (prev && prev.roundNo === S.roundNo && prev.state !== 'lobby') animateDeal(prev.handCounts, S.handCounts);
    else if (prev && prev.roundNo !== S.roundNo && total > 0) animateDeal([0, 0, 0, 0], S.handCounts);

    // Overlays
    $('guessModal').classList.toggle('hidden', !(S.state === 'guess' && S.guessTeam === me));
    renderReveal();
    renderTrumpModal();
    renderFourModal();
    renderRoundOver();
    renderTeamPanel();
    renderScorePanel();
    $('claimBtn').classList.toggle('hidden', !S.canClaim);
    renderGiveUp();
  }

  // Give up needs the partner's OK: the partner gets a yes/no card, the asker sees a waiting card.
  function renderGiveUp() {
    const g = S.giveUp;
    const inGame = ['dealing', 'trump', 'fourResult', 'playing'].includes(S.state);
    const mine = g && g.seat === S.you, partners = g && g.seat === (S.you + 2) % 4;
    $('giveUpModal').classList.toggle('hidden', !(inGame && (mine || partners)));
    if (!inGame || !g) return;
    const opp = `${nameOf(1 - myTeam())} & ${nameOf(1 - myTeam() + 2)}`;
    if (partners) {
      $('guTitle').textContent = `${nameOf(g.seat)} wants to give up`;
      $('guText').textContent = `If you agree, ${opp} win this game. Do you agree?`;
      $('guYes').classList.remove('hidden');
      $('guNo').textContent = 'No, keep playing';
    } else {
      $('guTitle').textContent = 'Waiting for your partner…';
      $('guText').textContent = `${nameOf((S.you + 2) % 4)} has to agree before your team gives up.`;
      $('guYes').classList.add('hidden');
      $('guNo').textContent = 'Cancel request';
    }
  }

  // Top-right scoreboard: each duo by name, their combined face-down trick pile, games and coats.
  function renderScorePanel() {
    const me = myTeam();
    const row = (t) => {
      const mine = t === me;
      const won = S.tricksWon[t];
      let pile = '';
      for (let i = 0; i < won; i++) pile += `<i style="--i:${i}"></i>`;
      const names = `${escapeHtml(S.players[t]?.name || '—')} &amp; ${escapeHtml(S.players[t + 2]?.name || '—')}`;
      return `
        <div class="sp-row ${mine ? 'mine' : ''} ${S.result && S.state === 'roundOver' && S.result.team === t ? 'winner' : ''}">
          <div class="sp-team">
            <span class="team-dot ${t ? 'b' : 'a'}"></span>
            <span class="sp-names">${names}</span>
            ${mine ? '<span class="sp-you">YOU</span>' : ''}
          </div>
          <div class="sp-stats">
            <div class="sp-pile" title="${won} trick${won === 1 ? '' : 's'} this game">${pile || '<em>no tricks yet</em>'}<b>${won}</b></div>
            <div class="sp-num"><span>Games</span><b>${S.score.games[t]}</b></div>
            <div class="sp-num"><span>Coats</span><b>${S.score.coats[t]}</b></div>
          </div>
        </div>`;
    };
    const streak = S.gameStreak && S.gameStreak.len >= 2
      ? `<div class="sp-streak">🔥 ${S.gameStreak.team === me ? 'Your team' : 'Opponents'}: ${S.gameStreak.len} games in a row</div>` : '';
    $('scorePanel').innerHTML = `<div class="sp-head">Scoreboard · Game ${S.roundNo}</div>${row(me)}${row(1 - me)}${streak}`;
  }

  // In-app confirm dialog
  let confirmCb = null;
  function ask(title, text, yesLabel, cb) {
    $('confirmTitle').textContent = title;
    $('confirmText').textContent = text;
    $('confirmYes').textContent = yesLabel;
    confirmCb = cb;
    $('confirmModal').classList.remove('hidden');
  }
  $('confirmNo').onclick = () => { $('confirmModal').classList.add('hidden'); confirmCb = null; };
  $('confirmYes').onclick = () => { $('confirmModal').classList.add('hidden'); const cb = confirmCb; confirmCb = null; cb && cb(); };

  // Only the one player whose call it is sees the trump controls.
  function renderTrumpModal() {
    const mine = S.state === 'trump' && S.trumpTurn === S.you;
    $('trumpModal').classList.toggle('hidden', !mine);
    if (!mine) return;
    const stage = S.trumpStage;
    const pickingMethod = stage === 'method';
    $('suitPick').classList.toggle('hidden', pickingMethod);
    $('methodPick').classList.toggle('hidden', !pickingMethod);
    $('methodCards').classList.toggle('hidden', stage !== 'free');
    $('passBtn').classList.toggle('hidden', stage !== 'speaker');
    $('fourBtn').classList.toggle('hidden', stage !== 'partner');
    const partner = nameOf((S.you + 2) % 4);
    if (stage === 'speaker') {
      $('trumpTitle').textContent = 'You are the opening player';
      $('trumpHint').textContent = `Declare trump from your 5 cards, or pass the decision to ${partner} (you can only pass once).`;
      $('passBtn').textContent = `Pass to ${partner}`;
    } else if (stage === 'partner') {
      $('trumpTitle').textContent = `${nameOf(S.speaker)} passed to you`;
      $('trumpHint').textContent = `Declare trump from your 5 cards, or ask ${nameOf(S.speaker)} to reveal their next 4 cards to everyone.`;
      $('fourBtn').textContent = `Ask ${nameOf(S.speaker)} for the four-card reveal`;
    } else if (stage === 'method') {
      $('trumpTitle').textContent = 'BADA or JYADA?';
      $('trumpHint').textContent = `${partner} asked for the four-card reveal. Choose first; then your next 4 cards are opened for everyone.`;
    } else if (stage === 'free') {
      $('trumpTitle').textContent = 'Still tied: your choice';
      $('trumpHint').textContent = 'Both methods are tied, so per the rules you choose any suit as trump. Your decision is final.';
      const wrap = $('methodCards');
      if (wrap.dataset.key !== String(S.roundNo)) {
        wrap.dataset.key = String(S.roundNo);
        wrap.innerHTML = '';
        S.four.cards.forEach((c, i) => { const el = cardEl(c, 'flip'); el.style.animationDelay = `${i * 150}ms`; wrap.appendChild(el); });
      }
    }
  }

  // The four revealed cards are public: everyone sees them as soon as they're opened, and the result.
  function renderFourModal() {
    const watching = S.state === 'trump' && S.four && S.trumpStage === 'free' && S.trumpTurn !== S.you;
    const result = S.state === 'fourResult' && S.four;
    const show = watching || result;
    $('fourModal').classList.toggle('hidden', !show);
    if (!show) return;
    const f = S.four, opener = nameOf(S.speaker);
    const wrap = $('fourCards');
    const key = `${S.roundNo}|${f.trump || ''}`;
    if (wrap.dataset.key !== key) {
      const firstTime = !wrap.dataset.key || !wrap.dataset.key.startsWith(`${S.roundNo}|`);
      wrap.dataset.key = key;
      wrap.innerHTML = '';
      f.cards.forEach((c, i) => {
        const el = cardEl(c, `${firstTime ? 'flip' : ''} ${f.trump && suitOf(c) === f.trump ? 'winner' : ''}`);
        if (firstTime) el.style.animationDelay = `${i * 150}ms`;
        wrap.appendChild(el);
      });
    }
    const method = f.method === 'majority' ? 'JYADA (Suit Majority)' : 'BADA (Highest Card)';
    const said = `<b>${escapeHtml(opener)}</b> ${S.speaker === S.you ? 'said' : 'said'} <b>${method}</b>`;
    if (result) {
      $('fourWho').innerHTML = f.tied ? `${said}. It was tied, so ${escapeHtml(opener)} picked the suit` : said;
      $('fourResult').textContent = `${SUIT_SYM[S.trump]} ${SUIT_NAME[S.trump]} is trump!`;
    } else {
      $('fourWho').innerHTML = `${said}. Still tied after the tie-break`;
      $('fourResult').textContent = `${opener} is choosing any suit…`;
    }
  }

  // The full card-flip pop-up is only for the player who guessed; everyone else gets a line on the table.
  function renderReveal() {
    const show = S.state === 'reveal' && S.guess && S.guess.seat === S.you;
    $('revealModal').classList.toggle('hidden', !show);
    if (!show) return;
    const g = S.guess;
    const key = `${S.roundNo}`;
    const box = $('revealModal');
    if (box.dataset.key === key) return; // don't restart the flip animation on re-render
    box.dataset.key = key;
    $('revealWho').innerHTML = `You called <b style="color:${g.color === 'red' ? '#ff6b6b' : '#ddd'}">${g.color.toUpperCase()}</b>`;
    const wrap = $('revealCard');
    wrap.innerHTML = '';
    wrap.appendChild(cardEl(g.card));
    wrap.style.animation = 'none'; void wrap.offsetWidth; wrap.style.animation = '';
    const res = $('revealResult');
    res.textContent = g.correct ? 'You got it right!' : 'Wrong guess';
    res.className = g.correct ? 'good' : 'bad';
    $('revealNext').textContent = g.correct
      ? 'You are the opening player: you get first say on trump and lead the first trick.'
      : `${nameOf(S.speaker)} (on your left) is the opening player.`;
  }

  // ---------- COAT CHADHANA celebration ----------
  let coatShownRound = -1, confettiStop = null;

  function runConfetti(canvas, ms = 6500) {
    if (reduceMotion) return;
    const ctx = canvas.getContext('2d');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = (canvas.width = innerWidth * dpr), H = (canvas.height = innerHeight * dpr);
    const colors = ['#ffd978', '#e8c26a', '#fff6d6', '#c8102e', '#ffffff', '#ff9f43'];
    const P = Array.from({ length: 220 }, () => ({
      x: Math.random() * W, y: -Math.random() * H * 0.7,
      vx: (Math.random() - 0.5) * 2 * dpr, vy: (2 + Math.random() * 4) * dpr,
      r: (5 + Math.random() * 7) * dpr, a: Math.random() * 6.28, va: (Math.random() - 0.5) * 0.3,
      c: colors[(Math.random() * colors.length) | 0], round: Math.random() < 0.3,
    }));
    const end = performance.now() + ms;
    let raf;
    const tick = (t) => {
      ctx.clearRect(0, 0, W, H);
      let alive = 0;
      for (const p of P) {
        p.x += p.vx + Math.sin(p.a) * 0.6 * dpr; p.y += p.vy; p.a += p.va;
        if (p.y > H + 20) { if (t < end) { p.y = -20; p.x = Math.random() * W; } else continue; }
        alive++;
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.a); ctx.fillStyle = p.c;
        if (p.round) { ctx.beginPath(); ctx.arc(0, 0, p.r * 0.45, 0, 6.28); ctx.fill(); }
        else ctx.fillRect(-p.r / 2, -p.r / 4, p.r, (p.r / 2) * Math.abs(Math.cos(p.a)) + 1);
        ctx.restore();
      }
      if (alive) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    confettiStop = () => { cancelAnimationFrame(raf); ctx.clearRect(0, 0, W, H); confettiStop = null; };
  }

  function showCoat(r) {
    const me = myTeam(), won = r.team === me;
    const duo = (t) => `${nameOf(t)} & ${nameOf(t + 2)}`;
    $('coatModal').classList.toggle('losers', !won);
    $('coatKicker').textContent = won ? '' : 'Tum pe 😵';
    $('coatDuo').textContent = duo(r.team);
    $('coatHow').textContent = [r.coatTricks && 'Took the first 7 tricks: 7–0!', r.coatGames && 'Won 7 games in a row!']
      .filter(Boolean).join('  •  ');
    $('coatTally').textContent = `Coats: ${duo(me)} ${S.score.coats[me]} : ${S.score.coats[1 - me]} ${duo(1 - me)}`;
    $('coatModal').classList.remove('hidden');
    if (won) runConfetti($('confetti'));
  }
  function hideCoat() {
    $('coatModal').classList.add('hidden');
    if (confettiStop) confettiStop();
  }
  $('coatContinue').onclick = () => { hideCoat(); render(); };

  // ---------- Throwing the cards: fly from the thrower's seat and slam face up onto the table ----------
  let throwShownRound = -1, throwing = false;
  function throwCards(r) {
    const layer = $('throwLayer');
    layer.innerHTML = '';
    const cards = r.claimHand || [];
    const from = seatRect(r.bySeat);
    const table = $$('.center')[0].getBoundingClientRect();
    const n = cards.length;
    const probe = cardEl(cards[0] || 'AS');
    layer.appendChild(probe);
    const cw = probe.getBoundingClientRect().width, ch = probe.getBoundingClientRect().height;
    probe.remove();
    const step = Math.min(cw * 0.78, (table.width - cw) / Math.max(1, n - 1));
    const cx = table.left + table.width / 2, cy = table.top + table.height / 2 + ch * 0.1;
    const STAGGER = 140, FLY = 520;

    cards.forEach((c, i) => {
      const el = cardEl(c);
      const k = i - (n - 1) / 2;
      const x = cx + k * step - cw / 2, y = cy - ch / 2 + Math.abs(k) * 6; // gentle arc
      const rot = k * 4;
      Object.assign(el.style, { left: `${x}px`, top: `${y}px`, opacity: reduceMotion ? 1 : 0, transform: `rotate(${rot}deg)` });
      layer.appendChild(el);
      if (reduceMotion) return;
      const sx = from.left + from.width / 2 - (x + cw / 2), sy = from.top + from.height / 2 - (y + ch / 2);
      const spin = (i % 2 ? -1 : 1) * (360 + i * 25);
      el.animate([
        { transform: `translate(${sx}px, ${sy}px) rotate(${spin}deg) scale(.45)`, opacity: 0 },
        { transform: `translate(${sx * 0.35}px, ${sy * 0.35 - 70}px) rotate(${spin * 0.3}deg) scale(1.25)`, opacity: 1, offset: 0.6 },
        { transform: `rotate(${rot}deg) scale(.94)`, opacity: 1, offset: 0.88 },
        { transform: `rotate(${rot}deg) scale(1)`, opacity: 1 },
      ], { duration: FLY, delay: i * STAGGER, easing: 'cubic-bezier(.3,.6,.3,1)', fill: 'forwards' });
      Sound.whoosh({ dur: 0.3, from: 3000, to: 700, vol: 0.4, delay: (i * STAGGER) / 1000 });
      Sound.thud((i * STAGGER + FLY * 0.88) / 1000);
    });

    const last = (n - 1) * STAGGER + FLY;
    setTimeout(() => {
      // Final slam: big thud, the whole table shakes, dust puffs, banner
      Sound.thud(0, true);
      if (!reduceMotion) {
        $('game').animate([
          { transform: 'translate(0,0)' }, { transform: 'translate(-9px,5px)' }, { transform: 'translate(8px,-6px)' },
          { transform: 'translate(-6px,3px)' }, { transform: 'translate(3px,-2px)' }, { transform: 'translate(0,0)' },
        ], { duration: 420, easing: 'ease-out' });
        for (let i = 0; i < 18; i++) {
          const d = document.createElement('i');
          d.className = 'throw-dust';
          const a = (i / 18) * Math.PI * 2;
          d.style.left = `${cx + Math.cos(a) * (n * step * 0.5)}px`;
          d.style.top = `${cy + Math.sin(a) * ch * 0.6}px`;
          d.style.setProperty('--dx', `${Math.cos(a) * 60}px`);
          d.style.setProperty('--dy', `${Math.sin(a) * 40}px`);
          layer.appendChild(d);
        }
      }
      const banner = document.createElement('div');
      banner.className = 'throw-banner';
      banner.style.top = `${Math.max(90, cy - ch / 2 - 90)}px`;
      const who = nameOf(r.bySeat);
      banner.innerHTML = `🃏 ${r.bySeat === S.you ? 'Tumne' : `${escapeHtml(who)} ne`} patte phenk diye!<small>${escapeHtml(`${nameOf(r.team)} & ${nameOf(r.team + 2)}`)} win this game</small>`;
      layer.appendChild(banner);
    }, last);

    // Let everyone take in the table, then bring up the end-of-game card
    throwing = true;
    setTimeout(() => { throwing = false; if (S && S.state === 'roundOver') render(); }, last + 2200);
  }

  function renderRoundOver() {
    const show = S.state === 'roundOver' && S.result;
    if (!show) { hideCoat(); $('throwLayer').innerHTML = ''; throwing = false; }
    if (show && S.result.how === 'claim' && throwShownRound !== S.roundNo) {
      throwShownRound = S.roundNo;
      throwCards(S.result);
    }
    if (show && (S.result.coatTricks || S.result.coatGames) && coatShownRound !== S.roundNo) {
      coatShownRound = S.roundNo;
      showCoat(S.result);
    }
    // The normal end-of-game card waits until the celebration is dismissed
    $('roundModal').classList.toggle('hidden', !show || throwing || !$('coatModal').classList.contains('hidden'));
    if (!show) return;
    const r = S.result, me = myTeam();
    const won = r.team === me;
    const coat = r.coatTricks || r.coatGames;
    const how = [r.coatTricks && 'the first 7 tricks (7–0)', r.coatGames && '7 games in a row'].filter(Boolean).join(' and ');
    const duo = (t) => `${nameOf(t)} & ${nameOf(t + 2)}`;
    $('roundBanner').textContent = coat ? '👑' : r.how === 'claim' ? '🃏' : r.how === 'concede' ? '🏳️' : won ? '🎉' : '😔';
    let title;
    if (coat) title = won ? `COAT CHADHANA! You took ${how}!` : `Coat Chadhana! ${duo(r.team)} took ${how}.`;
    else if (r.how === 'claim') title = `${nameOf(r.bySeat)} threw the cards. ${won ? 'Your team wins!' : `${duo(r.team)} win.`}`;
    else if (r.how === 'concede') title = r.bySeat === S.you ? 'You gave up this game.' : `${nameOf(r.bySeat)} gave up. ${won ? 'Your team wins!' : `${duo(r.team)} win.`}`;
    else title = won ? 'Your team wins the game!' : `${duo(r.team)} win the game.`;
    $('roundTitle').textContent = title;
    const kept = r.team === r.callerTeam;
    const streak = !r.coatGames && r.streakLen >= 2 ? ` ${won ? 'Your team' : 'They'} won ${r.streakLen} games in a row.` : '';
    const trumpLine = S.trump ? ` ${nameOf(S.caller)} declared ${SUIT_NAME[S.trump]}.` : '';
    const claimLine = r.how === 'claim'
      ? ` With ${r.tricks[r.team]} tricks in, that hand was sure of the ${r.claimNeed} more they needed.` : '';
    $('roundDetail').textContent = `Tricks ${r.tricks[me]} – ${r.tricks[1 - me]}.${trumpLine}${claimLine}${streak} `
      + `Next game: ${nameOf(r.nextSpeaker)} ${r.nextSpeaker === S.you ? 'open' : 'opens'}${kept ? ' again' : ''}.`;
    // The thrown hand stays face up on the table; on wide screens the card docks to the side so it doesn't cover them.
    // (On small screens there's no room beside them, so it shows the hand inside the card instead.)
    const claimed = r.how === 'claim';
    const wide = innerWidth >= 1100;
    $('roundModal').classList.toggle('side', claimed && wide);
    const cv = $('claimView');
    cv.classList.toggle('hidden', !claimed || wide);
    if (claimed && !wide && cv.dataset.key !== String(S.roundNo)) {
      cv.dataset.key = String(S.roundNo);
      cv.innerHTML = '';
      r.claimHand.forEach((c) => cv.appendChild(cardEl(c)));
    }
    $('scoreboard').innerHTML = `
      <span class="h">Team</span><span class="h">Games</span><span class="h">Coats</span>
      <span><span class="team-dot ${me ? 'b' : 'a'}"></span>${escapeHtml(duo(me))} <small class="muted">(you)</small></span><b>${S.score.games[me]}</b><b>${S.score.coats[me]}</b>
      <span><span class="team-dot ${me ? 'a' : 'b'}"></span>${escapeHtml(duo(1 - me))}</span><b>${S.score.games[1 - me]}</b><b>${S.score.coats[1 - me]}</b>`;
  }

  // Docked bottom-right: your team's made hands. Opponents' tricks stay hidden.
  function trickRow(label, t) {
    const row = document.createElement('div');
    row.className = 'tp-row';
    row.innerHTML = `<span class="n">${label}</span>`;
    const cards = document.createElement('div');
    cards.className = 'cards';
    for (const x of t.cards) cards.appendChild(cardEl(x.card, x.seat === t.winner ? 'winner' : '', { mini: true }));
    row.appendChild(cards);
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = nameOf(t.winner);
    row.appendChild(who);
    return row;
  }
  function renderTeamPanel() {
    const me = myTeam();
    $('tpCount').textContent = S.teamTricks.length;
    const body = $('tpBody');
    const key = `${S.roundNo}|${S.teamTricks.length}|${S.tricksWon[1 - me]}|${S.lastTrick ? S.lastTrick.cards.map((x) => x.card).join() : ''}`;
    if (body.dataset.key === key) return; // unchanged: don't rebuild (no flicker)
    body.dataset.key = key;
    body.innerHTML = '';
    if (!S.teamTricks.length) body.insertAdjacentHTML('beforeend', '<span class="tp-note">No tricks yet this round.</span>');
    S.teamTricks.forEach((t, i) => body.appendChild(trickRow(`#${i + 1}`, t)));
    const opp = S.tricksWon[1 - me];
    body.insertAdjacentHTML('beforeend', `<span class="tp-note">Opponents: ${opp} trick${opp === 1 ? '' : 's'} (hidden)</span>`);
    if (S.lastTrick) {
      body.insertAdjacentHTML('beforeend', '<div class="section-h">Last trick</div>');
      body.appendChild(trickRow('', S.lastTrick));
    }
    body.scrollTop = body.scrollHeight;
  }
  const tp = $('teamPanel');
  const setTp = (open) => { tp.classList.toggle('collapsed', !open); $('tpHead').setAttribute('aria-expanded', String(open)); };
  const tpPref = read('cp.tp');
  setTp(tpPref ? tpPref === '1' : innerWidth >= 1100);
  $('tpHead').onclick = () => { const open = tp.classList.contains('collapsed'); setTp(open); store('cp.tp', open ? '1' : '0'); };

  // ---------- Chat ----------
  function msgEl(it) {
    const d = document.createElement('div');
    if (it.sys) { d.className = 'msg sys'; d.textContent = it.text; return d; }
    const mine = S && it.seat === S.you;
    d.className = `msg ${mine ? 'mine' : ''}`;
    const who = document.createElement('span');
    who.className = `who ${it.seat % 2 ? 'b' : 'a'}`;
    who.textContent = mine ? 'You' : it.name;
    d.append(who, document.createTextNode(it.text));
    return d;
  }
  function renderChat() {
    const list = $('chatList');
    list.innerHTML = '';
    chatItems.forEach((it) => list.appendChild(msgEl(it)));
    list.scrollTop = list.scrollHeight;
  }
  function onChat(it) {
    chatItems.push(it);
    if (chatItems.length > 100) chatItems.shift();
    const list = $('chatList');
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    list.appendChild(msgEl(it));
    if (atBottom || (S && it.seat === S.you)) list.scrollTop = list.scrollHeight;
    if (it.sys || (S && it.seat === S.you)) return;
    Sound.pop();
    if (!chatOpen) {
      unread++;
      updateBadge();
      peek(`${it.name}: ${it.text}`);
    }
  }
  let peekTimer;
  function peek(text) {
    const p = $('chatPeek');
    p.textContent = '💬 ' + text;
    p.classList.remove('hidden');
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => p.classList.add('hidden'), 3500);
  }
  function updateBadge() {
    $$('.chat-badge').forEach((b) => { b.textContent = unread > 9 ? '9+' : unread; b.classList.toggle('hidden', unread === 0); });
  }
  function setChat(open) {
    chatOpen = open;
    $('chatPanel').classList.toggle('hidden', !open);
    if (open) {
      unread = 0; updateBadge();
      $('chatPeek').classList.add('hidden');
      const list = $('chatList'); list.scrollTop = list.scrollHeight;
      if (matchMedia('(hover: hover)').matches) $('chatInput').focus();
    }
  }
  $$('.chat-open').forEach((b) => (b.onclick = () => setChat(!chatOpen)));
  $('chatClose').onclick = () => setChat(false);
  $('chatPeek').onclick = () => setChat(true);
  $('chatForm').onsubmit = (e) => {
    e.preventDefault();
    const text = $('chatInput').value.trim();
    if (!text) return;
    send({ type: 'chat', text });
    $('chatInput').value = '';
  };
  $$('.quick-chat button').forEach((b) => (b.onclick = () => send({ type: 'chat', text: b.textContent })));

  // ---------- events ----------
  const nameInput = $('nameInput');
  nameInput.value = read('cp.name') || '';
  const getName = () => {
    const n = nameInput.value.trim();
    if (!n) { toast('Enter your name first'); nameInput.focus(); return null; }
    store('cp.name', n);
    return n;
  };

  const urlRoom = new URLSearchParams(location.search).get('room');
  if (urlRoom) $('codeInput').value = urlRoom.toUpperCase();

  $('createBtn').onclick = () => { const name = getName(); if (name) send({ type: 'create', name }); };
  $('joinBtn').onclick = () => {
    const name = getName(); if (!name) return;
    const code = $('codeInput').value.trim().toUpperCase();
    if (code.length !== 4) return toast('Enter the 4-letter room code');
    send({ type: 'join', code, name });
  };
  $('codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('joinBtn').click(); });
  $('copyLinkBtn').onclick = () => copy(inviteLink(), 'Invite link copied!');
  $('copyLinkBtn2').onclick = () => copy(S.code, 'Room code copied!');
  $('startBtn').onclick = () => send({ type: 'start' });

  const leave = () => {
    send({ type: 'leave' });
    saveSession(null);
    S = null; prev = null; chatItems = []; unread = 0; updateBadge(); renderChat();
    history.replaceState(null, '', '/');
    $('menuModal').classList.add('hidden');
    show('home');
  };
  $('leaveBtn').onclick = leave;
  $('leaveGameBtn').onclick = () => {
    $('menuModal').classList.add('hidden');
    ask('Leave the game?', 'A bot will take your seat for the rest of the match.', 'Leave', leave);
  };
  $('giveUpBtn').onclick = () => {
    $('menuModal').classList.add('hidden');
    if (!S || !['dealing', 'trump', 'fourResult', 'playing'].includes(S.state)) return toast('You can only give up during a game.');
    const opp = `${nameOf(1 - myTeam())} & ${nameOf(1 - myTeam() + 2)}`;
    if (S.giveUp && S.giveUp.seat === S.you) return toast('Waiting for your partner to agree.');
    const mate = (S.you + 2) % 4, p = S.players[mate];
    const needOk = p && !p.isBot && !p.botControl;
    ask('Give up this game?', `${needOk ? `${nameOf(mate)} must agree first. If they do, ` : 'Your team concedes and '}${opp} win this game. The match continues with the next game.`,
      needOk ? '🏳️ Ask partner' : '🏳️ Give up', () => send({ type: 'concede' }));
  };
  $('claimBtn').onclick = () => {
    const have = S.tricksWon[myTeam()], need = 7 - have;
    ask('Throw your cards and win?',
      `Your team has ${have} tricks and needs ${need} more. Your hand is certain to win ${S.claimSure}. `
      + 'Your whole hand will be shown to everyone and your team wins this game.', '🃏 Throw cards', () => send({ type: 'claim' }));
  };

  $$('.color-btn').forEach((b) => (b.onclick = () => send({ type: 'guess', color: b.dataset.color })));
  $$('.suit-btn').forEach((b) => (b.onclick = () => send({ type: 'trump', suit: b.dataset.suit })));
  $('passBtn').onclick = () => send({ type: 'pass' });
  $('fourBtn').onclick = () => send({ type: 'requestFour' });
  $$('.blind-btn').forEach((b) => (b.onclick = () => send({ type: 'method', method: b.dataset.method })));
  $('nextBtn').onclick = () => send({ type: 'next' });
  $('guYes').onclick = () => send({ type: 'concede' });
  $('guNo').onclick = () => send({ type: 'concedeNo' });
  $('menuBtn').onclick = () => $('menuModal').classList.remove('hidden');
  $('closeMenuBtn').onclick = () => $('menuModal').classList.add('hidden');
  $('menuModal').onclick = (e) => { if (e.target.id === 'menuModal') $('menuModal').classList.add('hidden'); };

  $('arrangeBtn').onclick = () => {
    altArrange = !altArrange;
    prev = S; // re-render in place: only the hand moves (cards glide to their new spots)
    render();
  };

  // 4-colour suits (clubs green, diamonds blue): a per-device preference
  const paintFourColor = (on) => {
    document.body.classList.toggle('four-color', on);
    $('fourColorBtn').textContent = `🎨 4-colour suits: ${on ? 'On' : 'Off'}`;
  };
  paintFourColor(read('cp.fourColor') === '1');
  $('fourColorBtn').onclick = () => {
    const on = !document.body.classList.contains('four-color');
    store('cp.fourColor', on ? '1' : '0');
    paintFourColor(on);
  };

  const muteBtn = $('muteBtn');
  const paintMute = () => (muteBtn.textContent = Sound.muted ? '🔇' : '🔊');
  paintMute();
  muteBtn.onclick = () => { Sound.muted = !Sound.muted; store('cp.muted', Sound.muted ? '1' : '0'); paintMute(); if (!Sound.muted) Sound.play(); };

  connect();
})();
