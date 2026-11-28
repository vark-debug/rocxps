# 选区浮窗任务栏整合进主面板

## Context

「选区上下文任务栏」（原生浮窗 NSPanel）实验已验证通过，原实现以独立 UXP 面板 `com.rocxps.uxp.selection` 承载（壳 UI 仅「启用/停用监听、手动刷新、状态文本」，核心逻辑全在 `SelectionPanel.tsx` 组件内）。现在该独立面板不再必要，需要：

- 删除独立 selection 面板（manifest entrypoint + main.tsx 挂载 + 组件文件）
- 核心逻辑迁入主面板 `RedrawPanel`，主面板挂载即静默运行
- header 的「浮层」按钮改造为任务栏开关：默认开启、可临时关闭、会话级不持久化（用户已确认）
- 不动 native 侧（`SiliconedBridgeToolbar.mm`、`toolbar.ts` 桥）、不动 `generateFlow` / `queueRunner` 现有行为；native 侧 expand/ratio 未接线按钮不在本次范围

关键事实（已核实）：
- 提交链已共用：浮窗与主面板都走 [generateFlow.ts](../../src/task/generateFlow.ts) 的 `generateFromSelection`，无新增状态污染
- 浮窗显隐 = 事件驱动（select/set/historyStateChanged + 150ms debounce）+ 可见期 2s 保底轮询；定位为纯函数 [canvasViewMath.ts](../../src/ps/canvasViewMath.ts) `placeToolbar`
- `waitToolbarEvent` 无取消 API → 关闭开关需代际令牌终止事件循环

## 实现步骤

### 1. 新建 `src/hooks/useSelectionToolbar.ts`（核心迁移）

从 [SelectionPanel.tsx](../../src/components/SelectionPanel.tsx) 迁移，签名 `useSelectionToolbar({ enabled, paused })`：

- **原样迁入**：常量（`FALLBACK_POLL_MS`/`DEBOUNCE_MS`/`BASE_EVENTS`/`HISTORY_EVENTS`/`TOOLBAR_SIZE`/`PROMPT_PLACEHOLDER`/`HIDE_AFTER_ENQUEUE_MS`）、refs（`draftRef`/`busyRef`/`lastTextRef`/`debounceRef`/`pollRef`）、`pushUi`/`startPolling`/`stopPolling`/`checkSelection`/`onSelectionEvent`/`start`/`stop`/`friendlyPsBusyError`/`runAction`/`runGenerate`/`runRemove`/`runEventLoop`。定位、浮窗状态推送、入队横幅 + 清 `lastTextRef` 行为不变
- **删除壳 UI 状态**：`listening`/`historyOk`/`selText`/`statusText`/`statusError` 全部移除，原 `setStatusText` 落点改为 `console.warn`
- **事件循环终止**：`loopGenRef = useRef(0)` 代际令牌；`runEventLoop` 启动记 `myGen`，每次 `await waitToolbarEvent()` 返回后先比对、过期即 break；`stop()` 里 `loopGenRef.current++`。`loopRunningRef` 从模块级单例（SelectionPanel.tsx:57）改为 hook 内 useRef
- **enabled 生命周期**：`useEffect(..., [enabled])`：true → `start()`（注册监听 + 立即 `checkSelection()`）；false → `stop()`（移除监听、清 debounce、stopPolling、`lastTextRef=""`、`hideToolbar()`、loopGen++）
- **paused（抓取抑制）**：`pausedRef` 镜像入参；`checkSelection` 开头 `if (pausedRef.current) return;`；paused 上升沿 `hideToolbar()` + 清 `lastTextRef` + stopPolling；下降沿补一次 `checkSelection()` 自动恢复浮现

### 2. RedrawPanel 接入

[RedrawPanel.tsx](../../src/components/RedrawPanel.tsx)：

- 新增会话级 state `const [toolbarEnabled, setToolbarEnabled] = useState(true)`，不入 settings store
- header「浮层」按钮（L635-642）：onclick 改 `setToolbarEnabled(v => !v)`，加 `selected={toolbarEnabled}` 标开启态（L721 扩图按钮已有 `selected` 用法先例，无需新样式）；删除 `openUXPPanel(\`${pluginId}.selection)\` 调用，`openUXPPanel` import 保留（设置按钮 L647 仍用）
- 组件体内调用 `useSelectionToolbar({ enabled: toolbarEnabled, paused: captureBusy })`（`captureBusy` 定义在 L237）
- busy 语义：队列 `busy` 不抑制浮窗（浮窗只入队，队列天然串行）；仅 `captureBusy`（executeAsModal 模态抓取）抑制

### 3. 删除独立 selection 面板

- [uxp.config.ts](../../uxp.config.ts)：删 L101-130 整个 selection entrypoint；dist/manifest.json 由构建生成，不手改
- [main.tsx](../../src/main.tsx)：删 L5 import、L30-33 `<uxp-panel panelid={...selection}>` 块；`uxp-panel` JSX 声明保留（settings 仍用）

### 4. 收尾

- 删除 `src/components/SelectionPanel.tsx`
- 可选：generateFlow.ts 注释中「SelectionPanel 工具栏」措辞更新（零行为变更）

## 验证

1. `npm test`（run-tests.mjs，224 条用例）：generateFlow / canvasViewMath 等测试不依赖被删文件，应全绿
2. `npm run build` 成功，核对 dist/manifest.json 无 `com.rocxps.uxp.selection`
3. UDT 重载插件手工清单：
   - 无选区不浮现；框选浮现并锚定选区下方；Cmd+D / 撤销后消失
   - 「浮层」开关关闭 → 浮窗立即隐藏且选区变化不再唤起；重开 → 立即恢复
   - 浮窗 生成/移去 正常入队且主面板队列同步
   - 面板抓取期间浮窗隐藏、抓取结束自动恢复
   - 设置面板、flyout 正常；关闭主面板后浮窗消失（生命周期差异，预期行为）

## 风险点

- 主面板关闭时 React 卸载 → `stop()` → 浮窗随主面板关闭而隐藏（旧独立面板可独立存活，属预期行为变化）
- `waitToolbarEvent` pending promise 在插件重载前才彻底释放，代际令牌保证不处理过期事件，与原实现等价
- historyStateChanged 注册失败原有人工提示，现静默，仍有 2s 轮询兜底
- 旧安装包残留 selection 面板：需 UDT 重载 + 重新打包安装才会消失
