# 贴回蒙版短边自动补全问题修复计划

## 背景与结论

Siliconed patch 路径会在选区短边不足时自动补全选区（`maskAutoPad`），然后由 `fillMaskPadBands` 把补出来的条带写入蒙版白区。当前这份蒙版同时承担两个职责：

- 送图蒙版：需要白色补边，让 CLI 依据蒙版 bbox 裁出的块短边达到下限；
- 贴回蒙版：只应保留用户原始选区，补边区域必须是黑色。

两者共用同一份 `mask`，导致贴回时补边区域被当成选区显示。

### 本次实测证据

```text
画布：12908 × 8605
selection.bounds：{ left: 524, top: 7242, right: 12370, bottom: 8818 }
selW = 11846, selH = 1576
isBottomOverflow = true（底部溢出 213px）
isTopNegative = false

effectiveSel：{ left: 524, top: 3866, right: 12370, bottom: 8605 }
maskAutoPad：fromShort 1576 → toShort 4739
  bandBefore 127.70, bandAfter 384

expanded.bounds：{ left: -1838, top: -436, right: 14747, bottom: 9042 }
padInfo：left 1838 / top 436 / right 1839 / bottom 437

captureMask.getSelection：
  sourceBounds.top = 7242
  offY = 7242（正数，不是负偏移）
  padToSize = true

placeBackMask.after-put：
  firstWhiteRowDoc = 3865.5
  白区 bbox top = 3865.5, bottom = 8605
```

根因链：

```text
原选区 top 7242
  → 短边自动补全，effectiveSel.top 变为 3866
  → fillMaskPadBands 把 3866..7242 的顶部条带填成 255 白色
  → 同一份 mask 用于送图和贴回
  → 贴回白区从 7242 上扩到 3866，向上多出 3376px
```

计算校验：

```text
top 上扩：7242 - 3866 = 3376
bottom 裁剪：8818 - 8605 = 213
净短边增加：3376 - 213 = 3163
toShort - fromShort：4739 - 1576 = 3163
```

因此这不是捕获偏移、不是负 `offY`、也不是 `putLayerMask` bounds 问题。

## 目标与非目标

### 目标

1. 送图蒙版保持当前行为：保留白色补边，Siliconed 短边/bbox 不受影响。
2. 贴回蒙版只保留用户原始选区为白；自动补出来的上下左右条带必须为黑。
3. 兼容官方允许的选区越界行为，不再因 `selW > canvasW || selH > canvasH` 直接拒绝。
4. 捕获侧遇到越界 `sourceBounds` 时不产生负偏移。
5. 修复完成后清理本轮诊断日志，不让探针长期留在正式路径。

### 非目标

- 不改 Siliconed 短边补全的目标值、比例或判定阈值。
- 不改生成请求格式、provider 上传逻辑、队列调度。
- 不重写贴回几何；只修蒙版语义和越界兼容。
- 不历史重算旧任务；旧任务按旧数据行为处理，新任务使用新逻辑。

## 主修方案：逻辑拆分送图蒙版与贴回蒙版

### 方案对比

#### 方案 A：capture 阶段产出两份完整蒙版

```text
mask        = 未补白，贴回用
sendMask    = 补白，送图用
```

优点：

- 语义最直接；
- `placeBack` 不需要知道 auto-pad 细节。

缺点：

- 当前扩展区域约 `16585 × 9478`，一份 8 位蒙版约 **157MB**；
- 两份完整蒙版会显著增加峰值内存；
- 队列目前同时保存 `mask.bin` 和 `mask-send.bin`，如果两份都保留完整尺寸，磁盘/内存都会翻倍；
- 与现有 `pixels`（同尺寸 RGBA 约 628MB）叠加，风险较高。

**不推荐作为默认实现。**

#### 方案 B：贴回前重新构造（推荐）

capture 阶段继续只保留一份 `mask`（送图语义，带白色补边），同时记录很小的 auto-pad 元数据：

```ts
maskAutoPad?: {
  fromShort: number;
  toShort: number;
  bandBefore: number;
  bandAfter: number;
  /** 新增：补全后的选区范围，用于贴回时求补边条带 */
  effectiveBounds: Rect;
}
```

`placeBack` 在完成 `cropPlane`、得到画布尺寸的 `croppedMask` 之后，按 `originalBounds` 与 `effectiveBounds` 计算补边条带，并把 `croppedMask` 中这些条带清零。

优点：

- 不新增第二份完整蒙版；
- 送图蒙版完全不变；
- 贴回侧只多一次条带区域填充，成本与补边面积成正比；
- 改动集中在 `placeBack`，`capture` 只多一个元数据字段。

