import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * media/runner/runner.js 是手写 media 代码,无 Alpine 夹具可测(仓库既定)。
 * 0.3.41 曾发生错位编辑吞行:applyCallResult 丢了 var key/setResult,
 * 发送后 loading 永不复位(语法合法,测试与打包全绿,浏览器才炸)。
 * 此文件是这类损伤的最小守卫:语法解析 + 关键调用顺序。
 */

const RUNNER_JS = path.resolve('media/runner/runner.js');

test('media/runner/runner.js 语法可解析', () => {
  // new Function 只解析不执行
  new Function(fs.readFileSync(RUNNER_JS, 'utf8'));
});

test('applyCallResult:先定义 key/setResult,再建树,再复位 loading', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('applyCallResult: function');
  assert.ok(start >= 0, '缺 applyCallResult');
  const end = src.indexOf('applyStreamMeta: function', start);
  const body = src.slice(start, end);
  const order = {
    'var key 定义': body.indexOf('var key = this.methodKey'),
    'setResult': body.indexOf('this.setResult(key, payload)'),
    '建树': body.indexOf('window.ResultTree.buildResultTree'),
    'loading 复位': body.indexOf('this.setLoading(key, false)'),
  };
  for (const [name, idx] of Object.entries(order)) {
    assert.ok(idx >= 0, `applyCallResult 缺「${name}」`);
  }
  assert.ok(order['var key 定义'] < order['建树'], '建树前必须定义 key');
  assert.ok(order['setResult'] < order['建树'], '建树前必须存结果');
  assert.ok(order['建树'] < order['loading 复位'], '建树在 loading 复位之前(失败路径应清树)');
});

test('服务身份用 svcId(fullName):跨包同短名服务的状态与消息路由不串线', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  // 身份助手存在
  assert.ok(src.includes('svcId: function'), '缺 svcId 助手');

  // openMethod 的展开态/methodKey/DOM 锚点全部走身份而非显示短名
  const openStart = src.indexOf('openMethod: function');
  const openEnd = src.indexOf('ensureFormValues: function', openStart);
  const openBody = src.slice(openStart, openEnd);
  assert.ok(openBody.includes('var id = this.svcId(svc)'), 'openMethod 必须先算身份 id');
  assert.ok(!openBody.includes('methodKey(svc.name'), 'openMethod 的 methodKey 不得用短名');

  // 复制徽标态按身份记,剪贴板仍复制显示短名
  assert.ok(src.includes('copyServiceName: function (svc)'), 'copyServiceName 应接收服务对象');

  // 模板侧(webviewHtml.ts):卡片 key 与所有身份调用点走 svcId
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  assert.ok(htmlSrc.includes(':key="svcId(svc)"'), '服务卡片 x-for key 必须用 svcId(svc)');
  assert.ok(!htmlSrc.includes('toggleService(svc.name'), '模板身份调用点不得再传短名 svc.name');
});

test('流式发送态:startStream 置 loading,applyStreamEnd/applyCallResult 复位', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const sStart = src.indexOf('startStream: function');
  const sEnd = src.indexOf('cancelStream: function', sStart);
  const sBody = src.slice(sStart, sEnd);
  assert.ok(sStart >= 0 && sEnd > sStart, '缺 startStream');
  // 0.3.70 起经 markLoading(key) 置位(内部即 setLoading(key, true) + 起计时器)
  assert.ok(
    sBody.includes('this.setLoading(key, true)') || sBody.includes('this.markLoading(key)'),
    'startStream 必须置 loading(按钮发送中态)',
  );

  const eStart = src.indexOf('applyStreamEnd: function');
  const eEnd = src.indexOf('getStreamBody: function', eStart);
  const eBody = src.slice(eStart, eEnd);
  assert.ok(eStart >= 0 && eEnd > eStart, '缺 applyStreamEnd');
  assert.ok(eBody.includes('this.setLoading(key, false)'), 'applyStreamEnd 必须复位 loading(流结束/取消)');
  // 出错路径:host onError 发 callResult,复位已在 applyCallResult 守卫覆盖
});

test('applyLoadError 空消息守卫:空串错误/空文本 segments 不得渲染空白红卡', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('function applyLoadError');
  const end = src.indexOf('var noticeTimer', start);
  const body = src.slice(start, end);
  assert.ok(start >= 0 && end > start, '缺 applyLoadError');
  assert.ok(body.includes('segText.trim()'), '必须检测 segments 拼接文本为空');
  assert.ok(body.includes("str('emptyLoadError')"), '空消息必须兜底为可见文案');
  assert.ok(src.includes('emptyLoadError:'), '缺 emptyLoadError 默认串');
});

test('applyLoadError(P1-7):已有服务列表时也必须停掉 loading,不得永久转圈', () => {
  // 审计 P1-7:applyLoadError 仅在 services.length === 0 时置 ready,
  // 面板已列出服务后把 protoDir 改成无权限目录再点 Refresh → 转圈卡常驻、空态永不出现。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('function applyLoadError');
  const end = src.indexOf('var noticeTimer', start);
  assert.ok(start >= 0 && end > start, '缺 applyLoadError');
  const impl = new Function(
    'workbenchStore',
    'str',
    'endRefresh',
    `${src.slice(start, end)}\n return applyLoadError;`,
  )(
    () => store,
    (k: string) => k,
    () => undefined,
  ) as (errors: unknown, segments: unknown) => void;
  const store: Record<string, unknown> = {
    services: [{ name: 'Greeter', methods: [] }],
    errors: [] as unknown[],
    errorSegs: [] as unknown[],
    state: 'loading',
  };

  impl(['EACCES: permission denied'], null);
  assert.equal(store.state, 'ready', '已有服务列表时 loadError 也必须停掉 loading');
  assert.deepEqual(store.errors, ['EACCES: permission denied'], '错误卡必须并存');

  // 空列表场景照旧(回归保护)
  const empty: Record<string, unknown> = { services: [], errors: [], errorSegs: [], state: 'loading' };
  const impl2 = new Function(
    'workbenchStore',
    'str',
    'endRefresh',
    `${src.slice(start, end)}\n return applyLoadError;`,
  )(() => empty, (k: string) => k, () => undefined) as (e: unknown, s: unknown) => void;
  impl2(['boom'], null);
  assert.equal(empty.state, 'ready');
});

test('submitCall 入口 isLoading 早退:Enter 表单提交不得绕过发送中禁用', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('submitCall: function');
  const end = src.indexOf('startStream: function', start);
  const body = src.slice(start, end);
  assert.ok(start >= 0 && end > start, '缺 submitCall');
  assert.ok(body.includes('this.isLoading(svcName, methodName)'), 'submitCall 必须 isLoading 早退');
  assert.ok(body.indexOf('this.isLoading') < body.indexOf('sendMessage'), '早退必须在发 call 消息之前');
});

test('submitCall 不可达早退(0.3.54):connState fail 在发消息前拦下(与按钮 disabled 同契约)', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('submitCall: function');
  const end = src.indexOf('startStream: function', start);
  const body = src.slice(start, end);
  // 0.3.96(P0-5):改走 sendBlocked()(fail 且无 reason 才拦),探测抛错带 reason 时必须放行
  assert.ok(body.includes('this.sendBlocked()'), 'submitCall 缺不可达早退');
  assert.ok(
    body.indexOf('this.sendBlocked()') < body.indexOf('sendMessage'),
    '不可达早退必须在发 call 消息之前',
  );
  assert.ok(src.includes('svcUnavailable:'), '缺 svcUnavailable 默认串');
});

test('connState 带 reason(P0-5):探测抛错显示精确错误并放行发送,纯不可达仍拦', () => {
  // 审计 P0-5:probe() 的 catch 把 TLS/凭据配置错压成 reachable=false,顶栏谎报
  // "Server unreachable",且 submitCall/runSequence 静默早退 → 真实错误永远不可达。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const grab = (name: string): string => {
    const s = src.indexOf(`function ${name}(`);
    assert.ok(s >= 0, `缺 ${name}`);
    const e = src.indexOf('\n  function ', s + 10);
    assert.ok(e > s, `${name} 后应紧跟下一个模块级函数`);
    return src.slice(s, e);
  };
  const routeStart = src.indexOf('function routeMessage(msg) {');
  const routeEnd = src.indexOf('function workbenchStore() {', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart, '缺 routeMessage/workbenchStore');

  const store: Record<string, unknown> = { connState: 'unknown', connReason: '' };
  const impl = new Function(
    'workbenchStore',
    'str',
    'component',
    'boot',
    'showNotice',
    `${grab('connBlocksSend')}\n${grab('connFailText')}\n${src.slice(routeStart, routeEnd)}\n` +
      'return { routeMessage, connBlocksSend, connFailText };',
  )(
    () => store,
    (k: string) => k,
    null,
    {},
    () => undefined,
  ) as {
    routeMessage: (m: Record<string, unknown>) => void;
    connBlocksSend: () => boolean;
    connFailText: () => string;
  };

  // 探测抛错:带 reason → 放行发送,提示显示精确错误
  impl.routeMessage({ type: 'connState', state: 'fail', reason: 'ENOENT: client.key' });
  assert.equal(store.connState, 'fail');
  assert.equal(store.connReason, 'ENOENT: client.key');
  assert.equal(impl.connBlocksSend(), false, '有 reason 必须放行,让真实错误从调用面报出');
  assert.equal(impl.connFailText(), 'ENOENT: client.key', '提示必须是精确错误,不是笼统的不可达');

  // 纯不可达:无 reason → 仍拦住,提示走通用文案
  impl.routeMessage({ type: 'connState', state: 'fail' });
  assert.equal(store.connReason, '', '无 reason 必须清空(旧值不得滞留)');
  assert.equal(impl.connBlocksSend(), true, '纯不可达仍须拦住发送');
  assert.equal(impl.connFailText(), 'connUnreachable');

  // 恢复可达:reason 不得滞留到下一态
  impl.routeMessage({ type: 'connState', state: 'ok' });
  assert.equal(store.connReason, '');
  assert.equal(impl.connBlocksSend(), false);
  assert.equal(impl.connFailText(), '', '非 fail 态不显示失败提示');
});

