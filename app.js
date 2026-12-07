// AuraSheet front end. Plain ES modules, no build step, runs on GitHub Pages.
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js?v=202612071453";

const $app = document.getElementById("app");
const configured = !SUPABASE_URL.includes("YOUR-PROJECT") && !SUPABASE_ANON_KEY.startsWith("YOUR-");
const sb = configured ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;
const BUCKET = "proposal-images";

const state = {
  session: null,
  me: null,             // my profile row
  members: new Map(),   // id -> profile (only visible once active)
  unread: 0,
  toVote: 0,
  recovery: false,      // came from a password-reset email
};

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n) => (n > 0 ? "+" : "") + n.toLocaleString();
const hue = (id) => [...String(id)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
const member = (id) => state.members.get(id) || { id, display_name: "Someone", aura: 0 };
const needed = (p) => Math.floor(p.eligible_voters / 2) + 1;

function avatar(p, size = "") {
  const name = p?.display_name || "?";
  return `<span class="avatar ${size}" style="background:linear-gradient(135deg,hsl(${hue(p?.id)} 70% 55%),hsl(${(hue(p?.id) + 50) % 360} 70% 40%))">${esc(name[0].toUpperCase())}</span>`;
}

function ago(ts) {
  const s = (Date.now() - new Date(ts).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 604800) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ts).toLocaleDateString();
}

function toast(msg, err = false) {
  const t = document.createElement("div");
  t.className = "toast" + (err ? " err" : "");
  t.textContent = msg;
  document.getElementById("toasts").append(t);
  setTimeout(() => t.remove(), 4200);
}

function fail(error) {
  console.error(error);
  toast(error?.message?.replace(/^.*?: /, "") || String(error), true);
}

async function busy(btn, fn) {
  const label = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.innerHTML = "…"; }
  try { return await fn(); } catch (e) { fail(e); } finally { if (btn && btn.isConnected) { btn.disabled = false; btn.innerHTML = label; } }
}

// ------------------------------------------------------------------ data
async function loadMe() {
  const { data, error } = await sb.from("profiles").select("*").eq("id", state.session.user.id).maybeSingle();
  if (error) throw error;
  state.me = data;
}

async function loadMembers() {
  const { data, error } = await sb.from("profiles").select("*").order("aura", { ascending: false }).order("display_name");
  if (error) throw error;
  state.members = new Map(data.map((m) => [m.id, m]));
  if (state.me) state.me = state.members.get(state.me.id) || state.me;
}

async function loadCounts() {
  const [{ count: unread }, open, mine] = await Promise.all([
    sb.from("notifications").select("id", { count: "exact", head: true }).eq("read", false),
    sb.from("proposals").select("id,target_id,created_at").eq("status", "open"),
    sb.from("votes").select("proposal_id").eq("voter_id", state.me.id),
  ]);
  state.unread = unread || 0;
  const voted = new Set((mine.data || []).map((v) => v.proposal_id));
  state.toVote = (open.data || []).filter((p) => canVote(p, voted)).length;
  setBadge("notif-badge", state.unread);
  setBadge("vote-badge", state.toVote);
}

function setBadge(id, n) {
  const el = document.getElementById(id);
  el.hidden = !n;
  el.textContent = n > 9 ? "9+" : n;
}

function canVote(p, votedSet) {
  return p.status !== "approved" && p.status !== "rejected" && p.status !== "cancelled"
    && p.target_id !== state.me.id
    && new Date(state.me.activated_at) <= new Date(p.created_at)
    && !votedSet.has(p.id);
}

async function fetchProposals(query) {
  const { data, error } = await query;
  if (error) throw error;
  const ids = data.map((p) => p.id);
  const votes = ids.length ? (await sb.from("votes").select("*").in("proposal_id", ids)).data || [] : [];
  const byP = new Map(ids.map((id) => [id, []]));
  votes.forEach((v) => byP.get(v.proposal_id)?.push(v));
  data.forEach((p) => (p.votes = byP.get(p.id) || []));
  return data;
}

const urlCache = new Map();
async function signImages(proposals) {
  const paths = [...new Set(proposals.flatMap((p) => p.image_paths))].filter((p) => !urlCache.has(p));
  if (paths.length) {
    const { data } = await sb.storage.from(BUCKET).createSignedUrls(paths, 3600);
    (data || []).forEach((d) => d.signedUrl && urlCache.set(d.path, d.signedUrl));
  }
}

