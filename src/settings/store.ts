import { photoshop, uxp } from "../globals";
import {
  migrateRhLegacy,
} from "../providers/catalog";
import type { ProviderId } from "../providers/types";
import {
  normalizeSiliconTarget,
  normalizeSiliconTargetPolicy,
} from "../providers/siliconedTarget";
import {
  normalizePresetId,
  normalizeSizeMode,
} from "../ps/presetFit";
import {
  normalizeExpandMaxSample,
  normalizePanelWorkflow,
} from "../ps/expandPlan";
import { normalizePromptTemplates } from "./templates";
import { DEFAULT_SETTINGS, RedrawSettings, TEMPLATE_SLOTS } from "./types";
import { normalizeUpscaleLongSide } from "../core/upscalePlan";

/**
 * 常规设置存 plugin data folder 的 JSON；API Key 默认存 secureStorage（加密），
 * PS 2027（主版本 ≥ 28）因宿主钥匙串崩溃降级为同目录 JSON 文件（见下）。
 * uxp.types 对 storage 子模块的类型不完整，这里用最小结构接口直接取用。
 */
const SETTINGS_FILE = "redraw-settings.json";

/** 按平台分开存 Key；ark 沿用旧键名，老用户已保存的 Key 无需重填。 */
const KEY_NAMES: Record<ProviderId, string> = {
  ark: "arkApiKey",
  runninghub: "runninghubApiKey",
  comfyui: "comfyuiApiKey",
  // Siliconed 走本机 CLI，无 API Key；保留键名以满足 ProviderId 全覆盖
  siliconed: "siliconedApiKey",
  // IOPaint 同样走本机 HTTP 服务，无鉴权
  iopaint: "iopaintApiKey",
  custom: "customApiKey",
};

interface UXPFileLike {
  read(): Promise<string>;
  write(text: string): Promise<void>;
}
interface UXPFolderLike {
  getEntry(name: string): Promise<UXPFileLike | undefined>;
  createFile(
    name: string,
    options: { overwrite?: boolean },
  ): Promise<UXPFileLike>;
}
interface UXPFileSystem {
  localFileSystem: { getDataFolder(): Promise<UXPFolderLike> };
  secureStorage?: {
    setItem(key: string, value: string): Promise<void>;
    getItem(key: string): Promise<Uint8Array>;
    removeItem(key: string): Promise<void>;
  };
}

const storage = (uxp as unknown as { storage: UXPFileSystem }).storage;

/** UXP（PS 24.x）未暴露全局 TextDecoder，自行实现 UTF-8 解码。 */
const decodeUtf8 = (bytes: Uint8Array): string => {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b < 0x80) {
      out += String.fromCharCode(b);
      i += 1;
    } else if (b < 0xe0) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if (b < 0xf0) {
      out += String.fromCharCode(
        ((b & 0x0f) << 12) |
          ((bytes[i + 1] & 0x3f) << 6) |
          (bytes[i + 2] & 0x3f),
      );
      i += 3;
    } else {
      const cp =
        ((b & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      out += String.fromCharCode(
        0xd800 + ((cp - 0x10000) >> 10),
        0xdc00 + ((cp - 0x10000) & 0x3ff),
      );
      i += 4;
    }
  }
  return out;
};

// ---------- PS 2027 钥匙串崩溃规避 ----------

/**
 * PS 2027（主版本 ≥ 28）的 UXP 运行时调用 macOS SecItemAdd 时，
 * Security.framework 内部 CFRelease(NULL) 自爆（EXC_BREAKPOINT / SIGTRAP，
 * 进程级崩溃，try/catch 无法捕获）。受影响宿主完全不调用 secureStorage 的
 * 任何 API（getItem 是否同样崩溃未验证，一并避开），API Key 降级存
 * plugin data folder 的 JSON 文件；老用户钥匙串里的 Key 无法自动迁移，
 * 需在 PS 2027 上重新填写一次。
 */
