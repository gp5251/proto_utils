import * as vscode from 'vscode';
import * as path from 'node:path';
import fs from 'node:fs';
import { ProtoDefinitionProvider } from './providers/definition';
import { ProtoSemanticTokensProvider, SEMANTIC_LEGEND } from './providers/semanticTokens';
import { ProtoCallLensProvider } from './providers/callLens';
import { ProtoHoverProvider } from './providers/hover';
import { ProtoDocumentSymbolProvider } from './providers/documentSymbol';
import { MissingImportCodeActionProvider } from './providers/missingImportCodeAction';
import { SymbolIndex } from './index/symbolIndex';
import { ProtoFrontend } from './runtime/protoFrontend';
import { createLoadDiagnosticsTrigger } from './loadDiagnostics';
import { RetryableLazy } from './retryableLazy';
import { resolveRunnerConfig as resolveRunnerConfigPure, resolveScanExcludes, ScanExcludes } from './runner/config';
import { registerCodeGenCommand } from './codegen/command';
import { ProjectConfig } from './projectConfig';
import { ScopedProtoWatcher } from './scopedProtoWatcher';
import type { WorkbenchPanelManager } from './runner/webviewPanel';

const PROTO_SELECTOR: vscode.DocumentSelector = { language: 'proto3', scheme: 'file' };