// ------------------------------------------------------------------ components
function proposalCard(p, { detail = false } = {}) {
  const t = member(p.target_id), by = member(p.proposer_id);
  const voted = new Set(p.votes.filter((v) => v.voter_id === state.me.id).map((v) => v.proposal_id));
  const mayVote = p.status === "open" && canVote(p, voted);
  const yes = p.votes.filter((v) => v.approve).length, no = p.votes.length - yes;
  const need = needed(p);
  const imgs = p.image_paths.map((path) => urlCache.get(path)).filter(Boolean);
  const inner = `
    <div class="head">
      ${avatar(t)}
      <div class="who"><b>${esc(t.display_name)}</b><span class="muted small">proposed by ${esc(by.display_name)} · ${ago(p.created_at)}</span></div>
      <span class="chip ${p.amount > 0 ? "gain" : "loss"}">${fmt(p.amount)}</span>
    </div>
    <div class="reason">${esc(p.reason)}</div>
    ${imgs.length ? `<div class="thumbs">${imgs.map((u) => `<img src="${esc(u)}" data-zoom loading="lazy" alt="attachment">`).join("")}</div>` : ""}
    <div class="meter"><i class="yes" style="width:${(yes / p.eligible_voters) * 100}%"></i><i class="no" style="width:${(no / p.eligible_voters) * 100}%"></i></div>
    <div class="row small">
      <span class="muted">✅ ${yes} · ❌ ${no} · needs ${need} of ${p.eligible_voters} to pass</span>
      <span class="spacer"></span>
      <span class="chip status ${p.status}">${p.status}</span>
    </div>`;
  const voteBar = mayVote ? `
    <div class="votebar">
      <button class="btn gain" data-vote="${p.id}" data-approve="1">✅ Approve</button>
      <button class="btn loss" data-vote="${p.id}" data-approve="0">❌ Reject</button>
    </div>` : "";
  if (!detail) return `<div class="card"><a class="prop" href="#/proposal/${p.id}">${inner}</a>${voteBar}</div>`;

  const voters = p.votes.map((v) => `<span class="voter ${v.approve ? "yes" : "no"}">${avatar(member(v.voter_id), "sm")}${esc(member(v.voter_id).display_name)}</span>`).join("");
  const canCancel = p.status === "open" && (p.proposer_id === state.me.id || state.me.is_admin);
  return `<div class="card prop detail">${inner}${voteBar}
    <h2 style="margin-top:18px">Votes</h2>
    <div class="voters">${voters || '<span class="muted">No votes yet</span>'}</div>
    ${p.target_id === state.me.id && p.status === "open" ? '<p class="muted small">This one is about you, so you can\'t vote on it.</p>' : ""}
    ${canCancel ? `<div style="margin-top:16px"><button class="btn ghost sm" data-cancel="${p.id}">Withdraw proposal</button></div>` : ""}
  </div>`;
}

function historyList(items, who) {
  if (!items.length) return `<div class="empty">No aura changes yet.</div>`;
  return `<ul class="hist">${items.map((p) => `
    <li>
      <span class="chip ${p.amount > 0 ? "gain" : "loss"}">${fmt(p.amount)}</span>
      <a class="txt" href="#/proposal/${p.id}" style="color:inherit">
        <div>${who ? `<b>${esc(member(p.target_id).display_name)}</b> · ` : ""}${esc(p.reason)}</div>
        <span class="muted small">${ago(p.resolved_at || p.created_at)} · by ${esc(member(p.proposer_id).display_name)}</span>
      </a>
    </li>`).join("")}</ul>`;
}

function pushBanner() {
  const st = pushStatus();
  if (st === "on" || st === "unsupported" || localStorage.getItem("hidePushBanner")) return "";
  const msg = st === "ios-install"
    ? "To get notifications on iPhone, tap Share → <b>Add to Home Screen</b>, then open AuraSheet from there."
    : st === "denied" ? "Notifications are blocked for this site in your browser settings."
    : "Turn on notifications so you know when there's something to vote on.";
  return `<div class="banner"><span style="font-size:1.4rem">🔔</span><div style="flex:1">${msg}</div>
    ${st === "off" ? '<button class="btn primary sm" data-push-on>Turn on</button>' : ""}
    <button class="btn ghost sm" data-hide-banner title="Dismiss">✕</button></div>`;
}

// ------------------------------------------------------------------ views
const views = {};

views.setup = () => `
  <div class="auth card stack">
    <div class="logo"><img src="icons/icon-192.png" alt=""><h1>AuraSheet</h1></div>
    <p>Almost there. Open <code>config.js</code> and paste in your Supabase project URL and anon key, then reload.</p>
    <p class="muted small">See README.md for the full setup steps.</p>
  </div>`;

views.login = () => `
  <form class="auth card" id="login-form">
    <div class="logo"><img src="icons/icon-192.png" alt=""><h1>AuraSheet</h1><p class="muted">Sign in to see where your aura stands.</p></div>
    <div class="field"><label>Email</label><input type="email" name="email" required autocomplete="email"></div>
    <div class="field"><label>Password</label><input type="password" name="password" required autocomplete="current-password"></div>
    <button class="btn primary block">Sign in</button>
    <div class="switch small"><a href="#/forgot">Forgot password?</a></div>
    <div class="switch">New here? <a href="#/register">Create an account</a></div>
  </form>`;

