"use strict";
// Rradmon UI. Plain JS, no dependencies; talks to /api/* and /api/stream.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const short = (h, n = 8) => (h ? h.slice(0, n) : "");
const ms = (t) => new Date(t).getTime();
const pad = (n) => String(n).padStart(2, "0");
const clock = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const num = (v, d = 1) => (v == null ? "–" : Number(v).toFixed(d));
function ago(t) {
  const s = Math.max(0, (Date.now() - ms(t)) / 1000);
  if (s < 60) return `${Math.round(s)} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${(s / 3600).toFixed(1)} h ago`;
  return `${(s / 86400).toFixed(1)} d ago`;
}
function dur(msv) {
  if (msv < 1000) return `${msv} ms`;
  if (msv < 60000) return `${(msv / 1000).toFixed(1)} s`;
  return `${Math.floor(msv / 60000)} min ${Math.round((msv % 60000) / 1000)} s`;
}
async function api(path) {
  const r = await fetch(path, { headers: { Accept: "application/json" } });
  if (!r.ok) throw Object.assign(new Error(`${path}: ${r.status}`), { status: r.status });
  return r.json();
}
function store(key, val) { try { if (val === undefined) return localStorage.getItem(key); localStorage.setItem(key, val); } catch { return null; } }

// ---------- theme ----------
(function theme() {
  const saved = store("rradmon.theme");
  if (saved) document.documentElement.dataset.theme = saved;
  $("#themeBtn").onclick = () => {
    const dark = document.documentElement.dataset.theme
      ? document.documentElement.dataset.theme === "dark"
      : matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = dark ? "light" : "dark";
    store("rradmon.theme", document.documentElement.dataset.theme);
    redrawCharts();
  };
})();

// ---------- tabs ----------
let currentTab = "live";
function showTab(name) {
  // Tabs that are not shown (no local observer; only one observer) fall back
  if (name === "local" && !localObserver) name = "live";
  if (name === "channel") name = localObserver ? "local" : "live"; // old saved tab
  if (name === "settings" && !admin.on) name = "live";
  currentTab = name;
  const nav = name === "node" ? "nodes" : name === "observer" ? "observers" : name;
  const section = name === "local" ? "observer" : name;
  $$(".tabs button").forEach((b) => b.setAttribute("aria-selected", b.dataset.tab === nav));
  $$(".tab").forEach((s) => (s.hidden = s.id !== `tab-${section}`));
  // The Local tab is the local observer's page, without a Back button
  $("#observerBack").hidden = name === "local";
  if (name === "nodes") loadNodes();
  if (name === "observers") loadObservers();
  if (name === "map") loadMap();
  if (name === "settings") loadSettings();
  if (name === "local") { currentObserver = localObserver.id; loadObserverPage(currentObserver); }
  if (name !== "node" && name !== "observer") store("rradmon.tab", name);
}
$$(".tabs button").forEach((b) => (b.onclick = () => {
  if (location.hash.startsWith("#node=") || location.hash.startsWith("#observer=")) history.replaceState(null, "", location.pathname);
  showTab(b.dataset.tab);
}));

