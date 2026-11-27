import { base64ToBytes, decodePng, type DecodedPng } from "../ps/pngDecoder";
import { encodePng } from "../ps/pngEncoder";
import { uint8ToBase64 } from "../ps/base64";

/**
 * RunningHub 工作流 API 的蒙版传递（选区局部重绘）。
 *
 * 工作流（LoadImageGoohai）没有独立蒙版参数：蒙版从输入图 alpha 通道派生，
 * 透明像素 = 待处理区。插件抓取产物是 imageBase64 + maskPngBase64 两个独立 PNG，
 * 因此在 provider 层把黑白蒙版的白区合成进图片 alpha（白 → alpha=0），
 * RGB 保持不变，带 alpha 的 PNG 先上传 RunningHub 素材库、再把返回的
 * fileName 填入 {{image}}（直传超长 data URI 会触发节点校验递归溢出）。
 *
 * 纯 RGBA 缓冲实现（decodePng / encodePng 均为零依赖模块，Node 可单测）：
 * out.a = img.a × (1 − mask 覆盖度)，覆盖度 = 灰度白度 × mask alpha
 * （抓取产物是灰度复制到 RGB、alpha=255 的黑白图；乘 alpha 可兼容白区带
 * alpha 形状的蒙版），羽化选区的过渡灰度对应半透明，与 Canvas
 * destination-out 语义一致。
 */

/** 单像素合成（img 与 mask 的 RGBA 已就位）；返回修改后的图片 RGBA。 */
export const applyMaskToAlpha = (
  img: DecodedPng,
  mask: DecodedPng,
): Uint8Array => {
  if (img.width !== mask.width || img.height !== mask.height) {
    throw new Error(
      `蒙版与图片尺寸不符：${img.width}×${img.height} vs ${mask.width}×${mask.height}`,
    );
  }
  const out = new Uint8Array(img.rgba);
  const n = img.width * img.height;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    // 蒙版覆盖度：灰度白度（RGB 三通道均值）× alpha；抓取蒙版 alpha 恒为 255
    const whiteness = (mask.rgba[p] + mask.rgba[p + 1] + mask.rgba[p + 2]) / 3;
    const coverage = (whiteness / 255) * (mask.rgba[p + 3] / 255);
    out[p + 3] = Math.round(img.rgba[p + 3] * (1 - coverage));
  }
  return out;
};

/**
 * 把黑白蒙版白区合成进图片 alpha，返回带 alpha 的 PNG base64（无 data: 前缀）。
 * 入参与返回均为无前缀的 PNG base64（与抓取产物、RunningHub 上传接口一致）。
 */
export const compositeMaskIntoAlphaBase64 = (
  imageBase64: string,
  maskBase64: string,
): string => {
  const img = decodePng(base64ToBytes(imageBase64));
  const mask = decodePng(base64ToBytes(maskBase64));
  const rgba = applyMaskToAlpha(img, mask);
  return uint8ToBase64(encodePng(img.width, img.height, rgba));
};