views.register = () => `
  <form class="auth card" id="register-form">
    <div class="logo"><img src="icons/icon-192.png" alt=""><h1>Join AuraSheet</h1><p class="muted">An admin approves new players before they can join in.</p></div>
    <div class="field"><label>Display name</label><input type="text" name="name" required maxlength="40" autocomplete="nickname"></div>
    <div class="field"><label>Email</label><input type="email" name="email" required autocomplete="email"></div>
    <div class="field"><label>Password</label><input type="password" name="password" required minlength="6" autocomplete="new-password"></div>
    <button class="btn primary block">Create account</button>
    <div class="switch">Already have one? <a href="#/login">Sign in</a></div>
  </form>`;

views.forgot = () => `
  <form class="auth card" id="forgot-form">
    <div class="logo"><img src="icons/icon-192.png" alt=""><h1>Reset password</h1><p class="muted">We'll email you a reset link.</p></div>
    <div class="field"><label>Email</label><input type="email" name="email" required></div>
    <button class="btn primary block">Send link</button>
    <div class="switch"><a href="#/login">Back to sign in</a></div>
  </form>`;

views.newpassword = () => `
  <form class="auth card" id="newpw-form">
    <div class="logo"><img src="icons/icon-192.png" alt=""><h1>Choose a new password</h1></div>
    <div class="field"><label>New password</label><input type="password" name="password" required minlength="6" autocomplete="new-password"></div>
    <button class="btn primary block">Save password</button>
  </form>`;

views.pending = () => `
  <div class="auth card stack" style="text-align:center">
    <div class="logo"><img src="icons/icon-192.png" alt=""><h1>${state.me?.status === "disabled" ? "Account disabled" : "Waiting for approval"}</h1></div>
    <p class="muted">${state.me?.status === "disabled"
      ? "An admin has disabled this account."
      : `Hi ${esc(state.me?.display_name)}! An admin has been notified and needs to let you in. This page updates by itself once they do.`}</p>
    <button class="btn" data-signout>Sign out</button>
  </div>`;

views.dashboard = async () => {
  await loadMembers();
  const me = state.me;
  const list = [...state.members.values()].filter((m) => m.status === "active");
  const rank = list.findIndex((m) => m.id === me.id) + 1;
  const [open, mine, recent] = await Promise.all([
    fetchProposals(sb.from("proposals").select("*").eq("status", "open").order("created_at", { ascending: false })),
    sb.from("proposals").select("*").eq("target_id", me.id).eq("status", "approved").order("resolved_at", { ascending: false }).limit(8),
    sb.from("proposals").select("*").eq("status", "approved").order("resolved_at", { ascending: false }).limit(6),
  ]);
  const voted = new Set(open.flatMap((p) => p.votes.filter((v) => v.voter_id === me.id).map((v) => v.proposal_id)));
  const todo = open.filter((p) => canVote(p, voted));
  const aboutMe = open.filter((p) => p.target_id === me.id);
  await signImages(todo);
  const gained = (mine.data || []).filter((p) => p.amount > 0).reduce((s, p) => s + p.amount, 0);
  const lost = (mine.data || []).filter((p) => p.amount < 0).reduce((s, p) => s + p.amount, 0);

  return `<div class="stack">
    ${pushBanner()}
    <div class="card hero">
      <div class="row">${avatar(me, "lg")}<div><div class="muted small">Your aura</div><h1 style="margin:0">${esc(me.display_name)}</h1></div></div>
      <div class="aura-big ${me.aura < 0 ? "neg" : "pos"}" style="margin-top:14px">${me.aura.toLocaleString()}</div>
      <div class="stats">
        <div class="stat"><b>#${rank || "–"}</b><span>of ${list.length} players</span></div>
        <div class="stat"><b style="color:var(--gain)">${fmt(gained)}</b><span>recent gains</span></div>
        <div class="stat"><b style="color:var(--loss)">${lost ? fmt(lost) : "0"}</b><span>recent losses</span></div>
        <div class="stat"><b>${aboutMe.length}</b><span>open about you</span></div>
      </div>
    </div>
    <div>
      <div class="section-head"><h2>Waiting for your vote</h2><a href="#/proposals" class="small">All votes →</a></div>
      <div class="stack">${todo.length ? todo.map((p) => proposalCard(p)).join("") : '<div class="empty">You\'re all caught up. <a href="#/propose">Propose something</a></div>'}</div>
    </div>
    <div class="grid grid-2">
      <div class="card"><div class="section-head"><h2>Your aura history</h2></div>${historyList(mine.data || [], false)}</div>
      <div class="card"><div class="section-head"><h2>Latest across the group</h2><a href="#/leaderboard" class="small">Leaderboard →</a></div>${historyList(recent.data || [], true)}</div>
    </div>
  </div>`;
};

