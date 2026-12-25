import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { marked } from "marked";
import { esc } from "../shared/format.ts";

for (const [id, def] of Object.entries({
  bash,
  c,
  cpp,
  csharp,
  css,
  diff,
  go,
  ini,
  java,
  javascript,
  json,
  kotlin,
  markdown,
  php,
  python,
  rust,
  sql,
  swift,
  typescript,
  xml,
  yaml,
})) {
  if (!hljs.getLanguage(id)) hljs.registerLanguage(id, def);
}

export const LANG_ALIASES: Record<string, string> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  pyi: "python",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  yml: "yaml",
  jsonc: "json",
  xml: "html",
  vue: "html",
  svelte: "html",
  astro: "html",
  scss: "css",
  less: "css",
  toml: "ini",
  cfg: "ini",
  patch: "diff",
  md: "markdown",
  txt: "plaintext",
  text: "plaintext",
};

export const EXT_TO_LANG: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  pyi: "python",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  json: "json",
  jsonc: "json",
  html: "html",
  htm: "html",
  xml: "html",
  vue: "html",
  svelte: "html",
  astro: "html",
  css: "css",
  scss: "css",
  less: "css",
  sql: "sql",
  yml: "yaml",
  yaml: "yaml",
  ini: "ini",
  toml: "ini",
  cfg: "ini",
  md: "markdown",
  mdx: "markdown",
  diff: "diff",
  patch: "diff",
  java: "java",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  cc: "cpp",
  cs: "csharp",
  go: "go",
  rs: "rust",
  php: "php",
  swift: "swift",
  kt: "kotlin",
  kts: "kotlin",
};

// 履歴由来の語で表を引く。素の table[key] は "constructor" 等で Object.prototype の
// 関数を返し、後段の文字列処理が例外になる（発言全体が未整形で表示される）
function lookupLang(
  table: Record<string, string>,
  key: string,
): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

// highlight.js の言語 ID への読み替え（html は xml として登録されている）
function hljsId(canonical: string): string {
  return canonical === "html" ? "xml" : canonical;
}

function isSupported(canonical: string): boolean {
  if (canonical === "plaintext") return true;
  return Boolean(hljs.getLanguage(hljsId(canonical)));
}

export function highlightTokens(raw: string, lang: string): string {
  // 巨大入力のハイライトは UI を固まらせるためプレーン表示に退避する
  if (raw.length > 20000) return esc(raw);
  if (lang === "plaintext" || !isSupported(lang)) return esc(raw);
  try {
    return hljs.highlight(raw, { language: hljsId(lang) }).value;
  } catch {
    // 不正な入力などで失敗したらプレーン表示にフォールバック
    return esc(raw);
  }
}

