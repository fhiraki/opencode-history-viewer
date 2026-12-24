import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isAtLanding, navLanding, resolveNavIndex } from "../src/shared/nav.ts";

describe("resolveNavIndex", () => {
  it("returns 0 when there are no anchors", () => {
    assert.equal(resolveNavIndex([], 80), 0);
  });
  it("stays on the first anchor above the header area", () => {
    assert.equal(resolveNavIndex([150, 400, 900], 80), 0);
  });
  it("picks the last anchor above the threshold line", () => {
    assert.equal(resolveNavIndex([12, 50, 400], 80), 1);
    assert.equal(resolveNavIndex([-200, -50, 10], 80), 2);
  });
  it("pins to the last anchor once scrolled past the end", () => {
    assert.equal(resolveNavIndex([-900, -400, -10], 80), 2);
  });
  it("treats the threshold as inclusive", () => {
    assert.equal(resolveNavIndex([10, 80, 200], 80), 1);
    assert.equal(resolveNavIndex([10, 81, 200], 80), 0);
  });
  it("falls back to a zero threshold for non-finite values", () => {
    // NaN は比較が全部 false になるため limit 0 と同値（先頭より上＝先頭選択）
    assert.equal(resolveNavIndex([-30, -10, 5], Number.NaN), 1);
    assert.equal(resolveNavIndex([10, 20, 30], Number.NaN), 0);
    // Infinity は全アンカーを通過して末尾へ張り付くのを防ぐ
    assert.equal(resolveNavIndex([10, 20, 30], Number.POSITIVE_INFINITY), 0);
    assert.equal(resolveNavIndex([-30, -10, 5], Number.POSITIVE_INFINITY), 1);
  });
});

describe("navLanding", () => {
  it("leaves a small gap above the anchor", () => {
    assert.equal(navLanding(500, 2000), 488);
  });
  it("stops at the ends of the scroll range", () => {
    assert.equal(navLanding(5, 2000), 0);
    assert.equal(navLanding(1990, 1800), 1800);
    assert.equal(navLanding(300, 0), 0);
  });
});

describe("isAtLanding", () => {
  it("allows for sub-pixel rounding of scrollTop", () => {
    assert.equal(isAtLanding(488.5, 488), true);
    assert.equal(isAtLanding(470, 488), false);
  });
  it("recognizes the last short messages that cannot reach the top", () => {
    // 末尾の3件はどれも最下部（1800）が着地点。位置だけの判定では手前の番号になる
    const offsets = [0, 900, 1850, 1900, 1950];
    assert.equal(resolveNavIndex(offsets, 1800 + 80), 2);
    for (const offset of offsets.slice(2)) {
      assert.equal(isAtLanding(1800, navLanding(offset, 1800)), true);
    }
    assert.equal(isAtLanding(1800, navLanding(offsets[1], 1800)), false);
  });
});
