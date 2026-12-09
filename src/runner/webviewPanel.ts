import * as vscode from 'vscode';
import fs from 'node:fs';
import type { ServiceRegistry, ServicesPayload } from './serviceRegistry';
import type { CallResultPayload, CallRunner } from './callHandler';
import type { MetadataEntry, TlsSettings } from './config';
import type { StreamHandlers } from './core/types';
import type { EnvSnapshot } from './environments';
import type { CallHistory, HistoryEntry } from './history';
import { resolveVars } from './utils/placeholder';
import { SequenceRunner, type SequenceEvent } from './sequence';
import { parseSequence, type Sequence, type SequenceStore } from './sequenceStore';
import { resolveRunnerConfig as resolveRunnerConfigPure, DEFAULT_CONN_PROBE_INTERVAL_MS } from './config';
import { generateNonce, renderWorkbenchHtml } from './webviewHtml';
import { parseProtoError, type ErrorSegment } from '../protoErrorMessage';

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---- 消息协议(字段名冻结,只增不改;0.3.40 loadError 增 segments;0.3.54 增 connState) ----

export type WebviewToWorkbench =
  | { type: 'ready' }
  | { type: 'refresh' }
  /** 0.3.75:顶栏原地编辑服务器地址确认:host 持久化后静默重探一次(配置项已移除,地址改走扩展状态)。 */
  | { type: 'setServer'; server: string }
  | { type: 'call'; service: string; method: string; values: Record<string, unknown>; metadata?: MetadataEntry[] }
  | { type: 'callStream'; service: string; method: string; values: Record<string, unknown>; metadata?: MetadataEntry[] }
  | { type: 'cancelStream'; service: string; method: string }
  // ---- 调用序列(0.3.59,ADR-0012) ----
  /** 跑一条工作序列(sequence 为未信任入站,经 parseSequence 校验)。 */
  | { type: 'runSequence'; sequence: Sequence }
  /** 停止整条序列(取消当前步 + 丢弃后续)。 */
  | { type: 'stopSequence' }
  /** 手动结束当前流步骤并继续下一步(双通道推进)。 */
  | { type: 'endSequenceStream' }
  | { type: 'listSequences' }
  | { type: 'saveSequence'; sequence: Sequence }
  | { type: 'loadSequence'; name: string }
  | { type: 'deleteSequence'; name: string }
  // ---- 0.3.78 环境 / grpcurl / client·bidi 流 ----
  | { type: 'setEnvironment'; name: string | null }
  | { type: 'editEnvironments' }
  /** 0.3.84:空态「打开设置」行动按钮——直接落到 protoUtils 设置页,不让用户自己翻 */
  | { type: 'openSettings' }
  /** 0.3.86:顶栏来源标识的清除入口——解除单文件作用域,列表回到 protoDir 全量 */
  | { type: 'clearScope' }
  | { type: 'exportGrpcurl'; service: string; method: string; values: Record<string, unknown>; metadata?: MetadataEntry[] }
  /** 打开 client-stream / bidi 会话(ADR-0013);结果复用 stream* 消息,取消复用 cancelStream */
  | { type: 'streamOpen'; service: string; method: string; metadata?: MetadataEntry[] }
  | { type: 'streamSend'; service: string; method: string; values: Record<string, unknown> }
  | { type: 'streamHalfClose'; service: string; method: string };

export type WorkbenchToWebview =
  | { type: 'loading' }
  | { type: 'services'; payload: ServicesPayload }
  /** segments 与 errors 逐条对齐:出错点分段(spot 非空渲染波浪线);缺省由 webview 退化为整行纯文本段 */
  | { type: 'loadError'; errors: string[]; segments?: ErrorSegment[][] }
  | { type: 'callResult'; payload: CallResultPayload }
  | { type: 'streamChunk'; service: string; method: string; data: unknown }
  | { type: 'streamHeaders'; service: string; method: string; headers: MetadataEntry[] }
  | { type: 'streamTrailers'; service: string; method: string; trailers: MetadataEntry[] }
  | { type: 'streamEnd'; service: string; method: string; durationMs: number }
  | { type: 'prefill'; service: string; method: string }
  /** 0.3.88:命令打开工作台(无 prefill)时让顶栏搜索框自动聚焦;冷启动排队到 webview ready 后冲出。 */
  | { type: 'focusSearch' }
  /**
   * 0.3.70:runner.* 配置改动(server/protoDir)实时纠正顶栏显示与空态提示,无需重开面板。
   * 0.3.96(P0-6):metadata 一并下发——否则改了 runner.metadata 后 webview 的 boot.metadata 与
   * 已初始化的 headers 行全部滞留旧值,下一次调用仍发旧 metadata。
   */
  | { type: 'config'; server: string; protoDir: string; metadata: MetadataEntry[] }
  /**
   * 0.3.86:当前接口来源。file 非空 = 列表已收窄到该 proto 文件(点 CodeLens「▶ 调用」进入),
   * 顶栏据此渲染可点清除的来源标识;null = protoDir 全量。面板创建时由 boot.scopedFile 内嵌,
   * 本消息只服务其后的作用域切换(再点别的文件 / 点标识清除)。
   */
  | { type: 'scope'; file: string | null }
  /** 序列运行中拒绝 CodeLens 来源切换:走全局 toast,服务/序列视图都可见。 */
  | { type: 'scopeLocked'; message: string }
  /**
   * 顶栏连接状态点:ok=通道可达,fail=不可达/超时/配置错(0.3.54)。
   * 0.3.96(P0-5):reason=探测抛错(TLS/凭据配置错等)的精确原因;有 reason 时 webview 显示它并放行发送,
   * 让真实错误从调用面(toErrorPayload)报出,而不是被笼统的「不可达」吞掉。
   */
  | { type: 'connState'; state: 'ok' | 'fail'; reason?: string }
  // ---- 调用序列(0.3.59,ADR-0012) ----
  /** 已存命名序列列表(存/删后重推)。 */
  | { type: 'sequences'; list: Sequence[] }
  /** 加载结果:null = 未找到。 */
  | { type: 'sequenceLoaded'; sequence: Sequence | null }
  /** 持久化/序列非法错误(损坏文件、无工作区、空名等)。 */
  | { type: 'sequenceStoreError'; message: string }
  /** 引擎逐步事件包一层转发:webview 按 event.type 路由到序列报告。 */
  | { type: 'seqEvent'; event: SequenceEvent }
  // ---- 0.3.78 ----
  | ({ type: 'environments' } & EnvSnapshot)
  | { type: 'history'; entries: HistoryEntry[] }
  | { type: 'grpcurl'; service: string; method: string; command?: string; error?: string };

