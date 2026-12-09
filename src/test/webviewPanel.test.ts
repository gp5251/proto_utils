import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import {
  WorkbenchSession,
  WorkbenchHost,
  WorkbenchToWebview,
  WorkbenchPanelManager,
  type WorkbenchPanelDeps,
} from '../runner/webviewPanel';
import { CallRunner, CallResultPayload } from '../runner/callHandler';
import { ServicesPayload } from '../runner/serviceRegistry';
import { StreamHandlers } from '../runner/core/types';
import type { SequenceStore, Sequence } from '../runner/sequenceStore';

/** vscode 走 scripts/vscodeStub.ts 替身:宿主原生通知记录在此(与 codeGenCommand.test.ts 同法)。 */
const { stubMessages } = vscode as unknown as {
  stubMessages: { kind: 'error' | 'info' | 'warning'; message: string; items: string[] }[];
};

/** 记录出站消息、可模拟入站消息与销毁事件的 fake host */
function makeHost() {
  const posted: WorkbenchToWebview[] = [];
  const listeners: Array<(message: unknown) => void> = [];
  const disposeListeners: Array<() => void> = [];
  const host: WorkbenchHost = {
    postMessage: (m) => posted.push(m),
    onMessage: (l) => listeners.push(l),
    onDispose: (l) => disposeListeners.push(l),
  };
  return {
    host,
    posted,
    emit: (m: unknown) => listeners.forEach((l) => l(m)),
    dispose: () => disposeListeners.forEach((l) => l()),
  };
}

/** 等一个微任务回合,让 dispatch 里的 async 链跑完 */
function nextTick(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  process.nextTick(resolve);
  return promise;
}

/** 探测是 fire-and-forget 旁路,与 load 主链无时序约定:轮询等目标消息落定(有界防挂死) */
async function untilPosted(posted: WorkbenchToWebview[], type: string): Promise<WorkbenchToWebview | undefined> {
  for (let i = 0; i < 50; i++) {
    const hit = posted.find((m) => m.type === type);
    if (hit) {
      return hit;
    }
    await new Promise((r) => setImmediate(r));
  }
  return undefined;
}

const SERVICES: ServicesPayload = [{ name: 'Greeter', fullName: 'c.Greeter', methods: [] }];

function makeDeps(overrides: {
  loadResult?: { services: ServicesPayload; errors: string[] };
  loadError?: Error;
  runner?: Partial<CallRunner>;
  onLoadSettled?: () => void;
  probeConnection?: () => Promise<boolean>;
  store?: SequenceStore;
  persistServer?: (server: string) => void;
  onScopeChanged?: (file: string | null) => void;
} = {}) {
  const state = {
    invalidated: 0,
    protoDir: 'D:/protos',
    /** getConfig 现读的 metadata(P0-6:config 消息须带上) */
    metadata: [] as Array<{ key: string; value: string }>,
    /** scopeToProtoFile 调用记录(0.3.86):断言 reveal 把 CodeLens 的文件路径与当前 protoDir 一起交给 registry */
    scoped: [] as Array<{ file: string; dir: string }>,
    /** scopeToProtoFile 的返回值:作用域是否变化 */
    scopeResult: false,
    /** unpin 调用次数与返回值(顶栏来源标识的清除入口) */
    unpins: 0,
    unpinResult: false,
    /** registry.pinnedFile:当前作用域文件,决定推给 webview 的 scope 消息内容 */
    pinnedFile: null as string | null,
  };
  const deps = {
    registry: {
      load: async (_protoDir: string) => {
        if (overrides.loadError) throw overrides.loadError;
        return overrides.loadResult ?? { services: SERVICES, errors: [] };
      },
      invalidate: () => {
        state.invalidated++;
      },
      peek: (_protoDir: string) => null as ServicesPayload | null,
      scopeToProtoFile: (file: string, dir: string) => {
        state.scoped.push({ file, dir });
        return state.scopeResult;
      },
      unpin: () => {
        state.unpins++;
        return state.unpinResult;
      },
      get pinnedFile() {
        return state.pinnedFile;
      },
    },
    runner: {
      callUnary: async () => {
        throw new Error('not stubbed');
      },
      callServerStream: () => {
        throw new Error('not stubbed');
      },
      ...overrides.runner,
    } as CallRunner,
    getConfig: () => ({ server: 'localhost:50051', protoDir: state.protoDir, metadata: state.metadata }),
    ...(overrides.onLoadSettled ? { onLoadSettled: overrides.onLoadSettled } : {}),
    ...(overrides.probeConnection ? { probeConnection: overrides.probeConnection } : {}),
    ...(overrides.store ? { store: overrides.store } : {}),
    ...(overrides.persistServer ? { persistServer: overrides.persistServer } : {}),
    ...(overrides.onScopeChanged ? { onScopeChanged: overrides.onScopeChanged } : {}),
  };
  return { deps, state };
}

/** 内存 fake store:仅实现 Session 用到的 list/get/save/delete。 */
function fakeStore(initial: Sequence[] = []): { store: SequenceStore; data: Sequence[] } {
  const data = initial.slice();
  const store = {
    async list() {
      return data.slice();
    },
    async get(name: string) {
      return data.find((s) => s.name === name) ?? null;
    },
    async save(seq: Sequence) {
      const i = data.findIndex((s) => s.name === seq.name);
      if (i >= 0) data[i] = seq;
      else data.push(seq);
    },
    async delete(name: string) {
      const i = data.findIndex((s) => s.name === name);
      if (i < 0) return false;
      data.splice(i, 1);
      return true;
    },
  } as unknown as SequenceStore;
  return { store, data };
}

test('缓存热时跳过 loading 推送(0.3.70):面板已内嵌服务,首帧不再闪加载卡', async () => {
  const { host, posted, emit } = makeHost();
  const { deps } = makeDeps();
  deps.registry.peek = () => SERVICES; // 缓存热:面板创建时内嵌了同一份
  const session = new WorkbenchSession(deps);
  session.attach(host);

  emit({ type: 'ready' });
  await nextTick();
  assert.ok(!posted.some((m) => m.type === 'loading'), '缓存热不得推 loading(首帧闪加载卡)');
  assert.ok(posted.some((m) => m.type === 'services'), 'services 照常推送');
});

test('ready → loading 后推 services;protoDir 来自 getConfig', async () => {  const { host, posted, emit } = makeHost();
  const { deps } = makeDeps();
  let seenDir = '';
  const originalLoad = deps.registry.load;
  deps.registry.load = async (dir: string) => {
    seenDir = dir;
    return originalLoad(dir);
  };
  new WorkbenchSession(deps).attach(host);
  emit({ type: 'ready' });
  await nextTick();

  assert.deepEqual(seenDir, 'D:/protos');
  assert.deepEqual(posted.map((m) => m.type), ['loading', 'services']);
  assert.equal((posted[1] as { payload: ServicesPayload }).payload, SERVICES);
});

test('registry 报错 → services 照推 + loadError;load 抛异常 → 仅 loadError', async () => {
  const withErrors = makeHost();
  new WorkbenchSession(makeDeps({ loadResult: { services: [], errors: ['bad.proto: boom'] } }).deps).attach(withErrors.host);
  withErrors.emit({ type: 'ready' });
  await nextTick();
  assert.deepEqual(
    withErrors.posted.map((m) => m.type),
    ['loading', 'services', 'loadError'],
  );

  const throwing = makeHost();
  new WorkbenchSession(makeDeps({ loadError: new Error('parse blew up') }).deps).attach(throwing.host);
  throwing.emit({ type: 'ready' });
  await nextTick();
  assert.deepEqual(
    throwing.posted.map((m) => m.type),
    ['loading', 'loadError'],
  );
});

