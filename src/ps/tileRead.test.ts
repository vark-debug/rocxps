import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_TILE_PIXELS,
  blitGrayTileInto,
  blitTileInto,
  computeSendReadGeometry,
  extendRgbaToRegion,
  planTiles,
  toRgba,
} from "./tileRead";

const area = (r: { left: number; top: number; right: number; bottom: number }) =>
  (r.right - r.left) * (r.bottom - r.top);

/** 生成 RGBA 像素：每个像素的 R/G/B 由坐标决定，便于校验拼接是否为原图。 */
const makeRgba = (w: number, h: number, ox = 0, oy = 0): Uint8Array => {
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      out[p] = (x + ox) & 0xff;
      out[p + 1] = (y + oy) & 0xff;
      out[p + 2] = ((x + ox) * 7 + (y + oy)) & 0xff;
      out[p + 3] = 255;
    }
  }
  return out;
};

describe("planTiles", () => {
  it("8000×2000 按 1MP 上限切成整宽条带，无缝覆盖且不超上限", () => {
    const bounds = { left: 0, top: 0, right: 8000, bottom: 2000 };
    const tiles = planTiles(bounds, MAX_TILE_PIXELS);
    // 8000 × 131 = 1,048,000 ≤ 1,048,576；2000 / 131 → 16 条
    assert.equal(tiles.length, 16);
    assert.equal(tiles[0].left, 0);
    assert.equal(tiles[0].right, 8000);
    assert.equal(tiles[0].top, 0);
    assert.equal(tiles[0].bottom, 131);
    assert.deepEqual(tiles.at(-1), { left: 0, top: 1965, right: 8000, bottom: 2000 });

    let covered = 0;
    let prevBottom = bounds.top;
    for (const t of tiles) {
      assert.ok(area(t) <= MAX_TILE_PIXELS, `块面积超限：${area(t)}`);
      assert.equal(t.left, bounds.left);
      assert.equal(t.right, bounds.right);
      assert.equal(t.top, prevBottom); // 无重叠、无缝隙
      prevBottom = t.bottom;
      covered += area(t);
    }
    assert.equal(covered, area(bounds));
    assert.equal(prevBottom, bounds.bottom);
  });

  it("非零原点（补边模式负坐标）保持绝对坐标", () => {
    const bounds = { left: -8, top: 8, right: 7992, bottom: 2008 };
    const tiles = planTiles(bounds, 1_000_000);
    assert.equal(tiles[0].left, -8);
    assert.equal(tiles[0].top, 8);
    assert.equal(tiles.at(-1)?.bottom, 2008);
    assert.deepEqual(tiles.at(-1)?.right, 7992);
  });

  it("区域小于单块上限时只切一块", () => {
    const tiles = planTiles({ left: 10, top: 20, right: 34, bottom: 30 }, MAX_TILE_PIXELS);
    assert.deepEqual(tiles, [{ left: 10, top: 20, right: 34, bottom: 30 }]);
  });

  it("宽度本身超过上限时同时拆列，每块不超上限", () => {
    const tiles = planTiles({ left: 0, top: 0, right: 200, bottom: 10 }, 50);
    assert.equal(tiles.length, 40); // 4 列 × 10 行
    for (const t of tiles) assert.ok(area(t) <= 50, `块面积超限：${area(t)}`);
  });

  it("空区域或非法上限抛错", () => {
    assert.throws(() => planTiles({ left: 0, top: 0, right: 0, bottom: 10 }));
    assert.throws(() => planTiles({ left: 0, top: 0, right: 10, bottom: 0 }));
    assert.throws(() => planTiles({ left: 0, top: 0, right: 10, bottom: 10 }, 0));
  });
});

describe("toRgba", () => {
  it("4 通道原样返回", () => {
    const rgba = makeRgba(2, 2);
    assert.equal(toRgba(rgba, 2, 2), rgba);
  });

  it("3 通道补 alpha=255", () => {
    const rgb = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const out = toRgba(rgb, 2, 1);
    assert.ok(out);
    assert.deepEqual(Array.from(out), [1, 2, 3, 255, 4, 5, 6, 255]);
  });

  it("通道数不符返回 null", () => {
    assert.equal(toRgba(new Uint8Array(2 * 1), 2, 1), null);
  });
});

