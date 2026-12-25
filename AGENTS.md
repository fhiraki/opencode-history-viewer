# AGENTS.md

## 構成
- `src/server.ts` … プロセス起動（DB オープン・loopback 待受・終了処理）。esbuild で `dist/` にバンドルして実行
- `src/handler.ts` … HTTP ルーティング／ハンドラ（`createHandler`。テストから実 HTTP サーバーに載せて検証する）
- `src/db.ts` … SQLite アクセス層（全クエリはここ）
- `src/client/` … UI（`app.ts` + `highlight.ts`）。esbuild で `public/dist/` にバンドル
- `src/shared/` … DOM 非依存の純粋関数（`format.ts` 整形系＋`nav.ts` ナビ判定＋`validate.ts` 入力正規化）。`test/` から直接 import される
- `public/` … `index.html` + `style.css`（手書き）
- `scripts/` … `build.mjs`（本番ビルド）／`dev.mjs`（watch＋サーバー管理）／`esbuild.config.mjs`（共有設定）
- `public/dist/` と `dist/` はビルド成果物で編集禁止。修正は必ず `src/` 側に行う

## コマンド
- Node >= 24 必須（`node:sqlite` の `DatabaseSync` を使用）
- `npm install` 必須。ランタイム依存はゼロ。新規ライブラリは devDependencies に追加し、esbuild（`scripts/esbuild.config.mjs` の client/server）でバンドルする。`dependencies` には入れない
- devDependencies 追加時は `package.json` の `allowScripts`（name-only）で承認する。未承認だと `npm install` が警告付きになる（手順は README 英日の開発節）
- `npm start`（`prestart` で自動ビルド）/ `npm run dev`（esbuild watch＋`node --watch`）/ `npm run build`
- `scripts/build.mjs` は成果物の削除・解決を `import.meta.dirname` 基準（`absWorkingDir` で entryPoints/outdir も揃える）で行い、CWD に依存しない（CWD 相対だと別ディレクトリ実行でそのプロジェクトの `dist/` を消す）
- `PORT`（既定 8083）、`OPENCODE_DB` で DB パス上書き可
- README は英日2部構成。機能や API を変えたら両方の記述を更新する

## DB ルール（厳守）
- 実 DB は必ず `new DatabaseSync(path, { readOnly: true })` で開く。書き込み・マイグレーション・VACUUM 禁止
- 既定パス: `$XDG_DATA_HOME/opencode/opencode.db`（未設定なら `~/.local/share/opencode/opencode.db`）。opencode 本体が XDG_DATA_HOME を優先するため揃えている（同梱バイナリで確認）。`OPENCODE_DB` が最優先
- `event` テーブルは絶対に触らない（DB の大部分を占める。執筆時点で DB 約11GB）。`session` / `message` / `part` のみ使う
- タイムスタンプは ms epoch。タイムラインの日別集計はサーバーローカル日付でバケット化（SQL 側で `date(...,'localtime')` 集計し、全行を JS に載せない）
- `server.listen(PORT, "127.0.0.1")` とレスポンスの `SECURITY_HEADERS`（CSP 等）は維持する（履歴を LAN に出さない）。listen には `error` リスナを付け、EADDRINUSE は日本語で案内して `db.close()` 後に終了する（未処理のままだとスタックトレース付きで異常終了する）
- `node:sqlite` は同期 API。重いクエリはイベントループを止めて他リクエストも待たせるため、全走査・全行 `json_extract` を避け、prefix 絞り込み（下記）と索引を使う

## HTTP（`src/handler.ts`）
- `Host` がループバック（`127.0.0.1` / `localhost` / `[::1]`、ポート付き可）でなければ全ルート（API・静的・SPA フォールバック）で 403。DNS rebinding 対策。ルーティングの先頭に置く
- メソッドは GET/HEAD のみ。それ以外は 405 + `Allow: GET, HEAD`。HEAD はステータス・ヘッダ・Content-Length を GET と同じにしてボディだけ捨てる
- 拡張子付きの欠落パスは 404（SPA フォールバックしない＝ビルド漏れを無言で隠さない）。フォールバックは「stat で不在と確認した拡張子なしパス」だけ。実在するディレクトリは 404、不在以外の stat エラー（EACCES 等）は 500
- stat 成功後の read 失敗（EACCES/EIO）は 500。index.html の 200 に化けさせない
- プレーン応答（400/403/404/405/500）は `sendText` 経由にし、`Content-Type: text/plain; charset=utf-8` と `SECURITY_HEADERS` を必ず付ける
- `//` 始まりのリクエストターゲットは `parseQuery` の前に 400（`new URL` がプロトコル相対 URL と解釈し pathname を取り違える）
- 静的ファイルは realpath を publicDir 配下で再検証してから配信（`resolveStaticPath` の辞書上チェックだけでは symlink を通り抜けられる）