test('loadError 携带与 errors 对齐的 segments(出错点分段);抛异常路径同约', async () => {
  const errorsCase = makeHost();
  new WorkbenchSession(
    makeDeps({ loadResult: { services: [], errors: ['bad.proto: no such type: demo.v1.MissingReq'] } }).deps,
  ).attach(errorsCase.host);
  errorsCase.emit({ type: 'ready' });
  await nextTick();
  const loadError = errorsCase.posted.find((m) => m.type === 'loadError') as {
    errors: string[];
    segments?: Array<Array<{ text: string; spot?: string }>>;
  };
  assert.ok(loadError.segments, 'errors 路径必须带 segments');
  assert.equal(loadError.segments.length, loadError.errors.length, 'segments 与 errors 逐条对齐');
  const segs = loadError.segments[0];
  assert.equal(segs.map((s) => s.text).join(''), 'bad.proto: no such type: demo.v1.MissingReq', '分段拼回原文');
  assert.ok(
    segs.some((s) => s.spot === 'type' && s.text === 'demo.v1.MissingReq'),
    '缺失类型名标 type 出错点',
  );
  assert.ok(segs.some((s) => s.spot === 'file' && s.text === 'bad.proto'), '文件前缀标 file 出错点');

  const throwCase = makeHost();
  new WorkbenchSession(makeDeps({ loadError: new Error('parse blew up') }).deps).attach(throwCase.host);
  throwCase.emit({ type: 'ready' });
  await nextTick();
  const thrown = throwCase.posted.find((m) => m.type === 'loadError') as { segments?: unknown[][] };
  assert.ok(thrown.segments && thrown.segments.length === 1, 'catch 路径同样带 segments');
});

test('onLoadSettled:成功/部分错误/抛错三种结局各回调一次', async () => {
  const scenarios: Array<{
    loadResult?: { services: ServicesPayload; errors: string[] };
    loadError?: Error;
  }> = [{}, { loadResult: { services: [], errors: ['e1'] } }, { loadError: new Error('boom') }];
  for (const overrides of scenarios) {
    let settled = 0;
    const { host, emit } = makeHost();
    new WorkbenchSession(makeDeps({ ...overrides, onLoadSettled: () => settled++ }).deps).attach(host);
    emit({ type: 'ready' });
    await nextTick();
    assert.equal(settled, 1, '每次 loadAndSend 恰好回调一次');
  }
});

test('未注入 onLoadSettled 时加载照常(可选依赖)', async () => {
  const { host, posted, emit } = makeHost();
  new WorkbenchSession(makeDeps().deps).attach(host);
  emit({ type: 'ready' });
  await nextTick();
  assert.deepEqual(posted.map((m) => m.type), ['loading', 'services']);
});

test('连通性探测(0.3.54):ready/refresh 各探测一次,可达 ok/不可达 fail/抛错 fail', async () => {
  // 可达 → ok;refresh 重探一次
  let probes = 0;
  const okCase = makeHost();
  new WorkbenchSession(makeDeps({ probeConnection: async () => { probes++; return true; } }).deps).attach(okCase.host);
  okCase.emit({ type: 'ready' });
  assert.deepEqual(await untilPosted(okCase.posted, 'connState'), { type: 'connState', state: 'ok' });
  assert.equal(probes, 1);
  okCase.emit({ type: 'refresh' });
  // refresh 的 services 与首发同型,不能靠 untilPosted 区分;直接等探测计数落定
  for (let i = 0; i < 50 && probes < 2; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(probes, 2, 'refresh 必须重探(后端可能刚上下线)');

  // 不可达 → fail(无 reason:只是连不上,发送仍该被拦住)
  const unreachable = makeHost();
  new WorkbenchSession(makeDeps({ probeConnection: async () => false }).deps).attach(unreachable.host);
  unreachable.emit({ type: 'ready' });
  assert.deepEqual(await untilPosted(unreachable.posted, 'connState'), { type: 'connState', state: 'fail' });
});

test('探测抛错(P0-5):connState 带 reason,webview 才拿得到真实 TLS/凭据错误', async () => {
  // 审计 P0-5:probe() 的 catch 把配置错压成 reachable=false,顶栏谎报 "Server unreachable",
  // 且 submitCall/runSequence 在 connState==='fail' 时静默早退 → 真实错误永远不可达。
  const { host, posted, emit } = makeHost();
  new WorkbenchSession(
    makeDeps({
      probeConnection: async () => {
        throw new Error('ENOENT: no such file or directory, open "/etc/tls/client.key"');
      },
    }).deps,
  ).attach(host);
  emit({ type: 'ready' });
  const msg = await untilPosted(posted, 'connState');
  assert.deepEqual(msg, {
    type: 'connState',
    state: 'fail',
    reason: 'ENOENT: no such file or directory, open "/etc/tls/client.key"',
  });
});

test('探测成功或纯不可达时不带 reason(P0-5:reason 只在探测抛错时出现)', async () => {
  const ok = makeHost();
  new WorkbenchSession(makeDeps({ probeConnection: async () => true }).deps).attach(ok.host);
  ok.emit({ type: 'ready' });
  const okMsg = await untilPosted(ok.posted, 'connState');
  assert.deepEqual(okMsg, { type: 'connState', state: 'ok' });
});

test('未注入 probeConnection 时不发 connState(状态点保持未知态)', async () => {
  const { host, posted, emit } = makeHost();
  new WorkbenchSession(makeDeps().deps).attach(host);
  emit({ type: 'ready' });
  await nextTick();
  assert.ok(!posted.some((m) => m.type === 'connState'));
});

test('每 5s 周期复探(0.3.62):fail 与 ok 都持续复探,仅 dispose 停表', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());

  let calls = 0;
  // fail → fail → ok → ok:验证失败重探与可达也周期复探
  const outcomes = [false, false, true, true];
  const probeConnection = async () => outcomes[Math.min(calls++, outcomes.length - 1)];
  const { host, posted, emit } = makeHost();
  new WorkbenchSession(makeDeps({ probeConnection }).deps).attach(host);

  emit({ type: 'ready' });
  assert.deepEqual(await untilPosted(posted, 'connState'), { type: 'connState', state: 'fail' });
  assert.equal(calls, 1);

  // 4.9s 未到点不重探,5s 到点自动重探第二次(仍 fail → 再排一次)
  mock.timers.tick(4900);
  await nextTick();
  assert.equal(calls, 1, '未到 5s 不得提前重探');
  mock.timers.tick(200);
  // tick 内同步发起 probe(calls 已递增),但 send/再排期在 promise 续体——先刷一轮微任务再断言
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 2, '5s 到点必须自动重探');

  // 第三次转 ok
  mock.timers.tick(5000);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 3);
  assert.deepEqual(posted[posted.length - 1], { type: 'connState', state: 'ok' });

  // 可达也周期复探(0.3.62):转 ok 后仍每 5s 继续,不再“恢复即停”
  mock.timers.tick(5000);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 4, '转 ok 后仍须周期复探');
});

test('面板销毁后不再自动重探(dispose 清定时器)', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());

  let calls = 0;
  const { host, emit, dispose } = makeHost();
  new WorkbenchSession(
    makeDeps({
      probeConnection: async () => {
        calls++;
        return false;
      },
    }).deps,
  ).attach(host);
  emit({ type: 'ready' });
  for (let i = 0; i < 50 && calls < 1; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(calls, 1);

  dispose();
  mock.timers.tick(20000);
  await nextTick();
  assert.equal(calls, 1, 'dispose 后不得再重探');
});

test('关闭瞬间探测在途:dispose 后续体不得复活定时器(zombie 心跳守卫)', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());

  let calls = 0;
  const gates: Array<() => void> = [];
  // 可控 gate:探测挂起不返回,制造 in-flight 窗口
  const probeConnection = () => {
    calls++;
    return new Promise<boolean>((resolve) => gates.push(() => resolve(false)));
  };
  const { host, emit, dispose } = makeHost();
  new WorkbenchSession(makeDeps({ probeConnection }).deps).attach(host);
  emit({ type: 'ready' });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, '首次探测已发起且在途');

  dispose(); // 探测未返回时关闭面板
  gates[0](); // 放行在途探测:续体醒来时 session 已销毁
  await new Promise((r) => setImmediate(r));
  mock.timers.tick(20000);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, 'dispose 后不得再排期复探(zombie 心跳)');
});

test('call/callStream 的 metadata 经 sanitize 后透传给 runner(只收 {key,value} 字符串项)', async () => {
  const seen: Array<unknown> = [];
  const runner: Partial<CallRunner> = {
    callUnary: async (_s, _m, _v, metadata) => {
      seen.push(metadata);
      return { result: { status: 'ok' } } as CallResultPayload;
    },
    callServerStream: (_s, _m, _v, _h, metadata) => {
      seen.push(metadata);
      return { cancel: () => undefined };
    },
  };
  const { host, emit } = makeHost();
  new WorkbenchSession(makeDeps({ runner }).deps).attach(host);
  emit({
    type: 'call',
    service: 'c.Greeter',
    method: 'SayHello',
    values: {},
    metadata: [{ key: 'x-token', value: 'abc' }, { key: 1, value: 'x' }, { key: 'no-value' }, 'junk', null],
  });
  await nextTick();
  emit({
    type: 'callStream',
    service: 'c.Greeter',
    method: 'Subscribe',
    values: {},
    metadata: 'not-an-array',
  });
  await nextTick();
  assert.deepEqual(seen, [[{ key: 'x-token', value: 'abc' }], []]);
});

