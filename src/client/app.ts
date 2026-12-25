import "highlight.js/styles/github-dark.css";
import {
  esc,
  fmtCost,
  fmtCount,
  fmtDayWithWeekday,
  fmtDuration,
  fmtExact,
  fmtRange,
  fmtTime,
  modelText,
  prettyJson,
  shortenHome,
  tokensTotal,
} from "../shared/format.ts";
import { isAtLanding, navLanding, resolveNavIndex } from "../shared/nav.ts";
import {
  highlightTokens,
  markPlainTextHtml,
  markTermsHtml,
  normalizeTerms,
  renderProse,
  toolOutputLang,
} from "./highlight.ts";

const $ = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el;
};
function $input(id: string): HTMLInputElement {
  const el = $(id);
  if (!(el instanceof HTMLInputElement))
    throw new Error(`#${id} is not an input`);
  return el;
}

const state = {
  tab: "sessions",
  sessions: [] as SessionItem[],
  total: 0,
  limit: 50,
  offset: 0,
  q: "",
  project: "",
  sort: "updated",
  selectedId: null as string | null,
  searchQ: "",
  searchOffset: 0,
  searchTotal: 0,
  timelineDay: "",
  highlight: "",
  home: "",
};

function $select(id: string): HTMLSelectElement {
  const el = $(id);
  if (!(el instanceof HTMLSelectElement))
    throw new Error(`#${id} is not a select`);
  return el;
}
function $button(id: string): HTMLButtonElement {
  const el = $(id);
  if (!(el instanceof HTMLButtonElement))
    throw new Error(`#${id} is not a button`);
  return el;
}
function searchTerms() {
  return normalizeTerms(state.highlight);
}

async function api<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) {
    // サーバー側の { error } を診断用に付加する（巨大ボディ対策で先頭200字まで）
    let detail = "";
    try {
      const text = (await r.text()).slice(0, 200);
      try {
        const body = JSON.parse(text) as { error?: unknown };
        if (typeof body.error === "string" && body.error) detail = body.error;
        else if (text) detail = text;
      } catch {
        if (text) detail = text;
      }
    } catch {}
    throw new Error(`${path}: ${r.status}${detail ? ` ${detail}` : ""}`);
  }
  return (await r.json()) as T;
}

interface ProjectItem {
  id: string;
  worktree: string;
  sessionCount: number;
}
interface SessionItem {
  id: string;
  project_id: string;
  directory: string;
  title: string;
  time_created: number;
  time_updated: number;
  cost: number;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  messageCount: number;
  preview?: string;
  agent?: string;
  model?: unknown;
}
interface ApiPart {
  id: string;
  type: string;
  time_created: number;
  text?: string;
  truncated?: boolean;
  fullLength?: number;
  tool?: string;
  title?: string;
  status?: string;
  input?: string;
  inputTruncated?: boolean;
  // サーバー（src/db.ts normalizePart）は全文長を返さないため、Input 見出しは
  // "(truncated)" のみ出す（N を捏造しない）
  output?: string;
  outputTruncated?: boolean;
  outputFullLength?: number;
  // 失敗したツールだけが持つ（state.error）
  error?: string;
  errorTruncated?: boolean;
  errorFullLength?: number;
  files?: string[];
  // 添付（type: "file"）。中身は返らない
  filename?: string;
  mime?: string;
  agent?: string;
  command?: string;
  description?: string;
  model?: unknown;
  prompt?: string;
  promptTruncated?: boolean;
  promptFullLength?: number;
  rawText?: string;
}
interface ApiMessage {
  id: string;
  role: string;
  time_created: number;
  // message.data の tokens 実形状（total キーは実データに無い。旧形式フォールバックのみ）
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
    total?: number;
  } | null;
  // API エラーや中断で終わった応答だけが持つ。name と message は片方が空のことがある
  error?: {
    name: string;
    message: string;
    truncated?: boolean;
    fullLength?: number;
  } | null;
  parts: ApiPart[];
}
interface SessionDetail {
  session: SessionItem;
  messages: ApiMessage[];
}
interface SearchHit {
  session_id: string;
  message_id?: string | null;
  part_id?: string | null;
  session_title: string;
  directory: string;
  part_type: string;
  tool?: string | null;
  role?: string | null;
  time_created: number;
  snippet: string;
}

interface SessionTarget {
  messageId?: string | null;
  partId?: string | null;
}
interface TimelineDay {
  date: string;
  sessions: number;
  messages: number;
  cost: number;
  titles: string[];
}
interface PerProjectRow {
  id: string;
  worktree: string;
  sessions: number;
  lastActive: number;
}
interface PerModelRow {
  provider: string | null;
  id: string | null;
  sessions: number;
  messages: number;
  activeMs: number;
  cost: number;
  ti: number;
  tout: number;
  tr: number;
}
interface ToolUsageRow {
  tool: string;
  c: number;
}

// ---------- タブ ----------
document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => {
  b.addEventListener("click", () => switchTab(b.dataset.tab ?? ""));
});
function switchTab(name: string): void {
  // 検索結果はページ全体のスクロールで読むため、離れる前の位置を控える
  if (state.tab === "search" && name !== "search") {
    searchScrollY = window.scrollY;
  }
  const changed = state.tab !== name;
  state.tab = name;
  document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => {
    const active = b.dataset.tab === name;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".tab").forEach((s) => {
    s.classList.toggle("active", s.id === `tab-${name}`);
  });
  moveTabIndicator();
  if (name === "sessions") resetListScroll();
  if (name === "timeline") loadTimeline();
  if (name === "stats") loadStats();
  if (name === "search" && changed) showSearch();
}

// iOS 風セグメントコントロール: 選択中ボタンへインジケーターをスライドさせる
function moveTabIndicator(): void {
  const nav = document.querySelector<HTMLElement>(".tabs");
  const active = nav?.querySelector<HTMLButtonElement>("button.active");
  const indicator = nav?.querySelector<HTMLElement>(".tabs-indicator");
  if (!nav || !active || !indicator) return;
  indicator.style.width = `${active.offsetWidth}px`;
  indicator.style.transform = `translateX(${active.offsetLeft}px)`;
}

