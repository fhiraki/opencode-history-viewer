// やり取りナビのスクロール同期用ヘルパー（DOM 非依存の純粋関数）。

// 移動先を上端に揃えるときに空ける余白 px
const NAV_LANDING_GAP = 12;

// アンカー（内容座標 offset）へ移動したときの scrollTop。末尾付近は maxScroll で止まる
export function navLanding(offset: number, maxScroll: number): number {
  return Math.max(0, Math.min(offset - NAV_LANDING_GAP, maxScroll));
}

// 着地点にいるか。scrollTop は小数や画素単位に丸められるため、わずかな差を許す
export function isAtLanding(scrollTop: number, landing: number): boolean {
  return Math.abs(scrollTop - landing) <= 2;
}

// tops: 各アンカーのコンテナ上端からの相対位置（el.getBoundingClientRect().top - container.getBoundingClientRect().top）。
// threshold: 「現在位置」とみなす上端からの許容距離 px。moveNav の着地点（12px）より大きめに取る。
export function resolveNavIndex(tops: number[], threshold: number): number {
  if (tops.length === 0) return 0;
  const limit = Number.isFinite(threshold) ? threshold : 0;
  let lo = 0;
  let hi = tops.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tops[mid] <= limit) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  // 先頭アンカーより上（ヘッダー領域）にいる場合は先頭を選択中にする
  return found < 0 ? 0 : found;
}