## SQLite の落とし穴
- `node:sqlite` のバインドはスプレッドのみ: `.all(...params)`。配列渡し `.all(arr)` は `Unknown named parameter '0'` で失敗する
- `part.data` / `message.data` は JSON 文字列。`json_extract(data, '$.type')` を巨大テーブルの全行に適用しない（下記の prefix 判定を先に使う）。JS 側の `JSON.parse` は `parseJsonSafe` 経由で行う
- `substr(p.data,1,N)` を `JSON.parse` すると切断位置で壊れる。断片取得は `json_extract`＋`substr`（例: `substr(json_extract(p.data,'$.text'),1,200)`）で行う
- 一覧の per-session 取得に全体 `ORDER BY`＋`LIMIT` を使わない（先頭セッションに枠を奪われる＋低速）。`session_id` 索引の効く window 関数で2発（user 先頭＋全体先頭）にバッチ化する。N+1 分割は 50件で約800ms のため避ける
- `session.model` も JSON 文字列（`{"id","providerID","variant"}`。旧形式はプレーン文字列）。表示は `parseModel` 経由にし、生 JSON を出さない
- モデル別のコスト集計は message 単位で行う（`session.model` は最終選択モデルのため、マルチモデルセッションの按分に使うと誤集計になる）
- LIKE 検索は `escapeLike`（`%_\\`）＋ `ESCAPE '\\'` 必須。生 JSON への LIKE は `type` 等のキー名に当たるため、prefilter の後に表示対象フィールド（`$.text` / tool の title・input・error・output / `$.files`）だけを照合する。`$.state` を丸ごと照合しない（`output`・`completed` 等がほぼ全ツールに当たる）。title と output の選び方は `normalizePart` と揃える（`metadata.output` は output が空のときだけ）。text・title・error・output は復号済み文字列なので素の語、prefilter と input（`->` で取り出す）・`$.files` は JSON テキストなので `jsonEscape` 済みの語で照合する（素の語だと `"foo"` や `C:\dir` が 0 件になる）
- 複数行を対象に `json_extract` するクエリは `withJsonGuard` で実行する。不正な JSON が1行あるだけで検索・Stats が 500、一覧プレビューが全滅するため、失敗時だけ `CASE WHEN json_valid(...)` で壊れた行を除いて再実行する。`json_valid` を常時付けない（解析が2回になり、ヒットの多い検索が約2倍遅くなる）。`AND json_valid(...)` は評価順が保証されないので使わない
- 一覧・検索の `ORDER BY` には同値対策で `id DESC` を第2キーに付ける（`time_updated`・`time_created` は重複し得る）
- 巨大 JSON を全行に `json_extract` しない。`part.data` は `{"type":...}` が先頭固定なので `substr(data,1,N)` の prefix 判定（prefix の substr は行全体を実体化しない）で絞り、文字列処理で取り出す。キー順が異なる非正規形だけ `json_extract` にフォールバックする（`getStats` の toolUsage）
- `message.data` の role は先頭付近（実測 最長 46B）。`substr(data,1,512) LIKE '%"role":"assistant"%'` で絞ってから `MATERIALIZED` CTE 内で `json_extract` 集計する（perModel は 0.5〜0.8 秒 → 0.2 秒）
- 検索は `COUNT(*) OVER ()` を取得 CTE に同居させ、全走査を1回にする（従来は COUNT と取得で2回）。offset 超過で 0 件のときだけ数え直して total を保証する
- 一覧プレビューは `substr(p.data,1,14) = '{"type":"text"'` を先頭に置き、tool 出力の JSON パースを避ける（実測 2.3 倍）
- 巨大出力を返さない caps を維持する: 本文 8000・tool 入力 4000/出力 8000・**tool title 1000**・tool error と応答の error message 8000・検索は `json_extract` 抜き出し＋`substr`（text 8000・input 4000・error 8000・output/meta 8000・files 2000・title 1000）。1165発言セッションで約5MBになる
- `file` パート（添付）は filename と mime だけを返す。`url` は data URL で本体を base64 のまま持つことがあるため返さない
- `/api/sessions` の `from`/`to` は「期間内に作成したか、期間内に発言がある」セッションに絞る。`getTimeline` の日別セッション数と同一基準で、片方だけ変えると日クリックの件数がずれる（作成日だけだと、続きの発言しかない日の一覧が空になる）。`time_updated` は使わない。発言の有無は `message` の索引 `(session_id, time_created, id)` を使う `EXISTS` で引く。cost は二重に数えないよう作成日にだけ計上する
- ただし **caps は表示・転送量の制限であり、検索の一致判定には掛からない**（text・tool input/output・title 共通の方針）。ヒット語が caps 外にある場合はスニペットはフィールド先頭を返す。片側だけ caps を掛けると判定と表示が食い違うので、方針を変えるなら全フィールドを揃えること
- `getSessionDetail` は `message.data` を JS で全文 `JSON.parse` しない。SELECT 内の `json_extract` で role/agent/modelID/tokens/cost/finish と error の name・message を抜き（`$.error` 丸ごとは取らない。APIError は `data.responseBody` に応答本文を持つ）、本文 `data` カラムは SELECT に含めない（巨大メッセージで 0.4 秒の同期停止 → 0.06 秒。実測）。`part.data` は引き続き `parseJsonSafe`（ルートが null・非オブジェクトなら fallback）。ただし `json_extract` は**不正な JSON で throw** するため、その場合だけ従来の `SELECT data` ＋ `parseJsonSafe` 経路に try/catch でフォールバックする（1行の破損で detail 全体が 500 にならないように）
- `json_extract` は JSON の true/false を 1/0、object/array を JSON テキストとして返す。message meta では bool・object が来ない前提（実 DB 34,968 行で該当 0 件を確認済み）。厳密な型が必要になったら `json_type` で吸収する