views.leaderboard = async () => {
  await loadMembers();
  const list = [...state.members.values()].filter((m) => m.status === "active");
  const top = list.slice(0, 3);
  const podium = list.length >= 3 ? `<div class="podium">
    ${[1, 0, 2].map((i) => `<a href="#/member/${top[i].id}" class="p${i + 1}"><div class="medal">${["🥇", "🥈", "🥉"][i]}</div>${avatar(top[i], "lg")}<div>${esc(top[i].display_name)}</div><b>${top[i].aura.toLocaleString()}</b></a>`).join("")}
  </div>` : "";
  return `<div class="stack">
    <h1>Leaderboard</h1>
    ${podium}
    <div class="card"><ol class="board">${list.map((m, i) => `
      <li class="${m.id === state.me.id ? "me" : ""}"><a href="#/member/${m.id}">
        <span class="rank">${i + 1}</span>${avatar(m)}<span class="name">${esc(m.display_name)}${m.id === state.me.id ? ' <span class="muted small">(you)</span>' : ""}</span>
        <span class="pts ${m.aura < 0 ? "neg" : ""}">${m.aura.toLocaleString()}</span>
      </a></li>`).join("")}</ol></div>
  </div>`;
};

views.member = async (id) => {
  await loadMembers();
  const m = state.members.get(id);
  if (!m) return `<div class="empty">Player not found.</div>`;
  const list = [...state.members.values()].filter((x) => x.status === "active");
  const { data } = await sb.from("proposals").select("*").eq("target_id", id).eq("status", "approved").order("resolved_at", { ascending: false }).limit(50);
  return `<div class="stack">
    <div class="card hero">
      <div class="row">${avatar(m, "lg")}<div><div class="muted small">Rank #${list.findIndex((x) => x.id === id) + 1}</div><h1 style="margin:0">${esc(m.display_name)}</h1></div></div>
      <div class="aura-big ${m.aura < 0 ? "neg" : "pos"}" style="margin-top:14px">${m.aura.toLocaleString()}</div>
      ${m.id !== state.me.id ? `<div style="margin-top:16px"><a class="btn primary" href="#/propose?target=${m.id}">Propose aura change</a></div>` : ""}
    </div>
    <div class="card"><h2>Aura history</h2>${historyList(data || [], false)}</div>
  </div>`;
};

views.proposals = async (_, params) => {
  const tab = params.get("tab") || "open";
  await loadMembers();
  const q = sb.from("proposals").select("*").order("created_at", { ascending: false }).limit(60);
  const list = await fetchProposals(tab === "open" ? q.eq("status", "open") : q.neq("status", "open"));
  await signImages(list);
  return `<div class="stack">
    <div class="section-head"><h1>Votes</h1><a class="btn primary sm" href="#/propose">＋ New proposal</a></div>
    <div class="tabs"><a href="#/proposals?tab=open" class="${tab === "open" ? "active" : ""}">Open</a><a href="#/proposals?tab=done" class="${tab !== "open" ? "active" : ""}">Decided</a></div>
    ${list.length ? list.map((p) => proposalCard(p)).join("") : `<div class="empty">${tab === "open" ? "Nothing open right now." : "Nothing decided yet."}</div>`}
  </div>`;
};

views.proposal = async (id) => {
  await loadMembers();
  const [p] = await fetchProposals(sb.from("proposals").select("*").eq("id", id));
  if (!p) return `<div class="empty">Proposal not found.</div>`;
  await signImages([p]);
  return `<div class="stack"><a href="#/proposals" class="small">← All votes</a>${proposalCard(p, { detail: true })}</div>`;
};

views.propose = async (_, params) => {
  await loadMembers();
  const others = [...state.members.values()].filter((m) => m.status === "active" && m.id !== state.me.id)
    .sort((a, b) => a.display_name.localeCompare(b.display_name));
  if (!others.length) return `<div class="empty">You're the only player so far. Invite friends to sign up, then approve them in Admin.</div>`;
  const pre = params.get("target");
  return `<form class="card" id="propose-form" style="max-width:620px;margin:0 auto">
    <h1>Propose an aura change</h1>
    <p class="muted small">Everyone except the player gets a vote. It passes with more than half of them.</p>
    <div class="field"><label>Player</label>
      <select name="target" required><option value="">Choose a player…</option>
      ${others.map((m) => `<option value="${m.id}" ${m.id === pre ? "selected" : ""}>${esc(m.display_name)} (${m.aura.toLocaleString()})</option>`).join("")}</select></div>
    <div class="field"><label>Gain or loss</label>
      <div class="seg"><input type="radio" name="dir" id="dir-g" value="gain" checked><label for="dir-g">⬆ Aura gain</label>
      <input type="radio" name="dir" id="dir-l" value="loss"><label for="dir-l">⬇ Aura loss</label></div></div>
    <div class="field"><label>Amount</label><input type="number" name="amount" min="1" max="1000000" step="1" required value="100">
      <div class="quick">${[10, 50, 100, 500, 1000].map((n) => `<button type="button" class="btn sm" data-amt="${n}">${n}</button>`).join("")}</div></div>
    <div class="field"><label>Why?</label><textarea name="reason" required maxlength="1000" placeholder="What did they do?"></textarea></div>
    <div class="field"><label>Evidence (optional, up to 4 images)</label>
      <label class="drop" for="imgs">📷 Tap to add images</label>
      <input type="file" id="imgs" accept="image/*" multiple hidden>
      <div class="previews" id="previews"></div></div>
    <button class="btn primary block" type="submit">Submit proposal</button>
  </form>`;
};