/** 纯消息路由层与 vscode 之间的最小宿主面;onDispose 可注册多个监听器,测试用 fake 实现。 */
export interface WorkbenchHost {
  postMessage(message: WorkbenchToWebview): void;
  onMessage(listener: (message: unknown) => void): void;
  onDispose(listener: () => void): void;
}

export interface WorkbenchSessionDeps {
  registry: Pick<ServiceRegistry, 'load' | 'invalidate' | 'peek' | 'scopeToProtoFile' | 'unpin' | 'pinnedFile'>;
  runner: CallRunner;
  getConfig(): { server: string; protoDir: string; metadata: MetadataEntry[]; connProbeIntervalMs?: number };
  /** 0.3.40:proto 加载尘埃落定(成功/部分错误/抛错)后回调,activation 侧借此补诊断飘红。可选,测试不受影响。 */
  onLoadSettled?(): void;
  /** 0.3.54:后端连通性探测(顶栏状态点数据源);未注入则状态点保持未知态,不发 connState。 */
  probeConnection?(): Promise<boolean>;
  /** 0.3.75:顶栏编辑的服务器地址持久化(extension workspaceState);未注入则编辑仅当次会话有效。 */
  persistServer?(server: string): void;
  /** 0.3.59:命名序列持久化(ADR-0012);未注入(如无工作区)则存/载/删降级为不可用。 */
  store?: SequenceStore;
  /** 0.3.78:环境与变量;未注入(无工作区)则不替换 {{var}}、不推 environments */
  environments?: {
    snapshot(): EnvSnapshot;
    setActive(name: string | null): Promise<void>;
    /** 打开(必要时先创建)环境文件 */
    edit(): Promise<void>;
  };
  /** 0.3.78:请求历史;未注入则不记录 */
  history?: Pick<CallHistory, 'list' | 'add'>;
  /** 作用域实际变化时同步精确文件 watcher;null 表示已回到 protoDir 全量。 */
  onScopeChanged?(file: string | null): void;
}

interface CallTarget {
  service: string;
  method: string;
}

interface ActiveStream {
  cancel(): void;
  startedAt: number;
  active: boolean;
  /** client-stream / bidi 写侧(0.3.78);服务端流无 */
  send?(values: Record<string, unknown>): void;
  halfClose?(): void;
  /** 收尾时记历史(服务端流才有);cancelled=用户主动取消(第三态,P1-12) */
  record?(ok: boolean, durationMs: number, cancelled?: boolean): void;
}

function readCallTarget(message: object): CallTarget | null {
  if (!('service' in message) || typeof message.service !== 'string') {
    return null;
  }
  if (!('method' in message) || typeof message.method !== 'string') {
    return null;
  }
  return { service: message.service, method: message.method };
}

function readValues(message: object): Record<string, unknown> {
  if (!('values' in message)) {
    return {};
  }
  const raw: unknown = message.values;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {};
  }
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    values[key] = value;
  }
  return values;
}

/** 仿 readValues:只收 {key:string, value:string} 项,其余丢弃。 */
function readMetadata(message: object): MetadataEntry[] {
  if (!('metadata' in message)) {
    return [];
  }
  const raw: unknown = message.metadata;
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: MetadataEntry[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const { key, value } = item as { key?: unknown; value?: unknown };
    if (typeof key === 'string' && typeof value === 'string') {
      out.push({ key, value });
    }
  }
  return out;
}

function toErrorPayload(target: CallTarget, err: unknown, durationMs: number): CallResultPayload {
  const message = err instanceof Error ? err.message : String(err);
  return {
    service: target.service,
    method: target.method,
    requestType: 'unknown',
    responseType: 'unknown',
    fields: [],
    values: {},
    result: { status: 'error', error: message, durationMs },
    resultBody: message,
  };
}

/**
 * 工作台消息路由核心:不 import vscode 运行时值,构造注入 Registry/Runner,可单测。
 * 一个会话对应一个 Webview 面板;面板销毁时 dispose() 取消所有进行中的流。
 */
export class WorkbenchSession {
  private host: WorkbenchHost | null = null;
  private webviewReady = false;
  private loadInFlight = false;
  /** loadInFlight 期间到来的重载请求塌缩为此标志,当前 load 收尾后补跑一次(0.3.48)。 */
  private reloadQueued = false;
  private pendingPrefill: CallTarget | null = null;
  /** 0.3.88:命令打开工作台(无 prefill)时待冲出的搜索框聚焦;冷启动 webview 未就绪先挂起。 */
  private pendingFocusSearch = false;
  private readonly streams = new Map<string, ActiveStream>();
  /** 自动重探定时器;同一时刻至多一个,dispose 时清除。 */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** 进行中的序列引擎;同一时刻至多一条,run 收尾后清空(0.3.59)。 */
  private activeSequence: SequenceRunner | null = null;
  /** 0.3.96(P0-4):序列运行期间到达的 watcher 重载,延后到序列收尾补跑一次。 */
  private reloadAfterSequence = false;
  /** dispose 后不再发送/排期:防 in-flight 探测在 dispose 续体里复活定时器(zombie 心跳,0.3.62 周期复探引入)。 */
  private disposed = false;
  /** 0.3.96(P2-15):探测序号;await 返回后与最新序号不一致即过期,结果丢弃。 */
  private probeSeq = 0;

