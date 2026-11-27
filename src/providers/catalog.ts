import { MODELS } from "../ark/models";
import {
  PROVIDERS,
  type CatalogModel,
  type ProviderId,
} from "./types";

/**
 * 全平台模型目录：设置面板按平台过滤展示，生成时以模型自带的 provider 为准。
 * Ark 模型复用原有预设；RunningHub / ComfyUI / 自定义接口使用各自平台默认参数。
 */

/** 设置面板默认值（首次运行 / 切换平台时使用）。 */
export const RH_DEFAULT_BASE_URL = "https://www.runninghub.cn";
export const COMFY_DEFAULT_BASE_URL = "http://127.0.0.1:8188";
/** Siliconed.app 内置的 CLI；路径可在设置面板修改。 */
export const SILICONED_DEFAULT_CLI_PATH =
  "/Applications/Siliconed.app/Contents/Helpers/silicontrol";
/** 本地 IOPaint 服务（`iopaint start --port=18088`）。 */
export const IOPAINT_DEFAULT_BASE_URL = "http://127.0.0.1:18088";
/** IOPaint 擦除模型：lama（快）/ mat（慢但质量更好）。 */
export const IOPAINT_DEFAULT_MODEL = "lama";
export const CUSTOM_DEFAULT_HEADERS = `{
  "Content-Type": "application/json"
}`;
export const CUSTOM_DEFAULT_BODY = `{
  "prompt": "{{prompt}}",
  "image": "{{image}}"
}`;
export const CUSTOM_DEFAULT_RESULT_PATH = "data.0.b64_json";

/** Qwen 2.1 移除 / 局部重绘 Turbo 工作流（ComfyUI 工作流 API）。 */
const RH_WF_REMOVE_REDRAW_ENDPOINT =
  "/openapi/v2/run/workflow/2111655921838546945";
/**
 * 工作流 API 按 nodeInfoList 传节点参数：
 * - 节点 299 输入图，{{image}} = 上传素材库返回的 fileName（直传超长 data URI
 *   会触发节点校验递归溢出），蒙版从图片 alpha 通道派生（白区 → alpha=0，由
 *   provider 层合成）；
 * - 节点 22 提示词，空 = 移除模式，非空 = 局部重绘（工作流内部分支）；
 * 其余节点（扩展系数、内部缩放上限等）保持发布默认值。
 */
const RH_WF_REMOVE_REDRAW_BODY = `{
  "addMetadata": false,
  "nodeInfoList": [
    { "nodeId": "299", "fieldName": "image", "fieldValue": "{{image}}" },
    { "nodeId": "22", "fieldName": "Text", "fieldValue": "{{prompt}}" }
  ]
}`;

/** Qwen 2.1 无痕扩图工作流（ComfyUI 工作流 API）。 */
const RH_WF_EXPAND_ENDPOINT = "/openapi/v2/run/workflow/2114534439169646593";
/**
 * 送原图（不含补边，{{image}} = 上传素材库返回的 fileName）+ 四边外扩百分比
 * （相对原图对应边，与插件 PadPercent 同语义），节点 49 单位固定「百分比」；
 * 节点 2 的 Text 为可选追加提示词（可留空）。
 * 输出 = 补边后全图（原像素 + 外扩），贴回按实际尺寸缩放。
 */
const RH_WF_EXPAND_BODY = `{
  "addMetadata": false,
  "nodeInfoList": [
    { "nodeId": "59", "fieldName": "image", "fieldValue": "{{image}}" },
    { "nodeId": "49", "fieldName": "上", "fieldValue": "{{padTop}}" },
    { "nodeId": "49", "fieldName": "右", "fieldValue": "{{padRight}}" },
    { "nodeId": "49", "fieldName": "下", "fieldValue": "{{padBottom}}" },
    { "nodeId": "49", "fieldName": "左", "fieldValue": "{{padLeft}}" },
    { "nodeId": "49", "fieldName": "单位", "fieldValue": "百分比" },
    { "nodeId": "2", "fieldName": "Text", "fieldValue": "{{prompt}}" }
  ]
}`;

export const RH_DEFAULT_ENDPOINT = RH_WF_REMOVE_REDRAW_ENDPOINT;
export const RH_DEFAULT_BODY_TEMPLATE = RH_WF_REMOVE_REDRAW_BODY;

// ---- 旧标准模型 API 的默认值（目录已移除，仅供载入设置时升级老默认配置） ----