export function normalizeLang(info: string, code: string): string {
  if (info) {
    const alias = lookupLang(LANG_ALIASES, info);
    if (alias) return alias;
    if (isSupported(info)) return info;
    return "plaintext";
  }
  const trimmed = code.trim();
  // 巨大コードの自動判定はスキップする（JSON.parse / 行分割のコスト回避）
  if (trimmed.length > 50000) return "plaintext";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // JSON ではないので次の判定へ
    }
  }
  // diff の自動判定。"`[+-]` で始まる行が2つ"だけでは箇条書き風コード
  // （- alpha / - beta）や水平線（---）まで diff として緑赤に塗られてしまうため、
  // diff 固有の構造を条件にする。以下いずれかを満たせば diff:
  //   (1) unified diff のハンクヘッダ `@@ -l,s +l,s @@`（combined diff の @@@ も）
  //   (2) git のファイルヘッダ行 `diff `（`diff --git a/x b/x` 等）
  //   (3) git の blob ハッシュ行 `index abcdef1..1234567`（4桁以上の小文字16進。
  //       `index 0..10` のような配列インデックス表記や `INDEX ..` の表記は拾わない）
  //   (4) `--- <path>` と `+++ <path>` の対（ファイル名必須。
  //       それ単独の水平線 `---` や front matter は拾わない）
  // さらに (1)〜(4) が無い文脈でも、`+` 始まりと `-` 始まりの変更行が両方存在する
  // ときだけ diff とみなす（`- a` / `- b` のような同符号の箇条書きは該当しない）。
  const lines = trimmed.split("\n");
  const hasLine = (re: RegExp): boolean => lines.some((l) => re.test(l));
  const isDiff =
    hasLine(/^@{2,3} -\d+(?:,\d+)? /) ||
    hasLine(/^diff /) ||
    hasLine(/^index [0-9a-f]{4,}\.\.[0-9a-f]{4,}(?:\s|$)/) ||
    (hasLine(/^--- \S/) && hasLine(/^\+\+\+ \S/)) ||
    (hasLine(/^\+[^+]/) && hasLine(/^-[^-]/));
  if (isDiff) {
    return "diff";
  }
  return "plaintext";
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// エスケープ済みテキスト（タグを含まない）の検索語を <mark> 化する関数を作る。
// 語ごとに逐次 replace すると、挿入した <mark> タグ自身に後続語（"mark" 等）が
// マッチして壊れるため、全語を1本の正規表現にまとめて1パスで置換する。
// 語に一致しない実体参照は丸ごと読み飛ばす（"lt" が &lt; の内側に当たると
// 実体参照が壊れ、画面に "&lt;" と出る）。"<" の検索は語側の &lt; に一致する
function termMarker(terms: string[]): (escaped: string) => string {
  const clean = normalizeTerms(terms);
  if (!clean.length) return (escaped) => escaped;
  const pattern = new RegExp(
    `(${clean.map((t) => escapeRegExp(esc(t))).join("|")})|&#?\\w+;`,
    "gi",
  );
  return (escaped) =>
    escaped.replace(pattern, (match, term?: string) =>
      term === undefined ? match : `<mark>${match}</mark>`,
    );
}

// プレーンテキスト（エスケープ前）の検索語を <mark> 化する
export function markPlainTextHtml(text: string, terms: string[]): string {
  return termMarker(terms)(esc(text));
}

// 検索語の正規化（空白分割・空除去・重複除去・長大語切り詰め・最大8語）。
// 長大な語を切り詰めるのは、強調用の正規表現が大きくなり過ぎるのを防ぐため。
// スニペット強調・本文マーク・API クエリで共通利用する。
export function normalizeTerms(input: string | string[]): string[] {
  const raw = Array.isArray(input)
    ? input.flatMap((t) => t.split(/\s+/))
    : input.split(/\s+/);
  return [...new Set(raw.filter(Boolean).map((t) => t.slice(0, 100)))].slice(
    0,
    8,
  );
}

// ハイライト済み HTML のタグ部分を避けて検索語だけ <mark> 化する
export function markTermsHtml(html: string, terms: string[]): string {
  const mark = termMarker(terms);
  return html
    .split(/(<[^>]*>)/g)
    .map((chunk, i) => (i % 2 === 1 ? chunk : mark(chunk)))
    .join("");
}