缺点：

- `placeBack` 需要知道 auto-pad 元数据；
- 队列持久化需要携带 `effectiveBounds`；
- 旧任务没有元数据，只能保持旧行为。

#### 方案 C：贴回时克隆一份 `mask` 再清零

可作为方案 B 的兜底：

- 改动局部、容易理解；
- 但贴回时会额外分配约 157MB（或画布尺寸的 `croppedMask` 约 111MB），不推荐作为首选。

### 推荐落点

**推荐方案 B：在 `placeBack` 的 `croppedMask` 上清零补边条带。**

- capture 阶段：不复制完整蒙版，只记录 `effectiveBounds`。
- 送图：`sendMask` / `maskPngBase64` 继续使用现有带白补边的 `mask`。
- 贴回：`croppedMask` 是画布尺寸，直接按文档坐标把补边条带填 0。
- `mask` 本身仍保持送图语义；贴回侧不直接使用它作为最终图层蒙版，而是使用清零后的 `croppedMask`。

这样在逻辑上已经有两份蒙版：

```text
sendMask        = 白色补边
placeBackMask   = croppedMask 清零补边后的结果
```

只是 `placeBackMask` 在贴回时按需构造，不常驻内存。

## 补边条带的计算与边界条件

### 坐标关系

- `expanded.bounds`：扩展区域，蒙版 `mask` 的坐标原点；可能为负、可能超出画布。
- `sel`：用户原始选区，来自 `CaptureResult.originalBounds`。
- `effectiveSel`：短边补全后的选区，即 `maskAutoPad.effectiveBounds`。
- `croppedMask`：从 `mask` 按 `geometry.srcLeft/srcTop/outW/outH` 裁出的画布区域，通常对应文档坐标 `targetLeft/targetTop`（图层蒙版路径为 0,0）。

### 四条带

按 `fillMaskPadBands` 当前的几何定义，补边条带为：

```text
left   = [effectiveSel.left, sel.left] × [effectiveSel.top, effectiveSel.bottom]
right  = [sel.right, effectiveSel.right] × [effectiveSel.top, effectiveSel.bottom]
top    = [effectiveSel.left, effectiveSel.right] × [effectiveSel.top, sel.top]
bottom = [effectiveSel.left, effectiveSel.right] × [sel.bottom, effectiveSel.bottom]
```

说明：

- `right` / `bottom` 使用 exclusive 边界；
- `top` / `bottom` 条带覆盖左右补边后的完整宽度，因此四角会与左右条带重叠；重复填 0 无害；
- 只处理 `effectiveSel` 相对 `sel` 真正扩出去的方向；
- 对每条带先与画布 `[0,0,canvasW,canvasH]` 求交，再与 `croppedMask` 的 `[targetLeft,targetTop,targetLeft+outW,targetTop+outH]` 求交；
- 交集为空直接跳过；
- 条带坐标必须先减去 `targetLeft/targetTop` 再写入 `croppedMask`；
- 所有边界使用整数像素，右/下 exclusive；不要产生 1px 黑缝或白边。

### 本次案例

```text
sel.top = 7242
effectiveSel.top = 3866
top band = [524, 3866, 12370, 7242]
```

`croppedMask` 中这段填 0 后：

- 白区应从 7242 开始；
- 3866..7242 恢复为黑色；
- 送图蒙版仍从 3866 开始，Siliconed 输入不变。

## 兼容项：geometry 允许选区越界

### 现状

`expandRectToMultiple` / `expandRectToAspect` 当前直接使用 `sel` 计算：

```ts
const selW = sel.right - sel.left;
const selH = sel.bottom - sel.top;
if (selW > canvasW || selH > canvasH) {
  throw new Error("选区超出画布范围");
}
```

这与官方文档冲突：`Selection.bounds` 可以超出画布。

### 改法

1. 在几何入口先求选区与画布的交集：

```ts
const clippedSel = intersectRect(sel, {
  left: 0,
  top: 0,
  right: canvasW,
  bottom: canvasH,
});
```

2. 用 `clippedSel` 计算 `selW/selH`、扩展矩形、`padInfo`。
3. 如果交集为空（`clippedSel.right <= clippedSel.left` 或 `bottom <= top`），抛出可读错误：`选区不在画布内`。
4. 删除 `selW > canvasW || selH > canvasH` 的抛错。

### 对现有路径的影响