// ---------- stats strip ----------
let observers = [];
let localObserver = null;
async function loadSummary() {
  const s = await api("/api/summary");
  observers = s.observers || [];
  // Local tab when there is a local observer; Observers tab unless the local
  // one is the only observer
  localObserver = observers.find((o) => o.local) || null;
  $('.tabs [data-tab="local"]').hidden = !localObserver;
  const onlyLocal = observers.length <= 1 && (!observers.length || observers[0].local);
  $('.tabs [data-tab="observers"]').hidden = onlyLocal;
  if ((onlyLocal && currentTab === "observers") || (!localObserver && currentTab === "local")) showTab(localObserver ? "local" : "live");
  // Channel figures as heard by the local RNode (else the first observer)
  const obs = observers.find((o) => o.local) || observers[0];
  const heardBy = obs ? `as heard by ${esc(obs.ext_id)}${obs.local ? " (local)" : ""}` : "";
  const stat = (k, v, sub = "") => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div><div class="sub">${sub}</div></div>`;
  $("#stats").innerHTML =
    stat("Packets, last hour", s.packets_1h, `${s.packets} stored`) +
    stat("Nodes", s.nodes, `${s.destinations} destinations`) +
    stat("Orphaned halves, last hour", s.orphans_1h, "split packets heard incomplete") +
    (obs
      ? stat("Channel utilisation", obs.util_s == null ? "–" : `${num(obs.util_s)} %`, `long-term ${num(obs.util_l, 2)} % · ${heardBy}`) +
        stat("Noise floor", obs.noise_floor == null ? "–" : `${num(obs.noise_floor, 0)} dBm`, heardBy)
      : "");
}

// ---------- live feed ----------
// One row group per packet: a summary line showing the first complete
// observation, and (expanded) one line per observation from every observer.
// Unmatched orphan groups are row groups of their own.
const feed = { rows: new Map(), newest: 0, oldest: Infinity, paused: false, open: new Set(), filter: { q: "", dest: "", from: "", observer: "" } };
const MAX_ROWS = 600;

function typeFilter() { return new Set($$("#typeFilter input:checked").map((i) => i.value)); }
const rowKey = (r) => `${r.kind}:${r.id}`;
const rowType = (r) => (r.kind === "orphan" ? "orphan" : r.type);
// S: one LoRa frame, D: both frames of a split packet, O: one half heard alone
const framesCode = (r) => (r.kind === "orphan" ? "O" : r.frames === 2 ? "D" : "S");
const FRAMES_TITLE = { S: "Single LoRa frame", D: "Double: both frames of a split packet", O: "Orphan: one half of a split packet heard alone" };

// A full hash that copies itself when clicked
function copyHash(hex, title = "Click to copy") {
  if (!hex) return "";
  return `<button class="hash mono" data-hash="${esc(hex)}" title="${esc(title)}">${esc(hex)}</button>`;
}
// Destination: the full 16-byte hash (copyable), then its display name if known
function destCell(r) {
  const name = r.dest_name ? ` <span class="muted">${esc(r.dest_name)}</span>` : "";
  if (r.kind === "orphan") {
    // A first half carries its packet's header, so say what it was
    if (r.dest) return `<span class="muted">${esc(r.orphan_kind)} of ${esc(r.type)} to</span> ${copyHash(r.dest)}${name}`;
    return `<span class="muted">${esc(r.orphan_kind)}</span>`;
  }
  return `${copyHash(r.dest)}${name}`;
}
// Aspect: the app aspect (when known) and the destination type
function aspectCell(r) {
  if (!r.dest) return "";
  // Links and proofs are not addressed to an app destination: a link packet
  // goes to the link ID, a packet proof to the hash of the packet it proves
  if (r.dest_type === "link") return '<span class="muted" title="Addressed to a link ID">link</span>';
  if (r.type === "PROOF") return '<span class="muted" title="Addressed to the hash of the packet it proves">packet proof</span>';
  const aspect = r.app_name ? esc(r.app_name) : '<span class="muted">unknown</span>';
  return `${aspect}${r.dest_type ? ` <span class="muted">${esc(r.dest_type)}</span>` : ""}`;
}
function fromCell(tx, name) {
  return tx ? `<a class="node" href="#node=${tx}">${esc(name) || `<span class="mono">${short(tx)}</span>`}</a>` : "";
}
function hashCell(r) {
  if (!r.full_hash) return '<span class="muted">–</span>';
  return `<button class="hash mono" data-hash="${r.full_hash}" title="Packet hash (as RNS shows it): ${r.full_hash}. Click to copy.">${r.full_hash.slice(0, 8)}</button>`;
}
function notes(r) {
  const t = [];
  // What an announce says about itself: name, interface, radio, position known
  if (r.info) t.push(`<span class="ann-info">${esc(r.info)}</span>`);
  if (r.kind === "orphan") {
    t.push(r.link_id
      ? `<span class="tag warn" title="Likely link: the first proof of an unheard packet within 15 s">never heard whole; delivered, proof ${dur(r.link_delay_ms)} later</span>`
      : `<span class="tag bad">never heard whole</span>`);
  }
  if (r.proves_unheard) {
    t.push(r.link_id
      ? `<span class="tag warn" title="Likely link: the latest partly heard transmission within 15 s before">proves a packet only partly heard, ${dur(r.link_delay_ms)} earlier</span>`
      : `<span class="tag warn">proves a packet no observer heard</span>`);
  }
  if (r.partials) t.push(`<span class="tag warn">${r.partials} half${r.partials > 1 ? "ves" : ""} heard alone</span>`);
  if (r.max_delay_ms) t.push(`last copy after ${dur(r.max_delay_ms)}`);
  if (r.repeat) t.push(`<span class="tag">repeat</span>`);
  if (r.via) t.push(`via <span class="mono">${short(r.via)}</span>`);
  return t.join(" ");
}
function toggleCell(r) {
  const more = r.receptions - 1;
  if (more < 1) return "";
  const who = r.observers > 1 ? `, ${r.observers} obs` : "";
  return `<button class="expand" aria-expanded="${feed.open.has(rowKey(r))}" title="Show every observation">▸ +${more}${who}</button>`;
}
function summaryRow(r) {
  const tr = document.createElement("tr");
  tr.className = r.kind === "orphan" ? "summary" : "summary can-inspect";
  const obs = r.kind === "orphan" && r.observers > 1 ? `${esc(r.observer)} <span class="muted">+${r.observers - 1}</span>` : esc(r.observer);
  const code = framesCode(r);
  tr.innerHTML = `<td class="tog">${toggleCell(r)}</td>
    <td class="mono">${clock(r.t)}</td>
    <td>${hashCell(r)}</td>
    <td class="num">${r.len}</td>
    <td class="fr"><span class="frames ${code}" title="${FRAMES_TITLE[code]}">${code}</span></td>
    <td>${r.kind === "orphan" ? '<span class="type orphan">ORPHAN</span>'
      : `<button class="type inspect ${r.type}" title="Inspect this packet">${r.type}</button>`}</td>
    <td class="dest">${destCell(r)}</td>
    <td class="aspect">${aspectCell(r)}</td>
    <td class="obs">${obs}</td>
    <td class="num">${r.hops ?? "–"}</td>
    <td>${fromCell(r.tx, r.tx_name)}</td>
    <td class="num">${num(r.rssi, 0)}</td>
    <td class="num">${num(r.snr, 2)}</td>
    <td class="notes">${notes(r)}</td>`;
  return tr;
}
function observationRow(o) {
  const tr = document.createElement("tr");
  tr.className = "obsrow";
  const code = o.frames;
  const extra = [];
  if (o.part) extra.push(esc(o.part) + " only");
  if (o.via) extra.push(`via <span class="mono">${short(o.via)}</span>`);
  tr.innerHTML = `<td></td>
    <td class="mono">${clock(o.t)}${o.delay_ms ? ` <span class="muted">+${dur(o.delay_ms)}</span>` : ""}</td>
    <td></td><td></td>
    <td class="fr"><span class="frames ${code}" title="${FRAMES_TITLE[code]}">${code}</span></td>
    <td></td><td></td><td></td>
    <td class="obs">${esc(o.observer)}</td>
    <td class="num">${o.hops ?? "–"}</td>
    <td>${fromCell(o.tx, o.tx_name)}</td>
    <td class="num">${num(o.rssi, 0)}</td>
    <td class="num">${num(o.snr, 2)}</td>
    <td class="notes">${extra.join(" ")}</td>`;
  return tr;
}
// A row group is a <tbody>: summary line first, then any observation lines
function buildGroup(r) {
  const tb = document.createElement("tbody");
  tb.dataset.key = rowKey(r);
  tb.dataset.type = rowType(r);
  tb.dataset.t = ms(r.t);
  tb.append(summaryRow(r));
  tb.hidden = !typeFilter().has(tb.dataset.type);
  return tb;
}
async function loadObservations(tb, r) {
  const url = r.kind === "orphan" ? `/api/orphans/${r.id}/observations` : `/api/packets/${r.id}/observations`;
  const list = await api(url);
  [...tb.querySelectorAll("tr.obsrow")].forEach((x) => x.remove());
  // The summary line already shows the first observation
  for (const o of list) if (o.id !== r.first_obs) tb.append(observationRow(o));
}
async function toggleGroup(tb) {
  const key = tb.dataset.key;
  const r = feed.rows.get(key);
  if (!r) return;
  const open = !feed.open.has(key);
  open ? feed.open.add(key) : feed.open.delete(key);
  tb.querySelector("button.expand")?.setAttribute("aria-expanded", open);
  if (open) await loadObservations(tb, r);
  else [...tb.querySelectorAll("tr.obsrow")].forEach((x) => x.remove());
}
// Insert keeping newest-first order by first observation time
function insertGroup(body, tb) {
  const t = Number(tb.dataset.t);
  for (const other of body.children) {
    if (Number(other.dataset.t) < t) { body.insertBefore(tb, other); return; }
  }
  body.append(tb);
}
function upsert(r, flash) {
  const table = $("#feedTable");
  const key = rowKey(r);
  // Orphans heard before their whole packet arrived are now part of it
  for (const id of r.absorbed || []) {
    table.querySelector(`tbody[data-key="orphan:${id}"]`)?.remove();
    feed.rows.delete(`orphan:${id}`);
  }
  // A proof that links back to an orphan group on screen: update that row
  if (r.proves_unheard && r.link_id) {
    const o = feed.rows.get(`orphan:${r.link_id}`);
    if (o && !o.link_id) { o.link_id = r.id; o.link_delay_ms = r.link_delay_ms; upsert({ ...o }, false); }
  }
  const old = table.querySelector(`tbody[data-key="${key}"]`);
  feed.rows.set(key, r);
  // Catch-up overlaps by 1 ms, so the latest row comes back unchanged: only
  // redraw (and flash) when something about the row actually changed
  const sig = [r.last_seen, r.receptions, r.observers, r.partials, r.link_id, r.max_delay_ms].join("|");
  if (old) {
    if (old.dataset.sig !== sig) {
      old.dataset.sig = sig;
      const tr = summaryRow(r);
      old.querySelector("tr.summary").replaceWith(tr);
      if (flash) tr.classList.add("new");
      if (feed.open.has(key)) loadObservations(old, r);
    }
  } else {
    const tb = buildGroup(r);
    tb.dataset.sig = sig;
    if (flash) tb.firstChild.classList.add("new");
    insertGroup(table, tb);
  }
  feed.newest = Math.max(feed.newest, ms(r.last_seen || r.t));
  feed.oldest = Math.min(feed.oldest, ms(r.t));
}
function trim() {
  const table = $("#feedTable");
  const groups = table.querySelectorAll("tbody[data-key]");
  for (let i = groups.length - 1; i >= MAX_ROWS; i--) {
    feed.rows.delete(groups[i].dataset.key);
    groups[i].remove();
  }
  const left = [...feed.rows.values()];
  feed.oldest = left.length ? Math.min(...left.map((r) => ms(r.t))) : Infinity;
}
function applyFilter() {
  const f = typeFilter();
  $$("#feedTable tbody[data-key]").forEach((tb) => (tb.hidden = !f.has(tb.dataset.type)));
}
function clearFeed() {
  $$("#feedTable tbody[data-key]").forEach((tb) => tb.remove());
  feed.rows.clear();
  feed.newest = 0;
  feed.oldest = Infinity;
  $("#olderBtn").disabled = false;
}
// After a node is renamed the rows already shown carry the old name
function reloadFeedNames() {
  clearFeed();
  loadFeed().catch(console.error);
}
// The feed's filters as query parameters, and in words
function filterQuery() {
  const f = feed.filter;
  return Object.entries(f).filter(([, v]) => v).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join("");
}
const filterActive = () => Object.values(feed.filter).some(Boolean);
function filterWords() {
  const f = feed.filter, w = [];
  if (f.q) w.push(`hash ${f.q}…`);
  if (f.dest) w.push(`to “${f.dest}”`);
  if (f.from) w.push(`from “${f.from}”`);
  if (f.observer) w.push(`heard by ${f.observer}`);
  return w.join(", ");
}
function showFilterNote() {
  const active = filterActive();
  $("#clearFilters").hidden = !active;
  if (!active) { $("#searchNote").textContent = ""; return; }
  const n = feed.rows.size;
  $("#searchNote").textContent = n
    ? `${n} packet${n > 1 ? "s" : ""} ${filterWords()}${$("#olderBtn").disabled ? "" : " so far"}`
    : `No packets ${filterWords()}`;
}
async function loadFeed() {
  const rows = await api(`/api/feed?limit=150${filterQuery()}`);
  rows.forEach((r) => upsert(r, false));
  if (filterActive() && rows.length < 150) $("#olderBtn").disabled = true;
  showFilterNote();
}
async function catchUp() {
  if (feed.paused) return;
  // Rows with any activity since the newest we have: new packets, and new
  // observations of packets already shown (relayed copies, other observers).
  // The filters apply here too, so a filtered feed stays live.
  const rows = await api(`/api/feed?after=${feed.newest - 1}&limit=500${filterQuery()}`);
  rows.forEach((r) => upsert(r, true));
  trim();
  if (rows.length && filterActive()) showFilterNote();
}
$("#olderBtn").onclick = async () => {
  if (!isFinite(feed.oldest)) return;
  const rows = await api(`/api/feed?before=${feed.oldest}&limit=150${filterQuery()}`);
  rows.forEach((r) => upsert(r, false));
  if (rows.length < 150) $("#olderBtn").disabled = true;
  showFilterNote();
};
$("#pauseBtn").onclick = () => {
  feed.paused = !feed.paused;
  $("#pauseBtn").textContent = feed.paused ? "Resume" : "Pause";
  $("#liveDot").classList.toggle("paused", feed.paused);
  if (!feed.paused) catchUp();
};
$("#typeFilter").onchange = applyFilter;
// Hashes copy themselves when clicked, on every page; the click goes no
// further (so a hash inside a clickable row does not also open it)
document.addEventListener("click", async (e) => {
  const hash = e.target.closest("button.hash");
  if (!hash) return;
  e.stopPropagation();
  if (await copyText(hash.dataset.hash)) {
    hash.classList.add("copied");
    setTimeout(() => hash.classList.remove("copied"), 1200);
  }
}, true);
// Copy to the clipboard; falls back to a hidden text area where the
// clipboard API is unavailable or refused
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  ($("dialog[open]") || document.body).append(ta); // outside an open dialog it could not be selected
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch {}
  ta.remove();
  return ok;
}
$("#feedTable").addEventListener("click", async (e) => {
  const tog = e.target.closest("button.expand");
  if (tog) { toggleGroup(tog.closest("tbody")); return; }
  // Anywhere else on a packet's line opens the inspector, except its links
  // and the end of a text selection
  const tr = e.target.closest("tr.can-inspect");
  if (!tr || e.target.closest("a, button:not(.inspect)") || String(getSelection())) return;
  const r = feed.rows.get(tr.parentElement.dataset.key);
  if (r) inspectPacket(r).catch(console.error);
});

// ---------- packet inspector ----------
// Every byte of a packet, labelled by the server (reticulum.Dissect). The
// bytes and the fields they belong to share a colour and light up together.
const PKT_HUES = 8;
let pktOpen = null; // id of the packet asked for last
async function inspectPacket(r) {
  const dlg = $("#pktDlg"), body = $("#pktBody");
  pktOpen = r.id;
  $("#pktTitle").textContent = `${r.type} packet`;
  body.innerHTML = '<p class="muted">Loading…</p>';
  if (!dlg.open) dlg.showModal();
  let d;
  try { d = await api(`/api/packets/${r.id}`); } catch (e) {
    if (pktOpen === r.id) body.innerHTML = `<p class="err">${e.status === 404 ? "This packet is no longer stored." : "Could not load this packet."}</p>`;
    return;
  }
  if (pktOpen !== r.id) return;
  const card = (label, value, sub) => `<div><div class="muted small">${label}</div><div>${value}</div><div class="muted small">${sub}</div></div>`;
  const heard = r.receptions > 1 ? `first of ${r.receptions} receptions` : "1 reception";
  const cards = `<div class="pkt-cards">
    ${card("Heard", esc(new Date(r.t).toLocaleString()), `by ${esc(r.observer)}, ${heard}`)}
    ${card("Signal", `${num(r.rssi, 0)} dBm / ${num(r.snr, 2)} dB`, "RSSI / SNR")}
    ${card("Size", d.stored ? `${d.hex.length / 2} bytes` : `${r.len} byte${r.len === 1 ? "" : "s"} of payload`, FRAMES_TITLE[framesCode(r)])}
    ${card("Sent by", fromCell(r.tx, r.tx_name) || "not known", r.hops == null ? "" : `${r.hops} hop${r.hops === 1 ? "" : "s"}`)}
  </div>
  <p class="small pkt-hash"><span class="muted">Packet hash</span> ${copyHash(r.full_hash) || "–"}</p>`;
  if (!d.stored) {
    body.innerHTML = `${cards}<p>The bytes of this packet were not kept: “Store payloads” was off in the admin settings when it
      was heard, or stored payloads have been removed since. Announces are always kept.</p>`;
    return;
  }
  const bytes = d.hex.match(/../g);
  const hexOf = (f) => bytes.slice(f.offset, f.offset + f.len).join(" ");
  const fieldHtml = (f, i) => `<div class="pkt-field" data-i="${i}" style="--c:var(--pk${i % PKT_HUES})">
    <div class="pkt-name"><b>${esc(f.name)}</b><span class="muted small">${f.len > 1 ? `bytes ${f.offset}–${f.offset + f.len - 1} · ${f.len} bytes` : `byte ${f.offset}`}</span></div>
    ${f.label ? `<div>${esc(f.label)}</div>` : ""}${f.value ? `<div class="pkt-value">${esc(f.value)}</div>` : ""}
    ${f.ref ? `<div>${copyHash(hexOf(f).replaceAll(" ", ""))}</div>` : f.len <= 64 ? `<div class="mono small pkt-bytes">${hexOf(f)}</div>` : ""}
    ${f.note ? `<div class="muted small">${esc(f.note)}</div>` : ""}
    ${f.bits ? `<table class="pkt-bits"><tbody>${f.bits.map((b) => `<tr><td>${esc(b.name)}</td><td class="muted">bit${b.range.includes("-") ? "s" : ""} ${esc(b.range.replace("-", "–"))}</td>
      <td class="mono">${esc(b.bits)}</td><td>${esc(b.value)}</td></tr>`).join("")}</tbody></table>` : ""}
  </div>`;
  const column = (title, payload) => `<section><h4>${title}</h4>${d.fields.map((f, i) => (!!f.payload === payload ? fieldHtml(f, i) : "")).join("") ||
    '<p class="muted small">Nothing after the header.</p>'}</section>`;
  body.innerHTML = `${cards}
    <div class="pkt-name"><h4>All bytes</h4><button type="button" class="btn" id="pktCopy">Copy hex</button></div>
    <div class="pkt-hex mono">${d.fields.map((f, i) => `<span data-i="${i}" style="--c:var(--pk${i % PKT_HUES})" title="${esc(f.name)}">${hexOf(f)}</span>`).join(" ")}</div>
    <p class="muted small">As ${esc(r.observer)} heard it. Relayed copies differ only in the flags, hops and transport ID.</p>
    <div class="pkt-cols">${column("Header", false)}${column("Payload", true)}</div>`;
  $("#pktCopy").onclick = async (e) => {
    const b = e.currentTarget;
    b.textContent = (await copyText(d.hex)) ? "Copied" : "Could not copy";
    setTimeout(() => (b.textContent = "Copy hex"), 1200);
  };
  dlg.scrollTop = 0;
}
$("#pktClose").onclick = () => $("#pktDlg").close();
$("#pktDlg").addEventListener("close", () => (pktOpen = null));
$("#pktDlg").addEventListener("click", (e) => {
  // The backdrop belongs to the dialog itself; links lead away from it
  if (e.target === e.currentTarget || e.target.closest("a.node")) { $("#pktDlg").close(); return; }
  const span = e.target.closest(".pkt-hex [data-i]");
  if (span) $(`.pkt-field[data-i="${span.dataset.i}"]`).scrollIntoView({ block: "nearest", behavior: "smooth" });
});
$("#pktDlg").addEventListener("mouseover", (e) => {
  const i = e.target.closest("[data-i]")?.dataset.i;
  $$("#pktDlg [data-i]").forEach((x) => x.classList.toggle("on", x.dataset.i === i));
});
// Filters: typing waits a moment before reloading; the observer list fills
// from the observers known when the menu is opened
let filterTimer;
function setFilters() {
  feed.filter = {
    q: $("#hashSearch").value.trim().toLowerCase().replace(/[^0-9a-f]/g, ""),
    dest: $("#destFilter").value.trim(),
    from: $("#fromFilter").value.trim(),
    observer: $("#obsFilter").value,
  };
  clearFeed();
  loadFeed().catch(console.error);
}
for (const id of ["#hashSearch", "#destFilter", "#fromFilter"]) {
  $(id).oninput = () => { clearTimeout(filterTimer); filterTimer = setTimeout(setFilters, 300); };
}
$("#obsFilter").onchange = setFilters;
$("#clearFilters").onclick = () => {
  for (const id of ["#hashSearch", "#destFilter", "#fromFilter"]) $(id).value = "";
  $("#obsFilter").value = "";
  setFilters();
};
async function fillObserverFilter() {
  const sel = $("#obsFilter");
  const list = await api("/api/observers");
  const keep = sel.value;
  const ids = list.map((o) => o.ext_id).sort();
  if (keep && !ids.includes(keep)) ids.unshift(keep);
  sel.replaceChildren(new Option("All observers", ""), ...ids.map((id) => new Option(id, id)));
  sel.value = keep;
}
$("#obsFilter").addEventListener("focus", () => fillObserverFilter().catch(console.error));
fillObserverFilter().catch(console.error);

// ---------- live stream ----------
let lastNodesRefresh = 0;
function connect() {
  const es = new EventSource("/api/stream");
  es.onopen = () => { $("#liveDot").classList.add("on"); catchUp(); };
  es.onerror = () => $("#liveDot").classList.remove("on");
  es.addEventListener("data", () => {
    catchUp().catch(console.error);
    throttledRefresh();
  });
}
let refreshTimer = null;
function throttledRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    loadSummary().catch(console.error);
    if (currentTab === "nodes" && Date.now() - lastNodesRefresh > 5000) loadNodes();
    if (currentTab === "node" && currentNode && Date.now() - lastNodesRefresh > 5000) loadNodePage(currentNode);
    if (currentTab === "local" && localObserver) { observerList = []; loadObserverPage(localObserver.id); }
    if (currentTab === "observers") loadObservers();
    if (currentTab === "observer" && currentObserver) { observerList = []; loadObserverPage(currentObserver); }
    if (currentTab === "map") loadMap();
  }, 2000);
}

// ---------- nodes ----------
// The Nodes tab is a list; a node opens on a page of its own (#node=<id>).
let currentNode = null;
let returnTab = "nodes";
function perHour(n24) {
  if (!n24) return "–";
  const r = n24 / 24;
  return r < 0.1 ? "&lt;0.1" : r.toFixed(1);
}
// An announce's network stamp (RNS 1.6+). RNS 1.6.2 drops announces whose
// stamp is below 23.5 by default.
function stampCell(a) {
  if (a.stamp_value == null) return '<span class="muted" title="No network stamp: RNS before 1.6.1, or stamps turned off">none</span>';
  const v = a.stamp_value.toFixed(1);
  const low = a.stamp_value < 23.5;
  return low ? `<span class="tag bad" title="Below 23.5, the value RNS 1.6.2 requires by default">${v}</span>` : v;
}
// The link request cost a stamped announce asks for (RNS default 12.5).
// Unstamped announces carry none.
function linkCostCell(a) {
  if (a.stamp_value == null) return '<span class="muted">–</span>';
  if (!(a.lr_cost > 0)) return '<span class="muted" title="Links to this destination need no stamp">none</span>';
  return a.lr_cost.toFixed(1);
}
async function loadNodes() {
  lastNodesRefresh = Date.now();
  const q = $("#nodeSearch").value;
  const rows = await api(`/api/nodes?q=${encodeURIComponent(q)}`);
  $("#nodesEmpty").hidden = rows.length > 0;
  $("#nodesBody").innerHTML = rows
    .map((n) => {
      const name = nodeName(n);
      const apps = (n.apps || []).map((a) => `<span class="tag">${esc(a.replace(/^rnstransport\./, ""))}</span>`).join("");
      return `<tr data-id="${n.identity}">
        <td>${name}<div class="muted small">${copyHash(n.identity, "Identity hash. Click to copy.")}</div></td>
        <td>${apps || '<span class="muted">relay only</span>'}</td>
        <td title="${new Date(n.last_seen).toLocaleString()}">${ago(n.last_seen)}</td>
        <td class="num" title="${n.best_observer_24h ? `heard by ${esc(n.best_observer_24h)}` : "no transmission heard from the node itself in the last 24 h (perhaps only via relays)"}">${n.best_rssi_24h == null ? "–" : `${num(n.best_rssi_24h, 0)} dBm`}</td>
        <td class="num" title="${n.announces_24h} announce${n.announces_24h === 1 ? "" : "s"} in the last 24 h">${perHour(n.announces_24h)}</td>
        <td class="num">${n.announces}</td>
        <td class="num">${n.min_hops ?? "–"}</td></tr>`;
    })
    .join("");
}
let searchTimer;
$("#nodeSearch").oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadNodes, 200); };
$("#nodesBody").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-id]");
  if (tr) openNode(tr.dataset.id);
});

// openNode goes to the node's page; the browser's Back button returns.
function openNode(id) {
  if (location.hash === `#node=${id}`) showNodePage(id);
  else location.hash = `node=${id}`;
}
function showNodePage(id) {
  if (currentTab !== "node") returnTab = currentTab;
  currentNode = id;
  showTab("node");
  scrollTo(0, 0);
  loadNodePage(id);
}
$("#nodeBack").onclick = () => {
  if (history.length > 1 && location.hash.startsWith("#node=")) history.back();
  else showTab(returnTab);
};

