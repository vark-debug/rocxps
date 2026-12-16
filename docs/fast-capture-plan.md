# 抓取链路提速计划（方案 A：UXP targetSize 直读 + 蒙版分块）

> 调研结论见会话记录（2026-12-16）。本计划只覆盖纯 UXP 改动，不引入 C++，
> 不改变打包流程（仍走 `public-hybrid`）。
> 状态：待评审。实施前 M3/M5 各有一个行为探针必须先跑（见 §6）。

## 0. 背景与目标

现状（preset 路径，8000² 选区、外扩后 ~8000² clip 为例）：

- 内容读取 `readRegionRgbaTiled`（src/ps/capture.ts L560-737）按 1MP 瓦片
  **全分辨率**串行读 64 块，拼成 256MB `dst`，随后 `resizeRgba` 缩到预设尺寸
  （预设最大 1344px，src/ps/presets.ts L30-46；1024² 预设时数据浪费 ~60×）。
  实测每瓦片宿主往返 150–250ms（capture.ts L541-546 注释：16 位文档瓦片 1
  「读取像素」236ms），64 块 ≈ 10–16s，全部在 `executeAsModal` 内。
- 蒙版 `captureMask`（capture.ts L740-789）单次 `getSelection` 读整块：
  8000² 灰度 = 64MB，逼近已实测的 "Invalid array length" 风险区
  （RGBA 64MB 必现，灰度 16MB 正常，64MB 未验证——本身就是风险）。
- 贴回 `applyLayerMask`（src/ps/placeBack.ts L390-454）为 12000² 画布分配
  144MB 灰度缓冲；≥8192² 的灰度 `createImageDataFromBuffer` 有同样的
  单缓冲风险。

官方依据：`imaging.getPixels` 原生支持 `targetSize`，PS 侧按金字塔缓存层
（Performance Cache Levels）直接降采样返回，官方文档明确这"可能带来
dramatic performance improvements"，并通过返回值 `level` 暴露所用层级
（Imaging API 文档，developer.adobe.com/photoshop/uxp/2022/ps_reference/media/imaging/）。
当前代码完全没有使用该参数。

**目标**

| 指标 | 现状（估/实测） | 目标 |
|---|---|---|
| preset 路径内容读取数据量 | 全分辨率（8000² → 256MB） | 送图尺寸（1024² → 4MB，~60×↓） |
| 内容读取宿主往返次数 | 64 次（1MP/块） | 1 次（回退时 2 次） |
| preset 抓取总时长（12k² 文档） | ~12–20s（估，需实测基线） | < 3s（P50） |
| 蒙版读取单缓冲峰值 | 64MB（风险未验证） | ≤ 4MB（1MP/块） |
| 贴回蒙版缓冲峰值 | 144MB（12k² 画布） | 贴回 bbox 尺寸（典型 ≤ 16MB） |

**非目标**：custom 模式（送图=原生尺寸，无缩水可省）、expand 双扫描流程、
superres 的 `readLayerRgba`、路径 B 临时文档管线、C++ 路线（另行 PoC）。

## 1. 改动总览

| # | 文件 | 位置 | 改动 | 风险 |
|---|---|---|---|---|
| M1 | src/ps/tileRead.ts | 新增函数 | 灰度（stride=1）分块拼接 `blitGrayTileInto` | 低 |
| M2 | src/ps/capture.ts | captureMask L740-789 | 蒙版读取分块化 | 低 |
| M3 | src/ps/capture.ts | 新函数（紧邻 readRegionRgbaTiled） | `readRegionRgbaScaled`：targetSize 直读送图尺寸 | 中 |
| M4 | src/ps/capture.ts | captureSelection L1334-1431 | 接线：preset 路径 A 走 M3，补边移到送图空间 | 中 |
| M5 | src/ps/placeBack.ts | applyLayerMask L390-454 | 蒙版缓冲从整画布收窄到贴回 bbox | 中（依赖探针） |
| M6 | src/ps/capture.ts 等 | 埋点 | 诊断字段：level / 回退原因 / 分块耗时 | 低 |

实施顺序：M1 → M2 可独立先行合入；M3 探针 → M3 → M4；M5 探针 → M5；M6 随各步。

## 2. 详细设计

### M1 tileRead.ts：灰度分块拼接

新增 `blitGrayTileInto(dst, dstW, dstH, tile, tileW, tileH, offX, offY)`：
与 `blitTileInto`（tileRead.ts L75-98）同逻辑，stride 4 → 1。不复用改造
`blitTileInto`（避免动现有 3 个调用点与既有单测）。补 Node 单测：偏移落位、
越界裁剪、trim 偏移为负（getSelection 收紧到含数据区域时 offX 可为负，
与现 captureMask 的 padToSize 语义一致）。

### M2 captureMask 分块化

`captureMask`（capture.ts L740-789）改为：

```
for tile of planTiles(bounds, MAX_TILE_PIXELS):
  getSelection({ sourceBounds: tile })
  data = normalizeTo8(await img.getData({chunky:true}), componentSize)
  blitGrayTileInto(dst, dstW, dstH, data, sbW, sbH, sb.left-bounds.left, sb.top-bounds.top)
  img.dispose()                     // 逐瓦片释放，槽位语义不变
```

