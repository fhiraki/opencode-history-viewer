import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function defaultDbPath() {
  if (process.env.OPENCODE_DB) return process.env.OPENCODE_DB;
  // opencode 本体は XDG_DATA_HOME を優先してデータを置く（同梱バイナリで確認済み）。
  // 無視すると設定環境でのみ DB を見つけられず起動できない。未設定時は従来通り
  const base =
    process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(base, "opencode", "opencode.db");
}

export function openDb(dbPath = defaultDbPath()): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  return db;
}

/** DB 行（全カラムは string | number | null 等）。詳細が必要な箇所で絞り込む */
type Row = Record<string, unknown>;

interface ListSessionsOpts {
  limit?: number;
  offset?: number;
  q?: string;
  project?: string;
  from?: number;
  to?: number;
  sort?: string;
}
interface SearchOpts {
  q?: string;
  limit?: number;
  offset?: number;
  project?: string;
}
interface TimelineOpts {
  project?: string;
}
/** part.data のパース結果。未知フィールドは unknown のまま扱う */
interface PartRaw {
  type?: unknown;
  text?: unknown;
  title?: unknown;
  tool?: unknown;
  state?: {
    input?: unknown;
    output?: unknown;
    error?: unknown;
    title?: unknown;
    status?: unknown;
    metadata?: { output?: unknown };
  } | null;
  files?: unknown;
  mime?: unknown;
  filename?: unknown;
  url?: unknown;
  source?: { path?: unknown } | null;
  hash?: unknown;
  auto?: unknown;
  reason?: unknown;
  time?: unknown;
  agent?: unknown;
  command?: unknown;
  description?: unknown;
  prompt?: unknown;
  model?: unknown;
}

/** LIKE 用エスケープ */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/** 文字列が JSON の中に現れるときの表記（前後の引用符は除く） */
function jsonEscape(s: string): string {
  return JSON.stringify(s).slice(1, -1);
}

/** json_extract を含む式 expr を包む関数。column は expr が読む JSON カラム */
type JsonGuard = (column: string, expr: string) => string;

/** json_extract は不正な JSON の行が1行でもあると throw し、クエリ全体が失敗する。
 * まず検証なしで実行し、失敗したときだけ壊れた行を NULL（条件不成立・値なし）にして
 * 除く形で再実行する。json_valid は json_extract と解析結果を共有せず、常に付けると
 * ヒットの多い検索が約2倍遅くなるため（合成 DB で 87ms → 158ms）、正常時には使わない。
 * WHERE の AND は評価順が保証されないため、CASE で json_valid を必ず先に評価する */
function withJsonGuard<T>(run: (guard: JsonGuard) => T): T {
  try {
    return run((_column, expr) => expr);
  } catch {
    return run(
      (column, expr) => `CASE WHEN json_valid(${column}) THEN ${expr} END`,
    );
  }
}

function parseJsonSafe<T>(s: unknown, fallback: T): T {
  try {
    const v: unknown = JSON.parse(typeof s === "string" ? s : "");
    // ルートが null / 非オブジェクト（"null" や "123"）は呼び出し側が
    // raw.type を読んだ時点で TypeError になり detail 全体が 500 になるため
    // パース失敗と同じく fallback へ寄せる（呼び出し側の fallback はオブジェクトか null）
    if (v === null || typeof v !== "object") return fallback;
    return v as T;
  } catch {
    return fallback;
  }
}

const MAX_TEXT = 8000;
// patch の files cap。検索側の substr(json_extract(p.data,'$.files'),1,2000) と対応させる
const MAX_FILES = 2000;
// 空文字要素は合計に効かないため、数え上がり過ぎを防ぐ件数上限も持つ
const MAX_FILES_COUNT = 200;

function truncate(
  s: string,
  max: number = MAX_TEXT,
): { text: string; truncated: boolean; fullLength?: number } {
  if (s.length <= max) return { text: s, truncated: false };
  return { text: s.slice(0, max), truncated: true, fullLength: s.length };
}

/** message.meta の tokens を従来の JSON.parse 結果と同じ形に戻す。
 * json_extract はオブジェクトを JSON テキストで返すため、それだけ小さくパースする。
 * パースできない素の文字列・数値は従来の `meta.tokens || null` と同じ truthy 判定 */
function normalizeTokens(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return v || null;
  const parsed = parseJsonSafe<unknown>(v, null);
  if (parsed !== null && typeof parsed === "object") return parsed;
  return v || null;
}

/** 応答が API エラーや中断で終わったときの message.data.error（{name, data:{message}}）を
 * 表示用に畳む。message を持たない種類（MessageOutputLengthError）は name だけになる */
function normalizeMessageError(
  name: unknown,
  message: unknown,
): Record<string, unknown> | null {
  const n = typeof name === "string" ? name : "";
  const m = truncate(typeof message === "string" ? message : "");
  if (!n && !m.text) return null;
  return {
    name: n,
    message: m.text,
    truncated: m.truncated,
    fullLength: m.fullLength,
  };
}