// ---------- プロジェクト ----------
async function loadProjects() {
  const { projects } = await api<{ projects: ProjectItem[] }>("/api/projects");
  const sel = $("projectFilter");
  sel.innerHTML = `<option value="">All projects</option>`;
  for (const p of projects) {
    const o = document.createElement("option");
    o.value = p.id;
    const label = p.worktree || p.id;
    o.dataset.label = label;
    o.textContent = `${label} (${p.sessionCount})`;
    sel.appendChild(o);
  }
}

// ---------- セッション一覧 ----------
// 非同期の競合対策: 連打・入力中の古いレスポンスが新しい表示を上書きしないよう世代管理する
let sessionSeq = 0;
let detailSeq = 0;
let searchSeq = 0;

// 一覧の表示条件（ページ・絞り込み・並び順）が変わったら先頭から見せる。
// 同じ条件での Reload では位置を保つ。Timeline からの日別絞り込みは一覧が非表示の
// まま読み込まれ、その間は scrollTop を変えられないため、タブを開いた時に戻す
let listQuery = "";
let listScrollStale = false;
function resetListScroll(): void {
  if (!listScrollStale || state.tab !== "sessions") return;
  $("sessionList").scrollTop = 0;
  listScrollStale = false;
}

async function loadSessions() {
  const my = ++sessionSeq;
  const params = new URLSearchParams({
    limit: String(state.limit),
    offset: String(state.offset),
    q: state.q,
    project: state.project,
    sort: state.sort,
  });
  if (state.timelineDay) {
    const start = new Date(`${state.timelineDay}T00:00:00`).getTime();
    const end = new Date(`${state.timelineDay}T23:59:59.999`).getTime();
    params.set("from", String(start));
    params.set("to", String(end));
    // from/to は、その日に作成したか発言があるセッションに絞る（getTimeline と同じ基準）。
    // 並びと日付表示は作成日に揃える。更新順のままだと、一覧の先頭に別日の更新日時が並ぶ
    params.set("sort", "created");
  }
  let data: { sessions: SessionItem[]; total: number; home?: string };
  try {
    data = await api<{
      sessions: SessionItem[];
      total: number;
      home?: string;
    }>(`/api/sessions?${params}`);
  } catch (e) {
    if (my !== sessionSeq) return;
    $("sessionList").innerHTML =
      `<p>Failed to load sessions: ${esc(e instanceof Error ? e.message : String(e))}</p>`;
    $("sessionCount").textContent = "";
    $("pageInfo").textContent = "";
    $button("prevPage").disabled = true;
    $button("nextPage").disabled = true;
    return;
  }
  if (my !== sessionSeq) return;
  state.sessions = data.sessions;
  state.total = data.total;
  if (data.home) state.home = data.home;
  renderSessionList();
  if (params.toString() !== listQuery) {
    listQuery = params.toString();
    listScrollStale = true;
  }
  resetListScroll();
}

// 一覧の件数・ページ情報・ページボタン（データ更新時 = renderSessionList のみから呼ぶ）
function updateSessionMeta(): void {
  $("sessionCount").textContent =
    `${fmtCount(state.total)} sessions${state.timelineDay ? ` (${fmtDayWithWeekday(state.timelineDay)})` : ""}`;
  $("pageInfo").textContent =
    state.total === 0
      ? `0 / 0`
      : `${fmtCount(state.offset + 1)}–${fmtCount(Math.min(state.offset + state.limit, state.total))} / ${fmtCount(state.total)}`;
  $button("prevPage").disabled = state.offset <= 0;
  $button("nextPage").disabled = state.offset + state.limit >= state.total;
}

// 選択の付け替えは .selected の class 操作だけで済むため、50件ぶんの DOM を
// 再生成しない（innerHTML 全書き換えはデータ更新時だけ行う）
function syncSelection(): void {
  const items = $("sessionList").querySelectorAll(".session-item");
  for (const el of items) {
    if (!(el instanceof HTMLElement)) continue;
    const selected = el.dataset.sessionId === state.selectedId;
    el.classList.toggle("selected", selected);
  }
}

function renderSessionList() {
  const el = $("sessionList");
  el.innerHTML = "";
  updateSessionMeta();
  for (const s of state.sessions) {
    const b = document.createElement("button");
    b.className = `session-item${s.id === state.selectedId ? " selected" : ""}`;
    b.dataset.sessionId = s.id;
    // <button> の content model は phrasing content のみのため div は使わない
    b.innerHTML = `
      <span class="msg-badge" title="${fmtExact(s.messageCount)} messages"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 3.5h11v6.5H8.2L5 12.5v-2.5H2.5z" /></svg>${fmtCount(s.messageCount)}</span>
      <span class="title">${esc(s.title || "(Untitled)")}</span>
      <span class="meta">${esc(shortenHome(s.directory || "", state.home))} · ${state.timelineDay ? `Created ${fmtTime(s.time_created)}` : fmtTime(s.time_updated)}</span>
      ${s.preview ? `<span class="preview">${esc(s.preview.slice(0, 160))}</span>` : ""}`;
    b.addEventListener("click", () => selectSession(s.id));
    el.appendChild(b);
  }
  if (!state.sessions.length)
    el.innerHTML = `<p class="muted">No sessions found.</p>`;
}

async function selectSession(
  id: string,
  highlight = "",
  target?: SessionTarget,
): Promise<void> {
  state.selectedId = id;
  state.highlight = highlight;
  syncSelection();
  const my = ++detailSeq;
  const el = $("sessionDetail");
  el.innerHTML = `<p class="muted">Loading…</p>`;
  // ロード中に旧アンカーを残さない（buildNav が走る前にカウンターごとリセットし、
  // navUp/navDown が detached な旧要素から座標を計算しないようにする）
  navAnchors = [];
  navPos = 0;
  navOffsets = null;
  updateNav();
  try {
    const data = await api<SessionDetail>(
      `/api/session/${encodeURIComponent(id)}`,
    );
    if (my !== detailSeq) return;
    el.innerHTML = renderDetail(data, searchTerms());
  } catch (e) {
    if (my !== detailSeq) return;
    el.innerHTML = `<p>Failed to load: ${esc(e instanceof Error ? e.message : String(e))}</p>`;
  }
  buildNav();
  if (target?.partId || target?.messageId) {
    scrollToSessionTarget(target);
    // 検索タブから遷移すると #tab-search が display:none になり、フォーカスが
    // body へ落ちてキーボード操作の起点を失うため、読み込まれた詳細へ移す。
    // 一覧クリック時にまで奪うと Shift+Tab が「押した項目の直前」に戻れず
    // 一覧末尾へ飛ぶので、ジャンプ時のみ行う
    el.focus({ preventScroll: true });
  } else {
    el.scrollTop = 0;
  }
}

