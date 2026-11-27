# RunningHub 接入目标调整计划：切换到 Qwen 2.1 工作流 API

- 分支：`feat/rh-qwen21-workflow`（已从 main 创建）
- 日期：2026-11-27
- 状态：节点映射已探测完毕（附录 A/B），待评审后实施

## 1. 背景与目标

RunningHub 平台当前的接入目标是两个**标准模型 API**：

| 现有模型 | 接口 | 处理 |
|---|---|---|
| `rh-qwen-image-edit-2-0` 千问 2.0 图像编辑 | `/openapi/v2/alibaba/qwen-image-2.0/image-edit` | selection 局部重绘 |
| `rh-wan-2-2-i2i` Wan 2.2 图生图 | `/openapi/v2/rhart-video/wan-2.2/image-to-image` | 显式尺寸 i2i |

本次调整：**移除上述两个接入目标**，替换为以下两个 **ComfyUI 工作流 API**（apiType=5）：

| 新目标 | 工作流 | 接口 | 与插件工作流的对应 |
|---|---|---|---|
| `2111655921838546945` | Qwen 2.1 移除 / 局部重绘 Turbo | `https://www.runninghub.cn/openapi/v2/run/workflow/2111655921838546945` | selection（蒙版+空提示词=精准移除；蒙版+提示词=局部重绘） |
| `2114534439169646593` | Qwen 2.1 无痕扩图 | `https://www.runninghub.cn/openapi/v2/run/workflow/2114534439169646593` | expand（阔图扩图，目前仅 Siliconed） |

两者是现有 Siliconed 本地双工作流（绿蒙版移除 / 无痕扩图）的云端同款（同作者 GH 工作流家族）。

## 2. 接口调用方式（已核实）

- **提交**：`POST /openapi/v2/run/workflow/<apiInfoId>`（注意带 `/openapi/v2` 前缀），鉴权沿用 `Authorization: Bearer <API Key>`。页面 cURL 示例中 `nodeInfoList` 为空数组，即不传节点参数时全用工作流发布默认值。
- **请求体**：
  ```json
  {
    "addMetadata": false,
    "nodeInfoList": [
      { "nodeId": "<节点ID>", "fieldName": "<字段名>", "fieldValue": "<值>" }
    ]
  }
  ```
- **响应与轮询**：返回 `taskId/status/results`，轮询仍用 `/openapi/v2/query`。**provider 传输层（提交→轮询→下载）无需改动**。
- **输出尺寸**：两个工作流内部均经 `GH_CropRestore` 还原，**输出尺寸 = 输入图像尺寸**，现有贴回逻辑（按返回实际宽高缩放）直接兼容。
- **seed**：API 强制重置，无需处理。

## 3. 节点映射探测（已完成）

已用 `POST /api/openapi/getJsonApiFormat`（body: `{apiKey, workflowId}`）拉取两个工作流的 API JSON 并解析，完整映射见附录 A/B。精确映射：

### 移除/局部重绘 Turbo（附录 A 摘要）

| nodeId | fieldName | 说明 |
|---|---|---|
| `299` | `image` | 输入图（LoadImageGoohai）。**蒙版从图片 alpha 通道派生**（透明=处理区，`保留透明通道=False`） |
| `22` | `Text` | 用户提示词。**空=移除模式，非空=局部重绘**（工作流内部 `GoohaiAnyExists`+`easy ifElse` 自动分支） |

其余节点（扩展系数 1.4/1.3、内部最大长边 2048、移除分支绿蒙版合成 #00ff00、重绘分支提示词优化器等）保持发布默认值，不通过 API 覆盖。

### 无痕扩图（附录 B 摘要）

| nodeId | fieldName | 说明 |
|---|---|---|
| `59` | `image` | 输入**原图**（不含补边）。蒙版同样从 alpha 派生（无痕扩图场景不使用） |
| `49` | `上` / `右` / `下` / `左` | 外扩数值，配合 `单位`=`百分比`（相对原图对应边） |
| `49` | `单位` | 固定传 `百分比` |
| `2` | `Text` | 可选追加提示词（空串即可；工作流自动前置「移除图像中的灰色区域…」） |

工作流自行按灰色 #808080 补边并「移除灰色区域」，`最大输出长边=5120`、`整除数=0` 保持默认。

### 与插件现有流程的差异（关键设计点）

1. **selection 蒙版传递**：现有抓取产物是 `imageBase64` + `maskPngBase64` 两个独立 PNG；RH 工作流要求把蒙版**合成进图片 alpha**（蒙版白色区域 → alpha=0）。provider 层新增合成步骤（Canvas `destination-out`），合成后再走现有请求体模板。
2. **expand 输入形态**：现有 Siliconed 路径送「整画布（含补边）」；RH 路径改为送**原内容区图像 + 外扩百分比**（与插件 PadPercent 同语义，直接换算），补边由工作流完成。生成结果为补边后全图，贴回时按实际尺寸缩放回抓取区域（现有逻辑兼容）。
3. **图片交付方式**：`fieldValue` 支持 Base64 data URI 或先传 `/openapi/v2/media/upload/binary` 拿 fileName（1 天有效）。优先实测 data URI（免上传、无临时文件）；若请求体超限再回退上传接口。联调时确认。

