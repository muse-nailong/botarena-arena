// BotArena — a replayable sealed-bid duel arena.
// Run: node main.ts   (Node 22+, standard library only, no network)
// Writes game/index.html, screenshots/*.png and dossier.json to
// $MAKEFUN_OUTPUT_DIR, else /output, else ./output.
//
// The duel engine below is plain JavaScript on purpose: the exact same
// function sources are embedded into the generated HTML app, so the
// browser, the screenshots and the dossier can never disagree.

import { mkdirSync, writeFileSync, accessSync, constants } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

// ---------------------------------------------------------------- engine
// Rules: 30 orders per leg. Each order has size 1-5 and a price ceiling
// 8-28. Each bot has 24 capacity per leg. A bid is an integer price with
// 3*size < bid <= ceiling, and the bot must still have room for the order;
// anything else (or null) is a pass. The lowest valid bid wins the order,
// pays `size` capacity and scores margin = bid - 3*size. Ties go to the
// seat-A bot, so every match is played twice with seats swapped and the
// two leg scores are added. Same seed + same bots => identical log.

function hashSeed(str) {
  let h = 2166136261;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function genOrders(seed) {
  const rng = mulberry32(hashSeed("orders:" + seed));
  const orders = [];
  for (let i = 0; i < 30; i++) {
    const size = 1 + Math.floor(rng() * 5);
    const lo = Math.max(8, 3 * size + 1); // ceiling must allow a legal bid
    const ceiling = lo + Math.floor(rng() * (28 - lo + 1));
    orders.push({ index: i + 1, size, ceiling });
  }
  return orders;
}

function shortHash(text) {
  let h1 = 2166136261, h2 = 42424242;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ c, 2654435761);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0").slice(0, 4) +
         (h2 >>> 0).toString(16).padStart(8, "0").slice(0, 4);
}

// Reference bots. Interface: bid(ctx) -> integer price | null (pass).
// ctx = { order:{index,size,ceiling}, capacity, opponentCapacity,
//         ordersLeft, score, opponentScore, leg, seat, history, rng }
// history entries are past events of this leg (seatA/seatB bids + winner).
// rng is a seeded PRNG private to this bot and leg — never Math.random.
const BOTS = [
  {
    id: "sprint", family: "sprint", version: "v1", name: "Sprint",
    desc: "Low-price volume: always bids the legal minimum 3*size+1 while capacity lasts.",
    bid(ctx) {
      if (ctx.order.size > ctx.capacity) return null;
      return 3 * ctx.order.size + 1;
    },
  },
  {
    id: "sprint2", family: "sprint", version: "v2", name: "Sprint v2",
    desc: "Minimum bid, but skips size-5 orders early to save capacity, and takes the ceiling when the opponent cannot fit the order.",
    bid(ctx) {
      const o = ctx.order;
      if (o.size > ctx.capacity) return null;
      if (o.size > ctx.opponentCapacity) return o.ceiling;
      if (o.size === 5 && ctx.ordersLeft > 8) return null;
      return 3 * o.size + 1;
    },
  },
  {
    id: "marge", family: "marge", version: "v1", name: "Marge",
    desc: "Margin hunter: bids about 55% of the way from cost to ceiling, only when the margin per capacity is worth it.",
    bid(ctx) {
      const o = ctx.order;
      if (o.size > ctx.capacity) return null;
      const bid = 3 * o.size + Math.max(2, Math.round((o.ceiling - 3 * o.size) * 0.55));
      if ((bid - 3 * o.size) / o.size < 1.2) return null;
      return Math.min(bid, o.ceiling);
    },
  },
  {
    id: "marge2", family: "marge", version: "v2", name: "Marge v2",
    desc: "Leaner margin hunter: 40% of the spread, prefers small orders, ceiling when unopposed.",
    bid(ctx) {
      const o = ctx.order;
      if (o.size > ctx.capacity) return null;
      if (o.size > ctx.opponentCapacity) return o.ceiling;
      if (o.size >= 4 && o.ceiling - 3 * o.size < 8) return null;
      const bid = 3 * o.size + Math.max(1, Math.round((o.ceiling - 3 * o.size) * 0.4));
      return Math.min(bid, o.ceiling);
    },
  },
  {
    id: "taktik", family: "taktik", version: "v1", name: "Taktik",
    desc: "Capacity-adaptive: bids 30% of the spread, refuses bulky orders while many orders remain, ceiling when unopposed, minimum bid to fill up late.",
    bid(ctx) {
      const o = ctx.order;
      if (o.size > ctx.capacity) return null;
      if (o.size > ctx.opponentCapacity) return o.ceiling;
      if (o.size >= 4 && ctx.ordersLeft > 10) return null; // save room
      if (ctx.ordersLeft <= ctx.capacity / 2) return 3 * o.size + 1; // fill up
      const bid = 3 * o.size + Math.max(1, Math.round((o.ceiling - 3 * o.size) * 0.3));
      return Math.min(bid, o.ceiling);
    },
  },
  {
    id: "taktik2", family: "taktik", version: "v2", name: "Taktik v2",
    desc: "Reads the opponent's bid ratio from history and undercuts it slightly; against a minimum-bidder it saves capacity for unopposed ceiling orders.",
    bid(ctx) {
      const o = ctx.order;
      if (o.size > ctx.capacity) return null;
      if (o.size > ctx.opponentCapacity) return o.ceiling;
      const ratios = ctx.history
        .map((e) => ({ bid: ctx.seat === "A" ? e.bidB : e.bidA, e }))
        .filter((x) => x.bid !== null && x.e.ceiling > 3 * x.e.size)
        .map((x) => (x.bid - 3 * x.e.size) / (x.e.ceiling - 3 * x.e.size))
        .sort((a, b) => a - b);
      if (o.size >= 4 && ctx.ordersLeft > 10) return null;
      if (ctx.ordersLeft <= ctx.capacity / 2) return 3 * o.size + 1;
      let ratio = 0.32;
      if (ratios.length >= 3) {
        const median = ratios[Math.floor(ratios.length / 2)];
        // vs a floor bidder, don't fight for +1 margins: bid high, lose
        // the contested orders and keep capacity for unopposed ceilings.
        ratio = median < 0.15 ? 0.55 : Math.max(0.06, Math.min(0.85, median - 0.08));
      }
      const bid = 3 * o.size + Math.max(1, Math.round((o.ceiling - 3 * o.size) * ratio));
      return Math.min(bid, o.ceiling);
    },
  },
  {
    id: "zufall", family: "zufall", version: "v1", name: "Zufall-fix",
    desc: "Seeded pseudo-random: passes 20% of orders, otherwise bids uniformly between minimum and ceiling. Same seed, same bids.",
    bid(ctx) {
      const o = ctx.order;
      if (o.size > ctx.capacity) return null;
      if (ctx.rng() < 0.2) return null;
      const lo = 3 * o.size + 1;
      return lo + Math.floor(ctx.rng() * (o.ceiling - lo + 1));
    },
  },
  {
    id: "zufall2", family: "zufall", version: "v2", name: "Zufall-fix v2",
    desc: "Seeded pseudo-random biased low (squared draw), passes only 10%.",
    bid(ctx) {
      const o = ctx.order;
      if (o.size > ctx.capacity) return null;
      if (ctx.rng() < 0.1) return null;
      const lo = 3 * o.size + 1;
      const r = ctx.rng();
      return lo + Math.floor(r * r * (o.ceiling - lo + 1));
    },
  },
];