const nodeCharts = {};
const OBS_COLORS = ["--s1", "--s2", "--s3"]; // categorical slots, fixed order
let lastNodeData = null;
// Which observer the node page's figures and charts are "as heard by":
// an observer id, or "all". Remembered between visits.
let heardBy = store("rradmon.heardBy") || "";
async function loadNodePage(id) {
  let d;
  try { d = await api(`/api/nodes/${id}`); } catch (e) {
    if (currentNode !== id) return;
    const ident = `<span class="mono">${esc(id)}</span>`;
    $("#nodePage").innerHTML = `<p class="empty">${e.status === 404 ? `No node with identity ${ident}.` :
      e.status ? `The server could not load node ${ident} (error ${e.status}). Its log has the details.` :
      `Could not reach the server to load node ${ident}.`}</p>`;
    return;
  }
  if (currentNode !== id) return;
  lastNodesRefresh = Date.now();
  lastNodeData = d;
  renderNodePage(d);
}
// Observers that heard this node, local first (as the API orders them),
// then any only in the 7-day signal history
function nodeObservers(d) {
  const list = (d.per_observer || []).map((o) => ({ id: o.observer, local: o.local }));
  for (const p of d.signal || []) if (!list.some((o) => o.id === p.observer)) list.push({ id: p.observer, local: false });
  return list;
}
function pickHeardBy(d) {
  const obs = nodeObservers(d);
  if (heardBy === "all" || obs.some((o) => o.id === heardBy)) return heardBy;
  return (obs.find((o) => o.local) || obs[0] || { id: "all" }).id;
}
function renderNodePage(d) {
  const page = $("#nodePage");
  // A refresh rebuilds the page and its charts are drawn just after, so for a
  // moment it is shorter and the browser would move the scroll position. Hold
  // the old height while it rebuilds, then put the scroll position back.
  const refresh = page.dataset.node === d.identity;
  const scrollY = window.scrollY;
  if (refresh) page.style.minHeight = `${page.offsetHeight}px`;
  page.dataset.node = d.identity;

  const obs = nodeObservers(d);
  const sel = pickHeardBy(d);
  const row = (d.per_observer || []).find((o) => o.observer === sel);
  const sig = d.signal || [];
  // Figures as heard by the selected observer (or all of them)
  let lastRSSI = d.last_rssi, lastSNR = d.last_snr, avgRSSI = d.avg_rssi_24h, avgSNR = d.avg_snr_24h, rx24 = null;
  if (sel !== "all") {
    const mine = sig.filter((p) => p.observer === sel);
    const latest = mine[mine.length - 1];
    lastRSSI = row ? row.last_rssi : latest ? latest.rssi : null;
    lastSNR = row ? row.last_snr : latest ? latest.snr : null;
    avgRSSI = row ? row.rssi_avg : null;
    avgSNR = row ? row.snr_avg : null;
    rx24 = row ? row.count : 0;
  }
  const label = (o) => `${esc(o.id)}${o.local ? " (local)" : ""}`;
  const heard = sel === "all" ? "all observers" : label(obs.find((o) => o.id === sel) || { id: sel });

  const kv = (k, v, title = "") => `<div${title ? ` title="${esc(title)}"` : ""}><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const placed = (d.dests || []).find((x) => x.lat != null);
  const apps = (d.apps || []).map((a) => `<span class="tag">${esc(a.replace(/^rnstransport\./, ""))}</span>`).join("");
  page.innerHTML = `
    <header class="node-head">
      <h2>${d.name ? esc(d.name) : "Unnamed node"}</h2>
      ${d.name_manual ? `<div class="small">Name set by hand · ${d.announced_name ? `announced as “${esc(d.announced_name)}”` : "it announces no name"}</div>` : ""}
      <div class="muted">Identity ${copyHash(d.identity)}</div>
      <div>${apps || '<span class="muted">seen only as a relay</span>'}</div>
      ${placed ? `<div class="small">${d.pin ? "Announced position" : "Position"}: ${num(placed.lat, 5)}, ${num(placed.lon, 5)}${placed.height != null ? ` · ${num(placed.height, 0)} m` : ""}
        <button class="link" data-map="1" data-lat="${placed.lat}" data-lon="${placed.lon}">show on map</button></div>` : ""}
      ${pinLine(d)}
    </header>
    <div class="heard-by">
      <label for="heardBy">As heard by</label>
      <select id="heardBy">
        ${obs.map((o) => `<option value="${esc(o.id)}"${o.id === sel ? " selected" : ""}>${label(o)}</option>`).join("")}
        <option value="all"${sel === "all" ? " selected" : ""}>All observers</option>
      </select>
      <span class="muted small">Signal figures and charts below are from ${sel === "all" ? "every observer" : "this observer only"}.</span>
    </div>
    <div class="kv kv4">
      ${kv("Last heard", ago(d.last_seen), new Date(d.last_seen).toLocaleString())}
      ${kv(`Last RSSI / SNR`, `${num(lastRSSI, 0)} dBm / ${num(lastSNR, 2)} dB`, `As heard by ${sel === "all" ? "any observer" : sel}`)}
      ${kv(`24 h average`, `${num(avgRSSI, 0)} dBm / ${num(avgSNR, 1)} dB`, `As heard by ${sel === "all" ? "all observers" : sel}`)}
      ${kv("Announces per hour", perHour(d.announces_24h), `${d.announces_24h} in the last 24 h`)}
      ${kv("Announces, all", d.announces)}
      ${kv("Fewest hops", d.min_hops ?? "–")}
      ${kv(sel === "all" ? "Receptions attributed" : "Receptions, 24 h", sel === "all" ? d.heard_direct : rx24)}
      ${kv("Announces relayed", d.relayed, "Other nodes' announces this one rebroadcast")}
    </div>
    <div class="node-grid">
      <section class="card"><h3>Announces per hour, last 24 h</h3><div class="chart" id="annChart"></div></section>
      <section class="card"><h3>How each observer hears it, last 24 h</h3>
        <div class="table-wrap"><table class="per-obs"><thead><tr><th>Observer</th><th class="num">Receptions</th>
          <th class="num">RSSI avg</th><th class="num">min</th><th class="num">max</th><th class="num">SNR avg</th><th class="num">min</th><th>Last</th></tr></thead>
        <tbody>${(d.per_observer || []).map((o) => `<tr data-obs="${esc(o.observer)}" class="${o.observer === sel ? "sel" : ""}">
          <td>${esc(o.observer)}${o.local ? ' <span class="tag">local</span>' : ""}</td><td class="num">${o.count}</td>
          <td class="num">${num(o.rssi_avg, 0)}</td><td class="num">${num(o.rssi_min, 0)}</td><td class="num">${num(o.rssi_max, 0)}</td>
          <td class="num">${num(o.snr_avg, 1)}</td><td class="num">${num(o.snr_min, 1)}</td><td>${ago(o.last)}</td></tr>`).join("") ||
          '<tr><td colspan="8" class="muted">Nothing attributed to this node in the last 24 h.</td></tr>'}</tbody></table></div>
      </section>
    </div>
    <section class="card"><h3>Signal as heard by ${heard}, last 7 days</h3>
      <div class="chart" id="rssiChart"></div>
      <div class="chart" id="snrChart"></div>
    </section>
    <h3>Destinations</h3>
    <div class="table-wrap"><table><thead><tr><th>Hash</th><th>App</th><th>Name</th><th>Announce says</th><th class="num">Announces</th><th class="num">Hops</th><th>Last seen</th></tr></thead>
    <tbody>${(d.dests || []).map((x) => `<tr><td>${copyHash(x.hash)}</td><td>${esc(x.app)}</td><td>${esc(x.name)}</td><td class="notes">${esc(x.info || "")}</td>
      <td class="num">${x.announces}</td><td class="num">${x.last_hops ?? "–"}</td><td>${ago(x.last_seen)}</td></tr>`).join("") ||
      '<tr><td colspan="7" class="muted">Seen only as a relay (its transport ID); it has not announced a destination here.</td></tr>'}</tbody></table></div>
    <h3>Announce history</h3>
    <div class="table-wrap"><table><thead><tr><th>Time</th><th>App</th><th class="num">Hops</th><th>Signature</th><th title="Network stamp (RNS 1.6 and later): how much work it took. RNS makes stamps of at least 25 and, from 1.6.2, drops announces below 23.5 by default">Stamp</th><th title="The stamp value this destination asks of anyone opening a link to it (RNS default 12.5)">Link requests cost</th><th class="num">Copies heard</th><th class="num">Last relay after</th></tr></thead>
    <tbody>${(d.announce_history || []).map((a) => `<tr><td>${new Date(a.t).toLocaleString()}</td><td>${esc(a.app.replace(/^rnstransport\./, ""))}</td>
      <td class="num">${a.hops}</td><td>${a.valid === "valid" ? "valid" : `<span class="tag bad">${esc(a.valid)}</span>`}</td>
      <td>${stampCell(a)}</td><td>${linkCostCell(a)}</td>
      <td class="num">${a.copies || `<span class="muted" title="Its receptions are no longer stored: they are kept for less time than announces">–</span>`}</td><td class="num">${a.copies > 1 ? dur(a.max_delay) : "–"}</td></tr>`).join("") ||
      '<tr><td colspan="8" class="muted">No announces from this identity.</td></tr>'}</tbody></table></div>`;

  const choose = (v) => { heardBy = v; store("rradmon.heardBy", v); renderNodePage(lastNodeData); };
  $("#heardBy").onchange = (e) => choose(e.target.value);
  $$("table.per-obs tr[data-obs]", page).forEach((tr) => (tr.onclick = () => choose(tr.dataset.obs)));
  const pinBtn = $("#pinEdit", page);
  if (pinBtn) pinBtn.onclick = () => openPinDialog(d);
  const delBtn = $("#nodeDelete", page);
  if (delBtn) delBtn.onclick = () => openDeleteNode(d);
  $$("[data-map]", page).forEach((b) => (b.onclick = async () => {
    showTab("map");
    await loadMap();
    geo.zoom = 14;
    const p = project(Number(b.dataset.lat), Number(b.dataset.lon), geo.zoom);
    geo.cx = p.x; geo.cy = p.y; geo.fitted = true;
    drawMap();
  }));

  // Charts. One observer: one series. All: one series per observer, in a
  // fixed colour order; past three, the rest share an "other observers" series.
  const rate = d.announce_rate || [];
  const t0 = rate.length ? ms(rate[0].hour) : Date.now() - 23 * 3600e3;
  nodeCharts.ann = { el: "#annChart", opts: { title: "Announces", unit: "per hour", mode: "bar", yMin: 0, minSpan: 4,
    domain: [t0, t0 + 24 * 3600e3], series: [{ name: "Announces", color: "--s2", pts: rate.map((h) => ({ t: ms(h.hour), v: h.count })) }] } };
  const order = obs.map((o) => o.id);
  const seriesFor = (field) => {
    if (sel !== "all") {
      return [{ name: sel, color: "--s1", pts: sig.filter((p) => p.observer === sel).map((p) => ({ t: ms(p.t), v: p[field], note: p.type })) }];
    }
    const top = order.slice(0, 3).map((o, i) => ({ name: o, color: OBS_COLORS[i],
      pts: sig.filter((p) => p.observer === o).map((p) => ({ t: ms(p.t), v: p[field], note: p.type })) }));
    const rest = sig.filter((p) => !order.slice(0, 3).includes(p.observer));
    if (rest.length) top.push({ name: "other observers", color: "--text-3", pts: rest.map((p) => ({ t: ms(p.t), v: p[field], note: `${p.type} · ${p.observer}` })) });
    return top;
  };
  nodeCharts.rssi = { el: "#rssiChart", opts: { title: "RSSI", unit: "dBm", mode: "dot", minSpan: 10, series: seriesFor("rssi") } };
  nodeCharts.snr = { el: "#snrChart", opts: { title: "SNR", unit: "dB", mode: "dot", minSpan: 5, series: seriesFor("snr") } };
  Object.values(nodeCharts).forEach(drawChart);
  if (refresh) {
    page.style.minHeight = "";
    window.scrollTo(0, scrollY);
  }
}

// ---------- map ----------
// A small slippy map: Web Mercator, OpenStreetMap tiles (optional), markers
// for nodes with a known position and for observers. No library needed.
const TILE = 256;
const geo = { zoom: 12, cx: 0, cy: 0, fitted: false, data: null, tiles: store("rradmon.tiles") !== "off",
  sel: null, paths: [] }; // sel: observer whose paths are drawn; paths: nodes it heard directly
// SNR bands for path lines (LoRa decodes below 0 dB; how far below depends on the spreading factor)
const snrBand = (v) => (v >= 0 ? "good" : v >= -8 ? "mid" : "weak");
function project(lat, lon, z) {
  const s = TILE * 2 ** z;
  const sin = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  return { x: ((lon + 180) / 360) * s, y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * s };
}
function fitMap() {
  const d = geo.data;
  const pts = [...(d?.nodes || []), ...(d?.observers || [])];
  const el = $("#map");
  if (!pts.length || !el.clientWidth) return;
  for (let z = 17; z >= 2; z--) {
    const ps = pts.map((p) => project(p.lat, p.lon, z));
    const xs = ps.map((p) => p.x), ys = ps.map((p) => p.y);
    const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
    if (w < el.clientWidth - 120 && h < el.clientHeight - 120) {
      geo.zoom = Math.min(z, 15);
      const zz = geo.zoom;
      const pz = pts.map((p) => project(p.lat, p.lon, zz));
      geo.cx = (Math.min(...pz.map((p) => p.x)) + Math.max(...pz.map((p) => p.x))) / 2;
      geo.cy = (Math.min(...pz.map((p) => p.y)) + Math.max(...pz.map((p) => p.y))) / 2;
      break;
    }
  }
  geo.fitted = true;
  drawMap();
}
function setZoom(z, ax, ay) {
  // Zoom about a screen point (ax, ay), keeping it fixed
  const el = $("#map");
  z = Math.max(2, Math.min(18, z));
  if (z === geo.zoom) return;
  ax ??= el.clientWidth / 2; ay ??= el.clientHeight / 2;
  const wx = geo.cx - el.clientWidth / 2 + ax, wy = geo.cy - el.clientHeight / 2 + ay;
  const k = 2 ** (z - geo.zoom);
  geo.cx = wx * k - ax + el.clientWidth / 2;
  geo.cy = wy * k - ay + el.clientHeight / 2;
  geo.zoom = z;
  drawMap();
}
function recency(t) {
  const age = Date.now() - ms(t);
  return age < 3600e3 ? "fresh" : age < 86400e3 ? "day" : "old";
}
const RECENCY_TEXT = { fresh: "heard in the last hour", day: "heard in the last day", old: "not heard for over a day" };
// The OpenStreetMap tiles of a map, kept between redraws: dragging only
// moves the images already there (rebuilding them made them flash), new ones
// are added as they come into view and those far out of view are dropped.
// After a zoom the previous zoom's tiles stay underneath, scaled, until the
// new ones have loaded.
class TileLayer {
  constructor(host) {
    this.el = document.createElement("div");
    host.prepend(this.el);
    this.z = null;
    this.cur = new Map(); // "x/y" -> img at zoom this.z
    this.back = null; // { z, tiles } from the previous zoom
    // Offline or blocked tiles: hide them and let the grid show (inline
    // onerror handlers would be blocked by the page's content security policy)
    this.el.addEventListener("error", (e) => { if (e.target.tagName === "IMG") { e.target.dataset.failed = "1"; e.target.hidden = true; this.settle(); } }, true);
    this.el.addEventListener("load", () => this.settle(), true);
  }
  clear() { this.el.replaceChildren(); this.cur.clear(); this.back = null; this.z = null; }
  draw(on, z, left, top, W, H) {
    if (!on) return this.clear();
    if (z !== this.z) {
      // Keep the old zoom as a backdrop if it shows something; otherwise
      // keep the backdrop there already
      const loaded = [...this.cur.values()].some((i) => i.complete && !i.dataset.failed);
      if (loaded) { this.dropBack(); this.back = { z: this.z, tiles: this.cur }; } else for (const i of this.cur.values()) i.remove();
      this.cur = new Map();
      this.z = z;
    }
    const n = 2 ** z;
    const x0 = Math.floor(left / TILE), x1 = Math.floor((left + W) / TILE);
    const y0 = Math.max(0, Math.floor(top / TILE)), y1 = Math.min(n - 1, Math.floor((top + H) / TILE));
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const key = `${tx}/${ty}`;
        let img = this.cur.get(key);
        if (!img) {
          img = document.createElement("img");
          img.className = "tile";
          img.alt = "";
          img.draggable = false;
          img.src = `https://tile.openstreetmap.org/${z}/${((tx % n) + n) % n}/${ty}.png`;
          this.cur.set(key, img);
          this.el.append(img);
        }
        img.style.transform = `translate(${tx * TILE - left}px, ${ty * TILE - top}px)`;
      }
    }
    // Drop tiles well out of view (keep a margin of two for dragging back)
    for (const [key, img] of this.cur) {
      const [tx, ty] = key.split("/").map(Number);
      if (tx < x0 - 2 || tx > x1 + 2 || ty < y0 - 2 || ty > y1 + 2) { img.remove(); this.cur.delete(key); }
    }
    if (this.back) {
      const k = 2 ** (z - this.back.z), size = TILE * k;
      if (k > 16 || k < 1 / 16) this.dropBack();
      else {
        for (const [key, img] of this.back.tiles) {
          const [tx, ty] = key.split("/").map(Number);
          img.style.transform = `translate(${tx * size - left}px, ${ty * size - top}px) scale(${k})`;
        }
      }
    }
    this.visible = { x0, x1, y0, y1 };
    this.settle();
  }
  // The backdrop goes once every tile in view has loaded (or failed)
  settle() {
    if (!this.back || !this.visible) return;
    const { x0, x1, y0, y1 } = this.visible;
    for (const [key, img] of this.cur) {
      const [tx, ty] = key.split("/").map(Number);
      if (tx >= x0 && tx <= x1 && ty >= y0 && ty <= y1 && !img.complete && !img.dataset.failed) return;
    }
    this.dropBack();
  }
  dropBack() {
    if (!this.back) return;
    for (const img of this.back.tiles.values()) img.remove();
    this.back = null;
  }
}
const mapTiles = new TileLayer($("#map"));
const pickTiles = new TileLayer($("#pickMap"));
// Redraw at most once per frame while dragging or resizing
let mapFrame = 0;
function scheduleMap() {
  if (!mapFrame) mapFrame = requestAnimationFrame(() => { mapFrame = 0; drawMap(); });
}
// World pixels back to a position
function unproject(x, y, z) {
  const s = TILE * 2 ** z;
  const lon = (x / s) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / s))) * 180) / Math.PI;
  return { lat, lon: ((((lon + 180) % 360) + 360) % 360) - 180 };
}
function drawMap() {
  const el = $("#map");
  const W = el.clientWidth, H = el.clientHeight;
  if (!W) return;
  const z = geo.zoom, n = 2 ** z;
  const left = geo.cx - W / 2, top = geo.cy - H / 2;
  mapTiles.draw(geo.tiles, z, left, top, W, H);
  let html = "";
  const d = geo.data || { nodes: [], observers: [] };
  // Paths from the selected observer to the placed nodes it heard directly
  const so = d.observers.find((o) => o.id === geo.sel);
  if (so) {
    const a = project(so.lat, so.lon, z);
    let lines = "", labels = "";
    for (const h of geo.paths) {
      const nd = d.nodes.find((n) => n.identity === h.identity);
      if (!nd || h.avg_snr == null) continue;
      const b = project(nd.lat, nd.lon, z);
      const band = snrBand(h.avg_snr);
      lines += `<line class="${band}" x1="${a.x - left}" y1="${a.y - top}" x2="${b.x - left}" y2="${b.y - top}"/>`;
      const tip = `${nd.name || short(nd.identity, 12)} → ${so.ext_id}: average ${num(h.avg_snr, 1)} dB SNR, ${num(h.avg_rssi, 0)} dBm, ` +
        `${h.count} reception${h.count === 1 ? "" : "s"} in 7 days; last ${num(h.last_snr, 1)} dB, ${ago(h.last)}`;
      labels += `<div class="plbl ${band}" style="left:${(a.x + b.x) / 2 - left}px;top:${(a.y + b.y) / 2 - top}px"
        data-tip="${esc(tip)}">${num(h.avg_snr, 1)} dB</div>`;
    }
    html += `<svg class="paths">${lines}</svg>${labels}`;
  }
  for (const o of d.observers) {
    const p = project(o.lat, o.lon, z);
    const tip = `Observer ${o.ext_id}${o.local ? " (local)" : ""} · ${o.state} · position ${o.pos_source === "manual" ? "set by hand" : "reported by the observer"}` +
      (o.note ? ` · ${o.note}` : "") + (o.id === geo.sel ? " · click to hide paths" : " · click to show paths to the nodes it hears");
    html += `<button class="mk obs ${esc(o.state)}${o.id === geo.sel ? " sel" : ""}" style="left:${p.x - left}px;top:${p.y - top}px"
      data-obs="${o.id}" data-tip="${esc(tip)}"><span class="lbl">${esc(o.ext_id)}</span></button>`;
  }
  for (const nd of d.nodes) {
    const p = project(nd.lat, nd.lon, z);
    const rec = recency(nd.last_seen);
    const name = nd.name || short(nd.identity, 12);
    const tip = [name, RECENCY_TEXT[rec], nd.last_rssi != null ? `last ${num(nd.last_rssi, 0)} dBm / ${num(nd.last_snr, 1)} dB` : "",
      nd.height != null ? `${num(nd.height, 0)} m` : "", nd.pos_source === "manual" ? "position set by hand" : "position from discovery announce"].filter(Boolean).join(" · ");
    html += `<button class="mk node ${rec}" style="left:${p.x - left}px;top:${p.y - top}px"
      data-id="${nd.identity}" data-tip="${esc(tip)}"><span class="lbl">${esc(name)}</span></button>`;
  }
  $("#mapLayer").innerHTML = html;
  $("#mapZoom").textContent = `zoom ${z}`;
}
async function loadMap() {
  geo.data = await api("/api/map");
  const d = geo.data;
  $("#mapSummary").innerHTML = `${d.nodes.length} node${d.nodes.length === 1 ? "" : "s"} placed` +
    (d.unplaced ? ` · ${d.unplaced} without a known position` : "") +
    ` · ${d.observers.length} observer${d.observers.length === 1 ? "" : "s"} placed`;
  if (geo.sel != null && !d.observers.some((o) => o.id === geo.sel)) geo.sel = null;
  if (geo.sel != null) await loadPaths();
  renderObsList();
  $("#mapList").innerHTML = d.nodes.map((nd) => `<li><button class="link" data-id="${nd.identity}">${esc(nd.name || short(nd.identity, 12))}</button>
    <span class="muted small">${esc(nd.info || "")}</span></li>`).join("") || '<li class="muted">No node has announced a position yet. Interface-discovery announces carry one.</li>';
  if (!geo.fitted) fitMap(); else drawMap();
}
async function loadPaths() {
  try { geo.paths = await api(`/api/observers/${geo.sel}/nodes?days=7`); } catch { geo.paths = []; }
}
async function selectObserver(id) {
  geo.sel = geo.sel === id ? null : id;
  geo.paths = [];
  if (geo.sel != null) await loadPaths();
  renderObsList();
  drawMap();
}
function renderObsList() {
  const d = geo.data;
  $("#mapObsList").innerHTML = d.observers.map((o) => `<li><button class="link${o.id === geo.sel ? " sel" : ""}" data-obs="${o.id}">${esc(o.ext_id)}</button>
    <span class="muted small">${o.local ? "local · " : ""}${o.pos_source === "manual" ? "set by hand" : "reported"}</span></li>`).join("") ||
    '<li class="muted small">No observer has a position. The admin can set one on the observer\'s page.</li>';
  const so = d.observers.find((o) => o.id === geo.sel);
  if (!so) {
    $("#pathInfo").innerHTML = d.observers.length ? '<p class="muted">Select an observer to draw lines to the placed nodes it heard directly in the last 7 days, labelled with the average SNR.</p>' : "";
    return;
  }
  const placed = new Set(d.nodes.map((n) => n.identity));
  const shown = geo.paths.filter((h) => placed.has(h.identity) && h.avg_snr != null).length;
  const unplaced = geo.paths.filter((h) => !placed.has(h.identity)).length;
  $("#pathInfo").innerHTML = `<div class="path-key"><span><i class="good"></i>0 dB or better</span><span><i class="mid"></i>0 to −8 dB</span><span><i class="weak"></i>below −8 dB</span></div>
    <p class="muted">${shown} path${shown === 1 ? "" : "s"} from ${esc(so.ext_id)}, average SNR over 7 days of direct receptions${unplaced ? `; ${unplaced} more heard node${unplaced === 1 ? " has" : "s have"} no position` : ""}.</p>`;
}
(function mapEvents() {
  const el = $("#map");
  let drag = null;
  el.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".mk, .plbl, .map-ctl")) return;
    drag = { x: e.clientX, y: e.clientY, cx: geo.cx, cy: geo.cy };
    el.setPointerCapture(e.pointerId);
    el.classList.add("dragging");
  });
  el.addEventListener("pointermove", (e) => {
    if (drag) {
      geo.cx = drag.cx - (e.clientX - drag.x);
      geo.cy = drag.cy - (e.clientY - drag.y);
      scheduleMap();
      return;
    }
    const mk = e.target.closest(".mk, .plbl");
    const tip = $("#tip");
    if (mk) {
      tip.textContent = mk.dataset.tip;
      tip.hidden = false;
      tip.style.left = `${Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8)}px`;
      tip.style.top = `${e.clientY + 14}px`;
    } else tip.hidden = true;
  });
  const end = () => { drag = null; el.classList.remove("dragging"); };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
  el.addEventListener("pointerleave", () => ($("#tip").hidden = true));
  el.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = el.getBoundingClientRect();
    setZoom(geo.zoom + (e.deltaY < 0 ? 1 : -1), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
  el.addEventListener("click", (e) => {
    const mk = e.target.closest(".mk.node");
    if (mk) openNode(mk.dataset.id);
    const ob = e.target.closest(".mk.obs");
    if (ob) selectObserver(Number(ob.dataset.obs));
  });
  $("#mapIn").onclick = () => setZoom(geo.zoom + 1);
  $("#mapOut").onclick = () => setZoom(geo.zoom - 1);
  $("#mapFit").onclick = () => fitMap();
  const tiles = $("#mapTiles");
  tiles.checked = geo.tiles;
  tiles.onchange = () => { geo.tiles = tiles.checked; store("rradmon.tiles", geo.tiles ? "on" : "off"); drawMap(); };
  $("#mapObsList").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-obs]");
    if (b) selectObserver(Number(b.dataset.obs));
  });
  $("#mapList").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-id]");
    if (b) openNode(b.dataset.id);
  });
  // Window resizes and the height grip change the map's size (the grip and
  // the window event also redraw directly: a page in a hidden or background
  // tab gets no ResizeObserver callbacks)
  const resized = () => { if (currentTab === "map") scheduleMap(); };
  new ResizeObserver(resized).observe(el);
  addEventListener("resize", resized);
  mapGrip();
})();