views.rules = async () => {
  await loadMembers();
  const n = [...state.members.values()].filter((m) => m.status === "active").length;
  const voters = Math.max(n - 1, 1), need = Math.floor(voters / 2) + 1;
  const sec = (title, items) => `<div class="card"><h2>${title}</h2><ul class="rules">${items.map((i) => `<li>${i}</li>`).join("")}</ul></div>`;
  return `<div class="stack" style="max-width:720px;margin:0 auto">
    <h1>Rules</h1>
    ${sec("Proposals", [
      "Any player can propose an aura <b>gain</b> or <b>loss</b> of any amount for any other player.",
      "You can't propose for yourself.",
      "Every proposal needs a reason, and you can attach up to 4 images as evidence.",
      "The proposer or an admin can withdraw a proposal while it's still open.",
    ])}
    ${sec("Voting", [
      "Every active player votes, <b>except the player the proposal is about</b>.",
      "The proposer's own vote automatically counts as an approve.",
      "A proposal <b>passes</b> as soon as <b>more than half</b> of the voters approve it.",
      "It's <b>rejected</b> as soon as it can no longer pass. <b>A tie is a rejection.</b>",
      "Votes are final: no changing your mind.",
      "Players who join after a proposal was made don't vote on it.",
      "Example: with 6 players, a proposal about Bob has 5 voters and needs 3 approvals.",
      `Right now there are <b>${n}</b> players, so each proposal has ${voters} voter${voters === 1 ? "" : "s"} and needs <b>${need}</b> approval${need === 1 ? "" : "s"}.`,
    ])}
    ${sec("Points", [
      "Everyone starts at 0 aura.",
      "Points change <b>only</b> when a proposal passes, and they apply instantly.",
      "Nobody can edit points directly, <b>admins included</b>.",
      "Aura can go negative.",
    ])}
  </div>`;
};

views.notifications = async () => {
  const { data, error } = await sb.from("notifications").select("*").order("created_at", { ascending: false }).limit(100);
  if (error) throw error;
  return `<div class="stack">
    <div class="section-head"><h1>Alerts</h1>${data.some((n) => !n.read) ? '<button class="btn sm" data-read-all>Mark all read</button>' : ""}</div>
    ${pushBanner()}
    <div class="card">${data.length ? data.map((n) => `
      <a class="notif ${n.read ? "" : "unread"}" href="${esc(n.url)}" data-notif="${n.id}">
        <span class="dot"></span><div style="flex:1"><b>${esc(n.title)}</b><div class="muted small">${esc(n.body)}</div></div>
        <span class="muted small">${ago(n.created_at)}</span>
      </a>`).join("") : '<div class="empty">No alerts yet.</div>'}</div>
  </div>`;
};

views.profile = async () => {
  const st = pushStatus();
  const pushText = { on: "On for this device", off: "Off", denied: "Blocked in browser settings", unsupported: "Not supported in this browser", "ios-install": "Add AuraSheet to your Home Screen first (Share → Add to Home Screen)" }[st];
  return `<div class="stack" style="max-width:620px;margin:0 auto">
    <div class="card row">${avatar(state.me, "lg")}<div><h1 style="margin:0">${esc(state.me.display_name)}</h1><span class="muted small">${esc(state.session.user.email)}${state.me.is_admin ? " · admin" : ""}</span></div></div>
    <form class="card" id="name-form"><h2>Display name</h2>
      <div class="row"><input type="text" name="name" maxlength="40" required value="${esc(state.me.display_name)}"><button class="btn primary">Save</button></div></form>
    <div class="card"><h2>Notifications</h2>
      <p class="muted">${pushText}</p>
      ${st === "off" ? '<button class="btn primary" data-push-on>Turn on notifications</button>' : ""}
      ${st === "on" ? '<button class="btn" data-push-test>Send me a test</button> <button class="btn ghost" data-push-off>Turn off</button>' : ""}</div>
    ${state.me.is_admin ? '<a class="card" href="#/admin" style="color:var(--text)"><h2 style="margin:0">⚙ Admin: manage players →</h2></a>' : ""}
    <button class="btn" data-signout>Sign out</button>
  </div>`;
};