function findByDataAttr(
  container: HTMLElement,
  attr: string,
  value: string,
): HTMLElement | null {
  // ID に記号が混ざっても壊れないようセレクター補間せず総当たりで照合する
  const els = container.querySelectorAll(`[${attr}]`);
  for (const el of els) {
    if (el.getAttribute(attr) === value) return el as HTMLElement;
  }
  return null;
}

function scrollToSessionTarget(target: SessionTarget): void {
  const container = $("sessionDetail");
  const partId = target.partId || "";
  const messageId = target.messageId || "";
  const found =
    (partId ? findByDataAttr(container, "data-part-id", partId) : null) ||
    (messageId
      ? findByDataAttr(container, "data-message-id", messageId)
      : null);
  if (!found) {
    container.scrollTop = 0;
    return;
  }
  // 閉じた <details>（作業ログ・ツール詳細・回答なしメッセージ）内は
  // 測定前に全て開く。対象自身が <details> の場合も含む
  if (found instanceof HTMLDetailsElement && !found.open) found.open = true;
  let ancestor = found.parentElement;
  while (ancestor && ancestor !== container) {
    if (ancestor instanceof HTMLDetailsElement && !ancestor.open) {
      ancestor.open = true;
    }
    ancestor = ancestor.parentElement;
  }
  const anchorMsg = found.closest(".msg") as HTMLElement | null;
  if (anchorMsg) {
    const idx = navAnchors.indexOf(anchorMsg);
    if (idx >= 0) {
      navPos = idx;
      updateNav();
    }
  }
  const top =
    found.getBoundingClientRect().top -
    container.getBoundingClientRect().top +
    container.scrollTop -
    12;
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  container.scrollTo({
    top: Math.max(0, top),
    behavior: reduce ? "auto" : "smooth",
  });
  found.classList.add("hit-flash");
  window.setTimeout(() => found.classList.remove("hit-flash"), 2400);
  requestNavSync();
}

function renderDetail(
  { session, messages }: SessionDetail,
  terms: string[],
): string {
  const text = modelText(session.model);
  const cost = Number(session.cost || 0);
  const tokIn = Number(session.tokens_input || 0);
  const tokOut = Number(session.tokens_output || 0);
  const tokReason = Number(session.tokens_reasoning || 0);
  const chips = [
    text
      ? `<span class="chip model" title="${esc(text)}"><span class="chip-label">Model</span>${esc(text)}</span>`
      : "",
    session.agent
      ? `<span class="chip"><span class="chip-label">Agent</span>${esc(session.agent)}</span>`
      : "",
    `<span class="chip cost" title="Exact: $${cost}"><span class="chip-label">Cost</span>${esc(fmtCost(cost))}</span>`,
    `<span class="chip" title="Input ${tokIn.toLocaleString("en-US")} / Output ${tokOut.toLocaleString("en-US")} / Reasoning ${tokReason.toLocaleString("en-US")}"><span class="chip-label">Tokens</span>${esc(fmtCount(tokIn + tokOut + tokReason))}</span>`,
    `<span class="chip" title="${fmtExact(messages.length)}"><span class="chip-label">Messages</span>${fmtCount(messages.length)}</span>`,
  ].join("");
  const head = `
    <h2>${esc(session.title || "(Untitled)")}</h2>
    <div class="chips">${chips}</div>
    <div class="muted sub-line">${esc(shortenHome(session.directory || "", state.home))} · ${esc(fmtRange(session.time_created, session.time_updated))}</div>`;
  const body = renderTurns(messages, terms);
  return head + body;
}