export async function activate(context: vscode.ExtensionContext) {
  const workspaceDirs = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
  // 项目级配置(0.3.82):.proto-utils/settings.json 命中键压过 VS Code settings;
  // 激活时读一次,文件 watcher 负责热更新(见下方 settingsWatcher)。
  const projectConfig = workspaceDirs[0] ? new ProjectConfig(workspaceDirs[0]) : null;
  await projectConfig?.reload();
  const projectGet = (key: string): unknown => projectConfig?.get(key);
  const getSetting = (key: string): unknown =>
    projectGet(key) ?? vscode.workspace.getConfiguration('protoUtils').get(key);
  // 配置的 protoDir 在磁盘上不存在(或不是目录)→ 回退工作区根(0.3.93),扫描根随之回到全工作区
  const { protoDir, protoDirExplicit } = resolveRunnerConfigPure(getSetting, workspaceDirs[0], undefined, (p) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  });
  // 用户配置的扫描排除目录,runner/codegen/位置索引三层共用(0.3.13;索引层 0.3.44 起接入)
  const scanExcludes = resolveScanExcludes(getSetting, workspaceDirs[0]);

  const index = new SymbolIndex(scanExcludes);
  context.subscriptions.push({ dispose: () => index.dispose() });

  // codegen 扫描根:显式配置 runner.protoDir → 只扫 protoDir;留空 → 扫 workspace(0.3.14)
  const includeDirs = protoDirExplicit && protoDir ? [protoDir] : workspaceDirs;
  const frontend = new ProtoFrontend(includeDirs, scanExcludes);

  const callLens = new ProtoCallLensProvider(index);
  context.subscriptions.push(
    vscode.languages.registerDefinitionProvider(PROTO_SELECTOR, new ProtoDefinitionProvider(index)),
    vscode.languages.registerDocumentSemanticTokensProvider(PROTO_SELECTOR, new ProtoSemanticTokensProvider(index), SEMANTIC_LEGEND),
    vscode.languages.registerCodeLensProvider(PROTO_SELECTOR, callLens),
    vscode.languages.registerHoverProvider(PROTO_SELECTOR, new ProtoHoverProvider(index)),
    vscode.languages.registerDocumentSymbolProvider(PROTO_SELECTOR, new ProtoDocumentSymbolProvider(index)),
    vscode.languages.registerCodeActionsProvider(PROTO_SELECTOR, new MissingImportCodeActionProvider(), {
      providedCodeActionKinds: MissingImportCodeActionProvider.providedCodeActionKinds,
    }),
  );

  // 全量索引后台跑,不阻塞激活:打开文档的 lens/跳转/高亮由各 provider 的
  // updateFromDocument 就地索引(立即可用);全量只服务跨文件解析,完成后刷新 lens。
  void vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: vscode.l10n.t('Proto Utils: Indexing proto files…') },
    () => index.build().then(() => callLens.refresh()),
  );

  registerCodeGenCommand(context, frontend, projectGet);

  // 诊断集合与防抖触发器先于工作台创建:onLoadSettled 回调闭包引用二者(0.3.40)。
  // 触发时机(ADR-0002 既定代价:编辑中态不报):保存 proto 时 + 工作台加载尘埃落定时。
  const diagnostics = vscode.languages.createDiagnosticCollection('proto-utils');
  context.subscriptions.push(diagnostics);
  const loadDiagnosticsTrigger = createLoadDiagnosticsTrigger(diagnostics, frontend);
  context.subscriptions.push(loadDiagnosticsTrigger);

  // ---- 调用面(懒加载:grpc-js/proto-loader 只在首次打开工作台时载入) ----
  const workbench = new LazyWorkbench(
    context,
    scanExcludes,
    loadDiagnosticsTrigger.trigger,
    projectGet,
    () => onProtoChanged(),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('protoUtils.openRpcRunner', () => void workbench.reveal()),
    // protoFile(0.3.83):CodeLens 带上所在文件路径,工作台把 protoDir 之外的文件钉住,
    // 服务列表与实际调用才都能解析到它(点哪个文件就能调哪个文件)。
    vscode.commands.registerCommand(
      'protoUtils.callMethod',
      (args: { service: string; method: string; protoFile?: string }) => {
        void workbench.reveal({ service: args.service, method: args.method, protoFile: args.protoFile });
      },
    ),
    // 创建项目配置文件(0.3.82):不存在则写模板并打开,已存在直接打开(Environments.ensureFile 同款交互)。
    vscode.commands.registerCommand('protoUtils.createProjectConfig', async () => {
      if (!projectConfig) {
        void vscode.window.showInformationMessage(vscode.l10n.t('Proto Utils: No workspace folder open.'));
        return;
      }
      try {
        const file = await projectConfig.ensureFile();
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
      } catch (err) {
        void vscode.window.showErrorMessage(
          vscode.l10n.t(
            'Proto Utils: Failed to create project config file: {0}',
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
    }),
  );

  // proto 变更 → 工作台热更新(ADR-0004 的 SSE 替代)。
  // 防抖 + 批量合并(0.3.48 性能):git 切分支/codegen 批量写入会让 **/*.proto
  // watcher 成百上千次触发;此前每次都 frontend.invalidate()(盲清摧毁 0.3.45
  // 的 mtime 指纹门)+ workbench.reload()(全量同步重解析),扩展宿主主线程被连续
  // 同步块占死数分钟,CodeLens/hover 请求饿死。现在 500ms 内多次触发只重载一次;
  // 且不再盲 invalidate——frontend.load / protoCache 各自的 mtime 指纹门按 stat
  // 判定变更,未变的文件直接复用,只有真正改动的才重解析。
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.proto');
  let reloadTimer: NodeJS.Timeout | undefined;
  const onProtoChanged = (): void => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void workbench.reload(), 500);
  };
  watcher.onDidCreate(onProtoChanged);
  watcher.onDidChange(onProtoChanged);
  watcher.onDidDelete(onProtoChanged);
  context.subscriptions.push(watcher, { dispose: () => clearTimeout(reloadTimer) });

  // 保存时诊断走共享触发器(防抖在触发器内,0.3.40)。
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.languageId !== 'proto3') return;
      loadDiagnosticsTrigger.trigger();
    }),
  );

  // runner.* / scan.excludeDirs 改动 → 工作台实时同步(0.3.70):server 等推 config
  // 纠显示;protoDir/排除目录变了服务列表要重载(500ms 防抖吸收连续改动)。
  let configReloadTimer: NodeJS.Timeout | undefined;
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('protoUtils')) return;
      const needsReload =
        e.affectsConfiguration('protoUtils.runner.protoDir') ||
        e.affectsConfiguration('protoUtils.scan.excludeDirs');
      if (needsReload) {
        clearTimeout(configReloadTimer);
        configReloadTimer = setTimeout(() => void workbench.notifyConfigChanged(true), 500);
      } else {
        void workbench.notifyConfigChanged(false);
      }
    }),
    { dispose: () => clearTimeout(configReloadTimer) },
  );

  // 项目级配置文件热更新(0.3.82):变更 → reload + 去重警告 + 走 0.3.70 的
  // notifyConfigChanged(true)(推 config 纠顶栏显示 + 500ms 防抖重载服务列表)。
  // 与 VS Code settings 同款限制:扫描根/排除集烤在激活时,改 protoDir/excludeDirs 需 reload 窗口。
  const projectRoot = workspaceDirs[0];
  if (projectConfig && projectRoot) {
    // 初始 undefined = 尚未弹过任何警告:激活时文件已坏也能在首次 warnConfigError() 弹出
    let lastWarnedConfigError: string | undefined;
    const warnConfigError = (): void => {
      const err = projectConfig.error;
      if (err && err !== lastWarnedConfigError) {
        lastWarnedConfigError = err;
        void vscode.window.showWarningMessage(
          vscode.l10n.t('Proto Utils: Ignoring .proto-utils/settings.json: {0}', err),
        );
      }
    };
    warnConfigError(); // 激活时文件已坏也要提示一次
    const settingsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(projectRoot, '.proto-utils/settings.json'),
    );
    const onSettingsChanged = (): void => {
      void projectConfig.reload().then(() => {
        warnConfigError();
        clearTimeout(configReloadTimer);
        configReloadTimer = setTimeout(() => void workbench.notifyConfigChanged(true), 500);
      });
    };
    settingsWatcher.onDidCreate(onSettingsChanged);
    settingsWatcher.onDidChange(onSettingsChanged);
    settingsWatcher.onDidDelete(onSettingsChanged);
    context.subscriptions.push(settingsWatcher);
  }

  // 打开时同样触发(0.3.70):此前仅保存/工作台 settled 才飘红,打开一个带
  // 缺失 import/语法错的文件看到的是干净编辑器,用户会以为文件没问题。
  // 激活时当前文档已先于 onLanguage 打开(该事件不会为它再发),补触发一次。
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (doc.languageId !== 'proto3') return;
      loadDiagnosticsTrigger.trigger();
    }),
  );
  if (vscode.window.activeTextEditor?.document.languageId === 'proto3') {
    loadDiagnosticsTrigger.trigger();
  }
}