views.admin = async () => {
  if (!state.me.is_admin) return `<div class="empty">Admins only.</div>`;
  await loadMembers();
  const all = [...state.members.values()];
  const group = (s) => all.filter((m) => m.status === s);
  const rowFor = (m, actions) => `<li class="row" style="padding:10px 0;border-bottom:1px solid var(--line)">${avatar(m)}<div style="flex:1"><b>${esc(m.display_name)}</b>${m.is_admin ? ' <span class="chip status">admin</span>' : ""}<div class="muted small">joined ${ago(m.created_at)}</div></div><div class="row wrap" style="gap:6px;justify-content:flex-end">${m.id === state.me.id ? '<span class="muted small">you</span>' : actions}</div></li>`;
  const btn = (id, label, attrs, cls = "") => `<button class="btn sm ${cls}" data-admin="${id}" ${attrs}>${label}</button>`;
  return `<div class="stack">
    <h1>Admin</h1>
    <div class="card"><h2>Waiting for approval (${group("pending").length})</h2>
      <ul style="list-style:none;margin:0;padding:0">${group("pending").map((m) => rowFor(m, btn(m.id, "Approve", 'data-status="active"', "gain") + btn(m.id, "Decline", 'data-status="disabled"', "loss"))).join("") || '<li class="muted">Nobody waiting.</li>'}</ul></div>
    <div class="card"><h2>Players (${group("active").length})</h2>
      <ul style="list-style:none;margin:0;padding:0">${group("active").map((m) => rowFor(m,
        (m.is_admin ? btn(m.id, "Remove admin", 'data-admin-flag="0"') : btn(m.id, "Make admin", 'data-admin-flag="1"')) + btn(m.id, "Disable", 'data-status="disabled"', "loss"))).join("")}</ul></div>
    ${group("disabled").length ? `<div class="card"><h2>Disabled</h2><ul style="list-style:none;margin:0;padding:0">${group("disabled").map((m) => rowFor(m, btn(m.id, "Re-activate", 'data-status="active"'))).join("")}</ul></div>` : ""}
  </div>`;
};

// ------------------------------------------------------------------ router
const PUBLIC = new Set(["login", "register", "forgot"]);
const LIVE = new Set(["rules", "dashboard", "leaderboard", "member", "proposals", "proposal", "notifications", "admin"]);
let renderSeq = 0;

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, qs] = raw.split("?");
  const [name, arg] = path.split("/");
  return { name: name || "dashboard", arg, params: new URLSearchParams(qs || "") };
}

async function render({ quiet = false } = {}) {
  const seq = ++renderSeq;
  let { name, arg, params } = parseRoute();
  const top = document.getElementById("topbar");

  if (!configured) name = "setup";
  else if (state.recovery) name = "newpassword";
  else if (!state.session) { if (!PUBLIC.has(name)) name = "login"; }
  else if (!state.me || state.me.status !== "active") name = "pending";
  else if (PUBLIC.has(name)) { location.hash = "#/"; return; }

  const signedIn = state.session && state.me?.status === "active" && !state.recovery;
  top.hidden = !signedIn;
  if (signedIn) {
    document.getElementById("me-link").innerHTML = avatar(state.me, "sm");
    document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.dataset.route === name));
  }
  const view = views[name] || views.dashboard;
  if (!quiet) $app.innerHTML = `<div class="loading">Loading…</div>`;
  try {
    const html = await view(arg, params);
    if (seq !== renderSeq) return; // a newer render started
    const y = window.scrollY;
    $app.innerHTML = html;
    if (quiet) window.scrollTo(0, y); else window.scrollTo(0, 0);
    if (signedIn) loadCounts().catch(console.error);
  } catch (e) {
    if (seq === renderSeq) $app.innerHTML = `<div class="empty">Something went wrong: ${esc(e.message)}</div>`;
    console.error(e);
  }
}

// Re-render live views when data changes (debounced, keeps scroll position).
let liveTimer;
function liveRefresh() {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => {
    if (!state.me || state.me.status !== "active") return;
    if (LIVE.has(parseRoute().name)) render({ quiet: true }); else loadCounts().catch(console.error);
  }, 400);
}

let channel;
function subscribeLive() {
  if (channel) sb.removeChannel(channel);
  const uid = state.session.user.id;
  channel = sb.channel("aura-live")
    .on("postgres_changes", { event: "*", schema: "public", table: "profiles" }, async (e) => {
      if (e.new?.id === uid) {
        const was = state.me?.status;
        state.me = { ...state.me, ...e.new };
        if (was !== state.me.status) { if (state.me.status === "active") await loadMembers(); return render(); }
      }
      liveRefresh();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "proposals" }, liveRefresh)
    .on("postgres_changes", { event: "*", schema: "public", table: "votes" }, liveRefresh)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "notifications", filter: `user_id=eq.${uid}` }, (e) => {
      if (document.visibilityState === "visible") toast("🔔 " + e.new.title);
      liveRefresh();
    })
    .subscribe();
}

// ------------------------------------------------------------------ push notifications
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
let pushOn = false;