// ---------- ターン区切り＋回答抽出（Phase 1） ----------
// 1往復（User発言→次のUser発言まで）を .turn で囲み、左ボーダーで区切る。
// assistantメッセージ内では text を「回答カード」として先頭に抜き出し、
// tool/reasoning/patch 等は1つの「作業ログ」detailsにまとめる（回答が埋もれない）。
// 作業ログは閉状態で描画し、巨大セッションの描画コストを増やさない。
function groupIntoTurns(messages: ApiMessage[]): ApiMessage[][] {
  const turns: ApiMessage[][] = [];
  for (const m of messages) {
    if (m.role === "user" || turns.length === 0) turns.push([m]);
    else turns[turns.length - 1].push(m);
  }
  // どの経路でも1件以上を積んでから turn を作るため、長さでの絞り込みは不要
  return turns;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function worklogSummaryText(workParts: ApiPart[]): string {
  const names: string[] = [];
  for (const p of workParts) {
    if (p.type === "tool") names.push(String(p.tool || "tool"));
    else if (p.type === "reasoning") names.push("reasoning");
    else names.push(String(p.type || "part"));
  }
  const uniq = [...new Set(names)].slice(0, 5);
  const tools = uniq.length ? ` — ${uniq.join(", ")}` : "";
  return `Working log · ${plural(workParts.length, "step")}${tools}`;
}

function renderTurns(messages: ApiMessage[], terms: string[]): string {
  const turns = groupIntoTurns(messages);
  let turnNo = 0;
  return turns
    .map((turn) => {
      const isOpening = turn[0]?.role !== "user";
      if (!isOpening) turnNo += 1;
      const html = turn
        .map((m) => renderMessage(m, terms))
        .filter(Boolean)
        .join("");
      if (!html) return "";
      const userCount = turn.filter((m) => m.role === "user").length;
      let answers = 0;
      let steps = 0;
      for (const m of turn) {
        if (m.role !== "assistant") continue;
        for (const p of m.parts) {
          if (p.type === "text") {
            if ((p.text || "").trim()) answers += 1;
          } else if (p.type !== "step-start" && p.type !== "step-finish") {
            steps += 1;
          }
        }
      }
      const meta: string[] = [];
      if (userCount > 0) meta.push(plural(userCount, "question"));
      if (answers > 0) meta.push(plural(answers, "answer"));
      if (steps > 0) meta.push(plural(steps, "step"));
      return `<section class="turn${isOpening ? " opening" : ""}">
      <div class="turn-head"><span class="turn-label">${isOpening ? "Opening" : `Turn ${turnNo}`}</span>
      ${meta.length ? `<span class="turn-meta">${esc(meta.join(" · "))}</span>` : ""}</div>
      ${html}</section>`;
    })
    .join("");
}

// message.data.tokens は {input, output, reasoning, cache} 形状で total キーは無い。
function msgHeadInner(m: ApiMessage): string {
  const tokTotal = tokensTotal(m.tokens);
  return `<span class="role ${esc(m.role)}">${esc(m.role)}</span>
      <span class="time">${fmtTime(m.time_created)}</span>
      ${tokTotal > 0 ? `<span class="time">tok ${tokTotal.toLocaleString("en-US")}</span>` : ""}`;
}

function renderMessage(m: ApiMessage, terms: string[]): string {
  const head = `<div class="msg-head">${msgHeadInner(m)}</div>`;
  if (m.role === "assistant") {
    const answerHtml = m.parts
      .filter((p) => p.type === "text" && (p.text || "").trim())
      .map((p) => renderAnswerPart(p, terms))
      .filter(Boolean)
      .join("");
    const workParts = m.parts.filter((p) => {
      if (
        p.type === "text" ||
        p.type === "step-start" ||
        p.type === "step-finish"
      )
        return false;
      if (p.type === "reasoning" && !(p.text || "").trim()) return false;
      return true;
    });
    const workHtml = workParts
      .map((p) => renderWorkPart(p, terms))
      .filter(Boolean)
      .join("");
    const errorHtml = renderMessageError(m.error);
    if (!answerHtml && !workHtml && !errorHtml) return "";
    // 回答なし（作業のみ）のメッセージは行数を食うため、
    // msg-headと作業ログ概要を1行に合体させ、その行自体を開閉スイッチにする。
    // エラーで終わったものは、閉じたままでも理由が見えるよう通常の形で描画する
    if (!answerHtml && !errorHtml) {
      return `<details class="msg work-only" data-message-id="${esc(m.id)}"><summary class="msg-head">${msgHeadInner(m)}
      <span class="work-summary">${esc(worklogSummaryText(workParts))}</span></summary><div class="worklog-body">${workHtml}</div></details>`;
    }
    const worklog = workHtml
      ? `<details class="part worklog"><summary>${esc(worklogSummaryText(workParts))}</summary><div class="worklog-body">${workHtml}</div></details>`
      : "";
    return `<div class="msg" data-message-id="${esc(m.id)}">${head}${answerHtml}${errorHtml}${worklog}</div>`;
  }
  if (m.role === "user") {
    const parts = m.parts
      .map((p) => renderPart(p, terms, m.role))
      .filter(Boolean)
      .join("");
    if (!parts) return "";
    return `<div class="msg user-msg" data-message-id="${esc(m.id)}">${head}${parts}</div>`;
  }
  // assistant / user は上で返している。残り（system 等の未知ロール）は
  // パーツ列をそのまま並べる
  const parts = m.parts
    .map((p) => renderPart(p, terms, m.role))
    .filter(Boolean)
    .join("");
  if (!parts) return "";
  return `<div class="msg" data-message-id="${esc(m.id)}">${head}${parts}</div>`;
}

// 応答がエラーで終わった理由。パーツではないため data-part-id は持たない
function renderMessageError(error: ApiMessage["error"]): string {
  if (!error) return "";
  const body = error.message
    ? `<div class="part-body">${esc(error.message)}${truncationNote(error)}</div>`
    : "";
  return `<div class="part msg-error"><div class="part-head error-head">Error${error.name ? `<span class="error-name">${esc(error.name)}</span>` : ""}</div>${body}</div>`;
}

// caps で切られた本文の末尾に付ける注記
function truncationNote(p: {
  truncated?: boolean;
  fullLength?: number;
}): string {
  if (!p.truncated) return "";
  return `<div class="muted">… (${Number(p.fullLength || 0).toLocaleString("en-US")} chars total, truncated)</div>`;
}

function renderAnswerPart(p: ApiPart, terms: string[]): string {
  return `<div class="part answer" data-part-id="${esc(p.id)}"><div class="part-head answer-head">Answer</div><div class="part-body prose">${renderProse(p.text || "", terms)}${truncationNote(p)}</div></div>`;
}

function renderPart(p: ApiPart, terms: string[], role = "unknown"): string {
  if (p.type === "step-start" || p.type === "step-finish") return "";
  if (p.type === "text" || p.type === "reasoning") {
    if (p.type === "reasoning") {
      return renderWorkPart(p, terms);
    }
    if (role === "assistant") return renderAnswerPart(p, terms);
    if (!(p.text || "").trim() && !p.truncated) return "";
    return `<div class="part question" data-part-id="${esc(p.id)}"><div class="part-body prose">${renderProse(p.text || "", terms)}${truncationNote(p)}</div></div>`;
  }
  return renderWorkPart(p, terms);
}

function renderWorkPart(p: ApiPart, terms: string[]): string {
  if (p.type === "reasoning") {
    if (!(p.text || "").trim()) return "";
    return `<details class="part work-item" data-part-id="${esc(p.id)}"><summary>Reasoning (click to expand)</summary><div class="part-body prose">${renderProse(p.text || "", terms)}${truncationNote(p)}</div></details>`;
  }
  if (p.type === "tool") {
    const label =
      `${esc(p.tool)} ${esc(p.title || "")} ${esc(p.status || "")}`.trim();
    const errorHtml = p.error
      ? `<div class="part-head error-head">Error${p.errorTruncated ? ` (showing part of ${Number(p.errorFullLength || 0).toLocaleString("en-US")} chars)` : ""}</div><div class="part-body lazy-hl" data-lang="plaintext">${esc(p.error)}</div>`
      : "";
    // 失敗したツールは出力を持たないことが多い。空の Output 欄は出さない
    const outputHtml =
      p.error && !p.output
        ? ""
        : `<div class="part-head">Output${p.outputTruncated ? ` (showing part of ${Number(p.outputFullLength || 0).toLocaleString("en-US")} chars)` : ""}</div><div class="part-body lazy-hl" data-lang="${esc(toolOutputLang(p))}">${esc((p.output || "").slice(0, 8000))}</div>`;
    // 巨大セッション対策: ツール詳細は閉じた状態で描画し、ハイライトも
    // details を開いた時に遅延実行する（全ツール出力を一括で highlight.js に
    // 通すと数秒かかる）。lazy-hl の textContent を hydrate 時に渡す
    return `<details class="part work-item" data-part-id="${esc(p.id)}"><summary>🔧 ${label}</summary>
      <div class="part-head">Input${p.inputTruncated ? " (truncated)" : ""}</div><div class="part-body lazy-hl" data-lang="json">${esc(prettyJson(p.input || ""))}</div>
      ${errorHtml}${outputHtml}
    </details>`;
  }
  if (p.type === "subtask") {
    const desc = (p.description || "").trim() || "subtask";
    const model = modelText(p.model);
    const byline = [
      p.agent ? `agent ${p.agent}` : "",
      p.command ? `/${p.command}` : "",
      model,
    ]
      .filter(Boolean)
      .join(" · ");
    const promptHtml = (p.prompt || "").trim()
      ? renderProse(p.prompt || "", terms)
      : `<span class="muted">(no prompt)</span>`;
    // /review・/init 等の指示文は長大なため閉状態で描画する（tool と同様）
    return `<details class="part work-item" data-part-id="${esc(p.id)}"><summary>🧩 subtask: ${esc(desc)}${byline ? ` (${esc(byline)})` : ""}</summary>
      <div class="part-head">Prompt${p.promptTruncated ? ` (showing part of ${Number(p.promptFullLength || 0).toLocaleString("en-US")} chars)` : ""}</div><div class="part-body prose">${promptHtml}</div>
    </details>`;
  }
  if (p.type === "patch") {
    return `<div class="part work-item" data-part-id="${esc(p.id)}"><div class="part-head">patch</div><div class="part-body">${esc((p.files || []).join("\n"))}</div></div>`;
  }
  if (p.type === "file") {
    const mime = p.mime ? ` <span class="muted">(${esc(p.mime)})</span>` : "";
    return `<div class="part work-item" data-part-id="${esc(p.id)}"><div class="part-body">📎 ${esc(p.filename || "(unnamed file)")}${mime}</div></div>`;
  }
  if (p.type === "compaction")
    return `<div class="part work-item" data-part-id="${esc(p.id)}"><div class="part-head">compaction</div></div>`;
  return `<div class="part work-item" data-part-id="${esc(p.id)}"><div class="part-head">${esc(p.type)}</div><div class="part-body">${esc(p.rawText || "")}</div></div>`;
}

// 遅延ハイライト: details を開いた時に対象の .lazy-hl だけ highlight.js へ通す。
// 初期表示はエスケープ済みプレーンテキストを置いておく（表示崩れは色だけの差）。
// 検索語の <mark> はハイライト後に通常と同じ手順で付与する
// root は開いた <details> 自身。子 <details> 内の .lazy-hl は対象外にする
// （開いた分だけハイライトする方針。子 details は自身の toggle でその都度 hydrate される）
function hydrateLazyHighlights(root: HTMLDetailsElement): void {
  const blocks = root.querySelectorAll<HTMLElement>(".lazy-hl");
  if (!blocks.length) return;
  const terms = searchTerms();
  for (const el of blocks) {
    if (el.closest("details") !== root) continue;
    const lang = el.dataset.lang || "plaintext";
    el.innerHTML = markTermsHtml(
      highlightTokens(el.textContent || "", lang),
      terms,
    );
    el.classList.remove("lazy-hl");
    delete el.dataset.lang;
  }
}

$("prevPage").addEventListener("click", () => {
  state.offset = Math.max(0, state.offset - state.limit);
  loadSessions();
});
$("nextPage").addEventListener("click", () => {
  if (state.offset + state.limit < state.total) state.offset += state.limit;
  loadSessions();
});
// プロジェクトは一覧・検索・タイムラインで共有する。検索のページ位置も戻さないと、
// 件数が減ったときに存在しないページを要求して「No results found.」になる
function setProject(project: string): void {
  state.project = project;
  state.offset = 0;
  state.searchOffset = 0;
  $select("projectFilter").value = project;
  renderProjectScope();
}
// 選択欄は Sessions にしか無いため、Search と Timeline には絞り込み中であることを
// 示し、その場で解除できるボタンを出す（黙って絞ると、他プロジェクトに無いと誤解する）
function renderProjectScope(): void {
  const label =
    [...$select("projectFilter").options].find((o) => o.value === state.project)
      ?.dataset.label ?? state.project;
  document
    .querySelectorAll<HTMLButtonElement>(".project-scope")
    .forEach((b) => {
      b.hidden = !state.project;
      b.title = `${label}\nClick to show all projects`;
      b.innerHTML = `<span class="project-scope-name">Project: ${esc(shortenHome(label, state.home))}</span><span aria-hidden="true">✕</span>`;
      b.setAttribute("aria-label", `Project: ${label}. Show all projects`);
    });
}
document.querySelectorAll(".project-scope").forEach((b) => {
  b.addEventListener("click", () => {
    setProject("");
    // ボタンが消えてフォーカスを失うため、表示中のタブへ移す
    $(`tabBtn-${state.tab}`).focus();
    loadSessions();
    if (state.tab === "search") loadSearch();
    if (state.tab === "timeline") loadTimeline();
  });
});
$("projectFilter").addEventListener("change", () => {
  setProject($select("projectFilter").value);
  loadSessions();
});
$("sortSelect").addEventListener("change", () => {
  state.sort = $select("sortSelect").value;
  state.offset = 0;
  loadSessions();
});
let sessionFilterTimer: ReturnType<typeof setTimeout> | undefined;
$("sessionFilter").addEventListener("input", () => {
  clearTimeout(sessionFilterTimer);
  sessionFilterTimer = setTimeout(() => {
    state.q = $input("sessionFilter").value.trim();
    state.offset = 0;
    loadSessions();
  }, 300);
});
// DB からの手動リロード（引っ張り更新の代わり）。ページ全体はリロードしない
$("reloadBtn").addEventListener("click", async () => {
  const btn = $button("reloadBtn");
  btn.disabled = true;
  try {
    statsCache = null;
    searchShown = "";
    await loadProjects();
    // loadProjects が option を作り直すため、選択中のプロジェクトを復元する
    const sel = $select("projectFilter");
    sel.value = state.project;
    if (sel.value !== state.project) setProject("");
    state.offset = 0;
    await loadSessions();
  } catch (e) {
    // 失敗の主因は loadProjects（loadSessions は内部で catch する）。ここで握らないと
    // unhandled rejection として黙殺され、ユーザーには何も表示されない（初期化時表示と対称化）
    $("sessionList").innerHTML = `<p>Failed to reload: ${esc(
      e instanceof Error ? e.message : String(e),
    )}</p>`;
    $("sessionCount").textContent = "";
    $("pageInfo").textContent = "";
    $button("prevPage").disabled = true;
    $button("nextPage").disabled = true;
  } finally {
    btn.disabled = false;
  }
});

// ---------- 全文検索 ----------
// 描画済み（取得中を含む）の検索条件。全文検索は同期 API の全走査なので、結果を開いて
// タブを戻っただけでは再検索しない。Sessions の Reload と検索の失敗で破棄する
let searchShown = "";
let searchScrollY = 0;
function searchParams(): string {
  return new URLSearchParams({
    q: state.searchQ,
    limit: "50",
    offset: String(state.searchOffset),
    project: state.project,
  }).toString();
}
function showSearch(): void {
  if (searchShown && searchShown === searchParams()) {
    window.scrollTo(0, searchScrollY);
    return;
  }
  loadSearch();
}
async function runSearch() {
  const q = $input("searchInput").value.trim();
  state.searchQ = q;
  state.searchOffset = 0;
  await loadSearch();
}
async function loadSearch() {
  const my = ++searchSeq;
  const box = $("searchResults");
  if (!state.searchQ) {
    searchShown = "";
    box.innerHTML = `<p class="muted">Enter keywords to search.</p>`;
    $("searchCount").textContent = "";
    $("searchCount").title = "";
    $("searchPageInfo").textContent = "";
    $button("searchPrev").disabled = true;
    $button("searchNext").disabled = true;
    return;
  }
  box.innerHTML = `<p class="muted">Searching…</p>`;
  const params = searchParams();
  searchShown = params;
  let data: { hits: SearchHit[]; total: number; home?: string };
  try {
    data = await api<{ hits: SearchHit[]; total: number; home?: string }>(
      `/api/search?${params}`,
    );
  } catch (e) {
    if (my !== searchSeq) return;
    searchShown = "";
    box.innerHTML = `<p>Search failed: ${esc(e instanceof Error ? e.message : String(e))}</p>`;
    $("searchCount").textContent = "";
    $("searchCount").title = "";
    $("searchPageInfo").textContent = "";
    $button("searchPrev").disabled = true;
    $button("searchNext").disabled = true;
    return;
  }
  if (my !== searchSeq) return;
  state.searchTotal = data.total;
  if (data.home) state.home = data.home;
  $("searchCount").textContent = `${fmtCount(data.total)} results`;
  $("searchCount").title = fmtExact(data.total);
  $("searchPageInfo").textContent =
    data.total === 0
      ? `0 / 0`
      : `${fmtCount(state.searchOffset + 1)}–${fmtCount(Math.min(state.searchOffset + 50, data.total))} / ${fmtCount(data.total)}`;
  $button("searchPrev").disabled = state.searchOffset <= 0;
  $button("searchNext").disabled = state.searchOffset + 50 >= data.total;
  box.innerHTML = "";
  const terms = normalizeTerms(state.searchQ);
  for (const h of data.hits) {
    const d = document.createElement("div");
    d.className = "hit";
    d.tabIndex = 0;
    d.setAttribute("role", "button");
    const hitRole = typeof h.role === "string" && h.role ? h.role : "unknown";
    const hitRoleClass =
      hitRole === "user" || hitRole === "assistant" ? ` ${hitRole}` : "";
    d.innerHTML = `
      <div class="hit-head"><span class="role${hitRoleClass}">${esc(hitRole)}</span><strong>${esc(h.session_title || "(Untitled)")}</strong>
      <span class="muted">[${esc(h.part_type)}${h.tool ? `:${esc(h.tool)}` : ""}] ${fmtTime(h.time_created)}</span></div>
      <div class="muted">${esc(shortenHome(h.directory || "", state.home))}</div>
      <div class="snippet">${markPlainTextHtml(h.snippet || "", terms)}</div>`;
    const openHit = async () => {
      switchTab("sessions");
      await selectSession(h.session_id, state.searchQ, {
        messageId: h.message_id,
        partId: h.part_id,
      });
    };
    d.addEventListener("click", openHit);
    d.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openHit();
      }
    });
    box.appendChild(d);
  }
  if (!data.hits.length)
    box.innerHTML = `<p class="muted">No results found.</p>`;
}
$("searchBtn").addEventListener("click", runSearch);
$("searchInput").addEventListener("keydown", (e) => {
  // 日本語入力の変換確定の Enter では検索しない。Safari は確定の keydown を
  // compositionend の後に isComposing=false で送るため、keyCode 229 でも判定する
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter") runSearch();
});
$("searchPrev").addEventListener("click", () => {
  state.searchOffset = Math.max(0, state.searchOffset - 50);
  loadSearch();
});
$("searchNext").addEventListener("click", () => {
  if (state.searchOffset + 50 < state.searchTotal) state.searchOffset += 50;
  loadSearch();
});
// ---------- タイムライン ----------
// 非同期の競合対策: 世代が古い応答（先行したタブ切替・別 project の要求）が
// 新しい描画を上書きしないよう世代管理する
let timelineSeq = 0;
async function loadTimeline() {
  const my = ++timelineSeq;
  const el = $("timeline");
  el.innerHTML = `<p class="muted">Loading…</p>`;
  const params = new URLSearchParams({ project: state.project });
  let days: TimelineDay[];
  try {
    ({ days } = await api<{ days: TimelineDay[] }>(`/api/timeline?${params}`));
  } catch (e) {
    if (my !== timelineSeq) return;
    el.innerHTML = `<p>Failed to load timeline: ${esc(e instanceof Error ? e.message : String(e))}</p>`;
    return;
  }
  if (my !== timelineSeq) return;
  el.innerHTML = "";
  if (!days.length) {
    el.innerHTML = `<p class="muted">No data.</p>`;
    return;
  }
  const maxMsg = Math.max(...days.map((d) => d.messages), 1);
  for (const d of days) {
    const row = document.createElement("div");
    row.className = `day-row${state.timelineDay === d.date ? " selected" : ""}`;
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute(
      "aria-pressed",
      state.timelineDay === d.date ? "true" : "false",
    );
    const pct = Math.round((d.messages / maxMsg) * 100);
    const sessionsExact = fmtExact(d.sessions);
    const messagesExact = fmtExact(d.messages);
    row.innerHTML = `<div><strong>${esc(fmtDayWithWeekday(d.date))}</strong></div>
      <div class="bar"><div style="width:${pct}%"></div></div>
      <div class="muted" title="${sessionsExact} sessions · ${messagesExact} messages">${fmtCount(d.sessions)} sessions · ${fmtCount(d.messages)} messages · ${esc(fmtCost(d.cost || 0))}</div>`;
    row.title = (d.titles || []).join(" / ");
    const toggleDay = async () => {
      state.timelineDay = state.timelineDay === d.date ? "" : d.date;
      state.offset = 0;
      await loadSessions();
      loadTimeline();
      if (state.timelineDay) switchTab("sessions");
    };
    row.addEventListener("click", toggleDay);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleDay();
      }
    });
    el.appendChild(row);
  }
}
$("timelineClear").addEventListener("click", async () => {
  state.timelineDay = "";
  state.offset = 0;
  await loadSessions();
  loadTimeline();
});

