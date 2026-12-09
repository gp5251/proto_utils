import JSON5 from 'json5';
import type { CallRunner, CallResultPayload } from './callHandler';
import type { SerializedService, ServiceRegistry } from './serviceRegistry';
import type { MetadataEntry } from './config';
import { DEFAULT_SEQ_STREAM_CHUNK_LIMIT } from './config';
import { pushBounded } from './utils/resultTree';
import type { Sequence, SequenceStep } from './sequenceStore';
import { resolveDeep, resolveVars, PlaceholderError } from './utils/placeholder';
import { AssertionResult, evaluateAssertions } from './assertions';

/**
 * 调用序列编排引擎(0.3.59,ADR-0012)。宿主侧,UI 无关:依序跑 steps,
 * 每步先用占位符解析入参(引用前序步输出)再复用 CallRunner 发起;
 * 首个失败步即中止整条;服务端流步骤双通道推进(自然结束或手动结束都算成功并继续);
 * 运行前用 registry 整体校验所有步方法存在,任一失效则不启动。
 * 通过 onEvent 逐步发事件,由 Session 翻译成 webview 消息(阶段 4)。
 */

/** 运行前校验命中不到的步。 */
export interface MissingStep {
  index: number;
  service: string;
  method: string;
}

export type SequenceEvent =
  /** 运行前整体校验失败:列出失效步,序列不启动。 */
  | { type: 'validationFailed'; missing: MissingStep[] }
  /** 某步开始:values 为占位符已解析的实际入参(供报告展示"发出的请求");maxMessages 为流步骤生效上限(0.3.64,报告区据此有界)。 */
  | { type: 'stepStart'; index: number; service: string; method: string; responseStream: boolean; values: Record<string, unknown>; maxMessages: number }
  /** 流步骤实时 chunk。 */
  | { type: 'stepChunk'; index: number; data: unknown }
  /** 一元步骤结果(成功或 gRPC 错误都在 payload.result 里)。 */
  | { type: 'stepUnaryResult'; index: number; payload: CallResultPayload }
  /** 流步骤收尾:ok=自然/手动结束,fail=流出错。 */
  | { type: 'stepStreamEnd'; index: number; ok: boolean; error?: string; chunkCount: number; durationMs: number }
  /** 发起前就失败(占位符取空/JSON 非法/意外抛错)。 */
  | { type: 'stepFailed'; index: number; error: string }
  /** 0.3.78 步骤断言结果(步成功且配了断言才发);任一 ok=false 即中止。 */
  | { type: 'stepAssertions'; index: number; results: AssertionResult[] }
  /** 0.3.91 运行前配置/首载抛错:可见通知 + aborted,避免缺 end 致 webview seqRunning 永真。 */
  | { type: 'runError'; message: string }
  /** 整条结束:completed=全成功,aborted=某步失败中止,stopped=用户停止。quiet=前端不再弹结束通知(具体原因已由前一个事件给出)。 */
  | { type: 'end'; status: 'completed' | 'aborted' | 'stopped'; quiet?: boolean };

export interface SequenceRunnerDeps {
  runner: CallRunner;
  registry: Pick<ServiceRegistry, 'load'>;
  /** 现读配置:protoDir 供运行前校验,metadata 作全局底(步级覆盖在其上合并);vars 为激活环境变量(0.3.78)。 */
  getConfig(): { protoDir: string; metadata: MetadataEntry[]; vars?: Record<string, string> };
  onEvent(event: SequenceEvent): void;
}

/** 服务/方法命中:与 GrpcCallRunner.findMethod 同规则(裸名或全限定名)。 */
function methodExists(services: SerializedService[], service: string, method: string): boolean {
  const svc = services.find((s) => s.name === service || s.fullName === service);
  return Boolean(svc?.methods.some((m) => m.name === method));
}

/** 0.3.64 步级 metadata 按 key 合并于全局之上:同 key 步级覆盖,异 key 追加(全局顺序保持,步级新增接尾)。 */
function mergeMetadata(global: MetadataEntry[], override?: MetadataEntry[]): MetadataEntry[] {
  if (!override || override.length === 0) return global;
  const out = global.map((g) => {
    const hit = override.find((o) => o.key === g.key);
    return hit ? { key: g.key, value: hit.value } : g;
  });
  for (const o of override) {
    if (!global.some((g) => g.key === o.key)) out.push(o);
  }
  return out;
}

/** 流步骤接收上限:步级 maxMessages 优先,缺省 100,0 = 不限(0.3.64 起,0.3.65 默认改 100)。 */
function stepMaxMessages(step: SequenceStep): number {
  return step.maxMessages ?? DEFAULT_SEQ_STREAM_CHUNK_LIMIT;
}

/**
 * 把一步的入参快照解析为喂给 CallRunner 的 values 记录:
 * - json 模式:JSON5 解析 jsonText → resolveDeep(占位符替换)。
 * - form 模式:直接 resolveDeep(values)。
 * 解析失败(JSON 非法/占位符取空)抛错,由 run 循环捕获为该步失败。
 */