/** 工作台单例的懒加载包装:首次使用时才 import ./runner/index,拖入 grpc 依赖 */
class LazyWorkbench {
  // 失败即弃的懒单例(0.3.44):动态 import/依赖构建失败不再永久缓存 rejected
  // promise 毒化后续打开——下次 reveal 自动重试。
  private readonly manager = new RetryableLazy<WorkbenchPanelManager>(() => this.buildManager());

  /**
   * runner 侧缓存的失效钩子(buildManager 装配时注册):watcher 触发 reload 时,
   * 面板尚未打开/已销毁也必须失效——否则关闭期间改动 proto,重开面板或下一次
   * RPC 会命中 ServiceRegistry/protoCache/服务文件缓存 的陈旧数据(0.3.44 补)。
   */
  private invalidateRunnerCaches: (() => void) | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly scanExcludes: ScanExcludes,
    /** 工作台 proto 加载尘埃落定(成功/部分错误/抛错)时回调:诊断平面借此补一次飘红(0.3.40) */
    private readonly onLoadSettled: () => void,
    /** 项目级配置 get(0.3.82):.proto-utils/settings.json 命中值压过 VS Code settings;无工作区文件时恒 undefined */
    private readonly projectGet: (key: string) => unknown,
    /** 目录外作用域文件与工作区全局 watcher 共用的 500ms 防抖重载入口。 */
    private readonly onProtoChanged: () => void,
  ) {}

  async reveal(prefill?: { service: string; method: string; protoFile?: string }): Promise<void> {
    try {
      // 冷启动 reveal 触发懒加载(bundle import 拖入 grpc-js/protobufjs),可能数秒无反馈;
      // 弹通知进度提示。仅未启动时弹:已启动(含上次失败后的重试)直接复用同一 promise。
      const manager = this.manager.started
        ? await this.manager.get()
        : await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: vscode.l10n.t('Proto Utils: Loading RPC Workbench…'),
              cancellable: false,
            },
            () => this.manager.get(),
          );
      manager.reveal(prefill);
    } catch (err) {
      // 构建失败必须可见(此前静默吞掉,表现为"点了没反应");重置已由 RetryableLazy 完成
      vscode.window.showErrorMessage(
        vscode.l10n.t('Proto Utils: Failed to open RPC Workbench: {0}', err instanceof Error ? err.message : String(err)),
      );
    }
  }

  async reload(): Promise<void> {
    // 先无条件失效缓存(钩子在首次构建后可用):此前的早退会让面板关闭期间的
    // proto 改动绕过 invalidate,重开即见过期服务列表
    this.invalidateRunnerCaches?.();
    if (!this.manager.started) return;
    try {
      const manager = await this.manager.get();
      await manager.reload();
    } catch {
      // 构建失败不打断 watcher 链路;下次 reveal 时会报错并可重试
    }
  }

  /**
   * runner.* / scan.excludeDirs 配置改动(0.3.70):面板开着先推 config 纠显示
   * (顶栏 server、空态 protoDir 此前烤在 HTML 里,要重开面板才更新);
   * protoDir/排除目录变了服务列表必须重载——此前只有 proto 文件变动触发
   * watcher,改目录后列表仍是旧目录的,用户以为设置没生效。
   */
  async notifyConfigChanged(needsReload: boolean): Promise<void> {
    if (this.manager.started) {
      try {
        (await this.manager.get()).pushConfig();
      } catch {
        // 构建失败不打断配置链路;下次 reveal 时报错并可重试
      }
    }
    if (needsReload) {
      await this.reload();
    }
  }

  private async buildManager(): Promise<WorkbenchPanelManager> {
    // require 而非动态 import(0.3.74):import() 走 ESM 加载器,当第三方扩展(实证 vue.volar 3.3.12)
    // 在扩展宿主注册同步 load hook 时,import() 载入 CJS 产物会被 Node 钩子链校验
    // 误判 source=null 而抛 ERR_INVALID_RETURN_PROPERTY_VALUE(nodejs/node#57327),
    // 表现为工作台打不开;CJS require 通道不受该校验约束,且同样只在首次打开
    // 工作台时才加载 runner bundle(grpc-js/protobufjs 不进激活路径的懒加载约定)。
    // esbuild 对本路径 external,产物 out/runner/index.js 独立加载。
    const runner = require('./runner/index.js') as typeof import('./runner/index');
    const registry = new runner.ServiceRegistry(this.scanExcludes);
    // 全局 **/*.proto watcher 覆盖不了工作区外的 CodeLens 来源;只精确监听当前钉住文件,
    // 事件仍走同一个 500ms 防抖入口,作用域替换/清除与扩展销毁都会释放旧 watcher。
    const scopedWatcher = new ScopedProtoWatcher(
      (file) =>
        vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(path.dirname(file), path.basename(file)),
        ),
      this.onProtoChanged,
    );
    this.context.subscriptions.push(scopedWatcher);
    // 服务器地址持久化(0.3.75):顶栏原地编辑值存 workspaceState(按工作区隔离,与老配置项
    // window 作用域同语义);内存变量同步更新保证后续 getConfig/probe 立即读到新值,
    // 配置项声明已移除,settings.json 残值仅由 resolveRunnerConfig 作迁移默认回退。
    const SERVER_STATE_KEY = 'runner.server';
    let persistedServer: string | null = this.context.workspaceState.get<string>(SERVER_STATE_KEY) ?? null;
    // 命名序列持久化(0.3.59,ADR-0012):存工作区文件 .proto-utils/sequences.json;
    // 无工作区则不注入 store,序列存/载/删降级为不可用(运行仍可用)。
    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    // 环境与变量(0.3.78):.proto-utils/environments.json;服务器地址里的 {{var}} 在调用/探测前替换,
    // session 的 getConfig 仍给原文(顶栏显示与编辑的是未替换地址)。
    const environments = wsRoot ? new runner.Environments(wsRoot, this.context.workspaceState) : null;
    await environments?.reload();
    const runtimeConfig = () => {
      const c = runner.resolveRunnerConfig(persistedServer, this.projectGet);
      return environments ? { ...c, server: runner.resolveVars(c.server, environments.vars()) as string } : c;
    };
    const deps = {
      registry,
      // 配置经 getConfig 每次调用现读(0.3.44):server/protoDir/TLS/超时改动即时生效,
      // 服务列表与实际调用两条路径读同一份配置,不再出现「列表新目录、调用旧目录」的劈叉。
      runner: new runner.GrpcCallRunner(runtimeConfig, registry),
      getConfig: () => runner.resolveRunnerConfig(persistedServer, this.projectGet),
      onLoadSettled: this.onLoadSettled,
      onScopeChanged: (file: string | null) => scopedWatcher.sync(file),
      // 顶栏连接状态点(0.3.54):与调用路径读同一份现读配置(server+TLS),配置改动即时生效;
      // TLS 配置错会在此抛错,session 按不可达处理(状态点转红),精确错误仍由实际调用面报出。
      probeConnection: () => {
        const cfg = runtimeConfig();
        return runner.probeServerConnectivity(cfg.server, runner.buildChannelCredentials(cfg.tls));
      },
      persistServer: (server: string) => {
        persistedServer = server;
        void this.context.workspaceState.update(SERVER_STATE_KEY, server);
      },
      history: new runner.CallHistory(this.context.workspaceState),
      ...(wsRoot ? { store: new runner.SequenceStore(wsRoot) } : {}),
      ...(environments
        ? {
            environments: {
              snapshot: () => environments.snapshot(),
              setActive: (name: string | null) => environments.setActive(name),
              edit: async () => {
                const file = await environments.ensureFile();
                await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
              },
            },
          }
        : {}),
    };
    this.invalidateRunnerCaches = () => registry.invalidate();
    const manager = new runner.WorkbenchPanelManager(deps, runner.createVscodePanelFactory(this.context.extensionUri, deps));
    if (environments && wsRoot) {
      const envWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(wsRoot, '.proto-utils/environments.json'),
      );
      const onEnvChange = (): void => {
        void environments.reload().then(() => manager.pushEnvironments());
      };
      envWatcher.onDidChange(onEnvChange);
      envWatcher.onDidCreate(onEnvChange);
      envWatcher.onDidDelete(onEnvChange);
      this.context.subscriptions.push(envWatcher);
    }
    return manager;
  }
}

export function deactivate() {}