// ---------- やり取りナビ（User発言 ⇄ AI最終回答の往復移動） ----------
let navAnchors: HTMLElement[] = [];
let navPos = 0;
// アンカー位置（コンテナ内容座標）のキャッシュ。スクロール毎に全アンカーの
// getBoundingClientRect を呼ぶと巨大セッションでフレーム落ちするため、
// レイアウトが変わる操作（details 開閉・リサイズ・フォント確定）で無効化し、
// 次回スクロール時に一度だけ測り直す
let navOffsets: number[] | null = null;
// ナビのボタンで移動中の着地点。スムーズスクロールの途中で位置から番号を求めると、
// まだ通過していない移動先より前の番号に戻るため、着くまで同期を止める。
// until は、着地できないまま同期が止まり続けるのを防ぐ期限
let navMove: { top: number; until: number } | null = null;
const NAV_MOVE_MAX_MS = 1500;

function buildNav(): void {
  navAnchors = [];
  navPos = 0;
  navMove = null;
  navOffsets = null;
  const msgs = [...$("sessionDetail").querySelectorAll(".msg")];
  const isUser = (m: Element): boolean =>
    m.querySelector(".role")?.classList.contains("user") ?? false;
  let i = msgs.findIndex(isUser);
  while (i >= 0 && i < msgs.length) {
    navAnchors.push(msgs[i] as HTMLElement);
    let j = i + 1;
    while (j < msgs.length && !isUser(msgs[j])) j += 1;
    if (j - 1 > i) navAnchors.push(msgs[j - 1] as HTMLElement);
    i = j;
  }
  updateNav();
}