## 4. 改造方案

### 4.1 目录与预设（`src/providers/catalog.ts`）

- 删除 `RH_QWEN_ENDPOINT` / `RH_QWEN_BODY` / `RH_QWEN_BODY_LEGACY` / `RH_WAN_ENDPOINT` / `RH_WAN_BODY` 及两条旧目录项。
- 新增两条目录项（remove/redraw 放首位，`providerSwitchPatch` 取首个为切换默认）：
  - `rh-qwen21-remove-redraw`「Qwen 2.1 移除/局部重绘（RunningHub）」，`kind: "edit"`，`explicitSize: false`；endpoint = `/openapi/v2/run/workflow/2111655921838546945`；body 模板：
    ```json
    {
      "addMetadata": false,
      "nodeInfoList": [
        { "nodeId": "299", "fieldName": "image", "fieldValue": "{{image}}" },
        { "nodeId": "22", "fieldName": "Text", "fieldValue": "{{prompt}}" }
      ]
    }
    ```
  - `rh-qwen21-expand`「Qwen 2.1 无痕扩图（RunningHub）」，供 expand 工作流使用；endpoint = `/openapi/v2/run/workflow/2114534439169646593`；body 模板含 `{{image}}`、`{{padTop}} {{padRight}} {{padBottom}} {{padLeft}}`（数值型，模板渲染时去掉 % 符号）及空 `Text` 节点。
- `RH_DEFAULT_ENDPOINT` / `RH_DEFAULT_BODY_TEMPLATE` 指向新移除/重绘工作流。
- `TemplateVars` 需为 expand 模板补充 pad 四向变量（provider 分发处从 expand 抓取元数据换算）。

### 4.2 蒙版 alpha 合成（`src/providers/runninghub.ts` 或独立工具模块）

- 输入 `imageBase64` + `maskPngBase64` → 离屏 Canvas 合成 RGBA（蒙版白区 alpha=0）→ 输出带 alpha 的 PNG data URI 替换 `{{image}}`。
- 仅 selection 路径需要；expand 路径直接用原图 data URI。
- 注意 UXP 内存约束：沿用现有分块/避免大字符串多拷贝的做法。

### 4.3 设置迁移（`src/settings/store.ts` normalize 阶段）

- 老默认升级：`rhEndpoint`/`rhBodyTemplate` 等于旧默认值 → 覆盖为新默认值（沿用 `RH_QWEN_BODY_LEGACY` 升级模式）。
- 旧 modelId 映射：`rh-qwen-image-edit-2-0` / `rh-wan-2-2-i2i` → `rh-qwen21-remove-redraw`（避免 `getCatalogModel` 兜底到 `CATALOG[0]`（方舟模型）造成 providerId 与 modelId 不一致）。
- 用户自定义过的 endpoint/body **不覆盖**（旧标准 API 在 RH 侧仍可用，传输层未变）。

### 4.4 扩图工作流放开 RH（跨文件）

现状：expand 仅允许 Siliconed（UI 门控 + provider 层兜底报错）。放开为 Siliconed / runninghub：

- `src/components/RedrawPanel.tsx`：expand 分支 provider 判定改为「siliconed 或 runninghub」，提示文案相应调整。
- `src/providers/index.ts`：`input.expand && provider !== "siliconed"` 兜底放行 runninghub；分发时为 expand 模板提供 pad 百分比变量。
- 抓取复用 `captureExpandCanvas`（provider 无关），额外导出原内容区 rect / pad 百分比供模板使用。

### 4.5 空提示词语义（移除工作流）

工作流原生支持「蒙版+空提示词=精准移除」（内部按 Text 是否为空自动分支）。`promptBlocksSubmit` 调整为：selection 工作流下 `siliconed` 与 `runninghub` 均允许空提示词。纯函数改动 + 单测同步。

### 4.6 不改动的部分

- `runninghub.ts` 传输层（提交/轮询/下载/超时/`runningHubProbe` 零成本探测）；
- 队列、贴回（含 expand 贴回 `placeBackExpand`）、尺寸预设、模板绑定一次性覆盖机制；
- 设置面板 RH 区（endpoint/请求体模板编辑框原样复用，仅默认值变化）。

## 5. 任务分解