  constructor(private readonly deps: WorkbenchSessionDeps) {}

  attach(host: WorkbenchHost): void {
    this.host = host;
    host.onMessage((message: unknown) => {
      // 0.3.96(P2-18):dispatch 整体兜底——任何 reject 都走可见通知,不留 unhandled rejection
      void this.dispatch(message).catch((err) => {
        void vscode.window.showErrorMessage(
          vscode.l10n.t('Proto Utils: Unexpected error: {0}', errText(err)),
        );
      });
    });
    host.onDispose(() => {
      this.dispose();
    });
  }

  /** webview 是否已收到过 ready;reveal 据此判断切作用域后要不要重载服务列表(0.3.83)。 */
  get isReady(): boolean {
    return this.webviewReady;
  }

  /** 是否有序列正在执行;运行期间锁定来源,避免后续步骤改用另一份定义。 */
  get hasActiveSequence(): boolean {
    return this.activeSequence !== null;
  }

  /** CodeLens 在序列运行中请求切换来源:保持现状并给服务/序列视图都可见的提示。 */
  notifyScopeLocked(): void {
    this.send({
      type: 'scopeLocked',
      message: vscode.l10n.t(
        'A sequence is running. Wait for it to finish or stop it before changing the interface source.',
      ),
    });
  }

  /**
   * CodeLens 入口:webview 就绪且空闲则直发,否则排队到 services 送达后。重复调用只保留最后一次。
   *
   * queue=true 强制排队(0.3.83):调用方刚切换作用域、正要重载服务列表,此刻直发会落在
   * 旧列表上让 webview 报 prefillMiss。显式传参而不是依赖「reload 会同步置起 loadInFlight」,
   * 免把正确性挂在 async 函数首个 await 之前的同步副作用这种隐式时序上。
   */
  prefill(service: string, method: string, queue = false): void {
    if (!queue && this.webviewReady && !this.loadInFlight) {
      this.send({ type: 'prefill', service, method });
      return;
    }
    this.pendingPrefill = { service, method };
  }

  /**
   * 0.3.88:命令打开工作台(无 prefill)时让顶栏搜索框自动聚焦。webview 已就绪则直发;
   * 冷启动尚未 ready 时挂起,由 dispatch 的 ready 分支冲出——与 prefill 同理,
   * 此刻 postMessage 会丢。CodeLens 带 prefill 的入口不走这里(目标是打开具体方法)。
   */
  focusSearch(): void {
    if (this.webviewReady) {
      this.send({ type: 'focusSearch' });
      return;
    }
    this.pendingFocusSearch = true;
  }

  /**
   * 把当前接口来源推给 webview(0.3.86),顶栏据此显隐「来源标识」。
   * 只在作用域真的变化时调用(切换/清除两处),不挂在 loadAndSend 上——面板创建时
   * boot.scopedFile 已内嵌初值,每次 load 都重推纯属噪声,还会打乱既有出站序列。
   */
  pushScope(): void {
    this.send({ type: 'scope', file: this.deps.registry.pinnedFile });
  }

  /**
   * 顶栏来源标识的清除入口(0.3.86):解除单文件作用域,列表回到 protoDir 全量。
   * 先推 scope 让标识立刻消失(它与列表相互独立,不该等重载),再重载列表。
   * 本来就没钉住时是无操作——不推消息也不重载,免得点一下白白重解析整棵树。
   */
  async clearScope(): Promise<void> {
    if (!this.deps.registry.unpin()) {
      return;
    }
    this.deps.onScopeChanged?.(null);
    this.pushScope();
    await this.reload();
  }

  /**
   * runner.* 配置改动(0.3.70):把最新 server/protoDir 推给 webview。
   * 顶栏地址此前在面板创建时烤进 HTML,改设置后要重开面板才更新;protoDir
   * 空态提示同样陈旧。现读配置即推,探测/调用本就现读,天然一致。
   * 0.3.96(P0-6):metadata 同样现读即推(Headers 行编辑器此前只认面板创建时的 boot.metadata)。
   */
  notifyConfigChanged(): void {
    const c = this.deps.getConfig();
    this.send({ type: 'config', server: c.server, protoDir: c.protoDir, metadata: c.metadata });
  }

  /**
   * proto 文件变更时由 watcher 触发:invalidate 后重新推送。
   *
   * 0.3.96(P0-4):序列运行中只失效缓存、跳过重载——中途换掉服务列表会让已通过整体校验的
   * 运行中步骤突然变成「方法不存在」,而报错文案并不提 proto 变了。延后到序列收尾补跑。
   */
  async reload(): Promise<void> {
    this.deps.registry.invalidate();
    if (this.activeSequence) {
      this.reloadAfterSequence = true;
      return;
    }
    await this.loadAndSend();
  }

  /** 环境文件变更/切换后推最新快照(0.3.78)。 */
  pushEnvironments(): void {
    if (this.deps.environments) {
      this.send({ type: 'environments', ...this.deps.environments.snapshot() });
    }
  }

  private vars(): Record<string, string> {
    return this.deps.environments?.snapshot().variables ?? {};
  }