// The map's height: drag the grip under it; remembered in this browser.
// Double-click the grip for the default height again.
function mapGrip() {
  const el = $("#map"), grip = $("#mapGrip");
  const clamp = (h) => Math.round(Math.max(300, Math.min(h, 3000)));
  const setHeight = (h) => { el.style.height = h == null ? "" : `${clamp(h)}px`; scheduleMap(); };
  const saved = Number(store("rradmon.mapHeight"));
  if (saved) el.style.height = `${clamp(saved)}px`;
  let start = null;
  grip.addEventListener("pointerdown", (e) => {
    start = { y: e.clientY, h: el.offsetHeight };
    grip.setPointerCapture(e.pointerId);
    grip.classList.add("dragging");
    e.preventDefault();
  });
  grip.addEventListener("pointermove", (e) => {
    if (start) setHeight(start.h + e.clientY - start.y);
  });
  const end = () => {
    if (!start) return;
    start = null;
    grip.classList.remove("dragging");
    store("rradmon.mapHeight", String(el.offsetHeight));
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
  grip.addEventListener("dblclick", () => { setHeight(null); store("rradmon.mapHeight", ""); });
  grip.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowDown" ? 40 : e.key === "ArrowUp" ? -40 : 0;
    if (!step) return;
    e.preventDefault();
    setHeight(el.offsetHeight + step);
    store("rradmon.mapHeight", String(el.offsetHeight));
  });
}