test('applyCallResult(P1-11):流报错时保留已收到的 headers/trailers,不清空', () => {
  // 审计 P1-11:toErrorPayload 不带 responseHeaders/responseTrailers,流 onError 用它发 callResult,
  // applyCallResult 无条件 setRespMeta([]) → 已收到的响应元数据整块消失,
  // 与 0.3.70「错误横幅与已收 chunk 并存」的意图相悖。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('applyCallResult: function');
  const end = src.indexOf('applyStreamMeta: function', start);
  assert.ok(start >= 0 && end > start, '缺 applyCallResult/applyStreamMeta');
  const impl = new Function(
    'window',
    `return { ${src.slice(start, end)}\n };`,
  )({ ResultTree: { buildResultTree: () => [] } }) as {
    applyCallResult: (p: Record<string, unknown>) => void;
  };
  const makeCtx = (stream: unknown) => ({
    streams: stream ? { 'Greeter/Watch': stream } : {},
    results: {} as Record<string, unknown>,
    resultTrees: {} as Record<string, unknown>,
    treeOpen: {} as Record<string, unknown>,
    respMeta: {} as Record<string, { headers: unknown[]; trailers: unknown[] }>,
    methodKey: (s: string, m: string) => `${s}/${m}`,
    setResult: function (k: string, v: unknown) { this.results[k] = v; },
    setLoading: () => undefined,
    setRespMeta: function (k: string, patch: Record<string, unknown>) {
      this.respMeta[k] = Object.assign({ headers: [], trailers: [], open: false }, this.respMeta[k], patch);
    },
  });

  // 流步骤:先收到 headers/trailers,再出错
  const streamCtx = makeCtx({ chunks: [{ n: 1 }], done: false });
  streamCtx.setRespMeta('Greeter/Watch', {
    headers: [{ key: 'content-type', value: 'application/grpc' }],
    trailers: [{ key: 'grpc-status', value: '14' }],
  });
  impl.applyCallResult.call(streamCtx, {
    service: 'Greeter', method: 'Watch',
    result: { status: 'error', error: 'UNAVAILABLE' }, resultBody: 'UNAVAILABLE',
  });
  assert.deepEqual(
    streamCtx.respMeta['Greeter/Watch'].headers,
    [{ key: 'content-type', value: 'application/grpc' }],
    '流报错不得清空已收到的 headers',
  );
  assert.deepEqual(
    streamCtx.respMeta['Greeter/Watch'].trailers,
    [{ key: 'grpc-status', value: '14' }],
    '流报错不得清空已收到的 trailers',
  );

  // 一元报错:没有流上下文,上次响应的元数据照旧清掉(不得残留陈旧数据)
  const unaryCtx = makeCtx(null);
  unaryCtx.setRespMeta('Greeter/SayHello', { headers: [{ key: 'old', value: 'x' }], trailers: [] });
  impl.applyCallResult.call(unaryCtx, {
    service: 'Greeter', method: 'SayHello',
    result: { status: 'error', error: 'boom' }, resultBody: 'boom',
  });
  assert.deepEqual(unaryCtx.respMeta['Greeter/SayHello'].headers, [], '一元报错须清掉上次响应的陈旧元数据');

  // 一元成功:照旧按 payload 写入
  const okCtx = makeCtx(null);
  impl.applyCallResult.call(okCtx, {
    service: 'Greeter', method: 'SayHello',
    result: { status: 'ok', data: { a: 1 }, durationMs: 1 }, resultBody: '{"a":1}',
    responseHeaders: [{ key: 'h', value: '1' }], responseTrailers: [],
  });
  assert.deepEqual(okCtx.respMeta['Greeter/SayHello'].headers, [{ key: 'h', value: '1' }]);
});

test('copySeqReport(P1-8):窗口挤出的早期 chunk 必须在粘贴文本里说明,不得静默丢数据', () => {
  // 审计 P1-8:copySeqReport 用 seqChunkText(e.chunks)(仅窗口内),而计数文本含 dropped
  // → 报告写 N 条、粘出来少了早期块,用户以为拿到的是全量。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('copySeqReport: function');
  const end = src.indexOf('\n    };', start);
  assert.ok(start >= 0 && end > start, '缺 copySeqReport');
  const copied: string[] = [];
  const impl = new Function(
    'copyText',
    'showNotice',
    'workbenchStore',
    'str',
    `return { ${src.slice(start, end)}\n };`,
  )(
    (t: string) => {
      copied.push(t);
      return Promise.resolve(true);
    },
    () => undefined,
    () => ({}),
    (k: string, v?: Record<string, unknown>) => (v ? `${k}:${JSON.stringify(v)}` : k),
  ) as { copySeqReport: () => void };

  impl.copySeqReport.call({
    seqReportEntries: () => [
      {
        index: 0, service: 'A', method: 'Watch', status: 'ok', durationMs: 12,
        body: '', error: '', chunks: [{ n: 2 }, { n: 3 }], dropped: 5,
        assertions: [], responseStream: true,
      },
    ],
    seqStepTitle: (e: { index: number; method: string }) => `#${e.index + 1}  ${e.method}`,
    seqChunkText: (c: unknown[]) => (c || []).map((x) => JSON.stringify(x)).join('\n\n'),
    assertLine: () => '',
  });

  assert.equal(copied.length, 1, '必须真的走复制出口');
  const text = copied[0];
  assert.ok(text.includes('{"n":2}') && text.includes('{"n":3}'), '窗口内的 chunk 照旧粘出');
  assert.match(text, /dropped/i, `必须点明有早期消息被挤出,实际文本:\n${text}`);
  assert.match(text, /5/, '必须带上被丢弃的条数');
});

test('历史标记(P1-12):cancelled 走中性态,成功/失败照旧', () => {
  // 审计 P1-12:取消的流此前记 ok:true,历史渲染绿色 ✓,与结果区的 Cancelled 矛盾。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('historyMark: function');
  const end = src.indexOf('\n      },', start);
  assert.ok(start >= 0 && end > start, '缺 historyMark');
  // 切片停在方法收尾的 `},` 之前(源文件是 CRLF),补一个 } 闭合方法体
  const markImpl = new Function(`return { ${src.slice(start, end)}\n} };`)() as {
    historyMark: (e: Record<string, unknown>) => string;
  };
  const clsStart = src.indexOf('historyMarkClass: function');
  const clsEnd = src.indexOf('\n      },', clsStart);
  assert.ok(clsStart >= 0 && clsEnd > clsStart, '缺 historyMarkClass');
  const clsImpl = new Function(`return { ${src.slice(clsStart, clsEnd)}\n} };`)() as {
    historyMarkClass: (e: Record<string, unknown>) => string;
  };

  assert.equal(markImpl.historyMark({ ok: true }), '\u2713');
  assert.equal(markImpl.historyMark({ ok: false }), '\u2717');
  assert.equal(clsImpl.historyMarkClass({ ok: true }), 'result-ok');
  assert.equal(clsImpl.historyMarkClass({ ok: false }), 'result-err');

  // cancelled 优先于 ok:即便历史里 ok 字段是旧值,也不能显示成绿色成功
  const cancelled = { ok: true, cancelled: true };
  assert.notEqual(markImpl.historyMark(cancelled), '\u2713', '取消不得显示成功标记');
  assert.notEqual(clsImpl.historyMarkClass(cancelled), 'result-ok', '取消不得用成功色');
  assert.notEqual(clsImpl.historyMarkClass(cancelled), 'result-err', '取消不是失败,不该用错误色');
});

test('buildSequencePayload(P1-14):步级 metadata 不得回落成全局配置并被持久化', () => {
  // 审计 P1-14:collectMetadata(key) 没透传 noGlobal;stepMethod 为 null(x-if 不渲染编辑器)
  // 时 getHeaders 回落成全局 boot.metadata,被写成 step.metadata 存进 sequences.json,
  // 此后 mergeMetadata 把它当步级覆盖永久压过实时全局配置。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const hStart = src.indexOf('getHeaders: function');
  const hEnd = src.indexOf('init: function', hStart);
  const bStart = src.indexOf('buildSequencePayload: function');
  const bEnd = src.indexOf('requestSequences: function', bStart);
  assert.ok(hStart >= 0 && hEnd > hStart, '缺 headers 助手块');
  assert.ok(bStart >= 0 && bEnd > bStart, '缺 buildSequencePayload');

  const boot = { metadata: [{ key: 'auth', value: 'global' }] };
  const impl = new Function(
    'boot',
    `return { ${src.slice(hStart, hEnd)}\n${src.slice(bStart, bEnd)}\n };`,
  )(boot) as Record<string, (...args: unknown[]) => unknown>;
  const makeCtx = () =>
    Object.assign(
      {
        headers: {} as Record<string, unknown>,
        headersDirty: {},
        headersScoped: {},
        seqName: 's',
        seqSteps: [{ id: 1, service: 'A', method: 'Ghost', responseStream: false }],
        formValues: {} as Record<string, unknown>,
        getEditorMode: () => 'form',
        getJsonText: () => '',
        seqMaxMsgsValue: () => null,
        collectAsserts: () => [],
      },
      impl,
    ) as unknown as typeof impl & {
      headers: Record<string, unknown>;
      seqSteps: Array<{ id: number }>;
      buildSequencePayload: () => { steps: Array<{ metadata?: unknown }> };
    };

  // 步方法失效 → 编辑器未渲染过 → 不得把全局 metadata 写成步级覆盖
  const ctx = makeCtx();
  const payload = ctx.buildSequencePayload();
  assert.equal(payload.steps[0].metadata, undefined, '步级 metadata 不得回落成全局配置');

  // 步级真的配了行:照旧收集
  const ctx2 = makeCtx();
  ctx2.getHeaders(1, true);
  ctx2.addHeaderRow(1, true);
  ctx2.setHeaderField(1, 0, 'key', 'x');
  ctx2.setHeaderField(1, 0, 'value', 'y');
  assert.deepEqual(ctx2.buildSequencePayload().steps[0].metadata, [{ key: 'x', value: 'y' }]);

  // 服务页路径(不传 noGlobal)照旧从全局初始化
  const ctx3 = makeCtx();
  assert.deepEqual(ctx3.collectMetadata('svc/SayHello'), [{ key: 'auth', value: 'global' }]);
});