- 选区完全在画布内：`clippedSel === sel`，所有计算不变；
- 单边越界：只按可见部分计算，不抛错；
- 四边越界或选区大于画布：`clippedSel` 等于整画布，不抛错；
- `after-canvas-shift` 的平移逻辑保留：它是为目标比例/尺寸把扩展矩形移回画布，不是修复选区越界；
- `deltaX/deltaY` 在边界选区上可能变化，需要对正常/边界场景补单测；
- `originalBounds` 仍保留原始值用于历史/诊断，但几何与蒙版使用 `clippedSel`；
- `padSelectionForMaskFloor` 也应使用 `clippedSel`，避免短边补全基于画布外区域计算。

## 防御项：captureMask 夹住 sourceBounds

### 现状

```ts
const sb = maskResult.sourceBounds;
const offX = sb.left - bounds.left;
const offY = sb.top - bounds.top;
```

如果 `getSelection` 返回的 `sourceBounds` 超出请求的 `bounds`，`offY` 可能为负，`padToSize` 从负 `dstY` 开始，顶部行会被跳过，蒙版整体下移。

### 改法

```ts
const srcLeft = Math.max(sb.left, bounds.left);
const srcTop = Math.max(sb.top, bounds.top);
const srcRight = Math.min(sb.right, bounds.right);
const srcBottom = Math.min(sb.bottom, bounds.bottom);

const srcW = Math.max(0, srcRight - srcLeft);
const srcH = Math.max(0, srcBottom - srcTop);
const offX = srcLeft - bounds.left;
const offY = srcTop - bounds.top;
```

- `offX/offY` 保证非负；
- 交集为空时返回全黑蒙版（或按现有约定抛可读错误）；
- `padToSize` 的 `copyLen` 继续按目标尺寸裁剪；
- 正常路径 `sb` 在 `bounds` 内时行为完全不变；
- 本次案例 `offY=7242`，clamp 不改变结果，说明它不是本次根因。

## 诊断日志清理

本轮诊断提交：

- `585ab86`：`[placeBackMask]` 蒙版几何诊断
- `faf1816`：`after-put` 白色区域扫描（`firstWhiteRow` / bbox / ratio）
- `26f12ea`：`[captureMask]` / `[expandRect]` 捕获侧诊断

修复验证完成后，单独提交一个清理 commit：

1. 删除 `[captureMask] selection / effectiveSel / clip / getSelection` 日志；
2. 删除 `[expandRect]` 的 `debug` 回调和 `expandRectToMultiple/expandRectToAspect` 的额外 `debug` 参数；
3. 删除 `[placeBackMask] geometry / make / putLayerMask / after-put` 中本轮新增字段；
4. 保留原有高层诊断（如任务日志、失败原因、耗时），不要把整个诊断系统删掉；
5. 如果仍需观察白区起点，只保留一个低频、开关控制的摘要字段，不保留 256×1024 全画布扫描；
6. 不整体 revert 上述提交（避免误伤同提交中的其他内容），按文件/调用点手工删除；
7. 清理后跑 `npm test`、`npm run build`，再真机回归一次。

## 验证计划

### 纯逻辑单测

新增/扩展：

- `placeBackGeometry.test.ts`
  - 底部溢出：`sel.bottom > canvasH`，clip 后不抛错，`placeBackMask` 白区 top = `sel.top`；
  - 顶部溢出：`sel.top < 0`，clip 后白区从画布 0 开始，不能出现负 `offY` 下移；
  - 四边溢出：`sel` 完全包住画布，clip 后等于整画布；
  - 选区大于画布：`selW > canvasW` / `selH > canvasH`，不再抛 `选区超出画布范围`；
  - 选区完全在画布外：抛 `选区不在画布内`；
  - `after-canvas-shift`：正常、单边、四边场景的 `deltaX/deltaY` 与 expanded bounds 断言。
- `captureMask` 相关纯函数测试：
  - `sourceBounds` 完全在 `bounds` 内：`offX/offY` 不变；
  - `sourceBounds.top < bounds.top`：`offY = 0`，顶部不跳行；
  - `sourceBounds.left < bounds.left`：`offX = 0`；
  - 无交集：返回全黑/明确错误。
- auto-pad 条带测试：
  - `maskPadBands` 的四条带矩形准确；
  - 顶部条带 `[effectiveSel.top, sel.top)`；
  - 底部/左右条带与画布/裁剪区求交；
  - `sendMask` 白区 top = `effectiveSel.top`；
  - `placeBackMask` 白区 top = `sel.top`；
  - 短边补全前后，`placeBackMask` 白区起点不变。
- 队列持久化：
  - `maskAutoPad.effectiveBounds` 能写入并读回；
  - 旧任务缺少字段时不报错，保持旧行为。

### 真机手测