| # | 任务 | 涉及文件 |
|---|---|---|
| 1 | catalog 替换目录项、默认模板、pad 变量 | `src/providers/catalog.ts` |
| 2 | 蒙版 alpha 合成工具 + selection 路径接入 | `src/providers/`（新工具或 runninghub.ts） |
| 3 | 设置迁移（老默认升级 + 旧 modelId 映射） | `src/settings/store.ts` |
| 4 | expand 放开 RH（UI 门控 + provider 分发 + pad 换算） | `RedrawPanel.tsx`、`providers/index.ts` |
| 5 | 空提示词判定调整 | `src/task/promptPolicy.ts` |
| 6 | 单测更新（模板预设、空提示词、迁移、alpha 合成） | `templates.test.ts`、`promptPolicy.test.ts` 等 |
| 7 | 真机联调：selection 移除 / selection 重绘 / expand 三条路径各跑通并贴回；确认 data URI 直传可行性 | — |

## 6. 验收标准

- `npm test` 全绿（现有 224 条用例不回退）。
- 切到 RunningHub 平台：模型下拉仅显示两个新模型，默认为移除/重绘。
- 老配置用户升级后：modelId 自动映射到新模型，默认 endpoint/body 自动升级，自定义配置原样保留。
- selection：蒙版+提示词=局部重绘，蒙版+空提示词=移除；结果按实际尺寸贴回正确。
- expand：provider 为 runninghub 时可入队扩图（原图+pad 百分比送参）并贴回；Siliconed 行为不变。
- 方舟 / Siliconed / IOPaint / 自定义接口路径回归无影响。

## 7. 风险与备注

- 工作流节点 ID 由 RH 侧发布者掌控，后续改版会静默变更请求体；本计划的附录映射为当前版本基准，必要时用户可在设置面板自行改模板兜底（现有编辑框已支持）。
- 工作流 API 计费与会员等级限制（消费级 Key 需基础版会员）由用户侧承担，插件只做错误透传（现有 `errorCode/errorMessage/failedReason` 组装已覆盖）。
- data URI 请求体若超 RH 大小限制，回退 `/openapi/v2/media/upload/binary` 上传方案（任务 7 验证）。
- 探测用的 API Key 未落盘；附录映射来自 `getJsonApiFormat` 实测返回。

## 附录 A：移除/局部重绘 Turbo 节点结构（2111655921838546945）

关键节点（`nodeId | class_type | 关键 inputs`）：

- `299 LoadImageGoohai`：`image`（输入图，**蒙版由 alpha 派生**）、`保留透明通道=False`、`crop=''`
- `22 DF_Text_Box`：`Text`（用户提示词；标题即「清空提示词或禁用本节点为移除；非空提示词为局部重绘」）
- `260 GoohaiAnyExists` ← 22；`262 easy ifElse`：Text 空 → 移除分支结果（212），非空 → 重绘分支结果（252）
- 移除分支：`201 GH_MaskCropV2`（扩展系数 左/右/下=1.4、上=1.3、遮罩填充=True）→ `204 GulfSeaImageMergeMask`（`205 ColorImage` #00ff00，透明度 0.4，把蒙版区染绿）→ `207 图像缩放范围孤海`（长边≤`288 GoohaiUniversalSlider` 2048，整除数 32）→ `118 TextEncodeQwenImage21GH`（prompt 固定「移除图像中的绿色区域」）→ 采样 → `212 GH_CropRestore`（还原回原尺寸）
- 重绘分支：`249 GH_MaskCropV2`（同扩展系数）→ `250 图像缩放V2`（≤2048/32）→ `255 TextEncodeQwenImage21GH`（prompt ← `179 QwenImagePromptOptimizer`，其用户提示词 ← 22）→ 采样（Lora `Qwen2.1 一致性无偏移_GH_V1.0` 0.7）→ `252 GH_CropRestore`
- 输出：`300 SaveImage`（262 分支选择结果，原尺寸）

## 附录 B：无痕扩图节点结构（2114534439169646593）

- `59 LoadImageGoohai`：`image`（原图，无补边）
- `49 孤海外补画板可视化`：`图像/遮罩` ← 59；`上=100 下=300 左=0 右=0`（默认示例）、`单位=百分比`、`gh_visual_ratio=自由比例`、`外补颜色=#808080`、`最大输出长边=5120`、`整除数=0`
- `40 孤海遮罩分析` ← 49 → `39 数学运算_孤海` → `24 GH_MaskCropV2`（扩展系数动态）→ `5 图像缩放V2`（`27 GoohaiUniversalSlider` 2560 上限、整除数 32、填充 #808080）
- 提示词：`32 CR Text Concatenate`（`33 easy string` 固定「移除图像中的灰色区域，无缝自然延展为完整图像。」+ `2 DF_Text_Box` 用户追加）→ `7 TextEncodeQwenImage21GH`
- 采样（Lora `Qwen2.1_扩图_GH_3750` 0.7）→ `21 VAEDecode` → `25 GH_CropRestore`（还原到补边后原像素）→ `46 SaveImage`