describe("blitTileInto", () => {
  it("按偏移拼接，未覆盖区域保持 0", () => {
    const tile = makeRgba(2, 2);
    const dst = new Uint8Array(4 * 4 * 4);
    blitTileInto(dst, 4, 4, tile, 2, 2, 1, 2);
    // (1,2) 起 2×2 已被覆盖
    const p = (2 * 4 + 1) * 4;
    assert.deepEqual(Array.from(dst.subarray(p, p + 4)), [0, 0, 0, 255]);
    // 未覆盖的 (0,0) 仍为全 0（含 alpha）
    assert.deepEqual(Array.from(dst.subarray(0, 4)), [0, 0, 0, 0]);
  });

  it("sourceBounds 收紧后的偏移正确落位", () => {
    // 请求 4×4 的块，实际只返回 2×2（左上有 1px 空白）
    const tile = makeRgba(2, 2, 1, 1);
    const dst = new Uint8Array(4 * 4 * 4);
    blitTileInto(dst, 4, 4, tile, 2, 2, 1, 1);
    const p = (1 * 4 + 1) * 4;
    assert.equal(dst[p], 1);
    assert.equal(dst[p + 1], 1);
  });

  it("越界自动裁剪（负偏移 / 右侧溢出）", () => {
    const tile = makeRgba(4, 2);
    const dst = new Uint8Array(3 * 2 * 4);
    blitTileInto(dst, 3, 2, tile, 4, 2, -1, 0);
    // 源 x=1 落到 dst x=0
    assert.equal(dst[0], 1);
    assert.equal(dst[2 * 4], 3);

    const dst2 = new Uint8Array(3 * 2 * 4);
    blitTileInto(dst2, 3, 2, tile, 4, 2, 2, 0);
    // 只有源 x=0 落位到 dst x=2
    assert.equal(dst2[2 * 4], 0);
    assert.equal(dst2[2 * 4 + 1], 0);
  });

  it("行偏移越界时整块跳过", () => {
    const tile = makeRgba(2, 2);
    const dst = new Uint8Array(2 * 2 * 4);
    blitTileInto(dst, 2, 2, tile, 2, 2, 0, 5);
    assert.deepEqual(Array.from(dst), new Array(16).fill(0));
  });

  it("像素长度与块尺寸不符抛错", () => {
    assert.throws(() => blitTileInto(new Uint8Array(8), 2, 1, new Uint8Array(7), 2, 1, 0, 0));
  });
});

describe("分块拼接还原整图", () => {
  it("8000×2000 逐块取图拼接后与整图逐字节一致", () => {
    const w = 8000;
    const h = 2000;
    const full = makeRgba(w, h);
    const dst = new Uint8Array(w * h * 4);
    for (const t of planTiles({ left: 0, top: 0, right: w, bottom: h }, MAX_TILE_PIXELS)) {
      const tw = t.right - t.left;
      const th = t.bottom - t.top;
      const tile = new Uint8Array(tw * th * 4);
      for (let y = 0; y < th; y++) {
        const from = ((t.top + y) * w + t.left) * 4;
        tile.set(full.subarray(from, from + tw * 4), y * tw * 4);
      }
      blitTileInto(dst, w, h, tile, tw, th, t.left, t.top);
    }
    // 64MB 逐元素断言过慢：用字节校验和 + 首尾/分块边界行抽样精确比对
    const checksum = (a: Uint8Array) => {
      let x = 0x811c9dc5;
      for (let i = 0; i < a.length; i++) {
        x = (x ^ a[i]) >>> 0;
        x = Math.imul(x, 0x01000193) >>> 0;
      }
      return x;
    };
    assert.equal(dst.length, full.length);
    assert.equal(checksum(dst), checksum(full));
    for (const y of [0, 130, 131, 1999]) {
      assert.deepEqual(dst.subarray(y * w * 4, (y + 1) * w * 4), full.subarray(y * w * 4, (y + 1) * w * 4));
    }
  });
});