- 语义不变：仍输出整块原生尺寸蒙版（贴回依赖原生 mask，见 capture.ts
  L1395-1396 注释），`sendMask` 仍由 `resizeGray` 从原生 mask 派生。
- 每瓦片各自处理 `sourceBounds` 收紧（trim 偏移按瓦片换算，替代现有整块
  padToSize 分支；padToSize 保留给调用方兼容或直接删除，见 §6 决策点）。
- `getSelection` 要求 PS 24.4+ 的守卫不变（L741-743）。

### M3 readRegionRgbaScaled（核心）

新函数，签名对齐 `readRegionRgbaTiled`：

```ts
const readRegionRgbaScaled = async (
  docId: number,
  bounds: Rect,               // = clip（画布内区域）
  targetW: number,            // clip 在送图空间的比例尺寸（见 M4 几何）
  targetH: number,
  options: TileReadOptions,
  requireOpaque: boolean,
): Promise<Uint8Array | null>
```

- 单次调用：`imaging.getPixels({ documentID, sourceBounds: bounds,
  targetSize: { width: targetW, height: targetH }, ...getPixelsOptions })`，
  `getPixelsOptions` 复用 `pixelReadOptions`（componentSize 8 / sRGB 强转 /
  ProPhoto 标记 / 16 位 `skipConversionRead`），回退读（原生位深重试）同样带
  targetSize。
- 坐标映射与校验（合成读原点 (0,0)，官方文档：返回 `sourceBounds` 是
  金字塔层坐标，`level` 为层级）：
  1. `scale = 2 ** result.level`；`nativeLeft = sb.left * scale` …
  2. 校验 `img.width/height` 与 `targetW/targetH` 一致（不透明文档不应触发
     trim；不一致或 `level` 缺失 → 回退，见下）。
  3. 若 `sb`（换算回原生坐标后）≠ bounds：按比例换算送图空间偏移落位
     （等价现有 blit 偏移逻辑），换算出现非整数/越界 → 回退。
- `requireOpaque` 扫描在缩小后的 alpha 上进行（L699-703 同款循环）。
  安全性论证：降采样是加权平均，任何原生 alpha<255 的像素只会把均值拉低，
  不可能把 <255 平均成 255 → 「缩后全 255 ⇒ 原生全 255」，不会漏检透明。
  反向（原生不透明被误判）不存在。仍需实测确认 PS 实现符合该假设
  （探针 P2，§6）。
- 产出即送图尺寸 RGBA，**不再有 1MP 分块循环与本地 resize**。
- 回退条件（任一命中 → 返回 null 并记 `diagKey("targetSize 回退", reason)`，
  调用方落回现有 `readRegionRgbaTiled` + `resizeRgba` 全路径）：
  1. `imaging.getPixels` 不可用或返回缺 `level` 字段（老宿主行为未知）；
  2. 返回尺寸 / 坐标映射校验失败；
  3. `bounds` 面积 ≤ `targetW*targetH`（无收益，不值得引入新路径）；
  4. `requireOpaque` 扫描发现透明（→ 现有路径 B，语义不变）。

### M4 captureSelection 接线

现流程（capture.ts L1334-1431）：路径 A 全分辨率读 → （padInfo 时）原生空间
补边延展 → preset 时 `resizeRgba`/`resizeGray` 缩放。改为：

- **preset 且路径 A**：先按 expanded/clip 几何算送图空间子区：
  `sendClipW = round(clipW * sendWidth / expanded.width)`、
  `sendOffX = round(offX * sendWidth / expanded.width)`（offX/offY 为现有
  clip 相对 expanded 的偏移，L1317-1318）。
  - 无 padInfo（clip == expanded）：`sendPixels = readRegionRgbaScaled(…, sendWidth, sendHeight)`。
  - 有 padInfo：`readRegionRgbaScaled(…, sendClipW, sendClipH)` 后用现有
    `extendRgbaToRegion` 在送图空间补边（边缘复制与线性缩放可交换，
    结果与「原生补边→缩放」逐位一致，无需本地 resize）。
  - 跳过 `resizeRgba`（L1405-1416）；`sendMask` 仍走原生 mask + `resizeGray`
    （L1420-1428，不变）。
- **custom 模式 / 路径 B / M3 回退**：完全走现有路径，行为不变。
- `assertPresetSendSize`（L1403）与产物尺寸断言（L1434-1443）不变，
  作为最终几何守卫。

### M5 placeBack 蒙版缓冲收窄

`applyLayerMask`（placeBack.ts L390-454）：

- 现状：`composeCanvasMask` 整画布黑底 + 区域写入（144MB @12k²），整画布
  `putLayerMask(targetBounds = 全画布, replace: true)`。
- 目标：缓冲收窄到贴回 bbox（`geometry.outW/outH` + 2px 安全边），写入
  `targetBounds = { left: targetLeft, top: targetTop, width: outW, height: outH }`。