## 検証（Biome + tsc + node:test）
- `npm run check` が正（Biome＋`tsc --noEmit`＋`node --test test/*.test.ts`）。修正は `npm run format`
- テストを絞る: `node --test test/db.test.ts` / `node --test --test-name-pattern="getStats" test/*.test.ts`
- Node 24 は `--test` のディレクトリ指定不可のため glob 形式を維持する（CI は 24/26 マトリクス）。`engines >= 24` の下限保証を崩さない。`--test-timeout=60000` は無応答回帰で CI が無限待ちに潰れないための保険。削除しない
- 日付表示のテストは固定 epoch で assert しない（CI は UTC で日付がずれる）。`new Date(2026, 8, 18, 12, 0)` のようにローカル時刻で組み立てる
- テストに個人のパスをハードコードしない（public リポジトリのため）。ホーム配下は `os.homedir()` から組み立てる
- `biome.json` はスペースインデント（既存コードに合わせている。tab に変えない）
- `tsconfig` の `types: ["node"]` は消さない（外すと `node:sqlite` 等の型解決が壊れる）
- TS は消去可能構文のみ（`erasableSyntaxOnly`）。import は `.ts` 拡張子付きで書く
- `test/` から import されるモジュールはトップレベルで DOM に触らない（`node --test` が TS を直接実行するため）
- main への push と PR 時に `.github/workflows/check.yml` が `npm run check`＋`npm run build` を実行する（push の対象を main に絞っている＝他ブランチへの直接 push は CI が走らない）
- `test/fixture.ts` は `:memory:` の共有フィクスチャ（`*.test.ts` ではないのでテスト実行対象外）。HTTP は `handler.test.ts` が一時ポートで実サーバーを立てて検証する（`parseQuery` は不正 URL で throw しないこと）
- 新規 API の数値・ID パラメータは `clampInt` / `clampMs` / `isValidId` で正規化する（素の `Number()` は NaN・負数を通し SQLite エラーや 500 の元になる）。`limit` は下限1
- 日本語クエリは必ず URL エンコードする（素の `curl "...?q=日本語&limit=3"` はシェルが `&` を解釈して壊れる）。`curl -G --data-urlencode "q=..."` を使う
- API: `/api/health` `/api/projects` `/api/sessions` `/api/session/:id` `/api/search` `/api/timeline` `/api/stats`
- 静的配信の SPA フォールバック（`index.html`）とパストラバーサルガード（`resolveStaticPath`）は残す。素朴な `startsWith(PUBLIC_DIR)` は sibling ディレクトリで突破されるため sep 付き照合が必須