// ---------- observers ----------
// A stable list (local first, then online, then by name) with a 24 h noise
// floor sparkline; an observer opens on its own page (#observer=<id>).
function uptime(s) {
  if (s == null) return "–";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}
const STATE_TEXT = { online: "Online", silent: "No data", offline: "Offline" };
const srcLabel = (o) => (o.local ? "Local RNode" : o.source === "mqtt" ? "MQTT" : esc(o.source));
function obsProblems(o) {
  const st = o.status || {};
  const p = [];
  if (o.orphans_24h) p.push(`${o.orphans_24h} orphan${o.orphans_24h > 1 ? "s" : ""}`);
  if (o.partial_24h) p.push(`${o.partial_24h} partial`);
  if (o.mqtt && o.mqtt.seq_gaps) p.push(`${o.mqtt.seq_gaps} lost over MQTT`);
  if (o.mqtt && o.mqtt.invalid) p.push(`${o.mqtt.invalid} rejected`);
  if (o.mqtt && o.mqtt.rate_limited) p.push(`${o.mqtt.rate_limited} rate-limited`);
  if (st.rx_errors) p.push(`${st.rx_errors} radio errors`);
  if (st.mqtt_dropped) p.push(`${st.mqtt_dropped} dropped by observer`);
  return p;
}
// Tiny line chart, no axes: the shape of the last 24 h. Hover gives the range.
function sparkline(points, unit = "dBm") {
  if (!points || points.length < 2) return '<span class="muted">–</span>';
  const W = 120, H = 26, pad = 3;
  const ts = points.map((p) => ms(p.t)), vs = points.map((p) => p.v);
  const t1 = Date.now(), t0 = t1 - 24 * 3600e3;
  let lo = Math.min(...vs), hi = Math.max(...vs);
  if (hi - lo < 6) { const mid = (hi + lo) / 2; lo = mid - 3; hi = mid + 3; }
  const X = (t) => pad + ((t - t0) / (t1 - t0)) * (W - 2 * pad);
  const Y = (v) => H - pad - ((v - lo) / (hi - lo)) * (H - 2 * pad);
  let d = "";
  points.forEach((p, i) => {
    const gap = i > 0 && ts[i] - ts[i - 1] > 45 * 60e3; // break where reports stopped
    d += `${i === 0 || gap ? "M" : "L"}${X(ts[i]).toFixed(1)},${Y(p.v).toFixed(1)}`;
  });
  const last = points[points.length - 1];
  const title = `Last 24 h: ${num(Math.min(...vs), 0)} to ${num(Math.max(...vs), 0)} ${unit}, now ${num(last.v, 0)} ${unit}`;
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${title}"><title>${title}</title>
    <path d="${d}" fill="none" style="stroke:var(--s1)" stroke-width="1.5" stroke-linejoin="round"/>
    <circle cx="${X(ms(last.t)).toFixed(1)}" cy="${Y(last.v).toFixed(1)}" r="2.5" style="fill:var(--s1)"/></svg>`;
}
let observerList = [];
async function loadObservers() {
  observerList = await api("/api/observers");
  $("#obsEmpty").hidden = observerList.length > 0;
  $("#obsBody").innerHTML = observerList.map((o) => {
    const problems = obsProblems(o);
    return `<tr data-id="${o.id}">
      <td><span class="state ${esc(o.state)}" title="${STATE_TEXT[o.state] || esc(o.state)}"></span></td>
      <td><span class="mono">${esc(o.ext_id)}</span> <span class="tag">${srcLabel(o)}</span>
        <div class="muted small">${esc(o.firmware) || "firmware not reported"}</div></td>
      <td title="${new Date(o.last_seen).toLocaleString()}">${ago(o.last_seen)}</td>
      <td class="num">${o.rx_1h} / ${o.rx_24h}</td>
      <td class="num" title="Packets in the last 24 h no other observer heard">${o.only_here_24h}</td>
      <td class="num">${o.avg_rssi_1h == null ? "–" : `${num(o.avg_rssi_1h, 0)} / ${num(o.avg_snr_1h, 1)}`}</td>
      <td class="num">${o.util_s == null ? "–" : `${num(o.util_s, 1)} %`}</td>
      <td class="num">${o.noise_floor == null ? "–" : num(o.noise_floor, 0)}</td>
      <td>${sparkline(o.noise_24h)}</td>
      <td class="notes ${problems.length ? "" : "muted"}">${problems.length ? problems.join(" · ") : "none"}</td></tr>`;
  }).join("");
}
$("#obsBody").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-id]");
  if (tr) location.hash = `observer=${tr.dataset.id}`;
});

// Observer page
let currentObserver = null;
async function loadObserverNodes(o) {
  const list = await api(`/api/observers/${o.id}/nodes?days=7`);
  if (String(currentObserver) !== String(o.id)) return;
  $("#obsNodesBody").innerHTML = list.map((n) => `<tr data-id="${n.identity}" data-obs="${esc(o.ext_id)}">
      <td>${nodeName(n)}<div class="muted small">${copyHash(n.identity, "Identity hash. Click to copy.")}</div></td>
      <td class="num">${n.count}</td>
      <td title="${new Date(n.last).toLocaleString()}">${ago(n.last)}</td>
      <td class="num">${num(n.last_rssi, 0)} dBm / ${num(n.last_snr, 2)} dB</td>
      <td class="num">${num(n.avg_rssi, 0)} dBm / ${num(n.avg_snr, 1)} dB</td></tr>`).join("") ||
    '<tr><td colspan="5" class="muted">No node heard directly in the last 7 days.</td></tr>';
}
$("#obsNodesBody").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-id]");
  if (!tr) return;
  // Open the node as heard by this observer
  heardBy = tr.dataset.obs;
  store("rradmon.heardBy", heardBy);
  openNode(tr.dataset.id);
});
let obsHours = Number(store("rradmon.obsHours")) || 24;
const obsCharts = {};
function showObserverPage(id) {
  if (currentTab !== "observer" && currentTab !== "node") returnTab = currentTab;
  if (localObserver && String(localObserver.id) === String(id) && currentTab === "local") return;
  currentObserver = id;
  showTab("observer");
  scrollTo(0, 0);
  loadObserverPage(id);
}
$("#observerBack").onclick = () => {
  if (history.length > 1 && location.hash.startsWith("#observer=")) history.back();
  else showTab("observers");
};
$$("#obsRange button").forEach((b) => {
  b.setAttribute("aria-pressed", Number(b.dataset.h) === obsHours);
  b.onclick = () => {
    obsHours = Number(b.dataset.h);
    store("rradmon.obsHours", obsHours);
    $$("#obsRange button").forEach((x) => x.setAttribute("aria-pressed", x === b));
    if (currentObserver) loadObserverPage(currentObserver);
  };
});
async function loadObserverPage(id) {
  if (!observerList.length) observerList = await api("/api/observers");
  const o = observerList.find((x) => String(x.id) === String(id));
  if (!o) { $("#observerHead").innerHTML = `<p class="empty">No observer ${esc(id)}.</p>`; return; }
  const st = o.status || {};
  let up = st.uptime_s;
  if (up == null && o.state === "online" && o.local && o.status_t) up = (Date.now() - ms(o.status_t)) / 1000;
  const kv = (k, v, title = "") => `<div${title ? ` title="${esc(title)}"` : ""}><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const problems = obsProblems(o);
  const extra = [];
  if (st.battery_mv >= 2500) extra.push(kv("Battery", `${(st.battery_mv / 1000).toFixed(2)} V`)); // below: none fitted
  if (st.rssi_wifi) extra.push(kv("Wi-Fi", `${st.rssi_wifi} dBm`));
  $("#observerHead").innerHTML = `
    <header class="node-head">
      <h2><span class="state ${esc(o.state)}"></span> <span class="mono">${esc(o.ext_id)}</span> <span class="tag">${srcLabel(o)}</span>
        <span class="muted small">${STATE_TEXT[o.state] || esc(o.state)}</span></h2>
      <div class="muted">${esc(o.firmware) || "firmware not reported"}${o.software ? " · " + esc(o.software) : ""}</div>
      ${obsPinLine(o)}
    </header>
    <div class="kv kv4">
      ${kv("Last heard", ago(o.last_seen), new Date(o.last_seen).toLocaleString())}
      ${kv("Uptime", uptime(up))}
      ${kv("Received 1 h / 24 h", `${o.rx_1h} / ${o.rx_24h}`)}
      ${kv("Only here, 24 h", `${o.only_here_24h} of ${o.packets_24h}`, "Packets no other observer heard")}
      ${kv("Signal, 1 h avg", o.avg_rssi_1h == null ? "–" : `${num(o.avg_rssi_1h, 0)} dBm / ${num(o.avg_snr_1h, 1)} dB`)}
      ${kv("Utilisation now / long", o.util_s == null ? "–" : `${num(o.util_s, 1)} % / ${num(o.util_l, 2)} %`)}
      ${kv("Noise floor now", o.noise_floor == null ? "–" : `${num(o.noise_floor, 0)} dBm`)}
      ${kv("Losses and errors, 24 h", problems.length ? problems.join(" · ") : "none")}
      ${extra.join("")}
    </div>`;
  const pinBtn = $("#obsPinEdit");
  if (pinBtn) pinBtn.onclick = () => showPinDialog({ kind: "observer", id: o.id }, o.pin, o.lat != null ? { lat: o.lat, lon: o.lon } : null);
  const forgetBtn = $("#obsForget");
  if (forgetBtn) forgetBtn.onclick = () => forgetObserver(o);
  loadObserverNodes(o);
  const pts = await api(`/api/channel/${o.id}?hours=${obsHours}`);
  if (String(currentObserver) !== String(id)) return;
  const now = Date.now();
  const domain = [now - obsHours * 3600e3, now];
  obsCharts.noise = { el: "#obsNoiseChart", opts: { unit: "dBm", mode: "line", minSpan: 10, domain, series: [
    { name: "Noise floor", color: "--s1", pts: pts.map((p) => ({ t: ms(p.t), v: p.noise_floor })) }] } };
  obsCharts.util = { el: "#obsUtilChart", opts: { title: "Utilisation", unit: "%", mode: "line", yMin: 0, minSpan: 5, domain, series: [
    { name: "Short-term", color: "--s1", pts: pts.map((p) => ({ t: ms(p.t), v: p.util_s })) },
    { name: "Long-term", color: "--s2", pts: pts.map((p) => ({ t: ms(p.t), v: p.util_l })) }] } };
  Object.values(obsCharts).forEach(drawChart);
}