test('call → callResult;runner 抛异常 → error payload', async () => {  const okPayload = { result: { status: 'ok' } } as CallResultPayload;
  const ok = makeHost();
  new WorkbenchSession(makeDeps({ runner: { callUnary: async () => okPayload } }).deps).attach(ok.host);
  ok.emit({ type: 'call', service: 'c.Greeter', method: 'SayHello', values: {} });
  await nextTick();
  assert.equal((ok.posted[0] as { payload: CallResultPayload }).payload, okPayload);

  const failing = makeHost();
  const runner: Partial<CallRunner> = {
    callUnary: async () => {
      throw new Error('connection refused');
    },
  };
  new WorkbenchSession(makeDeps({ runner }).deps).attach(failing.host);
  failing.emit({ type: 'call', service: 'c.Greeter', method: 'SayHello', values: {} });
  await nextTick();
  const payload = (failing.posted[0] as { payload: CallResultPayload }).payload;
  assert.equal(payload.result.status, 'error');
  if (payload.result.status === 'error') assert.equal(payload.result.error, 'connection refused');
});

test('callStream → streamChunk×N → streamEnd;cancelStream 取消并收尾', async () => {
  const { host, posted, emit } = makeHost();
  let handlers: StreamHandlers | null = null;
  let cancelled = 0;
  const runner: Partial<CallRunner> = {
    callServerStream: (_s, _m, _v, h) => {
      handlers = h;
      return { cancel: () => cancelled++ };
    },
  };
  new WorkbenchSession(makeDeps({ runner }).deps).attach(host);

  emit({ type: 'callStream', service: 'c.Greeter', method: 'Subscribe', values: {} });
  assert.ok(handlers);
  // handlers 在回调里赋值,TS 跟踪不到;assert.ok 是运行时守卫,cast 只为过编译
  const streamHandlers = handlers as StreamHandlers;
  streamHandlers.onData({ nums: [1] });
  streamHandlers.onData({ nums: [2] });
  streamHandlers.onEnd(12);

  assert.deepEqual(
    posted.map((m) => m.type),
    ['streamChunk', 'streamChunk', 'streamEnd'],
  );
  assert.equal((posted[2] as { durationMs: number }).durationMs, 12);

  // 再开一条流然后由 webview 取消:cancel 被调、streamEnd 收尾
  posted.length = 0;
  emit({ type: 'callStream', service: 'c.Greeter', method: 'Subscribe', values: {} });
  emit({ type: 'cancelStream', service: 'c.Greeter', method: 'Subscribe' });
  assert.equal(cancelled, 1);
  assert.deepEqual(posted.map((m) => m.type), ['streamEnd']);
});

test('cancelStream(P1-12):历史记 cancelled 第三态,不得冒充成功', async () => {
  // 审计 P1-12:cancelStream 调 record(true, …) → 历史渲染绿色 ✓,与结果区的 Cancelled 矛盾。
  const { host, posted, emit } = makeHost();
  const added: Array<Record<string, unknown>> = [];
  const runner: Partial<CallRunner> = {
    callServerStream: (_s, _m, _v, h) => {
      handlers = h;
      return { cancel: () => undefined };
    },
  };
  let handlers: StreamHandlers | null = null;
  const { deps } = makeDeps({ runner });
  new WorkbenchSession({
    ...deps,
    history: {
      list: () => [],
      add: async (e: never) => {
        added.push(e as unknown as Record<string, unknown>);
        return [e];
      },
    } as never,
  }).attach(host);

  emit({ type: 'callStream', service: 'c.Greeter', method: 'Subscribe', values: {} });
  assert.ok(handlers);
  emit({ type: 'cancelStream', service: 'c.Greeter', method: 'Subscribe' });
  await nextTick();

  assert.equal(added.length, 1, '取消必须记一条历史');
  assert.equal(added[0].cancelled, true, '取消的流必须带 cancelled 标记');
  assert.equal(added[0].ok, false, '取消不得冒充成功');
});

test('探测乱序(P2-15):过期探测结果不得覆盖新地址的状态点', async () => {
  // 审计 P2-15:probe() 在 await 后无序号校验;连续改地址时旧探测结果可覆盖新地址的状态点,
  // 直到下一个 5s 周期才纠正。
  const resolvers: Array<(v: boolean) => void> = [];
  const { host, posted, emit } = makeHost();
  new WorkbenchSession(
    makeDeps({ probeConnection: () => new Promise<boolean>((r) => resolvers.push(r)) }).deps,
  ).attach(host);

  emit({ type: 'ready' });
  await untilPosted(posted, 'services');
  emit({ type: 'refresh' });
  for (let i = 0; i < 50 && resolvers.length < 2; i++) await new Promise((r) => setImmediate(r));
  assert.equal(resolvers.length, 2, '应有两个在途探测(ready + refresh)');

  resolvers[1](true); // 新地址的探测先回来
  await nextTick();
  resolvers[0](false); // 旧地址的探测后到——必须丢弃
  await nextTick();

  const states = posted.filter((m) => m.type === 'connState');
  assert.deepEqual(states.map((s) => (s as { state: string }).state), ['ok'], '过期探测结果必须丢弃');
});

test('runSequence 非法 payload(P2-16):必须补 end 复位 webview 的 seqRunning', async () => {
  // 审计 P2-16:非法 payload 只发 sequenceStoreError 就 return,而 webview 在 postMessage 前
  // 已置 seqRunning = true → 运行/停止按钮永久禁用。
  const { host, posted, emit } = makeHost();
  new WorkbenchSession(makeDeps().deps).attach(host);
  emit({ type: 'ready' });
  await nextTick();
  posted.length = 0;

  emit({ type: 'runSequence', sequence: { name: '', steps: 'not-an-array' } });
  await nextTick();

  assert.ok(posted.some((m) => m.type === 'sequenceStoreError'), '必须给可见提示');
  const events = seqEvents(posted);
  assert.deepEqual(events.map((e) => e.type), ['end'], '必须补一个结束事件复位 seqRunning');
  assert.equal((events[0] as { status?: string }).status, 'aborted');
  // 具体原因已由 sequenceStoreError 给出,end 不得再用笼统通知覆盖它(P0-1 约定)
  assert.equal((events[0] as { quiet?: boolean }).quiet, true);
});

test('dispose(P2-17):先断开 host 再停序列,不得向已销毁的 webview 发消息', async () => {
  // 审计 P2-17:dispose() 先 activeSequence.stop() 再 host = null,而 endNow() 同步触发 onEvent,
  // 会向已销毁的 webview postMessage。
  const { host, posted, emit, dispose } = makeHost();
  let handlers: StreamHandlers | null = null;
  const runner: Partial<CallRunner> = {
    callServerStream: (_s, _m, _v, h) => {
      handlers = h;
      return { cancel: () => undefined };
    },
  };
  new WorkbenchSession(makeDeps({ runner, loadResult: { services: SEQ_SERVICES, errors: [] } }).deps).attach(host);
  emit({ type: 'ready' });
  await nextTick();
  emit({
    type: 'runSequence',
    sequence: { name: 's', steps: [{ service: 'Greeter', method: 'Watch', mode: 'form', responseStream: true }] },
  });
  for (let i = 0; i < 100 && handlers === null; i++) await new Promise((r) => setImmediate(r));
  assert.ok(handlers, '流步骤应已启动');
  posted.length = 0;

  dispose();
  await nextTick();
  assert.deepEqual(posted, [], 'dispose 后不得再 postMessage(面板已销毁)');
});

test('setEnvironment 失败(P2-18):Memento 写失败必须有可见通知,不得静默 reject', async () => {
  // 审计 P2-18:void this.dispatch(message) 无 catch;setEnvironment 的 Memento update 可 reject 且 UI 零反馈。
  const { host, posted, emit } = makeHost();
  const { deps } = makeDeps();
  new WorkbenchSession({
    ...deps,
    environments: {
      snapshot: () => ({ names: ['dev'], active: null, variables: {} }),
      setActive: async () => {
        throw new Error('EACCES: memento write denied');
      },
      edit: async () => undefined,
    },
  }).attach(host);
  emit({ type: 'ready' });
  await nextTick();
  posted.length = 0;

  emit({ type: 'setEnvironment', name: 'dev' });
  await nextTick();
  await new Promise((r) => setImmediate(r));

  const err = stubMessages.find((m) => m.kind === 'error');
  assert.ok(err, `环境切换失败必须弹宿主可见通知,实际: ${JSON.stringify(stubMessages)}`);
  assert.match(err.message, /EACCES: memento write denied/, '通知必须带上真实原因');
});