function resolveStepValues(
  step: SequenceStep,
  outputs: Record<number, unknown>,
  index: number,
  vars: Record<string, string>,
): Record<string, unknown> {
  // 0.3.78 环境变量先替换,剩下的 {{...}} 才按 stepN 引用解析
  if (step.mode === 'json') {
    const text = (step.jsonText ?? '').trim();
    const parsed: unknown = text === '' ? {} : JSON5.parse(text);
    const resolved = resolveDeep(resolveVars(parsed, vars), outputs, index);
    if (resolved === null || typeof resolved !== 'object' || Array.isArray(resolved)) {
      throw new PlaceholderError('JSON 入参顶层必须是对象', '', '顶层非对象');
    }
    return resolved as Record<string, unknown>;
  }
  const resolved = resolveDeep(resolveVars(step.values ?? {}, vars), outputs, index);
  return (resolved ?? {}) as Record<string, unknown>;
}

export class SequenceRunner {
  private stopped = false;
  private outputs: Record<number, unknown> = {};
  /** 各步耗时(0.3.78,断言 durationMs 取值用);不进 outputs,占位符取值形态不变 */
  private durations: Record<number, number> = {};
  /**
   * 进行中的流步骤句柄。endNow = 手动结束:立即把该步判成功并推进,
   * 不等传输层取消回执(真实 grpc 取消后 onEnd/onError 是否到达不可靠,
   * 被动等待会让该步 Promise 永不 resolve,表现为“接收中”卡死)。
   */
  private activeStream: { cancel(): void; endNow(): void } | null = null;

  constructor(private readonly deps: SequenceRunnerDeps) {}

  /** 用户停止整条序列:当前流步骤立即收尾,后续丢弃。 */
  stop(): void {
    this.stopped = true;
    this.activeStream?.endNow();
  }

  /** 手动结束当前流步骤(双通道推进):立即判成功并继续下一步,同时取消底层流。 */
  endCurrentStream(): void {
    this.activeStream?.endNow();
  }

  async run(seq: Sequence): Promise<void> {
    this.stopped = false;
    this.outputs = {};
    this.durations = {};
    this.activeStream = null;
    // 运行前整体校验:任一步方法失效则不启动(ADR/共识:跑一半才发现死方法太浪费)
    // 0.3.91(H1):配置现读与首载纳入 try——此前 await load 在 try 外,抛错即 reject,
    // 调用方无 catch 且无 end 事件,webview seqRunning 永真、运行/停止永久失效。
    let cfg: ReturnType<SequenceRunnerDeps['getConfig']>;
    let vars: Record<string, string>;
    try {
      cfg = this.deps.getConfig();
      vars = cfg.vars ?? {};
      const { services } = await this.deps.registry.load(cfg.protoDir);
      const missing: MissingStep[] = [];
      seq.steps.forEach((step, i) => {
        if (!methodExists(services, step.service, step.method)) {
          missing.push({ index: i, service: step.service, method: step.method });
        }
      });
      if (missing.length > 0) {
        this.deps.onEvent({ type: 'validationFailed', missing });
        // quiet:失效步清单已由 validationFailed 弹给用户,前端不得再用笼统的「序列已中止」覆盖
        this.deps.onEvent({ type: 'end', status: 'aborted', quiet: true });
        return;
      }
    } catch (err) {
      this.deps.onEvent({ type: 'runError', message: err instanceof Error ? err.message : String(err) });
      // quiet:具体报错文本已由 runError 弹给用户
      this.deps.onEvent({ type: 'end', status: 'aborted', quiet: true });
      return;
    }

    for (let i = 0; i < seq.steps.length; i++) {
      if (this.stopped) break;
      const step = seq.steps[i];

      // 0.3.96(P0-4):运行中 proto 变更(方法被删/改名)时不再盲发请求——每步重校验一次。
      // registry.load 自带缓存,仅在 invalidate 之后才会重解析一次,热路径无额外开销。
      try {
        const { services } = await this.deps.registry.load(cfg.protoDir);
        if (!methodExists(services, step.service, step.method)) {
          this.deps.onEvent({
            type: 'stepFailed',
            index: i,
            error: `Method "${step.method}" no longer exists on service "${step.service}" — the proto files changed while the sequence was running`,
          });
          this.deps.onEvent({ type: 'end', status: 'aborted' });
          return;
        }
      } catch (err) {
        this.deps.onEvent({ type: 'stepFailed', index: i, error: errText(err) });
        this.deps.onEvent({ type: 'end', status: 'aborted' });
        return;
      }

      let values: Record<string, unknown>;
      try {
        values = resolveStepValues(step, this.outputs, i, vars);
      } catch (err) {
        this.deps.onEvent({ type: 'stepFailed', index: i, error: errText(err) });
        this.deps.onEvent({ type: 'end', status: 'aborted' });
        return;
      }

      this.deps.onEvent({
        type: 'stepStart',
        index: i,
        service: step.service,
        method: step.method,
        responseStream: step.responseStream,
        values,
        maxMessages: stepMaxMessages(step),
      });

      // 0.3.64 步级 metadata 覆盖全局(按 key 合并,步级优先)
      const stepMeta = resolveVars(mergeMetadata(cfg.metadata, step.metadata), vars) as MetadataEntry[];
      const ok = step.responseStream
        ? await this.runStreamStep(i, step, values, stepMeta)
        : await this.runUnaryStep(i, step, values, stepMeta);

      if (!ok) {
        this.deps.onEvent({ type: 'end', status: 'aborted' });
        return;
      }
      if (step.assertions?.length) {
        const results = evaluateAssertions(step.assertions, this.outputs[i], this.durations[i] ?? 0, this.outputs, i, vars);
        this.deps.onEvent({ type: 'stepAssertions', index: i, results });
        if (results.some((r) => !r.ok)) {
          this.deps.onEvent({ type: 'end', status: 'aborted' });
          return;
        }
      }
      if (this.stopped) break;
    }

    this.deps.onEvent({ type: 'end', status: this.stopped ? 'stopped' : 'completed' });
  }