// ---------- Markdown 描画（marked + 自前の安全化） ----------
// パースは marked（GFM）に任せ、XSS 対策として (1) 生 HTML は esc して無効化、
// (2) リンク先は mdSanitizeUrl で危険スキームを拒否、
// (3) コードブロックは従来通り highlightTokens で描画する。
// marked の既定出力タグ（見出し・強調・リスト・引用・表など）は構造由来の
// 安全なものに限られる。画像は外部取得を避けてリンク表示にする。
marked.use({
  breaks: true,
  gfm: true,
  renderer: {
    code({ text, lang }) {
      // lang は `ts title="a.ts"` や `js {1,3}` のように属性まで含む。先頭の言語名だけ使う
      const info = (lang || "").trim().split(/[\s{]/, 1)[0];
      const language = normalizeLang(info.toLowerCase(), text);
      const label = language === "plaintext" ? "TEXT" : language.toUpperCase();
      return `<div class="codeblock"><div class="codelang">${esc(label)}</div><pre><code class="hljs language-${esc(language)}">${highlightTokens(text, language)}</code></pre></div>`;
    },
    codespan({ text }) {
      return `<code class="ic">${esc(text)}</code>`;
    },
    html({ text, block }) {
      // 行の途中のタグは前後の文に続ける。複数行のまとまりは、改行と字下げを保つ要素で包む
      return block
        ? `<div class="raw-html">${esc(text.trimEnd())}</div>`
        : esc(text);
    },
    // marked は <code> / <pre> / <kbd> / <script> の開始タグ以降のテキストを「生 HTML の
    // 内側」とみなし、escaped: true を付けて無加工で出力する。">" で閉じていないタグは
    // html トークンにならずこの経路に入るため、ここで esc しないと要素として挿入される
    text(token) {
      if ("escaped" in token && token.escaped)
        return escKeepEntities(token.text);
      return false; // それ以外は marked の既定（子トークンの描画・エスケープ）に任せる
    },
    link({ href, tokens }) {
      const safe = mdSanitizeUrl(href);
      const label = this.parser.parseInline(tokens ?? []);
      return safe
        ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${label || esc(safe)}</a>`
        : label;
    },
    image({ href, tokens }) {
      const safe = mdSanitizeUrl(href);
      const label = this.parser.parseInline(tokens ?? []);
      return safe
        ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${label || esc(safe)}</a>`
        : label;
    },
  },
});

/** 既存の実体参照（&lt; 等）は残して esc する（marked の既定エスケープと同じ扱い）。
 * 実体参照はテキストにしかならず要素を作れないため、残しても安全 */
function escKeepEntities(text: string): string {
  return text
    .split(/(&(?:#\d{1,7}|#x[\da-f]{1,6}|\w+);)/gi)
    .map((chunk, i) => (i % 2 === 1 ? chunk : esc(chunk)))
    .join("");
}

/** URL をリンク化してよいか判定する（生文字列を受け取り、埋め込み時に esc する） */
function mdSanitizeUrl(url: string): string | null {
  const u = url.trim();
  if (!u || /[\s<>]/.test(u)) return null;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(u);
  // 相対 URL は viewer 内の意図せぬ遷移になるためリンク化しない
  if (!scheme) return null;
  const s = scheme[1].toLowerCase();
  if (s !== "http" && s !== "https" && s !== "mailto") return null;
  return u;
}

export function renderProse(text: string, terms: string[]): string {
  let html: string;
  try {
    html = marked.parse(text, { breaks: true, gfm: true }) as string;
  } catch {
    html = esc(text);
  }
  // 横に長い表がレイアウトを壊さないよう、marked が生成した table を薄くラップする
  html = html
    .replaceAll("<table>", '<div class="md-table-wrap"><table>')
    .replaceAll("</table>", "</table></div>");
  return markTermsHtml(html, terms);
}

export interface ToolPartLike {
  tool?: string;
  input?: string;
}

// read/edit/write の filePath から出力の言語を推定する（他ツールはプレーン表示）
export function toolOutputLang(p: ToolPartLike): string {
  if (p.tool !== "read" && p.tool !== "edit" && p.tool !== "write") {
    return "plaintext";
  }
  try {
    const input: unknown = JSON.parse(p.input || "{}");
    const filePath =
      typeof input === "object" && input !== null
        ? (input as Record<string, unknown>).filePath
        : "";
    const base =
      typeof filePath === "string" ? filePath.split(/[\\/]/).pop() || "" : "";
    const dot = base.lastIndexOf(".");
    const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
    return lookupLang(EXT_TO_LANG, ext) ?? "plaintext";
  } catch {
    return "plaintext";
  }
}