const KEYCHAIN_CRASH_MIN_MAJOR = 28;
const API_KEYS_FILE = "redraw-apikeys.json";

/** 非 PS 宿主 photoshop 为 {}，访问 app 抛错按未知处理。 */
const photoshopMajor = (): number | null => {
  try {
    const v = (photoshop.app as { version?: unknown }).version;
    if (typeof v !== "string") return null;
    const major = Number.parseInt(v.split(".")[0] ?? "", 10);
    return Number.isFinite(major) ? major : null;
  } catch {
    return null;
  }
};

/**
 * 只有「确认」主版本 < 28 的宿主才允许用钥匙串；版本读取失败 / 非 PS
 * 宿主一律降级文件存储——fail-safe，避免检测失效时走回崩溃路径。
 */
const useFileApiKeyStorage = (): boolean => {
  const major = photoshopMajor();
  return major == null || major >= KEYCHAIN_CRASH_MIN_MAJOR;
};

const getSecureStorage = () => {
  // 兜底防线：即使未来新增调用点绕过 useFileApiKeyStorage，
  // 受影响宿主也不允许触达钥匙串
  if (useFileApiKeyStorage()) {
    throw new Error("PS 2027 钥匙串存在崩溃问题，已禁用 secureStorage");
  }
  if (!storage.secureStorage) {
    throw new Error("secureStorage 不可用（需要 Photoshop 24.2+）");
  }
  return storage.secureStorage;
};

const readApiKeysFile = async (): Promise<Record<string, string>> => {
  try {
    const folder = await storage.localFileSystem.getDataFolder();
    const file = await folder.getEntry(API_KEYS_FILE);
    if (!file) return {};
    const parsed: unknown = JSON.parse(await file.read());
    if (!parsed || typeof parsed !== "object") return {};
    const keys: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") keys[name] = value;
    }
    return keys;
  } catch {
    // 文件缺失 / 损坏时视为空，避免阻塞加载（与 loadSettings 容错口径一致）
    return {};
  }
};

const writeApiKeysFile = async (keys: Record<string, string>): Promise<void> => {
  const folder = await storage.localFileSystem.getDataFolder();
  const file = await folder.createFile(API_KEYS_FILE, { overwrite: true });
  await file.write(JSON.stringify(keys, null, 2));
};

// ---------- API Key ----------

export const saveApiKey = async (
  provider: ProviderId,
  key: string,
): Promise<void> => {
  if (useFileApiKeyStorage()) {
    const keys = await readApiKeysFile();
    keys[KEY_NAMES[provider]] = key;
    await writeApiKeysFile(keys);
    return;
  }
  await getSecureStorage().setItem(KEY_NAMES[provider], key);
};

export const loadApiKey = async (provider: ProviderId): Promise<string> => {
  if (useFileApiKeyStorage()) {
    const keys = await readApiKeysFile();
    return keys[KEY_NAMES[provider]] ?? "";
  }
  const data = await getSecureStorage().getItem(KEY_NAMES[provider]);
  if (!data || data.length === 0) return "";
  return decodeUtf8(data);
};

export const clearApiKey = async (provider: ProviderId): Promise<void> => {
  if (useFileApiKeyStorage()) {
    const keys = await readApiKeysFile();
    if (!(KEY_NAMES[provider] in keys)) return;
    delete keys[KEY_NAMES[provider]];
    await writeApiKeysFile(keys);
    return;
  }
  await getSecureStorage().removeItem(KEY_NAMES[provider]);
};

// ---------- 常规设置 ----------

