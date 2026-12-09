# Changelog

按版本倒序；条目源自 git 提交主题（feat/fix/docs），0.3.59 之前的历史见 `git log`。
功能说明见 [README](../README.md) / [中文 README](../README.zh-CN.md)；设计决策见 [docs/adr](adr/)。

## 0.3.96

- fix: RPC 工作台 UI/交互审计十九项修复，分五批：
  - 通知与文案：序列具体失败原因不再被紧随的 `end` 覆盖（`end` 加 `quiet`）；`seqRunError` 占位符 `{0}` 改 `{message}`（此前错误信息被吞成空串）；统一 `msg()` 与 `boot.strings` 的 i18n key 契约（中文界面下校验/占位符文案不再回落英文），硬编码中文改走 `msg()`；`config` 消息下发 `metadata`，webview 重建未手工编辑过的 headers（服务页与序列口径不再劈叉）。
  - 运行期竞争与探测：proto watcher 热重载在序列运行中只失效缓存、延后到收尾补跑，引擎每步重校验方法存在（不再中途换掉服务列表报「方法不存在」）；`connState` 新增 `reason`，TLS/凭据配置错不再被压成「Server unreachable」且永久禁发，真实错误从调用面报出。
  - 结果与历史可信度：`loadError` 无条件停 loading（旧列表与错误卡并存）；流报错保留已收到的 headers/trailers；复制序列报告点明被有界窗口挤出的早期消息条数；用户取消的流记 `cancelled` 第三态（不再冒充成功）；JSON 里 `null` = 清空该字段（键缺失仍是保留现值）并在 JSON 页说明；步级 metadata 不再在步方法失效时回落成全局配置并被持久化。
  - 视觉与可访问性：服务名不再被强制大写（uppercase 只留给真正的分区标题）；全局 input 重置包进 `:where()` 降到零特异度，`.server-edit`/`.seq-name`/`.seq-maxmsgs-input` 的紧凑样式真正生效；长标识符补 `min-width:0`/`overflow-wrap`、`.stream-tree` 补 `overflow-x`；`server-addr` 补 Space、序列报告树行键盘可达、纯图标 × 按钮补 title/aria-label、`backToTop` 尊重 reduced-motion。
  - 边界与健壮性：探测加序号守卫（过期结果不覆盖新地址状态点）；非法序列补 `end` 复位运行按钮；`dispose()` 先断开 host 再停序列；`dispatch` 整体兜底 + `setEnvironment` 失败可见通知；损坏备份失败如实报错、落盘失败清理临时文件、`environments.ensureFile` 走 tmp+rename；一元步进行中点停止立即解除「正在停止…」。
- refactor: 设计债清理——模板静态内联样式清零（守卫升级为全文件）、死 CSS `.headers-fold*` 与模板死类删除、投影色收敛为 `--shadow` token。

## 0.3.95

- fix: `number[]`（repeated 数字）表单输入误用 `type="number"`——浏览器值 sanitize 剥掉方括号/逗号，粘贴 `[1,2,3]` 落成 `123`，数组文本到不了解析层（formParser/validateFormValues 的 repeated 槽位本就收 JSON 数组字符串）。服务页与序列步表单的 repeated 数字改文本框并带 `[1, 2, 3]` 示例占位；单值数字保留 number 框。新增回归锚点测试。

## 0.3.94

- fix: 大仓下 ▶ 调用 CodeLens 消失——工作台 schema 构建的类型解析原是 O(候选名×文件数×类型数) 同步线性扫（autoshop 87 文件/480 方法实测单次 load ~7s），扩展宿主主线程被占死、CodeLens 请求饿死、宿主反复判无响应重启。findTypeDef 改 per-load Map 索引（fqn/短名 first-wins 语义逐字保留），message 字段展开按 (fqn, 剩余深度) 记忆化；registry.load 走异步分块加载（解析与 schema 构建每 8 文件让出事件循环），同步导出契约不变。同目录实测 7005ms→~350ms、最大同步块 ~150ms；新增性能回归与语义等价锁测试。

## 0.3.93