  async dispatch(message: unknown): Promise<void> {
    if (typeof message !== 'object' || message === null || !('type' in message)) {
      return;
    }
    switch (message.type) {
      case 'ready': {
        this.webviewReady = true;
        // 0.3.88:冷启动挂起的搜索框聚焦在此冲出(不依赖服务列表,ready 即可聚焦)。
        if (this.pendingFocusSearch) {
          this.pendingFocusSearch = false;
          this.send({ type: 'focusSearch' });
        }
        this.pushEnvironments();
        if (this.deps.history) this.send({ type: 'history', entries: this.deps.history.list() });
        // prefill 由 loadAndSend 的 finally 统一冲出(见其注释),此处不重复
        await this.loadAndSend();
        return;
      }
      case 'refresh': {
        await this.reload();
        return;
      }
      case 'setServer': {
        // 0.3.75 顶栏原地编辑:trim 非空才收(空串/纯空格视为取消,不脏写持久化);
        // 持久化后静默探一次(手动回执通道随刷新服务按钮移除),状态点跟新地址
        const raw = (message as { server?: unknown }).server;
        if (typeof raw !== 'string') {
          return;
        }
        const server = raw.trim();
        if (server === '') {
          return;
        }
        this.deps.persistServer?.(server);
        void this.probe();
        return;
      }
      case 'call': {
        const target = readCallTarget(message);
        if (!target) {
          return;
        }
        await this.runUnary(target, readValues(message), readMetadata(message));
        return;
      }
      case 'callStream': {
        const target = readCallTarget(message);
        if (!target) {
          return;
        }
        this.runStream(target, readValues(message), readMetadata(message));
        return;
      }
      case 'cancelStream': {
        const target = readCallTarget(message);
        if (target) {
          this.cancelStream(target);
        }
        return;
      }
      case 'runSequence': {
        this.startSequence((message as { sequence?: unknown }).sequence);
        return;
      }
      case 'stopSequence': {
        this.activeSequence?.stop();
        return;
      }
      case 'endSequenceStream': {
        this.activeSequence?.endCurrentStream();
        return;
      }
      case 'listSequences': {
        await this.listSequences();
        return;
      }
      case 'saveSequence': {
        await this.saveSequence((message as { sequence?: unknown }).sequence);
        return;
      }
      case 'loadSequence': {
        const name = (message as { name?: unknown }).name;
        if (typeof name === 'string') {
          await this.loadSequence(name);
        }
        return;
      }
      case 'deleteSequence': {
        const name = (message as { name?: unknown }).name;
        if (typeof name === 'string') {
          await this.deleteSequence(name);
        }
        return;
      }
      case 'setEnvironment': {
        const name = (message as { name?: unknown }).name;
        if (!this.deps.environments || (name !== null && typeof name !== 'string')) return;
        // 0.3.96(P2-18):Memento 写失败可 reject;此前 dispatch 无 catch → unhandled rejection 且 UI 零反馈
        try {
          await this.deps.environments.setActive(name);
        } catch (err) {
          void vscode.window.showErrorMessage(
            vscode.l10n.t('Proto Utils: Failed to switch environment: {0}', errText(err)),
          );
          return;
        }
        this.pushEnvironments();
        void this.probe(); // 服务器地址可能引用了变量
        return;
      }
      case 'editEnvironments': {
        try {
          await this.deps.environments?.edit();
        } catch (err) {
          void vscode.window.showErrorMessage(vscode.l10n.t('Proto Utils: Failed to open environments file: {0}', errText(err)));
        }
        return;
      }
      case 'openSettings': {
        // 0.3.84:空态行动按钮的宿主落点;query 预填 protoUtils 直接定位到本扩展设置
        void vscode.commands.executeCommand('workbench.action.openSettings', 'protoUtils');
        return;
      }
      case 'clearScope': {
        // 0.3.86:顶栏来源标识点击清除 → 解除单文件作用域并重载回 protoDir 全量
        await this.clearScope();
        return;
      }
      case 'exportGrpcurl': {
        const target = readCallTarget(message);
        if (!target || !this.deps.runner.grpcurlCommand) return;
        const vars = this.vars();
        try {
          const command = await this.deps.runner.grpcurlCommand(
            target.service,
            target.method,
            resolveVars(readValues(message), vars) as Record<string, unknown>,
            resolveVars(readMetadata(message), vars) as MetadataEntry[],
          );
          this.send({ type: 'grpcurl', ...target, command });
        } catch (err) {
          this.send({ type: 'grpcurl', ...target, error: errText(err) });
        }
        return;
      }
      case 'streamOpen': {
        const target = readCallTarget(message);
        if (target) this.openClientStream(target, readMetadata(message));
        return;
      }
      case 'streamSend': {
        const target = readCallTarget(message);
        if (target) {
          this.streams.get(`${target.service}.${target.method}`)?.send?.(
            resolveVars(readValues(message), this.vars()) as Record<string, unknown>,
          );
        }
        return;
      }
      case 'streamHalfClose': {
        const target = readCallTarget(message);
        if (target) this.streams.get(`${target.service}.${target.method}`)?.halfClose?.();
        return;
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancelRetry();
    // 0.3.96(P2-17):必须先断开 host——activeSequence.stop() 会同步触发 onEvent(endNow 立即收尾),
    // 顺序颠倒会向已销毁的 webview postMessage。
    this.host = null;
    this.activeSequence?.stop();
    this.activeSequence = null;
    for (const entry of this.streams.values()) {
      entry.active = false;
      entry.cancel();
    }
    this.streams.clear();
  }

  private send(message: WorkbenchToWebview): void {
    if (this.host) {
      this.host.postMessage(message);
    }
  }

  private flushPrefill(): void {
    if (!this.pendingPrefill || !this.webviewReady) {
      return;
    }
    const { service, method } = this.pendingPrefill;
    this.pendingPrefill = null;
    this.send({ type: 'prefill', service, method });
  }

  private async loadAndSend(): Promise<void> {
    // 并发合并(0.3.48 性能):一次 load 进行中时,新的 ready/refresh/reload 请求
    // 不再并发发起第二次全量解析,只置 reloadQueued;当前 load 收尾后补跑一次
    // (多次请求塌缩为「当前 + 至多一次补跑」),避免批量 proto 变更时反复重解析。
    if (this.loadInFlight) {
      this.reloadQueued = true;
      return;
    }
    this.loadInFlight = true;
    // 缓存热时跳过 loading 推送(0.3.70):面板创建时已内嵌同一份服务列表,
    // 再推一次 loading 会让首帧闪一下加载卡又跳回服务列表,反而更闹。
    // 缓存冷(首次打开/目录变更)才走 loading 态。
    if (!this.deps.registry.peek(this.deps.getConfig().protoDir)) {
      this.send({ type: 'loading' });
    }
    // 连通性探测走旁路:不阻塞 load 主链,结果异步推 connState。
    // 挂在 loadAndSend 一个点,ready/refresh/watcher 重载全覆盖。
    void this.probe();
    try {
      const { services, errors } = await this.deps.registry.load(this.deps.getConfig().protoDir);
      this.send({ type: 'services', payload: services });
      if (errors.length > 0) {
        this.send({ type: 'loadError', errors, segments: errors.map((e) => parseProtoError(e).segments) });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.send({ type: 'loadError', errors: [message], segments: [parseProtoError(message).segments] });
    } finally {
      this.loadInFlight = false;
      // 唯一 prefill 冲出点:ready / refresh / watcher reload 三条路径都汇入
      // loadAndSend,在此收尾即全覆盖。此前只在 dispatch 的 ready/refresh 里
      // flush,watcher 重载期间到达的 prefill 永不冲出——CodeLens「▶ 调用」
      // 点了没反应(0.3.70 回归修复;workbenchSession 时代此处原有 flush)。
      this.flushPrefill();
      // 诊断平面补充触发:runner 只发信号不解释错误串(ADR-0002 单语义解析器),
      // activation 侧重跑 ProtoFrontend 得出与保存路径一致的飘红
      this.deps.onLoadSettled?.();
      if (this.reloadQueued) {
        this.reloadQueued = false;
        void this.loadAndSend();
      }
    }
  }

  /** 探测失败与抛错同报 fail(不可达/超时/TLS 配置错);未注入依赖则静默(状态点停未知态)。
   *  每 5s 周期复探(0.3.56 起仅失败重探;0.3.62 改为可达也周期复探),后端上下线都在一个
   *  周期内反映到状态点;探测现读配置,server 改动自动生效。 */
  private async probe(): Promise<void> {
    if (!this.deps.probeConnection) {
      return;
    }
    // 0.3.96(P2-15):序号守卫——连续改地址时旧探测可能后到,不得覆盖新地址的状态点
    const seq = ++this.probeSeq;
    let reachable = false;
    /** 0.3.96(P0-5):探测抛错(TLS/凭据配置错等)时的精确原因,随 connState 下发。 */
    let reason: string | undefined;
    try {
      reachable = await this.deps.probeConnection();
    } catch (err) {
      reachable = false;
      reason = err instanceof Error ? err.message : String(err);
    }
    // 关闭瞬间探测在途:续体醒来时 session 已销毁,不得再发送/排期(否则 zombie 5s 心跳);
    // 过期探测(期间又发起了新的)同样丢弃
    if (this.disposed || seq !== this.probeSeq) {
      return;
    }
    // reason 只在探测抛错时带:纯不可达(返回 false)没有可展示的原因,照旧拦发送
    this.send(reason === undefined ? { type: 'connState', state: reachable ? 'ok' : 'fail' } : { type: 'connState', state: 'fail', reason });
    // 可达也排下一次:周期复探不区分结局,仅 dispose 停表
    this.scheduleRetry();
  }

  /** 排下一次周期复探;间隔取 runner.connProbeIntervalMs(0 = 关闭自动复探,0.3.63);同一时刻至多一个定时器。 */
  private scheduleRetry(): void {
    const interval = this.deps.getConfig().connProbeIntervalMs ?? DEFAULT_CONN_PROBE_INTERVAL_MS;
    if (interval <= 0) {
      return; // 用户关闭周期自动探测:仅 ready/refresh/地址改动 时探
    }
    if (this.retryTimer) {
      return; // 并发探测只排一次
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.probe();
    }, interval);
    // 不挡进程退出:测试环境 fail 路径的挂起定时器不拖累 node:test 收尾
    this.retryTimer.unref?.();
  }

  private cancelRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private async runUnary(target: CallTarget, values: Record<string, unknown>, metadata: MetadataEntry[]): Promise<void> {
    const startedAt = Date.now();
    const vars = this.vars();
    try {
      const payload = await this.deps.runner.callUnary(
        target.service,
        target.method,
        resolveVars(values, vars) as Record<string, unknown>,
        resolveVars(metadata, vars) as MetadataEntry[],
      );
      this.send({ type: 'callResult', payload });
      this.record(target, values, metadata, payload.result.status === 'ok', payload.result.durationMs);
    } catch (err) {
      this.send({ type: 'callResult', payload: toErrorPayload(target, err, Date.now() - startedAt) });
      this.record(target, values, metadata, false, Date.now() - startedAt);
    }
  }

  /** 记一条历史(存未替换变量的原文)并重推列表;写失败静默(历史是辅助功能,不打断调用)。 */
  private record(
    target: CallTarget,
    values: Record<string, unknown>,
    metadata: MetadataEntry[],
    ok: boolean,
    durationMs: number,
    cancelled = false,
  ): void {
    const h = this.deps.history;
    if (!h) return;
    void h.add({ ...target, values, metadata, ts: Date.now(), ok, durationMs, cancelled }).then(
      (entries) => this.send({ type: 'history', entries }),
      () => undefined,
    );
  }

  /** 服务端流 / client·bidi 流共用的读侧转发;entry.active 关闭后一律丢弃。 */
  private streamHandlers(target: CallTarget, key: string, entry: ActiveStream): StreamHandlers {
    return {
      onData: (data: unknown) => {
        if (entry.active) {
          this.send({ type: 'streamChunk', service: target.service, method: target.method, data });
        }
      },
      onHeaders: (headers: MetadataEntry[]) => {
        if (entry.active) {
          this.send({ type: 'streamHeaders', service: target.service, method: target.method, headers });
        }
      },
      onTrailers: (trailers: MetadataEntry[]) => {
        if (entry.active) {
          this.send({ type: 'streamTrailers', service: target.service, method: target.method, trailers });
        }
      },
      onError: (message: string) => {
        if (!entry.active) {
          return;
        }
        entry.active = false;
        this.streams.delete(key);
        entry.record?.(false, Date.now() - entry.startedAt);
        this.send({
          type: 'callResult',
          payload: toErrorPayload(target, message, Date.now() - entry.startedAt),
        });
      },
      onEnd: (durationMs: number) => {
        if (!entry.active) {
          return;
        }
        entry.active = false;
        this.streams.delete(key);
        entry.record?.(true, durationMs);
        this.send({ type: 'streamEnd', service: target.service, method: target.method, durationMs });
      },
    };
  }

  /** 同方法旧流先取消,再建新 entry(服务端流与 client·bidi 共用)。 */
  private replaceStream(key: string): ActiveStream {
    const previous = this.streams.get(key);
    if (previous) {
      previous.active = false;
      previous.cancel();
      this.streams.delete(key);
    }
    return { cancel: () => undefined, startedAt: Date.now(), active: true };
  }

  private runStream(target: CallTarget, values: Record<string, unknown>, metadata: MetadataEntry[]): void {
    const key = `${target.service}.${target.method}`;
    const entry = this.replaceStream(key);
    entry.record = (ok, durationMs, cancelled) => this.record(target, values, metadata, ok, durationMs, cancelled);
    const vars = this.vars();
    try {
      const handle = this.deps.runner.callServerStream(
        target.service,
        target.method,
        resolveVars(values, vars) as Record<string, unknown>,
        this.streamHandlers(target, key, entry),
        resolveVars(metadata, vars) as MetadataEntry[],
      );
      entry.cancel = () => {
        handle.cancel();
      };
      this.streams.set(key, entry);
    } catch (err) {
      this.send({
        type: 'callResult',
        payload: toErrorPayload(target, err, Date.now() - entry.startedAt),
      });
    }
  }

  /** 0.3.78(ADR-0013):client-stream / bidi 会话;消息由 streamSend 逐条写入,不进历史。 */
  private openClientStream(target: CallTarget, metadata: MetadataEntry[]): void {
    const key = `${target.service}.${target.method}`;
    const entry = this.replaceStream(key);
    if (!this.deps.runner.openClientStream) {
      this.send({ type: 'callResult', payload: toErrorPayload(target, 'client streaming unavailable', 0) });
      return;
    }
    try {
      const handle = this.deps.runner.openClientStream(
        target.service,
        target.method,
        this.streamHandlers(target, key, entry),
        resolveVars(metadata, this.vars()) as MetadataEntry[],
      );
      entry.cancel = () => handle.cancel();
      entry.send = (values) => handle.send(values);
      entry.halfClose = () => handle.halfClose();
      this.streams.set(key, entry);
    } catch (err) {
      this.send({ type: 'callResult', payload: toErrorPayload(target, err, Date.now() - entry.startedAt) });
    }
  }

  private cancelStream(target: CallTarget): void {
    const key = `${target.service}.${target.method}`;
    const entry = this.streams.get(key);
    if (!entry) {
      return;
    }
    entry.active = false;
    this.streams.delete(key);
    entry.cancel();
    // 0.3.96(P1-12):取消既非成功也非失败——记 cancelled 第三态,历史不再渲染绿色 ✓
    entry.record?.(false, Date.now() - entry.startedAt, true);
    this.send({
      type: 'streamEnd',
      service: target.service,
      method: target.method,
      durationMs: Date.now() - entry.startedAt,
    });
  }

  // ---- 调用序列(0.3.59,ADR-0012) ----

  /** 启动一条序列:校验入站、拒绝并发、驱动引擎并逐步转发事件。 */
  private startSequence(raw: unknown): void {
    const seq = parseSequence(raw);
    if (!seq) {
      this.send({ type: 'sequenceStoreError', message: vscode.l10n.t('Invalid sequence') });
      // 0.3.96(P2-16):webview 在发 runSequence 前已置 seqRunning=true;未创建引擎时没有自然 end,
      // 必须补发 aborted,否则运行/停止按钮永久禁用。quiet:上面的提示已是具体原因。
      this.send({ type: 'seqEvent', event: { type: 'end', status: 'aborted', quiet: true } });
      return;
    }
    // 0.3.86:作用域态下 registry.load 只返回当前文件的服务,引擎的运行前整体校验
    // (sequence.ts)会把引用了 protoDir 服务的步骤判成「方法失效」并中止——而那些方法
    // 并未失效,只是不在这一个文件里。与其让错误信息说谎、或悄悄发出字段为空的请求,
    // 不如直接拦住并说清怎么解除。彻底做法是给序列一条「protoDir ∪ 作用域文件」的
    // 超集加载通道,但那要引入第三种 load 模式,收益不抵复杂度。
    if (this.deps.registry.pinnedFile) {
      this.send({
        type: 'sequenceStoreError',
        message: vscode.l10n.t(
          'Sequences can reference services outside the current source filter. Click the source chip in the header (or "Show all services") to restore the full list, then run it again.',
        ),
      });
      // webview 在发 runSequence 前已置 seqRunning=true;未创建引擎时没有自然 end,
      // 必须补发 aborted,否则运行按钮永久禁用,清除作用域也救不回来。
      // quiet:上面的提示已说清怎么解除,前端不得再用笼统的「序列已中止」覆盖它。
      this.send({ type: 'seqEvent', event: { type: 'end', status: 'aborted', quiet: true } });
      return;
    }
    if (this.activeSequence) {
      // 已有运行中的序列:忽略(webview 侧按钮亦已禁用)。
      // 刻意不发 end——那会把正在跑的那条序列的 seqRunning/seqStatus 复位掉,
      // 按钮重新可点而引擎仍在跑,比「忽略」更糟。
      return;
    }
    const engine = new SequenceRunner({
      runner: this.deps.runner,
      registry: this.deps.registry,
      // 只透传引擎所需项(0.3.70 前还传 connProbeIntervalMs,引擎不用);0.3.78 加环境变量
      getConfig: () => {
        const c = this.deps.getConfig();
        return { protoDir: c.protoDir, metadata: c.metadata, vars: this.vars() };
      },
      onEvent: (event) => {
        this.send({ type: 'seqEvent', event });
      },
    });
    this.activeSequence = engine;
    // 0.3.91(H1):引擎内部全路径捕获是主防线;此处 catch 为第二层兜底——
    // 即便引擎再漏出 reject,也补送 end(aborted),不让 webview seqRunning 悬空永真。
    void engine.run(seq).catch(() => {
      this.send({ type: 'seqEvent', event: { type: 'end', status: 'aborted' } });
    }).finally(() => {
      if (this.activeSequence === engine) {
        this.activeSequence = null;
      }
      // 0.3.96(P0-4):运行期间被推迟的 watcher 重载在此补跑,服务列表跟上最新 proto
      if (this.reloadAfterSequence) {
        this.reloadAfterSequence = false;
        void this.loadAndSend();
      }
    });
  }

  private async listSequences(): Promise<void> {
    if (!this.deps.store) {
      this.send({ type: 'sequences', list: [] });
      return;
    }
    try {
      this.send({ type: 'sequences', list: await this.deps.store.list() });
    } catch (err) {
      this.send({ type: 'sequenceStoreError', message: errText(err) });
    }
  }

  private async saveSequence(raw: unknown): Promise<void> {
    const seq = parseSequence(raw);
    if (!seq || seq.name.trim() === '') {
      this.send({ type: 'sequenceStoreError', message: vscode.l10n.t('A non-empty sequence name is required to save') });
      return;
    }
    if (!this.deps.store) {
      this.send({ type: 'sequenceStoreError', message: vscode.l10n.t('Sequence persistence is unavailable without a workspace folder') });
      return;
    }
    try {
      // 同名覆盖前宿主侧确认(0.3.72):webview 的 confirm() 在 VS Code 沙箱 iframe 里
      // 被禁用(allow-modals 未设置),调用即抛错致删除/覆盖永不生效——确认对话框
      // 一律走宿主原生 showWarningMessage。
      const existing = await this.deps.store.get(seq.name);
      if (existing) {
        const overwrite = vscode.l10n.t('Overwrite');
        const choice = await vscode.window.showWarningMessage(
          vscode.l10n.t('Proto Utils: A sequence named "{0}" already exists. Overwrite it?', seq.name),
          { modal: true },
          overwrite,
        );
        if (choice !== overwrite) return; // 用户取消:不写盘
      }
      await this.deps.store.save(seq);
      this.send({ type: 'sequences', list: await this.deps.store.list() });
    } catch (err) {
      this.send({ type: 'sequenceStoreError', message: errText(err) });
    }
  }

  private async loadSequence(name: string): Promise<void> {
    // 0.3.91(W2):运行中加载会替换步列表,报告按新索引错挂;先拦住并给可见提示
    if (this.activeSequence) {
      this.send({
        type: 'sequenceStoreError',
        message: vscode.l10n.t('A sequence is running — stop it before loading another.'),
      });
      return;
    }
    if (!this.deps.store) {
      this.send({ type: 'sequenceLoaded', sequence: null });
      return;
    }
    try {
      this.send({ type: 'sequenceLoaded', sequence: await this.deps.store.get(name) });
    } catch (err) {
      this.send({ type: 'sequenceStoreError', message: errText(err) });
    }
  }

  private async deleteSequence(name: string): Promise<void> {
    if (!this.deps.store) {
      this.send({ type: 'sequences', list: [] });
      return;
    }
    try {
      // 删除即写盘、不可恢复:宿主侧确认(0.3.72;webview confirm() 沙箱被禁,曾致点击无反应)
      const del = vscode.l10n.t('Delete');
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t('Proto Utils: Delete sequence "{0}"? This cannot be undone.', name),
        { modal: true },
        del,
      );
      if (choice !== del) return; // 用户取消:不删
      await this.deps.store.delete(name);
      this.send({ type: 'sequences', list: await this.deps.store.list() });
    } catch (err) {
      this.send({ type: 'sequenceStoreError', message: errText(err) });
    }
  }
}

// ---- vscode 粘合层(以下只在扩展宿主内运行,测试不触达) ----

export type WorkbenchPanelDeps = WorkbenchSessionDeps;

/** 读取 protoUtils.runner.* 全量配置;protoDir 为空 = 工作区根,相对路径相对 workspace folder。
 *  配置的 protoDir 在磁盘上不存在(或不是目录)→ 回退工作区根(0.3.93);每次调用现查,目录补建后下次加载自动纠正。
 *  persistedServer(0.3.75):顶栏编辑持久化值,优先于老配置项 runner.server。
 *  projectGet(0.3.82):项目文件 .proto-utils/settings.json 的 get,压过 VS Code settings(分层在调用方组合)。 */
export function resolveRunnerConfig(
  persistedServer?: string | null,
  projectGet?: (key: string) => unknown,
): {
  server: string;
  protoDir: string;
  tls: TlsSettings;
  metadata: MetadataEntry[];
  timeoutMs: number;
  connProbeIntervalMs: number;
} {
  const config = vscode.workspace.getConfiguration('protoUtils');
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const resolved = resolveRunnerConfigPure(
    (key) => (projectGet ? projectGet(key) : undefined) ?? config.get(key),
    root,
    persistedServer,
    (p) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch {
        return false;
      }
    },
  );
  return {
    server: resolved.server,
    protoDir: resolved.protoDir ?? '',
    tls: resolved.tls,
    metadata: resolved.metadata,
    timeoutMs: resolved.timeoutMs,
    connProbeIntervalMs: resolved.connProbeIntervalMs,
  };
}