function pushStatus() {
  if (isIOS && !standalone && !("PushManager" in window)) return "ios-install";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return isIOS && !standalone ? "ios-install" : "unsupported";
  if (Notification.permission === "denied") return "denied";
  return pushOn ? "on" : "off";
}

async function swReg() {
  return navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" });
}

async function refreshPushState() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
  const reg = await swReg();
  const sub = await reg.pushManager.getSubscription();
  pushOn = !!sub && Notification.permission === "granted";
  if (sub && pushOn) { // keep the server copy in sync (also re-links after switching accounts)
    const j = sub.toJSON();
    await sb.rpc("save_push_subscription", { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth });
  }
}

function b64ToBytes(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function enablePush() {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notifications were not allowed");
  const res = await fetch(`${SUPABASE_URL}/functions/v1/push`, { headers: { apikey: SUPABASE_ANON_KEY } });
  if (!res.ok) throw new Error("Push isn't set up on the server yet (see README step 5)");
  const { publicKey } = await res.json();
  const reg = await swReg();
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    try {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
    } catch (e) {
      // AbortError "push service error" = the browser itself can't reach its push service.
      if (e?.name === "AbortError") {
        const brave = navigator.brave && (await navigator.brave.isBrave().catch(() => false));
        throw new Error(brave
          ? "Brave blocks push by default: open brave://settings/privacy, turn on \"Use Google services for push messaging\", restart Brave, then try again"
          : "This browser couldn't reach its push service. Try Chrome, Edge, Firefox or Safari");
      }
      throw e;
    }
  }
  const j = sub.toJSON();
  const { error } = await sb.rpc("save_push_subscription", { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth });
  if (error) throw error;
  pushOn = true;
  toast("Notifications are on 🎉");
}

async function disablePush() {
  const reg = await swReg();
  const sub = await reg.pushManager.getSubscription();
  if (sub) {
    await sb.from("push_subscriptions").delete().eq("endpoint", sub.endpoint);
    await sub.unsubscribe();
  }
  pushOn = false;
}

// ------------------------------------------------------------------ image handling
let pendingImages = []; // File/Blob list for the propose form

async function compress(file) {
  if (file.type === "image/gif" || !file.type.startsWith("image/")) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.85));
    return blob && blob.size < file.size ? blob : file;
  } catch { return file; }
}

function drawPreviews() {
  const el = document.getElementById("previews");
  if (!el) return;
  el.innerHTML = pendingImages.map((f, i) => `<div><img src="${URL.createObjectURL(f)}" alt=""><button type="button" data-rm-img="${i}">✕</button></div>`).join("");
}

async function uploadImages() {
  const paths = [];
  for (const f of pendingImages) {
    const blob = await compress(f);
    const ext = blob.type === "image/jpeg" ? "jpg" : (blob.type.split("/")[1] || "img");
    const path = `${state.me.id}/${crypto.randomUUID()}.${ext}`;
    const { error } = await sb.storage.from(BUCKET).upload(path, blob, { contentType: blob.type || "image/jpeg" });
    if (error) throw error;
    paths.push(path);
  }
  return paths;
}

// ------------------------------------------------------------------ events
document.addEventListener("submit", async (e) => {
  const f = e.target;
  const btn = f.querySelector("button[type=submit], button:not([type])");
  const v = Object.fromEntries(new FormData(f));
  e.preventDefault();

  if (f.id === "login-form") busy(btn, async () => {
    const { error } = await sb.auth.signInWithPassword({ email: v.email, password: v.password });
    if (error) throw error;
  });

  if (f.id === "register-form") busy(btn, async () => {
    const { data, error } = await sb.auth.signUp({
      email: v.email, password: v.password,
      options: { data: { display_name: v.name.trim() }, emailRedirectTo: location.origin + location.pathname },
    });
    if (error) throw error;
    if (!data.session) $app.innerHTML = `<div class="auth card" style="text-align:center"><h1>Check your email</h1><p class="muted">We sent a confirmation link to ${esc(v.email)}. Open it, then sign in.</p><a class="btn" href="#/login">Back to sign in</a></div>`;
  });

  if (f.id === "forgot-form") busy(btn, async () => {
    const { error } = await sb.auth.resetPasswordForEmail(v.email, { redirectTo: location.origin + location.pathname });
    if (error) throw error;
    toast("Reset link sent. Check your email.");
  });

  if (f.id === "newpw-form") busy(btn, async () => {
    const { error } = await sb.auth.updateUser({ password: v.password });
    if (error) throw error;
    state.recovery = false;
    toast("Password updated");
    location.hash = "#/";
    render();
  });

  if (f.id === "name-form") busy(btn, async () => {
    const { error } = await sb.rpc("update_my_name", { p_name: v.name });
    if (error) throw error;
    await loadMe(); toast("Name saved"); render();
  });

  if (f.id === "propose-form") busy(btn, async () => {
    const amount = Math.abs(parseInt(v.amount, 10)) * (v.dir === "loss" ? -1 : 1);
    if (!amount) throw new Error("Enter an amount");
    const images = await uploadImages();
    const { data, error } = await sb.rpc("create_proposal", { p_target: v.target, p_amount: amount, p_reason: v.reason.trim(), p_images: images });
    if (error) throw error;
    pendingImages = [];
    toast("Proposal submitted");
    location.hash = `#/proposal/${data}`;
  });
});