function botById(id) {
  return BOTS.find((b) => b.id === id) || BOTS[0];
}

function checkBid(bid, order, capacity) {
  if (bid === null || bid === undefined) return { ok: false, reason: "pass" };
  if (!Number.isInteger(bid)) return { ok: false, reason: "not an integer" };
  if (bid <= 3 * order.size) return { ok: false, reason: "bid must exceed 3*size" };
  if (bid > order.ceiling) return { ok: false, reason: "bid above ceiling" };
  if (order.size > capacity) return { ok: false, reason: "not enough capacity" };
  return { ok: true, reason: "valid" };
}

function runLeg(seed, botSeatA, botSeatB, leg) {
  const orders = genOrders(seed);
  const cap = { A: 24, B: 24 };
  const score = { A: 0, B: 0 };
  const rng = {
    A: mulberry32(hashSeed(seed + ":" + botSeatA.id + ":leg" + leg)),
    B: mulberry32(hashSeed(seed + ":" + botSeatB.id + ":leg" + leg)),
  };
  const events = [];
  for (const order of orders) {
    const mkCtx = (seat) => ({
      order,
      capacity: cap[seat],
      opponentCapacity: cap[seat === "A" ? "B" : "A"],
      ordersLeft: 31 - order.index,
      score: score[seat],
      opponentScore: score[seat === "A" ? "B" : "A"],
      leg, seat,
      history: events.slice(),
      rng: rng[seat],
    });
    const bidA = botSeatA.bid(mkCtx("A"));
    const bidB = botSeatB.bid(mkCtx("B"));
    const chkA = checkBid(bidA, order, cap.A);
    const chkB = checkBid(bidB, order, cap.B);
    let winnerSeat = null;
    if (chkA.ok && chkB.ok) winnerSeat = bidA <= bidB ? "A" : "B"; // tie -> seat A
    else if (chkA.ok) winnerSeat = "A";
    else if (chkB.ok) winnerSeat = "B";
    let margin = 0;
    if (winnerSeat) {
      const winBid = winnerSeat === "A" ? bidA : bidB;
      margin = winBid - 3 * order.size;
      cap[winnerSeat] -= order.size;
      score[winnerSeat] += margin;
    }
    events.push({
      leg, index: order.index, size: order.size, ceiling: order.ceiling,
      seatA: botSeatA.id, seatB: botSeatB.id,
      bidA: bidA === undefined ? null : bidA,
      bidB: bidB === undefined ? null : bidB,
      validA: chkA.ok, validB: chkB.ok, reasonA: chkA.reason, reasonB: chkB.reason,
      winnerSeat,
      winnerId: winnerSeat === "A" ? botSeatA.id : winnerSeat === "B" ? botSeatB.id : null,
      margin, capA: cap.A, capB: cap.B, scoreA: score.A, scoreB: score.B,
    });
  }
  return { leg, seatA: botSeatA.id, seatB: botSeatB.id, events, scoreA: score.A, scoreB: score.B };
}

function runMatch(seed, idA, idB) {
  const a = botById(idA), b = botById(idB);
  const legs = [runLeg(seed, a, b, 1), runLeg(seed, b, a, 2)]; // seats swapped
  const totalA = legs[0].scoreA + legs[1].scoreB;
  const totalB = legs[0].scoreB + legs[1].scoreA;
  const log = {
    game: "BotArena", seed: String(seed), botA: a.id, botB: b.id,
    orders: genOrders(seed), legs, totalA, totalB,
    winner: totalA === totalB ? null : totalA > totalB ? a.id : b.id,
  };
  log.hash = shortHash(JSON.stringify({ ...log, hash: undefined }));
  return log;
}

function roundRobin(seed) {
  const table = {};
  for (const bot of BOTS) {
    table[bot.id] = { id: bot.id, name: bot.name, played: 0, won: 0, drawn: 0, lost: 0, points: 0, scoreFor: 0, scoreAgainst: 0 };
  }
  const matches = [];
  for (let i = 0; i < BOTS.length; i++) {
    for (let j = i + 1; j < BOTS.length; j++) {
      const m = runMatch(seed, BOTS[i].id, BOTS[j].id);
      matches.push({ botA: m.botA, botB: m.botB, totalA: m.totalA, totalB: m.totalB, winner: m.winner, hash: m.hash });
      const ta = table[m.botA], tb = table[m.botB];
      ta.played++; tb.played++;
      ta.scoreFor += m.totalA; ta.scoreAgainst += m.totalB;
      tb.scoreFor += m.totalB; tb.scoreAgainst += m.totalA;
      if (m.winner === null) { ta.drawn++; tb.drawn++; ta.points++; tb.points++; }
      else if (m.winner === m.botA) { ta.won++; tb.lost++; ta.points += 3; }
      else { tb.won++; ta.lost++; tb.points += 3; }
    }
  }
  const standings = Object.values(table)
    .map((r) => ({ ...r, avgScore: Math.round((r.scoreFor / r.played) * 10) / 10 }))
    .sort((x, y) => y.points - x.points || y.scoreFor - x.scoreFor || x.id.localeCompare(y.id));
  return { seed: String(seed), standings, matches };
}

function explainEvent(ev) {
  const nameA = botById(ev.seatA).name, nameB = botById(ev.seatB).name;
  if (!ev.winnerSeat) return "No valid bid — order unfilled, nobody spends capacity.";
  const winName = ev.winnerSeat === "A" ? nameA : nameB;
  const winBid = ev.winnerSeat === "A" ? ev.bidA : ev.bidB;
  const loseBid = ev.winnerSeat === "A" ? ev.bidB : ev.bidA;
  const loseValid = ev.winnerSeat === "A" ? ev.validB : ev.validA;
  const loseReason = ev.winnerSeat === "A" ? ev.reasonB : ev.reasonA;
  if (!loseValid) return winName + " wins unopposed at " + winBid + " (opponent: " + loseReason + "), margin +" + ev.margin + ", capacity -" + ev.size + ".";
  if (winBid === loseBid) return "Tie at " + winBid + " — seat A (" + winName + ") takes it; the swapped leg cancels this edge. Margin +" + ev.margin + ".";
  return winName + " underbids " + loseBid + " with " + winBid + " (lowest price wins), margin +" + ev.margin + ", capacity -" + ev.size + ".";
}