1. **本次复现场景**：底部溢出 213px、短边 1576，执行 Siliconed 生成。
   - 期望：送图蒙版 bbox 仍满足短边下限；
   - 期望：贴回蒙版白区 top 回到 7242，3866..7242 为黑；
   - 期望：画布上半部分被黑色遮住。
2. **顶部溢出**：选区 `top < 0`，底部在画布内。
   - 期望：不因 `offY` 负值产生下移；
   - 期望：白区从画布可见的选区顶部开始。
3. **四边溢出 / 选区大于画布**。
   - 期望：不抛 `选区超出画布范围`；
   - 期望：几何、送图、贴回都可用。
4. **正常画布内选区**。
   - 期望：与修复前完全一致。
5. **旧队列任务**。
   - 期望：没有 `maskAutoPad.effectiveBounds` 时走旧行为，不崩溃；
   - 新任务才应用清零逻辑。

## 风险与取舍

### 送图侧

- `sendMask` 仍使用白色补边，Siliconed 的 bbox/短边不应变化；
- 需要验证 `maskAutoPad.effectiveBounds` 裁剪到画布后，短边补全比例仍达到 `SILICONED_MASK_SAFE_SHORT`；
- `maskPngBase64` 必须继续来自 `sendMask`，不能误用清零后的贴回蒙版。

### 贴回侧

- 清零只在有 `maskAutoPad` 元数据时执行；
- 旧任务没有元数据，保持旧行为；
- 清零只影响图层蒙版/蒙版贴回路径，不影响 block 模式的像素替换；
- 需要确认 `croppedMask` 的坐标基准是 `targetLeft/targetTop`，避免在非 0 偏移时填错位置。

### 内存与性能

- 方案 B 不新增完整蒙版，只有四条带的填充，成本约为补边面积；
- 方案 A 会多约 157MB/份，不建议；
- 方案 C 在贴回时多一份 `croppedMask` 级别内存（约 111MB），只作为兜底。

### 行为与文案

- 现有警告/注释写的是“生成与贴回范围会略大于原选区”；
- 修复后应改为“送图范围会略大于原选区，贴回仍按原选区”；
- 这会改变用户可见行为，但属于本次确认的目标。

## 分阶段实施步骤

### 第 1 步：元数据与纯函数

- 增加 `maskAutoPad.effectiveBounds`；
- 抽出 `maskPadBands(region, sel, padded)` 纯函数；
- 复用 `fillMaskPadBands` 的几何定义；
- 补单测，不改贴回行为。

验收：单测通过，现有生成/贴回无变化。

### 第 2 步：贴回清零补边条带

- `PlaceBackInput` 增加 auto-pad 元数据（或 `effectiveBounds`）；
- `placeBack` 在 `croppedMask` 后按条带填 0；
- 只对有元数据的新任务生效；
- 补单测：白区 top = 原始 `sel.top`，送图蒙版不变。

验收：本次复现场景白区从 7242 开始；旧任务不崩溃。

### 第 3 步：geometry 越界兼容

- 引入 `intersectRect`；
- `expandRectToMultiple/Aspect` 使用 `clippedSel`；
- 删除 `selW > canvasW || selH > canvasH` 抛错；
- 交集为空才报错；
- 补边界单测。

验收：顶部/四边/大于画布场景不抛错；正常路径数值不变。

### 第 4 步：captureMask 防御

- 夹住 `sourceBounds`；
- `offX/offY` 非负；
- 补单测。

验收：负 `sourceBounds` 不再产生下移；正常路径不变。

### 第 5 步：真机回归

- 按“真机手测”五项执行；
- 对比 `sendMask` bbox、`placeBackMask` 白区 top、画布截图；
- 保存一次诊断日志作为验收证据。

### 第 6 步：诊断清理与文案

- 按“诊断日志清理”删除本轮探针；
- 更新 `maskAutoPad` 相关注释和用户提示；
- 跑测试与构建。

## 验收标准

1. 本次案例：贴回蒙版白区 top 从 3866 回到 7242，误差在采样精度内；上方 3376px 为黑。
2. `sendMask` 的白区 top 仍为 3866，Siliconed 短边/bbox 不变。
3. 顶部溢出、四边溢出、选区大于画布均不因几何抛错失败。
4. 正常画布内选区与修复前一致。
5. 旧队列任务不崩溃；新任务应用新逻辑。
6. `npm test`、`npm run build` 通过；诊断清理后再次通过。

## 待确认

- 是否接受“仅新任务应用贴回清零，旧任务保持旧行为”。
- 是否将 `maskAutoPad.effectiveBounds` 纳入队列持久化；如果不纳入，队列恢复后的任务只能走旧行为。
- 是否保留一个低频繁诊断字段用于后续观察白区起点，还是全部清理。