export const RH_LEGACY_ENDPOINTS: readonly string[] = [
  "/openapi/v2/alibaba/qwen-image-2.0/image-edit",
  "/openapi/v2/rhart-video/wan-2.2/image-to-image",
];
export const RH_LEGACY_BODY_TEMPLATES: readonly string[] = [
  `{
  "imageUrls": ["{{image}}", "{{mask}}"],
  "prompt": "{{prompt}}"
}`,
  `{
  "imageUrls": ["{{image}}"],
  "prompt": "{{prompt}}"
}`,
  `{
  "272##image": "{{image}}",
  "79##text": "{{prompt}}",
  "267##select": "{{aspect}}",
  "270##value": "{{width}}",
  "271##value": "{{height}}",
  "242##file_type": "png"
}`,
];

/** 已下线的旧目录模型 id（载入设置时映射到新工作流模型）。 */
export const RH_LEGACY_MODEL_IDS: readonly string[] = [
  "rh-qwen-image-edit-2-0",
  "rh-wan-2-2-i2i",
];

/**
 * 旧版 RunningHub 配置迁移（loadSettings 归一化阶段调用，纯函数可单测）：
 * - endpoint 与请求体均为旧默认 → 一并升级为新工作流默认；
 *   用户自定义过任一项则原样保留（旧标准 API 在 RH 侧仍可用，传输层未变）；
 * - 旧模型 id 映射为新移除/局部重绘模型，避免 getCatalogModel 兜底到方舟模型。
 */
export const migrateRhLegacy = (prev: {
  rhEndpoint: string;
  rhBodyTemplate: string;
  modelId: string;
}): { rhEndpoint: string; rhBodyTemplate: string; modelId: string } => {
  const pairIsLegacy =
    RH_LEGACY_ENDPOINTS.includes(prev.rhEndpoint) &&
    RH_LEGACY_BODY_TEMPLATES.includes(prev.rhBodyTemplate);
  return {
    rhEndpoint: pairIsLegacy ? RH_DEFAULT_ENDPOINT : prev.rhEndpoint,
    rhBodyTemplate: pairIsLegacy ? RH_DEFAULT_BODY_TEMPLATE : prev.rhBodyTemplate,
    modelId: RH_LEGACY_MODEL_IDS.includes(prev.modelId)
      ? "rh-qwen21-remove-redraw"
      : prev.modelId,
  };
};

export const CATALOG: CatalogModel[] = [
  ...MODELS.map((m) => ({ ...m, provider: "ark" as const })),
  {
    // RH 平台目录首位 = 切换平台时的默认模型（providerSwitchPatch 取首个）
    id: "rh-qwen21-remove-redraw",
    provider: "runninghub",
    label: "Qwen 2.1 移除/局部重绘（RunningHub）",
    kind: "edit",
    // 工作流内部自带扩展与缩放，输出尺寸 = 输入尺寸，无需显式请求尺寸
    explicitSize: false,
    minPixels: 0,
    maxPixels: 0,
    rhEndpoint: RH_WF_REMOVE_REDRAW_ENDPOINT,
    rhBodyTemplate: RH_WF_REMOVE_REDRAW_BODY,
  },
  {
    id: "rh-qwen21-expand",
    provider: "runninghub",
    label: "Qwen 2.1 无痕扩图（RunningHub）",
    kind: "i2i",
    explicitSize: false,
    minPixels: 0,
    maxPixels: 0,
    rhEndpoint: RH_WF_EXPAND_ENDPOINT,
    rhBodyTemplate: RH_WF_EXPAND_BODY,
  },
  {
    id: "comfyui-local",
    provider: "comfyui",
    label: "ComfyUI 本地工作流",
    kind: "i2i",
    explicitSize: false,
    minPixels: 0,
    maxPixels: 0,
  },
  {
    id: "siliconed-qwen-edit",
    provider: "siliconed",
    label: "Qwen-Image-2.1 Turbo 编辑（Siliconed 本地）",
    kind: "edit",
    // 尺寸由 provider 内部规划（每边 ≥512、32 对齐、≤1MP），贴回仍按 expanded 缩放
    explicitSize: false,
    minPixels: 0,
    maxPixels: 1048576,
    sizeAlign: 32,
    minSide: 512,
  },
  {
    id: "iopaint-lama",
    provider: "iopaint",
    label: "IOPaint 本地擦除（LaMa / MAT）",
    kind: "edit",
    // 服务端输出与输入同尺寸；尺寸对齐沿用捕获层的 32 对齐
    explicitSize: false,
    minPixels: 0,
    maxPixels: 0,
    sizeAlign: 32,
  },
  {
    id: "custom-http",
    provider: "custom",
    label: "自定义 HTTP 接口",
    kind: "i2i",
    explicitSize: false,
    minPixels: 0,
    maxPixels: 0,
  },
];

export const getCatalogModel = (id: string): CatalogModel =>
  CATALOG.find((m) => m.id === id) ?? CATALOG[0];

export const modelsForProvider = (provider: ProviderId): CatalogModel[] =>
  CATALOG.filter((m) => m.provider === provider);

export const providerIds = (): ProviderId[] => PROVIDERS.map((p) => p.id);