## UI（`public/`）
- UI 文言は英語に統一（DB 由来のセッション内容を除く）。数値表示はコンパクト表記（`fmtCount`: k/M/B）。正確値は `title` 属性に `fmtExact`（`en-US` 3 桁区切り）で保持する
- `message.data` の `tokens` の実形状は `{input, output, reasoning, cache:{read,write}}`（**`total` キーは無い**）。ヘッダのトークン表示は `shared/format.ts` の `tokensTotal`（input+output+reasoning の合計、`total` は旧形式フォールバック）を使い、0 のときは表示しない
- タイムラインの日別絞り込み中（`state.timelineDay`）は一覧要求を `sort=created` にし、行の日付表示も `Created` を付けて `time_created` を使う（並びと表示を揃える。前日以前から続けたセッションも載るため、何の日付かを明示する）
- セッション詳細の構造は `.turn`（1往復）＞ `.msg` ＞ 回答カード（`.part.answer`）＋作業ログ（`details.worklog`）。回答なし assistant は `<details class="msg work-only">`（msg-head 一体型 summary）。`message.data.error` で終わった assistant は、回答が無くても通常の `.msg` にして `.part.msg-error` を作業ログの外に出す（パーツが無い発言でも消さない）。`.msg` はやり取りナビ（`buildNav`＋`resolveNavIndex`）のアンカーなので剥がさない。構造変更時はスクロール同期（`toggle`・`resize` での再同期）を確認する
- シンタックスハイライトは highlight.js（必要言語のみ `highlight.ts` で登録＋esbuild バンドル）。Markdown 描画は marked（GFM）＋自前の安全化（生 HTML 無効化・URL スキーム制限＋相対 URL のリンク化拒否・コード描画は `highlightTokens`）。外部 CDN は CSP（`default-src 'self'`）で遮断されるため使えない
- 生 HTML の無効化は marked の `html` と `text` の両レンダラーで行う。`<code>` 等の後ろにある閉じていないタグは `html` ではなく `escaped: true` の `text` として無加工で届くため、`text` 側の esc を外さない。ブロックの HTML は `.raw-html` で包んで改行と字下げを保つ
- コードフェンスの言語名は情報文字列の先頭の語だけを使う（`ts title="a.ts"` 等）。言語の表は `lookupLang` で引く（素の `table[key]` は `constructor` 等で関数を返し、発言全体が未整形になる）
- タブのスライド式インジケーターは JS で位置計算（`moveTabIndicator`）＋ CSS transition。`resize` と `document.fonts.ready` でも再計算する
- 検索語の `<mark>` 化はエスケープ後の HTML に対して行うため、`termMarker` で実体参照（`&lt;` 等）を読み飛ばす（`lt` の検索で `<` が `&lt;` と表示されるのを防ぐ）。別の置換を足さない
- `state.project` の変更は `setProject` 経由で行う（一覧と検索の両方のページ位置を戻し、選択欄と Search・Timeline の `.project-scope`〔絞り込み中の表示兼解除ボタン〕を揃える）
- ページ送りボタンは対象ページがない場合 `disabled` にする（セッション一覧・検索結果とも）。`button:disabled` のスタイルは `style.css` に定義済み
- ツール詳細・作業ログ等の `<details>` は閉状態で描画する（巨大セッションの描画コスト対策）。`open` を付けない
- ツール入出力の highlight.js は描画時に一括実行しない。`.lazy-hl`＋`data-lang` のプレースホルダ（エスケープ済みテキスト）で描画し、`toggle` で `hydrateLazyHighlights` が開いた分だけハイライトする
- ナビのアンカー位置は `navOffsets`（コンテナ内容座標）にキャッシュし、`details` 開閉・`resize`・`fonts.ready` で無効化する。スクロール毎に全アンカーの `getBoundingClientRect` を測らない
- ナビのボタンで移動中（`navMove`）と、今の番号の着地点（`navLanding`）にいる間は、スクロール同期で `navPos` を変えない（末尾の短い発言は上端まで届かず、位置だけで判定すると番号が戻る）
- Stats は同一ページ表示中 `statsCache` を使う（Sessions の Reload で破棄）。タブ切替のたびに再取得しない
- 検索結果は条件（`searchParams`）が同じなら DOM を残し、Search タブへ戻っても再検索しない（`searchShown`。Reload と検索の失敗で破棄）。結果はページ全体のスクロールで読むため、位置は `searchScrollY` で戻す
- セッション一覧の更新は `renderSessionList`（innerHTML 全生成）と `updateSessionMeta` / `syncSelection`（件数・ページ情報・選択 class のみ）に分離。選択変更のたびに全再構築しない（スクロール位置と DOM 構築コスト）。表示条件が変わったときだけ `resetListScroll` で先頭に戻す（非表示タブでは scrollTop が効かないため `switchTab` からも呼ぶ）。詳細ペインへの `focus` は検索ジャンプ時のみ（一覧クリックで奪うと Shift+Tab が一覧末尾へ飛ぶ）