export const loadSettings = async (): Promise<RedrawSettings> => {
  try {
    const folder = await storage.localFileSystem.getDataFolder();
    const file = await folder.getEntry(SETTINGS_FILE);
    if (!file) return { ...DEFAULT_SETTINGS };
    const merged = { ...DEFAULT_SETTINGS, ...JSON.parse(await file.read()) };
    // 旧版 RunningHub 配置迁移（纯函数见 catalog.ts）：endpoint/请求体均为旧默认
    // （标准模型 API）→ 一并升级为新工作流默认；用户自定义过任一项则原样保留
    // （旧标准 API 在 RH 侧仍可用）。旧模型 id 映射为新移除/局部重绘模型，
    // 避免 getCatalogModel 兜底到 CATALOG[0] 方舟模型
    Object.assign(
      merged,
      migrateRhLegacy({
        rhEndpoint: merged.rhEndpoint,
        rhBodyTemplate: merged.rhBodyTemplate,
        modelId: merged.modelId,
      }),
    );
    // 提示词模板槽位固定：旧配置缺字段或长度不符时补齐 / 截断，避免主面板渲染越界；
    // 老模板没有 providerId（跟随当前服务商），未知 providerId 原样保留供 UI 标记失效
    merged.promptTemplates = normalizePromptTemplates(
      merged.promptTemplates,
      TEMPLATE_SLOTS,
    );
    // 固定后缀默认空字符串：旧配置缺字段 / 非字符串时回退空，已有自定义值原样保留
    merged.promptSuffix =
      typeof merged.promptSuffix === "string" ? merged.promptSuffix : "";
    // 队列折叠开关：旧配置缺字段 / 非布尔值一律按「展开」处理
    merged.queueCollapsed = merged.queueCollapsed === true;
    // 尺寸模式 / 固定预设做归一化：旧配置缺字段或存了非法值时回退默认
    merged.sizeMode = normalizeSizeMode(merged.sizeMode);
    merged.fixedPresetId = normalizePresetId(merged.fixedPresetId);
    // 主面板工作流 / 扩图采样上限归一化（旧配置缺字段回退 selection / CLI 默认）
    merged.panelWorkflow = normalizePanelWorkflow(merged.panelWorkflow);
    merged.expandMaxSample = normalizeExpandMaxSample(merged.expandMaxSample);
    // 跨机设置做归一化：旧配置缺字段或存了非法值时回退「本机 + 自动切换」
    merged.siliconedComputeTarget = normalizeSiliconTarget(
      merged.siliconedComputeTarget,
    );
    merged.siliconedTargetMac =
      typeof merged.siliconedTargetMac === "string"
        ? merged.siliconedTargetMac
        : "";
    // 选了「指定 Mac」但没有 id（旧配置 / 手改）：回退本机，避免提交时必然 blocked
    if (merged.siliconedComputeTarget === "mac" && !merged.siliconedTargetMac.trim()) {
      merged.siliconedComputeTarget = "local";
    }
    merged.siliconedTargetPolicy = normalizeSiliconTargetPolicy(
      merged.siliconedTargetPolicy,
    );
    // 处理方式：旧配置缺字段或非法值回退「自动」
    merged.siliconedMode =
      merged.siliconedMode === "remove" || merged.siliconedMode === "redraw"
        ? merged.siliconedMode
        : "auto";
    // 超分目标长边：旧配置缺字段或非法值回退 4096
    merged.upscaleLongSide = normalizeUpscaleLongSide(merged.upscaleLongSide);
    // 诊断开关默认关闭；磁盘上限默认 2GB（旧配置缺字段时补齐）
    merged.debugDiag = merged.debugDiag === true;
    const diskMb = Number(merged.queueDiskLimitMB);
    merged.queueDiskLimitMB =
      Number.isFinite(diskMb) && diskMb > 0 ? Math.round(diskMb) : 2048;
    return merged;
  } catch {
    // 首次运行 / 文件损坏时回退默认值
    return { ...DEFAULT_SETTINGS };
  }
};

export const saveSettings = async (settings: RedrawSettings): Promise<void> => {
  const folder = await storage.localFileSystem.getDataFolder();
  const file = await folder.createFile(SETTINGS_FILE, { overwrite: true });
  await file.write(JSON.stringify(settings, null, 2));
};
