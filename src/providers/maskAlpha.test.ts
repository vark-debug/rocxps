import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { applyMaskToAlpha, compositeMaskIntoAlphaBase64 } from "./maskAlpha";
import type { DecodedPng } from "../ps/pngDecoder";
import { base64ToBytes, decodePng } from "../ps/pngDecoder";
import { encodePng } from "../ps/pngEncoder";
import { uint8ToBase64 } from "../ps/base64";

/** 4×2 图片：alpha 全 255，RGB 渐变。 */
const makeImage = (): DecodedPng => {
  const rgba = new Uint8Array(4 * 2 * 4);
  for (let i = 0; i < 8; i++) {
    rgba[i * 4] = 10 + i;
    rgba[i * 4 + 1] = 20 + i;
    rgba[i * 4 + 2] = 30 + i;
    rgba[i * 4 + 3] = 255;
  }
  return { width: 4, height: 2, rgba };
};

describe("applyMaskToAlpha（RunningHub 工作流蒙版合成）", () => {
  it("蒙版白区 → alpha=0，黑区保持 255，灰区（羽化）半透明", () => {
    const img = makeImage();
    // 蒙版与抓取产物同构：灰度复制到 RGB，alpha=255
    const maskRgba = new Uint8Array(4 * 2 * 4);
    // 依次：白 白 黑 灰(羽化) 黑 黑 黑 黑（灰度复制到 RGB，alpha=255）
    const grays = [255, 255, 0, 128, 0, 0, 0, 0];
    for (let i = 0; i < 8; i++) {
      const g = grays[i];
      maskRgba[i * 4] = g;
      maskRgba[i * 4 + 1] = g;
      maskRgba[i * 4 + 2] = g;
      maskRgba[i * 4 + 3] = 255;
    }
    const out = applyMaskToAlpha(img, { width: 4, height: 2, rgba: maskRgba });

    assert.equal(out[3], 0, "白区 alpha=0");
    assert.equal(out[7], 0, "白区 alpha=0");
    assert.equal(out[11], 255, "黑区 alpha 不变");
    assert.equal(out[15], 127, "灰区（50% 白度）→ 半透明");
    assert.equal(out[19], 255, "黑区 alpha 不变");
    assert.equal(out[23], 255, "黑区 alpha 不变");
  });

  it("只改 alpha，RGB 不变", () => {
    const img = makeImage();
    const maskRgba = new Uint8Array(4 * 2 * 4).fill(255); // 全白
    for (let i = 0; i < 8; i++) maskRgba[i * 4 + 3] = 255;
    const out = applyMaskToAlpha(img, { width: 4, height: 2, rgba: maskRgba });
    for (let i = 0; i < 8; i++) {
      assert.equal(out[i * 4], img.rgba[i * 4], `像素 ${i} R 通道不变`);
      assert.equal(out[i * 4 + 1], img.rgba[i * 4 + 1]);
      assert.equal(out[i * 4 + 2], img.rgba[i * 4 + 2]);
      assert.equal(out[i * 4 + 3], 0);
    }
  });

  it("黑蒙版（全 0）→ 图片原样保留", () => {
    const img = makeImage();
    const maskRgba = new Uint8Array(4 * 2 * 4); // 全黑
    const out = applyMaskToAlpha(img, { width: 4, height: 2, rgba: maskRgba });
    assert.deepEqual(out, img.rgba);
  });

  it("蒙版带 alpha 形状（白像素 + alpha 通道）同样按覆盖度合成", () => {
    const img = makeImage();
    const maskRgba = new Uint8Array(4 * 2 * 4); // 全黑 RGB
    maskRgba[0] = 255; // 像素 0：白但 alpha=128（覆盖度 = 白度 × alpha）
    maskRgba[1] = 255;
    maskRgba[2] = 255;
    maskRgba[3] = 128;
    const out = applyMaskToAlpha(img, { width: 4, height: 2, rgba: maskRgba });
    assert.equal(out[3], 127, "覆盖度 50% → alpha 127");
  });

  it("蒙版与图片尺寸不符 → 明确报错", () => {
    const img = makeImage();
    const mask = { width: 2, height: 2, rgba: new Uint8Array(2 * 2 * 4) };
    assert.throws(() => applyMaskToAlpha(img, mask), /尺寸不符/);
  });

  it("不修改入参缓冲（img.rgba 原样）", () => {
    const img = makeImage();
    const snapshot = new Uint8Array(img.rgba);
    const maskRgba = new Uint8Array(4 * 2 * 4).fill(255);
    applyMaskToAlpha(img, { width: 4, height: 2, rgba: maskRgba });
    assert.deepEqual(img.rgba, snapshot);
  });
});

describe("compositeMaskIntoAlphaBase64（PNG 编解码往返）", () => {
  it("base64 PNG → 合成 alpha → base64（无 data: 前缀），解码后 alpha 正确", () => {
    const img = makeImage();
    // 蒙版：左半白、右半黑（灰度 RGB，alpha=255）
    const maskRgba = new Uint8Array(4 * 2 * 4);
    for (let i = 0; i < 8; i++) {
      const g = i % 4 < 2 ? 255 : 0;
      maskRgba[i * 4] = g;
      maskRgba[i * 4 + 1] = g;
      maskRgba[i * 4 + 2] = g;
      maskRgba[i * 4 + 3] = 255;
    }
    const imageB64 = uint8ToBase64(encodePng(4, 2, img.rgba));
    const maskB64 = uint8ToBase64(encodePng(4, 2, maskRgba));

    const outB64 = compositeMaskIntoAlphaBase64(imageB64, maskB64);
    assert.equal(outB64.startsWith("data:"), false, "不含 data: 前缀");

    const decoded = decodePng(base64ToBytes(outB64));
    assert.equal(decoded.width, 4);
    assert.equal(decoded.height, 2);
    for (let i = 0; i < 8; i++) {
      const expectedAlpha = i % 4 < 2 ? 0 : 255;
      assert.equal(decoded.rgba[i * 4 + 3], expectedAlpha, `像素 ${i} alpha`);
      assert.equal(decoded.rgba[i * 4], img.rgba[i * 4], `像素 ${i} RGB 不变`);
    }
  });
});