document.addEventListener("change", (e) => {
  if (e.target.id === "imgs") {
    const files = [...e.target.files].filter((f) => f.type.startsWith("image/"));
    pendingImages = [...pendingImages, ...files].slice(0, 4);
    if (files.length + pendingImages.length > 4) toast("Up to 4 images per proposal");
    e.target.value = "";
    drawPreviews();
  }
});

document.addEventListener("click", async (e) => {
  const t = e.target.closest("button, a, img[data-zoom]");
  if (!t) return;
  const d = t.dataset;

  if (t.matches("img[data-zoom]")) {
    e.preventDefault(); e.stopPropagation();
    const lb = document.getElementById("lightbox");
    lb.querySelector("img").src = t.src; lb.hidden = false;
    return;
  }
  if (d.vote) {
    e.preventDefault();
    return busy(t, async () => {
      const { data, error } = await sb.rpc("cast_vote", { p_proposal: Number(d.vote), p_approve: d.approve === "1" });
      if (error) throw error;
      toast(data === "open" ? "Vote counted" : `Vote counted. Proposal ${data}!`);
      render({ quiet: true });
    });
  }
  if (d.cancel) return busy(t, async () => {
    if (!confirm("Withdraw this proposal?")) return;
    const { error } = await sb.rpc("cancel_proposal", { p_proposal: Number(d.cancel) });
    if (error) throw error;
    render({ quiet: true });
  });
  if (d.amt) { document.querySelector("#propose-form [name=amount]").value = d.amt; return; }
  if (d.rmImg !== undefined) { pendingImages.splice(Number(d.rmImg), 1); drawPreviews(); return; }
  if ("signout" in d) {
    try { if (pushOn) await disablePush(); } catch (err) { console.warn(err); }
    await sb.auth.signOut();
    location.hash = "#/login";
    return;
  }
  if ("pushOn" in d) return busy(t, async () => { await enablePush(); render({ quiet: true }); });
  if ("pushOff" in d) return busy(t, async () => { await disablePush(); toast("Notifications off"); render({ quiet: true }); });
  if ("pushTest" in d) {
    const reg = await swReg();
    return reg.showNotification("AuraSheet test", { body: "Notifications work on this device ✨", icon: "icons/icon-192.png" });
  }
  if ("hideBanner" in d) { localStorage.setItem("hidePushBanner", "1"); t.closest(".banner").remove(); return; }
  if ("readAll" in d) return busy(t, async () => {
    await sb.from("notifications").update({ read: true }).eq("read", false);
    render({ quiet: true });
  });
  if (d.notif) { sb.from("notifications").update({ read: true }).eq("id", Number(d.notif)).then(() => loadCounts()); return; }
  if (d.admin) return busy(t, async () => {
    const args = { p_user: d.admin };
    if (d.status) args.p_status = d.status;
    if (d.adminFlag) args.p_is_admin = d.adminFlag === "1";
    if (d.status === "disabled" && !confirm("Disable this player? They won't be able to sign in to the group.")) return;
    const { error } = await sb.rpc("admin_set_member", args);
    if (error) throw error;
    render({ quiet: true });
  });
});

document.getElementById("lightbox").addEventListener("click", (e) => (e.currentTarget.hidden = true));
window.addEventListener("hashchange", () => { if (parseRoute().name !== "propose") pendingImages = []; render(); });
navigator.serviceWorker?.addEventListener("message", (e) => { if (e.data?.navigate) location.hash = e.data.navigate; });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && state.me?.status === "active") liveRefresh(); });

// ------------------------------------------------------------------ boot
async function onSession(session) {
  state.session = session;
  if (!session) { state.me = null; if (channel) sb.removeChannel(channel); channel = null; return render(); }
  try {
    await loadMe();
    if (state.me?.status === "active") await loadMembers();
    subscribeLive();
    refreshPushState().catch(console.warn);
  } catch (e) { fail(e); }
  render();
}

if (!configured) render();
else {
  let current;
  sb.auth.onAuthStateChange((event, session) => {
    if (event === "PASSWORD_RECOVERY") state.recovery = true;
    // Only react to real sign-in / sign-out changes, not token refreshes.
    if (event === "TOKEN_REFRESHED") { state.session = session; return; }
    const uid = session?.user?.id || null;
    if (uid === current && event !== "PASSWORD_RECOVERY" && event !== "INITIAL_SESSION") return;
    current = uid;
    setTimeout(() => onSession(session), 0); // don't call Supabase inside the auth callback
  });
}
