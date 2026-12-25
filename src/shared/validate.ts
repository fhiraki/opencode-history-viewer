import path from "node:path";

// サーバーとテストで共有する純粋関数群（DOM・DB・FS に触らない）。
// server.ts から切り出し、test/ から直接 import して検証できるようにする。

export function parsePort(raw: string | undefined, fallback = 8083): number {
  // 切り捨ててから判定する。先に判定すると 0.5 が 0（OS が選ぶ任意のポート）になる
  const n = Math.floor(Number(raw ?? fallback));
  if (!Number.isFinite(n) || n < 1 || n > 65535) return fallback;
  return n;
}

/**
 * クエリ数値を [min, max] の有限整数に正規化する（NaN・Infinity を排除）。
 * `raw` が null または trim して空文字列（例: `?limit=`）なら下限ではなく
 * 既定値 `def` を返す。空白を含む数値（例: `" 10 "`）は trim して評価する。
 */
export function clampInt(
  raw: string | null,
  def: number,
  max: number,
  min = 0,
): number {
  const s = (raw ?? "").trim();
  const n = s === "" ? def : Number(s);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(Math.floor(n), min), max);
}

/**
 * ms epoch を有限の非負整数に正規化する（不正値は 0 = 無指定扱い）。
 * `raw` が null または trim して空文字列（例: `?from=`）も 0 = 未指定として扱う。
 * これは従来からの挙動（`Number("")` が 0 を返す）の明記であり、挙動変更は無い。
 */
export function clampMs(raw: string | null): number {
  const s = (raw ?? "").trim();
  const n = s === "" ? 0 : Number(s);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/** セッション/プロジェクト ID として妥当な文字だけ通す（巨大入力・制御文字を排除） */
export function isValidId(id: string): boolean {
  return id.length >= 1 && id.length <= 128 && /^[A-Za-z0-9_-]+$/.test(id);
}

/**
 * 静的ファイルの解決。null は不正リクエスト（400）、"forbidden" は 403 を表す。
 * publicDir を引数で受け取る純粋関数にし、テスト可能にする。
 */
export function resolveStaticPath(
  pathname: string,
  publicDir: string,
): string | null | "forbidden" {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const rel = decoded === "/" ? "/index.html" : decoded;
  // "." 付きで publicDir 基準に解決し、外側への脱出を封じる
  const filePath = path.resolve(publicDir, `.${rel}`);
  if (
    filePath !== publicDir &&
    !filePath.startsWith(`${publicDir}${path.sep}`)
  ) {
    return "forbidden";
  }
  return filePath;
}

export function parseQuery(url: string | undefined): {
  pathname: string;
  params: URLSearchParams;
} {
  // 絶対形式の不正 URL（例: "http://["）で new URL が投げると
  // リクエストハンドラ全体が落ちるため、ここで安全側に倒す
  try {
    const u = new URL(url ?? "/", "http://localhost");
    return { pathname: u.pathname, params: u.searchParams };
  } catch {
    return { pathname: "/", params: new URLSearchParams() };
  }
}
