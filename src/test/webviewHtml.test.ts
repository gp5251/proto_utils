import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { escapeInlineJson, generateNonce, renderWorkbenchHtml } from '../runner/webviewHtml';
import type { ServicesPayload } from '../runner/serviceRegistry';

const baseOptions = {
  cspSource: 'vscode-webview://test',
  stylesUri: 'vscode-webview://test/runner.css',
  runnerScriptUri: 'vscode-webview://test/runner.js',
  formMappingScriptUri: 'vscode-webview://test/formMapping.js',
  resultTreeScriptUri: 'vscode-webview://test/resultTree.js',
  placeholderScriptUri: 'vscode-webview://test/placeholder.js',
  alpineScriptUri: 'vscode-webview://test/alpine.min.js',
  server: 'localhost:50051',
  protoDir: 'D:/work/protos',
};

function render(extra: Partial<Parameters<typeof renderWorkbenchHtml>[0]> = {}): string {
  return renderWorkbenchHtml({ nonce: generateNonce(), ...baseOptions, ...extra });
}

test('generateNonce 每次生成不同的 nonce', () => {
  assert.notEqual(generateNonce(), generateNonce());
});

test('boot 内嵌 msgStrings(P0-3):utils 的 msg() 才有处可查,键为英文源串', () => {
  // 渲染产物里的 boot 必须真带上 msgStrings,且键与 utils 的 msg() 源串逐字一致。
  const html = render();
  const m = /window\.__PROTO_UTILS_BOOT__ = ([\s\S]*?);<\/script>/.exec(html);
  assert.ok(m, '缺 boot 内联脚本');
  const boot = JSON.parse(m![1]) as { msgStrings?: Record<string, string>; strings?: Record<string, string> };
  assert.ok(boot.msgStrings, 'boot 缺 msgStrings');
  assert.ok('Invalid array index "{0}"' in boot.msgStrings!, 'msgStrings 键必须是英文源串');
  // 给 runner.js str() 用的符号键表不得混入英文源串键(两条通道别混)
  assert.ok(!('Invalid array index "{0}"' in (boot.strings ?? {})), 'boot.strings 不该出现英文源串键');
});

test('nonce 同时出现在 CSP 与所有 script 标签', () => {
  const nonce = generateNonce();
  const html = render({ nonce });
  assert.ok(html.includes(`script-src 'nonce-${nonce}'`));
  const tags = html.match(/<script\b[^>]*>/g) ?? [];
  assert.ok(tags.length >= 3, `expected >=3 script tags, got ${tags.length}`);
  for (const tag of tags) {
    assert.ok(tag.includes(`nonce="${nonce}"`), `script tag missing nonce: ${tag}`);
  }
});

test('CSP: default-src none、style-src 放行 cspSource 与 unsafe-inline、无远端脚本源', () => {
  const html = render();
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes("style-src vscode-webview://test 'unsafe-inline'"));
  assert.ok(!html.includes('cdn.jsdelivr.net'));
  assert.ok(!html.includes('https://'), 'CSP/资源不得引用远端 URL');
});

test('asWebviewUri 资源(样式 + formMapping.js + resultTree.js + runner.js + alpine)均出现在 HTML', () => {
  const html = render();
  assert.ok(html.includes('href="vscode-webview://test/runner.css"'));
  assert.ok(html.includes('src="vscode-webview://test/formMapping.js"'));
  assert.ok(html.includes('src="vscode-webview://test/resultTree.js"'));
  assert.ok(html.includes('src="vscode-webview://test/runner.js"'));
  assert.ok(html.includes('src="vscode-webview://test/alpine.min.js"'));
});

test('双模式编辑器锚点:Tab 条/json-editor/sendFromEditor/formMapping 先于 runner.js 加载', () => {
  const html = render();
  assert.ok(html.includes('class="editor-tabs"'));
  assert.ok(html.includes('>Form</button>'));
  assert.ok(html.includes('>JSON</button>'));
  assert.ok(html.includes('class="json-editor"'));
  assert.ok(html.includes('class="json-error"'));
  assert.ok(html.includes('class="json-warning"'));
  assert.ok(html.includes('sendFromEditor(svcId(svc), m.name, m)'));
  // formMapping 必须先于 runner.js:runner.js 的状态机同步调用 window.FormMapping
  assert.ok(
    html.indexOf('formMapping.js') < html.indexOf('runner.js'),
    'formMapping.js 必须在 runner.js 之前加载',
  );
  // resultTree 同约:runner.js 折叠树方法同步调用 window.ResultTree
  assert.ok(
    html.indexOf('resultTree.js') < html.indexOf('runner.js'),
    'resultTree.js 必须在 runner.js 之前加载',
  );
});