- **前置探针 P3**（必须先跑）：`replace: true` + 子区域 `targetBounds` 时，
  bbox 外的既有蒙版是否被清空。清空 → M5 落地；不清空 → 放弃收窄，保留
  整画布合成，仅把 `scaleSamplesToDepth` 的中间拷贝合并（省一份临时缓冲）。
- 收益与动机：12k² 画布 144MB → bbox 尺寸；同时规避 ≥8192² 灰度
  `createImageDataFromBuffer` 的单缓冲风险。
- `writePixels`（placeBack.ts L150-196）不动：贴回内容本来就需要原生尺寸。

### M6 诊断

- `readRegionRgbaScaled`：记录 `level`、返回尺寸、映射换算值、回退原因。
- `captureMask` 分块：瓦片数、总耗时（对齐现有「阶段耗时」格式）。
- `captureSelection` 的「捕获完成」（L1454-1460）补 `contentReadPath:
  "targetSize" | "tiled-fallback" | "pathB"`，便于线上统计回退率。

## 3. 兼容性与风险

| 风险 | 评估与对策 |
|---|---|
| 画质：PS 金字塔降采样 ≠ 本地 Lanczos | 预设送图本就交给生成模型，肉眼差异预期不可见；仍做 A/B（探针 P2 输出两版 PNG + PSNR），验收 ≥ 40dB 或评审确认无可见差异 |
| 用户「性能缓存级别」偏好 = 1 | 无金字塔层可用时 PS 仍会从 level 0 缩放（正确性不变，收益下降）；`level` 字段可观测，不改用户偏好 |
| requireOpaque 缩后扫描漏检透明 | 理论不可能（见 M3 论证）+ 探针 P2 用稀疏透明像素文档验证决策一致 |
| 16 位文档（skipConversionRead）与 targetSize 组合 | 回退读带同样参数；探针 P2 覆盖 16 位用例；异常即回退全分辨率路径 |
| 老版本 PS 对 targetSize 行为差异 | 回退条件 1/2 兜底，最坏等于现状 |
| M5 replace+子区域语义不符 | 探针 P3 决定落地与否，不符合则不收窄（零回归） |
| 路径 B 回退率上升 | M6 统计 `contentReadPath`；回退率异常时回看 P2 结论 |

## 4. 测试计划

- **Node 单测**（tileRead.ts 纯几何，现有测试惯例）：
  `blitGrayTileInto`（落位/越界/负偏移）；send 几何换算（含 padInfo、
  canvas 边界裁剪、round 误差 ±1）。
- **探针脚本**（docs/probes/，仿现有 probe 惯例，独立于生产代码）：
  - P1：targetSize 行为探针——8k/12k 文档上验证返回 `level`、`sourceBounds`
    坐标系假设、trim 与 targetSize 的交互、16 位文档组合。
  - P2：画质与 alpha 语义——targetSize 直读 vs 全分辨率+Lanczos 的
    PSNR/逐像素差；稀疏透明像素下 requireOpaque 决策一致性。
  - P3：putLayerMask `replace:true` + 子区域 `targetBounds` 的 bbox 外行为。
- **实测矩阵**（每格 3 次取 P50，用现有「阶段耗时」/「捕获完成」埋点）：

| 文档 | 模式 | 基线（改前） | 改后 |
|---|---|---|---|
| 4000² / 8000² / 12000²，8bit RGB | preset 1024² | 抓取总时长、各阶段耗时、内存峰值（UDT 控制台 600MB 告警） | 同左 |
| 8000²，16bit | preset | 同上（重点：回退路径耗时） | 同上 |
| 4000² | custom | 同上（应无变化） | 同上（断言无回归） |
| 贴回回归 | — | 现有 placeback 用例全过 | 同左 + M5 行为探针结论 |

## 5. 验收标准

1. preset 路径 12000² 文档抓取总时长 P50 < 3s（基线实测后复核该阈值；
   若基线本身 < 3s 则要求 ≥ 2× 提升）。
2. 内容读取阶段内存峰值 ≤ 32MB（现 256MB+）。
3. 全部既有断言（送图尺寸、PNG 长度）与贴回回归通过；custom/expand/superres
   路径行为不变。
4. `targetSize 回退` 率 < 5%（8bit RGB preset 主场景）。
5. 画质 P2 通过（PSNR ≥ 40dB 或评审确认）。

## 6. 实施前必须先跑的探针（决策点）

| 探针 | 验证假设 | 不成立的替代方案 |
|---|---|---|
| P1 | level/sourceBounds 坐标系、trim×targetSize 交互 | 坐标换算改为「只接受 sb==bounds 的干净返回」，trim 场景一律回退 |
| P2 | 缩后 alpha 扫描决策一致；画质可接受 | requireOpaque 场景回退全分辨率扫描（仅透明检测走老路，收益减半） |
| P3 | putLayerMask 子区域写入清空 bbox 外 | M5 不落地，保留整画布合成 |

M2 的一个附带决策：整块 padToSize 分支在分块化后是否保留（预计可删，
删除前确认无其他调用方）。