function redrawCharts() {
  Object.values(nodeCharts).concat(Object.values(obsCharts)).forEach((c) => { if ($(c.el)) drawChart(c); });
}
let resizeTimer;
addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(redrawCharts, 150); });

// ---------- chart ----------
// One y-axis, time on x. mode "line" (gaps where data stops) or "dot".
function niceTicks(lo, hi, n = 4) {
  if (lo === hi) { lo -= 1; hi += 1; }
  const raw = (hi - lo) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const start = Math.floor(lo / step) * step;
  const ticks = [];
  for (let v = start; v <= hi + step * 1e-9; v += step) ticks.push(+v.toFixed(10));
  if (ticks[ticks.length - 1] < hi) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}
function timeTicks(t0, t1) {
  const span = t1 - t0;
  const steps = [60e3, 300e3, 600e3, 1800e3, 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 86400e3];
  const step = steps.find((s) => span / s <= 6) || 86400e3;
  const off = new Date().getTimezoneOffset() * 60e3;
  const ticks = [];
  for (let t = Math.ceil((t0 - off) / step) * step + off; t <= t1; t += step) ticks.push(t);
  const fmt = (t) => {
    const d = new Date(t);
    return step >= 86400e3 ? `${d.getDate()}/${d.getMonth() + 1}` : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  return ticks.map((t) => ({ t, label: fmt(t) }));
}
function drawChart({ el, opts }) {
  const host = $(el);
  if (!host) return;
  const all = opts.series.flatMap((s) => s.pts.filter((p) => p.v != null));
  const legend = opts.series.length > 1
    ? `<div class="legend">${opts.series.map((s) => `<span style="--c:var(${s.color})">${esc(s.name)}</span>`).join("")}</div>`
    : opts.title ? `<div class="legend"><span style="--c:var(${opts.series[0]?.color || "--s1"})">${esc(opts.title)} (${esc(opts.unit)})</span></div>` : "";
  if (!all.length) { host.innerHTML = legend + `<div class="nodata">No data in this range yet.</div>`; return; }

  const W = Math.max(280, host.clientWidth), H = 170, m = { l: 46, r: 12, t: 8, b: 22 };
  const [t0, t1] = opts.domain || [Math.min(...all.map((p) => p.t)), Math.max(...all.map((p) => p.t))];
  const pad5 = (t1 - t0) * 0.03 || 60e3;
  const x0 = opts.domain ? t0 : t0 - pad5, x1 = opts.domain ? t1 : t1 + pad5;
  let lo = Math.min(...all.map((p) => p.v)), hi = Math.max(...all.map((p) => p.v));
  if (opts.yMin != null) lo = Math.min(lo, opts.yMin);
  if (opts.minSpan && hi - lo < opts.minSpan) {
    // Keep small changes from looking dramatic: centre a minimum span.
    const mid = (hi + lo) / 2;
    lo = mid - opts.minSpan / 2;
    hi = mid + opts.minSpan / 2;
    if (opts.yMin != null && lo < opts.yMin) { hi += opts.yMin - lo; lo = opts.yMin; }
  }
  const yt = niceTicks(lo, hi);
  const y0 = yt[0], y1 = yt[yt.length - 1];
  const X = (t) => m.l + ((t - x0) / (x1 - x0)) * (W - m.l - m.r);
  const Y = (v) => H - m.b - ((v - y0) / (y1 - y0 || 1)) * (H - m.t - m.b);

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.title || opts.series.map((s) => s.name).join(", "))}">`;
  svg += `<g class="grid">${yt.map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}"/>`).join("")}</g>`;
  svg += `<g class="axis">${yt.map((v) => `<text x="${m.l - 6}" y="${Y(v) + 4}" text-anchor="end">${v}</text>`).join("")}`;
  svg += timeTicks(x0, x1).map((k) => `<text x="${X(k.t)}" y="${H - 6}" text-anchor="middle">${k.label}</text>`).join("");
  svg += `</g>`;

  for (const s of opts.series) {
    const pts = s.pts.filter((p) => p.v != null).sort((a, b) => a.t - b.t);
    if (opts.mode === "line") {
      // Break the line where reports stop for more than 5x the usual spacing.
      const gaps = pts.slice(1).map((p, i) => p.t - pts[i].t).sort((a, b) => a - b);
      const typical = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
      let d = "";
      pts.forEach((p, i) => {
        const brk = i === 0 || p.t - pts[i - 1].t > Math.max(typical * 5, 10e3);
        d += `${brk ? "M" : "L"}${X(p.t).toFixed(1)},${Y(p.v).toFixed(1)}`;
      });
      svg += `<path d="${d}" fill="none" style="stroke:var(${s.color})" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    } else if (opts.mode === "bar") {
      // One bar per hour, anchored at zero, with a 2px gap between bars
      const slot = X(x0 + 3600e3) - X(x0);
      svg += pts.filter((p) => p.v > 0).map((p) => {
        const top = Y(p.v), base = Y(0);
        return `<rect x="${(X(p.t) + 1).toFixed(1)}" y="${top.toFixed(1)}" width="${Math.max(1, slot - 2).toFixed(1)}"
          height="${(base - top).toFixed(1)}" rx="2" style="fill:var(${s.color})"/>`;
      }).join("");
    } else {
      svg += pts.map((p) => `<circle cx="${X(p.t).toFixed(1)}" cy="${Y(p.v).toFixed(1)}" r="4" style="fill:var(${s.color});stroke:var(--surface)" stroke-width="2"/>`).join("");
    }
  }
  svg += `<line class="xh" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" style="stroke:var(--text-3)" stroke-width="1" visibility="hidden"/>`;
  svg += `<rect x="${m.l}" y="${m.t}" width="${W - m.l - m.r}" height="${H - m.t - m.b}" fill="transparent"/></svg>`;
  host.innerHTML = legend + svg;

  // Hover: nearest point in time (lines) or in distance (dots).
  const svgEl = $("svg", host), xh = $(".xh", host), tip = $("#tip");
  const flat = opts.series.flatMap((s) => s.pts.filter((p) => p.v != null).map((p) => ({ ...p, s })));
  svgEl.onmousemove = (e) => {
    const r = svgEl.getBoundingClientRect();
    const k = W / r.width;
    const mx = (e.clientX - r.left) * k, my = (e.clientY - r.top) * k;
    let best = null, bd = Infinity;
    for (const p of flat) {
      const d = opts.mode === "line" ? Math.abs(X(p.t) - mx)
        : opts.mode === "bar" ? Math.abs(X(p.t + 1800e3) - mx)
        : Math.hypot(X(p.t) - mx, Y(p.v) - my);
      if (d < bd) { bd = d; best = p; }
    }
    if (!best || bd > (opts.mode === "line" || opts.mode === "bar" ? 40 : 24)) { tip.hidden = true; xh.setAttribute("visibility", "hidden"); return; }
    xh.setAttribute("x1", X(best.t)); xh.setAttribute("x2", X(best.t)); xh.setAttribute("visibility", "visible");
    const same = opts.mode === "line" ? flat.filter((p) => p.t === best.t) : [best];
    const when = opts.mode === "bar" ? `${new Date(best.t).toLocaleString()} – ${pad(new Date(best.t + 3600e3).getHours())}:00` : new Date(best.t).toLocaleString();
    tip.innerHTML = `<div class="muted">${when}</div>` +
      same.map((p) => `<div><span class="sw" style="background:var(${p.s.color})"></span>${esc(p.s.name)} <b>${num(p.v, opts.mode === "bar" ? 0 : opts.unit === "dB" || opts.unit === "%" ? 2 : 0)} ${esc(opts.unit)}</b>${p.note ? ` <span class="muted">${esc(p.note)}</span>` : ""}</div>`).join("");
    tip.hidden = false;
    const tx = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8);
    tip.style.left = `${tx}px`;
    tip.style.top = `${e.clientY + 14}px`;
  };
  svgEl.onmouseleave = () => { tip.hidden = true; xh.setAttribute("visibility", "hidden"); };
}