test('P1-9:服务名不得被强制大写;uppercase 只留给真正的分区标题', () => {
  // 审计 P1-9:.card-title 带 text-transform: uppercase,而服务卡片标题正是这个类
  // → proto 标识符的大小写/camelCase 失真。旁边的「— N methods」用内联 text-transform:none 绕开。
  const css = fs.readFileSync(path.resolve('media/runner/runner.css'), 'utf8');
  const rule = (sel: string): string => {
    const i = css.indexOf(`\n${sel} {`);
    assert.ok(i >= 0, `缺 ${sel} 规则`);
    return css.slice(i, css.indexOf('}', i));
  };
  assert.ok(
    !rule('.card-title').includes('text-transform'),
    '.card-title 不得再带 text-transform(服务名共用这个类)',
  );
  assert.ok(
    rule('.card-title-section').includes('text-transform: uppercase'),
    'uppercase 必须移到真正的分区标题类 .card-title-section',
  );

  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  // 服务名标题不得带分区标题类
  const svcTitle = htmlSrc.slice(
    htmlSrc.indexOf('class="card-title card-title-toggle"'),
    htmlSrc.indexOf('class="card-title card-title-toggle"') + 120,
  );
  assert.ok(!svcTitle.includes('card-title-section'), '服务名标题不得走分区标题类');
  // 真正的分区标题(loading / 错误卡 / 已存序列 / 运行报告)必须带分区标题类
  for (const anchor of [
    'class="card-title card-title-section"><span><span class="proto-loading-spinner">',
    'class="card-title card-title-section">${S.errorCardTitle}',
    'class="card-title card-title-section">${S.seqSavedTitle}',
  ]) {
    assert.ok(htmlSrc.includes(anchor), `分区标题缺 card-title-section:${anchor}`);
  }
  // 内联 text-transform:none 绕行应随大写一起消失
  assert.ok(
    !htmlSrc.includes('text-transform:none'),
    '「— N methods」的内联 text-transform:none 绕行应删除(已无大写可绕)',
  );
});

test('P1-10:全局 input 重置降到零特异度,组件类才能生效', () => {
  // 审计 P1-10:全局 input[type=...](0,1,1)压过 0,1,0 的 .server-edit/.seq-name/.seq-maxmsgs-input,
  // 顶栏地址编辑框变全宽大输入框、计数框高度失真。用 :where() 一次性根治。
  const css = fs.readFileSync(path.resolve('media/runner/runner.css'), 'utf8');
  const start = css.indexOf('input[type="text"]');
  assert.ok(start >= 0, '缺全局 input 重置');
  // 取「上一条规则的 }」到「本条规则的 {」之间的选择器,剥掉注释后必须以 :where( 开头
  const head = css.slice(css.lastIndexOf('}', start) + 1, css.indexOf('{', start));
  const selector = head.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  assert.match(
    selector,
    /^:where\(/,
    `全局重置选择器必须包在 :where() 里(零特异度),实际为「${selector}」`,
  );
  // 三个受害组件类必须仍然存在(它们现在应当真正生效)
  for (const cls of ['.server-edit', '.seq-name', '.seq-maxmsgs-input']) {
    assert.ok(css.includes(`\n${cls} {`), `缺 ${cls} 规则`);
  }
});

test('P1-10:长标识符不得撑破布局(缺 min-width:0 / overflow-wrap)', () => {
  const css = fs.readFileSync(path.resolve('media/runner/runner.css'), 'utf8');
  // 审计:这些类与右侧控件同处 flex 行,长 proto 标识符会与「+ Add to sequence」重叠
  for (const cls of ['.method-name', '.seq-step-svc', '.seq-saved-name', '.seq-report-title']) {
    const i = css.indexOf(`\n${cls} {`);
    assert.ok(i >= 0, `缺 ${cls} 规则`);
    const body = css.slice(i, css.indexOf('}', i));
    assert.ok(
      body.includes('min-width: 0') || body.includes('min-width:0'),
      `${cls} 缺 min-width: 0(flex 子项默认 min-width:auto 不收缩 → 撑破)`,
    );
  }
  // .stream-tree 只有 overflow-y,长行会横向撑破整页
  const st = css.indexOf('\n.stream-tree {');
  assert.ok(st >= 0, '缺 .stream-tree');
  const stBody = css.slice(st, css.indexOf('}', st));
  assert.ok(stBody.includes('overflow-x'), '.stream-tree 缺 overflow-x(横向溢出撑破整页)');
});

test('backToTop 尊重 reduced-motion(与 scrollToMethodRow 同契约)', () => {
  // 审计:backToTop 恒用 behavior:'smooth',而 scrollToMethodRow 已按 prefers-reduced-motion 判断;
  // CSS 侧的 reduce 块管不到 JS。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('backToTop: function');
  const end = src.indexOf('setSeqTab: function', start);
  assert.ok(start >= 0 && end > start, '缺 backToTop/setSeqTab');
  const impl = new Function('window', 'Alpine', `return { ${src.slice(start, end)}\n };`)(
    {
      scrollTo: (opts: { behavior?: string }) => {
        seen.push(opts.behavior);
      },
      matchMedia: (q: string) => ({ matches: q.includes('prefers-reduced-motion') }),
    },
    { store: () => ({ backTop: true }) },
  ) as { backToTop: () => void };
  const seen: Array<string | undefined> = [];

  impl.backToTop();
  assert.equal(seen[0], 'auto', '系统开启「减少动态效果」时必须瞬时滚动');
});

test('设计债:死 CSS 与未 token 化色值清零', () => {
  const css = fs.readFileSync(path.resolve('media/runner/runner.css'), 'utf8');
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  const js = fs.readFileSync(RUNNER_JS, 'utf8');

  // .headers-fold* 的 CSS 规则存在但模板/脚本无人使用
  assert.ok(!css.includes('.headers-fold'), '死 CSS .headers-fold* 必须删除');
  // 模板里挂了但 CSS 没有对应规则的类
  for (const dead of ['headers-block', 'seq-controls"', 'seq-report-body']) {
    assert.ok(!htmlSrc.includes(dead), `模板死类必须删除:${dead}`);
  }
  // 硬编码阴影色未走 token:字面量只允许出现在 --shadow 的定义处,使用处一律 var(--shadow)
  const shadowLiteral = (css.match(/rgb\(0 0 0 \/ 30%\)/g) ?? []).length;
  assert.equal(shadowLiteral, 1, `rgb(0 0 0 / 30%) 只允许在 --shadow 定义处出现一次,实际 ${shadowLiteral} 处`);
  assert.ok(css.includes('--shadow:'), '缺 --shadow token 定义');
  assert.ok(css.includes('var(--shadow)'), '投影必须走 var(--shadow)');
  // 模板/脚本不得引用已删除的类
  assert.ok(!js.includes('headers-fold'), 'runner.js 不得引用已删除的类');
});

test('stopSequence(增强):一元步进行中点停止必须立即解除「正在停止…」', () => {
  // 审计:seqStopping 只在 stepStreamEnd / end 复位;一元步没有流收尾事件,
  // 按钮会一直显示「正在停止…」直到那一元返回——服务端慢时像卡死。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('stopSequence: function');
  const end = src.indexOf('endSeqStream: function', start);
  assert.ok(start >= 0 && end > start, '缺 stopSequence/endSeqStream');
  const impl = new Function('sendMessage', `return { ${src.slice(start, end)}\n };`)(
    () => undefined,
  ) as { stopSequence: () => void };

  // 一元步进行中:立即复位
  const unary = {
    seqStopping: false,
    seqReport: { 0: { status: 'running', responseStream: false } },
  };
  impl.stopSequence.call(unary);
  assert.equal(unary.seqStopping, false, '一元步进行中点停止不得挂起「正在停止…」');

  // 流步进行中:保持挂起(等流收尾事件复位,防重复点击)
  const stream = {
    seqStopping: false,
    seqReport: { 0: { status: 'running', responseStream: true } },
  };
  impl.stopSequence.call(stream);
  assert.equal(stream.seqStopping, true, '流步进行中须保持「正在停止…」直到流收尾');

  // 已挂起时重复点击仍早退
  const again = {
    seqStopping: true,
    seqReport: { 0: { status: 'running', responseStream: false } },
  };
  impl.stopSequence.call(again);
  assert.equal(again.seqStopping, true, '已挂起时不得被一元判定误清');
});

test('applyStreamChunk 走有界窗口(pushBounded + dropped 偏移),长流不吃内存', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('applyStreamChunk: function');
  const end = src.indexOf('applyStreamEnd: function', start);
  const body = src.slice(start, end);
  assert.ok(body.includes('ResultTree.pushBounded'), '必须经 pushBounded 有界追加');
  assert.ok(body.includes('dropped'), '必须累计 dropped 偏移(绝对序号/总量用)');
});