test('callStream: onHeaders/onTrailers 转发为 streamHeaders/streamTrailers 消息', async () => {
  const { host, posted, emit } = makeHost();
  let handlers: StreamHandlers | null = null;
  const runner: Partial<CallRunner> = {
    callServerStream: (_s, _m, _v, h) => {
      handlers = h;
      return { cancel: () => undefined };
    },
  };
  new WorkbenchSession(makeDeps({ runner }).deps).attach(host);

  emit({ type: 'callStream', service: 'c.Greeter', method: 'Subscribe', values: {} });
  assert.ok(handlers);
  const streamHandlers = handlers as StreamHandlers;
  const headers = [{ key: 'x-h', value: '1' }];
  const trailers = [{ key: 'x-t', value: '2' }];
  streamHandlers.onHeaders?.(headers);
  streamHandlers.onData({ nums: [1] });
  streamHandlers.onTrailers?.(trailers);
  streamHandlers.onEnd(9);

  assert.deepEqual(
    posted.map((m) => m.type),
    ['streamHeaders', 'streamChunk', 'streamTrailers', 'streamEnd'],
  );
  assert.equal((posted[0] as { headers: unknown }).headers, headers);
  assert.equal((posted[2] as { trailers: unknown }).trailers, trailers);
});

test('流错误进 callResult;dispose 取消进行中的流', async () => {
  const { host, posted, emit, dispose } = makeHost();
  let handlers: StreamHandlers | null = null;
  let cancelled = 0;
  const runner: Partial<CallRunner> = {
    callServerStream: (_s, _m, _v, h) => {
      handlers = h;
      return { cancel: () => cancelled++ };
    },
  };
  new WorkbenchSession(makeDeps({ runner }).deps).attach(host);

  emit({ type: 'callStream', service: 'c.Greeter', method: 'Watch', values: {} });
  assert.ok(handlers);
  (handlers as StreamHandlers).onError('UNAVAILABLE: gone');
  const payload = (posted[0] as { payload: CallResultPayload }).payload;
  assert.equal(payload.result.status, 'error');
  if (payload.result.status === 'error') assert.match(payload.result.error, /UNAVAILABLE/);

  posted.length = 0;
  emit({ type: 'callStream', service: 'c.Greeter', method: 'Watch', values: {} });
  dispose();
  assert.equal(cancelled, 1);
  assert.equal(posted.length, 0);
});

test('prefill 在 ready 前排队,services 送达后按序冲出;就绪后直发', async () => {
  const { host, posted, emit } = makeHost();
  const session = new WorkbenchSession(makeDeps().deps);
  session.attach(host);

  session.prefill('c.Greeter', 'Subscribe');
  emit({ type: 'ready' });
  await nextTick();
  assert.deepEqual(
    posted.map((m) => m.type),
    ['loading', 'services', 'prefill'],
  );

  session.prefill('c.Greeter', 'SayHello');
  const last = posted[posted.length - 1];
  assert.deepEqual(last, { type: 'prefill', service: 'c.Greeter', method: 'SayHello' });
});

test('watcher reload 期间到达的 prefill 在加载完成后冲出,不滞留', async () => {
  const { host, posted, emit } = makeHost();
  const { deps } = makeDeps();
  const session = new WorkbenchSession(deps);
  session.attach(host);

  emit({ type: 'ready' });
  await nextTick();
  posted.length = 0;

  // proto 变更 → watcher reload 在途(loadInFlight)时点 CodeLens:prefill 排队
  const reloading = session.reload();
  session.prefill('c.Greeter', 'Subscribe');
  await reloading;
  await nextTick();
  assert.deepEqual(
    posted.map((m) => m.type),
    ['loading', 'services', 'prefill'],
    'reload 收尾必须冲出排队 prefill(0.3.70 回归:曾只在 ready/refresh 里 flush,watcher 路径静默丢弃)',
  );
});

test('notifyConfigChanged(0.3.70):runner.* 改动把最新 server/protoDir 推给 webview', () => {
  const { host, posted } = makeHost();
  const { deps, state } = makeDeps();
  const session = new WorkbenchSession(deps);
  session.attach(host);

  session.notifyConfigChanged();
  assert.deepEqual(posted[posted.length - 1], {
    type: 'config',
    server: 'localhost:50051',
    protoDir: state.protoDir,
    metadata: [],
  });

  // 配置现读:改 getConfig 返回值再推,内容跟随
  state.protoDir = 'D:/other-protos';
  session.notifyConfigChanged();
  assert.deepEqual(posted[posted.length - 1], {
    type: 'config',
    server: 'localhost:50051',
    protoDir: 'D:/other-protos',
    metadata: [],
  });
});

test('notifyConfigChanged(P0-6):metadata 随 config 一起下发,webview 才跟得上 runner.metadata 改动', () => {
  // 审计 P0-6:config 消息只带 server/protoDir,改了 runner.metadata 配置后
  // webview 的 boot.metadata 与已初始化的 headers 行全部滞留旧值,下一次调用仍发旧 metadata。
  const { host, posted } = makeHost();
  const { deps, state } = makeDeps();
  const session = new WorkbenchSession(deps);
  session.attach(host);

  state.metadata = [{ key: 'auth', value: 'g' }];
  session.notifyConfigChanged();
  assert.deepEqual(
    (posted[posted.length - 1] as { metadata?: unknown }).metadata,
    [{ key: 'auth', value: 'g' }],
    'config 必须带上当前 metadata',
  );

  // 现读:配置再改再推,内容跟随
  state.metadata = [{ key: 'auth', value: 'g2' }, { key: 'trace', value: 't' }];
  session.notifyConfigChanged();
  assert.deepEqual(
    (posted[posted.length - 1] as { metadata?: unknown }).metadata,
    [{ key: 'auth', value: 'g2' }, { key: 'trace', value: 't' }],
    'metadata 必须现读,不得缓存',
  );
});

test('setServer(0.3.75):trim 后持久化并静默重探;空串/非字符串忽略不脏写', async () => {
  const { host, posted, emit } = makeHost();
  const persisted: string[] = [];
  let probes = 0;
  const { deps } = makeDeps({
    persistServer: (s) => persisted.push(s),
    probeConnection: async () => {
      probes++;
      return true;
    },
  });
  const session = new WorkbenchSession(deps);
  session.attach(host);
  emit({ type: 'ready' });
  await untilPosted(posted, 'connState'); // ready 主链旁路探测收尾
  probes = 0;
  posted.length = 0;

  emit({ type: 'setServer', server: ' 10.0.0.9:9000 ' });
  await untilPosted(posted, 'connState');
  assert.deepEqual(persisted, ['10.0.0.9:9000'], '持久化值须 trim');
  assert.equal(probes, 1, '确认后静默重探一次(状态点跟新地址)');

  // 空串/纯空格/非字符串/缺字段:不持久化不探测
  emit({ type: 'setServer', server: '   ' });
  emit({ type: 'setServer', server: 42 });
  emit({ type: 'setServer' });
  await nextTick();
  assert.deepEqual(persisted, ['10.0.0.9:9000'], '空值不得脏写持久化');
  assert.equal(probes, 1, '空值不得触发探测');
  session.dispose();
});

test('WorkbenchPanelManager.pushConfig(0.3.70):委托当前会话;无面板时空操作不抛', () => {
  const { deps } = makeDeps();
  const manager = new WorkbenchPanelManager(deps, () => {
    const { host } = makeHost();
    return { host, reveal: () => {} };
  });
  manager.pushConfig(); // 无活动面板:不得抛
  manager.reveal();
  manager.pushConfig(); // 有面板:转发到会话(host 记录不到也不抛)
});