- fix: 配置的 protoDir 在磁盘上不存在（或不是目录）时回退工作区根——resolveRunnerConfig 注入存在性检查，扫描根同步回退（protoDirExplicit=false）；工作台每次加载现查，目录补建后自动纠正。
- docs: README 双语精简重写；新增 docs/CHANGELOG.md（条目回溯至 0.3.59）；protoDir 不存在回退口径同步。

## 0.3.92

- feat: 流接收设置独立成盒——最大消息数与请求参数区一眼可分；紧凑计数框 + 语义提示 + 回车防误发送。
- docs: 对齐 0.3.91/0.3.92 文档缺口——键盘契约/序列原子写与运行守卫/presence/语法色/l10n 通道；ADR-0010/0011/0012 修订节。

## 0.3.91

- fix: 审计十九项修复，分六组：
  - 高危：枚举下拉重展开/定位跳入保留已选值（option 级 `:selected`）；序列启动时 proto 加载失败给可见报错（`runError` + end 兜底），不再卡死运行/停止。
  - 序列可信度：运行中禁移/删/加载步、加载清旧报告；`sequences.json` 串行队列 + 临时文件 rename 原子写、损坏备份可重建；contains 断言对象期望值按 JSON 序列化匹配。
  - 缓存与诊断健壮性：protoCache 键含 protoDir；重名诊断重扫加读守卫；初索引期间 dispose 不再泄漏 watcher；environments/projectConfig reload 局部构建 + 序号守卫。
  - presence 与反馈：JSON 模式显式空嵌套 message 保留；统一剪贴板出口（拒绝有通知、徽章只挂成功、报告复制有反馈）；Reset/Remove 带撤销 toast。
  - i18n/可访问性/视觉：校验文案经 boot.strings 本地化；复制图标与 JSON 树行键盘化；定位后焦点移交目标行；stream/bidi 徽章入 strings、env-error 全文可达；JSON 树语法色独立 token；方法计数复数。
  - 残留类消除：conn-hint 与 svcUnavailable 改 x-if 增删元素，命令式 display 兜底退役。

## 0.3.90

- feat: 定位跳转后展开目标方法——定位即要看入参。

## 0.3.89

- feat: 搜索过滤定位——方法行定位图标清过滤回全量树原位，居中闪高亮看邻近方法。

## 0.3.88

- fix: 类型生成命名/WKT/映射键正确性修复，生成命令体验补齐。

## 0.3.87

- feat: 命令打开 RPC 工作台时搜索框自动聚焦。
- docs: 对齐 0.3.83~0.3.87 文档缺口；新增 ADR-0015（CodeLens 单文件作用域）。

## 0.3.86

- fix: 作用域态序列与外部文件刷新稳定化；来源与恢复指引文案澄清。

## 0.3.85

- feat: Call-lens 点击将工作台收窄到该 proto 文件；顶栏来源标识可清除；作用域态禁跑序列。

## 0.3.84

- fix: 流方法动作行不再换行（duplex-controls 块级 flex 挤占 Copy as grpcurl）。

## 0.3.83

- feat: 工作台 UI/交互一轮——语义 toast 色、序列视图 chrome、键盘可达折叠、AA 对比度、可操作空态；zh-cn bundle。

## 0.3.82

- feat: 项目级配置 `.proto-utils/settings.json`（ADR-0014）：ProjectConfig 模块、分层读取、activation/watcher/create 命令接线、双语命令标题。
- feat: 空态文案提供零配置 CodeLens 路径；CodeLens 钉住 proto 文件、protoDir 外服务列表与调用同口径解析。
- fix: 激活时对已损坏的项目配置给警告。

## 0.3.81

- fix: 序列运行结果折叠改为与普通请求同构的 JSON 折叠树（0.3.80 误实现为整行收起）；一元步一次建树根行种子展开，流式步每 chunk 一条折叠条；错误/无 data/空流退原始 pre。

## 0.3.80

- feat: 序列运行报告结果可折叠（每步 header 切换、流式默认折叠、批量展开/收起）。

## 0.3.79