/** patch の files を検索側（substr(json_extract(p.data,'$.files'),1,2000)）と同じ量に
 * 絞る。合計が MAX_FILES を超える要素は落とさず、残り予算ぶんだけ切り詰めた文字列を
 * 入れて止める（substr と同じ「切断」の挙動。先頭1要素が巨大でも空配列にならず、
 * 「検索ではヒットして詳細では何も出ない」食い違いを起こさないため）。
 * 非文字列要素は JSON 表記の長さぶんの予算を超えると丸ごと入れられないため落とす。
 * 新しいフィールドは足さない */
function capFiles(files: unknown[]): unknown[] {
  const out: unknown[] = [];
  let total = 0;
  for (const f of files) {
    if (out.length >= MAX_FILES_COUNT) break;
    // 文字列以外は JSON 表記の長さで数える（値自体はクライアントへそのまま渡す）
    const text = typeof f === "string" ? f : JSON.stringify(f);
    const len = text === undefined ? 0 : text.length;
    if (total + len > MAX_FILES) {
      const rest = MAX_FILES - total;
      if (typeof f === "string" && rest > 0) out.push(f.slice(0, rest));
      break;
    }
    total += len;
    out.push(f);
  }
  return out;
}

export function listProjects(db: DatabaseSync): Row[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.worktree, p.name,
        COUNT(s.id) AS sessionCount,
        MAX(s.time_updated) AS lastActive
       FROM project p LEFT JOIN session s ON s.project_id = p.id
       GROUP BY p.id ORDER BY lastActive DESC, p.id DESC`,
    )
    .all();
  return rows;
}

export function listSessions(
  db: DatabaseSync,
  opts: ListSessionsOpts = {},
): {
  total: number;
  sessions: Row[];
} {
  const {
    limit = 50,
    offset = 0,
    q = "",
    project = "",
    from = 0,
    to = 0,
    sort = "updated",
  } = opts;
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q) {
    where.push(
      `(s.title LIKE ? ESCAPE '\\' OR s.directory LIKE ? ESCAPE '\\')`,
    );
    params.push(`%${escapeLike(q)}%`, `%${escapeLike(q)}%`);
  }
  if (project) {
    where.push(`s.project_id = ?`);
    params.push(project);
  }
  // 期間内に作成したか、期間内に発言があるセッション。タイムラインの日別セッション数
  // （getTimeline）と同じ基準にし、日クリックの件数を一致させる（time_updated は使わない）。
  // 発言の有無は message の索引 (session_id, time_created, id) で引ける
  const range: [string, number][] = [];
  if (from) range.push([">=", Number(from)]);
  if (to) range.push(["<=", Number(to)]);
  if (range.length) {
    const inRange = (column: string): string =>
      range.map(([op]) => `${column} ${op} ?`).join(" AND ");
    where.push(
      `((${inRange("s.time_created")}) OR EXISTS (
         SELECT 1 FROM message rm
         WHERE rm.session_id = s.id AND ${inRange("rm.time_created")}))`,
    );
    const bounds = range.map(([, value]) => value);
    params.push(...bounds, ...bounds);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  // 同一タイムスタンプの行があっても順序が揺れないよう id を第2キーにする
  const order =
    sort === "created"
      ? `s.time_created DESC, s.id DESC`
      : `s.time_updated DESC, s.id DESC`;

  const total =
    (db
      .prepare(`SELECT COUNT(*) AS c FROM session s ${whereSql}`)
      .get(...params)?.c as number) ?? 0;

  const sessions = db
    .prepare(
      `SELECT s.id, s.project_id, s.directory, s.title, s.time_created, s.time_updated,
        s.cost, s.tokens_input, s.tokens_output, s.tokens_reasoning,
        s.tokens_cache_read, s.tokens_cache_write, s.agent, s.model,
        (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS messageCount
       FROM session s ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`,
    )
    .all(...params, Number(limit), Number(offset));

  // プレビュー: 各セッションの最初の user text（なければ最初の text）
  // 全セッション一括の ORDER BY + LIMIT では先頭セッションに枠を奪われるため、
  // session_id の索引が効く window 関数で2発（user 先頭＋全体先頭）にまとめる。
  // N+1（50件で約800ms）のラウンドトリップを避けるためのバッチ化。
  // substr(p.data,1,N) を JSON.parse すると切断位置で壊れるため、
  // json_extract で text/role だけ抜き出してから substr する。
  // また text パートは {"type":"text" で始まるため prefix 判定を先に置き、
  // 巨大な tool 出力まで json_extract でパースするのを避ける（実測 2.3 倍）。
  // prefix が崩れた非正規形はプレビューが空になるだけで一覧表示は壊さない。
  // 壊れた JSON の行は withJsonGuard で除き、他のセッションのプレビューを巻き込まない
  if (sessions.length) {
    const ids = sessions.map((s) => String(s.id));
    const placeholders = ids.map(() => "?").join(",");
    const firstTextByRole = (
      userOnly: boolean,
      guard: JsonGuard,
    ): Map<string, string> => {
      // フォールバック側は role 判定が要らないため message 結合自体を省く
      const join = userOnly ? "JOIN message m ON m.id = p.message_id" : "";
      const roleCond = userOnly
        ? `AND ${guard("m.data", "json_extract(m.data, '$.role') = 'user'")}`
        : "";
      const hasText = guard(
        "p.data",
        `(json_extract(p.data, '$.type') = 'text'
                 AND typeof(json_extract(p.data, '$.text')) = 'text'
                 AND json_extract(p.data, '$.text') <> '')`,
      );
      const rows = db
        .prepare(
          `SELECT session_id, text FROM (
             SELECT p.session_id AS session_id,
               substr(json_extract(p.data, '$.text'), 1, 200) AS text,
               ROW_NUMBER() OVER (
                 PARTITION BY p.session_id ORDER BY p.time_created ASC, p.id ASC
               ) AS rn
             FROM part p ${join}
             WHERE p.session_id IN (${placeholders})
               AND substr(p.data,1,14) = '{"type":"text"'
               AND ${hasText}
               ${roleCond}
           ) WHERE rn = 1`,
        )
        .all(...ids);
      const map = new Map<string, string>();
      for (const r of rows) {
        if (typeof r.text === "string" && r.text) {
          map.set(String(r.session_id), r.text);
        }
      }
      return map;
    };
    let userMap = new Map<string, string>();
    let fallbackMap = new Map<string, string>();
    try {
      userMap = withJsonGuard((guard) => firstTextByRole(true, guard));
      fallbackMap = withJsonGuard((guard) => firstTextByRole(false, guard));
    } catch {
      // プレビュー失敗は一覧自体を壊さない（空文字のまま）
    }
    for (const s of sessions) {
      const sid = String(s.id);
      s.preview = userMap.get(sid) || fallbackMap.get(sid) || "";
    }
  }
  return { total, sessions };
}

/** message.meta を json_extract で抜き出す高速経路。data カラムは SELECT しない。
 * 返す列名は selectMessagesLegacy と一字一句揃えること（shape は toMessageMeta に畳む） */
function selectMessagesFast(db: DatabaseSync, sessionId: string): Row[] {
  // message.data の全文 JSON.parse は 24.4MB×4件を含むセッションで 381〜405ms の
  // 同期停止になる（本文は返却していない）。実際に使う meta フィールドだけ
  // json_extract で取り出し、巨大な本文を JS に持ち込まない（実測 61ms → 5.6倍差）。
  // json_extract はオブジェクトを JSON テキストで返すため、tokens だけ後段で
  // 小さくパースして従来の形に戻す。
  // error は丸ごと取らず name と message だけにする（APIError は data.responseBody に
  // 応答本文を持ち、大きくなり得る）。
  return db
    .prepare(
      `SELECT id, session_id, time_created, time_updated,
        json_extract(data, '$.role') AS role,
        json_extract(data, '$.agent') AS agent,
        json_extract(data, '$.modelID') AS model_id,
        json_extract(data, '$.model.modelID') AS model_model_id,
        json_extract(data, '$.tokens') AS tokens,
        json_extract(data, '$.cost') AS cost,
        json_extract(data, '$.finish') AS finish,
        json_extract(data, '$.error.name') AS error_name,
        json_extract(data, '$.error.data.message') AS error_message
       FROM message
       WHERE session_id = ? ORDER BY time_created ASC, id ASC`,
    )
    .all(sessionId);
}

/** message.data に不正な JSON が1行でも混ざると json_extract は「malformed JSON」で
 * throw し、その1行が /api/session/:id 全体を 500 にしてしまう。そのときだけ data カラムを
 * 丸ごと取り出して JS でパースする従来経路に切り替える（この経路だけ全文 JSON.parse の
 * コストを許容する）。返す列名は selectMessagesFast と揃える。 */
function selectMessagesLegacy(db: DatabaseSync, sessionId: string): Row[] {
  const rows = db
    .prepare(
      `SELECT id, session_id, time_created, time_updated, data
       FROM message
       WHERE session_id = ? ORDER BY time_created ASC, id ASC`,
    )
    .all(sessionId);
  return rows.map((m) => {
    // 破損・"null"・"123" は parseJsonSafe の fallback（{}）へ寄せられるため throw しない
    const meta = parseJsonSafe<Row>(m.data, {});
    const model = meta.model;
    const error = meta.error as
      | { name?: unknown; data?: { message?: unknown } | null }
      | null
      | undefined;
    return {
      id: m.id,
      session_id: m.session_id,
      time_created: m.time_created,
      time_updated: m.time_updated,
      role: meta.role ?? null,
      agent: meta.agent ?? null,
      model_id: meta.modelID ?? null,
      // model がオブジェクトのときだけ json_extract と同じく modelID を取り出す
      model_model_id:
        model !== null && typeof model === "object"
          ? ((model as Row).modelID ?? null)
          : null,
      // json_extract がオブジェクトを JSON テキストで返すのと形を揃える。
      // null/未設定を JSON.stringify すると "null" 文字列になり、truthy 判定で
      // normalizeTokens をすり抜けるため null のまま渡す
      tokens:
        meta.tokens !== null && typeof meta.tokens === "object"
          ? JSON.stringify(meta.tokens)
          : (meta.tokens ?? null),
      cost: meta.cost ?? null,
      finish: meta.finish ?? null,
      error_name: error?.name ?? null,
      error_message: error?.data?.message ?? null,
    };
  });
}

export function getSessionDetail(
  db: DatabaseSync,
  sessionId: string,
): {
  session: Row;
  messages: Record<string, unknown>[];
} | null {
  const session = db
    .prepare(`SELECT * FROM session WHERE id = ?`)
    .get(sessionId);
  if (!session) return null;

  // 1行でも破損 data があると json_extract が throw して detail 全体が 500 になるため、
  // そのときだけ従来の JS パース経路へフォールバックする（実 DB で malformed 0 件でも、
  // public リポジトリなので他人の DB で発り得る）
  let messages: Row[];
  try {
    messages = selectMessagesFast(db, sessionId);
  } catch {
    messages = selectMessagesLegacy(db, sessionId);
  }

  const parts = db
    .prepare(
      `SELECT id, message_id, session_id, time_created, time_updated, data FROM part
       WHERE session_id = ? ORDER BY time_created ASC, id ASC`,
    )
    .all(sessionId);

  const partsByMessage = new Map<string, Record<string, unknown>[]>();
  for (const p of parts) {
    const raw = parseJsonSafe(p.data, { type: "unknown" } as PartRaw);
    const norm = normalizePart(p, raw);
    const key = String(p.message_id);
    if (!partsByMessage.has(key)) partsByMessage.set(key, []);
    partsByMessage.get(key)?.push(norm);
  }

  const normMessages = messages.map((m) => toMessageMeta(m, partsByMessage));

  return { session, messages: normMessages };
}

/** selectMessagesFast / selectMessagesLegacy の両経路を同じ返却 shape に畳む。
 * 返却フィールド（id / role / time_* / agent / modelID / tokens / cost / finish / error /
 * parts）は経路によって変えないこと */
function toMessageMeta(
  m: Row,
  partsByMessage: Map<string, Record<string, unknown>[]>,
): Record<string, unknown> {
  return {
    id: m.id,
    role: m.role || "unknown",
    time_created: m.time_created,
    time_updated: m.time_updated,
    agent: m.agent || null,
    modelID: m.model_id || m.model_model_id || null,
    tokens: normalizeTokens(m.tokens),
    cost: m.cost ?? null,
    finish: m.finish || null,
    error: normalizeMessageError(m.error_name, m.error_message),
    parts: partsByMessage.get(String(m.id)) || [],
  };
}

function normalizePart(row: Row, raw: PartRaw): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: row.id,
    type: raw.type || "unknown",
    time_created: row.time_created,
  };
  if (raw.type === "text") {
    const { text, truncated, fullLength } = truncate(
      typeof raw.text === "string" ? raw.text : "",
    );
    base.text = text;
    if (truncated) {
      base.truncated = true;
      base.fullLength = fullLength;
    }
    base.time = raw.time || null;
  } else if (raw.type === "reasoning") {
    const { text, truncated, fullLength } = truncate(
      typeof raw.text === "string" ? raw.text : "",
    );
    base.text = text;
    if (truncated) {
      base.truncated = true;
      base.fullLength = fullLength;
    }
  } else if (raw.type === "tool") {
    const st = (raw.state ?? {}) as NonNullable<PartRaw["state"]>;
    const inputStr =
      typeof st.input === "string"
        ? st.input
        : st.input
          ? JSON.stringify(st.input)
          : "";
    let outputStr = "";
    if (typeof st.output === "string") outputStr = st.output;
    else if (st.output != null) outputStr = JSON.stringify(st.output);
    if (!outputStr && st.metadata?.output) {
      const metaOut = st.metadata.output;
      outputStr =
        typeof metaOut === "string" ? metaOut : JSON.stringify(metaOut);
    }
    // 失敗したツール（status: "error"）は output を持たず、文言は state.error に入る。
    // 途中までの出力が metadata.output に残ることがあるため output とは別に返す
    let errorStr = "";
    if (typeof st.error === "string") errorStr = st.error;
    else if (st.error != null) errorStr = JSON.stringify(st.error);
    const tErr = truncate(errorStr, 8000);
    const tIn = truncate(inputStr, 4000);
    const tOut = truncate(outputStr || "", 8000);
    base.tool = raw.tool || "";
    // title は実 DB で 26,065 文字まで観測されているため caps（他 caps と同じく 1000）
    base.title = truncate(String(raw.title || st.title || ""), 1000).text;
    base.status = st.status || "";
    base.input = tIn.text;
    base.inputTruncated = tIn.truncated || false;
    base.output = tOut.text;
    base.outputTruncated = tOut.truncated || false;
    base.outputFullLength = tOut.fullLength || outputStr.length;
    if (errorStr) {
      base.error = tErr.text;
      base.errorTruncated = tErr.truncated;
      base.errorFullLength = errorStr.length;
    }
  } else if (raw.type === "patch") {
    // files は詳細側も検索側と同じ 2000 文字 cap（実測 最大 63,742 バイト）
    base.files = Array.isArray(raw.files) ? capFiles(raw.files) : [];
    base.hash = raw.hash || "";
  } else if (raw.type === "file") {
    // 添付。url は data URL で本体を base64 のまま持つことがあるため返さない。
    // filename は省略されることがあり、そのときは元のパスか data 以外の url で代える
    const url = typeof raw.url === "string" ? raw.url : "";
    const name = [
      raw.filename,
      raw.source?.path,
      /^data:/i.test(url) ? "" : url,
    ].find((v) => typeof v === "string" && v);
    base.filename = truncate(String(name ?? ""), 1000).text;
    base.mime = truncate(
      typeof raw.mime === "string" ? raw.mime : "",
      200,
    ).text;
  } else if (raw.type === "subtask") {
    // /review・/init 等のカスタムコマンド実行記録。prompt は指示文本文のため text と同じ caps。
    const t = truncate(typeof raw.prompt === "string" ? raw.prompt : "");
    base.agent = typeof raw.agent === "string" ? raw.agent : "";
    base.command = typeof raw.command === "string" ? raw.command : "";
    base.description =
      typeof raw.description === "string" ? raw.description : "";
    base.model = raw.model ?? null;
    base.prompt = t.text;
    if (t.truncated) {
      base.promptTruncated = true;
      base.promptFullLength = t.fullLength;
    }
  } else if (raw.type === "compaction") {
    base.auto = raw.auto;
  } else if (raw.type === "step-start" || raw.type === "step-finish") {
    base.raw = { reason: raw.reason || null };
  } else {
    base.rawText = JSON.stringify(raw).slice(0, 2000);
  }
  return base;
}

export function searchParts(
  db: DatabaseSync,
  opts: SearchOpts = {},
): {
  total: number;
  hits: Record<string, unknown>[];
} {
  const { q = "", limit = 50, offset = 0, project = "" } = opts;
  const query = q.trim();
  if (!query) return { total: 0, hits: [] };
  const terms = query.split(/\s+/).filter(Boolean).slice(0, 8);

  // 生 JSON への LIKE は "type" / "state" 等のキー名にも当たるため、
  // 安価な prefilter（p.data LIKE）で候補を絞ってから表示対象フィールドだけを照合する。
  // tool は画面に出る title / input / error / output だけを見る。$.state を丸ごと照合すると
  // status や output 等のキー名・値と、表示しない metadata にまで当たる。title と output の
  // 選び方は normalizePart に合わせる（metadata.output は output が無いときだけ表示する）。
  // fieldCond は ? を6個取り、termConds は prefilter を含め1語あたり7パラメータになる。
  // text / title / error / output は json_extract が復号済みの文字列を返すため素の語で照合する。
  // input / files は JSON テキストで " や \ がエスケープされているため、prefilter と同じ
  // JSON 表記の語で照合する（素の語だと `"foo"` や `C:\dir` が外れる）。input は文字列の
  // こともあり、json_extract だと復号されるため、常に JSON 表記を返す -> で取り出す。
  const fieldCond = `(
      (json_extract(p.data, '$.type') IN ('text','reasoning') AND json_extract(p.data, '$.text') LIKE ? ESCAPE '\\')
      OR (json_extract(p.data, '$.type') = 'tool' AND (
        COALESCE(NULLIF(json_extract(p.data, '$.title'), ''), json_extract(p.data, '$.state.title')) LIKE ? ESCAPE '\\'
        OR (p.data -> '$.state.input') LIKE ? ESCAPE '\\'
        OR json_extract(p.data, '$.state.error') LIKE ? ESCAPE '\\'
        OR COALESCE(NULLIF(json_extract(p.data, '$.state.output'), ''), json_extract(p.data, '$.state.metadata.output')) LIKE ? ESCAPE '\\'
      ))
      OR (json_extract(p.data, '$.type') = 'patch' AND json_extract(p.data, '$.files') LIKE ? ESCAPE '\\')
    )`;
  const termConds = (guard: JsonGuard): string =>
    terms
      .map(
        () => `(p.data LIKE ? ESCAPE '\\' AND ${guard("p.data", fieldCond)})`,
      )
      .join(" AND ");
  const params: (string | number)[] = terms.flatMap((t) => {
    const pattern = `%${escapeLike(t)}%`;
    // 生 JSON では " や \ がエスケープされているため prefilter 側も JSON 表記に合わせる
    const jsonPattern = `%${escapeLike(jsonEscape(t))}%`;
    // 並び: prefilter, text, title, input, error, output, files
    return [
      jsonPattern,
      pattern,
      pattern,
      jsonPattern,
      pattern,
      pattern,
      jsonPattern,
    ];
  });
  const projCond = project ? `AND s.project_id = ?` : "";
  if (project) params.push(project);

  // 総件数は通常この取得クエリ側で同時に取る。ここは offset 超過で 0 件のときのみ使う
  const countSql = (
    guard: JsonGuard,
  ) => `SELECT COUNT(*) AS c FROM part p JOIN session s ON s.id = p.session_id
    WHERE ${termConds(guard)} ${projCond}`;

  // 先に該当 part の id だけを並べ替えて 50 件に絞り、JSON 抜き出しはその 50 件にだけ行う
  // （全ヒット行に対して json_extract/substr すると巨大 JSON で数秒かかる）。
  // 総件数は COUNT(*) OVER () で同一スキャンから取る（従来は COUNT 用に同じ全走査を
  // もう一度実行しており、検索 1 回で 2 回スキャンしていた）。
  // COUNT(*) OVER () は LIMIT 適用前に全ヒット行へ計算される
  const sql = (guard: JsonGuard) => `WITH picked AS MATERIALIZED (
    SELECT p.id AS pid, p.time_created AS ptc, COUNT(*) OVER () AS total
    FROM part p JOIN session s ON s.id = p.session_id
    WHERE ${termConds(guard)} ${projCond}
    ORDER BY p.time_created DESC, p.id DESC LIMIT ? OFFSET ?
  )
  SELECT p.session_id, p.message_id, p.id AS part_id, p.time_created,
      picked.total AS total,
      json_extract(p.data, '$.type') AS ptype,
      json_extract(p.data, '$.tool') AS ptool,
      substr(COALESCE(NULLIF(json_extract(p.data, '$.title'), ''), json_extract(p.data, '$.state.title')), 1, 1000) AS ptitle,
      ${guard("m.data", "json_extract(m.data, '$.role')")} AS mrole,
      substr(json_extract(p.data, '$.text'), 1, 8000) AS t_text,
      substr(json_extract(p.data, '$.state.input'), 1, 4000) AS t_input,
      substr(json_extract(p.data, '$.state.error'), 1, 8000) AS t_error,
      substr(json_extract(p.data, '$.state.output'), 1, 8000) AS t_output,
      substr(json_extract(p.data, '$.state.metadata.output'), 1, 8000) AS t_metaout,
      substr(json_extract(p.data, '$.files'), 1, 2000) AS t_files,
      s.title AS session_title, s.directory, s.project_id
    FROM picked
    JOIN part p ON p.id = picked.pid
    JOIN session s ON s.id = p.session_id
    LEFT JOIN message m ON m.id = p.message_id
    ORDER BY picked.ptc DESC, picked.pid DESC`;
  const rows = withJsonGuard((guard) =>
    db.prepare(sql(guard)).all(...params, Number(limit), Number(offset)),
  );

  let total = rows.length ? Number(rows[0]?.total ?? 0) : 0;
  // ヒットが 0 件でも offset が 1 ページ目でなければ総件数が 0 とは限らない
  if (rows.length === 0 && offset > 0) {
    total = withJsonGuard(
      (guard) => (db.prepare(countSql(guard)).get(...params)?.c as number) ?? 0,
    );
  }

  // tool 入力と files の断片は JSON 表記のままなので、エスケープ済みの語でも位置を探す
  const lowerTerms = [...new Set(terms.flatMap((t) => [t, jsonEscape(t)]))].map(
    (t) => t.toLowerCase(),
  );
  const hits = rows.map((r) => {
    // substr(p.data,1,N) を JSON.parse すると切断で壊れるため、
    // SQL 側で json_extract＋substr 済みの断片からスニペット源を組み立てる
    const ptype = typeof r.ptype === "string" ? r.ptype : "unknown";
    const ptool = typeof r.ptool === "string" ? r.ptool : null;
    const ptitle = typeof r.ptitle === "string" ? r.ptitle : null;
    const role = typeof r.mrole === "string" && r.mrole ? r.mrole : "unknown";
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    let full = "";
    if (ptype === "text" || ptype === "reasoning") {
      full = str(r.t_text);
    } else if (ptype === "tool") {
      full = [
        ptitle || "",
        str(r.t_input),
        str(r.t_error),
        str(r.t_output) || str(r.t_metaout),
      ]
        .filter(Boolean)
        .join("\n");
    } else if (ptype === "patch") {
      full = str(r.t_files) ? `patch ${str(r.t_files)}` : "patch";
    }
    // パース済み断片内でスニペット生成
    const snippet = makeSnippet(full, lowerTerms);
    return {
      session_id: r.session_id,
      session_title: r.session_title,
      directory: r.directory,
      project_id: r.project_id,
      message_id: r.message_id,
      part_id: r.part_id,
      part_type: ptype,
      tool: ptool,
      title: ptitle,
      role,
      time_created: r.time_created,
      snippet,
    };
  });
  return { total, hits };
}

function makeSnippet(full: string, lowerTerms: string[], radius = 120): string {
  if (!full) return "";
  const lower = full.toLowerCase();
  let best = -1;
  let bestLen = 0;
  for (const t of lowerTerms) {
    const i = lower.indexOf(t);
    if (i !== -1 && (best === -1 || i < best)) {
      best = i;
      bestLen = t.length;
    }
  }
  if (best === -1) return full.slice(0, radius * 2);
  const start = Math.max(0, best - radius);
  const end = Math.min(full.length, best + radius + bestLen);
  const prefix = start > 0 ? "…" : "";
  return prefix + full.slice(start, end);
}

export function getTimeline(
  db: DatabaseSync,
  opts: TimelineOpts = {},
): {
  date: string;
  sessions: number;
  messages: number;
  cost: number;
  titles: string[];
}[] {
  const { project = "" } = opts;
  // 全行を JS に載せず SQL 側で日別集計する（message 件数が増えても転送量は日数分）。
  // 日付境界はサーバーローカル日付（'localtime'）で切る。
  // セッションは「その日に作成したか、その日に発言がある」ものを数える。作成日だけで
  // 数えると、前日から続けたセッションしかない日が 0 件になり、クリックしても空になる。
  // 基準は listSessions の from/to と揃える。cost は二重に数えないよう作成日にだけ計上する。
  // 日×セッションに畳んでから数えるため、message の走査は1回で済む
  const rows = db
    .prepare(
      `WITH pairs AS (
         SELECT day, sid, SUM(created) AS created, SUM(messages) AS messages FROM (
           SELECT date(time_created / 1000, 'unixepoch', 'localtime') AS day,
             id AS sid, 1 AS created, 0 AS messages
           FROM session
           UNION ALL
           SELECT date(time_created / 1000, 'unixepoch', 'localtime') AS day,
             session_id AS sid, 0 AS created, 1 AS messages
           FROM message
         ) WHERE day IS NOT NULL GROUP BY day, sid
       ), ranked AS (
         SELECT pairs.day, pairs.messages, s.id AS sid, s.title,
           CASE WHEN pairs.created THEN s.cost END AS cost,
           ROW_NUMBER() OVER (
             PARTITION BY pairs.day ORDER BY s.time_created DESC, s.id DESC
           ) AS rn
         FROM pairs LEFT JOIN session s ON s.id = pairs.sid
         ${project ? "WHERE s.project_id = ?" : ""}
       )
       SELECT day, COUNT(sid) AS sessions, SUM(messages) AS messages,
         COALESCE(SUM(cost), 0) AS cost,
         json_group_array(title ORDER BY rn) FILTER (WHERE rn <= 5) AS titles
       FROM ranked GROUP BY day ORDER BY day DESC`,
    )
    .all(...(project ? [project] : []));
  return rows.map((r) => ({
    date: String(r.day),
    sessions: Number(r.sessions),
    messages: Number(r.messages),
    cost: Number(r.cost),
    titles: parseJsonSafe<unknown[]>(r.titles, []).filter(
      (t): t is string => typeof t === "string" && t !== "",
    ),
  }));
}

export function getStats(db: DatabaseSync): {
  sessionCount: number;
  messageCount: number;
  partCount: number;
  tokens: { ti: number; tout: number; tr: number; cost: number };
  perProject: Row[];
  perModel: Row[];
  toolUsage: Row[];
  range: Row | undefined;
} {
  const sessionCount =
    (db.prepare(`SELECT COUNT(*) AS c FROM session`).get()?.c as number) ?? 0;
  const messageCount =
    (db.prepare(`SELECT COUNT(*) AS c FROM message`).get()?.c as number) ?? 0;
  const partCount =
    (db.prepare(`SELECT COUNT(*) AS c FROM part`).get()?.c as number) ?? 0;
  const t = db
    .prepare(
      `SELECT COALESCE(SUM(tokens_input),0) AS ti, COALESCE(SUM(tokens_output),0) AS tout,
        COALESCE(SUM(tokens_reasoning),0) AS tr, COALESCE(SUM(cost),0) AS cost FROM session`,
    )
    .get();
  const totals = {
    ti: Number(t?.ti ?? 0),
    tout: Number(t?.tout ?? 0),
    tr: Number(t?.tr ?? 0),
    cost: Number(t?.cost ?? 0),
  };
  const perProject = db
    .prepare(
      `SELECT s.project_id AS id, COALESCE(p.worktree,'') AS worktree,
        COUNT(*) AS sessions, COALESCE(SUM(s.cost),0) AS cost,
        MAX(s.time_updated) AS lastActive
       FROM session s LEFT JOIN project p ON p.id = s.project_id
       GROUP BY s.project_id ORDER BY sessions DESC, s.project_id DESC`,
    )
    .all();
  // toolUsage は json_extract(data,'$.type') を全 part に適用すると、巨大な tool 出力まで
  // JSON パースして数秒かかる（実測 11GB DB で約 3 秒）。part.data は
  // {"type":"tool","tool":"...",...} の並びで始まるため、先頭 160 バイトだけを読み
  // （prefix の substr は行全体を実体化しない）、文字列処理で tool 名を切り出す。
  // 正規形でない行（旧形式でキー順が違う等）だけ json_extract にフォールバックする
  const TOOL_HEAD_PREFIX = '{"type":"tool","tool":"';
  const toolHeads = db
    .prepare(
      `SELECT id, substr(data,1,160) AS h FROM part
       WHERE substr(data,1,14)='{"type":"tool"'`,
    )
    .all();
  const toolCounts = new Map<string, number>();
  const fallbackIds: string[] = [];
  const addTool = (tool: unknown, c: unknown) => {
    const name = typeof tool === "string" && tool !== "" ? tool : "(unknown)";
    toolCounts.set(name, (toolCounts.get(name) ?? 0) + Number(c ?? 0));
  };
  for (const r of toolHeads) {
    const head = String(r.h ?? "");
    if (!head.startsWith(TOOL_HEAD_PREFIX)) {
      fallbackIds.push(String(r.id));
      continue;
    }
    const start = TOOL_HEAD_PREFIX.length;
    const end = head.indexOf('"', start);
    // 先頭 160 バイト内に閉じ引用符が無いのは異常データ。フォールバックで正確に取る
    if (end <= start) {
      fallbackIds.push(String(r.id));
      continue;
    }
    addTool(head.slice(start, end), 1);
  }
  if (fallbackIds.length > 0) {
    // SQLite のバインド変数上限に当たらないよう分割して問い合わせる
    const CHUNK = 500;
    for (let i = 0; i < fallbackIds.length; i += CHUNK) {
      const chunk = fallbackIds.slice(i, i + CHUNK);
      const holes = chunk.map(() => "?").join(",");
      const rows = withJsonGuard((guard) =>
        db
          .prepare(
            `SELECT ${guard("data", "json_extract(data,'$.tool')")} AS tool,
               COUNT(*) AS c FROM part
             WHERE id IN (${holes}) GROUP BY 1`,
          )
          .all(...chunk),
      );
      for (const r of rows) addTool(r.tool, r.c);
    }
  }
  const toolUsage = [...toolCounts.entries()]
    .map(([tool, c]) => ({ tool, c }))
    .sort((a, b) => b.c - a.c || a.tool.localeCompare(b.tool))
    .slice(0, 20);
  // モデル別集計は message 単位で行う。session.model は最終選択モデルのため、
  // マルチモデルセッション（62件中4件）のコスト按分に使うと誤集計になる。
  // message.data は role が先頭付近（実測 最長 46 バイト目）にあるため、先頭 512 バイトの
  // LIKE で assistant を絞ってから json_extract する。全行（user の巨大データを含む
  // 569MB）へ json_extract する従来形は 0.5〜0.8 秒かかっていた
  const perModel = withJsonGuard((guard) =>
    db
      .prepare(
        `WITH assistant_msgs AS MATERIALIZED (
         SELECT session_id, data FROM message
         WHERE substr(data,1,512) LIKE '%"role":"assistant"%'
           AND ${guard("data", "json_extract(data,'$.role')='assistant'")}
       )
       SELECT json_extract(data,'$.providerID') AS provider,
         json_extract(data,'$.modelID') AS id,
         COUNT(*) AS messages,
         COUNT(DISTINCT session_id) AS sessions,
         COALESCE(SUM(json_extract(data,'$.cost')),0) AS cost,
         COALESCE(SUM(json_extract(data,'$.tokens.input')),0) AS ti,
         COALESCE(SUM(json_extract(data,'$.tokens.output')),0) AS tout,
         COALESCE(SUM(json_extract(data,'$.tokens.reasoning')),0) AS tr,
         COALESCE(SUM(json_extract(data,'$.time.completed') - json_extract(data,'$.time.created')),0) AS activeMs
       FROM assistant_msgs GROUP BY 1, 2 ORDER BY messages DESC, provider, id`,
      )
      .all(),
  );
  const range = db
    .prepare(
      `SELECT MIN(time_created) AS minT, MAX(time_updated) AS maxT FROM session`,
    )
    .get();
  return {
    sessionCount,
    messageCount,
    partCount,
    tokens: totals,
    perProject,
    perModel,
    toolUsage,
    range,
  };
}