test('ServiceRegistry.peek(0.3.70):仅 protoDir 一致时返回缓存,不触发加载', async () => {
  const { ServiceRegistry } = await import('../runner/serviceRegistry');
  const registry = new ServiceRegistry();
  // 未加载过:null
  assert.equal(registry.peek('D:/protos'), null);

  const loaded = await registry.load('D:/protos');
  assert.deepEqual(registry.peek('D:/protos'), loaded.services, '同目录应返回缓存载荷');
  assert.equal(registry.peek('D:/other'), null, '目录不一致不得返回陈旧载荷');

  registry.invalidate();
  assert.equal(registry.peek('D:/protos'), null, 'invalidate 后缓存清空');
});

test('refresh → invalidate 后重载并推 services', async () => {  const { host, posted, emit } = makeHost();
  const { deps, state } = makeDeps();
  new WorkbenchSession(deps).attach(host);
  emit({ type: 'refresh' });
  await nextTick();
  assert.equal(state.invalidated, 1);
  assert.deepEqual(
    posted.map((m) => m.type),
    ['loading', 'services'],
  );
});

test('connProbeIntervalMs=0(0.3.63):关闭周期自动复探,fail 后不再排期', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());

  let calls = 0;
  const { host, emit } = makeHost();
  const { deps } = makeDeps({ probeConnection: async () => { calls++; return false; } });
  const baseGet = deps.getConfig;
  deps.getConfig = () => Object.assign(baseGet(), { connProbeIntervalMs: 0 });
  new WorkbenchSession(deps).attach(host);
  emit({ type: 'ready' });
  for (let i = 0; i < 50 && calls < 1; i++) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, '首探仍应发生');
  mock.timers.tick(20000);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, 'interval=0 不得自动周期复探');
});

test('面板单例:两次 reveal 只建一次,销毁后重建', () => {
  let created = 0;
  let revealed = 0;
  const disposers: Array<() => void> = [];
  const { deps } = makeDeps();
  const manager = new WorkbenchPanelManager(deps, () => {
    created++;
    const { host, dispose } = makeHost();
    disposers.push(dispose);
    return { host, reveal: () => revealed++ };
  });

  manager.reveal();
  manager.reveal();
  assert.equal(created, 1);
  // 每次 manager.reveal 都聚焦现有面板
  assert.equal(revealed, 2);

  // 面板销毁后下次 reveal 重建
  disposers[0]();
  manager.reveal();
  assert.equal(created, 2);

  // prefill 委托给当前会话
  manager.reveal({ service: 'c.Greeter', method: 'SayHello' });
  assert.ok(manager.currentSession);
});

// ---- reveal 带 protoFile(0.3.83 引入,0.3.86 改替换式单文件作用域) ----

/** 建一个捕获 host 的 manager:测试要自己 emit('ready') 并检查出站消息序列。 */
function makeCapturingManager(deps: WorkbenchPanelDeps) {
  let captured: ReturnType<typeof makeHost> | null = null;
  const manager = new WorkbenchPanelManager(deps, () => {
    captured = makeHost();
    return { host: captured.host, reveal: () => {} };
  });
  const host = (): ReturnType<typeof makeHost> => {
    assert.ok(captured, '面板尚未创建');
    return captured;
  };
  return { manager, host };
}

test('reveal 冷启动带 protoFile(0.3.86):先切作用域再建面板,ready 后 prefill 照常冲出', async () => {
  const { deps, state } = makeDeps();
  state.scopeResult = true;
  state.pinnedFile = 'D:/elsewhere/b.proto';
  const { manager, host } = makeCapturingManager(deps);

  manager.reveal({ service: 'out.B', method: 'M2', protoFile: 'D:/elsewhere/b.proto' });
  assert.deepEqual(
    state.scoped,
    [{ file: 'D:/elsewhere/b.proto', dir: 'D:/protos' }],
    'scopeToProtoFile 必须带上当前 protoDir(据此判断文件是否已在扫描范围内)',
  );

  host().emit({ type: 'ready' });
  await nextTick();
  assert.deepEqual(
    host().posted.map((m) => m.type),
    ['loading', 'services', 'prefill'],
    '冷启动不额外推 scope 也不重载:面板 HTML 的 boot 已带作用域,首次 load 就是收窄后的列表',
  );
});

test('reveal 热面板且作用域变化(0.3.86):推 scope + 先重载列表再冲 prefill,不打在旧列表上', async () => {
  const { deps, state } = makeDeps();
  const { manager, host } = makeCapturingManager(deps);

  manager.reveal();
  host().emit({ type: 'ready' });
  await nextTick();
  const posted = host().posted;
  posted.length = 0;

  // 面板已就绪且空闲:此刻直发 prefill 会落在旧服务列表上(webview 报 prefillMiss),
  // 故作用域变化时必须强制排队,等重载后的列表送达再冲出。
  state.scopeResult = true;
  state.pinnedFile = 'D:/elsewhere/b.proto';
  manager.reveal({ service: 'out.B', method: 'M2', protoFile: 'D:/elsewhere/b.proto' });
  await nextTick();

  assert.deepEqual(state.scoped, [{ file: 'D:/elsewhere/b.proto', dir: 'D:/protos' }]);
  assert.deepEqual(
    posted.map((m) => m.type),
    ['scope', 'loading', 'services', 'prefill'],
    '来源标识先行(与列表独立),prefill 必须在新服务列表之后:顺序颠倒等于点了没反应',
  );
  assert.deepEqual(posted[0], { type: 'scope', file: 'D:/elsewhere/b.proto' });
  assert.deepEqual(posted[posted.length - 1], { type: 'prefill', service: 'out.B', method: 'M2' });
});

test('reveal 带 protoFile 但作用域未变(0.3.86):不重载不推 scope,prefill 直发(热路径零开销)', async () => {
  const { deps, state } = makeDeps();
  const { manager, host } = makeCapturingManager(deps);

  manager.reveal();
  host().emit({ type: 'ready' });
  await nextTick();
  const posted = host().posted;
  posted.length = 0;

  // 文件已在 protoDir 内(scopeToProtoFile 返回 false):重复点击不该引发任何重解析
  state.scopeResult = false;
  manager.reveal({ service: 'c.Greeter', method: 'SayHello', protoFile: 'D:/protos/a.proto' });

  assert.deepEqual(state.invalidated, 0, '作用域未变不得失效缓存');
  assert.deepEqual(posted.map((m) => m.type), ['prefill'], '就绪且空闲 → 直发,不触发 scope/loading/services');
});

test('reveal 不带 protoFile(0.3.86):不触碰作用域逻辑,行为与既往一致', async () => {
  const { deps, state } = makeDeps();
  const { manager, host } = makeCapturingManager(deps);

  manager.reveal({ service: 'c.Greeter', method: 'SayHello' });
  assert.deepEqual(state.scoped, [], '无文件路径时不该调 scopeToProtoFile');
  host().emit({ type: 'ready' });
  await nextTick();
  assert.deepEqual(
    host().posted.map((m) => m.type),
    ['loading', 'services', 'prefill'],
  );
});

test('reveal 无 prefill(命令打开,0.3.88):冷启动挂起,ready 后冲出 focusSearch 让搜索框聚焦', async () => {
  const { deps } = makeDeps();
  const { manager, host } = makeCapturingManager(deps);

  manager.reveal();
  assert.deepEqual(host().posted, [], 'webview 未就绪不得直发(postMessage 会丢)');

  host().emit({ type: 'ready' });
  await nextTick();
  assert.deepEqual(
    host().posted.map((m) => m.type),
    ['focusSearch', 'loading', 'services'],
    '聚焦不依赖服务列表,ready 即先冲出',
  );
});

test('reveal 无 prefill(命令打开,0.3.88):热面板再次 reveal 直发 focusSearch', async () => {
  const { deps } = makeDeps();
  const { manager, host } = makeCapturingManager(deps);

  manager.reveal();
  host().emit({ type: 'ready' });
  await nextTick();
  host().posted.length = 0;

  manager.reveal();
  assert.deepEqual(host().posted.map((m) => m.type), ['focusSearch'], '就绪后直发,无需再等 ready');
});

test('reveal 带 prefill(CodeLens 跳方法,0.3.88):不抢焦点,不发 focusSearch', async () => {
  const { deps } = makeDeps();
  const { manager, host } = makeCapturingManager(deps);

  manager.reveal({ service: 'c.Greeter', method: 'SayHello' });
  host().emit({ type: 'ready' });
  await nextTick();
  assert.ok(
    !host().posted.some((m) => m.type === 'focusSearch'),
    'CodeLens 目标是打开具体方法,不该把焦点塞进搜索框',
  );
});