// ------------------------------------------------------------------- UI
// Browser app. Serialized into index.html; runs only in the browser.
// No network requests: everything is computed locally from the seed.
function uiMain() {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const botOptions = (sel) => BOTS.map((b) => `<option value="${b.id}"${b.id === sel ? " selected" : ""}>${esc(b.name)} (${b.family} ${b.version})</option>`).join("");

  // tabs
  document.querySelectorAll(".tab").forEach((t) => {
    t.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("on", x === t));
      document.querySelectorAll(".pane").forEach((p) => p.classList.toggle("on", p.id === "pane-" + t.dataset.pane));
    });
  });

  // ---------------------------------------------------------- duel/replay
  // One shared player drives both the Duel and Replay panes.
  const player = { log: null, events: [], cursor: 0, timer: null, mode: "duel" };

  function loadMatch(seed, idA, idB, mode) {
    player.log = runMatch(seed, idA, idB);
    player.events = player.log.legs.flatMap((l) => l.events);
    player.cursor = 0;
    player.mode = mode;
    stopPlay();
    render();
  }
  function stopPlay() {
    if (player.timer) { clearInterval(player.timer); player.timer = null; }
    $("btn-play").textContent = "▶ Play";
    $("btn-rplay").textContent = "▶ Play";
  }
  function togglePlay() {
    if (player.timer) { stopPlay(); return; }
    if (player.cursor >= player.events.length) player.cursor = 0;
    $("btn-play").textContent = "⏸ Pause";
    $("btn-rplay").textContent = "⏸ Pause";
    player.timer = setInterval(() => {
      if (player.cursor >= player.events.length) { stopPlay(); render(); return; }
      player.cursor++;
      render();
    }, 650);
  }
  function step(d) {
    stopPlay();
    player.cursor = Math.max(0, Math.min(player.events.length, player.cursor + d));
    render();
  }

  function snapshotAt(cursor) {
    // Cumulative state per bot id after `cursor` events (capacity resets per leg).
    const log = player.log;
    const st = {};
    st[log.botA] = { score: 0, cap: 24 };
    st[log.botB] = { score: 0, cap: 24 };
    let leg = 1;
    for (let i = 0; i < cursor; i++) {
      const ev = player.events[i];
      if (ev.leg !== leg) { leg = ev.leg; st[log.botA].cap = 24; st[log.botB].cap = 24; }
      st[ev.seatA].cap = ev.capA; st[ev.seatB].cap = ev.capB;
      st[ev.seatA].score = (ev.leg === 1 ? 0 : log.legs[0].scoreB) + ev.scoreA;
      st[ev.seatB].score = (ev.leg === 1 ? 0 : log.legs[0].scoreA) + ev.scoreB;
    }
    return st;
  }

  function botCard(id, st, ev, isSeatA) {
    const bot = botById(id);
    const bid = ev ? (isSeatA ? ev.bidA : ev.bidB) : null;
    const valid = ev ? (isSeatA ? ev.validA : ev.validB) : false;
    const reason = ev ? (isSeatA ? ev.reasonA : ev.reasonB) : "";
    const won = ev && ev.winnerId === id;
    const capPct = Math.round((st.cap / 24) * 100);
    return `<div class="card bot ${won ? "won" : ""}">
      <div class="botname">${esc(bot.name)} <span class="seat">seat ${isSeatA ? "A" : "B"}</span></div>
      <div class="bid">${ev ? (bid === null ? "pass" : bid) : "—"}${ev && !valid && bid !== null ? ` <span class="bad">(${esc(reason)})</span>` : ""}</div>
      <div class="lbl">bid ${won ? "· 🏆 wins order" : ""}</div>
      <div class="bar"><div style="width:${capPct}%"></div></div>
      <div class="lbl">capacity left ${st.cap} / 24</div>
      <div class="score">${st.score}</div><div class="lbl">total margin score</div>
    </div>`;
  }

  function render() {
    const log = player.log;
    if (!log) return;
    const cur = player.cursor;
    const ev = cur > 0 ? player.events[cur - 1] : null;
    const next = cur < player.events.length ? player.events[cur] : null;
    const st = snapshotAt(cur);
    const leg = ev ? ev.leg : 1;
    const seatAId = leg === 1 ? log.botA : log.botB;
    const seatBId = leg === 1 ? log.botB : log.botA;
    const done = cur >= player.events.length;

    const orderHtml = done
      ? `<div class="order"><div class="big">${log.winner ? esc(botById(log.winner).name) + " wins the match" : "Draw"}</div>
         <div>${esc(botById(log.botA).name)} ${log.totalA} — ${log.totalB} ${esc(botById(log.botB).name)} over two legs (seats swapped)</div></div>`
      : `<div class="order"><div class="lbl">leg ${next.leg} · order ${next.index} / 30 ${cur === 30 ? "· seats swapped for leg 2" : ""}</div>
         <div class="big">size ${next.size} · ceiling ${next.ceiling}</div>
         <div class="lbl">legal bid: ${3 * next.size + 1} … ${next.ceiling} · lowest valid bid wins · margin = bid − ${3 * next.size}</div></div>`;

    const arena = `<div class="arena">${botCard(seatAId, st[seatAId], ev, true)}${orderHtml}${botCard(seatBId, st[seatBId], ev, false)}</div>
      <p class="explain">${ev ? esc(explainEvent(ev)) : "Press Play or Step to reveal the first sealed bids."}</p>
      <p class="meta">seed <code>${esc(log.seed)}</code> · log hash <code>${log.hash}</code> · step ${cur} / ${player.events.length}
      · same seed + same bots always reproduce this exact log</p>`;

    $("duel-view").innerHTML = arena;
    $("replay-view").innerHTML = arena + replayTable(cur);
    $("scrub").value = cur;
    $("rscrub").value = cur;
  }

  function replayTable(cur) {
    const rows = player.events.slice(0, cur).map((ev) =>
      `<tr class="${ev.leg === 2 ? "leg2" : ""}"><td>${ev.leg}.${ev.index}</td><td>${ev.size}</td><td>${ev.ceiling}</td>
       <td>${esc(botById(ev.seatA).name)}: ${ev.bidA === null ? "pass" : ev.bidA}</td>
       <td>${esc(botById(ev.seatB).name)}: ${ev.bidB === null ? "pass" : ev.bidB}</td>
       <td>${ev.winnerId ? esc(botById(ev.winnerId).name) + " +" + ev.margin : "—"}</td>
       <td class="why">${esc(explainEvent(ev))}</td></tr>`).join("");
    return `<table class="tbl"><thead><tr><th>leg.order</th><th>size</th><th>ceil</th><th>seat A bid</th><th>seat B bid</th><th>winner</th><th>why</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  function wirePlayer(prefix) {
    $(prefix + "botA").innerHTML = botOptions(prefix === "" ? "sprint" : "taktik");
    $(prefix + "botB").innerHTML = botOptions(prefix === "" ? "taktik" : "sprint");
    $(prefix + "new").addEventListener("click", () =>
      loadMatch($(prefix + "seed").value.trim() || "arena-1", $(prefix + "botA").value, $(prefix + "botB").value, prefix === "" ? "duel" : "replay"));
  }
  wirePlayer("");
  wirePlayer("r");
  $("btn-play").addEventListener("click", togglePlay);
  $("btn-rplay").addEventListener("click", togglePlay);
  $("btn-fwd").addEventListener("click", () => step(1));
  $("btn-rfwd").addEventListener("click", () => step(1));
  $("btn-back").addEventListener("click", () => step(-1));
  $("btn-rback").addEventListener("click", () => step(-1));
  $("btn-restart").addEventListener("click", () => { stopPlay(); player.cursor = 0; render(); });
  $("scrub").addEventListener("input", (e) => { stopPlay(); player.cursor = Number(e.target.value); render(); });
  $("rscrub").addEventListener("input", (e) => { stopPlay(); player.cursor = Number(e.target.value); render(); });

  // ----------------------------------------------------------- leaderboard
  function renderLeaderboard() {
    const seed = $("lb-seed").value.trim() || "arena-1";
    const rr = roundRobin(seed);
    const rows = rr.standings.map((r, i) =>
      `<tr><td>${i + 1}</td><td><b>${esc(r.name)}</b></td><td>${r.played}</td><td>${r.won}</td><td>${r.drawn}</td><td>${r.lost}</td>
       <td><b>${r.points}</b></td><td>${r.avgScore}</td><td>${r.scoreFor} : ${r.scoreAgainst}</td></tr>`).join("");
    const matches = rr.matches.map((m) =>
      `<tr><td>${esc(botById(m.botA).name)}</td><td>${m.totalA} — ${m.totalB}</td><td>${esc(botById(m.botB).name)}</td>
       <td>${m.winner ? esc(botById(m.winner).name) : "draw"}</td><td><code>${m.hash}</code></td></tr>`).join("");
    $("lb-view").innerHTML =
      `<p class="meta">seed <code>${esc(seed)}</code> · every bot plays every other bot, two legs with seats swapped · 3 pts win / 1 draw / 0 loss</p>
       <table class="tbl"><thead><tr><th>#</th><th>bot</th><th>P</th><th>W</th><th>D</th><th>L</th><th>pts</th><th>avg score</th><th>margin for:against</th></tr></thead><tbody>${rows}</tbody></table>
       <h3>All matches</h3>
       <table class="tbl"><thead><tr><th>bot A</th><th>score</th><th>bot B</th><th>winner</th><th>log hash</th></tr></thead><tbody>${matches}</tbody></table>`;
  }
  $("lb-run").addEventListener("click", renderLeaderboard);

  // ------------------------------------------------------ version compare
  function renderVersions() {
    const family = $("vc-family").value;
    const opp = $("vc-opp").value;
    const seed = $("vc-seed").value.trim() || "arena-1";
    const v1 = BOTS.find((b) => b.family === family && b.version === "v1");
    const v2 = BOTS.find((b) => b.family === family && b.version === "v2");
    const m1 = runMatch(seed, v1.id, opp);
    const m2 = runMatch(seed, v2.id, opp);
    const e1 = m1.legs.flatMap((l) => l.events);
    const e2 = m2.legs.flatMap((l) => l.events);
    const famBid = (ev, id) => (ev.seatA === id ? ev.bidA : ev.bidB);
    const changed = [];
    for (let i = 0; i < e1.length; i++) {
      const a = e1[i], b = e2[i];
      if (a.winnerId !== b.winnerId || famBid(a, v1.id) !== famBid(b, v2.id)) changed.push([a, b]);
    }
    const rows = changed.map(([a, b]) =>
      `<tr><td>${a.leg}.${a.index}</td><td>${a.size} / ${a.ceiling}</td>
       <td>${famBid(a, v1.id) === null ? "pass" : famBid(a, v1.id)} → ${a.winnerId ? esc(botById(a.winnerId).name) : "—"}</td>
       <td>${famBid(b, v2.id) === null ? "pass" : famBid(b, v2.id)} → ${b.winnerId ? esc(botById(b.winnerId).name) : "—"}</td></tr>`).join("");
    $("vc-view").innerHTML =
      `<p class="meta">same opponent (${esc(botById(opp).name)}), same seed <code>${esc(seed)}</code> — only the bot version changes</p>
       <div class="arena">
         <div class="card"><div class="botname">${esc(v1.name)}</div><div class="score">${m1.totalA} — ${m1.totalB}</div>
           <div class="lbl">${m1.winner === v1.id ? "won" : m1.winner ? "lost" : "drew"} · hash <code>${m1.hash}</code></div><p>${esc(v1.desc)}</p></div>
         <div class="card"><div class="botname">${esc(v2.name)}</div><div class="score">${m2.totalA} — ${m2.totalB}</div>
           <div class="lbl">${m2.winner === v2.id ? "won" : m2.winner ? "lost" : "drew"} · hash <code>${m2.hash}</code></div><p>${esc(v2.desc)}</p></div>
       </div>
       <h3>${changed.length} of 60 orders changed</h3>
       ${changed.length ? `<table class="tbl"><thead><tr><th>leg.order</th><th>size / ceil</th><th>${esc(v1.name)} bid → winner</th><th>${esc(v2.name)} bid → winner</th></tr></thead><tbody>${rows}</tbody></table>` : "<p>No order changed — the versions behaved identically on this seed.</p>"}`;
  }
  $("vc-opp").innerHTML = botOptions("sprint");
  $("vc-run").addEventListener("click", renderVersions);

  // ------------------------------------------------------------- developer
  $("dev-bots").innerHTML = BOTS.map((b) =>
    `<tr><td><b>${esc(b.name)}</b></td><td>${b.family} ${b.version}</td><td>${esc(b.desc)}</td></tr>`).join("");
  $("dev-export").addEventListener("click", () => {
    if (!player.log) return;
    const text = JSON.stringify(player.log, null, 2);
    $("dev-json").value = text;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    a.download = "botarena-" + player.log.seed + "-" + player.log.hash + ".json";
    a.click();
    URL.revokeObjectURL(a.href);
    $("dev-msg").textContent = "Exported duel log, hash " + player.log.hash + ".";
  });
  $("dev-import").addEventListener("click", () => {
    try {
      const data = JSON.parse($("dev-json").value);
      if (data.game !== "BotArena" || !data.seed || !data.botA || !data.botB) throw new Error("not a BotArena log");
      const recomputed = runMatch(data.seed, data.botA, data.botB);
      const ok = recomputed.hash === data.hash;
      $("dev-msg").textContent = ok
        ? "✔ Import verified: re-running seed " + data.seed + " reproduces hash " + data.hash + " exactly. Loaded into the player."
        : "✘ Hash mismatch: log says " + data.hash + ", recomputation gives " + recomputed.hash + ". The log was edited or comes from other rules.";
      if (ok) { player.log = recomputed; player.events = recomputed.legs.flatMap((l) => l.events); player.cursor = player.events.length; stopPlay(); render(); }
    } catch (err) {
      $("dev-msg").textContent = "Import failed: " + err.message;
    }
  });

  loadMatch("arena-1", "sprint", "taktik", "duel");
  renderLeaderboard();
  renderVersions();
}

// ------------------------------------------------------------- HTML app
const CSS = `
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f1420;color:#e8ecf4}header{padding:20px 24px 8px}h1{margin:0;font-size:30px}h1 span{color:#ffb454}
.sub{color:#9aa7bd;margin:6px 0 0;max-width:900px;line-height:1.5}nav{display:flex;gap:8px;padding:14px 24px;flex-wrap:wrap}
.tab{background:#1a2233;color:#cdd6e6;border:1px solid #2c3850;border-radius:999px;padding:8px 16px;cursor:pointer;font-size:15px}.tab.on{background:#ffb454;color:#1a1206;border-color:#ffb454;font-weight:700}
main{padding:0 24px 40px;max-width:1180px}.pane{display:none}.pane.on{display:block}
.controls{display:flex;gap:10px;flex-wrap:wrap;align-items:end;margin:10px 0 16px}.controls label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:#9aa7bd}
select,input[type=text]{background:#1a2233;color:#e8ecf4;border:1px solid #2c3850;border-radius:8px;padding:8px 10px;font-size:15px}button.act{background:#ffb454;color:#1a1206;border:0;border-radius:8px;padding:9px 16px;font-weight:700;cursor:pointer}
button.ghost{background:#1a2233;color:#e8ecf4;border:1px solid #2c3850;border-radius:8px;padding:9px 14px;cursor:pointer}input[type=range]{width:220px}
.arena{display:grid;grid-template-columns:1fr 1.2fr 1fr;gap:14px;align-items:stretch}@media(max-width:760px){.arena{grid-template-columns:1fr}}
.card{background:#161e2e;border:1px solid #2c3850;border-radius:14px;padding:16px}.card.won{border-color:#ffb454;box-shadow:0 0 0 1px #ffb454}
.botname{font-size:19px;font-weight:700}.seat{color:#9aa7bd;font-size:13px;font-weight:400}.bid{font-size:44px;font-weight:800;margin:8px 0 0}.bad{font-size:14px;color:#ff7a7a}
.lbl{color:#9aa7bd;font-size:13px}.bar{height:12px;background:#232f47;border-radius:6px;margin:14px 0 4px;overflow:hidden}
.bar div{height:100%;background:linear-gradient(90deg,#4cc2ff,#ffb454)}.score{font-size:34px;font-weight:800;margin-top:12px}
.order{background:#1c2740;border:1px dashed #3d4f73;border-radius:14px;padding:16px;text-align:center;display:flex;flex-direction:column;justify-content:center;gap:8px}.order .big{font-size:26px;font-weight:800}
.explain{background:#161e2e;border-left:4px solid #ffb454;padding:12px 14px;border-radius:0 10px 10px 0;line-height:1.5}.meta{color:#9aa7bd}.meta code,code{background:#232f47;padding:1px 6px;border-radius:5px;color:#ffd9a0}
.tbl{width:100%;border-collapse:collapse;margin:12px 0;font-size:14px}.tbl th,.tbl td{border-bottom:1px solid #26334c;padding:7px 9px;text-align:left;vertical-align:top}
.tbl th{color:#9aa7bd}.tbl tr.leg2 td{background:#131b2b}.why{color:#b9c4d8}pre{background:#0b0f18;border:1px solid #26334c;border-radius:10px;padding:14px;overflow:auto;line-height:1.5}
textarea{width:100%;min-height:150px;background:#0b0f18;color:#e8ecf4;border:1px solid #2c3850;border-radius:10px;padding:12px;font-family:ui-monospace,monospace}footer{padding:0 24px 30px;color:#77839a;font-size:13px}
`;

function buildHtml() {
  const engineSrc = [hashSeed, mulberry32, genOrders, shortHash, botById, checkBid, runLeg, runMatch, roundRobin, explainEvent]
    .map((f) => f.toString()).join("\n");
  const botsSrc = "const BOTS = [\n" + BOTS.map((b) =>
    "  { id: " + JSON.stringify(b.id) + ", family: " + JSON.stringify(b.family) +
    ", version: " + JSON.stringify(b.version) + ", name: " + JSON.stringify(b.name) +
    ", desc: " + JSON.stringify(b.desc) + ", " + b.bid.toString() + " },"
  ).join("\n") + "\n];";
  const playerControls = (p, playId, backId, fwdId, scrubId, extra) => `
    <div class="controls">
      <label>Bot A<select id="${p}botA"></select></label>
      <label>Bot B<select id="${p}botB"></select></label>
      <label>Seed<input type="text" id="${p}seed" value="arena-1"></label>
      <button class="act" id="${p}new">New match</button>
      <button class="ghost" id="${backId}">⏮ Step back</button>
      <button class="ghost" id="${playId}">▶ Play</button>
      <button class="ghost" id="${fwdId}">Step ⏭</button>
      ${extra}
      <label>Scrub<input type="range" id="${scrubId}" min="0" max="60" value="0"></label>
    </div>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BotArena — replayable sealed-bid duel arena</title>
<style>${CSS}</style></head>
<body>
<header>
  <h1>Bot<span>Arena</span></h1>
  <p class="sub">Sealed-bid duels between deterministic bots. 30 orders per leg, each of size 1–5 with a
  price ceiling of 8–28. Each bot has 24 capacity; a legal bid is an integer above 3×size and at most
  the ceiling. The <b>lowest</b> valid bid wins the order, spends capacity and scores margin = bid − 3×size.
  Ties go to seat A, so every match runs twice with seats swapped. Everything is derived from the seed —
  same seed, same bots, byte-identical log, verifiable by its short hash. No network, no randomness.</p>
</header>
<nav>
  <button class="tab on" data-pane="duel">⚔ Duel</button>
  <button class="tab" data-pane="replay">⏪ Replay</button>
  <button class="tab" data-pane="leaderboard">🏆 Leaderboard</button>
  <button class="tab" data-pane="versions">🧬 Version comparison</button>
  <button class="tab" data-pane="developer">🛠 Developer</button>
</nav>
<main>
  <section class="pane on" id="pane-duel">
    ${playerControls("", "btn-play", "btn-back", "btn-fwd", "scrub", "")}
    <div id="duel-view"></div>
  </section>
  <section class="pane" id="pane-replay">
    <p class="sub">Replay restarts the match from its seed and steps through every sealed bid,
    explaining why each order was won or lost. Change the seed to replay a different arena.</p>
    ${playerControls("r", "btn-rplay", "btn-rback", "btn-rfwd", "rscrub", '<button class="ghost" id="btn-restart">↺ Restart from seed</button>')}
    <div id="replay-view"></div>
  </section>
  <section class="pane" id="pane-leaderboard">
    <div class="controls">
      <label>Seed<input type="text" id="lb-seed" value="arena-1"></label>
      <button class="act" id="lb-run">Run round-robin</button>
    </div>
    <div id="lb-view"></div>
  </section>
  <section class="pane" id="pane-versions">
    <div class="controls">
      <label>Bot family<select id="vc-family">
        <option value="sprint">Sprint</option><option value="marge">Marge</option>
        <option value="taktik" selected>Taktik</option><option value="zufall">Zufall-fix</option>
      </select></label>
      <label>Opponent<select id="vc-opp"></select></label>
      <label>Seed<input type="text" id="vc-seed" value="arena-1"></label>
      <button class="act" id="vc-run">Compare v1 vs v2</button>
    </div>
    <div id="vc-view"></div>
  </section>
  <section class="pane" id="pane-developer">
    <h3>Bot interface</h3>
    <p class="sub">A bot is a plain object with a <code>bid(ctx)</code> function. Return an integer price
    (3×size &lt; bid ≤ ceiling) or <code>null</code> to pass. Bots must be deterministic: use
    <code>ctx.rng()</code> (seeded per bot and leg), never <code>Math.random()</code>.</p>
    <pre>const myBot = {
  id: "mybot", family: "mybot", version: "v1", name: "MyBot",
  desc: "What this bot does.",
  bid(ctx) {
    // ctx.order {index, size, ceiling} · ctx.capacity · ctx.opponentCapacity
    // ctx.ordersLeft · ctx.score · ctx.opponentScore · ctx.leg · ctx.seat
    // ctx.history (past events this leg) · ctx.rng() seeded PRNG
    if (ctx.order.size &gt; ctx.capacity) return null;      // pass
    if (ctx.order.size &gt; ctx.opponentCapacity) return ctx.order.ceiling;
    return 3 * ctx.order.size + 1;                        // legal minimum
  },
};</pre>
    <p class="sub">To add a bot, append it to the <code>BOTS</code> array in <code>main.ts</code> and re-run
    <code>node main.ts</code> — it appears in every selector, the leaderboard and version comparison
    (give it a <code>v2</code> sibling with the same <code>family</code> to enable that tab).</p>
    <h3>Reference bots</h3>
    <table class="tbl"><thead><tr><th>bot</th><th>family</th><th>strategy</th></tr></thead>
    <tbody id="dev-bots"></tbody></table>
    <h3>Export / import duel log (JSON)</h3>
    <p class="sub">Export saves the current duel log. Import re-runs the match from the log's seed and
    checks the short hash, so a tampered or foreign log is detected immediately.</p>
    <div class="controls">
      <button class="act" id="dev-export">Export current duel JSON</button>
      <button class="ghost" id="dev-import">Import &amp; verify</button>
    </div>
    <textarea id="dev-json" placeholder="Duel log JSON appears here on export; paste a log here to import."></textarea>
    <p class="explain" id="dev-msg">No import yet.</p>
  </section>
</main>
<footer>BotArena · deterministic sealed-bid arena · seed + bots fully determine every log · works offline from a single file</footer>
<script>
"use strict";
${engineSrc}
${botsSrc}
(${uiMain.toString()})();
</script>
</body></html>
`;
}

// ------------------------------------------------------------------ PNG
// Hand-written PNG encoder (zlib from the standard library) plus a tiny
// 3x5 pixel font, so screenshots need no image dependencies.
const FONT = {
  A:[2,5,7,5,5],B:[6,5,6,5,6],C:[3,4,4,4,3],D:[6,5,5,5,6],E:[7,4,6,4,7],F:[7,4,6,4,4],G:[3,4,5,5,3],H:[5,5,7,5,5],I:[7,2,2,2,7],J:[1,1,1,5,2],
  K:[5,5,6,5,5],L:[4,4,4,4,7],M:[5,7,5,5,5],N:[5,7,7,7,5],O:[2,5,5,5,2],P:[6,5,6,4,4],Q:[2,5,5,6,3],R:[6,5,6,5,5],S:[3,4,2,1,6],T:[7,2,2,2,2],
  U:[5,5,5,5,7],V:[5,5,5,5,2],W:[5,5,5,7,5],X:[5,5,2,5,5],Y:[5,5,2,2,2],Z:[7,1,2,4,7],"0":[7,5,5,5,7],"1":[2,6,2,2,7],"2":[6,1,2,4,7],"3":[6,1,2,1,6],
  "4":[5,5,7,1,1],"5":[7,4,6,1,6],"6":[3,4,6,5,2],"7":[7,1,2,2,2],"8":[2,5,2,5,2],"9":[2,5,3,1,6],"-":[0,0,7,0,0],":":[0,2,0,2,0],"/":[1,1,2,4,4],".":[0,0,0,0,2],
  ">":[4,2,1,2,4],"<":[1,2,4,2,1],"+":[0,2,7,2,0],"=":[0,7,0,7,0],"(":[1,2,2,2,1],")":[4,2,2,2,4],"_":[0,0,0,0,7],"#":[5,7,5,7,5],"%":[5,1,2,4,5]," ":[0,0,0,0,0],
  "!":[2,2,2,0,2],"?":[6,1,2,0,2],"*":[5,2,5,0,0],"'":[2,2,0,0,0],",":[0,0,0,2,4],
};
const INK = [232, 236, 244], MUT = [154, 167, 189], ACC = [255, 180, 84],
      BLUE = [76, 194, 255], GREEN = [94, 220, 150], RED = [255, 122, 122],
      BG = [15, 20, 32], PANEL = [22, 30, 46], PANEL2 = [28, 39, 64], LINE = [44, 56, 80];

function makeCanvas(w, h) {
  const px = new Uint8Array(w * h * 3);
  const cv = { w, h, px,
    rect(x, y, rw, rh, c) {
      for (let yy = Math.max(0, y); yy < Math.min(h, y + rh); yy++)
        for (let xx = Math.max(0, x); xx < Math.min(w, x + rw); xx++) {
          const i = (yy * w + xx) * 3;
          px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2];
        }
    },
    frame(x, y, rw, rh, c) {
      cv.rect(x, y, rw, 2, c); cv.rect(x, y + rh - 2, rw, 2, c);
      cv.rect(x, y, 2, rh, c); cv.rect(x + rw - 2, y, 2, rh, c);
    },
    text(str, x, y, scale, c) {
      let cx = x;
      for (const ch of String(str).toUpperCase()) {
        const g = FONT[ch] || FONT["?"];
        for (let r = 0; r < 5; r++)
          for (let col = 0; col < 3; col++)
            if (g[r] & (4 >> col)) cv.rect(cx + col * scale, y + r * scale, scale, scale, c);
        cx += 4 * scale;
      }
      return cx - x;
    },
    bar(x, y, rw, frac, c) {
      cv.rect(x, y, rw, 14, [35, 47, 71]);
      cv.rect(x, y, Math.round(rw * Math.max(0, Math.min(1, frac))), 14, c);
    },
  };
  cv.rect(0, 0, w, h, BG);
  return cv;
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(cv) {
  const raw = Buffer.alloc(cv.h * (1 + cv.w * 3));
  for (let y = 0; y < cv.h; y++) {
    raw[y * (1 + cv.w * 3)] = 0; // filter: none
    raw.set(cv.px.subarray(y * cv.w * 3, (y + 1) * cv.w * 3), y * (1 + cv.w * 3) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(cv.w, 0); ihdr.writeUInt32BE(cv.h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function shotHeader(cv, title, seed, hash) {
  cv.rect(0, 0, cv.w, 84, PANEL);
  cv.text("BOTARENA", 36, 22, 6, ACC);
  cv.text(title, 36, 60, 3, MUT);
  cv.text("SEED " + seed, cv.w - 360, 26, 3, INK);
  cv.text("HASH " + hash, cv.w - 360, 50, 3, BLUE);
}

function shotDuel(sample) {
  const cv = makeCanvas(960, 600);
  shotHeader(cv, "SEALED-BID DUEL - LOWEST BID WINS", sample.seed, sample.hash);
  const ev = sample.legs[0].events[14]; // a mid-leg moment, real data
  const cards = [
    { x: 36, bot: botById(ev.seatA), bid: ev.bidA, cap: ev.capA, score: ev.scoreA, seat: "A" },
    { x: 648, bot: botById(ev.seatB), bid: ev.bidB, cap: ev.capB, score: ev.scoreB, seat: "B" },
  ];
  for (const c of cards) {
    const won = ev.winnerId === c.bot.id;
    cv.rect(c.x, 120, 276, 330, PANEL);
    cv.frame(c.x, 120, 276, 330, won ? ACC : LINE);
    cv.text(c.bot.name, c.x + 22, 142, 5, INK);
    cv.text("SEAT " + c.seat, c.x + 22, 178, 3, MUT);
    cv.text(c.bid === null ? "PASS" : String(c.bid), c.x + 22, 214, 12, won ? ACC : INK);
    cv.text(won ? "WINS ORDER +" + ev.margin : "BID", c.x + 22, 292, 3, won ? GREEN : MUT);
    cv.bar(c.x + 22, 330, 232, c.cap / 24, BLUE);
    cv.text("CAPACITY " + c.cap + "/24", c.x + 22, 352, 3, MUT);
    cv.text(String(c.score), c.x + 22, 378, 6, INK);
    cv.text("MARGIN SCORE", c.x + 22, 414, 3, MUT);
  }
  cv.rect(336, 150, 288, 270, PANEL2);
  cv.frame(336, 150, 288, 270, LINE);
  cv.text("LEG 1 ORDER " + ev.index + "/30", 366, 176, 3, MUT);
  cv.text("SIZE " + ev.size, 396, 220, 7, INK);
  cv.text("CEILING " + ev.ceiling, 366, 272, 5, ACC);
  cv.text("LEGAL " + (3 * ev.size + 1) + "-" + ev.ceiling, 386, 318, 3, MUT);
  cv.text("VS", 452, 356, 6, RED);
  cv.text("30 ORDERS - 24 CAPACITY - SEATS SWAP FOR LEG 2", 150, 500, 3, MUT);
  cv.text(botById(sample.botA).name + " " + sample.totalA + " - " + sample.totalB + " " + botById(sample.botB).name + " FINAL", 250, 540, 4, INK);
  return cv;
}

function shotReplay(sample) {
  const cv = makeCanvas(960, 600);
  shotHeader(cv, "REPLAY - EVERY BID EXPLAINED", sample.seed, sample.hash);
  cv.text("LEG.ORD SIZE CEIL   SEAT A BID      SEAT B BID      WINNER", 48, 108, 3, MUT);
  sample.legs[0].events.slice(0, 12).forEach((ev, i) => {
    const y = 140 + i * 34;
    if (i % 2 === 0) cv.rect(36, y - 6, 888, 30, PANEL);
    const line = "1." + String(ev.index).padEnd(4) + " " + ev.size + "    " + String(ev.ceiling).padEnd(6) +
      (botById(ev.seatA).name + " " + (ev.bidA === null ? "PASS" : ev.bidA)).padEnd(16) +
      (botById(ev.seatB).name + " " + (ev.bidB === null ? "PASS" : ev.bidB)).padEnd(16) +
      (ev.winnerId ? botById(ev.winnerId).name + " +" + ev.margin : "-");
    cv.text(line, 48, y, 3, ev.winnerId === sample.botA ? ACC : INK);
  });
  cv.rect(36, 556, 888, 2, LINE);
  cv.text("SAME SEED = SAME LOG - STEP BACK / FORWARD / SCRUB", 170, 568, 3, BLUE);
  return cv;
}

function shotLeaderboard(rr) {
  const cv = makeCanvas(960, 600);
  shotHeader(cv, "LEADERBOARD - ROUND ROBIN 3-1-0", rr.seed, shortHash(JSON.stringify(rr.standings)));
  cv.text("# BOT              P W D L PTS AVG", 60, 108, 3, MUT);
  const maxPts = Math.max(...rr.standings.map((r) => r.points), 1);
  rr.standings.forEach((r, i) => {
    const y = 146 + i * 52;
    cv.rect(48, y - 8, 864, 42, i === 0 ? PANEL2 : PANEL);
    if (i === 0) cv.frame(48, y - 8, 864, 42, ACC);
    cv.text(String(i + 1), 64, y, 4, i === 0 ? ACC : MUT);
    cv.text(r.name, 120, y, 4, INK);
    cv.text(r.played + " " + r.won + " " + r.drawn + " " + r.lost, 430, y, 4, INK);
    cv.text(String(r.points), 600, y, 4, ACC);
    cv.text(String(r.avgScore), 690, y, 4, BLUE);
    cv.bar(780, y + 2, 110, r.points / maxPts, GREEN);
  });
  cv.text("EVERY BOT PLAYS EVERY BOT - TWO LEGS, SEATS SWAPPED", 170, 566, 3, MUT);
  return cv;
}

function shotVersions(v1m, v2m) {
  const cv = makeCanvas(960, 600);
  shotHeader(cv, "VERSION COMPARISON - SAME SEED, SAME OPPONENT", v1m.seed, v2m.hash);
  const cols = [
    { x: 36, m: v1m, label: botById(v1m.botA).name },
    { x: 492, m: v2m, label: botById(v2m.botA).name },
  ];
  for (const c of cols) {
    cv.rect(c.x, 112, 432, 130, PANEL);
    cv.frame(c.x, 112, 432, 130, LINE);
    cv.text(c.label, c.x + 24, 132, 5, INK);
    cv.text(c.m.totalA + " - " + c.m.totalB + " VS " + botById(c.m.botB).name, c.x + 24, 176, 4, ACC);
    cv.text("HASH " + c.m.hash, c.x + 24, 208, 3, BLUE);
  }
  const e1 = v1m.legs.flatMap((l) => l.events), e2 = v2m.legs.flatMap((l) => l.events);
  const changed = e1.filter((a, i) => a.winnerId !== e2[i].winnerId).length;
  cv.text("ORDERS WITH A DIFFERENT WINNER: " + changed + " / 60", 200, 272, 4, INK);
  let row = 0;
  for (let i = 0; i < e1.length && row < 7; i++) {
    if (e1[i].winnerId === e2[i].winnerId) continue;
    const y = 326 + row * 36;
    cv.rect(60, y - 6, 840, 30, PANEL);
    cv.text("ORDER " + e1[i].leg + "." + e1[i].index + " SIZE " + e1[i].size +
      "   V1 " + (e1[i].winnerId ? botById(e1[i].winnerId).name : "-") +
      "  >  V2 " + (e2[i].winnerId ? botById(e2[i].winnerId).name : "-"), 84, y, 3, row % 2 ? INK : GREEN);
    row++;
  }
  if (row === 0) cv.text("NO WINNER CHANGED ON THIS SEED", 260, 340, 4, MUT);
  return cv;
}

// ----------------------------------------------------------------- main
function pickOutputDir() {
  if (process.env.MAKEFUN_OUTPUT_DIR) return process.env.MAKEFUN_OUTPUT_DIR;
  try {
    mkdirSync("/output", { recursive: true });
    accessSync("/output", constants.W_OK);
    return "/output";
  } catch {
    return join(process.cwd(), "output");
  }
}

function main() {
  const out = pickOutputDir();
  mkdirSync(join(out, "game"), { recursive: true });
  mkdirSync(join(out, "screenshots"), { recursive: true });

  const sample = runMatch("arena-1", "sprint", "taktik");
  const rr = roundRobin("arena-1");
  const v1m = runMatch("arena-1", "taktik", "sprint");
  const v2m = runMatch("arena-1", "taktik2", "sprint");

  writeFileSync(join(out, "game", "index.html"), buildHtml());
  const shots = {
    "duel.png": shotDuel(sample),
    "replay.png": shotReplay(sample),
    "leaderboard.png": shotLeaderboard(rr),
    "versions.png": shotVersions(v1m, v2m),
  };
  for (const [name, cv] of Object.entries(shots)) {
    writeFileSync(join(out, "screenshots", name), encodePng(cv));
  }

  const dossier = {
    title: "BotArena — a replayable sealed-bid duel arena",
    bounty: "u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b",
    howToOpen: "Open game/index.html in any browser. Single static file, no network requests, works offline.",
    rules: {
      ordersPerLeg: 30, orderSize: "1-5", priceCeiling: "8-28", capacityPerBotPerLeg: 24,
      legalBid: "integer, 3*size < bid <= ceiling, order size must fit remaining capacity; null = pass",
      winner: "lowest valid bid; tie goes to seat A",
      scoring: "winner spends `size` capacity and scores margin = bid - 3*size",
      match: "two legs with seats swapped, leg scores added; higher total wins",
      determinism: "orders and bot randomness derive only from the seed; same seed + same bots => identical log and short hash",
    },
    bots: BOTS.map(({ id, family, version, name, desc }) => ({ id, family, version, name, desc })),
    features: [
      "Duel: pick bot A / bot B / seed, play-pause-step-scrub, bids, winner, remaining capacity and score per order",
      "Replay: restart from seed, step through all 60 orders with a plain-language reason for every result",
      "Leaderboard: full round-robin, W/D/L, 3-1-0 points, average score, every match hash",
      "Version comparison: v1 vs v2 of a bot family against the same opponent on the same seed, listing every changed order",
      "Developer: bot interface docs, JSON export/import of duel logs with hash verification",
    ],
    sample: {
      seed: sample.seed, botA: sample.botA, botB: sample.botB,
      totalA: sample.totalA, totalB: sample.totalB, winner: sample.winner, hash: sample.hash,
      leaderboardTop: rr.standings.slice(0, 3).map((r) => ({ bot: r.id, points: r.points, avgScore: r.avgScore })),
    },
    files: ["game/index.html", "screenshots/duel.png", "screenshots/replay.png",
            "screenshots/leaderboard.png", "screenshots/versions.png", "dossier.json"],
  };
  writeFileSync(join(out, "dossier.json"), JSON.stringify(dossier, null, 2) + "\n");
  console.log("BotArena written to " + out);
  console.log("sample seed=" + sample.seed + " " + sample.botA + " " + sample.totalA +
              " - " + sample.totalB + " " + sample.botB + " hash=" + sample.hash);
}

main();