describe("extendRgbaToRegion", () => {
  it("补边按边缘像素延展", () => {
    const src = makeRgba(2, 2);
    const out = extendRgbaToRegion(src, 2, 2, 4, 4, 1, 1);
    // 左上角应复制源 (0,0)
    assert.deepEqual(Array.from(out.subarray(0, 4)), Array.from(src.subarray(0, 4)));
    // 右下角应复制源 (1,1)
    const last = (3 * 4 + 3) * 4;
    assert.deepEqual(
      Array.from(out.subarray(last, last + 4)),
      Array.from(src.subarray((1 * 2 + 1) * 4, (1 * 2 + 1) * 4 + 4)),
    );
  });

  it("负偏移（虚拟区域在画布左上之外）也正确延展", () => {
    const src = makeRgba(2, 2);
    const out = extendRgbaToRegion(src, 2, 2, 4, 4, -1, -1);
    // dst(0,0) 对应 src(1,1)（负偏移 = 目标整体右移/下移一格）
    const d0 = 0;
    const s11 = (1 * 2 + 1) * 4;
    assert.deepEqual(Array.from(out.subarray(d0, d0 + 4)), Array.from(src.subarray(s11, s11 + 4)));
    // dst(2,2) 也对应 src(1,1)（越界被夹到边缘）
    const p = (2 * 4 + 2) * 4;
    assert.deepEqual(Array.from(out.subarray(p, p + 4)), Array.from(src.subarray(s11, s11 + 4)));
    // dst(3,3) 仍夹在 src(1,1)
    const last = (3 * 4 + 3) * 4;
    assert.deepEqual(Array.from(out.subarray(last, last + 4)), Array.from(src.subarray(s11, s11 + 4)));
  });

  it("同尺寸同偏移返回逐字节一致的拷贝", () => {
    const src = makeRgba(3, 2);
    const out = extendRgbaToRegion(src, 3, 2, 3, 2, 0, 0);
    assert.deepEqual(out, src);
  });
});

describe("blitGrayTileInto", () => {
  /** 生成灰度像素：值由坐标决定，便于校验落位。 */
  const makeGray = (w: number, h: number, ox = 0, oy = 0): Uint8Array => {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        out[y * w + x] = (x + ox) * 3 + (y + oy) * 7 + 1;
      }
    }
    return out;
  };

  it("按偏移拼接，未覆盖区域保持 0", () => {
    const tile = makeGray(2, 2);
    const dst = new Uint8Array(4 * 4);
    blitGrayTileInto(dst, 4, 4, tile, 2, 2, 1, 2);
    assert.equal(dst[2 * 4 + 1], tile[0]);
    assert.equal(dst[3 * 4 + 2], tile[1 * 2 + 1]);
    assert.equal(dst[0], 0); // 未覆盖
    assert.equal(dst[1], 0);
  });

  it("蒙版分块整读等价：逐块拼接与整图逐字节一致", () => {
    const w = 500;
    const h = 400;
    const full = makeGray(w, h);
    const dst = new Uint8Array(w * h);
    // 模拟 captureMask：每块单独 getSelection → 实际返回区可能被收紧（这里
    // 模拟左/上各缺一列的行为由偏移落位吸收）
    for (const t of planTiles({ left: 0, top: 0, right: w, bottom: h }, 30_000)) {
      const tw = t.right - t.left;
      const th = t.bottom - t.top;
      const tile = new Uint8Array(tw * th);
      for (let y = 0; y < th; y++) {
        const from = (t.top + y) * w + t.left;
        tile.set(full.subarray(from, from + tw), y * tw);
      }
      blitGrayTileInto(dst, w, h, tile, tw, th, t.left, t.top);
    }
    assert.deepEqual(dst, full);
  });

  it("返回区收紧（左上被裁）时按偏移落位", () => {
    const tile = makeGray(2, 2, 1, 1); // 内容对应原图 (1,1) 起
    const dst = new Uint8Array(4 * 4);
    blitGrayTileInto(dst, 4, 4, tile, 2, 2, 1, 1);
    assert.equal(dst[1 * 4 + 1], tile[0]);
  });

  it("负偏移与右侧溢出自动裁剪", () => {
    const tile = makeGray(4, 2);
    const dst = new Uint8Array(3 * 2);
    blitGrayTileInto(dst, 3, 2, tile, 4, 2, -1, 0);
    assert.equal(dst[0], tile[1]);
    const dst2 = new Uint8Array(3 * 2);
    blitGrayTileInto(dst2, 3, 2, tile, 4, 2, 2, 0);
    assert.equal(dst2[2], tile[0]);
  });

  it("行偏移越界整块跳过；长度不符抛错", () => {
    const tile = makeGray(2, 2);
    const dst = new Uint8Array(2 * 2);
    blitGrayTileInto(dst, 2, 2, tile, 2, 2, 0, 5);
    assert.deepEqual(Array.from(dst), [0, 0, 0, 0]);
    assert.throws(() => blitGrayTileInto(new Uint8Array(4), 2, 2, new Uint8Array(3), 2, 2, 0, 0));
  });
});