// ---------- admin ----------
// Viewing is open; changes need the admin login. Every change sends the
// session's CSRF token in a header (the session cookie itself is HttpOnly).
const admin = { on: false, csrf: "", passwordSet: false };
async function apiWrite(method, path, body) {
  const r = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Rradmon-CSRF": admin.csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.status === 401) { setAdmin(false); throw new Error("Your admin session has ended; log in again."); }
  if (!r.ok) throw new Error((await r.text()).trim() || `${r.status}`);
  return r.json();
}
async function loadSession() {
  const s = await api("/api/session");
  admin.passwordSet = s.password_set;
  setAdmin(s.admin, s.csrf);
}
function setAdmin(on, csrf = "") {
  const was = admin.on;
  admin.on = on;
  admin.csrf = on ? csrf : "";
  const btn = $("#adminBtn");
  btn.textContent = on ? "Log out" : "Admin";
  btn.title = on ? "Logged in as admin. Click to log out." : "Log in to change settings and pin node positions";
  btn.setAttribute("aria-pressed", on);
  $('.tabs [data-tab="settings"]').hidden = !on;
  if (!on && currentTab === "settings") showTab("live");
  if (was !== on && currentTab === "node" && lastNodeData) renderNodePage(lastNodeData);
  if (was !== on && (currentTab === "observer" || currentTab === "local") && currentObserver != null) loadObserverPage(currentObserver);
}
$("#adminBtn").onclick = async () => {
  if (admin.on) {
    await fetch("/api/logout", { method: "POST" }).catch(() => {});
    setAdmin(false);
    return;
  }
  await loadSession().catch(() => {});
  if (admin.on) return;
  $("#loginErr").textContent = "";
  $("#loginPw").value = "";
  $("#loginBody").hidden = !admin.passwordSet;
  $("#loginOk").hidden = !admin.passwordSet;
  if (!admin.passwordSet) {
    $("#loginErr").innerHTML = 'No admin password is set yet. On the server, run <span class="mono">rradmon admin -db &lt;database&gt; set-password</span>, then log in here. No restart is needed.';
  }
  $("#loginDlg").showModal();
  if (admin.passwordSet) $("#loginPw").focus();
};
$("#loginCancel").onclick = () => $("#loginDlg").close();
$("#loginForm").onsubmit = async (e) => {
  e.preventDefault();
  const err = $("#loginErr");
  err.textContent = "";
  try {
    const r = await fetch("/api/login", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: $("#loginPw").value }),
    });
    if (!r.ok) throw new Error(r.status === 401 ? "Wrong password." : (await r.text()).trim());
    const s = await r.json();
    $("#loginPw").value = "";
    $("#loginDlg").close();
    setAdmin(true, s.csrf);
  } catch (ex) {
    err.textContent = ex.message;
    $("#loginPw").select();
  }
};

// Settings page
let settingsData = [];
async function loadSettings() {
  try { settingsData = await apiWrite("GET", "/api/admin/settings"); } catch (ex) { $("#settingsMsg").textContent = ex.message; return; }
  renderSettings();
}
function settingInput(s) {
  const id = `set-${esc(s.key)}`, key = esc(s.key);
  if (s.kind === "bool") return `<label><input type="checkbox" id="${id}" data-key="${key}"${s.value === "1" ? " checked" : ""}> on</label>`;
  if (s.kind === "days") return `<span><input type="number" id="${id}" data-key="${key}" min="1" max="3650" step="1" value="${esc(s.value)}" required> days</span>`;
  if (s.kind === "observer") {
    const ids = observers.filter((o) => o.source !== "rnode-serial").map((o) => o.ext_id);
    if (s.value && !ids.includes(s.value)) ids.unshift(s.value);
    return `<select id="${id}" data-key="${key}"><option value="">None (only an RNode attached here)</option>
      ${ids.map((x) => `<option value="${esc(x)}"${x === s.value ? " selected" : ""}>${esc(x)}</option>`).join("")}</select>`;
  }
  return `<input type="text" id="${id}" data-key="${key}" value="${esc(s.value)}" size="8" title="A duration such as 10m or 4h" required>`;
}
function settingValue(el) { return el.type === "checkbox" ? (el.checked ? "1" : "0") : el.value.trim(); }
function renderSettings() {
  const shownDefault = (s) => (s.kind === "bool" ? (s.default === "1" ? "on" : "off") : s.default === "" ? "none" : s.default + (s.kind === "days" ? " days" : ""));
  $("#settingsList").innerHTML = settingsData.map((s) => `<div class="setting">
      <label class="lbl" for="set-${esc(s.key)}">${esc(s.label)}</label><div>${settingInput(s)}</div>
      <div class="help">${esc(s.help)} <span class="def">Default: ${esc(shownDefault(s))}.</span></div></div>`).join("");
}
function markChanged(e) {
  const el = e.target.closest("[data-key]");
  if (!el) return;
  const s = settingsData.find((x) => x.key === el.dataset.key);
  el.closest(".setting").classList.toggle("changed", !!s && settingValue(el) !== s.value);
}
$("#settingsList").addEventListener("input", markChanged);
$("#settingsList").addEventListener("change", markChanged);
$("#settingsForm").onsubmit = async (e) => {
  e.preventDefault();
  const msg = $("#settingsMsg");
  const changes = {};
  for (const el of $$("[data-key]", $("#settingsList"))) {
    const s = settingsData.find((x) => x.key === el.dataset.key);
    if (s && settingValue(el) !== s.value) changes[s.key] = settingValue(el);
  }
  const n = Object.keys(changes).length;
  if (!n) { msg.className = "small muted"; msg.textContent = "Nothing changed."; return; }
  try {
    settingsData = await apiWrite("PUT", "/api/admin/settings", changes);
    renderSettings();
    msg.className = "small ok";
    msg.textContent = `Saved ${n} change${n > 1 ? "s" : ""}.`;
    loadSummary().catch(console.error);
  } catch (ex) {
    msg.className = "small err";
    msg.textContent = ex.message;
  }
};
$("#stripBtn").onclick = async () => {
  if (!confirm("Remove the stored payload bytes of every packet except announces? This cannot be undone.")) return;
  const msg = $("#stripMsg");
  try {
    const r = await apiWrite("POST", "/api/admin/strip-payloads");
    msg.className = "small ok";
    msg.textContent = `Payloads removed from ${r.stripped} packet${r.stripped === 1 ? "" : "s"}.`;
  } catch (ex) {
    msg.className = "small err";
    msg.textContent = ex.message;
  }
};