test('行展开态键带作用域前缀:响应区/请求嵌套schema/请求表单同路径互不串扰', () => {  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  assert.ok(htmlSrc.includes("visibleSchemaRows(m.responseSchemaRows, 'res')"), '响应区作用域');
  assert.ok(htmlSrc.includes("toggleRow(rowKey('res', row.path))"), '响应区展开键');
  assert.ok(htmlSrc.includes("toggleRow(rowKey('reqf', row.path))"), '请求表单展开键');
  assert.ok(htmlSrc.includes("isRowOpen(rowKey('reqf', row.path))"), '请求表单可见性键');
  assert.ok(htmlSrc.includes("visibleSchemaRows(fieldSchemaRows(row.field), 'reqs')"), '请求嵌套 schema 作用域');
  assert.ok(htmlSrc.includes("toggleRow(rowKey('reqs', sRow.path))"), '请求嵌套 schema 展开键');

  const js = fs.readFileSync(RUNNER_JS, 'utf8');
  assert.ok(js.includes('rowKey: function'), '缺 rowKey 助手');
  assert.ok(/visibleSchemaRows: function \(rows, scope\)/.test(js), 'visibleSchemaRows 必须接受 scope');
});

test('sendFromEditor 发送前跑 validateFormValues,问题清单进 formErrors 展示', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('sendFromEditor: function');
  const end = src.indexOf('filteredServices: function', start);
  const body = src.slice(start, end);
  assert.ok(body.includes('FormMapping.validateFormValues'), '发送前必须校验表单值');
  assert.ok(body.includes('setFormError'), '问题清单必须写入 formErrors');

  const head = src.slice(0, start);
  assert.ok(head.includes('formErrors: {}'), '缺 formErrors 状态字典');
  assert.ok(head.includes('getFormError: function') || body.includes('getFormError'), '缺 getFormError');
});

test('prefill miss 必须可见:置 prefillNotice 并丢弃滞留,不得零反馈', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('tryApplyPrefill');
  const end = src.indexOf("document.addEventListener('alpine:init'", start);
  const body = src.slice(start, end);
  assert.ok(body.includes('openMethod(pendingPrefill.service'), '仍走 openMethod 尝试');
  assert.ok(body.includes("str('prefillMiss'"), 'miss 必须经 str(prefillMiss) 写可见通知');
  // miss 后清空滞留:否则下次 services 到达会突然跳到旧目标(H4 错位)
  assert.ok(body.indexOf('pendingPrefill = null', body.indexOf('openMethod')) > -1, 'miss 分支必须清 pendingPrefill');

  assert.ok(src.includes('prefillMiss:'), '缺 miss 文案默认串');
});

test('prefillMiss 恢复指引:新增/改名 rpc 后先保存 proto,再刷新服务列表', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  for (const text of [src, htmlSrc]) {
    assert.match(text, /If you just added or renamed this rpc, save the \.proto file first, then click Refresh\./);
  }
});

test('connState 消息路由(0.3.54):状态点 unknown 默认,host 推送后转 ok/fail', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  assert.ok(src.includes("case 'connState':"), '缺 connState 消息路由');
  assert.ok(src.includes("connState: 'unknown'"), 'store 缺 connState 默认态');
  assert.ok(src.includes('connUnreachable:'), '缺 connUnreachable 默认串');
});

test('connState 跃迁提醒(0.3.57):fail→ok 提示恢复,ok→fail 提示断开,unknown 首探不提醒', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf("case 'connState':");
  assert.ok(start >= 0, '缺 connState 消息路由');
  const body = src.slice(start, src.indexOf('break;', start));
  // 先存旧态再赋新态,两个方向各一条提醒
  assert.ok(body.includes('prevConn'), '必须先存跃迁前状态');
  assert.ok(
    body.includes("prevConn === 'fail' && nextConn === 'ok'") && body.includes("str('connRestored')"),
    'fail→ok 必须提示连接已恢复',
  );
  assert.ok(
    body.includes("prevConn === 'ok' && nextConn === 'fail'") && body.includes("str('connLost')"),
    'ok→fail 必须提示连接已断开',
  );
  // unknown 不出现在任何提醒条件里(首探不打扰)
  assert.ok(!body.includes("prevConn === 'unknown'"), 'unknown 首探不得提醒');
  assert.ok(src.includes('connRestored:') && src.includes('connLost:'), '缺跃迁文案默认串');
  // 提醒走 showNotice 瞬时通道(2.5s 自动消失),不得常驻 refreshNotice
  assert.ok(body.includes('showNotice('), '跃迁提醒必须走 showNotice');
  // 0.3.91(W8):x-if 接管显隐(增删元素,结构性消除残留类),0.3.69 命令式兜底退役
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  assert.ok(
    htmlSrc.includes('<template x-if="$store.workbench.connState === \'fail\'"><span class="conn-hint"'),
    'conn-hint 须 x-if 增删,不得再靠 x-show/命令式 display',
  );
  // 0.3.76 刷新服务按钮移除:手动回执通道(probingServices/connProbeOk/Fail)随删
  assert.ok(!body.includes('probingServices'), 'connState 路由须移除 probingServices 回执');
  assert.ok(!src.includes('refreshServices'), 'pageMeta 不得残留 refreshServices');
  assert.ok(!src.includes('connProbeOk'), '手动探测回执文案须随删');
  // 0.3.62 停止反馈:点击立即置 seqStopping,收尾事件清除
  assert.ok(src.includes('this.seqStopping = true'), '停止/结束点击须立即置 seqStopping');
  assert.ok(src.includes('this.seqStopping = false'), '收尾事件须清除 seqStopping');
  // 0.3.64 序列流报告区有界窗口:按步 maxMessages pushBounded,防长流撑爆
  assert.ok(src.includes('ResultTree.pushBounded(rep[ev.index].chunks'), '序列报告 chunk 须走 pushBounded 有界窗口');
  // 0.3.64 服务页流方法收满自动停:取消流并按完成态展示
  assert.ok(src.includes('streamCapReached'), '缺收满自动停的通知文案键');
});

test('scopeClearTitle:来源 chip 提示组合完整路径与清除说明', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('scopeClearTitle: function');
  assert.ok(start >= 0, '缺 scopeClearTitle 助手');
  const body = src.slice(start, src.indexOf('clearScope: function', start));
  assert.ok(body.includes("Alpine.store('workbench').scopedFile"), 'tooltip 必须读取完整来源路径');
  assert.ok(body.includes("str('scopeClearHint')"), '完整路径后必须保留清除作用域说明');
  assert.ok(src.includes('scopeClearHint:'), '缺清除说明的英文兜底串');
});

test('加入序列(0.3.66):不切视图,仅瞬时提示已加入', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('addToSequence: function');
  const end = src.indexOf('removeStep: function', start);
  assert.ok(start >= 0 && end > start, '缺 addToSequence');
  const body = src.slice(start, end);
  assert.ok(!body.includes("view = 'sequence'"), '加入序列不得立即切换视图');
  assert.ok(body.includes("str('seqAdded'"), '加入序列须弹瞬时提示');
});

test('回到顶部(0.3.67):滚动阈值监听 + backToTop 方法齐备', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  assert.ok(src.includes('BACK_TOP_THRESHOLD'), '缺滚动阈值常量');
  assert.ok(src.includes("addEventListener('scroll'"), '缺滚动监听');
  assert.ok(src.includes('backToTop: function'), '缺 backToTop 方法');
  assert.ok(src.includes('backTop: false'), 'store 缺 backTop 初始态');
});

test('过滤命中面(0.3.58):fullName 只收子串/单段模糊,跨段散字子序列不得命中', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  // 提取 fuzzyMatch + matchServiceName 同源实跑(两函数相邻,位于 postMessage 注释块之前)
  const start = src.indexOf('function fuzzyMatch');
  const end = src.indexOf('// webview postMessage', start);
  assert.ok(start >= 0 && end > start, '缺 fuzzyMatch/matchServiceName 函数块');
  const impl = new Function(`${src.slice(start, end)}; return { fuzzyMatch, matchServiceName };`)() as {
    fuzzyMatch(q: string, t: string): boolean;
    matchServiceName(q: string, svc: { name: string; fullName?: string }): boolean;
  };
  const svc = { name: 'AutoShopCommunicateService', fullName: 'autoshop.project.v1.AutoShopCommunicateService' };
  // 实证 bug:trace 跨段散字命中包限定名 → 全服务命中、过滤看似无效
  assert.equal(impl.matchServiceName('trace', svc), false, 'trace 不得跨段散字命中 fullName');
  // 包名检索能力保留:含点子串 + 段内模糊
  assert.equal(impl.matchServiceName('project.v1', svc), true, '含点包名子串必须命中');
  assert.equal(impl.matchServiceName('prj', svc), true, '段内模糊(project→prj)必须命中');
  // 短名与方法名仍走模糊
  assert.equal(impl.matchServiceName('trace', { name: 'TraceGraph', fullName: 'x.y.TraceGraph' }), true, '短名模糊必须保留');
  assert.equal(impl.fuzzyMatch('trace', 'ClickEnter'), false, '方法名模糊基线');

  // 模板侧两个过滤函数必须走 matchServiceName,不得再对 fullName 整串跑 fuzzy
  const fsStart = src.indexOf('filteredServices: function');
  const fmEnd = src.indexOf('toggleService: function', fsStart);
  const body = src.slice(fsStart, fmEnd);
  assert.ok(body.includes('matchServiceName(q, svc)'), 'filteredServices/filteredMethods 必须走 matchServiceName');
  assert.ok(!body.includes('fuzzyMatch(q, svc.fullName)'), '不得再对 fullName 整串跑跨段模糊');
});