- chore: 命令标题「Open RPC Runner」→「Open RPC Workbench」对齐术语。

## 0.3.78

- feat: 工作台对标 Postman 补齐 6 项——请求历史（workspaceState 限 100 条）、环境与自由变量（`{{var}}` 全链替换 + watcher 热重载）、client/双向流会话（ADR-0013）、按当前调用复制为 grpcurl、序列步级响应断言、google.protobuf WKT 人性化输入。

## 0.3.77

- fix: proto 已改但工作台仍旧枚举——protoCache 指纹门扩到 import 闭包成员。

## 0.3.76

- feat: 移除顶栏「刷新服务」按钮——探测收敛为打开首探/编辑地址静探/刷新 proto 顺带探/周期复探四路。

## 0.3.75

- feat: 服务器地址顶栏原地编辑 + 按工作区持久化；移除 `protoUtils.runner.server` 配置项（三层回退链免迁移）。

## 0.3.74

- fix: 打开工作台失败——Volar 3.3.12 同步 load hook 与内核异步 hook 叠加致 import() 载 CJS 被误判 source=null；懒加载改 require 通道免疫。

## 0.3.73

- fix: 响应区「原始 JSON/折叠树」切换按钮渲染为空（文案未经 boot.strings 下发）。

## 0.3.72

- fix: 序列删除/同名覆盖确认改宿主侧原生对话框（webview confirm() 沙箱被禁）。

## 0.3.71

- fix: 固定 toast 居中延迟（transform 被 Alpine 过渡抵消）；重置按钮移至表单/JSON 行。

## 0.3.70

- feat: 5 项缺陷修复 + 11 项 UX 优化（表单重置、全部收起服务、配置现读等）。

## 0.3.69

- fix: 顶栏 conn-hint 红字残留兜底（长寿会话 x-show 不收敛；0.3.91 已改 x-if 结构性消除）。

## 0.3.68

- feat: README 双语拆分（英文为主 + 中文链接）；toast 固定通知样式。

## 0.3.67

- feat: 工作台右下角回到顶部浮动按钮。

## 0.3.66

- feat: 加入序列不再切换视图，仅瞬时提示。

## 0.3.65

- fix: 流接收上限默认 200→100 且服务页空值回退缺省；修 @alpinejs/csp 内联赋值静默失效；恢复序列步级上限输入框。

## 0.3.64

- feat: 序列步级 metadata 覆盖（同 key 步级优先）+ 步级/服务页流接收上限可配；移除全局 seqStreamChunkLimit。

## 0.3.63

- feat: 序列流 chunk 接收上限、步骤入参默认折叠、连接自动探测间隔可配置（connProbeIntervalMs）。

## 0.3.62

- feat: 序列/报告二级 tab、刷新拆为「刷新服务」/「刷新 proto」、流步骤停止即时反馈、常驻「结束并继续」控件条、序列枚举 option 级 :selected；连接每 5s 周期复探 + 修关闭瞬间 zombie 心跳。

## 0.3.60 – 0.3.61

- feat: 序列枚举字段选择渲染优化。
- fix: 连接状态每 5s 周期复探（可达不再停表）+ in-flight dispose 守卫。
- docs: README 补调用序列用法小节。

## 0.3.59

- feat: 调用序列首版——数据管道 `{{stepN.path}}`、首失败即中止、流步骤双通道推进、运行前整体校验、命名序列持久化；独立序列视图与运行报告；ADR-0012。

---

## 附：从 rpc_runner 迁移

rpc_runner（独立 Node CLI + Express/EJS 工具）已并入本扩展并退役。迁移方式：把 `rpc.config.json` 的 `protoDir` 值填入 VS Code 设置 `protoUtils.runner.protoDir`；服务器地址在工作台顶栏点击原地编辑（设置里残留的 `protoUtils.runner.server` 仍作初始默认）。`port` 与 `generatedDir` 已移除（不再有无 HTTP 服务与 proto-loader-gen-types 生成）。gRPC 依赖懒加载，仅首次打开工作台时载入，不影响激活速度。