// 内容座標 = el の上端 - (コンテナ上端 - scrollTop)。スクロールしても不変
function ensureNavOffsets(container: HTMLElement): number[] {
  if (!navOffsets) {
    const origin = container.getBoundingClientRect().top - container.scrollTop;
    navOffsets = navAnchors.map(
      (el) => el.getBoundingClientRect().top - origin,
    );
  }
  return navOffsets;
}

function updateNav(): void {
  $button("navUp").disabled = navAnchors.length === 0 || navPos <= 0;
  $button("navDown").disabled =
    navAnchors.length === 0 || navPos >= navAnchors.length - 1;
  $("navPos").textContent = navAnchors.length
    ? `${navPos + 1} / ${navAnchors.length}`
    : "";
}

function moveNav(dir: 1 | -1): void {
  if (!navAnchors.length) return;
  navPos = Math.min(navAnchors.length - 1, Math.max(0, navPos + dir));
  const container = $("sessionDetail");
  const el = navAnchors[navPos];
  const offset =
    el.getBoundingClientRect().top -
    container.getBoundingClientRect().top +
    container.scrollTop;
  const top = navLanding(offset, maxScrollTop(container));
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  container.scrollTo({ top, behavior: reduce ? "auto" : "smooth" });
  navMove = isAtLanding(container.scrollTop, top)
    ? null
    : { top, until: performance.now() + NAV_MOVE_MAX_MS };
  updateNav();
}
$("navUp").addEventListener("click", () => moveNav(-1));
$("navDown").addEventListener("click", () => moveNav(1));