test('scopeLocked 消息路由:序列运行中拒绝切换来源须走全局 toast,两个视图都可见', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf("case 'scopeLocked':");
  assert.ok(start >= 0, '缺 scopeLocked 消息路由');
  const body = src.slice(start, src.indexOf('break;', start));
  assert.ok(
    body.includes("showNotice(workbenchStore(), msg.message, 'warn')"),
    '锁定提示必须走全局 warn toast,不能只在序列视图内显示',
  );
  assert.ok(!body.includes('showSeqNotice'), '不得使用仅序列视图可见的提示通道');
});

test('序列消息路由与组件方法(0.3.59)齐备', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  for (const c of ["case 'seqEvent':", "case 'sequences':", "case 'sequenceLoaded':", "case 'sequenceStoreError':"]) {
    assert.ok(src.includes(c), `缺序列消息路由 ${c}`);
  }
  for (const fn of [
    'addToSequence: function', 'buildSequencePayload: function', 'applySeqEvent: function',
    'runSequence: function', 'setView: function', 'hasSeqReport: function', 'stepRefProblems: function',
    'seqHasRunningStream: function', 'setSeqTab: function',
    'seqChunkCountText: function', 'seqMaxMsgsValue: function', 'streamIsCapped: function',
    'setSeqMaxMsgs: function',
    'isSeqStepOpen: function', 'toggleSeqStep: function',
  ]) {
    assert.ok(src.includes(fn), `缺序列方法 ${fn}`);
  }
  assert.ok(src.includes("view: 'services'"), 'workbench store 缺 view 默认态');
});

test('runSequence 早退:不可达/运行中在发 runSequence 消息之前拦下', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('runSequence: function');
  const end = src.indexOf('stopSequence: function', start);
  const body = src.slice(start, end);
  assert.ok(start >= 0 && end > start, '缺 runSequence');
  assert.ok(body.indexOf("connState === 'fail'") < body.indexOf('sendMessage'), '不可达早退必须在发消息前');
  assert.ok(body.indexOf('this.seqRunning') < body.indexOf('sendMessage'), '运行中早退必须在发消息前');
  assert.ok(body.includes("this.seqTab = 'report'"), '点运行必须切到报告 tab(0.3.62)');
  assert.ok(body.indexOf("this.seqTab = 'report'") < body.indexOf('sendMessage'), '切 tab 必须在发消息前');
});

test('固定 toast 居中不得依赖 transform(0.3.71):Alpine 过渡会内联写 transform 抵消 translateX', () => {
  const css = fs.readFileSync(path.resolve('media/runner/runner.css'), 'utf8');
  const start = css.indexOf('.refresh-notice {');
  assert.ok(start >= 0, '缺 .refresh-notice 规则');
  const end = css.indexOf('}', start);
  const rule = css.slice(start, end);
  // 进入过渡期间 Alpine 恒向内联写 transform:scale(...)(vendored alpine 实证),
  // 任何以 transform 居中/定位的元素都会被抵消到过渡结束才跳正
  assert.ok(!rule.includes('transform'), '.refresh-notice 不得用 transform 居中(toast 会延迟跳正)');
  assert.ok(rule.includes('margin-inline: auto'), '应改 left/right:0 + auto margin 的 transform-free 居中');
  assert.ok(rule.includes('position: fixed'), 'toast 须保持固定定位');
});

test('runner.css 结构完整:花括号配平且无复制粘贴残留的重复规则(0.3.71)', () => {
  const css = fs.readFileSync(path.resolve('media/runner/runner.css'), 'utf8');
  // 0.3.71 实证:文件尾部曾残留「孤立声明 + 多余 } + 三条重复规则」的编辑损坏,
  // CSS 容错会静默丢弃畸形片段,无任何测试能发现——这里做最小守卫。
  const opens = (css.match(/\{/g) ?? []).length;
  const closes = (css.match(/\}/g) ?? []).length;
  assert.equal(opens, closes, `花括号不配平(${opens} vs ${closes}):规则被截断或残留`);

  // 同选择器 + 同声明体且相距不远 = 复制粘贴残留(层叠细化是正当的:
  // 同选择器但声明体不同,如 .btn:disabled 后一条补 pointer-events)
  const ruleRe = /([.#:&\[\]\w][^{}]*?)\s*\{([^{}]*)\}/g;
  const seen: Array<{ sel: string; body: string; line: number }> = [];
  const dups: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = ruleRe.exec(css))) {
    const sel = m[1].trim();
    if (sel.startsWith('@') || sel.startsWith('/*')) continue;
    const body = m[2].replace(/\s+/g, ' ').trim();
    const line = css.slice(0, m.index).split('\n').length;
    const hit = seen.find((s) => s.sel === sel && s.body === body && Math.abs(s.line - line) < 40);
    if (hit) dups.push(`${sel}(第 ${hit.line} 与 ${line} 行)`);
    seen.push({ sel, body, line });
  }
  assert.deepEqual(dups, [], `复制粘贴残留的重复规则: ${dups.join(' | ')}`);
});

// ---- 0.3.70 UX 增强守卫 ----

test('流式中途出错保留已收 chunk(0.3.70):streamIsTreeable 不再因 error 隐藏,错误走独立横幅', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('streamIsTreeable: function');
  const end = src.indexOf('streamErrorText: function', start);
  assert.ok(start >= 0 && end > start, '缺 streamIsTreeable/streamErrorText');
  const body = src.slice(start, end);
  // 树可见性只取决于有无 chunk:不再检查 result 是否 error
  assert.ok(!body.includes("status !== 'error'"), 'streamIsTreeable 不得因结果出错而隐藏已收 chunk');
  assert.ok(src.includes('streamErrorText: function'), '缺错误文本助手(横幅数据源)');

  // getStreamBody 优先复制 chunk:出错时也只拷错误文本会把已收数据丢掉
  const gStart = src.indexOf('getStreamBody: function');
  const gEnd = src.indexOf('copyStreamResult: function', gStart);
  const gBody = src.slice(gStart, gEnd);
  assert.ok(
    gBody.indexOf('stream.chunks') < gBody.indexOf("status === 'error'"),
    'getStreamBody 必须先看 chunk,再退回错误文本',
  );
});

test('序列保存/删除不得在 webview 内 confirm(0.3.72):沙箱 iframe 未设 allow-modals,confirm() 被忽略且抛错', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  // 实证:点击删除报 "Ignored call to 'confirm()'. The document is sandboxed,
  // and the 'allow-modals' keyword is not set." —— 确认一律走宿主原生对话框,
  // webview 只负责发消息。
  assert.ok(!src.includes('window.confirm'), 'webview 内不得再出现 confirm()(沙箱禁用,调用即抛错)');
  assert.ok(!src.includes('seqOverwriteConfirm') && !src.includes('seqDeleteConfirm'), '失效的 webview 确认文案应已移除');

  const saveStart = src.indexOf('saveSequence: function');
  const saveEnd = src.indexOf('loadSequence: function', saveStart);
  const saveBody = src.slice(saveStart, saveEnd);
  assert.ok(saveBody.includes("type: 'saveSequence'"), '保存须直接发消息(确认在宿主侧)');

  const delStart = src.indexOf('deleteSequence: function');
  const delEnd = src.indexOf('showSeqNotice: function', delStart);
  const delBody = src.slice(delStart, delEnd);
  assert.ok(delBody.includes("type: 'deleteSequence'"), '删除须直接发消息(确认在宿主侧)');
});

test('原始 JSON / 树切换(0.3.70):toggleRaw + isRawOpen 齐备', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  assert.ok(src.includes('rawOpen: {}'), '缺 rawOpen 状态字典');
  assert.ok(src.includes('toggleRaw: function'), '缺 toggleRaw');
  assert.ok(src.includes('isRawOpen: function'), '缺 isRawOpen');
});

test('表单重置(0.3.70):resetForm 复位表单值并同步 JSON 页', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('resetForm: function');
  const end = src.indexOf('filteredServices: function', start);
  assert.ok(start >= 0 && end > start, '缺 resetForm');
  const body = src.slice(start, end);
  assert.ok(body.includes('initFieldValues'), '必须按 schema 重置为默认值');
  assert.ok(body.includes('setJsonText'), '必须同步复位 JSON 页文本(否则切过去直接发出旧值)');
  assert.ok(body.includes('setFormError'), '必须清掉旧校验问题');
});

test('在途调用实时计时(0.3.70):markLoading 记时 + tickElapsed 停表 + elapsedText 展示', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  assert.ok(src.includes('loadingSince: {}'), '缺 loadingSince 状态');
  assert.ok(src.includes('markLoading: function'), '缺 markLoading(置 loading 并记起始时间)');
  assert.ok(src.includes('tickElapsed: function'), '缺 tickElapsed(驱动重渲染 + 无在途即停表)');
  assert.ok(src.includes('elapsedText: function'), '缺 elapsedText');
  // 发送入口必须走 markLoading(而非裸 setLoading),否则不计时
  const submitStart = src.indexOf('submitCall: function');
  const submitEnd = src.indexOf('startStream: function', submitStart);
  assert.ok(src.slice(submitStart, submitEnd).includes('this.markLoading(key)'), 'submitCall 必须走 markLoading');
  const streamStart = src.indexOf('startStream: function');
  const streamEnd = src.indexOf('cancelStream: function', streamStart);
  assert.ok(src.slice(streamStart, streamEnd).includes('this.markLoading(key)'), 'startStream 必须走 markLoading');
});