test('响应 metadata 折叠块锚点:一元/流式结果区各一份,标题与行标签串进 boot', () => {
  const html = render();
  // 3 处:一元结果区 / 流式结果区 / Headers 行编辑器(设计债清理后 headers-block 死类已删)
  assert.equal(html.match(/class="resp-meta"/g)?.length, 3);
  assert.ok(html.includes('hasRespMeta(svcId(svc), m.name)'));
  assert.ok(html.includes('toggleRespMeta(svcId(svc), m.name)'));
  assert.ok(html.includes('respMetaEntries(svcId(svc), m.name)'));
  assert.ok(html.includes('Response metadata'));
  assert.ok(html.includes('respMetaHeader'));
  assert.ok(html.includes('respMetaTrailer'));
});

test('响应折叠树锚点:一元/流式各一份树 + 原始 pre 兜底;chunk 折叠条与树方法齐备', () => {
  const html = render();
  // 0.3.81 起序列报告区与普通结果同构各一份树:一元树/流式树均 2 处
  assert.equal(html.match(/class="result-body result-tree"/g)?.length, 2, '一元树恰好 2 处(普通+序列报告)');
  assert.equal(html.match(/class="stream-tree"/g)?.length, 2, '流式树恰好 2 处(普通+序列报告)');
  // 原始 <pre> 兜底仍在(错误/空流路径),一元与流式各 1;序列报告两处 seq-report-body
  // 死类删除后也归入此类,合计 4
  assert.equal(html.match(/class="result-body"/g)?.length, 4);
  for (const anchor of [
    'resultTreeAvailable(svcId(svc), m.name)',
    'resultTreeRows(svcId(svc), m.name)',
    'toggleTreeNode(svcId(svc), m.name, row.path)',
    'streamIsTreeable(svcId(svc), m.name)',
    'chunkSections(svcId(svc), m.name)',
    'chunkTreeRows(svcId(svc), m.name, sec.idx)',
    'toggleChunkTree(svcId(svc), m.name, sec.idx)',
    'tree-value-',
    // 0.3.42:全部展开/收起按钮(一元 + 流式各一对)
    'expandAllResult(svcId(svc), m.name)',
    'collapseAllResult(svcId(svc), m.name)',
    'expandAllChunks(svcId(svc), m.name)',
    'collapseAllChunks(svcId(svc), m.name)',
  ]) {
    assert.ok(html.includes(anchor), `缺少锚点: ${anchor}`);
  }
  assert.ok(html.includes('Expand all'));
  assert.ok(html.includes('Collapse all'));
  // 按方法锚点计数(0.3.70:改按锚点而非英文文案——「Collapse all services」
  // 按钮含 "Collapse all" 子串,按文案数会撞);一元/流式各一个全部展开、一个全部收起
  assert.equal(html.match(/expandAllResult\(/g)?.length, 1, '一元区恰好一个全部展开');
  assert.equal(html.match(/collapseAllResult\(/g)?.length, 1, '一元区恰好一个全部收起');
  assert.equal(html.match(/expandAllChunks\(/g)?.length, 1, '流式区恰好一个全部展开');
  assert.equal(html.match(/collapseAllChunks\(/g)?.length, 1, '流式区恰好一个全部收起');
});

test('内嵌 services 序列化防 </script> 注入', () => {
  const evil = '</script><script>alert(1)</script>';
  const services = [
    {
      name: evil,
      fullName: 'pkg.Evil',
      methods: [
        {
          name: 'Run',
          requestType: 'Req',
          responseType: 'Res',
          requestStream: false,
          responseStream: false,
          requestFields: [],
          responseSchemaRows: [],
        },
      ],
    },
  ] as unknown as ServicesPayload;
  const html = render({ initialServices: services });
  assert.ok(!html.includes(evil), 'raw </script> payload must not survive inlining');
  assert.ok(html.includes('\\u003c/script>'), 'escaped 序列应出现在内嵌 JSON 中');
});

test('escapeInlineJson 转义所有 <', () => {
  const json = escapeInlineJson({ a: '<b>', c: ['<<'] });
  assert.ok(!json.includes('<'));
  const parsed: { a: string } = JSON.parse(json);
  assert.equal(parsed.a, '<b>');
});

test('boot 数据内嵌 server 与 protoDir', () => {
  const html = render();
  assert.ok(html.includes('window.__PROTO_UTILS_BOOT__ = '));
  assert.ok(html.includes('localhost:50051'));
  assert.ok(html.includes('D:/work/protos'));
});

test('Headers 编辑器:行编辑锚点 + metadataDefault 注入 boot', () => {
  const html = render({ metadataDefault: [{ key: 'authorization', value: 'Bearer t' }] });
  assert.ok(html.includes('class="headers-editor"'));
  assert.ok(html.includes('addHeaderRow(methodKey(svcId(svc), m.name))'));
  assert.ok(html.includes('removeHeaderRow(methodKey(svcId(svc), m.name), hIdx)'));
  assert.ok(html.includes('setHeaderField(methodKey(svcId(svc), m.name), hIdx'));
  assert.ok(html.includes('"metadata":[{"key":"authorization","value":"Bearer t"}]'));
  // 缺省为空数组
  assert.ok(render().includes('"metadata":[]'));
});

test('loading 态:加载卡片与 spinner 标记', () => {
  const html = render();
  assert.ok(html.includes('id="proto-loading-card"'));
  assert.ok(html.includes('proto-loading-spinner'));
  assert.ok(html.includes('Parsing proto files'));
});

test('错误态:错误卡片标记与 errors 渲染', () => {
  const html = render();
  assert.ok(html.includes('id="proto-error-card"'));
  assert.ok(html.includes('Proto Load Errors'));
  assert.ok(html.includes('$store.workbench.errors'));
  // 0.3.40:出错点分段渲染(spot 段波浪线,x-text 结构化转义)
  assert.ok(html.includes('$store.workbench.errorSegs[eIdx]'));
  assert.ok(html.includes('seg.text'));
  assert.ok(html.includes('error-spot'));
});

test('空态:未找到服务与无匹配结果两种标记', () => {
  const html = render();
  assert.ok(html.includes('No services found'));
  assert.ok(html.includes('No matching results'));
  assert.ok(html.includes('empty-state'));
});

test('空态文案:CodeLens 零配置只覆盖自包含/同目录 import,跨目录根仍需 protoDir', () => {
  const html = render();
  assert.ok(html.includes('No workspace folder is open'), '前置:无工作区空态仍在');
  assert.match(html, /▶ Call lens above an rpc method/, '必须给出 CodeLens 这条出路');
  assert.match(html, /without configuration for self-contained files and same-directory imports/, '零配置适用范围必须说清');
  assert.match(
    html,
    /cross-directory import roots still require <code>protoUtils\.runner\.protoDir<\/code>/,
    '不得再把跨目录 import 也承诺成零配置',
  );
});

// ---- 单文件作用域(0.3.86):来源标识 + 作用域态空态 ----

test('设计债:全模板零静态内联样式(视觉一律进 runner.css)', () => {
  // 审计:此前只有 scope-chip 一处有守卫,内联样式散落 4 处(空态 h2 ×2、方法计数、报告标题)。
  // 这里做全文件守卫:只放行动态 :style 绑定(树行缩进等运行时计算值)。
  const html = render();
  const offenders = html.match(/<[^>]*\sstyle="[^"]*"[^>]*>/g) ?? [];
  assert.deepEqual(offenders, [], `静态内联样式必须清零,实际残留: ${offenders.join(' | ')}`);
});

test('顶栏来源标识(0.3.86):作用域态才显示,原生 button 点击发 clearScope,不用内联样式', () => {
  const html = render();
  const tag = html.match(/<button[^>]*class="[^"]*scope-chip[^"]*"[^>]*>/);
  assert.ok(tag, '顶栏必须有来源标识 chip');
  assert.ok(tag[0].includes('type="button"'), '原生 button:键盘可达性由浏览器负责,不必手补 role/tabindex');
  assert.ok(tag[0].includes('x-show="$store.workbench.scopedFile"'), '未收窄时不该出现,否则用户以为列表被过滤了');
  assert.ok(tag[0].includes('@click="clearScope()"'), '点击清除作用域,走组件方法(@alpinejs/csp 禁内联赋值)');
  assert.ok(!tag[0].includes('style='), '禁止内联样式:视觉一律进 runner.css');
  // 文件名是动态的,必须经组件方法求值(长路径要截断,不能整条塞进窄顶栏)
  assert.ok(html.includes('x-text="scopeFileName()"'), '文件名走组件方法');
});

test('来源 chip 与空态文件名都能悬浮查看完整路径', () => {
  const html = render();
  const chip = html.match(/<button[^>]*class="[^"]*scope-chip[^"]*"[^>]*>/);
  assert.ok(chip, '顶栏必须有来源 chip');
  assert.ok(chip[0].includes(':title="scopeClearTitle()"'), 'chip tooltip 必须由组件组合完整路径与清除说明');
  assert.ok(
    html.includes('<code x-text="scopeFileName()" :title="$store.workbench.scopedFile"></code>'),
    '作用域空态只显示 basename 时,也必须能悬浮查看完整路径',
  );
});

test('boot 内嵌当前作用域文件(0.3.86):作用域态下重建面板,首帧就带来源标识', () => {
  // 面板销毁后重开必走创建路径(retainContextWhenHidden 只保隐藏态);
  // 不内嵌就要等 host 补推 scope,首帧会闪一下「无来源」再跳成「有来源」。
  assert.ok(
    render({ scopedFile: 'D:/elsewhere/b.proto' }).includes('"scopedFile":"D:/elsewhere/b.proto"'),
    'boot 必须带上作用域文件',
  );
  assert.ok(render().includes('"scopedFile":null'), '未收窄时内嵌 null,webview 据此隐藏标识');
});

test('空态(0.3.86):作用域态给专属文案与「显示全部服务」出口,不再误导用户去配 protoDir', () => {
  const html = render();
  // 作用域态下列表为空 = 该文件没有 service 定义,与 protoDir 配得好不好毫无关系。
  // 沿用旧文案会让人去改一个根本不相干的设置。
  assert.ok(html.includes('$store.workbench.scopedFile') && /emptyScoped|No services are declared in/.test(html),
    '需要作用域态专属空态文案');
  const showAll = html.match(/<button[^>]*@click="clearScope\(\)"[^>]*>/g) ?? [];
  assert.ok(showAll.length >= 2, `空态里也要有清除出口(顶栏 chip + 空态按钮),实际 ${showAll.length} 处`);
  // 旧的两条 protoDir 文案必须让位:作用域态下同时显示会自相矛盾
  assert.match(html, /x-show="!\$store\.workbench\.scopedFile && \$store\.workbench\.protoDir"/, 'protoDir 文案仅在未收窄时显示');
  assert.match(html, /x-show="!\$store\.workbench\.scopedFile && !\$store\.workbench\.protoDir"/, '无工作区文案仅在未收窄时显示');
});

test('交互结构:搜索、刷新按钮、流式徽标、取消按钮、prefill 锚点 id', () => {
  const html = render();
  assert.ok(html.includes('x-model="$store.search.query"'));
  // 刷新走 Alpine.data 组件方法(csp Alpine 见不到 window 全局,postRefresh 入口已移除)
  assert.ok(html.includes('x-data="pageMeta"'));
  assert.ok(html.includes('@click="refresh()"'));
  // 0.3.76 刷新服务按钮移除:探测由打开首探/编辑地址后静默探/周期复探三路覆盖
  assert.ok(!html.includes('refreshServices()'), '刷新服务按钮须已移除');
  assert.ok(!html.includes('probingServices'), 'probingServices 绑定须随按钮移除');
  assert.ok(html.includes("$store.workbench.refreshing"));
  assert.ok(html.includes('method-stream-badge'));
  assert.ok(html.includes('copyServiceName(svc)'), '服务名旁复制 icon');
  assert.ok(html.includes('isServiceCopied(svc)'), '服务名复制反馈');
  assert.ok(html.includes('cancelStream(svcId(svc), m.name)'));
  assert.ok(html.includes(":id=\"'method-' + svcId(svc) + '-' + m.name\""));
  assert.ok(html.includes('requestStream'), 'client/bidi 方法禁用提示');
});

test('表单校验反馈锚点:发送前错误槽 + bytes 专用 base64 输入分支', () => {
  const html = render();
  assert.ok(
    html.includes('getFormError(methodKey(svcId(svc), m.name))'),
    '发送按钮区必须有表单问题清单展示槽',
  );
  assert.ok(html.includes("row.field.protoType === 'TYPE_BYTES'"), '缺 bytes 专用输入分支');
  assert.ok(html.includes("row.field.protoType !== 'TYPE_BYTES'"), '通用文本分支必须排除 BYTES');
  assert.ok(html.includes('Base64-encoded value'), 'bytes 提示文案(host 侧 l10n 源串)');
});

test('prefill miss 反馈锚点:通知卡片 + host 文案 + services 到达即清', () => {
  const html = render();
  assert.ok(html.includes('$store.workbench.prefillNotice'), '缺 miss 通知展示槽');
  // host 文案在 TS 源里(boot.strings 下发),渲染产物只含译文值
  const tsSrc = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  assert.ok(tsSrc.includes('prefillMiss: l10n.t('), 'host 侧必须下发 prefillMiss 文案');
});

test('服务器地址原地编辑(0.3.75):顶栏地址可点击切输入框,编辑提示走 host l10n', () => {
  const html = render();
  assert.ok(html.includes('class="server-addr"'), '缺可点击地址节点');
  assert.ok(html.includes('Click to edit server address'), '缺编辑提示 tooltip(host 侧 l10n 源串)');
  assert.ok(html.includes('x-show="!editingServer"'), '地址文本须受编辑态门控');
  assert.ok(html.includes('x-model="serverDraft"'), '输入框须绑定草稿');
  // 状态点原有绑定不得被编辑改造破坏
  assert.ok(html.includes('class="dot" :class="$store.workbench.connState"'), '状态点绑定须保留');
});

test('顶栏连接状态点(0.3.54):绑定 connState 三态,不可达提示文案进 boot.strings', () => {
  const html = render();
  // 状态点颜色走 :class 绑定(unknown=灰/ok=绿/fail=红),不再是静态绿点
  assert.ok(html.includes('class="dot" :class="$store.workbench.connState"'), '状态点必须绑定 connState');
  assert.ok(html.includes("$store.workbench.connState === 'fail'"), '缺不可达提示的显隐门控');
  assert.ok(html.includes('connUnreachable'), '缺不可达文案键');
  assert.ok(html.includes('Server unreachable'), 'boot.strings 缺不可达文案值');
});

test('不可达禁发(0.3.54):发送按钮 disabled 含 sendBlocked,就地提示复用 unsupported-hint', () => {
  const html = render();
  // 0.3.96(P0-5):改走 sendBlocked()——探测抛错带 reason 时必须放行,让真实错误从调用面报出
  assert.ok(
    html.includes(":disabled=\"isLoading(svcId(svc), m.name) || m.requestStream || sendBlocked()\""),
    '发送按钮 disabled 必须走 sendBlocked()',
  );
  // 提示与按钮同容器,复用 unsupported-hint 样式(CSS 零改动);0.3.91(W8)改 x-if 增删
  assert.ok(
    html.includes('<template x-if="$store.workbench.connState === \'fail\'"><p class="unsupported-hint" x-text="$store.str.svcUnavailable"></p></template>'),
    '缺不可达就地提示槽(x-if 增删,结构性消除 display 残留)',
  );
  assert.ok(html.includes('Service unavailable'), 'boot.strings 缺禁发提示文案值');
  // 0.3.57:跃迁瞬时提醒文案
  assert.ok(html.includes('Connection restored') && html.includes('Connection lost'), 'boot.strings 缺跃迁提醒文案');
});

test('历史行标记(P1-12):走 historyMark/historyMarkClass,cancelled 有中性态', () => {
  const html = render();
  assert.ok(html.includes('x-text="historyMark(he)"'), '历史标记必须走组件方法(CSP 禁内联三元嵌套)');
  assert.ok(html.includes(':class="historyMarkClass(he)"'), '历史标记颜色必须走组件方法');
  assert.ok(!html.includes("he.ok ? '\u2713' : '\u2717'"), '不得再用 ok 二值渲染');
});

test('JSON 页语义说明(P1-13):null = 清空必须写在界面上', () => {
  const html = render();
  assert.ok(html.includes('class="json-hint"'), 'JSON 页缺语义说明槽');
  assert.match(html, /null[^<]*clear/i, '说明必须点明 null 会清空字段');
});

test('可访问性:server-addr 补 Space(其余热区都是 Enter+Space)', () => {
  const html = render();
  const i = html.indexOf('class="server-addr"');
  assert.ok(i >= 0, '缺 server-addr');
  const tag = html.slice(i, html.indexOf('</span>', i));
  assert.ok(tag.includes('@keydown.enter'), '缺 Enter');
  assert.ok(tag.includes('@keydown.space'), '缺 Space(全文件其余 18 处热区都是 Enter+Space)');
});

test('可访问性:序列报告树行键盘可达', () => {
  const html = render();
  // 审计:序列报告树行只有 @click.stop,服务页同类树行有 tabindex + Enter/Space
  const rows = html.match(/<div\s+class="tree-row"[\s\S]*?>/g) ?? [];
  const seqRows = rows.filter((r) => r.includes('seqToggleTreeNode'));
  assert.ok(seqRows.length >= 2, `应抓到序列报告树行(一元 + chunk 各一处),实际 ${seqRows.length}`);
  for (const row of seqRows) {
    assert.ok(row.includes('role="button"'), '序列树行缺 role=button');
    assert.ok(row.includes('tabindex="0"'), '序列树行缺 tabindex');
    assert.ok(row.includes('@keydown.enter'), '序列树行缺 Enter');
    assert.ok(row.includes('@keydown.space'), '序列树行缺 Space');
  }
});

test('可访问性:纯图标 × 移除按钮必须有可读名称', () => {
  const html = render();
  const buttons = html.match(/<button[^>]*class="btn btn-secondary btn-xs header-remove"[^>]*>×<\/button>/g) ?? [];
  assert.ok(buttons.length >= 3, `应抓到 3 处纯图标移除按钮,实际 ${buttons.length}`);
  for (const b of buttons) {
    assert.ok(b.includes('aria-label='), `纯图标按钮缺 aria-label:${b}`);
    assert.ok(b.includes('title='), `纯图标按钮缺 title:${b}`);
  }
});

test('x-show 与 :style 不得同元素:services 重推后 :style 字符串重赋值会抹掉 x-show 的 display:none(空白行回归守卫)', () => {
  const html = render();
  // 抓所有开标签(含跨行),任何元素同时带 x-show 与 :style 即违规
  const tags = html.match(/<[a-z]+[^>]*>/gs) ?? [];
  const violations = tags.filter((t) => /x-show=/.test(t) && /:style=/.test(t));
  assert.deepStrictEqual(violations, [], `以下元素同时携带 x-show 与 :style:\n${violations.join('\n')}`);
  // 修复后的可见性门控:display:none 由 :style 三元式 false 分支给出
  assert.ok(html.includes(`? 'padding-left:' + (row.depth * 14) + 'px' : 'display: none'`), 'field-group 的 kind 门控应折进 :style');
  assert.ok(html.includes(`? 'margin-bottom: 10px; padding-left:' + (row.depth * 14 + 24) + 'px' : 'display: none'`), '请求嵌套 schema-block 的展开门控应折进 :style');
});

test('序列视图锚点(0.3.59):视图切换/加入序列/运行控制/报告 + placeholder.js 先于 runner.js', () => {
  const html = render();
  assert.ok(html.includes('src="vscode-webview://test/placeholder.js"'));
  assert.ok(html.indexOf('placeholder.js') < html.indexOf('runner.js'), 'placeholder.js 必须在 runner.js 之前加载');
  assert.ok(html.includes('class="view-tabs"'), '缺视图切换 tab 条');
  assert.ok(html.includes("setView('sequence')"), '缺切到序列视图入口');
  assert.ok(html.includes('addToSequence(svc, m)'), '方法行缺“加入序列”按钮');
  for (const anchor of [
    'runSequence()', 'stopSequence()', 'saveSequence()', 'endSeqStream()',
    'seqReportEntries()', 'hasSeqReport()', 'stepRefProblems(step, sIdx)',
    'loadSequence(s.name)', 'deleteSequence(s.name)',
    "$store.workbench.view === 'sequence'",
  ]) {
    assert.ok(html.includes(anchor), `缺序列锚点: ${anchor}`);
  }
  // 序列枚举 select 必须 option 级 :selected(预填值在 options 渲染前赋值会被丢弃,0.3.62)
  assert.ok(html.includes(':selected="getFieldValue(step.id, row.path) === ev.name"'), '序列枚举缺 option 级 :selected');
  assert.ok(html.includes(':selected="!getFieldValue(step.id, row.path)"'), '序列枚举占位 option 缺 :selected');
  // 常驻控件条上的「结束并继续」(报告行内按钮随 chunk 重渲染可能吞点击,0.3.62)
  assert.ok(html.includes('x-show="seqHasRunningStream()"'), '缺常驻控件条的结束并继续按钮');
  // 0.3.62 停止反馈:停止/结束按钮绑定 seqStopping 禁用并换「正在停止…」文案
  assert.ok(html.includes(':disabled="seqStopping"'), '停止/结束按钮须绑定 seqStopping 禁用');
  assert.ok(html.includes('Stopping…'), '缺正在停止文案');
  // 序列内二级 tab(0.3.62):步骤/报告分容器 + 报告空态 + 复制报告移入报告 tab
  assert.ok(html.includes("seqTab === 'steps'") && html.includes("seqTab === 'report'"), '缺序列二级 tab 门控');
  assert.ok(html.includes("setSeqTab('report')"), '缺切到报告 tab 入口');
  assert.ok(html.includes('x-show="!hasSeqReport()"'), '缺运行报告空态');
  // 0.3.64 步级 metadata 覆盖 + 步级/服务页流接收上限 + capped 完成态(全局 seqStreamChunkLimit 已移除)
  assert.ok(html.includes('getHeaders(step.id, true)'), '序列步级 Headers 覆盖编辑器须不初始化全局');
  assert.ok(html.includes('seqMaxMsgs[step.id]'), '序列步级缺最大消息数输入');
  assert.ok(html.includes('setSeqMaxMsgs(step.id, $event.target.value)'), '上限输入须走组件方法(@alpinejs/csp 不支持内联赋值)');
  assert.ok(!html.includes('seqMaxMsgs = Object.assign'), '模板不得内联 Object.assign 赋值(CSP 求值器不生效)');
  assert.ok(html.includes('seqMaxMsgs[methodKey(svcId(svc), m.name)]'), '服务页流方法缺最大消息数输入');
  assert.ok(html.includes('streamIsCapped('), '缺收满自动停的完成态判定');
  assert.ok(html.includes('seqChunkCountText(entry)'), '报告行缺 chunk 计数');
  // 0.3.67 回到顶部浮动按钮
  assert.ok(html.includes('class="back-top"'), '缺回到顶部浮动按钮');
  assert.ok(html.includes('@click="backToTop()"'), '回到顶部按钮缺点击绑定');
  assert.ok(html.includes('x-show="$store.workbench.backTop"'), '回到顶部按钮须受滚动阈值门控');
  // 0.3.63 步骤入参默认折叠:入参区 x-show 折叠态 + 标题/图标可切换 + 占位符告警在折叠外
  assert.ok(html.includes('x-show="isSeqStepOpen(step.id)"'), '步骤入参区须受折叠态门控');
  assert.ok(html.includes('@click="toggleSeqStep(step.id)"'), '缺步骤折叠切换入口');
});

test('boot.strings 必须覆盖 HTML 里全部 $store.str.* 引用(漏键 = 空文案按钮,0.3.73)', () => {
  const html = render();
  const refs = [...new Set([...html.matchAll(/\$store\.str\.(\w+)/g)].map((m) => m[1]))];
  assert.ok(refs.length > 0, '应至少引用若干 $store.str 键');
  const m = /window\.__PROTO_UTILS_BOOT__ = (\{[\s\S]*?\});<\/script>/.exec(html);
  assert.ok(m, '缺 boot 内嵌脚本');
  const strings: Record<string, unknown> = JSON.parse(m![1]).strings;
  const missing = refs.filter((key) => !(key in strings));
  assert.deepEqual(missing, [], `boot.strings 缺键(引用处将渲染空文案): ${missing.join(', ')}`);
});

test('0.3.70 UX 锚点:流错误横幅、原始 JSON 切换、表单重置、实时计时、搜索高亮、全部收起', () => {
  const html = render();
  // A2:流式中途出错,错误横幅与已收 chunk 树并存(不再互斥顶替)
  assert.ok(html.includes('streamErrorText(svcId(svc), m.name)'), '缺流错误横幅数据源');
  assert.ok(html.includes('class="json-error stream-error-banner"'), '缺流错误横幅节点');
  // B5:一元/流式各一份原始 JSON 切换按钮
  assert.equal(html.match(/toggleRaw\(methodKey\(svcId\(svc\), m\.name\)\)/g)?.length, 2, '一元与流式各一个 Raw 切换');
  assert.ok(html.includes('$store.str.rawTab') && html.includes('$store.str.treeTab'), 'Raw/Tree 按钮文案走 boot.strings');
  // B6:表单重置
  assert.ok(html.includes('resetForm(methodKey(svcId(svc), m.name), m)'), '缺表单重置入口');
  // 0.3.71:重置须在 表单/JSON 同一行(此前在底部发送按钮列,长表单要滚到底)
  const tabsBlock = html.slice(
    html.indexOf('class="editor-tabs"'),
    html.indexOf('showFormPane(methodKey(svcId(svc), m.name), m)'),
  );
  assert.ok(tabsBlock.includes('resetForm(methodKey(svcId(svc), m.name), m)'), '重置按钮须在 表单/JSON 同一行');
  assert.ok(tabsBlock.includes('editor-tabs-group'), '两个 tab 须包 group(父级 space-between 否则被推向两端)');
  // B7:一元/流式在途实时计时
  assert.equal(html.match(/elapsedText\(methodKey\(svcId\(svc\), m\.name\)\)/g)?.length, 2, '一元与流式各一处计时展示');
  // C11:服务名/方法名搜索命中高亮 + 全部收起服务
  assert.ok(html.includes('nameSegments(svc.name, query)'), '服务名缺搜索高亮');
  assert.ok(html.includes('nameSegments(m.name, query)'), '方法名缺搜索高亮');
  assert.ok(html.includes("'search-hit': seg.hit"), '缺高亮样式类绑定');
  assert.ok(html.includes('collapseAllServices()'), '缺全部收起服务入口');
});

test('0.3.78 P0/P1 UI 锚点:环境、历史、grpcurl、WKT、断言与 client/bidi 会话', () => {
  const html = render();
  for (const anchor of [
    "setEnvironment($event.target.value)",
    'editEnvironments()',
    'historyFor(svcId(svc), m.name)',
    'restoreHistory(svcId(svc), m.name, m, he)',
    'copyGrpcurl(svcId(svc), m.name, m)',
    'wktPlaceholder(row.wkt)',
    'setTimestampNow(methodKey(svcId(svc), m.name), row.path)',
    'addAssert(step.id)',
    'entry.assertions',
    'openDuplex(svcId(svc), m.name)',
    'halfCloseDuplex(svcId(svc), m.name)',
  ]) assert.ok(html.includes(anchor), `缺 UI 锚点: ${anchor}`);
  assert.ok(html.includes("m.responseStream || m.requestStream"), 'client/bidi 响应须复用流结果区');
  assert.ok(!html.includes('Client-streaming and bidi-streaming methods are not supported yet'), '旧的不支持提示必须移除');
});

test('服务表单枚举下拉(0.3.91):option 级 :selected 自判选中,弃 select 级 :value', () => {
  // 审计 W1:select 级 :value 先于 x-for options 渲染赋值被浏览器丢弃 →
  // 重展开/定位跳入已填枚举显示占位符但 Send 发旧值。序列模板 0.3.62 已用 option 级 :selected 修过同款。
  const html = render();
  const start = html.indexOf('class="enum-select"');
  assert.ok(start >= 0, '缺枚举下拉');
  const block = html.slice(start, html.indexOf('</select>', start));
  assert.ok(block.includes(':selected="getFieldValue('), 'option 必须渲染时自判选中');
  assert.ok(block.includes(':selected="!getFieldValue('), '占位 option 亦须 :selected 自判');
  assert.ok(!block.includes(':value="getFieldValue('), 'select 级 :value 先于 options 渲染会被丢弃,不得保留');
});

test('connState 残留类(0.3.91):conn-hint 与 svcUnavailable 改 x-if,结构性消除 display 残留', () => {
  // 审计 W8:x-show 靠内联 display 收敛,长会话曾实证残留; x-if 增删元素,无残留面。
  const html = render();
  const n = html.split('<template x-if="$store.workbench.connState === \'fail\'">').length - 1;
  assert.ok(n >= 3, `conn-hint + 两处 svcUnavailable 须 x-if,实际 ${n}`);
  assert.ok(!html.includes('class="conn-hint" x-show'), 'conn-hint 不得再靠 x-show');
  assert.ok(!html.includes('x-show="$store.workbench.connState'), 'connState 显隐不得再靠 x-show');
});

test('流接收设置独立成盒(0.3.92):消息数与请求参数区一眼可分', () => {
  // 用户修订:最大消息数此前裸排在参数区尾部,形似请求字段;改带标题的设置盒。
  const html = render();
  assert.ok(html.includes('<div class="stream-cap" x-show="m.responseStream">'), '服务页流接收盒');
  assert.ok(html.includes('<div class="stream-cap" x-show="step.responseStream">'), '序列步流接收盒');
  assert.ok(!html.includes('<div class="seq-maxmsgs"'), '裸容器须移除');
  assert.ok(html.includes('class="stream-cap-head"'), '盒须有标题行');
  assert.ok(html.includes('class="stream-cap-hint"'), '盒须有语义提示(收满自停/0 不限)');
  const cap = html.indexOf('<div class="stream-cap" x-show="m.responseStream">');
  assert.ok(cap > html.indexOf('class="json-editor"'), '须在参数编辑区之后');
  assert.ok(cap < html.indexOf('@click="sendFromEditor(svcId(svc), m.name, m)"'), '须在发送动作之前');
  const srcTs = fs.readFileSync(path.resolve('src/runner/webviewHtml.ts'), 'utf8');
  assert.ok(srcTs.includes("streamCapTitle: l10n.t('Stream receive')"), '标题经 l10n');
  // 设置盒在 form 内:计数输入框回车不得误触提交发送(参数区回车发送是既定便利,设置项不是)
  assert.ok((html.match(/@keydown\.enter\.prevent\n/g) || []).length >= 2, '两处计数输入框须防回车误发送');
  const zh = JSON.parse(fs.readFileSync(path.resolve('l10n/bundle.l10n.zh-cn.json'), 'utf8')) as Record<string, string>;
  assert.ok(zh['Stream receive'], 'zh 包缺流接收标题');
  assert.ok(zh['Auto-stops at limit · 0 = unlimited'], 'zh 包缺流接收提示');
});

test('repeated 数字表单输入(0.3.95):number[] 走文本框收 JSON 数组,number 框 sanitize 吞 [1,2,3] 成 123', () => {
  // 根因回归:type="number" 的浏览器值 sanitize 会剥掉 [ , ](实测 insertText "[1,2,3]" → "123"),
  // 数组文本永远到不了 formParser/validateFormValues 的 repeated 槽位(JSON 数组字符串)。
  const html = render();
  // 单值数字输入框分支必须排除 repeated(服务页 + 序列各一处)
  assert.equal(
    html.match(/row\.field\.type === 'number' && row\.field\.label !== 'repeated'/g)?.length,
    2,
    '服务页与序列的 number 输入分支须排除 repeated',
  );
  for (const m of html.matchAll(/<template x-if="[^"]*row\.field\.label !== 'repeated'">\s*<input\s+type="(\w+)"/g)) {
    assert.equal(m[1], 'number', '单值数字仍须 number 输入框');
  }
  // repeated 数字独立文本框分支(服务页 + 序列各一处),带数组示例占位
  assert.equal(
    html.match(/row\.field\.type === 'number' && row\.field\.label === 'repeated'/g)?.length,
    2,
    '服务页与序列缺 repeated 数字文本框分支',
  );
  assert.equal(html.match(/placeholder="\[1, 2, 3\]"/g)?.length, 2, 'repeated 数字框须带数组示例占位');
  for (const m of html.matchAll(/<template x-if="[^"]*row\.field\.label === 'repeated'">\s*<input\s+type="(\w+)"/g)) {
    assert.equal(m[1], 'text', 'repeated 数字输入必须 type=text,否则数组语法被 sanitize 吞掉');
  }
});
