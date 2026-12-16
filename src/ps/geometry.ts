import { CAPTURE_ALIGN, alignUp } from "./align";
import type { ExpandedRegion, PadInfo, Rect } from "./types";

/** DEBUG captureMask: 只读诊断回调，不参与几何计算。 */
type ExpandDebug = (event: Record<string, unknown>) => void;

/** Siliconed 取景外扩系数：以选区中心等比放大，只扩不缩（仅 Siliconed 使用）。 */
export const SILICONED_SELECTION_EXPAND = 1.4;

/** 两矩形交集（右/下开区间）；不相交时 right ≤ left 或 bottom ≤ top。 */
export const intersectRect = (a: Rect, b: Rect): Rect => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
});

/** 以选区中心等比放大的基础尺寸；系数 1 时保持原尺寸。 */
const growSelection = (
  selW: number,
  selH: number,
  factor: number,
): { width: number; height: number } => {
  if (!(factor >= 1)) throw new Error("外扩系数必须大于等于 1");
  return {
    width: Math.max(selW, Math.ceil(selW * factor)),
    height: Math.max(selH, Math.ceil(selH * factor)),
  };
};

/**
 * 选区对齐边界扩展（docs/local-redraw-plan.md §4）。纯函数，可 Node 单测。
 *
 * 规则：扩展区域必须完整包含原选区，且宽、高两条边长均被 align 整除
 * （默认 CAPTURE_ALIGN = 32）；外扩量（每边最多 align-1 px）居中分配，
 * 越界时在画布内整体平移；画布放不下 align 倍数时进入补边模式：
 * 虚拟区域以画布居中（该轴画布必小于虚拟区域），padInfo 记录画布在虚拟图中的
 * 四边偏移，导出时补边、贴回时裁边。
 * 选区越出画布时（官方 Selection.bounds 允许），先夹到画布内交集再扩展；
 * 交集为空才报「选区不在画布内」。
 */
export const expandRectToMultiple = (
  sel: Rect,
  canvasW: number,
  canvasH: number,
  align: number = CAPTURE_ALIGN,
  expandFactor: number = 1,
  debug?: ExpandDebug,
): ExpandedRegion => {
  debug?.({
    fn: "expandRectToMultiple",
    stage: "entry",
    sel: { ...sel },
    canvasW,
    canvasH,
    selW: sel.right - sel.left,
    selH: sel.bottom - sel.top,
    expandFactor,
    overflowBranch: sel.right - sel.left > canvasW || sel.bottom - sel.top > canvasH,
  });
  if (sel.right - sel.left <= 0 || sel.bottom - sel.top <= 0) {
    throw new Error("选区为空");
  }
  // capture 侧已把选区夹到画布内，这里兜底其他调用方（防御性夹取）。
  const clipped = intersectRect(sel, {
    left: 0,
    top: 0,
    right: canvasW,
    bottom: canvasH,
  });
  const selW = clipped.right - clipped.left;
  const selH = clipped.bottom - clipped.top;
  debug?.({
    fn: "expandRectToMultiple",
    stage: "clipped-to-canvas",
    clipped: { ...clipped },
    selW,
    selH,
  });
  if (selW <= 0 || selH <= 0) {
    throw new Error("选区不在画布内");
  }

  // 1. 先按系数以中心等比外扩，再向上取整到 align 的倍数（只扩不缩）
  const base = growSelection(selW, selH, expandFactor);
  const w = alignUp(base.width, align);
  const h = alignUp(base.height, align);
  const dx = w - selW;
  const dy = h - selH;

  // 2. 居中分配外扩量
  let left = clipped.left - Math.floor(dx / 2);
  let top = clipped.top - Math.floor(dy / 2);
  let right = left + w;
  let bottom = top + h;

  // 3. 画布内平移（左右/上下互推，不改变 w/h）。
  //    平移后 left/top 再变负 ⇔ 画布该轴装不下 w/h → 进入补边模式。
  if (left < 0) {
    right -= left;
    left = 0;
  }
  if (right > canvasW) {
    left -= right - canvasW;
    right = canvasW;
  }
  if (top < 0) {
    bottom -= top;
    top = 0;
  }
  if (bottom > canvasH) {
    top -= bottom - canvasH;
    bottom = canvasH;
  }
  debug?.({
    fn: "expandRectToMultiple",
    stage: "after-canvas-shift",
    bounds: { left, top, right, bottom },
    deltaX: left - (clipped.left - Math.floor(dx / 2)),
    deltaY: top - (clipped.top - Math.floor(dy / 2)),
  });

  let padLeft = 0;
  let padTop = 0;
  let padRight = 0;
  let padBottom = 0;
  if (left < 0) {
    padLeft = Math.floor((w - canvasW) / 2);
    left = -padLeft;
    right = left + w;
    padRight = Math.max(0, right - canvasW);
  }
  if (top < 0) {
    padTop = Math.floor((h - canvasH) / 2);
    top = -padTop;
    bottom = top + h;
    padBottom = Math.max(0, bottom - canvasH);
  }

  const padInfo: PadInfo | undefined =
    padLeft > 0 || padTop > 0 || padRight > 0 || padBottom > 0
      ? { padLeft, padTop, padRight, padBottom, width: w, height: h }
      : undefined;

  const width = right - left;
  const height = bottom - top;
  if (width !== w || height !== h) {
    throw new Error(`${align} 整除扩展计算异常`);
  }

  debug?.({
    fn: "expandRectToMultiple",
    stage: "final",
    bounds: { left, top, right, bottom },
    width,
    height,
    padInfo: padInfo ?? null,
  });

  return {
    bounds: { left, top, right, bottom },
    width,
    height,
    padInfo,
  };
};