test('搜索命中高亮 + 全部收起(0.3.70):nameSegments / collapseAllServices 齐备', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  assert.ok(src.includes('nameSegments: function'), '缺 nameSegments(高亮分段)');
  assert.ok(src.includes('collapseAllServices: function'), '缺 collapseAllServices');
  // 同源实跑:子串整段高亮 / 模糊按序高亮 / 未命中原样
  const start = src.indexOf('nameSegments: function');
  const end = src.indexOf('collapseAllServices: function', start);
  const impl = new Function(`return {${src.slice(start, end)}};`)() as {
    nameSegments(name: string, query: string): Array<{ text: string; hit: boolean }>;
  };
  assert.deepEqual(impl.nameSegments('ExecuteOpenLDProg', 'ldp'), [
    { text: 'ExecuteOpen', hit: false },
    { text: 'LDP', hit: true },
    { text: 'rog', hit: false },
  ]);
  assert.deepEqual(impl.nameSegments('ClickEnter', 'ce'), [
    { text: 'C', hit: true },
    { text: 'lick', hit: false },
    { text: 'E', hit: true },
    { text: 'nter', hit: false },
  ]);
  assert.deepEqual(impl.nameSegments('Greeter', 'zzz'), [{ text: 'Greeter', hit: false }]);
  assert.deepEqual(impl.nameSegments('Greeter', ''), [{ text: 'Greeter', hit: false }]);
});

test('服务器地址原地编辑(0.3.75):pageMeta 编辑三方法 + setServer 消息 + 模板锚点齐备', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  for (const fn of ['startEditServer() {', 'commitEditServer() {', 'cancelEditServer() {']) {
    assert.ok(src.includes(fn), `pageMeta 缺 ${fn}`);
  }
  assert.ok(src.includes('editingServer: false') && src.includes("serverDraft: ''"), '缺编辑态初始值');
  assert.ok(src.includes("sendMessage({ type: 'setServer', server: next })"), '确认须发 setServer 消息由 host 持久化');
  // Esc/Enter 收尾后 blur 兜底会再触达:commit 须早退防重复提交
  const cStart = src.indexOf('commitEditServer() {');
  const cBody = src.slice(cStart, src.indexOf('cancelEditServer() {', cStart));
  assert.ok(cBody.includes('if (!this.editingServer)'), 'commit 须按 editingServer 早退');
  assert.ok(cBody.includes('.trim()'), '提交值须 trim');

  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  for (const anchor of [
    'class="server-addr"',
    'class="server-edit"',
    '@click="startEditServer()"',
    '@keydown.enter="commitEditServer()"',
    '@keydown.escape="cancelEditServer()"',
    '@blur="commitEditServer()"',
    'x-ref="serverInput"',
  ]) {
    assert.ok(htmlSrc.includes(anchor), `模板缺锚点 ${anchor}`);
  }
});

test('config 消息路由(0.3.70):runner.* 改动实时纠正顶栏 server 与空态 protoDir', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  assert.ok(src.includes("case 'config':"), '缺 config 消息路由');
  const start = src.indexOf("case 'config':");
  const body = src.slice(start, src.indexOf('break;', start));
  assert.ok(body.includes('cfgStore.server = msg.server'), '必须更新顶栏 server');
  assert.ok(body.includes('cfgStore.protoDir = msg.protoDir'), '必须更新空态 protoDir');
});

test('config 消息(P0-6):下发 metadata 后重建未手工改过、非序列步级的 headers', () => {
  // 审计 P0-6:config 消息只带 server/protoDir;改了 runner.metadata 配置后
  // boot.metadata 与已初始化的 headers 行全部滞留旧值,下一次调用仍发旧 metadata。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const hStart = src.indexOf('getHeaders: function');
  const hEnd = src.indexOf('init: function', hStart);
  assert.ok(hStart >= 0 && hEnd > hStart, '缺 headers 助手块');
  const rStart = src.indexOf('function routeMessage(msg) {');
  const rEnd = src.indexOf('function workbenchStore() {', rStart);
  assert.ok(rStart >= 0 && rEnd > rStart, '缺 routeMessage/workbenchStore');

  const boot = { metadata: [{ key: 'auth', value: 'old' }] };
  const helpers = new Function('boot', `return { ${src.slice(hStart, hEnd)}\n };`)(boot) as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const comp = Object.assign(
    { headers: {} as Record<string, unknown>, headersDirty: {}, headersScoped: {} },
    helpers,
  ) as typeof helpers & {
    headers: Record<string, unknown>;
    headersDirty: Record<string, boolean>;
    headersScoped: Record<string, boolean>;
  };
  const store = { server: '', protoDir: '' };
  const route = new Function(
    'workbenchStore',
    'component',
    'boot',
    `${src.slice(rStart, rEnd)}\n return routeMessage;`,
  )(() => store, comp, boot) as (m: Record<string, unknown>) => void;

  // 服务页方法:从全局 metadata 初始化
  assert.deepEqual(comp.getHeaders('svc/SayHello'), [{ key: 'auth', value: 'old' }]);
  // 另一个服务页方法,全程不碰(未脏)
  assert.deepEqual(comp.getHeaders('svc/Other'), [{ key: 'auth', value: 'old' }]);
  // 序列步级覆盖:noGlobal,不初始化全局
  assert.deepEqual(comp.getHeaders(7, true), []);
  // 用户手工改过 svc/SayHello
  comp.setHeaderField('svc/SayHello', 0, 'value', 'manual');

  route({
    type: 'config',
    server: 'localhost:50051',
    protoDir: 'D:/protos',
    metadata: [{ key: 'auth', value: 'new' }, { key: 'trace', value: 't' }],
  });

  assert.equal(store.server, 'localhost:50051', '顶栏 server 仍须更新');
  assert.equal(store.protoDir, 'D:/protos', '空态 protoDir 仍须更新');
  assert.deepEqual(comp.getHeaders('svc/Other'), [
    { key: 'auth', value: 'new' },
    { key: 'trace', value: 't' },
  ], '未手工改过的 headers 必须按新 metadata 重建');
  assert.deepEqual(comp.getHeaders('svc/SayHello'), [{ key: 'auth', value: 'manual' }], '手工改过的不许被覆盖');
  assert.deepEqual(comp.getHeaders(7, true), [], '序列步级覆盖不受全局 metadata 影响');
  // 之后才展开的方法拿到的也是新 metadata
  assert.deepEqual(comp.getHeaders('svc/Fresh'), [
    { key: 'auth', value: 'new' },
    { key: 'trace', value: 't' },
  ], 'boot.metadata 必须同步更新');

  // 兼容旧宿主:消息里没有 metadata 时不得把已有行清空
  route({ type: 'config', server: 's2', protoDir: 'p2' });
  assert.deepEqual(comp.getHeaders('svc/Other'), [
    { key: 'auth', value: 'new' },
    { key: 'trace', value: 't' },
  ], '缺 metadata 字段时保持现状,不得清空');
  assert.equal(store.server, 's2');

  // 组件尚未就绪(Alpine 未 init):boot.metadata 仍须更新,否则之后才展开的方法还是旧值
  const boot2 = { metadata: [{ key: 'auth', value: 'old' }] };
  const routeNoComp = new Function(
    'workbenchStore',
    'component',
    'boot',
    `${src.slice(rStart, rEnd)}\n return routeMessage;`,
  )(() => store, null, boot2) as (m: Record<string, unknown>) => void;
  routeNoComp({ type: 'config', server: 's3', protoDir: 'p3', metadata: [{ key: 'trace', value: 't' }] });
  assert.deepEqual(boot2.metadata, [{ key: 'trace', value: 't' }], '组件未就绪时 boot.metadata 也必须同步');
});

test("str() 键必须有处可查:本地 STRING_DEFAULTS 或宿主 boot.strings 至少命中一处(0.3.70)", () => {  const src = fs.readFileSync(RUNNER_JS, 'utf8');

  // runner.js 里全部 str('key') 调用点
  const used = new Set<string>();
  const useRe = /\bstr\('([A-Za-z0-9_]+)'/g;
  let m: RegExpExecArray | null;
  while ((m = useRe.exec(src))) used.add(m[1]);
  assert.ok(used.size > 10, `str() 调用点扫描失效?仅 ${used.size} 个`);

  // 本地默认串(STRING_DEFAULTS 块)与宿主下发串(webviewHtml.ts 的 strings 对象)
  // 的键提取:值形态不限('...' 或 l10n.t('...')),注释行以 // 开头不匹配
  const defStart = src.indexOf('var STRING_DEFAULTS = {');
  assert.ok(defStart >= 0, '缺 STRING_DEFAULTS');
  const defEnd = src.indexOf('};', defStart);
  const localKeys = new Set<string>();
  const keyRe = /^\s{4}([A-Za-z0-9_]+):/gm;
  while ((m = keyRe.exec(src.slice(defStart, defEnd)))) localKeys.add(m[1]);

  // 宿主经 boot.strings 下发的键(webviewHtml.ts 的 strings 对象;静态 S 不进 webview,不算)
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  const strStart = htmlSrc.indexOf('const strings = {');
  assert.ok(strStart >= 0, 'webviewHtml.ts 缺 strings 对象');
  const strEnd = htmlSrc.indexOf('};', strStart);
  const hostKeys = new Set<string>();
  keyRe.lastIndex = 0;
  while ((m = keyRe.exec(htmlSrc.slice(strStart, strEnd)))) hostKeys.add(m[1]);

  const missing = [...used].filter((k) => !localKeys.has(k) && !hostKeys.has(k));
  assert.deepEqual(
    missing,
    [],
    `str() 键两处都查不到(webview 会显示原始键名): ${missing.join(', ')}`,
  );
});

test('序列报告折叠树(0.3.81):一元建树+根行种子展开,流式 chunk 树同窗,模板走 seq 树助手', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  // 一元:成功且带 data 建树,根行种子展开(与 applyCallResult 同构)
  const unaryStart = src.indexOf("case 'stepUnaryResult'");
  assert.ok(unaryStart >= 0, '缺 stepUnaryResult 分支');
  const unaryBody = src.slice(unaryStart, src.indexOf("case 'stepStreamEnd'", unaryStart));
  assert.ok(unaryBody.includes('window.ResultTree.buildResultTree(p.result.data)'), '一元步成功带 data 必须构建折叠树');
  assert.ok(unaryBody.includes("nodes: { '': true }"), '一元折叠树根行必须种子展开');
  // 流式:树行/字节数与 chunks 同窗口索引对齐
  const chunkStart = src.indexOf("case 'stepChunk'");
  const chunkBody = src.slice(chunkStart, src.indexOf("case 'stepUnaryResult'", chunkStart));
  assert.ok(chunkBody.includes('pushBounded(rep[ev.index].chunkTrees'), '流步必须同窗维护 chunkTrees');
  assert.ok(chunkBody.includes('pushBounded(rep[ev.index].chunkSizes'), '流步必须同窗维护 chunkSizes');
  // 模板按名调用的助手齐备
  for (const fn of ['seqTreeRows', 'seqToggleTreeNode', 'seqChunkSections', 'seqChunkTreeRows', 'toggleAllSeqReport']) {
    assert.ok(src.includes(fn + ': function'), '缺 ' + fn);
  }
  // 0.3.80 整行折叠已撤,模板与普通结果同构
  assert.ok(!src.includes('seqReportOpen'), '整行折叠态 seqReportOpen 应已移除');
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  assert.ok(htmlSrc.includes('seqTreeRows(entry.index)'), '模板一元须走 seqTreeRows');
  assert.ok(htmlSrc.includes('seqChunkSections(entry.index)'), '模板流式须走 seqChunkSections');
  assert.ok(!htmlSrc.includes('isSeqReportOpen'), '模板不得残留整行折叠调用');
});