function maxScrollTop(container: HTMLElement): number {
  return container.scrollHeight - container.clientHeight;
}
// 移動中に利用者が自分でスクロールし始めたら、その位置に従う
for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) {
  $("sessionDetail").addEventListener(
    type,
    () => {
      navMove = null;
    },
    { passive: true },
  );
}

// 手動スクロールにカウンターを追従させる（スクロールスパイ）。
// moveNav の着地点（上端 -12px）より少し余裕を持たせ、上端付近の往復でちらつかないよう 80px とする
const NAV_SYNC_OFFSET = 80;
let navSyncQueued = false;
function syncNavFromScroll(): void {
  if (navAnchors.length === 0) return;
  const container = $("sessionDetail");
  if (navMove) {
    const arrived = isAtLanding(container.scrollTop, navMove.top);
    if (!arrived && performance.now() < navMove.until) return;
    navMove = null;
  }
  const offsets = ensureNavOffsets(container);
  // 今の番号の着地点にいる間は動かさない。末尾の短い発言は上端まで届かず、
  // 位置だけで判定すると手前の番号に戻る
  const landing = navLanding(offsets[navPos], maxScrollTop(container));
  if (isAtLanding(container.scrollTop, landing)) return;
  const idx = resolveNavIndex(offsets, container.scrollTop + NAV_SYNC_OFFSET);
  if (idx !== navPos) {
    navPos = idx;
    updateNav();
  }
}
function requestNavSync(): void {
  if (navSyncQueued) return;
  navSyncQueued = true;
  requestAnimationFrame(() => {
    navSyncQueued = false;
    syncNavFromScroll();
  });
}
$("sessionDetail").addEventListener("scroll", requestNavSync, {
  passive: true,
});
// <details> の開閉でアンカー位置がずれるため、レイアウト確定後に再同期する。
// 併せて開いた詳細の中の遅延ハイライトを実行する
$("sessionDetail").addEventListener(
  "toggle",
  (e) => {
    if (e.target instanceof HTMLDetailsElement && e.target.open) {
      hydrateLazyHighlights(e.target);
    }
    navOffsets = null;
    requestNavSync();
  },
  true,
);
window.addEventListener("resize", () => {
  navOffsets = null;
  requestNavSync();
});