/**
 * 选区扩展到目标宽高比（预设路径）。纯函数，可 Node 单测。
 *
 * 规则：
 * - 以选区中心为中心，只扩不缩（扩展后的矩形必须完整包含原选区）；
 * - 沿「不足的那一轴」外扩到目标比例：选区偏窄时扩宽、偏宽时扩高；
 * - 扩展后越出画布时整体平移回画布内（不裁掉用户选中内容），平移量导致
 *   左右/上下 pad 不对称；
 * - 画布该轴装不下扩展尺寸时与旧逻辑一致，进入补边模式（padInfo）。
 * 选区越出画布时（官方 Selection.bounds 允许），先夹到画布内交集再扩展；
 * 交集为空才报「选区不在画布内」。
 *
 * 注意：这里只保证目标比例，不要求原生宽高等于预设；送图前统一缩放到
 * 预设的精确尺寸（preset.width × preset.height）。
 */
export const expandRectToAspect = (
  sel: Rect,
  canvasW: number,
  canvasH: number,
  targetW: number,
  targetH: number,
  expandFactor: number = 1,
  debug?: ExpandDebug,
): ExpandedRegion => {
  debug?.({
    fn: "expandRectToAspect",
    stage: "entry",
    sel: { ...sel },
    canvasW,
    canvasH,
    targetW,
    targetH,
    selW: sel.right - sel.left,
    selH: sel.bottom - sel.top,
    expandFactor,
    overflowBranch: sel.right - sel.left > canvasW || sel.bottom - sel.top > canvasH,
  });
  if (sel.right - sel.left <= 0 || sel.bottom - sel.top <= 0) {
    throw new Error("选区为空");
  }
  if (!(targetW > 0) || !(targetH > 0)) {
    throw new Error("目标尺寸非法");
  }
  // capture 侧已把选区夹到画布内，这里兜底其他调用方（防御性夹取）。
  const clipped = intersectRect(sel, {
    left: 0,
    top: 0,
    right: canvasW,
    bottom: canvasH,
  });
  const selW = clipped.right - clipped.left;
  const selH = clipped.bottom - clipped.top;
  debug?.({
    fn: "expandRectToAspect",
    stage: "clipped-to-canvas",
    clipped: { ...clipped },
    selW,
    selH,
  });
  if (selW <= 0 || selH <= 0) {
    throw new Error("选区不在画布内");
  }

  // 1. 先按系数以中心等比外扩（比例不变），再沿不足轴补到预设比例
  const base = growSelection(selW, selH, expandFactor);
  const baseRatio = base.width / base.height;
  const targetRatio = targetW / targetH;

  let w = base.width;
  let h = base.height;
  const ratioDiff = Math.abs(Math.log(baseRatio / targetRatio));
  if (ratioDiff > 1e-6) {
    if (baseRatio < targetRatio) {
      w = Math.max(w, Math.ceil(h * targetRatio));
    } else {
      h = Math.max(h, Math.ceil(w / targetRatio));
    }
  }

  // 2. 以选区中心为中心摆放
  let left = clipped.left - Math.floor((w - selW) / 2);
  let top = clipped.top - Math.floor((h - selH) / 2);
  let right = left + w;
  let bottom = top + h;

  // 3. 越出画布 → 整体平移回画布内（不裁剪），平移后仍越界则进入补边模式
  if (left < 0) {
    right -= left;
    left = 0;
  }
  if (right > canvasW) {
    left -= right - canvasW;
    right = canvasW;
  }
  if (top < 0) {
    bottom -= top;
    top = 0;
  }
  if (bottom > canvasH) {
    top -= bottom - canvasH;
    bottom = canvasH;
  }
  debug?.({
    fn: "expandRectToAspect",
    stage: "after-canvas-shift",
    bounds: { left, top, right, bottom },
    deltaX: left - (clipped.left - Math.floor((w - selW) / 2)),
    deltaY: top - (clipped.top - Math.floor((h - selH) / 2)),
  });

  let padLeft = 0;
  let padTop = 0;
  let padRight = 0;
  let padBottom = 0;
  if (left < 0) {
    padLeft = Math.floor((w - canvasW) / 2);
    left = -padLeft;
    right = left + w;
    padRight = Math.max(0, right - canvasW);
  }
  if (top < 0) {
    padTop = Math.floor((h - canvasH) / 2);
    top = -padTop;
    bottom = top + h;
    padBottom = Math.max(0, bottom - canvasH);
  }

  const padInfo: PadInfo | undefined =
    padLeft > 0 || padTop > 0 || padRight > 0 || padBottom > 0
      ? { padLeft, padTop, padRight, padBottom, width: w, height: h }
      : undefined;

  const width = right - left;
  const height = bottom - top;
  if (width !== w || height !== h) {
    throw new Error("目标比例扩展计算异常");
  }

  debug?.({
    fn: "expandRectToAspect",
    stage: "final",
    bounds: { left, top, right, bottom },
    width,
    height,
    padInfo: padInfo ?? null,
  });

  return {
    bounds: { left, top, right, bottom },
    width,
    height,
    padInfo,
  };
};

/** 选区四边的实际外扩量（扩展 + 画布内平移后的真实 pad）。 */
export interface PadAmounts {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const padAmountsOf = (sel: Rect, expanded: ExpandedRegion): PadAmounts => ({
  left: Math.max(0, sel.left - expanded.bounds.left),
  top: Math.max(0, sel.top - expanded.bounds.top),
  right: Math.max(0, expanded.bounds.right - sel.right),
  bottom: Math.max(0, expanded.bounds.bottom - sel.bottom),
});

/** 断言矩形两条边长均被 align 整除。 */
export const assertAligned = (rect: Rect, align: number = CAPTURE_ALIGN): void => {
  if (
    (rect.right - rect.left) % align !== 0 ||
    (rect.bottom - rect.top) % align !== 0
  ) {
    throw new Error(`区域尺寸未对齐 ${align} 像素`);
  }
};