describe("computeSendReadGeometry", () => {
  it("无补边（clip==expanded）时整幅直读：偏移 0、尺寸=送图尺寸", () => {
    const g = computeSendReadGeometry(8000, 4500, 8000, 4500, 0, 0, 1344, 768);
    assert.deepEqual(g, { sendClipW: 1344, sendClipH: 768, sendOffX: 0, sendOffY: 0 });
  });

  it("有补边时按比例换算并右/下边缘贴合", () => {
    // expanded 8800×4950（画布 8000×4500 右/下各补 800/450），clip 占左上
    // 8000×4500：offX=offY=0，scale = 1344/8800
    const g = computeSendReadGeometry(8800, 4950, 8000, 4500, 0, 0, 1344, 768);
    assert.ok(g);
    // clip 不触右/下边缘 → 无贴合修正，纯 round
    assert.equal(g.sendOffX, 0);
    assert.equal(g.sendOffY, 0);
    assert.equal(g.sendClipW, Math.round((8000 * 1344) / 8800));
    assert.equal(g.sendClipH, Math.round((4500 * 768) / 4950));
    assert.ok(g.sendClipW + g.sendOffX <= 1344);
  });

  it("clip 触到 expanded 右/下边缘时强制贴合（消除 round 残缝）", () => {
    // expanded 8800×4500，clip 从 x=800 到右缘（8000 宽）：offX=800, clipW=8000
    const g = computeSendReadGeometry(8800, 4500, 8000, 4500, 800, 0, 1344, 768);
    assert.ok(g);
    assert.equal(g.sendOffX + g.sendClipW, 1344, "右缘贴合");
    assert.equal(g.sendOffY, 0);
    assert.equal(g.sendClipH, 768, "下缘贴合");
  });

  it("内部区域换算与 sum 不越界", () => {
    const g = computeSendReadGeometry(12000, 12000, 4000, 4000, 3000, 5000, 1024, 1024);
    assert.ok(g);
    assert.equal(g.sendOffX, Math.round((3000 * 1024) / 12000));
    assert.equal(g.sendClipW, Math.round((4000 * 1024) / 12000));
    assert.ok(g.sendOffX + g.sendClipW <= 1024);
    assert.ok(g.sendOffY + g.sendClipH <= 1024);
  });

  it("放大场景（expanded 不大于送图尺寸）返回 null", () => {
    assert.equal(computeSendReadGeometry(800, 600, 800, 600, 0, 0, 1344, 768), null);
    assert.equal(computeSendReadGeometry(1344, 768, 1000, 700, 10, 10, 1344, 768), null);
  });

  it("非法几何返回 null", () => {
    assert.equal(computeSendReadGeometry(0, 100, 10, 10, 0, 0, 100, 100), null);
    assert.equal(computeSendReadGeometry(100, 100, 10, 10, 0, 0, 0, 100), null);
  });
});