// Pinned position on the node page
function pinLine(d) {
  const p = d.pin;
  const txt = p
    ? `<span>Pinned by hand: ${num(p.lat, 5)}, ${num(p.lon, 5)}${p.height != null ? ` · ${num(p.height, 0)} m` : ""}${p.note ? ` · ${esc(p.note)}` : ""}</span>
       <button class="link" data-map="1" data-lat="${p.lat}" data-lon="${p.lon}">show on map</button>`
    : "";
  const set = p || d.name_manual;
  const btn = admin.on ? `<button class="btn" id="pinEdit">${set ? "Edit name and position" : "Set name or position by hand"}</button>
    <button class="btn danger" id="nodeDelete" title="Delete this node from the database">Delete node</button>` : "";
  return txt || btn ? `<div class="small pin-line">${txt}${btn}</div>` : "";
}
// Deleting a node: its destinations, signal history and what was set by
// hand, and optionally the packets it sent
let delNode = null;
function openDeleteNode(d) {
  delNode = d;
  const name = d.name || short(d.identity, 12);
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  $("#delNodeTitle").textContent = `Delete ${name}?`;
  $("#delNodeText").textContent = `This removes its ${plural(d.destinations, "destination")}, its signal history, ` +
    `and any name or position set by hand. The ${plural(d.heard_direct, "frame")} heard from it stay in the live feed, ` +
    "without its name. If it is heard again it shows up again. This cannot be undone.";
  $("#delNodePackets").checked = false;
  $("#delNodePacketsHelp").textContent = "Deletes them from the live feed too, with all its announces " +
    "(also the copies other nodes relayed). Packets others sent to it are kept.";
  $("#delNodeErr").textContent = "";
  $("#delNodeDlg").showModal();
}
$("#delNodeCancel").onclick = () => $("#delNodeDlg").close();
$("#delNodeForm").onsubmit = async (e) => {
  e.preventDefault();
  const d = delNode;
  const packets = $("#delNodePackets").checked;
  try {
    await apiWrite("DELETE", `/api/admin/nodes/${d.identity}${packets ? "?packets=1" : ""}`);
  } catch (ex) {
    $("#delNodeErr").textContent = `Could not delete it: ${ex.message}`;
    return;
  }
  $("#delNodeDlg").close();
  currentNode = null;
  geo.data = null;
  reloadFeedNames();
  loadSummary().catch(console.error);
  // To the node list, wherever the node page was opened from
  returnTab = "nodes";
  location.hash = "nodes";
  loadNodes().catch(console.error);
};
// A node's name in a list: set by hand (marked), announced, or its hash
function nodeName(n) {
  if (!n.name) return `<span class="mono">${short(n.identity, 12)}</span>`;
  if (!n.name_manual) return esc(n.name);
  const tip = `Name set by hand; ${n.announced_name ? `announced as “${n.announced_name}”` : "it announces no name"}`;
  return `<span class="by-hand" title="${esc(tip)}">${esc(n.name)}</span>`;
}
// The dialog sets a node's or an observer's position: target is
// { kind: "node" | "observer", id }.
// For a node it also sets a name, and both are optional; target.node is
// the node's page data then.
let pinTarget = null, pinHint = null;
function openPinDialog(d) {
  showPinDialog({ kind: "node", id: d.identity, node: d }, d.pin, (d.dests || []).find((x) => x.lat != null));
}
function showPinDialog(target, p, fallback) {
  pinTarget = target;
  const node = target.kind === "node" ? target.node : null;
  $("#pinTitle").textContent = node ? "Name and position set by hand" : "Position set by hand";
  $("#pinHelp").textContent = node
    ? "Both are optional. A name set here is shown instead of the announced one, and a position replaces the announced one on the map. Leave a field empty to use what the node announces."
    : "Where this observer's radio is. A position set here replaces any the observer reports.";
  $("#pinNameRow").hidden = !node;
  if (node) {
    $("#pinName").value = node.name_manual ? node.name : "";
    const announced = node.name_manual ? node.announced_name : node.name;
    $("#pinName").placeholder = announced || "";
    $("#pinNameHelp").textContent = announced ? `It announces “${announced}”.` : "It announces no name.";
  }
  // A node's announced position only centres the map: saving it as a pin
  // would freeze it. An observer needs a position, so start from the reported one.
  const src = p || (node ? {} : fallback || {});
  pinHint = node && !p && fallback ? { lat: fallback.lat, lon: fallback.lon } : null;
  for (const id of ["#pinLat", "#pinLon"]) $(id).required = !node;
  $("#pinLat").value = src.lat ?? "";
  $("#pinLon").value = src.lon ?? "";
  $("#pinHeight").value = src.height ?? "";
  $("#pinNote").value = p ? p.note || "" : "";
  $("#pinClear").hidden = !(p || node?.name_manual);
  $("#pinClear").textContent = node ? "Remove name and position" : "Remove pin";
  $("#pinErr").textContent = "";
  $("#pinDlg").showModal();
  (node ? $("#pinName") : $("#pinLat")).focus();
  pickOpen();
}
$("#pinCancel").onclick = () => $("#pinDlg").close();

// A small map in the position form: click to pick the point. Other placed
// nodes and observers are shown for reference.
const pick = { zoom: 2, cx: 0, cy: 0, down: null };
function pickValue() {
  const lat = parseFloat($("#pinLat").value), lon = parseFloat($("#pinLon").value);
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0)
    ? { lat, lon } : null;
}
async function pickOpen() {
  if (!geo.data) { try { geo.data = await api("/api/map"); } catch { /* the map still works without them */ } }
  const v = pickValue() || pinHint;
  const refs = [...(geo.data?.nodes || []), ...(geo.data?.observers || [])];
  let c = v, z = 14;
  if (!c && refs.length) {
    c = { lat: refs.reduce((a, p) => a + p.lat, 0) / refs.length, lon: refs.reduce((a, p) => a + p.lon, 0) / refs.length };
    z = 11;
  }
  if (!c) { c = { lat: 0, lon: 0 }; z = 2; }
  pick.zoom = z;
  const p = project(c.lat, c.lon, z);
  pick.cx = p.x; pick.cy = p.y;
  pickDraw();
}
function pickDraw() {
  const el = $("#pickMap");
  const W = el.clientWidth, H = el.clientHeight;
  if (!W) return;
  const z = pick.zoom, left = pick.cx - W / 2, top = pick.cy - H / 2;
  pickTiles.draw(geo.tiles, z, left, top, W, H);
  let html = "";
  for (const o of geo.data?.observers || []) {
    const p = project(o.lat, o.lon, z);
    html += `<i class="pick-ref obs" style="left:${p.x - left}px;top:${p.y - top}px"></i>`;
  }
  for (const nd of geo.data?.nodes || []) {
    const p = project(nd.lat, nd.lon, z);
    html += `<i class="pick-ref" style="left:${p.x - left}px;top:${p.y - top}px"></i>`;
  }
  const v = pickValue();
  if (v) {
    const p = project(v.lat, v.lon, z);
    html += `<i class="pick-pin" style="left:${p.x - left}px;top:${p.y - top}px"></i>`;
  }
  $("#pickLayer").innerHTML = html;
  $("#pickZoom").textContent = `zoom ${z}`;
}
function pickZoom(z, ax, ay) {
  const el = $("#pickMap");
  z = Math.max(2, Math.min(18, z));
  if (z === pick.zoom) return;
  ax ??= el.clientWidth / 2; ay ??= el.clientHeight / 2;
  const wx = pick.cx - el.clientWidth / 2 + ax, wy = pick.cy - el.clientHeight / 2 + ay;
  const k = 2 ** (z - pick.zoom);
  pick.cx = wx * k - ax + el.clientWidth / 2;
  pick.cy = wy * k - ay + el.clientHeight / 2;
  pick.zoom = z;
  pickDraw();
}
(function pickEvents() {
  const el = $("#pickMap");
  el.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".map-ctl, .map-attr")) return;
    pick.down = { x: e.clientX, y: e.clientY, cx: pick.cx, cy: pick.cy, moved: false };
    el.setPointerCapture(e.pointerId);
  });
  el.addEventListener("pointermove", (e) => {
    const d = pick.down;
    if (!d) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) { d.moved = true; el.classList.add("dragging"); }
    if (d.moved) {
      pick.cx = d.cx - (e.clientX - d.x);
      pick.cy = d.cy - (e.clientY - d.y);
      pickDraw();
    }
  });
  el.addEventListener("pointerup", (e) => {
    const d = pick.down;
    pick.down = null;
    el.classList.remove("dragging");
    if (!d || d.moved) return;
    // A click without dragging picks the point
    const r = el.getBoundingClientRect();
    const v = unproject(pick.cx - el.clientWidth / 2 + (e.clientX - r.left), pick.cy - el.clientHeight / 2 + (e.clientY - r.top), pick.zoom);
    $("#pinLat").value = v.lat.toFixed(6);
    $("#pinLon").value = v.lon.toFixed(6);
    $("#pinErr").textContent = "";
    pickDraw();
  });
  el.addEventListener("pointercancel", () => { pick.down = null; el.classList.remove("dragging"); });
  el.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = el.getBoundingClientRect();
    pickZoom(pick.zoom + (e.deltaY < 0 ? 1 : -1), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
  $("#pickIn").onclick = () => pickZoom(pick.zoom + 1);
  $("#pickOut").onclick = () => pickZoom(pick.zoom - 1);
  // Typed coordinates move the marker
  for (const id of ["#pinLat", "#pinLon"]) $(id).addEventListener("input", pickDraw);
})();
const pinURL = () => (pinTarget.kind === "node" ? `/api/admin/pins/${pinTarget.id}` : `/api/admin/observer-pins/${pinTarget.id}`);
async function forgetObserver(o) {
  const live = o.state === "online" ? "\n\nIt is online now, so it will come back as new when it is next heard." : "";
  if (!confirm(`Forget ${o.ext_id}?\n\nThis deletes the observer and everything it heard: its receptions, ` +
    `channel stats and position. Packets no other observer heard are deleted too. This cannot be undone.${live}`)) return;
  try {
    await apiWrite("DELETE", `/api/admin/observers/${o.id}`);
  } catch (ex) {
    alert(`Could not forget ${o.ext_id}: ${ex.message}`);
    return;
  }
  observerList = [];
  geo.data = null;
  location.hash = "observers";
}
function obsPinLine(o) {
  const p = o.pin;
  const pos = p
    ? `Position set by hand: ${num(p.lat, 5)}, ${num(p.lon, 5)}${p.height != null ? ` · ${num(p.height, 0)} m` : ""}${p.note ? ` · ${esc(p.note)}` : ""}`
    : o.lat != null ? `Position reported by the observer: ${num(o.lat, 5)}, ${num(o.lon, 5)}` : "";
  const btn = admin.on ? `<button class="btn" id="obsPinEdit">${p ? "Edit position" : "Set position by hand"}</button>
    <button class="btn danger" id="obsForget" title="Delete this observer and everything it heard">Forget observer</button>` : "";
  return pos || btn ? `<div class="small pin-line">${pos ? `<span>${pos}</span>` : ""}${btn}</div>` : "";
}
async function pinDone(fn) {
  try {
    await fn();
    $("#pinDlg").close();
    const t = pinTarget;
    if (t.kind === "node" && currentNode === t.id) loadNodePage(t.id);
    if (t.kind === "observer") { observerList = []; if (String(currentObserver) === String(t.id)) loadObserverPage(t.id); }
  } catch (ex) {
    $("#pinErr").textContent = ex.message;
  }
}
$("#pinForm").onsubmit = (e) => {
  e.preventDefault();
  const t = pinTarget, node = t.kind === "node" ? t.node : null;
  const lat = $("#pinLat").value.trim(), lon = $("#pinLon").value.trim(), h = $("#pinHeight").value.trim();
  const body = { lat: Number(lat), lon: Number(lon), note: $("#pinNote").value.trim() };
  if (h !== "") body.height = Number(h);
  if (!node) return pinDone(() => apiWrite("PUT", pinURL(), body));
  if ((lat === "") !== (lon === "")) { $("#pinErr").textContent = "Give both latitude and longitude, or neither."; return; }
  const noPos = lat === "" && (h !== "" || body.note);
  if (noPos) { $("#pinErr").textContent = "Height and note belong to a position: give latitude and longitude too."; return; }
  const name = $("#pinName").value.trim();
  pinDone(async () => {
    if (name !== (node.name_manual ? node.name : "")) {
      await apiWrite(name ? "PUT" : "DELETE", `/api/admin/names/${t.id}`, name ? { name } : undefined);
      reloadFeedNames();
    }
    if (lat !== "") await apiWrite("PUT", pinURL(), body);
    else if (node.pin) await apiWrite("DELETE", pinURL());
  });
};
$("#pinClear").onclick = () => {
  const node = pinTarget.kind === "node" ? pinTarget.node : null;
  const what = node ? "the name and position set by hand? The node goes back to its announced name and position" :
    "the position set by hand? It goes back to the reported one";
  if (!confirm(`Remove ${what}, if there are any.`)) return;
  pinDone(async () => {
    if (node?.name_manual) { await apiWrite("DELETE", `/api/admin/names/${pinTarget.id}`); reloadFeedNames(); }
    if (!node || node.pin) await apiWrite("DELETE", pinURL());
  });
};

// ---------- start ----------
addEventListener("hashchange", () => {
  const m = location.hash.match(/^#node=([0-9a-f]{32})$/);
  const o = location.hash.match(/^#observer=(\d+)$/);
  if (m) showNodePage(m[1]);
  else if (o) showObserverPage(o[1]);
  else if (currentTab === "node" || currentTab === "observer") showTab(returnTab);
});
(async function start() {
  await loadSession().catch(console.error);
  await loadSummary().catch(console.error);
  await loadFeed().catch(console.error);
  const m = location.hash.match(/^#node=([0-9a-f]{32})$/);
  const o = location.hash.match(/^#observer=(\d+)$/);
  if (m) showNodePage(m[1]);
  else if (o) showObserverPage(o[1]);
  else showTab(store("rradmon.tab") || "live");
  connect();
  setInterval(() => loadSummary().catch(console.error), 30000);
})();
