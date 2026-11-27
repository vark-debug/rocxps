import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  migrateRhLegacy,
  RH_DEFAULT_ENDPOINT,
  RH_DEFAULT_BODY_TEMPLATE,
  RH_LEGACY_ENDPOINTS,
  RH_LEGACY_BODY_TEMPLATES,
} from "./catalog";
import { getCatalogModel, CATALOG } from "./catalog";

describe("migrateRhLegacy（旧标准 API 配置升级为新工作流）", () => {
  it("endpoint 与请求体均为旧默认 → 一并升级为新工作流默认", () => {
    for (const endpoint of RH_LEGACY_ENDPOINTS) {
      for (const body of RH_LEGACY_BODY_TEMPLATES) {
        const out = migrateRhLegacy({
          rhEndpoint: endpoint,
          rhBodyTemplate: body,
          modelId: "rh-qwen-image-edit-2-0",
        });
        assert.equal(out.rhEndpoint, RH_DEFAULT_ENDPOINT);
        assert.equal(out.rhBodyTemplate, RH_DEFAULT_BODY_TEMPLATE);
      }
    }
  });

  it("旧模型 id 映射为新移除/局部重绘模型（避免兜底到方舟模型）", () => {
    for (const id of ["rh-qwen-image-edit-2-0", "rh-wan-2-2-i2i"]) {
      const out = migrateRhLegacy({
        rhEndpoint: RH_DEFAULT_ENDPOINT,
        rhBodyTemplate: RH_DEFAULT_BODY_TEMPLATE,
        modelId: id,
      });
      assert.equal(out.modelId, "rh-qwen21-remove-redraw");
    }
  });

  it("用户自定义过 endpoint 或请求体 → 原样保留，不覆盖", () => {
    const customEndpoint = "https://proxy.example.com/openapi/v2/run/workflow/123";
    const customBody = '{"imageUrls": ["{{image}}"], "prompt": "{{prompt}}\n附加"}';
    const out = migrateRhLegacy({
      rhEndpoint: customEndpoint,
      rhBodyTemplate: customBody,
      modelId: "rh-wan-2-2-i2i",
    });
    assert.equal(out.rhEndpoint, customEndpoint);
    assert.equal(out.rhBodyTemplate, customBody);
    // 模型 id 仍映射，与自定义 endpoint/body 无关
    assert.equal(out.modelId, "rh-qwen21-remove-redraw");
  });

  it("新默认配置原样返回（已是工作流，无需迁移）", () => {
    const out = migrateRhLegacy({
      rhEndpoint: RH_DEFAULT_ENDPOINT,
      rhBodyTemplate: RH_DEFAULT_BODY_TEMPLATE,
      modelId: "rh-qwen21-remove-redraw",
    });
    assert.deepEqual(out, {
      rhEndpoint: RH_DEFAULT_ENDPOINT,
      rhBodyTemplate: RH_DEFAULT_BODY_TEMPLATE,
      modelId: "rh-qwen21-remove-redraw",
    });
  });

  it("其他平台模型 id 不受影响", () => {
    const out = migrateRhLegacy({
      rhEndpoint: RH_DEFAULT_ENDPOINT,
      rhBodyTemplate: RH_DEFAULT_BODY_TEMPLATE,
      modelId: "ark-seedream-4-0",
    });
    assert.equal(out.modelId, "ark-seedream-4-0");
  });
});

describe("RH 工作流目录", () => {
  it("RH 目录首位 = 移除/局部重绘工作流（切换平台默认选中）", () => {
    const rhModels = CATALOG.filter((m) => m.provider === "runninghub");
    assert.equal(rhModels[0].id, "rh-qwen21-remove-redraw");
    assert.equal(rhModels.map((m) => m.id).includes("rh-qwen21-expand"), true);
    // 旧模型已下线目录
    assert.equal(
      CATALOG.some((m) => m.id === "rh-qwen-image-edit-2-0" || m.id === "rh-wan-2-2-i2i"),
      false,
    );
  });

  it("新模型可被 getCatalogModel 定位且模板为 nodeInfoList 形式", () => {
    const removeRedraw = getCatalogModel("rh-qwen21-remove-redraw");
    assert.match(removeRedraw.rhEndpoint || "", /\/openapi\/v2\/run\/workflow\//);
    assert.match(removeRedraw.rhBodyTemplate || "", /nodeInfoList/);
    assert.match(removeRedraw.rhBodyTemplate || "", /\{\{image\}\}/);
    assert.match(removeRedraw.rhBodyTemplate || "", /\{\{prompt\}\}/);

    const expand = getCatalogModel("rh-qwen21-expand");
    assert.match(expand.rhEndpoint || "", /\/openapi\/v2\/run\/workflow\//);
    assert.match(expand.rhBodyTemplate || "", /\{\{padTop\}\}/);
    assert.match(expand.rhBodyTemplate || "", /\{\{padLeft\}\}/);
    // 扩图模板不含 {{mask}}：蒙版白区走 alpha 合成
    assert.equal(expand.rhBodyTemplate?.includes("{{mask}}"), false);
  });
});