test('clearScope(0.3.86):顶栏清除来源标识 → unpin + 推 scope(null) + 重载回 protoDir 全量', async () => {
  const { deps, state } = makeDeps();
  const { host, posted, emit } = makeHost();
  const session = new WorkbenchSession(deps);
  session.attach(host);

  state.pinnedFile = 'D:/elsewhere/b.proto';
  emit({ type: 'ready' });
  await nextTick();
  posted.length = 0;

  state.unpinResult = true;
  state.pinnedFile = null; // unpin 后 registry 的作用域已空
  emit({ type: 'clearScope' });
  await nextTick();

  assert.equal(state.unpins, 1, '必须调 unpin');
  assert.deepEqual(
    posted.map((m) => m.type),
    ['scope', 'loading', 'services'],
    '标识先消失(scope null),列表随后重载回全量',
  );
  assert.deepEqual(posted[0], { type: 'scope', file: null });
  assert.equal(state.invalidated, 1, '解除作用域必须失效缓存,否则重载仍返回收窄时的载荷');
});

test('reveal 作用域变化时通知精确 watcher 同步当前文件', () => {
  const scopeChanges: Array<string | null> = [];
  const { deps, state } = makeDeps({ onScopeChanged: (file) => scopeChanges.push(file) });
  const { manager } = makeCapturingManager(deps);
  state.scopeResult = true;
  state.pinnedFile = 'D:/elsewhere/b.proto';

  manager.reveal({ service: 'out.B', method: 'M2', protoFile: 'D:/elsewhere/b.proto' });

  assert.deepEqual(scopeChanges, ['D:/elsewhere/b.proto'], '目录外文件必须交给精确 watcher');
});

test('clearScope 后通知精确 watcher 释放来源文件监听', async () => {
  const scopeChanges: Array<string | null> = [];
  const { deps, state } = makeDeps({ onScopeChanged: (file) => scopeChanges.push(file) });
  const { host, emit } = makeHost();
  new WorkbenchSession(deps).attach(host);
  state.unpinResult = true;
  state.pinnedFile = null;

  emit({ type: 'clearScope' });
  await nextTick();

  assert.deepEqual(scopeChanges, [null], '清除来源必须释放目录外文件的精确 watcher');
});

test('clearScope(0.3.86):本来就没钉住 → 不推 scope 不重载(无操作)', async () => {
  const { deps, state } = makeDeps();
  const { host, posted, emit } = makeHost();
  const session = new WorkbenchSession(deps);
  session.attach(host);

  emit({ type: 'ready' });
  await nextTick();
  posted.length = 0;

  state.unpinResult = false;
  emit({ type: 'clearScope' });
  await nextTick();

  assert.equal(state.unpins, 1);
  assert.deepEqual(posted, [], '作用域没变就不该有任何出站消息');
  assert.equal(state.invalidated, 0);
});

test('runSequence(0.3.86):作用域态下拦住启动并给可操作提示,不误报「方法失效」', async () => {
  // 收窄后 registry.load 只返回该文件的服务,序列的运行前整体校验(sequence.ts)会据此
  // 把引用了 protoDir 服务的步骤判成「方法失效」并中止——而那些方法好得很,只是不在这
  // 一个文件里。宁可直接拦住并说清怎么解除,也不能让错误信息说谎。
  const { deps, state } = makeDeps();
  const { host, posted, emit } = makeHost();
  new WorkbenchSession(deps).attach(host);
  emit({ type: 'ready' });
  await nextTick();
  posted.length = 0;

  state.pinnedFile = 'D:/elsewhere/b.proto';
  emit({
    type: 'runSequence',
    sequence: {
      name: 's',
      steps: [{ service: 'Greeter', method: 'SayHello', mode: 'form', values: {}, responseStream: false }],
    },
  });
  await nextTick();

  const notice = posted.find((m) => m.type === 'sequenceStoreError');
  assert.ok(notice, '必须给可见提示,不能静默');
  assert.match((notice as { message: string }).message, /source filter/i, '提示要指向顶栏来源标识');
  assert.match((notice as { message: string }).message, /Show all services/i, '并给出解除动作的名字');
  const events = seqEvents(posted);
  assert.deepEqual(events.map((e) => e.type), ['end'], '不启动引擎,但必须补一个结束事件复位前端 seqRunning');
  assert.equal((events[0] as { status?: string }).status, 'aborted');
  // 0.3.96(P0-1):上一条 sequenceStoreError 已把「怎么解除」说清,end 必须 quiet,
  // 否则 webview 的 seqAborted 通知会把这条可操作提示顶掉。
  assert.equal((events[0] as { quiet?: boolean }).quiet, true, '拦截路径的 end 必须 quiet');
});

test('runSequence(0.3.86):未收窄时照常启动(拦截只作用于作用域态)', async () => {
  const { deps, state } = makeDeps();
  const runner: Partial<CallRunner> = { callUnary: async () => okPayload };
  const { host, posted, emit } = makeHost();
  new WorkbenchSession({ ...deps, runner: { ...deps.runner, ...runner } as CallRunner }).attach(host);
  emit({ type: 'ready' });
  await nextTick();
  posted.length = 0;

  state.pinnedFile = null;
  emit({
    type: 'runSequence',
    sequence: {
      name: 's',
      steps: [{ service: 'Greeter', method: 'SayHello', mode: 'form', values: {}, responseStream: false }],
    },
  });
  await untilSeqEnd(posted);
  assert.ok(posted.some((m) => m.type === 'seqEvent'), '未收窄必须照常跑');
  assert.ok(!posted.some((m) => m.type === 'sequenceStoreError'), '不该有任何拦截提示');
});

test('reveal(序列运行中):锁定当前来源,不切换作用域并给全局可见提示', async () => {
  const gate = Promise.withResolvers<CallResultPayload>();
  const started = Promise.withResolvers<void>();
  const { deps, state } = makeDeps({
    loadResult: { services: SEQ_SERVICES, errors: [] },
    runner: {
      callUnary: () => {
        started.resolve();
        return gate.promise;
      },
    },
  });
  const { manager, host } = makeCapturingManager(deps);
  manager.reveal();
  host().emit({
    type: 'runSequence',
    sequence: {
      name: 's',
      steps: [{ service: 'Greeter', method: 'SayHello', mode: 'form', values: {}, responseStream: false }],
    },
  });
  await started.promise;
  host().posted.length = 0;
  state.scopeResult = true;

  try {
    manager.reveal({ service: 'out.B', method: 'M2', protoFile: 'D:/elsewhere/b.proto' });
    assert.deepEqual(state.scoped, [], '运行中的序列不得被后续 CodeLens 改变解析作用域');
    assert.deepEqual(
      host().posted.map((m) => m.type),
      ['scopeLocked'],
      '不切 scope、不重载、不 prefill;只提示等待完成或先停止',
    );
  } finally {
    gate.resolve(okPayload);
  }
  await untilSeqEnd(host().posted);
});

test('面板关闭后 reload 仍清缓存,重开不渲染过期服务列表', async () => {
  const disposers: Array<() => void> = [];
  const { deps, state } = makeDeps();
  const manager = new WorkbenchPanelManager(deps, () => {
    const { host, dispose } = makeHost();
    disposers.push(dispose);
    return { host, reveal: () => {} };
  });

  manager.reveal();
  disposers[0](); // 关闭面板 → active = null
  assert.equal(manager.currentSession, null);

  // watcher 在面板关闭期间触发:缓存必须失效,否则重开吃到旧 services
  await manager.reload();
  assert.equal(state.invalidated, 1);
});

test('loadAndSend 并发合并:in-flight 期间第二次请求塌缩为一次补跑(0.3.48)', async () => {
  const { host, emit } = makeHost();
  const { deps } = makeDeps();
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  let loadCalls = 0;
  const gates: Array<() => void> = [];
  // 可控 gate:每次 load 卡到手动放行,制造 in-flight 窗口
  deps.registry.load = () => {
    loadCalls++;
    return new Promise<{ services: ServicesPayload; errors: string[] }>((resolve) => {
      gates.push(() => resolve({ services: SERVICES, errors: [] }));
    });
  };
  const session = new WorkbenchSession(deps);
  session.attach(host);

  emit({ type: 'ready' }); // 首次 load,卡在 gates[0]
  await settle();
  emit({ type: 'refresh' }); // in-flight 期间第二次:合并为 reloadQueued,不并发发起
  await settle();
  assert.equal(loadCalls, 1, 'in-flight 期间不得并发第二次 load');

  gates[0](); // 放行首次 → 收尾后补跑一次,卡在 gates[1]
  await settle();
  assert.equal(loadCalls, 2, '当前 load 收尾后补跑恰好一次(多次请求塌缩)');

  gates[1](); // 放行补跑 → 无排队,不再 load
  await settle();
  assert.equal(loadCalls, 2, '无排队请求时不再重复 load');
});