// ---------- 統計 ----------
// 非同期の競合対策: タブ連打で古いレスポンスが新しい表示を上書きしないよう世代管理する
let statsSeq = 0;
interface StatsData {
  sessionCount: number;
  messageCount: number;
  partCount: number;
  tokens: { cost: number; ti: number; tout: number };
  perProject: PerProjectRow[];
  perModel: PerModelRow[];
  toolUsage: ToolUsageRow[];
}
// 集計は巨大 DB だと数百 ms かかるため、同一ページ表示中は再取得しない。
// Sessions タブの Reload ボタンで破棄する（次回の Stats 表示で取り直す）
let statsCache: StatsData | null = null;

async function loadStats(): Promise<void> {
  const my = ++statsSeq;
  if (statsCache) {
    renderStats(statsCache);
    return;
  }
  // 初回は待たされるため、不確定進捗バーを即座に出してから取得する
  $("statsCards").innerHTML = `
    <div class="loadbar" role="progressbar" aria-label="Loading stats"><div></div></div>
    <p class="muted">Loading stats…</p>`;
  let s: StatsData;
  try {
    s = await api<StatsData>(`/api/stats`);
  } catch (e) {
    if (my !== statsSeq) return;
    $("statsCards").innerHTML =
      `<p>Failed to load stats: ${esc(e instanceof Error ? e.message : String(e))}</p>`;
    return;
  }
  if (my !== statsSeq) return;
  statsCache = s;
  renderStats(s);
}

function renderStats(s: StatsData): void {
  $("statsCards").innerHTML = `
    <div class="card" title="${fmtExact(s.sessionCount)}"><div class="muted">Sessions</div><div class="num">${fmtCount(s.sessionCount)}</div></div>
    <div class="card" title="${fmtExact(s.messageCount)}"><div class="muted">Messages</div><div class="num">${fmtCount(s.messageCount)}</div></div>
    <div class="card" title="${fmtExact(s.partCount)}"><div class="muted">Parts</div><div class="num">${fmtCount(s.partCount)}</div></div>
    <div class="card" title="${esc(fmtCost(s.tokens.cost || 0))}"><div class="muted">Total cost</div><div class="num">${esc(fmtCost(s.tokens.cost || 0))}</div></div>
    <div class="card" title="${fmtExact(s.tokens.ti)}"><div class="muted">Input tokens</div><div class="num">${fmtCount(s.tokens.ti)}</div></div>
    <div class="card" title="${fmtExact(s.tokens.tout)}"><div class="muted">Output tokens</div><div class="num">${fmtCount(s.tokens.tout)}</div></div>`;
  $("statsProjects").innerHTML =
    `<table><tr><th>Project</th><th>Sessions</th><th>Last active</th></tr>${s.perProject
      .map(
        (p) =>
          `<tr><td>${esc(p.worktree || p.id)}</td><td title="${fmtExact(p.sessions)}">${fmtCount(p.sessions)}</td><td>${fmtTime(p.lastActive)}</td></tr>`,
      )
      .join("")}</table>`;
  $("statsModels").innerHTML =
    `<table><tr><th>Model</th><th>Sessions</th><th>Messages</th><th>Active time</th><th>Cost</th><th>Tokens</th></tr>${(
      s.perModel || []
    )
      .map((r) => {
        const name = r.id
          ? `${r.provider ? `${r.provider}/` : ""}${r.id}`
          : "(Unknown)";
        return `<tr><td title="${esc(name)}">${esc(name)}</td><td title="${fmtExact(r.sessions)}">${fmtCount(r.sessions)}</td><td title="${fmtExact(r.messages)}">${fmtCount(r.messages)}</td><td>${esc(fmtDuration(r.activeMs))}</td><td>${esc(fmtCost(r.cost))}</td><td title="${fmtExact(r.ti + r.tout + r.tr)}">${fmtCount(r.ti + r.tout + r.tr)}</td></tr>`;
      })
      .join("")}</table>`;
  $("statsTools").innerHTML =
    `<table><tr><th>Tool</th><th>Count</th></tr>${s.toolUsage
      .map(
        (t) =>
          `<tr><td>${esc(t.tool)}</td><td title="${fmtExact(t.c)}">${fmtCount(t.c)}</td></tr>`,
      )
      .join("")}</table>`;
}

// 初期化（サーバー不在でも真っ白にせず理由を表示する）
try {
  await loadProjects();
  await loadSessions();
} catch (e) {
  const msg = `<p>Failed to connect to the server: ${esc(e instanceof Error ? e.message : String(e))}</p>`;
  $("sessionList").innerHTML = msg;
  $("sessionDetail").innerHTML = msg;
  // 1件も一覧が来ていないのでページ送りは押せない（対象ページが無い場合 disabled）
  $("sessionCount").textContent = "";
  $("pageInfo").textContent = "";
  $button("prevPage").disabled = true;
  $button("nextPage").disabled = true;
}
moveTabIndicator();
window.addEventListener("resize", moveTabIndicator);
if (document.fonts?.ready) {
  document.fonts.ready.then(() => {
    navOffsets = null;
    requestNavSync();
    moveTabIndicator();
  });
}