test('搜索过滤定位(0.3.90):locateMethod 清词+展开卡+展开目标方法+center 滚动+闪高亮', () => {
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('locateMethod: function');
  assert.ok(start >= 0, '缺 locateMethod');
  const end = src.indexOf('ensureFormValues: function', start);
  const body = src.slice(start, end);
  // 不清过滤词则兄弟方法仍被隐藏,「看邻近」落空(与 tryApplyPrefill 清词同先例)
  assert.ok(body.includes("Alpine.store('search').query = ''"), '定位必须清搜索词恢复全量树');
  assert.ok(body.includes('expandedServices'), '定位必须展开所在服务卡');
  assert.ok(body.includes("'center'"), '定位必须 center 滚动,上下邻近方法可见');
  assert.ok(body.includes('locate-flash'), '定位必须挂瞬时闪高亮');
  // 用户修订:跳转后展开目标方法(定位即要看入参),表单初始化与 openMethod 同套
  assert.ok(body.includes('this.ensureFormValues(key, m)'), '展开前必须初始化表单值');
  assert.ok(body.includes('this.expandedMethod = key'), '跳转后必须展开目标方法');

  // 共享滚动 helper:openMethod 保持 start 落点 + 表单展开,locate 复用 center
  assert.ok(src.includes('scrollToMethodRow: function'), '缺 scrollToMethodRow 共享 helper');
  const openStart = src.indexOf('openMethod: function');
  const openBody = src.slice(openStart, src.indexOf('scrollToMethodRow: function', openStart));
  assert.ok(openBody.includes("this.scrollToMethodRow(id, method.name, 'start')"), 'openMethod 须保持 start 落点');
  assert.ok(openBody.includes('this.expandedMethod = key'), 'openMethod 须保持表单展开');

  // 模板侧:定位图标仅搜索态可见,.stop 防触发行展开,文案走 boot.strings
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  assert.ok(htmlSrc.includes('@click.stop="locateMethod(svc, m)"'), '模板缺定位入口');
  assert.ok(htmlSrc.includes('x-show="query.trim()"'), '定位图标须仅搜索词非空时显示');
  assert.ok(htmlSrc.includes("locate: l10n.t('Locate in full list')"), '定位文案须经 boot.strings 下发');
  const zh = JSON.parse(fs.readFileSync(path.resolve('l10n/bundle.l10n.zh-cn.json'), 'utf8')) as Record<string, string>;
  assert.equal(zh['Locate in full list'], '在全量列表中定位');
});

test('序列 runError 事件(0.3.91):applySeqEvent 收 runError 弹 err 通知,文案走 strings', () => {
  // 审计 H1 webview 层:引擎首载抛错经 runError 事件可见化,end 事件复位 seqRunning。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('applySeqEvent: function');
  assert.ok(start >= 0, '缺 applySeqEvent');
  const body = src.slice(start, src.indexOf('seqReportEntries: function', start));
  assert.ok(body.includes("'runError'"), '必须处理 runError 事件');
  assert.ok(body.includes('seqRunError'), '通知文案必须走 boot.strings');
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  assert.ok(htmlSrc.includes("seqRunError: l10n.t("), 'seqRunError 须经 l10n 下发');
});

test('seqRunError 占位符契约(P0-2):宿主模板须用命名 {message},否则 str() 把报错吞成空串', () => {
  // 审计 P0-2:模板写的是位置占位 {0},而 str() 只按 /\{(\w+)\}/ 替换 vars 里的命名键,
  // vars 只有 { message } → {0} 被替换成空串,用户看到「Sequence run failed: 」而看不到原因。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('var SEQ_STREAM_CAP_DEFAULT');
  const end = src.indexOf('// 模糊匹配', start);
  assert.ok(start >= 0 && end > start, '缺 STRING_DEFAULTS/str 块');
  const strStore: Record<string, string> = {};
  const impl = new Function(
    'Alpine',
    `${src.slice(start, end)}\n return { STRING_DEFAULTS, str };`,
  )({ store: (n: string) => (n === 'str' ? strStore : null) }) as {
    STRING_DEFAULTS: Record<string, string>;
    str: (k: string, v?: Record<string, unknown>) => string;
  };

  // 宿主实际下发的模板:从 webviewHtml.ts 源里取 l10n.t 源串,不靠猜
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  const m = /seqRunError:\s*l10n\.t\(\s*'([^']*)'\s*\)/.exec(htmlSrc);
  assert.ok(m, '缺 seqRunError 模板');
  const hostTemplate = m![1];
  assert.ok(hostTemplate.includes('{message}'), `seqRunError 模板须用命名占位 {message},实际为「${hostTemplate}」`);
  assert.ok(!/\{0\}/.test(hostTemplate), 'str() 只替换命名占位,位置占位 {0} 会被吞成空串');

  // 真跑:模拟宿主下发,走真实 str()
  strStore.seqRunError = hostTemplate;
  const text = impl.str('seqRunError', { message: 'EACCES: permission denied' });
  assert.ok(text.includes('EACCES: permission denied'), `具体报错被吞,实际文案:「${text}」`);

  // 宿主未下发该键时回退英文默认串,不得把原始键名当文案弹出去
  delete strStore.seqRunError;
  const fallback = impl.str('seqRunError', { message: 'EACCES: permission denied' });
  assert.ok(fallback.includes('EACCES: permission denied'), `缺英文兜底串,实际文案:「${fallback}」`);

  // zh 包同步换键(否则 i18n 守护会报滞留/缺失)
  const zh2 = JSON.parse(fs.readFileSync(path.resolve('l10n/bundle.l10n.zh-cn.json'), 'utf8')) as Record<string, string>;
  assert.ok(zh2[hostTemplate], `zh 包须含新源串「${hostTemplate}」`);
  assert.ok(!zh2['Sequence run failed: {0}'], 'zh 包不得滞留旧的位置占位键');
});

test('序列 end 事件 quiet(P0-1):具体诊断已在先,quiet 的结束不得再弹通知覆盖', () => {
  // 审计 P0-1:validationFailed / runError / 作用域拦截各自已弹了可操作的具体提示,
  // 紧随其后的 end(aborted) 又弹「序列已中止」把它顶掉——用户只看到笼统中止。
  // 引擎/宿主给这类 end 带 quiet:true,前端据此只复位状态、不弹通知。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf('applySeqEvent: function');
  const end = src.indexOf('seqReportEntries: function', start);
  assert.ok(start >= 0 && end > start, '缺 applySeqEvent/seqReportEntries');
  const body = src.slice(start, end);
  // 真跑行为:把方法体抽出来,配最小 this 与 str 桩
  const impl = new Function(
    'str',
    'SEQ_STREAM_CAP_DEFAULT',
    `return { ${body}\n };`,
  )(function (key: string) { return key; }, 100) as {
    applySeqEvent: (ev: Record<string, unknown>) => void;
  };
  const notices: Array<[string, string]> = [];
  const ctx = {
    seqRunning: true,
    seqStopping: true,
    seqStatus: '',
    seqReport: {} as Record<number, unknown>,
    seqTreeOpen: {} as Record<number, unknown>,
    showSeqNotice: function (text: string, kind: string) { notices.push([text, kind]); },
  };

  impl.applySeqEvent.call(ctx, { type: 'end', status: 'aborted', quiet: true });
  assert.deepEqual(notices, [], 'quiet 的 end 不得弹任何通知(原因已由前一个事件给出)');
  assert.equal(ctx.seqRunning, false, 'quiet 仍须复位 seqRunning');
  assert.equal(ctx.seqStopping, false, 'quiet 仍须复位 seqStopping');
  assert.equal(ctx.seqStatus, 'aborted', 'quiet 仍须记录最终状态');

  // 非 quiet 的结束事件照旧弹通知(回归保护:不能把所有 end 都静音)
  impl.applySeqEvent.call(ctx, { type: 'end', status: 'aborted' });
  assert.deepEqual(notices, [['seqAborted', 'err']]);
  notices.length = 0;
  impl.applySeqEvent.call(ctx, { type: 'end', status: 'completed' });
  assert.deepEqual(notices, [['seqCompleted', 'ok']]);
});