/** 工厂产出:已创建面板的最小面。host 供 session 挂载;reveal 聚焦。 */
export interface ManagedWorkbenchPanel {
  host: WorkbenchHost;
  reveal(): void;
}

/** 面板创建交给工厂:扩展宿主传 createVscodePanelFactory,测试传 fake。 */
export type WorkbenchPanelFactory = () => ManagedWorkbenchPanel;

/** 面板单例:未开则创建,已开则聚焦;面板销毁后下次 reveal 重建。 */
export class WorkbenchPanelManager {
  private active: { panel: ManagedWorkbenchPanel; session: WorkbenchSession } | null = null;

  constructor(
    private readonly deps: WorkbenchPanelDeps,
    private readonly factory: WorkbenchPanelFactory,
  ) {}

  /** 当前会话(面板未开时为 null);供 CodeLens 命令层与测试触达。 */
  get currentSession(): WorkbenchSession | null {
    return this.active?.session ?? null;
  }

  /**
   * extension.ts 的入口:打开/聚焦面板;带 prefill 则排队到 webview 就绪后预选方法。
   *
   * protoFile(0.3.83 引入,0.3.86 改替换式单文件作用域):CodeLens「▶ 调用」所在文件的路径。
   * 落在 runner.protoDir 之外时把服务列表**收窄**到该文件(不再与 protoDir 取并集),顶栏随之
   * 显示可点清除的来源标识;目录内文件则解除收窄、保持全量(见 scopeToProtoFile 注释)。
   * 作用域变化且会话已就绪时的顺序是:推 scope(标识立刻更新)→ 重载列表 → 冲 prefill;
   * prefill 若打在旧列表上,webview 查不到目标只会报 prefillMiss,等于点了没反应。
   */
  reveal(prefill?: { service: string; method: string; protoFile?: string }): void {
    // 序列的每一步都会现读 registry/调用面的作用域。运行中若随 CodeLens 切换,
    // 已通过整体校验的后续步会突然换成另一份定义;按既定交互锁定到序列结束。
    if (prefill?.protoFile && this.active?.session.hasActiveSequence) {
      this.active.panel.reveal();
      this.active.session.notifyScopeLocked();
      return;
    }
    // 切作用域先于建面板:工厂要用 registry.peek 内嵌首帧服务列表、用 pinnedFile 内嵌 boot
    // 的来源标识,二者都必须是切换后的状态,否则首帧就是过期的。
    const scopeChanged = prefill?.protoFile
      ? this.deps.registry.scopeToProtoFile(prefill.protoFile, this.deps.getConfig().protoDir)
      : false;
    if (scopeChanged) {
      this.deps.onScopeChanged?.(this.deps.registry.pinnedFile);
    }
    if (!this.active) {
      const panel = this.factory();
      const session = new WorkbenchSession(this.deps);
      session.attach(panel.host);
      panel.host.onDispose(() => {
        this.active = null;
      });
      this.active = { panel, session };
    }
    this.active.panel.reveal();
    if (prefill) {
      const session = this.active.session;
      // 冷启动既不推 scope 也不重载:webview 尚未 ready(此时 postMessage 会丢),
      // boot.scopedFile 已内嵌来源标识,首次 loadAndSend 自然就是收窄后的列表。
      if (scopeChanged && session.isReady) {
        session.pushScope();
        void session.reload();
      }
      session.prefill(prefill.service, prefill.method, scopeChanged);
    } else {
      // 0.3.88:命令直接打开工作台(无跳转目标):让搜索框自动聚焦,免用户再点一次。
      this.active.session.focusSearch();
    }
  }