  /** 一元步:成功记 outputs[i]={data};gRPC 错误或抛错都判失败(返回 false 触发中止)。 */
  private async runUnaryStep(
    index: number,
    step: SequenceStep,
    values: Record<string, unknown>,
    metadata: MetadataEntry[],
  ): Promise<boolean> {
    try {
      const payload = await this.deps.runner.callUnary(step.service, step.method, values, metadata);
      this.deps.onEvent({ type: 'stepUnaryResult', index, payload });
      if (payload.result.status === 'ok') {
        this.outputs[index] = { data: payload.result.data };
        this.durations[index] = payload.result.durationMs;
        return true;
      }
      return false;
    } catch (err) {
      this.deps.onEvent({ type: 'stepFailed', index, error: errText(err) });
      return false;
    }
  }

  /**
   * 流步骤:双通道推进——自然 onEnd 或手动 cancel(onError CANCELLED)都算成功并继续;
   * 非手动的 onError 判失败中止。成功记 outputs[index]={chunks:[{data}...]}。
   */
  private runStreamStep(
    index: number,
    step: SequenceStep,
    values: Record<string, unknown>,
    metadata: MetadataEntry[],
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      // 0.3.64 上限即接收上限:步级 maxMessages 优先(缺省 100,0=不限);收满自动结束该流步骤(成功)并推进
      const limit = stepMaxMessages(step);
      let chunks: unknown[] = [];
      let dropped = 0;
      const startedAt = Date.now();
      let settled = false;
      let manual = false;
      let handle: { cancel(): void } | null = null;

      const finish = (ok: boolean, error?: string): void => {
        if (settled) return;
        settled = true;
        this.activeStream = null;
        this.durations[index] = Date.now() - startedAt;
        if (ok) {
          this.outputs[index] = { chunks: chunks.map((data) => ({ data })), dropped, count: chunks.length + dropped };
        }
        this.deps.onEvent({
          type: 'stepStreamEnd',
          index,
          ok,
          error,
          chunkCount: chunks.length + dropped,
          durationMs: Date.now() - startedAt,
        });
        resolve(ok);
      };

      try {
        handle = this.deps.runner.callServerStream(
          step.service,
          step.method,
          values,
          {
            onData: (data: unknown) => {
              // 手动结束/停止后底层流残留数据不再上报:避免收尾后报告区继续 churn 观感“没停”(0.3.62)
              if (settled) return;
              const r = pushBounded(chunks, data, limit);
              chunks = r.items;
              dropped += r.dropped;
              this.deps.onEvent({ type: 'stepChunk', index, data });
              // 0.3.63 收满即停:自动结束该流步骤(成功)并推进,取消底层流;后续残留由 settled 守卫忽略
              if (limit > 0 && chunks.length >= limit) {
                manual = true;
                handle?.cancel();
                finish(true);
              }
            },
            onError: (message: string) => {
              // 手动结束常以 CANCELLED 错误收场:视作成功推进,不算失败
              if (manual) finish(true);
              else finish(false, message);
            },
            onEnd: () => finish(true),
          },
          metadata,
        );
        this.activeStream = {
          cancel: () => {
            manual = true;
            handle?.cancel();
          },
          // 手动结束是用户决定:立即 finish(true) 推进;传输层后续事件由 settled 守卫忽略
          endNow: () => {
            manual = true;
            handle?.cancel();
            finish(true);
          },
        };
        // run 期间可能已 stop:句柄一挂上就补收尾
        if (this.stopped) this.activeStream.endNow();
      } catch (err) {
        finish(false, errText(err));
      }
    });
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