test('序列运行态守卫(0.3.91):运行中删/移/加载禁用,加载清旧报告', () => {
  // 审计 W2:报告按当前步索引对齐,运行中改步序或加载新序列都会挂错报告。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  // 注意子串陷阱:'removeStep: function' 内含 'moveStep: function',锚点须带行首缩进
  const rmStart = src.indexOf('removeStep: function');
  const mvStart = src.indexOf('\n      moveStep: function');
  const rm = src.slice(rmStart, mvStart);
  assert.ok(rm.includes('seqRunning'), 'removeStep 须守卫运行态');
  const mv = src.slice(mvStart, src.indexOf('saveSequence: function'));
  assert.ok(mv.includes('seqRunning'), 'moveStep 须守卫运行态');
  const ld = src.slice(src.indexOf('applySequenceLoaded: function'), src.indexOf('applySeqEvent: function'));
  assert.ok(ld.includes('this.seqReport = {}'), '加载命名序列必须清旧报告');
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  assert.ok(htmlSrc.includes(':disabled="sIdx === 0 || seqRunning"'), 'Up 按钮运行中禁用');
  assert.ok(htmlSrc.includes(':disabled="sIdx === seqSteps.length - 1 || seqRunning"'), 'Down 按钮运行中禁用');
  assert.ok(htmlSrc.includes(':disabled="seqRunning" @click="removeStep(sIdx)"'), 'Remove 运行中禁用');
  assert.ok(htmlSrc.includes(':disabled="seqRunning" @click="loadSequence(s.name)"'), '加载入口运行中禁用');
});

test('复制统一出口与撤销(0.3.91):拒绝有可见通知,徽章只挂成功,Reset/Remove 可撤销', () => {
  // 审计 W5/W6:六处裸 writeText 无拒绝处理、报告复制零反馈;Reset/Remove 单击不可恢复。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const ctStart = src.indexOf('function copyText(');
  assert.ok(ctStart >= 0, '缺统一剪贴板出口 copyText');
  const ctBody = src.slice(ctStart, src.indexOf('function showNotice(', ctStart));
  assert.ok(ctBody.includes('copyFailed'), '拒绝必须弹可见通知');
  assert.equal(src.split('navigator.clipboard.writeText').length - 1, 1, 'writeText 只允许出现在 copyText 内');
  // 方法体切片到方法结束(此前用固定 900 字符窗口,方法一加行就漏检)
  const crStart = src.indexOf('copySeqReport: function');
  assert.ok(crStart >= 0, '缺 copySeqReport');
  const cr = src.slice(crStart, src.indexOf('\n    };', crStart));
  assert.ok(cr.includes('seqReportCopied'), '报告复制成功须有反馈');
  const rf = src.slice(src.indexOf('resetForm: function'), src.indexOf('removeStep: function'));
  assert.ok(rf.includes("str('formReset')"), 'Reset 须弹带撤销的通知');
  const rm = src.slice(src.indexOf('removeStep: function'), src.indexOf('\n      moveStep: function'));
  assert.ok(rm.includes("str('stepRemoved')"), 'Remove 须弹带撤销的通知');
  assert.ok(src.includes('function showNotice(store, notice, kind, undoFn)'), 'showNotice 须支持撤销回调');
  assert.ok(src.includes('refreshNoticeUndo') && src.includes('undoNotice: function'), 'store 须暴露撤销入口');
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  assert.ok(htmlSrc.includes('@click="$store.workbench.undoNotice()"'), '通知区须有撤销按钮');
  assert.ok(htmlSrc.includes("undo: l10n.t('Undo')"), '撤销文案经 l10n');
  const zh = JSON.parse(fs.readFileSync(path.resolve('l10n/bundle.l10n.zh-cn.json'), 'utf8')) as Record<string, string>;
  for (const k of ['Undo', 'Form reset', 'Step removed', 'Restored', 'Copy failed — clipboard unavailable', 'Report copied']) {
    assert.ok(zh[k], `zh 包缺键: ${k}`);
  }
});

test('G5 体验接线(0.3.91):键盘/焦点/文案/语法色/复数齐备', () => {
  // 审计 W3/W4/W7/W9/W10/W11 的接线守卫。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const htmlSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  const css = fs.readFileSync(path.resolve('media/runner/runner.css'), 'utf8');
  // W3:分隔符与 utils 文案走 strings
  assert.ok(src.includes("join(str('listSeparator'))"), '问题清单分隔符须走 strings');
  const fm = fs.readFileSync(path.resolve('src/runner/utils/formMapping.ts'), 'utf8');
  assert.ok(!fm.includes('JSON 解析失败'), 'formMapping 不得直出中文');
  const ph = fs.readFileSync(path.resolve('src/runner/utils/placeholder.ts'), 'utf8');
  assert.ok(!ph.includes('不能引用'), 'placeholder 不得直出中文');
  // W4:复制图标与树行键盘等价
  const blocks = htmlSrc.split('class="copy-icon').slice(1).map((b) => b.slice(0, 260));
  assert.ok(blocks.length >= 3 && blocks.every((b) => b.includes('tabindex="0"')), '复制图标须键盘可达');
  for (const anchor of [
    '@keydown.enter.prevent.stop="copyServiceName(svc)"',
    '@keydown.enter.prevent.stop="copyMethodName(svcId(svc), m.name)"',
    '@keydown.enter.prevent.stop="row.children && row.children.length ? toggleTreeNode(svcId(svc), m.name, row.path) : null"',
    '@keydown.enter.prevent.stop="(row.children && row.children.length) || (row.enumValues && row.enumValues.length) ? toggleRow(rowKey(\'res\', row.path)) : null"',
    '@keydown.enter.prevent.stop="(sRow.children && sRow.children.length) || (sRow.enumValues && sRow.enumValues.length) ? toggleRow(rowKey(\'reqs\', sRow.path)) : null"',
  ]) {
    assert.ok(htmlSrc.includes(anchor), `缺键盘等价: ${anchor}`);
  }
  // W7:定位后焦点移交目标行
  const loc = src.slice(src.indexOf('locateMethod: function'), src.indexOf('ensureFormValues: function'));
  assert.ok(loc.includes('el.focus({ preventScroll: true })'), '定位后焦点须移交目标行');
  // W9:徽章入 strings + env-error 全文可达
  assert.ok(htmlSrc.includes('x-text="$store.str.streamBadge"'), 'stream 徽章须走 strings');
  assert.ok(htmlSrc.includes(':title="envErrorText()"'), 'env-error 截断须全文可达');
  // W10:字符串值独立语法色
  assert.ok(css.includes('--syn-string:'), '缺语法色 token');
  assert.ok(css.includes('.tree-value-string { color: var(--syn-string); }'), '字符串值不得挪用 danger');
  // W11:复数
  assert.ok(src.includes('methodCountLabel: function'), '缺复数计数方法');
  assert.ok(htmlSrc.includes('x-text="methodCountLabel(filteredMethods(svc).length)"'), '计数须走复数方法');
  assert.ok(!htmlSrc.includes('methodCountSuffix'), '固定后缀须移除');
  const zh = JSON.parse(fs.readFileSync(path.resolve('l10n/bundle.l10n.zh-cn.json'), 'utf8')) as Record<string, string>;
  for (const k of [
    'JSON parse failed: {0}', 'Top level must be a JSON object', '{0}: expected a JSON array, e.g. [1,2]',
    '{0}: JSON array parse failed', '{0}: expected base64 encoding', '{0}: not a valid number',
    'Not a valid stepN reference', 'Cannot reference the current step itself',
    'Cannot reference a later step that has not run yet', '; ', 'stream', 'bidi', 'client stream', ' method',
  ]) {
    assert.ok(zh[k], `zh 包缺键: ${k}`);
  }
});

test('流接收盒样式(0.3.92):独立盒 chrome 与提示,裸容器规则退役', () => {
  const css = fs.readFileSync(path.resolve('media/runner/runner.css'), 'utf8');
  assert.ok(css.includes('.stream-cap {'), '缺流接收盒规则');
  assert.ok(css.includes('.stream-cap-hint {'), '缺提示规则');
  assert.ok(!css.includes('.seq-maxmsgs {'), '裸容器规则须退役');
  assert.ok(css.includes('.seq-maxmsgs-input {'), '输入框样式保留');
  assert.ok(css.includes('.stream-cap .seq-maxmsgs-input { width: 96px;'), '盒内计数框须紧凑宽,压过 input[type=number] 的全宽规则');
});

test('撤销入口挂 store(0.3.91):pageMeta 作用域经 $store.workbench.undoNotice 触达', () => {
  // 实测曾发现 undoNotice 误插 pageMeta 组件 → 按钮点击无效;守卫挂载位置。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const storeStart = src.indexOf("Alpine.store('workbench'");
  const metaStart = src.indexOf("Alpine.data('pageMeta'");
  assert.ok(storeStart >= 0 && metaStart > storeStart, '缺 store/pageMeta 锚点');
  const storeBlock = src.slice(storeStart, metaStart);
  assert.ok(storeBlock.includes('undoNotice: function'), 'undoNotice 必须挂 workbench store');
  const metaBlock = src.slice(metaStart, src.indexOf("Alpine.data('homePage'"));
  assert.ok(!metaBlock.includes('undoNotice: function'), '不得误插 pageMeta 组件');
});

test('connState 命令式兜底退役(0.3.91):x-if 接管后不再手写 display', () => {
  // 审计 W8:兜底只补一处是症状 fix;x-if 结构性消除后命令式 display 应退役。
  const src = fs.readFileSync(RUNNER_JS, 'utf8');
  const start = src.indexOf("case 'connState'");
  assert.ok(start >= 0, '缺 connState 分支');
  const body = src.slice(start, src.indexOf("case 'seqEvent'", start));
  assert.ok(!body.includes('style.display'), '不得再命令式写 display');
  assert.ok(body.includes('connRestored') && body.includes('connLost'), '跃迁通知保留');
});