  /** proto watcher 的热更新入口(替代旧 SSE proto-reload)。面板关闭时也要清缓存——否则关闭期间改了 proto,重开会渲染过期服务列表。 */
  async reload(): Promise<void> {
    this.deps.registry.invalidate();
    if (this.active) {
      await this.active.session.reload();
    }
  }

  /** runner.* 配置改动入口(0.3.70):面板开着就推 config;protoDir/excludes 变动由调用方另行 reload。 */
  pushConfig(): void {
    this.active?.session.notifyConfigChanged();
  }

  /** 环境文件变更入口(0.3.78)。 */
  pushEnvironments(): void {
    this.active?.session.pushEnvironments();
  }
}

/** 真实 Webview 面板工厂:retainContextWhenHidden 保住表单与结果状态,CSP nonce 每面板随机。 */
export function createVscodePanelFactory(
  extensionUri: vscode.Uri,
  deps: WorkbenchPanelDeps,
): WorkbenchPanelFactory {
  return () => {
    const mediaRoot = vscode.Uri.joinPath(extensionUri, 'media', 'runner');
    // 0.3.70:protoDir 一致时内嵌已缓存的服务列表,重开面板首帧不再闪 loading
    const cfg = deps.getConfig();
    const panel = vscode.window.createWebviewPanel(
      'protoUtils.rpcRunner',
      vscode.l10n.t('RPC Workbench'),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [mediaRoot],
      },
    );
    panel.webview.html = renderWorkbenchHtml({
      cspSource: panel.webview.cspSource,
      nonce: generateNonce(),
      stylesUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'runner.css')).toString(),
      runnerScriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'runner.js')).toString(),
      formMappingScriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'formMapping.js')).toString(),
      resultTreeScriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'resultTree.js')).toString(),
      placeholderScriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'placeholder.js')).toString(),
      alpineScriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'alpine.min.js')).toString(),
      server: cfg.server,
      protoDir: cfg.protoDir,
      // 0.3.86:作用域文件内嵌进 boot,重建面板首帧就带来源标识(不等 host 补推 scope)
      scopedFile: deps.registry.pinnedFile,
      metadataDefault: cfg.metadata,
      initialServices: deps.registry.peek(cfg.protoDir) ?? undefined,
    });
    return {
      host: {
        postMessage: (message: WorkbenchToWebview) => {
          void panel.webview.postMessage(message);
        },
        onMessage: (listener: (message: unknown) => void) => {
          panel.webview.onDidReceiveMessage(listener);
        },
        onDispose: (listener: () => void) => {
          panel.onDidDispose(listener);
        },
      },
      reveal: () => {
        panel.reveal();
      },
    };
  };
}