// ---- 调用序列(0.3.59,ADR-0012) ----

const SEQ_SERVICES: ServicesPayload = [
  {
    name: 'Greeter',
    fullName: 'c.Greeter',
    methods: [
      { name: 'SayHello', requestType: 'R', responseType: 'R', requestStream: false, responseStream: false, requestFields: [], responseSchemaRows: [] },
      { name: 'Watch', requestType: 'R', responseType: 'R', requestStream: false, responseStream: true, requestFields: [], responseSchemaRows: [] },
    ],
  },
];

function seqEvents(posted: WorkbenchToWebview[]): Array<{ type: string; [k: string]: unknown }> {
  return posted
    .filter((m) => m.type === 'seqEvent')
    .map((m) => (m as { event: { type: string } }).event as { type: string });
}

async function untilSeqEnd(posted: WorkbenchToWebview[]): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (seqEvents(posted).some((e) => e.type === 'end')) return;
    await new Promise((r) => setImmediate(r));
  }
}

const okPayload = { result: { status: 'ok', data: { ok: true }, durationMs: 1 } } as CallResultPayload;

test('runSequence:一元两步依次跑,seqEvent 逐步转发至 end=completed', async () => {
  const { host, posted, emit } = makeHost();
  const runner: Partial<CallRunner> = { callUnary: async () => okPayload };
  new WorkbenchSession(makeDeps({ runner, loadResult: { services: SEQ_SERVICES, errors: [] } }).deps).attach(host);
  emit({
    type: 'runSequence',
    sequence: {
      name: 's',
      steps: [
        { service: 'Greeter', method: 'SayHello', mode: 'form', values: {}, responseStream: false },
        { service: 'Greeter', method: 'SayHello', mode: 'form', values: {}, responseStream: false },
      ],
    },
  });
  await untilSeqEnd(posted);
  assert.deepEqual(seqEvents(posted).map((e) => e.type), [
    'stepStart', 'stepUnaryResult', 'stepStart', 'stepUnaryResult', 'end',
  ]);
});

test('runSequence:方法失效 → validationFailed + aborted,不发起调用', async () => {
  const { host, posted, emit } = makeHost();
  let called = 0;
  const runner: Partial<CallRunner> = { callUnary: async () => { called++; return okPayload; } };
  new WorkbenchSession(makeDeps({ runner, loadResult: { services: SEQ_SERVICES, errors: [] } }).deps).attach(host);
  emit({
    type: 'runSequence',
    sequence: { name: 's', steps: [{ service: 'Greeter', method: 'Ghost', mode: 'form', responseStream: false }] },
  });
  await untilSeqEnd(posted);
  assert.ok(seqEvents(posted).some((e) => e.type === 'validationFailed'));
  assert.equal(called, 0);
});

test('runSequence:非法序列 → sequenceStoreError,不启动', async () => {
  const { host, posted, emit } = makeHost();
  new WorkbenchSession(makeDeps({ loadResult: { services: SEQ_SERVICES, errors: [] } }).deps).attach(host);
  emit({ type: 'runSequence', sequence: { nope: true } });
  await nextTick();
  assert.ok(posted.some((m) => m.type === 'sequenceStoreError'));
});

test('stopSequence:流步骤进行中停止 → end=stopped', async () => {
  const { host, posted, emit } = makeHost();
  let handlers: StreamHandlers | null = null;
  const runner: Partial<CallRunner> = {
    callServerStream: (_s, _m, _v, h) => {
      handlers = h;
      return { cancel: () => h.onError('CANCELLED') };
    },
  };
  new WorkbenchSession(makeDeps({ runner, loadResult: { services: SEQ_SERVICES, errors: [] } }).deps).attach(host);
  emit({
    type: 'runSequence',
    sequence: { name: 's', steps: [{ service: 'Greeter', method: 'Watch', mode: 'form', responseStream: true }] },
  });
  for (let i = 0; i < 100 && handlers === null; i++) await new Promise((r) => setImmediate(r));
  emit({ type: 'stopSequence' });
  await untilSeqEnd(posted);
  const end = seqEvents(posted).find((e) => e.type === 'end');
  assert.equal(end?.status, 'stopped');
});

test('endSequenceStream:流步骤手动结束 → stepStreamEnd ok 并推进下一步(传输层 cancel 不回事件)', async () => {
  const { host, posted, emit } = makeHost();
  let handlers: StreamHandlers | null = null;
  const runner: Partial<CallRunner> = {
    callUnary: async (s, m) =>
      ({
        service: s, method: m, requestType: 'R', responseType: 'R', fields: [], values: {},
        result: { status: 'ok', data: {}, durationMs: 1 }, resultBody: '{}',
      }) as CallResultPayload,
    callServerStream: (_s, _m, _v, h) => {
      handlers = h;
      return { cancel: () => undefined }; // 故意不回事件,复现真实 grpc 取消无回执
    },
  };
  new WorkbenchSession(makeDeps({ runner, loadResult: { services: SEQ_SERVICES, errors: [] } }).deps).attach(host);
  emit({
    type: 'runSequence',
    sequence: {
      name: 's',
      steps: [
        { service: 'Greeter', method: 'Watch', mode: 'form', responseStream: true },
        { service: 'Greeter', method: 'SayHello', mode: 'form', responseStream: false },
      ],
    },
  });
  for (let i = 0; i < 100 && handlers === null; i++) await new Promise((r) => setImmediate(r));
  assert.ok(handlers, '流步骤应已启动');
  (handlers as StreamHandlers).onData({ n: 1 });

  emit({ type: 'endSequenceStream' });
  await untilSeqEnd(posted);
  const evs = seqEvents(posted);
  const se = evs.find((e) => e.type === 'stepStreamEnd');
  assert.ok(se && se.ok === true, '手动结束应报 stepStreamEnd ok');
  assert.ok(evs.some((e) => e.type === 'stepStart' && (e.index as number) === 1), '应推进到下一步');
  assert.equal(evs[evs.length - 1].type, 'end');
  assert.equal(evs[evs.length - 1].status, 'completed');
});

test('watcher reload(P0-4):序列运行中只失效缓存不重载列表,序列结束后补跑一次', async () => {
  // 审计 P0-4:运行中保存 proto → invalidate + session.reload() 把服务列表换掉,
  // 运行中步骤的 method 变 null、步骤 tab 冒出 "Method not found",且报错不提 proto 变了。
  const { host, posted, emit } = makeHost();
  let handlers: StreamHandlers | null = null;
  const runner: Partial<CallRunner> = {
    callUnary: async (s, m) =>
      ({
        service: s, method: m, requestType: 'R', responseType: 'R', fields: [], values: {},
        result: { status: 'ok', data: {}, durationMs: 1 }, resultBody: '{}',
      }) as CallResultPayload,
    callServerStream: (_s, _m, _v, h) => {
      handlers = h;
      return { cancel: () => undefined };
    },
  };
  const { deps, state } = makeDeps({ runner, loadResult: { services: SEQ_SERVICES, errors: [] } });
  const session = new WorkbenchSession(deps);
  session.attach(host);
  emit({ type: 'ready' });
  await nextTick();
  posted.length = 0;

  emit({
    type: 'runSequence',
    sequence: {
      name: 's',
      steps: [{ service: 'Greeter', method: 'Watch', mode: 'form', responseStream: true }],
    },
  });
  for (let i = 0; i < 100 && handlers === null; i++) await new Promise((r) => setImmediate(r));
  assert.ok(handlers, '流步骤应已启动');
  posted.length = 0;

  // 运行中 proto 变更:缓存必须失效,但服务列表不得换掉
  await session.reload();

  assert.equal(state.invalidated, 1, '缓存必须失效(proto 已变)');
  assert.deepEqual(
    posted.filter((m) => m.type === 'services' || m.type === 'loading'),
    [],
    '运行中不得重载/替换服务列表',
  );

  // 序列结束后补跑一次,列表跟上最新 proto
  (handlers as StreamHandlers).onEnd(3);
  await untilSeqEnd(posted);
  await untilPosted(posted, 'services');
  assert.ok(posted.some((m) => m.type === 'services'), '序列收尾后必须补跑一次重载');
});

test('listSequences/saveSequence/deleteSequence/loadSequence 走 store', async () => {  const { host, posted, emit } = makeHost();
  const { store, data } = fakeStore();
  new WorkbenchSession(makeDeps({ store }).deps).attach(host);

  emit({ type: 'listSequences' });
  await nextTick();
  assert.deepEqual((posted.find((m) => m.type === 'sequences') as { list: Sequence[] }).list, []);

  const seq: Sequence = { name: 'flow', steps: [{ service: 'Greeter', method: 'SayHello', mode: 'form', responseStream: false }] };
  emit({ type: 'saveSequence', sequence: seq }); // 新名:无需确认
  await nextTick();
  assert.equal(data.length, 1, '已落库');

  posted.length = 0;
  emit({ type: 'loadSequence', name: 'flow' });
  await nextTick();
  assert.deepEqual((posted.find((m) => m.type === 'sequenceLoaded') as { sequence: Sequence }).sequence?.name, 'flow');

  posted.length = 0;
  // 0.3.72 起删除走宿主侧确认:注入「用户点了确认」
  process.env.PROTO_UTILS_STUB_CONFIRM = '1';
  try {
    emit({ type: 'deleteSequence', name: 'flow' });
    await nextTick();
  } finally {
    delete process.env.PROTO_UTILS_STUB_CONFIRM;
  }
  assert.equal(data.length, 0);
});

// ---- 序列删除/覆盖的宿主侧确认(0.3.72:webview confirm() 沙箱被禁,改宿主原生对话框) ----

/** 注入/清除「用户在原生确认对话框点了第一项」的测试开关(vscodeStub 经 env 读取)。 */
async function withConfirm<T>(fn: () => Promise<T>): Promise<T> {
  process.env.PROTO_UTILS_STUB_CONFIRM = '1';
  try {
    return await fn();
  } finally {
    delete process.env.PROTO_UTILS_STUB_CONFIRM;
  }
}

test('deleteSequence(0.3.72):用户取消 → 不删、不重推列表;确认 → 删掉并重推', async () => {
  const seq: Sequence = { name: 'flow', steps: [{ service: 'Greeter', method: 'SayHello', mode: 'form', responseStream: false }] };

  // 取消(缺省 env):删除不得发生
  const cancelled = makeHost();
  const { store, data } = fakeStore([seq]);
  new WorkbenchSession(makeDeps({ store }).deps).attach(cancelled.host);
  cancelled.emit({ type: 'deleteSequence', name: 'flow' });
  await nextTick();
  assert.equal(data.length, 1, '取消不得删除');
  assert.ok(!cancelled.posted.some((m) => m.type === 'sequences'), '取消不得重推列表');

  // 确认:删除并重推
  const confirmed = makeHost();
  const { store: store2, data: data2 } = fakeStore([seq]);
  new WorkbenchSession(makeDeps({ store: store2 }).deps).attach(confirmed.host);
  await withConfirm(async () => {
    confirmed.emit({ type: 'deleteSequence', name: 'flow' });
    await nextTick();
  });
  assert.equal(data2.length, 0, '确认后应删除');
  assert.deepEqual((confirmed.posted.find((m) => m.type === 'sequences') as { list: Sequence[] }).list, []);
});

test('saveSequence(0.3.72):同名覆盖需确认——取消保留旧序列,确认才写盘', async () => {
  const original: Sequence = { name: 'flow', steps: [{ service: 'Greeter', method: 'SayHello', mode: 'form', responseStream: false }] };
  const replacement: Sequence = { name: 'flow', steps: [{ service: 'Greeter', method: 'Watch', mode: 'form', responseStream: true }] };

  // 取消:旧序列原样保留
  const cancelled = makeHost();
  const { store, data } = fakeStore([original]);
  new WorkbenchSession(makeDeps({ store }).deps).attach(cancelled.host);
  cancelled.emit({ type: 'saveSequence', sequence: replacement });
  await nextTick();
  assert.equal(data.length, 1);
  assert.equal(data[0].steps[0].method, 'SayHello', '取消覆盖:旧序列必须原样保留');

  // 确认:覆盖写盘
  const confirmed = makeHost();
  const { store: store2, data: data2 } = fakeStore([original]);
  new WorkbenchSession(makeDeps({ store: store2 }).deps).attach(confirmed.host);
  await withConfirm(async () => {
    confirmed.emit({ type: 'saveSequence', sequence: replacement });
    await nextTick();
  });
  assert.equal(data2.length, 1);
  assert.equal(data2[0].steps[0].method, 'Watch', '确认后应覆盖');
});

test('saveSequence 空名 → sequenceStoreError;无 store 时 save 降级报错、list 返空', async () => {
  const withStore = makeHost();
  const { store } = fakeStore();
  new WorkbenchSession(makeDeps({ store }).deps).attach(withStore.host);
  withStore.emit({ type: 'saveSequence', sequence: { name: '', steps: [] } });
  await nextTick();
  assert.ok(withStore.posted.some((m) => m.type === 'sequenceStoreError'));

  const noStore = makeHost();
  new WorkbenchSession(makeDeps().deps).attach(noStore.host);
  noStore.emit({ type: 'saveSequence', sequence: { name: 'x', steps: [] } });
  noStore.emit({ type: 'listSequences' });
  await nextTick();
  assert.ok(noStore.posted.some((m) => m.type === 'sequenceStoreError'));
  assert.deepEqual((noStore.posted.find((m) => m.type === 'sequences') as { list: Sequence[] }).list, []);
});

test('runSequence 引擎 reject 兜底(0.3.91):panel catch 补 end(aborted),不留 seqRunning 悬空', async () => {
  // 审计 H1 第二层:即便引擎未来再漏出 reject,panel 也必须兜底送 end,
  // 否则 webview seqRunning 永真、运行/停止永久失效。
  // 构造 reject:拦截 runError 事件的 send 使其抛错(引擎 catch 内再抛 → run reject),
  // 不污染 getConfig/探测等共用通道。
  const { deps } = makeDeps();
  deps.registry.load = async () => { throw new Error('load boom'); };
  const { host, posted, emit } = makeHost();
  new WorkbenchSession(deps).attach(host);
  emit({ type: 'ready' });
  await nextTick();
  posted.length = 0;
  const origSend = host.postMessage.bind(host);
  host.postMessage = (m: WorkbenchToWebview) => {
    if (m.type === 'seqEvent' && (m as { event?: { type?: string } }).event?.type === 'runError') {
      throw new Error('send boom');
    }
    origSend(m);
  };
  emit({
    type: 'runSequence',
    sequence: {
      name: 's',
      steps: [{ service: 'Greeter', method: 'SayHello', mode: 'form', values: {}, responseStream: false }],
    },
  });
  await nextTick();
  await nextTick();
  const end = seqEvents(posted).find((e) => e.type === 'end');
  assert.ok(end, '引擎 reject 时 panel 必须兜底送 end');
  assert.equal(end.status, 'aborted');
});

test('运行中 loadSequence(0.3.91):拦住并给可见提示,不推 sequenceLoaded', async () => {
  // 审计 W2 宿主层:运行中加载命名序列会替换步列表,报告按新索引错挂。
  const { deps } = makeDeps({ runner: { callUnary: () => new Promise<never>(() => {}) } });
  deps.registry.load = async () => ({
    services: [{
      name: 'Greeter', fullName: 'c.Greeter',
      methods: [{ name: 'SayHello', requestType: 'R', responseType: 'R', requestStream: false, responseStream: false, requestFields: [], responseSchemaRows: [] }],
    }],
    errors: [],
  });
  const { host, posted, emit } = makeHost();
  new WorkbenchSession(deps).attach(host);
  emit({ type: 'ready' });
  await nextTick();
  posted.length = 0;
  emit({
    type: 'runSequence',
    sequence: { name: 's', steps: [{ service: 'Greeter', method: 'SayHello', mode: 'form', values: {}, responseStream: false }] },
  });
  await nextTick();
  emit({ type: 'loadSequence', name: 'other' });
  await nextTick();
  const notice = posted.find((m) => m.type === 'sequenceStoreError');
  assert.ok(notice, '运行中加载必须给可见提示');
  assert.match((notice as { message: string }).message, /running/i);
  assert.ok(!posted.some((m) => m.type === 'sequenceLoaded'), '运行中不得推加载结果');
});
