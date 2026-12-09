/* RPC 工作台 Webview 脚本 —— Alpine 组件移植自 rpc_runner views/home.ejs。
   网络点全部改为 postMessage:
     fetch /api/call            → {type:'call'} / {type:'callStream'} / {type:'cancelStream'}
     fetch /api/services/status → 取消轮询,扩展推送 {type:'services'} / {type:'loadError'}
     EventSource /api/events    → 扩展推送刷新;顶栏「刷新」按钮发 {type:'refresh'}
   协议见 src/runner/webviewPanel.ts 的 WebviewToWorkbench / WorkbenchToWebview。 */
(function () {
  'use strict';

  var vscode = acquireVsCodeApi();
  var boot = window.__PROTO_UTILS_BOOT__ || {};

  // 0.3.65 序列/服务页流接收上限缺省(与宿主 config.ts DEFAULT_SEQ_STREAM_CHUNK_LIMIT 同步);0 = 不限
  var SEQ_STREAM_CAP_DEFAULT = 100;

  // UI 文案:host 在 boot.strings 里按显示语言下发,缺键回退英文默认;{name} 占位符运行时替换。
  var STRING_DEFAULTS = {
    copy: 'Copy',
    copied: 'Copied',
    locate: 'Locate in full list',
    refreshed: 'Refreshed · {count} services',
    refreshedErrors: 'Refreshed · {count} services · {errors} parse errors',
    chunkCount: '{count} messages',
    ignored: 'Ignored: {fields}',
    emptyLoadError: 'Unknown load error (empty message)',
    scopeClearHint: 'Showing only the interfaces declared in this file (opened via the ▶ Call lens). Click to show every service in the proto directory.',
    prefillMiss: 'Call target not found: {service} · {method}. If you just added or renamed this rpc, save the .proto file first, then click Refresh.',
    connUnreachable: 'Server unreachable',
    svcUnavailable: 'Service unavailable — click Refresh to retry',
    connRestored: 'Connection restored',
    connLost: 'Connection lost',
    // 0.3.64 服务页流收满上限瞬时通知(0.3.70 补默认串:曾两处都缺,toast 显示原始键名)
    streamCapReached: 'Reached {count} messages — auto-stopped',
    // 调用序列(0.3.59,ADR-0012)
    seqNameRequired: 'Enter a sequence name to save',
    seqAdded: 'Added to sequence: {method}',
    seqEmpty: 'Sequence has no steps',
    seqLoadMiss: 'Sequence not found',
    seqValidationFailed: '{count} step(s) reference missing methods. Sequence not started.',
    seqCompleted: 'Sequence completed',
    seqAborted: 'Sequence aborted at a failed step',
    seqStopped: 'Sequence stopped',
    // 0.3.96(P0-2):宿主模板用命名占位,缺键时回退英文默认串(否则 toast 显示原始键名)
    seqRunError: 'Sequence run failed: {message}',
    // 0.3.96(P1-8):复制序列报告时点明被有界窗口挤出的早期消息条数
    seqDroppedNote: '[{count} earlier messages dropped — only the most recent are kept]',
    // 0.3.78 环境/历史/grpcurl/WKT/断言/client·bidi 流
    envFileError: 'environments.json: {error}',
    grpcurlCopied: 'grpcurl command copied',
    grpcurlFailed: 'Copy as grpcurl failed: {error}',
    historyRestored: 'Restored from history',
    duplexSent: '{count} sent',
    assertActual: 'actual: {value}',
    wktTimestamp: 'RFC 3339, e.g. 2024-01-01T00:00:00Z',
    wktDuration: 'e.g. 1.5s',
    wktBool: 'true / false',
    wktValue: 'Value (empty = unset)',
  };

  // 0.3.78 序列断言运算符(与宿主 sequenceStore.ts ASSERT_OPS 同步);exists 类不需要期望值
  var ASSERT_OPS = [
    { op: 'eq', label: '==' },
    { op: 'neq', label: '!=' },
    { op: 'contains', label: 'contains' },
    { op: 'exists', label: 'exists' },
    { op: 'notExists', label: 'not exists' },
    { op: 'lt', label: '<' },
    { op: 'gt', label: '>' },
  ];

  function str(key, vars) {
    var store = typeof Alpine !== 'undefined' ? Alpine.store('str') : null;
    var template = (store && store[key]) || STRING_DEFAULTS[key] || key;
    if (!vars) return template;
    return template.replace(/\{(\w+)\}/g, function (_, k) {
      return vars[k] != null ? String(vars[k]) : '';
    });
  }

  // 模糊匹配:query 字符按序出现在 target 中即命中(子序列,大小写不敏感)。
  // 子串命中是子序列的子集——替换 includes 不丢旧匹配,只多不少。
  function fuzzyMatch(query, target) {
    if (!query || !target) return !query;
    var lower = target.toLowerCase();
    var qi = 0;
    for (var ti = 0; ti < lower.length && qi < query.length; ti++) {
      if (lower[ti] === query[qi]) qi++;
    }
    return qi === query.length;
  }

  // 服务名命中:短名走模糊;fullName(包限定名)只收「子串」或「单个点分段内模糊」。
  // 整串 fullName 跑跨段子序列会让短词散字命中包名段(trace → au[t]oshop.p[r]oject.v1.[a]utoshop.[c]ommunicat[e]...),
  // 全部服务命中、filteredMethods 又因服务命中返回全方法——过滤列表看似完全无效(0.3.58 实证)。
  // ponytail:跨段子序列有意不收;包名检索走子串(含点),段内容错走 fuzzy,天花板是段内打散顺序仍命中。
  function matchServiceName(query, svc) {
    if (fuzzyMatch(query, svc.name)) return true;
    if (!svc.fullName) return false;
    var lower = svc.fullName.toLowerCase();
    if (lower.indexOf(query) > -1) return true;
    return lower.split('.').some(function (seg) {
      return fuzzyMatch(query, seg);
    });
  }

  // webview postMessage 走结构化克隆:Alpine 的响应式数据是 Proxy,直接发会
  // DataCloneError(调用卡死在发送中的根因)。所有出站消息一律先深克隆为纯对象。
  // 注意不能覆写 vscode.postMessage —— acquireVsCodeApi 返回的对象是只读的。
  function sendMessage(message) {
    vscode.postMessage(JSON.parse(JSON.stringify(message)));
  }

  // homePage 组件实例(alpine:init 后可用)与待应用的 prefill。
  // prefill 可能先于 services 到达(CodeLens 入口),先存起来,services 到达后应用。
  var component = null;
  var pendingPrefill = null;

  window.addEventListener('message', function (event) {
    routeMessage(event.data);
  });

  // 0.3.67 回到顶部浮动按钮:滚动超阈值才显示;passive 不阻滚动
  var BACK_TOP_THRESHOLD = 320;
  window.addEventListener('scroll', function () {
    var store = typeof Alpine !== 'undefined' ? Alpine.store('workbench') : null;
    if (store) store.backTop = window.scrollY > BACK_TOP_THRESHOLD;
  }, { passive: true });

  function routeMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return;
    }
    switch (msg.type) {
      case 'loading':
        workbenchStore().state = 'loading';
        break;
      case 'services':
        applyServices(msg.payload);
        break;
      case 'loadError':
        applyLoadError(msg.errors, msg.segments);
        break;
      case 'callResult':
        if (component) component.applyCallResult(msg.payload);
        break;
      case 'streamChunk':
        if (component) component.applyStreamChunk(msg);
        break;
      case 'streamHeaders':
      case 'streamTrailers':
        if (component) component.applyStreamMeta(msg);
        break;
      case 'streamEnd':
        if (component) component.applyStreamEnd(msg);
        break;
      case 'prefill':
        pendingPrefill = { service: msg.service, method: msg.method };
        tryApplyPrefill();
        break;
      case 'focusSearch': {
        // 0.3.88 命令打开工作台(无 prefill)时让搜索框自动聚焦。顶栏搜索在 homePage 组件作用域之外
        // (独立 x-data),$refs 触达不到,沿用 .conn-hint 的命令式 DOM 兜底。序列视图下
        // 该框 x-show 为 display:none,聚焦是安全无操作。
        var searchEl = document.getElementById('service-search');
        if (searchEl) searchEl.focus();
        break;
      }
      case 'config': {
        // 0.3.70 runner.* 配置改动:顶栏 server 与空态 protoDir 实时纠正(此前烤在 HTML 里,要重开面板)
        var cfgStore = workbenchStore();
        if (typeof msg.server === 'string') cfgStore.server = msg.server;
        if (typeof msg.protoDir === 'string') cfgStore.protoDir = msg.protoDir;
        // 0.3.96(P0-6):metadata 随 config 下发——改了 runner.metadata 后,未手工改过的 Headers 行
        // 必须按新值重建,否则下一次调用仍发旧 metadata(旧宿主不带该字段时保持现状)。
        // boot.metadata 无条件同步:组件未就绪时,之后才展开的方法也拿新值。
        if (Array.isArray(msg.metadata)) {
          boot.metadata = msg.metadata;
          if (component) component.applyGlobalMetadata(msg.metadata);
        }
        break;
      }
      case 'scope': {
        // 0.3.86 接口来源:宿主在作用域切换(点别的文件的 ▶)与清除时推。
        // null/空串/非字符串一律归一为空串 = 未收窄,顶栏标识随之隐藏。
        var scopeStore = workbenchStore();
        scopeStore.scopedFile = typeof msg.file === 'string' && msg.file !== '' ? msg.file : '';
        break;
      }
      case 'scopeLocked':
        // 序列运行中拒绝 CodeLens 来源切换:走全局 toast,服务/序列视图都可见。
        showNotice(workbenchStore(), msg.message, 'warn');
        break;
      case 'connState': {
        // host 侧连通性探测结果(0.3.54):顶栏状态点 unknown=灰/ok=绿/fail=红
        var connStore = workbenchStore();
        var prevConn = connStore.connState;
        var nextConn = msg.state === 'ok' ? 'ok' : 'fail';
        connStore.connState = nextConn;
        // 0.3.96(P0-5):reason 只在探测抛错时出现;任何一次状态推送都要重置,旧原因不得滞留
        connStore.connReason = typeof msg.reason === 'string' ? msg.reason : '';
        // 0.3.91(W8):conn-hint/svcUnavailable 已改 x-if(增删元素),内联 display 残留类
        // 结构性消除,0.3.69 的命令式 display 兜底退役;跃迁瞬时提醒保留。
        // 0.3.57:fail→ok 恢复,ok→fail 断开;unknown 首探不打扰
        if (prevConn === 'fail' && nextConn === 'ok') showNotice(connStore, str('connRestored'), 'ok');
        if (prevConn === 'ok' && nextConn === 'fail') showNotice(connStore, str('connLost'), 'err');
        break;
      }
      case 'seqEvent':
        if (component) component.applySeqEvent(msg.event);
        break;
      case 'sequences':
        if (component) component.applySequences(msg.list);
        break;
      case 'sequenceLoaded':
        if (component) component.applySequenceLoaded(msg.sequence);
        break;
      case 'sequenceStoreError':
        if (component) component.showSeqNotice(msg.message);
        break;
      case 'environments': {
        // 0.3.78 环境快照:无工作区时宿主不推,envSupported 保持 false(顶栏不显示环境选择)
        var envStore = workbenchStore();
        envStore.envSupported = true;
        envStore.envNames = Array.isArray(msg.names) ? msg.names : [];
        envStore.envActive = typeof msg.active === 'string' ? msg.active : null;
        envStore.envVars = msg.variables && typeof msg.variables === 'object' ? msg.variables : {};
        envStore.envError = typeof msg.error === 'string' ? msg.error : '';
        break;
      }
      case 'history':
        if (component) component.applyHistory(msg.entries);
        break;
      case 'grpcurl':
        if (typeof msg.command === 'string') {
          copyText(msg.command).then(function (ok) {
            if (ok) showNotice(workbenchStore(), str('grpcurlCopied'), 'ok');
          });
        } else {
          showNotice(workbenchStore(), str('grpcurlFailed', { error: msg.error || '' }), 'err');
        }
        break;
    }
  }

  function workbenchStore() {
    return Alpine.store('workbench');
  }

  // 0.3.96(P0-5):探测抛错(TLS/凭据配置错)带 reason 时必须放行发送——
  // 否则真实错误永远不可达,用户只看到一句谎报的「不可达」。纯不可达(无 reason)照旧拦。
  function connBlocksSend() {
    var s = workbenchStore();
    return s.connState === 'fail' && !s.connReason;
  }

  // 顶栏失败提示:有 reason 显示精确错误,否则退回通用「不可达」文案
  function connFailText() {
    var s = workbenchStore();
    if (s.connState !== 'fail') return '';
    return s.connReason ? s.connReason : str('connUnreachable');
  }

  function applyServices(payload) {
    var store = workbenchStore();
    store.services = Array.isArray(payload) ? payload : [];
    store.errors = [];
    store.errorSegs = [];
    store.prefillNotice = '';
    store.state = 'ready';
    endRefresh(store, str('refreshed', { count: store.services.length }));
    tryApplyPrefill();
  }

  function applyLoadError(errors, segments) {
    var store = workbenchStore();
    store.errors = Array.isArray(errors) ? errors : [String(errors)];
    // 0.3.40:出错点分段由扩展侧 parseProtoError 预解析;旧协议缺 segments 退化为整行纯文本段。
    // 空消息守卫:空串错误/空文本 segments 会渲染出空白红卡(「报错但看不到原因」),
    // 逐行兜底为可见文本。
    var segsArr = Array.isArray(segments) && segments.length === store.errors.length ? segments : null;
    store.errorSegs = store.errors.map(function (e, i) {
      var segs = segsArr ? segsArr[i] : null;
      var segText = Array.isArray(segs) ? segs.map(function (s) { return (s && s.text) || ''; }).join('') : '';
      if (segText.trim()) {
        return segs;
      }
      var text = e == null ? '' : String(e);
      return [{ text: text.trim() ? text : str('emptyLoadError') }];
    });
    endRefresh(store, str('refreshedErrors', { count: store.services.length, errors: store.errors.length }));
    // 0.3.96(P1-7):无条件停掉 loading——此前只在 services.length === 0 时置 ready,
    // 已有服务列表时 loadError 会让转圈卡常驻、空态/无匹配提示永不出现。
    // 旧列表与错误卡并存才是实情:用户仍可对着旧列表发起调用。
    store.state = 'ready';
  }

  // 瞬时通知:refreshNotice 显示 2.5s 后自动消失;后到的提示覆盖先到的。
  // 0.3.84 kind 决定 toast 语义色(ok=绿/warn=黄/err=红)——此前成败共用成功绿,
  // 「Connection lost」也渲染成绿胶囊。
  var noticeTimer = 0;
  // 0.3.91(W6):通知撤销回调闭包(Reset/Remove 快照恢复),模块级持有
  var noticeUndoFn = null;
  // 0.3.91(W5):统一剪贴板出口——成功 true;拒绝弹可见通知并 false,
  // 徽章只挂成功,杜绝「失败仍显 Copied」与零反馈两类问题。
  function copyText(text) {
    return navigator.clipboard.writeText(text).then(function () { return true; }, function () {
      showNotice(workbenchStore(), str('copyFailed'), 'err');
      return false;
    });
  }
  function showNotice(store, notice, kind, undoFn) {
    store.refreshNotice = notice;
    store.refreshNoticeKind = kind === 'warn' || kind === 'err' ? kind : 'ok';
    store.refreshNoticeUndo = !!undoFn;
    noticeUndoFn = undoFn || null;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(function () {
      store.refreshNotice = '';
      store.refreshNoticeUndo = false;
      noticeUndoFn = null;
      noticeTimer = 0;
    }, 2500);
  }

  // 刷新反馈:完成提示短暂显示后自动消失;后到的提示覆盖先到的
  function endRefresh(store, notice) {
    if (!store.refreshing) {
      return; // 非刷新触发(初次加载/watcher 自动刷新)不打扰
    }
    store.refreshing = false;
    showNotice(store, notice, 'ok');
  }

  function tryApplyPrefill() {
    if (!pendingPrefill || !component) {
      return;
    }
    if (component.openMethod(pendingPrefill.service, pendingPrefill.method)) {
      // CodeLens 跳入视同重新定位:清掉残留搜索词。
      // 面板 retainContextWhenHidden,旧查询会跨次存活;openMethod 查的是未过滤的
      // store.services,过滤态下能"开"成功但目标行被搜索隐藏,必须清。
      Alpine.store('search').query = '';
      workbenchStore().prefillNotice = '';
      pendingPrefill = null;
      return;
    }
    // miss(0.3.45):服务列表里查不到目标——典型为改名未保存/列表未就绪。
    // 必须可见并丢弃滞留:零反馈会让用户以为按钮坏了;滞留则下次刷新会突然跳旧目标。
    var missed = pendingPrefill;
    pendingPrefill = null;
    workbenchStore().prefillNotice = str('prefillMiss', { service: missed.service, method: missed.method });
  }

  document.addEventListener('alpine:init', function () {
    Alpine.store('search', { query: '' });
    Alpine.store('str', boot.strings && typeof boot.strings === 'object' ? boot.strings : {});
    Alpine.store('workbench', {
      state: Array.isArray(boot.services) ? 'ready' : 'loading',
      services: Array.isArray(boot.services) ? boot.services : [],
      errors: [],
      errorSegs: [],
      prefillNotice: '',
      server: typeof boot.server === 'string' ? boot.server : '',
      protoDir: typeof boot.protoDir === 'string' ? boot.protoDir : '',
      // 0.3.86 单文件作用域:非空 = 列表只含该 proto 文件的接口(点 CodeLens「▶ 调用」进入),
      // 顶栏据此显示来源标识。boot 内嵌初值(面板重建首帧即正确),其后由 host 的 scope 消息更新。
      // 统一用空串表示「未收窄」,模板 x-show 直接判真假,不必区分 null/undefined。
      scopedFile: typeof boot.scopedFile === 'string' ? boot.scopedFile : '',
      refreshing: false,
      refreshNotice: '',
      // 0.3.84 toast 语义色(ok/warn/err),模板拼 .refresh-notice-<kind>
      refreshNoticeKind: 'ok',
      // 0.3.91(W6):通知带撤销按钮(Reset/Remove 快照恢复)
      refreshNoticeUndo: false,
      // 后端连通性:unknown=未探测(灰),host 推 connState 后转 ok(绿)/fail(红)
      connState: 'unknown',
      // 0.3.96(P0-5):探测抛错(TLS/凭据配置错)的精确原因;非空时顶栏显示它并放行发送
      connReason: '',
      // 顶视图切换(0.3.59):'services' 方法浏览 | 'sequence' 调用序列
      view: 'services',
      // 0.3.67 回到顶部浮动按钮显隐
      backTop: false,
      // 0.3.78 环境与变量(宿主 environments 快照)
      envSupported: false,
      envNames: [],
      envActive: null,
      envVars: {},
      envError: '',
      // 0.3.91(W6):通知撤销入口(Reset/Remove 快照恢复);回调闭包模块级持有,执行即弃防重复。
      // 必须挂在 store 上:撤销按钮在 pageMeta 组件作用域,经 $store.workbench.undoNotice() 调用。
      undoNotice: function () {
        var f = noticeUndoFn;
        noticeUndoFn = null;
        workbenchStore().refreshNoticeUndo = false;
        if (f) f();
      },
    });

    // 顶栏刷新区:@alpinejs/csp 表达式见不到 window 全局(0.3.19 前的 postRefresh 全局入口因此从未生效),
    // 与 homePage 同约定,组件经 Alpine.data 注册,方法体可自由访问 window
    Alpine.data('pageMeta', function () {
      return {
        // 0.3.75 顶栏服务器地址原地编辑态:editingServer 切输入框,serverDraft 为编辑副本
        editingServer: false,
        serverDraft: '',
        refresh() {
          var store = workbenchStore();
          if (store.refreshing) {
            return;
          }
          store.refreshing = true;
          store.refreshNotice = '';
          sendMessage({ type: 'refresh' });
        },
        // 0.3.75 点击/回车进入编辑:草稿取当前地址,下一 tick 聚焦全选
        startEditServer() {
          var store = workbenchStore();
          this.serverDraft = store.server;
          this.editingServer = true;
          var self = this;
          this.$nextTick(function () {
            var el = self.$refs.serverInput;
            if (el) {
              el.focus();
              el.select();
            }
          });
        },
        // Enter/失焦确认:空串或未变更视为取消;变更则更新顶栏并发 setServer 由 host 持久化
        commitEditServer() {
          if (!this.editingServer) {
            return; // Esc/Enter 收尾后 blur 兜底再触达:不重复提交
          }
          this.editingServer = false;
          var store = workbenchStore();
          var next = (this.serverDraft || '').trim();
          if (!next || next === store.server) {
            return;
          }
          store.server = next;
          sendMessage({ type: 'setServer', server: next });
        },
        cancelEditServer() {
          this.editingServer = false;
        },
        // 0.3.78 环境切换:空值 = 不使用环境
        setEnvironment(name) {
          sendMessage({ type: 'setEnvironment', name: name ? name : null });
        },
        editEnvironments() {
          sendMessage({ type: 'editEnvironments' });
        },
        // 地址含 {{var}} 时显示替换后的实际地址;未引用变量不显示
        resolvedServerText() {
          var store = workbenchStore();
          var s = store.server || '';
          if (s.indexOf('{{') < 0 || typeof window.Placeholder === 'undefined') return '';
          var r = window.Placeholder.resolveVars(s, store.envVars);
          return r !== s ? '\u2192 ' + r : '';
        },
        envErrorText() {
          var e = workbenchStore().envError;
          return e ? str('envFileError', { error: e }) : '';
        },
        // 0.3.84:状态点三态 tooltip(此前 7px 圆点无任何文字解释)
        connTitle() {
          var s = workbenchStore();
          if (s.connState === 'ok') return str('connOk');
          if (s.connState === 'fail') return connFailText();
          return str('connProbing');
        },
        // 0.3.96(P0-5):失败提示走精确原因(有 reason 时),模板 conn-hint 的 x-text 用
        connHintText() {
          return connFailText();
        },
      };
    });

    // @alpinejs/csp 不回退全局作用域,组件必须经 Alpine.data 注册(标准版 Alpine 才能用 window.homePage)
    Alpine.data('homePage', function () {
    return {
      query: '',
      expandedServices: {},
      expandedMethod: null,
      expandedRows: {},
      formValues: {},
      results: {},
      streams: {},
      loading: {},
      // 0.3.70 实时计时:loadingSince(key → 起始 ms)与驱动重渲染的 elapsedNow
      loadingSince: {},
      elapsedNow: 0,
      copied: {},
      copiedMethodKey: null,
      copiedServiceName: null,
      editorMode: {},
      jsonText: {},
      jsonError: {},
      jsonWarnings: {},
      formErrors: {},
      headers: {},
      // 0.3.96(P0-6):Headers 行的归属标记——dirty=用户手工改过(不随全局 metadata 重建),
      // scoped=序列步级覆盖(不跟随全局)
      headersDirty: {},
      headersScoped: {},
      respMeta: {},

      // ---- 调用序列(0.3.59,ADR-0012) ----
      // seqSteps: [{id, service, method, responseStream}];每步入参/模式存编辑器状态字典(键=id),支持同方法重复
      seqSteps: [],
      seqIdSeq: 0,
      seqName: '',
      seqSaved: [],
      seqRunning: false,
      // 0.3.62 已点停止/结束并继续、等底层收尾中:按钮转「正在停止…」防重复点击并给即时反馈
      seqStopping: false,
      seqStatus: 'idle',
      seqNotice: '',
      // 0.3.84 序列通知语义色,模板拼 .seq-notice-<kind>
      seqNoticeKind: 'warn',
      // seqReport: index → {status, service, method, responseStream, values, durationMs, body, chunks, error}
      seqReport: {},
      // 0.3.81 序列报告折叠树展开态:index → {nodes, chunks};一元根行种子展开,流式 chunk 条默认收起
      seqTreeOpen: {},
      // 序列内二级 tab(0.3.62):'steps' 步骤编辑 | 'report' 运行报告
      seqTab: 'steps',
      // 0.3.63 步骤入参折叠态:step.id → bool,缺省(无记录) = 折叠
      seqStepOpen: {},
      // 0.3.64 步级流接收上限输入值(step.id → 字符串);空 = 缺省 100
      seqMaxMsgs: {},
      // 0.3.78 步骤断言编辑态:step.id → [{path, op, expected}]
      seqAsserts: {},

      // ---- 请求历史(0.3.78):宿主 workspaceState 持久化,全量推送;方法面板按 service+method 过滤 ----
      history: [],
      historyOpen: {},
      // 0.3.84 Headers 折叠态(methodKey → bool,缺省 = 折叠);无自定义行时不再占首屏
      headersOpen: {},

      // ---- 响应 JSON 折叠树(0.3.41):行构建与可见性遍历在 TS(全局 ResultTree) ----
      // resultTrees: methodKey → 根行数组(一元,applyCallResult 一次构建)
      // streamTrees: methodKey → 每 chunk 一列行数组(append 时只建新 chunk,旧列引用不变)
      // chunkSizes:  methodKey → 各 chunk 字节数(append 时算一次,chunk 标签免每渲染 stringify)
      // treeOpen:    methodKey → { nodes: {[path]: true}, chunks: {[idx]: true} },默认全折叠
      resultTrees: {},
      streamTrees: {},
      chunkSizes: {},
      treeOpen: {},
      // 0.3.70 原始 JSON/树切换态(methodKey → bool,缺省 false = 树)
      rawOpen: {},

      // ---- Headers(请求 metadata)行编辑器:初始行来自 boot.metadata(runner.metadata 配置) ----

      getHeaders: function (key, noGlobal) {
        var rows = this.headers[key];
        if (!rows) {
          // noGlobal(0.3.64 序列步级覆盖):初始为空,仅记覆盖项;服务页仍从全局 metadata 初始化
          var initial = !noGlobal && Array.isArray(boot.metadata) ? boot.metadata : [];
          rows = initial.map(function (e) {
            return { key: String((e && e.key) || ''), value: String((e && e.value) || '') };
          });
          this.headers = Object.assign({}, this.headers, { [key]: rows });
          // 步级覆盖不跟随全局 metadata,config 推送时不得重建(P0-6)
          if (noGlobal) this.headersScoped = Object.assign({}, this.headersScoped, { [key]: true });
        }
        return rows;
      },

      addHeaderRow: function (key, noGlobal) {
        var rows = this.getHeaders(key, noGlobal).slice();
        rows.push({ key: '', value: '' });
        this.headers = Object.assign({}, this.headers, { [key]: rows });
        this.markHeadersDirty(key);
      },

      removeHeaderRow: function (key, idx) {
        var rows = this.getHeaders(key).slice();
        rows.splice(idx, 1);
        this.headers = Object.assign({}, this.headers, { [key]: rows });
        this.markHeadersDirty(key);
      },

      setHeaderField: function (key, idx, field, value) {
        var rows = this.getHeaders(key).map(function (row, i) {
          if (i !== idx) return row;
          return { key: field === 'key' ? value : row.key, value: field === 'value' ? value : row.value };
        });
        this.headers = Object.assign({}, this.headers, { [key]: rows });
        this.markHeadersDirty(key);
      },

      // 用户动过这个 key 的行:config 推送新 metadata 时不得覆盖(P0-6)
      markHeadersDirty: function (key) {
        this.headersDirty = Object.assign({}, this.headersDirty, { [key]: true });
      },

      // 0.3.96(P0-6):全局 metadata 配置变更 → 重建「未手工改过且非步级覆盖」的 Headers 行
      applyGlobalMetadata: function (list) {
        var meta = Array.isArray(list) ? list : [];
        var next = {};
        var self = this;
        Object.keys(this.headers).forEach(function (key) {
          if (self.headersDirty[key] || self.headersScoped[key]) {
            next[key] = self.headers[key];
            return;
          }
          next[key] = meta.map(function (e) {
            return { key: String((e && e.key) || ''), value: String((e && e.value) || '') };
          });
        });
        this.headers = next;
      },

      // 发送前收敛:空 key 行丢弃,value 统一为字符串
      // 0.3.96(P1-14):noGlobal 必须透传——步方法失效(编辑器未渲染)时若回落成全局 boot.metadata,
      // 会被 buildSequencePayload 写成 step.metadata 存进 sequences.json,永久压过实时全局配置。
      collectMetadata: function (key, noGlobal) {
        var rows = this.getHeaders(key, noGlobal);
        var out = [];
        for (var i = 0; i < rows.length; i++) {
          var k = (rows[i].key || '').trim();
          if (!k) continue;
          out.push({ key: k, value: rows[i].value == null ? '' : String(rows[i].value) });
        }
        return out;
      },

      init: function () {
        component = this;
        this._elapsedTimer = null; // 0.3.70 实时计时器(非响应式,首个个在途调用时才起表)
        var self = this;
        var store = Alpine.store('search');
        this.query = store.query;
        Alpine.effect(function () {
          var q = store.query;
          if (self.query !== q) self.query = q;
        });
        sendMessage({ type: 'ready' });
      },

      methodKey: function (svcName, methodName) {
        return svcName + '.' + methodName;
      },

      // 服务身份:fullName 恒唯一——跨包同短名服务(v1.UserService / v2.UserService)
      // 的卡片 key、状态字典与消息路由互不串线;显示名仍是短名 svc.name。
      svcId: function (svc) {
        return (svc && svc.fullName) || svc.name;
      },

      isLoading: function (svcName, methodName) {
        return !!this.loading[this.methodKey(svcName, methodName)];
      },

      isCopied: function (svcName, methodName) {
        return !!this.copied[this.methodKey(svcName, methodName)];
      },

      getResult: function (svcName, methodName) {
        return this.results[this.methodKey(svcName, methodName)] ?? null;
      },

      getStream: function (svcName, methodName) {
        return this.streams[this.methodKey(svcName, methodName)] ?? null;
      },

      // ---- 响应 metadata(headers/trailers):折叠块,默认收起,有数据才渲染 ----

      getRespMeta: function (svcName, methodName) {
        return this.respMeta[this.methodKey(svcName, methodName)] ?? null;
      },

      setRespMeta: function (key, patch) {
        var prev = this.respMeta[key] || { headers: [], trailers: [], open: false };
        this.respMeta = Object.assign({}, this.respMeta, { [key]: Object.assign({}, prev, patch) });
      },

      hasRespMeta: function (svcName, methodName) {
        var m = this.getRespMeta(svcName, methodName);
        return Boolean(m && (m.headers.length > 0 || m.trailers.length > 0));
      },

      isRespMetaOpen: function (svcName, methodName) {
        var m = this.getRespMeta(svcName, methodName);
        return Boolean(m && m.open);
      },

      toggleRespMeta: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var m = this.getRespMeta(svcName, methodName);
        this.setRespMeta(key, { open: !(m && m.open) });
      },

      respMetaCountText: function (svcName, methodName) {
        var m = this.getRespMeta(svcName, methodName);
        if (!m) return '';
        return String(m.headers.length + m.trailers.length);
      },

      respMetaEntries: function (svcName, methodName) {
        var m = this.getRespMeta(svcName, methodName);
        if (!m) return [];
        var out = [];
        var collect = function (source) {
          return function (e) {
            out.push({ source: source, key: String((e && e.key) || ''), value: String((e && e.value) || '') });
          };
        };
        m.headers.forEach(collect(str('respMetaHeader')));
        m.trailers.forEach(collect(str('respMetaTrailer')));
        return out;
      },

      // ---- 响应 JSON 折叠树(0.3.41):状态机粘合,行构建/可见性在全局 ResultTree ----

      // 一元成功且带结构化 data 时才挂树;错误/缺 data 走原始 <pre> 兜底
      resultTreeAvailable: function (svcName, methodName) {
        return !!this.resultTrees[this.methodKey(svcName, methodName)];
      },

      resultTreeRows: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var rows = this.resultTrees[key] || [];
        var nodes = (this.treeOpen[key] && this.treeOpen[key].nodes) || {};
        return window.ResultTree.visibleRows(rows, function (path) {
          return nodes[path] === true;
        });
      },

      isTreeNodeOpen: function (svcName, methodName, path) {
        var t = this.treeOpen[this.methodKey(svcName, methodName)];
        return Boolean(t && t.nodes[path] === true);
      },

      toggleTreeNode: function (svcName, methodName, path) {
        var key = this.methodKey(svcName, methodName);
        var t = this.treeOpen[key] || { nodes: {}, chunks: {} };
        this.treeOpen = Object.assign({}, this.treeOpen, {
          [key]: Object.assign({}, t, {
            nodes: Object.assign({}, t.nodes, { [path]: !t.nodes[path] }),
          }),
        });
      },

      isChunkTreeOpen: function (svcName, methodName, idx) {
        var t = this.treeOpen[this.methodKey(svcName, methodName)];
        return Boolean(t && t.chunks[idx] === true);
      },

      toggleChunkTree: function (svcName, methodName, idx) {
        var key = this.methodKey(svcName, methodName);
        var t = this.treeOpen[key] || { nodes: {}, chunks: {} };
        this.treeOpen = Object.assign({}, this.treeOpen, {
          [key]: Object.assign({}, t, {
            chunks: Object.assign({}, t.chunks, { [idx]: !t.chunks[idx] }),
          }),
        });
      },

      // 流式:每 chunk 一条折叠条(#绝对序号 · 大小);字节数 append 时已缓存,渲染零 stringify。
      // 序号带 dropped 偏移:窗口滑出最旧块后,展开态(treeOpen.chunks)按绝对序号仍稳定。
      chunkSections: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var sizes = this.chunkSizes[key] || [];
        var dropped = (this.streams[key] && this.streams[key].dropped) || 0;
        return sizes.map(function (size, i) {
          var abs = dropped + i;
          return { idx: abs, label: window.ResultTree.formatChunkLabel(abs, size) };
        });
      },

      // 收起的 chunk 返回 []:闭块挂零 DOM 行。chunk 间共享节点展开态(同型消息同构展开)
      chunkTreeRows: function (svcName, methodName, idx) {
        var key = this.methodKey(svcName, methodName);
        var t = this.treeOpen[key];
        if (!t || t.chunks[idx] !== true) return [];
        var dropped = (this.streams[key] && this.streams[key].dropped) || 0;
        var rows = (this.streamTrees[key] || [])[idx - dropped] || [];
        if (rows.length === 0) return []; // 已被窗口挤出的早期块
        return window.ResultTree.visibleRows(rows, function (path) {
          return t.nodes[path] === true;
        });
      },

      // 流式树可用:有 chunk 即可折叠(0.3.70 起不再因结果出错而隐藏——
      // 此前流出错即整棵树被错误 <pre> 顶替,已收到的 chunk 在页面上彻底看不见,
      // 而数据其实还在 stream.chunks 里;错误改由独立横幅展示)
      streamIsTreeable: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var stream = this.streams[key];
        return Boolean(stream && stream.chunks && stream.chunks.length > 0);
      },

      // 流步骤的错误文本(有则渲染横幅;与折叠树并存,不再互斥)
      streamErrorText: function (svcName, methodName) {
        var result = this.getResult(svcName, methodName);
        if (result && result.result && result.result.status === 'error') {
          return result.resultBody || result.result.error || '';
        }
        return '';
      },

      // 全部展开/收起(0.3.42):展开 = 容器路径全集置 true;收起 = 清空(根行一并收合,只余根行)

      expandAllResult: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var t = this.treeOpen[key] || { nodes: {}, chunks: {} };
        var nodes = {};
        window.ResultTree.collectContainerPaths(this.resultTrees[key] || []).forEach(function (p) {
          nodes[p] = true;
        });
        this.treeOpen = Object.assign({}, this.treeOpen, {
          [key]: Object.assign({}, t, { nodes: nodes }),
        });
      },

      collapseAllResult: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var t = this.treeOpen[key] || { nodes: {}, chunks: {} };
        this.treeOpen = Object.assign({}, this.treeOpen, {
          [key]: Object.assign({}, t, { nodes: {} }),
        });
      },

      // 流式:折叠条与条内节点一并展开/收起(全部展开 = 所见即全部数据)
      expandAllChunks: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var dropped = (this.streams[key] && this.streams[key].dropped) || 0;
        var nodes = {};
        (this.streamTrees[key] || []).forEach(function (rows) {
          window.ResultTree.collectContainerPaths(rows).forEach(function (p) {
            nodes[p] = true;
          });
        });
        var chunks = {};
        (this.chunkSizes[key] || []).forEach(function (_size, i) {
          chunks[dropped + i] = true;
        });
        this.treeOpen = Object.assign({}, this.treeOpen, {
          [key]: { nodes: nodes, chunks: chunks },
        });
      },

      collapseAllChunks: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        this.treeOpen = Object.assign({}, this.treeOpen, {
          [key]: { nodes: {}, chunks: {} },
        });
      },

      // ---- 原始 JSON / 折叠树切换(0.3.70):树可折叠后原始 <pre> 曾不可达,
      // 长字符串截断到 500 字符后页内无法看全,只能整段 Copy 出去 ----

      isRawOpen: function (key) {
        return this.rawOpen[key] === true;
      },

      toggleRaw: function (key) {
        this.rawOpen = Object.assign({}, this.rawOpen, { [key]: !this.rawOpen[key] });
      },

      // ---- @alpinejs/csp 表达式解析器不支持 ?. / ??,结果区取值收敛到这里(纯 JS,随便写) ----

      resultStatusIs: function (svcName, methodName, status) {
        var r = this.getResult(svcName, methodName);
        return Boolean(r && r.result && r.result.status === status);
      },

      resultStatusIsNot: function (svcName, methodName, status) {
        var r = this.getResult(svcName, methodName);
        return !(r && r.result && r.result.status === status);
      },

      resultDurationText: function (svcName, methodName) {
        var r = this.getResult(svcName, methodName);
        return ((r && r.result && r.result.durationMs) || 0) + 'ms';
      },

      resultBodyText: function (svcName, methodName) {
        var r = this.getResult(svcName, methodName);
        return (r && r.resultBody) || '';
      },

      streamIsLive: function (svcName, methodName) {
        var s = this.getStream(svcName, methodName);
        return Boolean(s && !s.done);
      },

      streamIsDone: function (svcName, methodName) {
        var s = this.getStream(svcName, methodName);
        return Boolean(s && s.done);
      },

      streamIsCancelled: function (svcName, methodName) {
        var s = this.getStream(svcName, methodName);
        return Boolean(s && s.done && s.cancelled);
      },

      // 0.3.64 收满上限自动停:展示为「完成」而非「已取消」
      streamIsCapped: function (svcName, methodName) {
        var s = this.getStream(svcName, methodName);
        return Boolean(s && s.capped);
      },

      streamDurationText: function (svcName, methodName) {
        var s = this.getStream(svcName, methodName);
        return ((s && s.durationMs) || 0) + 'ms';
      },

      streamChunkCountText: function (svcName, methodName) {
        var s = this.getStream(svcName, methodName);
        // 计数含已被窗口挤出的早期块:总量真实
        var total = s ? (s.chunks ? s.chunks.length : 0) + (s.dropped || 0) : 0;
        return str('chunkCount', { count: total });
      },

      setLoading: function (key, value) {
        this.loading = Object.assign({}, this.loading, { [key]: value });
      },

      // ---- 进行中调用实时计时(0.3.70):发送中/接收中不再只是静态文案,
      // 慢调用能看出在走还是卡死;250ms 一跳,无在途调用即停表 ----

      markLoading: function (key) {
        this.setLoading(key, true);
        this.loadingSince = Object.assign({}, this.loadingSince, { [key]: Date.now() });
        this.ensureElapsedTicker();
      },

      ensureElapsedTicker: function () {
        if (this._elapsedTimer) return;
        var self = this;
        this._elapsedTimer = setInterval(function () { self.tickElapsed(); }, 250);
      },

      tickElapsed: function () {
        this.elapsedNow = Date.now();
        var anyLoading = false;
        for (var k in this.loading) {
          if (this.loading[k]) { anyLoading = true; break; }
        }
        if (!anyLoading && this._elapsedTimer) {
          clearInterval(this._elapsedTimer);
          this._elapsedTimer = null;
        }
      },

      elapsedText: function (key) {
        if (!this.loading[key]) return '';
        var since = this.loadingSince[key];
        return since ? (this.elapsedNow - since) + 'ms' : '';
      },

      // ---- 表单重置(0.3.70):长表单填错想重来,不必逐字段手删 ----

      resetForm: function (key, method) {
        // 0.3.91(W6):清空前快照,通知带撤销,误触可恢复(与序列存删确认同口径)
        var prevValues = this.formValues[key];
        var prevJson = this.jsonText[key];
        var base = method.requestFields.length ? this.initFieldValues(method.requestFields) : {};
        this.formValues = Object.assign({}, this.formValues, { [key]: base });
        // JSON 页同步复位:否则切过去还是旧文本,可能直接发出
        this.setJsonText(key, JSON.stringify(window.FormMapping.formValuesToJson(method.requestFields, base), null, 2));
        this.setJsonError(key, null);
        this.setJsonWarnings(key, []);
        this.setFormError(key, '');
        var self = this;
        showNotice(workbenchStore(), str('formReset'), 'ok', function () {
          self.formValues = Object.assign({}, self.formValues, { [key]: prevValues });
          self.setJsonText(key, prevJson);
          showNotice(workbenchStore(), str('undoDone'), 'ok');
        });
      },

      setJsonText: function (key, value) {
        this.jsonText = Object.assign({}, this.jsonText, { [key]: value });
      },

      setJsonError: function (key, value) {
        this.jsonError = Object.assign({}, this.jsonError, { [key]: value });
      },

      setJsonWarnings: function (key, value) {
        this.jsonWarnings = Object.assign({}, this.jsonWarnings, { [key]: value });
      },

      // ---- 表单模式发送前校验(0.3.44):问题清单展示在发送按钮上方 ----

      getFormError: function (key) {
        return this.formErrors[key] || '';
      },

      setFormError: function (key, value) {
        this.formErrors = Object.assign({}, this.formErrors, { [key]: value });
      },

      setResult: function (key, value) {
        this.results = Object.assign({}, this.results, { [key]: value });
      },

      setCopied: function (key, value) {
        this.copied = Object.assign({}, this.copied, { [key]: value });
      },

      fieldTypeLabel: function (f) {
        var type = f.refType || f.type;
        if (f.label === 'repeated') {
          type += '[]';
        }
        return type;
      },

      enumOptionLabel: function (opt, options) {
        var NBSP = '\u00A0';
        var padEnd = function (text, width) {
          return text.length >= width ? text : text + NBSP.repeat(width - text.length);
        };
        var padStart = function (text, width) {
          return text.length >= width ? text : NBSP.repeat(width - text.length) + text;
        };
        var nameWidth = options.reduce(function (max, item) {
          return Math.max(max, item.name.length);
        }, opt.name.length);
        var numberWidth = options.reduce(function (max, item) {
          return Math.max(max, String(item.number).length);
        }, String(opt.number).length);
        var label = padEnd(opt.name, nameWidth) + NBSP + NBSP + padStart(String(opt.number), numberWidth);
        if (opt.comment) {
          label += NBSP.repeat(4) + '—' + NBSP.repeat(4) + opt.comment;
        }
        return label;
      },

      fieldSchemaRows: function (field) {
        if (!field.nestedFields || !field.nestedFields.length) return [];
        return this.buildSchemaRows(field.nestedFields, field.name, 1);
      },

      buildSchemaRows: function (fields, prefix, depth) {
        prefix = prefix || '';
        depth = depth || 0;
        var self = this;
        var rows = [];
        for (var i = 0; i < fields.length; i++) {
          var f = fields[i];
          var path = prefix ? prefix + '.' + f.name : f.name;
          var row = {
            kind: 'field',
            path: path,
            depth: depth,
            name: f.name,
            typeLabel: self.fieldTypeLabel(f),
            optional: !!f.optional,
            comment: f.comment,
          };
          if (f.protoType === 'TYPE_ENUM' && f.enumValues) row.enumValues = f.enumValues;
          if (f.protoType === 'TYPE_MESSAGE' && f.nestedFields && f.nestedFields.length) {
            row.children = self.buildSchemaRows(f.nestedFields, path, depth + 1);
          }
          rows.push(row);
        }
        return rows;
      },

      flattenFormFields: function (fields, prefix, depth) {
        prefix = prefix || '';
        depth = depth || 0;
        var rows = [];
        for (var i = 0; i < fields.length; i++) {
          var f = fields[i];
          var path = prefix ? prefix + '.' + f.name : f.name;
          // 0.3.78 Timestamp/Duration/wrappers 收为单个文本输入(wkt 标记),不再展开 seconds/nanos 子字段
          var wkt = f.label !== 'repeated' ? window.FormMapping.wktKind(f) : null;
          if (wkt) {
            rows.push({ kind: 'input', field: f, path: path, depth: depth, wkt: wkt });
          } else if (f.protoType === 'TYPE_MESSAGE' && f.nestedFields && f.nestedFields.length && f.label !== 'repeated') {
            rows.push({ kind: 'group', field: f, path: path, depth: depth });
            rows.push.apply(rows, this.flattenFormFields(f.nestedFields, path, depth + 1));
          } else {
            rows.push({ kind: 'input', field: f, path: path, depth: depth });
          }
        }
        return rows;
      },

      initFieldValues: function (fields) {
        var values = {};
        for (var i = 0; i < fields.length; i++) {
          var f = fields[i];
          if (f.label !== 'repeated' && window.FormMapping.wktKind(f)) {
            values[f.name] = '';
          } else if (f.protoType === 'TYPE_MESSAGE' && f.nestedFields && f.nestedFields.length && f.label !== 'repeated') {
            values[f.name] = this.initFieldValues(f.nestedFields);
          } else if (f.protoType === 'TYPE_BOOL') {
            values[f.name] = false;
          } else {
            values[f.name] = '';
          }
        }
        return values;
      },

      getFieldValue: function (key, path) {
        var parts = path.split('.');
        var obj = this.formValues[key];
        for (var i = 0; i < parts.length; i++) {
          if (obj == null) return '';
          obj = obj[parts[i]];
        }
        return obj ?? '';
      },

      setFieldValue: function (key, path, value) {
        if (!this.formValues[key]) {
          this.formValues = Object.assign({}, this.formValues, { [key]: {} });
        }
        var parts = path.split('.');
        var obj = this.formValues[key];
        for (var i = 0; i < parts.length - 1; i++) {
          if (obj[parts[i]] == null || typeof obj[parts[i]] !== 'object') {
            obj[parts[i]] = {};
          }
          obj = obj[parts[i]];
        }
        obj[parts[parts.length - 1]] = value;
        // 用户改动即清除旧的表单校验问题(重新发送时会再算)
        if (this.formErrors[key]) this.setFormError(key, '');
        this.formValues = Object.assign({}, this.formValues, { [key]: this.formValues[key] });
      },

      wktPlaceholder: function (kind) {
        if (kind === 'Timestamp') return str('wktTimestamp');
        if (kind === 'Duration') return str('wktDuration');
        if (kind === 'BoolValue') return str('wktBool');
        return str('wktValue');
      },

      setTimestampNow: function (key, path) {
        this.setFieldValue(key, path, new Date().toISOString());
      },

      // ---- 表单|JSON 双模式编辑器(同步自 rpc_runner 702879a;映射逻辑在 window.FormMapping) ----

      getEditorMode: function (key) {
        return this.editorMode[key] || 'form';
      },

      showFormPane: function (key, method) {
        return method.requestFields.length > 0 && this.getEditorMode(key) === 'form';
      },

      showJsonPane: function (key, method) {
        // 无参方法不显示 JSON 编辑框(也无 Tab),只留发送按钮
        return method.requestFields.length > 0 && this.getEditorMode(key) === 'json';
      },

      getJsonText: function (key) {
        return this.jsonText[key] || '';
      },

      getJsonError: function (key) {
        return this.jsonError[key] || '';
      },

      hasJsonWarnings: function (key) {
        var w = this.jsonWarnings[key];
        return !!(w && w.length);
      },

      jsonWarningText: function (key) {
        return str('ignored', { fields: (this.jsonWarnings[key] || []).join(', ') });
      },

      setEditorMode: function (key, mode, method) {
        if (this.getEditorMode(key) === mode) {
          return;
        }
        if (mode === 'json') {
          // 切到 JSON:从当前表单生成 JSON 文本(无参方法不显示 Tab,不会进这里)
          var text = JSON.stringify(window.FormMapping.formValuesToJson(method.requestFields, this.formValues[key] || {}), null, 2);
          this.setJsonText(key, text);
          this.setJsonError(key, null);
          this.setJsonWarnings(key, []);
        } else {
          // 切回表单:把 JSON 填进表单;无效 JSON 不动表单、留在 JSON 页显示错误
          if (!this.applyJsonToForm(key, method)) {
            return;
          }
        }
        this.editorMode = Object.assign({}, this.editorMode, { [key]: mode });
      },

      onJsonInput: function (key, value) {
        this.setJsonText(key, value);
        var check = window.FormMapping.validateJsonText(value);
        this.setJsonError(key, check.ok ? null : check.error);
        this.setJsonWarnings(key, []);
      },

      applyJsonToForm: function (key, method) {
        var text = this.jsonText[key] || '';
        var r = window.FormMapping.applyJsonText(method.requestFields, text, this.formValues[key] || {});
        if (!r.ok) {
          this.setJsonError(key, r.error);
          return false;
        }
        this.formValues = Object.assign({}, this.formValues, { [key]: r.values });
        this.setJsonError(key, null);
        this.setJsonWarnings(key, r.warnings);
        return true;
      },

      sendFromEditor: function (svcName, methodName, method) {
        var key = this.methodKey(svcName, methodName);
        this.setFormError(key, '');
        // 仅 JSON 页签下需要先合并再发;无参方法直发 {}
        if (this.showJsonPane(key, method)) {
          if (!this.applyJsonToForm(key, method)) {
            return;
          }
        } else if (method.requestFields.length > 0) {
          // 表单页签:发送前逐字段校验(数字/base64/JSON 数组/嵌套 message),问题清单就地展示
          var problems = window.FormMapping.validateFormValues(method.requestFields, this.formValues[key] || {});
          if (problems.length) {
            this.setFormError(key, problems.join(str('listSeparator')));
            return;
          }
        }
        this.submitCall(svcName, methodName, method);
      },

      filteredServices: function () {
        var services = Alpine.store('workbench').services;
        var q = this.query.trim().toLowerCase();
        if (!q) return services;
        return services.filter(function (svc) {
          if (matchServiceName(q, svc)) return true;
          return svc.methods.some(function (m) {
            return fuzzyMatch(q, m.name);
          });
        });
      },

      filteredMethods: function (svc) {
        var q = this.query.trim().toLowerCase();
        if (!q) return svc.methods;
        if (matchServiceName(q, svc)) return svc.methods;
        return svc.methods.filter(function (m) {
          return fuzzyMatch(q, m.name);
        });
      },

      // ---- 搜索命中高亮(0.3.70):子串命中整段高亮;模糊命中按序高亮命中
      // 字符;未命中原样单段。返回 [{text, hit}] 供模板分段渲染 ----

      nameSegments: function (name, query) {
        var q = (query || '').trim().toLowerCase();
        if (!q || !name) return [{ text: name, hit: false }];
        var lower = name.toLowerCase();
        var marks = new Array(name.length);
        var i;
        var idx = lower.indexOf(q);
        if (idx > -1) {
          for (i = 0; i < name.length; i++) marks[i] = i >= idx && i < idx + q.length;
        } else {
          // 与 fuzzyMatch 同规则:query 字符按序出现即算命中
          for (i = 0; i < name.length; i++) marks[i] = false;
          var qi = 0;
          for (i = 0; i < name.length && qi < q.length; i++) {
            if (lower[i] === q[qi]) { marks[i] = true; qi++; }
          }
          if (qi < q.length) return [{ text: name, hit: false }];
        }
        var segs = [];
        for (i = 0; i < name.length; i++) {
          var last = segs[segs.length - 1];
          if (last && last.hit === marks[i]) last.text += name[i];
          else segs.push({ text: name[i], hit: marks[i] });
        }
        return segs;
      },

      // 全部收起服务卡片(0.3.70):大工作区逐个收太慢
      collapseAllServices: function () {
        var services = Alpine.store('workbench').services;
        var self = this;
        var next = {};
        services.forEach(function (svc) { next[self.svcId(svc)] = false; });
        this.expandedServices = next;
      },

      toggleService: function (name) {
        this.expandedServices = Object.assign({}, this.expandedServices, {
          [name]: !this.isServiceOpen(name),
        });
      },

      isServiceOpen: function (name) {
        return this.expandedServices[name] !== false;
      },

      // ---- 0.3.84 顶栏/空态/折叠的展示助手 ----

      // 页面标题随视图切换(此前序列视图仍写「RPC Services」)
      headingText: function () {
        var s = Alpine.store('str');
        return Alpine.store('workbench').view === 'sequence' ? s.headingSequence : s.headingServices;
      },

      // 加入序列按钮的 tooltip:流式方法禁用时给出原因(禁用态保留指针事件才看得到)
      seqAddTitle: function (m) {
        return m && m.requestStream ? str('seqAddStreamUnsupported') : str('addToSequence');
      },

      // repeated message 的值是数组,占位符不能再用对象字面量
      messagePlaceholder: function (field) {
        return field && field.label === 'repeated' ? '[ { "key": "value" } ]' : '{ "key": "value" }';
      },

      isHeadersOpen: function (key) {
        return this.headersOpen[key] === true;
      },

      toggleHeaders: function (key) {
        this.headersOpen = Object.assign({}, this.headersOpen, { [key]: !this.isHeadersOpen(key) });
      },

      // 空态行动出口:让宿主打开 protoUtils 设置页
      openSettings: function () {
        sendMessage({ type: 'openSettings' });
      },

      // 0.3.86 单文件作用域:顶栏来源标识与空态都用它取显示名。
      // 只显基名——顶栏很窄,整条绝对路径会把 server/环境/刷新挤掉行;完整路径交给 title。
      // 两种分隔符都切:宿主给的是 fsPath,win32 是反斜杠。
      scopeFileName: function () {
        var f = Alpine.store('workbench').scopedFile || '';
        if (!f) return '';
        var i = Math.max(f.lastIndexOf('/'), f.lastIndexOf('\\'));
        return i >= 0 ? f.slice(i + 1) : f;
      },

      // 顶栏只显 basename,悬浮时给出完整路径,并保留点击清除的说明。
      scopeClearTitle: function () {
        var f = Alpine.store('workbench').scopedFile || '';
        return f ? f + '\n' + str('scopeClearHint') : '';
      },

      // 0.3.86 解除单文件作用域(顶栏标识点击 / 空态「显示全部服务」):请求宿主回到 protoDir 全量。
      // 本地不先改 store——宿主 unpin 后会推 scope 消息,以它为准;抢先改会在宿主拒绝
      // (本就没钉住)时留下一条再也清不掉的假标识,正是 0.3.69 conn-hint 残留那类坑。
      clearScope: function () {
        sendMessage({ type: 'clearScope' });
      },

      toggleMethod: function (svcName, methodName, method) {
        var key = this.methodKey(svcName, methodName);
        if (this.expandedMethod === key) {
          this.expandedMethod = null;
          return;
        }
        this.ensureFormValues(key, method);
        this.expandedMethod = key;
      },

      // prefill 入口:等同于用户手选(展开服务 + 展开方法表单 + 滚动到位)。幂等,只开不合。
      openMethod: function (serviceName, methodName) {
        var services = Alpine.store('workbench').services;
        var svc = null;
        for (var i = 0; i < services.length; i++) {
          if (services[i].name === serviceName || services[i].fullName === serviceName) {
            svc = services[i];
            break;
          }
        }
        if (!svc) return false;
        var method = null;
        for (var j = 0; j < svc.methods.length; j++) {
          if (svc.methods[j].name === methodName) {
            method = svc.methods[j];
            break;
          }
        }
        if (!method) return false;
        var id = this.svcId(svc);
        this.expandedServices = Object.assign({}, this.expandedServices, { [id]: true });
        var key = this.methodKey(id, method.name);
        this.ensureFormValues(key, method);
        this.expandedMethod = key;
        this.scrollToMethodRow(id, method.name, 'start');
        return true;
      },

      // 滚动到方法行锚点(openMethod/locateMethod 共享,0.3.90 抽取)。
      // block 决定落点:openMethod 用 start 给下方表单让位;locateMethod 用
      // center 让目标上下的邻近方法都可见。onEl 在滚动后回调,供定位挂瞬时高亮。
      scrollToMethodRow: function (id, methodName, block, onEl) {
        this.$nextTick(function () {
          var el = document.getElementById('method-' + id + '-' + methodName);
          // 0.3.84:尊重系统「减少动态效果」,平滑滚动改瞬时
          var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          if (el) {
            el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: block });
            if (onEl) onEl(el);
          }
        });
      },

      // 搜索过滤定位(0.3.90):清过滤恢复全量树 → 展开所在服务卡与目标方法 →
      // 居中滚动 + 行闪高亮,让用户看到目标方法上下的邻近方法。与 openMethod 的差异:
      // 清过滤词、center 落点、闪高亮(openMethod 不清词、start、无高亮);
      // 无需按名查找(调用方已持 svc/m)。
      locateMethod: function (svc, m) {
        var id = this.svcId(svc);
        // 不清过滤词则兄弟方法仍被搜索隐藏,「看邻近」落空;
        // 与 tryApplyPrefill CodeLens 跳入清词同一先例。
        Alpine.store('search').query = '';
        this.expandedServices = Object.assign({}, this.expandedServices, { [id]: true });
        // 跳转后展开目标方法(用户修订):定位即要看入参,表单初始化与 openMethod 同套
        var key = this.methodKey(id, m.name);
        this.ensureFormValues(key, m);
        this.expandedMethod = key;
        this.scrollToMethodRow(id, m.name, 'center', function (el) {
          // 瞬时锚点:几十个兄弟方法里让眼睛立即锁定目标;
          // 不复用 method-row-active(那是表单展开语义)。
          el.classList.add('locate-flash');
          setTimeout(function () { el.classList.remove('locate-flash'); }, 1200);
          // 0.3.91(W7):清词会隐藏正聚焦的定位图标,焦点落回 body;
          // 移交目标行,键盘用户 Tab 从落点继续而非文档头。
          el.setAttribute('tabindex', '-1');
          el.focus({ preventScroll: true });
        });
      },

      ensureFormValues: function (key, method) {
        if (this.formValues[key]) {
          return;
        }
        if (method.requestFields.length === 0) {
          this.formValues = Object.assign({}, this.formValues, { [key]: {} });
          return;
        }
        this.formValues = Object.assign({}, this.formValues, {
          [key]: this.initFieldValues(method.requestFields),
        });
      },

      isMethodOpen: function (svcName, methodName) {
        return this.expandedMethod === this.methodKey(svcName, methodName);
      },

      // 0.3.91(W11):服务卡方法计数复数(1 method / n methods;中文同「个方法」)
      methodCountLabel: function (n) {
        return n + (n === 1 ? str('methodCountOne') : str('methodCountMany'));
      },

      toggleRow: function (path) {
        this.expandedRows = Object.assign({}, this.expandedRows, { [path]: !this.isRowOpen(path) });
      },

      isRowOpen: function (path) {
        return this.expandedRows[path] === true;
      },

      // 展开态键 = 作用域前缀 + 行路径:响应区(res)/请求嵌套 schema(reqs)/请求表单(reqf)
      // 三处同路径互不串扰(此前共享一个 expandedRows 字典,同名嵌套字段会联动开合)
      rowKey: function (scope, path) {
        return scope + ':' + path;
      },

      visibleSchemaRows: function (rows, scope) {
        var result = [];
        var self = this;
        var prefix = scope ? scope + ':' : '';
        for (var i = 0; i < (rows || []).length; i++) {
          var row = rows[i];
          result.push(row);
          if (self.isRowOpen(prefix + row.path) && row.children && row.children.length) {
            result.push.apply(result, self.visibleSchemaRows(row.children, scope));
          }
        }
        return result;
      },

      // ---- 调用:postMessage 替代 fetch /api/call ----

      // 0.3.96(P0-5):探测抛错带 reason 时放行,让真实错误从调用面报出
      sendBlocked: function () {
        return connBlocksSend();
      },

      submitCall: function (svcName, methodName, method) {
        // 探测不可达禁发(0.3.54):与按钮 disabled 契约一致,在唯一 choke point 拦下
        // Enter 提交/脚本直调的绕过(一元/流式共用,同 isLoading 早退的教训)
        if (this.sendBlocked()) {
          return;
        }
        // 0.3.78(ADR-0013):client/bidi 流的「发送」= 往已打开的流里写一条;须在 isLoading 早退之前
        // (流打开期间 loading 恒为 true)
        if (method && method.requestStream) {
          if (this.duplexCanSend(svcName, methodName)) this.sendDuplex(svcName, methodName);
          return;
        }
        // 发送中早退:Enter 表单提交经 @submit.prevent 直连这里,绕过按钮 disabled,
        // 在唯一 choke point 拦下(一元/流式共用),与按钮禁用态契约一致
        if (this.isLoading(svcName, methodName)) {
          return;
        }
        if (method && method.responseStream) {
          this.startStream(svcName, methodName);
          return;
        }
        var key = this.methodKey(svcName, methodName);
        this.markLoading(key);
        this.setCopied(key, false);
        sendMessage({
          type: 'call',
          service: svcName,
          method: methodName,
          values: this.formValues[key] || {},
          metadata: this.collectMetadata(key),
        });
      },

      startStream: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        this.beginStream(key, {});
        sendMessage({
          type: 'callStream',
          service: svcName,
          method: methodName,
          values: this.formValues[key] || {},
          metadata: this.collectMetadata(key),
        });
      },

      // 流结果区复位(服务端流与 client·bidi 共用);extra 并入初始流状态
      beginStream: function (key, extra) {
        // 流式发送态:按钮变「发送中...」并禁用,流结束/取消/出错经 applyStreamEnd/applyCallResult 复位
        this.markLoading(key);
        this.setResult(key, null);
        this.setCopied(key, false);
        // 折叠树态随流重置:旧 chunk 行/字节缓存与展开态一并清零(0.3.41)
        this.streamTrees = Object.assign({}, this.streamTrees, { [key]: [] });
        this.chunkSizes = Object.assign({}, this.chunkSizes, { [key]: [] });
        this.treeOpen = Object.assign({}, this.treeOpen, { [key]: { nodes: {}, chunks: {} } });
        this.setRespMeta(key, { headers: [], trailers: [], open: false });
        this.streams = Object.assign({}, this.streams, {
          [key]: Object.assign({ chunks: [], done: false, cancelled: false, durationMs: 0, dropped: 0 }, extra),
        });
      },

      // ---- client-stream / bidi 会话(0.3.78,ADR-0013):打开 → 逐条发送 → 结束发送;取消复用 cancelStream ----

      openDuplex: function (svcName, methodName) {
        if (workbenchStore().connState === 'fail' || this.streamIsLive(svcName, methodName)) return;
        var key = this.methodKey(svcName, methodName);
        this.beginStream(key, { duplex: true, sent: 0, halfClosed: false });
        sendMessage({ type: 'streamOpen', service: svcName, method: methodName, metadata: this.collectMetadata(key) });
      },

      duplexCanSend: function (svcName, methodName) {
        var s = this.getStream(svcName, methodName);
        return Boolean(s && s.duplex && !s.done && !s.halfClosed);
      },

      sendDuplex: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var s = this.streams[key];
        sendMessage({ type: 'streamSend', service: svcName, method: methodName, values: this.formValues[key] || {} });
        this.streams = Object.assign({}, this.streams, { [key]: Object.assign({}, s, { sent: (s.sent || 0) + 1 }) });
      },

      halfCloseDuplex: function (svcName, methodName) {
        if (!this.duplexCanSend(svcName, methodName)) return;
        var key = this.methodKey(svcName, methodName);
        sendMessage({ type: 'streamHalfClose', service: svcName, method: methodName });
        this.streams = Object.assign({}, this.streams, { [key]: Object.assign({}, this.streams[key], { halfClosed: true }) });
      },

      duplexSentText: function (svcName, methodName) {
        var s = this.getStream(svcName, methodName);
        return s && s.duplex ? str('duplexSent', { count: s.sent || 0 }) : '';
      },

      // ---- 复制为 grpcurl(0.3.78):宿主拼命令(需 proto 路径与 TLS 配置),回 {type:'grpcurl'} 后写剪贴板 ----

      copyGrpcurl: function (svcName, methodName, method) {
        var key = this.methodKey(svcName, methodName);
        if (this.showJsonPane(key, method) && !this.applyJsonToForm(key, method)) return;
        sendMessage({
          type: 'exportGrpcurl',
          service: svcName,
          method: methodName,
          values: this.formValues[key] || {},
          metadata: this.collectMetadata(key),
        });
      },

      // ---- 请求历史(0.3.78) ----

      applyHistory: function (entries) {
        this.history = Array.isArray(entries) ? entries : [];
      },

      historyFor: function (svcName, methodName) {
        return this.history.filter(function (e) {
          return e.service === svcName && e.method === methodName;
        });
      },

      isHistoryOpen: function (key) {
        return this.historyOpen[key] === true;
      },

      toggleHistory: function (key) {
        this.historyOpen = Object.assign({}, this.historyOpen, { [key]: !this.historyOpen[key] });
      },

      historyLabel: function (entry) {
        var d = new Date(entry.ts);
        var pad = function (n) { return n < 10 ? '0' + n : String(n); };
        var time = (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
        return time + '  ' + (entry.durationMs || 0) + 'ms';
      },

      // 0.3.96(P1-12):cancelled 优先于 ok——用户主动取消的流既不是成功也不是失败,走中性标记
      historyMark: function (entry) {
        if (entry && entry.cancelled) return '\u25A0';
        return entry && entry.ok ? '\u2713' : '\u2717';
      },

      historyMarkClass: function (entry) {
        if (entry && entry.cancelled) return 'result-cancelled';
        return entry && entry.ok ? 'result-ok' : 'result-err';
      },

      // 恢复入参与 headers;JSON 页同步重生成文本(否则切过去仍是旧文本)
      restoreHistory: function (svcName, methodName, method, entry) {
        var key = this.methodKey(svcName, methodName);
        var values = JSON.parse(JSON.stringify(entry.values || {}));
        this.formValues = Object.assign({}, this.formValues, { [key]: values });
        this.headers = Object.assign({}, this.headers, {
          [key]: (entry.metadata || []).map(function (e) { return { key: String(e.key || ''), value: String(e.value || '') }; }),
        });
        this.setJsonText(key, JSON.stringify(window.FormMapping.formValuesToJson(method.requestFields, values), null, 2));
        this.setJsonError(key, null);
        this.setJsonWarnings(key, []);
        this.setFormError(key, '');
        showNotice(workbenchStore(), str('historyRestored'), 'ok');
      },

      cancelStream: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var stream = this.streams[key];
        if (stream) {
          this.streams = Object.assign({}, this.streams, {
            [key]: Object.assign({}, stream, { cancelled: true }),
          });
        }
        sendMessage({ type: 'cancelStream', service: svcName, method: methodName });
      },

      applyCallResult: function (payload) {
        if (!payload || typeof payload.service !== 'string' || typeof payload.method !== 'string') {
          return;
        }
        var key = this.methodKey(payload.service, payload.method);
        this.setResult(key, payload);
        // 0.3.41:一元成功且带结构化 data → 一次构建折叠树;根行种子展开(顶层键可见),
        // 整条替换 = 重调重置展开态。错误/无 data 清掉上次成功的树,退原始 <pre>
        // (否则失败徽标旁会挂着上一次响应的旧树)。
        if (payload.result && payload.result.status === 'ok' && payload.result.data !== undefined) {
          this.resultTrees = Object.assign({}, this.resultTrees, {
            [key]: window.ResultTree.buildResultTree(payload.result.data),
          });
          this.treeOpen = Object.assign({}, this.treeOpen, {
            [key]: { nodes: { '': true }, chunks: {} },
          });
        } else {
          this.resultTrees = Object.assign({}, this.resultTrees, { [key]: null });
        }

        this.setLoading(key, false);
        var stream = this.streams[key];
        // 0.3.96(P1-11):流报错时保留已收到的 headers/trailers——toErrorPayload 不带这两个字段,
        // 无条件 setRespMeta([]) 会把流中途已收到的响应元数据整块清掉,与「错误横幅与
        // 已收 chunk 并存」的意图相悖。一元报错没有流上下文,照旧清掉上次的陈旧元数据。
        var streamErrored = Boolean(stream) && !(payload.result && payload.result.status === 'ok');
        if (!streamErrored) {
          this.setRespMeta(key, {
            headers: Array.isArray(payload.responseHeaders) ? payload.responseHeaders : [],
            trailers: Array.isArray(payload.responseTrailers) ? payload.responseTrailers : [],
          });
        }
        if (stream) {
          this.streams = Object.assign({}, this.streams, {
            [key]: Object.assign({}, stream, { done: true }),
          });
        }
      },

      applyStreamMeta: function (msg) {
        var key = this.methodKey(msg.service, msg.method);
        if (msg.type === 'streamHeaders') {
          this.setRespMeta(key, { headers: Array.isArray(msg.headers) ? msg.headers : [] });
        } else {
          this.setRespMeta(key, { trailers: Array.isArray(msg.trailers) ? msg.trailers : [] });
        }
      },

      applyStreamChunk: function (msg) {
        var key = this.methodKey(msg.service, msg.method);
        var stream = this.streams[key];
        if (!stream) {
          stream = { chunks: [], done: false, cancelled: false, durationMs: 0, dropped: 0 };
        }
        // 有界窗口(0.3.44):只保留最近 MAX_STREAM_CHUNKS 条的原始数据/树行/字节数,
        // 长流不再无限吃内存与 DOM;dropped 记账供绝对序号偏移
        var max = window.ResultTree.MAX_STREAM_CHUNKS;
        var rc = window.ResultTree.pushBounded(stream.chunks, msg.data, max);
        var rt = window.ResultTree.pushBounded(
          this.streamTrees[key] || [],
          window.ResultTree.buildResultTree(msg.data),
          max,
        );
        var rs = window.ResultTree.pushBounded(
          this.chunkSizes[key] || [],
          new TextEncoder().encode(JSON.stringify(msg.data)).length,
          max,
        );
        this.streams = Object.assign({}, this.streams, {
          [key]: Object.assign({}, stream, { chunks: rc.items, done: false, dropped: (stream.dropped || 0) + rc.dropped }),
        });
        this.streamTrees = Object.assign({}, this.streamTrees, { [key]: rt.items });
        this.chunkSizes = Object.assign({}, this.chunkSizes, { [key]: rs.items });
        // 0.3.64 服务页流方法收满上限自动停:cap>0 且总量达标 → 取消流并按「完成」态展示(capped)
        // 0.3.65 空值 = 缺省上限(此前误为不限)
        var cap = this.seqMaxMsgsValue(key);
        if (cap === null) cap = SEQ_STREAM_CAP_DEFAULT;
        var total = rc.items.length + ((stream.dropped || 0) + rc.dropped);
        var cur = this.streams[key];
        if (cap > 0 && total >= cap && cur && !cur.done && !cur.capped) {
          this.streams = Object.assign({}, this.streams, { [key]: Object.assign({}, cur, { capped: true }) });
          showNotice(workbenchStore(), str('streamCapReached', { count: total }), 'warn');
          this.cancelStream(msg.service, msg.method);
        }
      },

      applyStreamEnd: function (msg) {
        var key = this.methodKey(msg.service, msg.method);
        var stream = this.streams[key];
        if (!stream) {
          return;
        }
        this.setLoading(key, false);
        this.streams = Object.assign({}, this.streams, {
          [key]: Object.assign({}, stream, { done: true, durationMs: msg.durationMs || 0 }),
        });
      },

      getStreamBody: function (svcName, methodName) {
        // chunk 优先(0.3.70):此前 result 为 error 时只返回错误文本,复制流结果
        // 会把已收到的 chunk 一并丢掉;现在有 chunk 就复制 chunk,无 chunk 才退回错误文本
        var stream = this.getStream(svcName, methodName);
        if (stream && stream.chunks && stream.chunks.length > 0) {
          return stream.chunks
            .map(function (chunk) {
              return JSON.stringify(chunk, null, 2);
            })
            .join('\n\n');
        }
        var result = this.getResult(svcName, methodName);
        if (result && result.result && result.result.status === 'error') {
          return result.resultBody || '';
        }
        return '';
      },

      copyStreamResult: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var body = this.getStreamBody(svcName, methodName);
        if (!body) return;
        var self = this;
        copyText(body).then(function (ok) {
          if (!ok) return;
          self.setCopied(key, true);
          setTimeout(function () {
            self.setCopied(key, false);
          }, 2000);
        });
      },

      copyResult: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var result = this.getResult(svcName, methodName);
        var body = result ? result.resultBody : null;
        if (!body) return;
        var self = this;
        copyText(body).then(function (ok) {
          if (!ok) return;
          self.setCopied(key, true);
          setTimeout(function () {
            self.setCopied(key, false);
          }, 2000);
        });
      },

      copyMethodName: function (svcName, methodName) {
        var key = this.methodKey(svcName, methodName);
        var self = this;
        copyText(methodName).then(function (ok) {
          if (!ok) return;
          self.copiedMethodKey = key;
          setTimeout(function () {
            self.copiedMethodKey = null;
          }, 2000);
        });
      },

      isMethodCopied: function (svcName, methodName) {
        return this.copiedMethodKey === this.methodKey(svcName, methodName);
      },

      copyServiceName: function (svc) {
        // 徽标态按身份记;剪贴板复制显示短名
        var self = this;
        copyText(svc.name).then(function (ok) {
          if (!ok) return;
          self.copiedServiceName = self.svcId(svc);
          setTimeout(function () {
            self.copiedServiceName = null;
          }, 2000);
        });
      },

      isServiceCopied: function (svc) {
        return this.copiedServiceName === this.svcId(svc);
      },

      // ---- 调用序列(0.3.59,ADR-0012) ----

      setView: function (v) {
        Alpine.store('workbench').view = v;
        if (v === 'sequence') this.requestSequences();
      },

      // 0.3.67 回到顶部:平滑滚顶并立即藏按钮
      backToTop: function () {
        // 尊重系统「减少动态效果」:与 scrollToMethodRow 同契约(CSS 的 reduce 块管不到 JS)
        var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
        Alpine.store('workbench').backTop = false;
      },

      setSeqTab: function (v) {
        this.seqTab = v;
      },

      // 0.3.63 步骤入参默认折叠:缺省即折叠,点击展开
      isSeqStepOpen: function (id) {
        return this.seqStepOpen[id] === true;
      },

      toggleSeqStep: function (id) {
        this.seqStepOpen = Object.assign({}, this.seqStepOpen, { [id]: !this.isSeqStepOpen(id) });
      },

      lookupMethod: function (service, methodName) {
        var services = Alpine.store('workbench').services;
        for (var i = 0; i < services.length; i++) {
          if (services[i].name === service || services[i].fullName === service) {
            var ms = services[i].methods;
            for (var j = 0; j < ms.length; j++) {
              if (ms[j].name === methodName) return ms[j];
            }
          }
        }
        return null;
      },

      // 服务视图“加入序列”:把当前方法连同入参快照追加为一步(快照到该步自己的编辑器键,与源表单脱钩)
      addToSequence: function (svc, m) {
        var srcKey = this.methodKey(this.svcId(svc), m.name);
        this.ensureFormValues(srcKey, m);
        var id = 'seq' + (this.seqIdSeq++);
        var mode = this.getEditorMode(srcKey);
        this.seqSteps = this.seqSteps.concat([{
          id: id,
          service: this.svcId(svc),
          method: m.name,
          responseStream: !!m.responseStream,
        }]);
        this.formValues = Object.assign({}, this.formValues, { [id]: JSON.parse(JSON.stringify(this.formValues[srcKey] || {})) });
        this.editorMode = Object.assign({}, this.editorMode, { [id]: mode });
        this.jsonText = Object.assign({}, this.jsonText, { [id]: this.jsonText[srcKey] || '' });
        this.seqTab = 'steps'; // 新加的步在序列 tab 可见
        // 0.3.66 加入后不切视图,仅瞬时提示;避免打断服务页浏览
        showNotice(workbenchStore(), str('seqAdded', { method: m.name }), 'ok');
      },

      removeStep: function (i) {
        // 0.3.91(W2):运行中报告按当前步索引对齐,删步即错位;模板按钮亦已禁用,此为 choke point
        if (this.seqRunning) return;
        // 0.3.91(W6):步级 maps 按 id 保留未删,原位插回即完整恢复
        var removed = this.seqSteps[i];
        this.seqSteps = this.seqSteps.filter(function (_s, idx) { return idx !== i; });
        var self = this;
        showNotice(workbenchStore(), str('stepRemoved'), 'ok', function () {
          var arr = self.seqSteps.slice();
          arr.splice(Math.min(i, arr.length), 0, removed);
          self.seqSteps = arr;
          showNotice(workbenchStore(), str('undoDone'), 'ok');
        });
      },

      moveStep: function (i, dir) {
        // 0.3.91(W2):运行中移步即报告错位;与 removeStep 同守卫
        if (this.seqRunning) return;
        var j = i + dir;
        if (j < 0 || j >= this.seqSteps.length) return;
        var arr = this.seqSteps.slice();
        var tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
        this.seqSteps = arr;
      },

      stepMethod: function (step) {
        return this.lookupMethod(step.service, step.method);
      },

      // 占位符静态标红:扫该步入参里的 {{...}},前向/自引用与结构非法列出(路径能否取到值属运行时,不在此判)
      stepRefProblems: function (step, index) {
        if (typeof window.Placeholder === 'undefined') return [];
        var mode = this.getEditorMode(step.id);
        var text = mode === 'json'
          ? this.getJsonText(step.id)
          : JSON.stringify(this.formValues[step.id] || {});
        if (!text) return [];
        return window.Placeholder.findInvalidRefs(text, index, workbenchStore().envVars).map(function (b) {
          return b.raw + ' \u2014 ' + b.reason;
        });
      },

      buildSequencePayload: function () {
        var self = this;
        return {
          name: this.seqName,
          steps: this.seqSteps.map(function (s) {
            var mode = self.getEditorMode(s.id);
            var step = { service: s.service, method: s.method, mode: mode, responseStream: s.responseStream };
            if (mode === 'json') step.jsonText = self.getJsonText(s.id);
            else step.values = self.formValues[s.id] || {};
            // 0.3.64 步级 metadata 覆盖(编辑器初始空,故仅覆盖项)与流接收上限
            // 0.3.96(P1-14):必须传 noGlobal=true,否则步方法失效时会把全局 metadata 误写成步级覆盖并持久化
            var md = self.collectMetadata(s.id, true);
            if (md.length) step.metadata = md;
            var mm = self.seqMaxMsgsValue(s.id);
            if (mm !== null) step.maxMessages = mm;
            var as = self.collectAsserts(s.id);
            if (as.length) step.assertions = as;
            return step;
          }),
        };
      },

      requestSequences: function () {
        sendMessage({ type: 'listSequences' });
      },

      runSequence: function () {
        if (this.sendBlocked()) return;
        if (this.seqRunning) return;
        if (this.seqSteps.length === 0) { this.showSeqNotice(str('seqEmpty'), 'warn'); return; }
        this.seqReport = {};
        this.seqTreeOpen = {};
        this.seqNotice = '';
        this.seqStatus = 'running';
        this.seqRunning = true;
        this.seqTab = 'report'; // 点运行立即切报告 tab,所见即所得
        sendMessage({ type: 'runSequence', sequence: this.buildSequencePayload() });
      },

      stopSequence: function () {
        if (this.seqStopping) return;
        // 增强:seqStopping 只在 stepStreamEnd / end 复位,而一元步没有流收尾事件——
        // 点完停止按钮会一直显示「正在停止…」直到那一元返回,服务端慢时像卡死。
        // 当前步不是流式就直接放行(停止请求已发出,后续事件照常收)。
        var waitingOnStream = false;
        for (var k in this.seqReport) {
          var r = this.seqReport[k];
          if (r && r.status === 'running' && r.responseStream) {
            waitingOnStream = true;
            break;
          }
        }
        if (waitingOnStream) this.seqStopping = true;
        sendMessage({ type: 'stopSequence' });
      },

      endSeqStream: function () {
        if (this.seqStopping) return;
        this.seqStopping = true;
        sendMessage({ type: 'endSequenceStream' });
      },

      // 当前是否有“运行中的流步骤”:常驻控件条上的「结束并继续」显隐门控。
      // 报告行内的同款按钮随 chunk 高频重渲染,点击可能被 DOM 重建吞掉;控件条不重渲染,点击必达(0.3.62)。
      seqHasRunningStream: function () {
        for (var k in this.seqReport) {
          var r = this.seqReport[k];
          if (r && r.status === 'running' && r.responseStream) return true;
        }
        return false;
      },

      saveSequence: function () {
        if (!(this.seqName || '').trim()) { this.showSeqNotice(str('seqNameRequired'), 'warn'); return; }
        if (this.seqSteps.length === 0) { this.showSeqNotice(str('seqEmpty'), 'warn'); return; }
        // 同名覆盖确认在宿主侧(0.3.72):webview 的 confirm() 在 VS Code 沙箱 iframe
        // 被禁用(allow-modals 未设置),调用即抛错——这里只负责发消息
        sendMessage({ type: 'saveSequence', sequence: this.buildSequencePayload() });
      },

      loadSequence: function (name) {
        sendMessage({ type: 'loadSequence', name: name });
      },

      deleteSequence: function (name) {
        // 删除确认在宿主侧(0.3.72):同上,webview 内 confirm() 不可用
        sendMessage({ type: 'deleteSequence', name: name });
      },

      // 0.3.84 kind 决定 .seq-notice-<kind> 语义色(校验失败/中止不再与「完成」同灰)
      showSeqNotice: function (text, kind) {
        this.seqNotice = text || '';
        this.seqNoticeKind = kind === 'ok' || kind === 'err' ? kind : 'warn';
      },

      applySequences: function (list) {
        this.seqSaved = Array.isArray(list) ? list : [];
      },

      applySequenceLoaded: function (seq) {
        if (!seq) { this.showSeqNotice(str('seqLoadMiss'), 'warn'); return; }
        // 0.3.91(W2):旧报告按步索引对齐,加载新序列必须清,否则错挂到新步上
        this.seqReport = {};
        var self = this;
        this.seqName = seq.name || '';
        this.seqSteps = [];
        (seq.steps || []).forEach(function (st) {
          var id = 'seq' + (self.seqIdSeq++);
          var m = self.lookupMethod(st.service, st.method);
          self.seqSteps.push({ id: id, service: st.service, method: st.method, responseStream: !!st.responseStream });
          var mode = st.mode === 'json' ? 'json' : 'form';
          self.editorMode = Object.assign({}, self.editorMode, { [id]: mode });
          // 0.3.64 还原步级 metadata 覆盖与流接收上限
          self.headers = Object.assign({}, self.headers, {
            [id]: (st.metadata || []).map(function (e) { return { key: e.key, value: e.value }; }),
          });
          self.seqMaxMsgs = Object.assign({}, self.seqMaxMsgs, { [id]: st.maxMessages == null ? '' : String(st.maxMessages) });
          // 0.3.78 还原步骤断言
          self.seqAsserts = Object.assign({}, self.seqAsserts, {
            [id]: (st.assertions || []).map(function (a) {
              return { path: a.path || '', op: a.op || 'eq', expected: a.expected == null ? '' : String(a.expected) };
            }),
          });
          if (mode === 'json') {
            self.jsonText = Object.assign({}, self.jsonText, { [id]: st.jsonText || '' });
            self.formValues = Object.assign({}, self.formValues, { [id]: m ? self.initFieldValues(m.requestFields) : {} });
          } else {
            self.formValues = Object.assign({}, self.formValues, { [id]: st.values || (m ? self.initFieldValues(m.requestFields) : {}) });
          }
        });
        this.seqTab = 'steps'; // 加载后回到步骤编辑查看/调整
        Alpine.store('workbench').view = 'sequence';
      },

      // 引擎事件 → 序列报告(按步序号)
      applySeqEvent: function (ev) {
        if (!ev || typeof ev !== 'object') return;
        var rep;
        switch (ev.type) {
          case 'validationFailed':
            this.showSeqNotice(str('seqValidationFailed', { count: (ev.missing || []).length }), 'err');
            break;
          // 0.3.91(H1):引擎运行前配置/首载抛错的可见通知;seqRunning 由随后的 end 复位
          case 'runError':
            this.showSeqNotice(str('seqRunError', { message: ev.message || '' }), 'err');
            break;
          case 'stepStart':
            rep = Object.assign({}, this.seqReport);
            rep[ev.index] = {
              status: 'running', service: ev.service, method: ev.method,
              responseStream: ev.responseStream, values: ev.values, chunks: [], dropped: 0,
              maxMessages: typeof ev.maxMessages === 'number' ? ev.maxMessages : SEQ_STREAM_CAP_DEFAULT,
              body: '', error: '', durationMs: 0,
              // 0.3.81 折叠树载荷:一元 tree / 流式每 chunk 树行与字节数,与 chunks 同窗口索引对齐
              tree: null, chunkTrees: [], chunkSizes: [],
            };
            this.seqReport = rep;
            break;
          case 'stepChunk':
            rep = Object.assign({}, this.seqReport);
            if (rep[ev.index]) {
              // 0.3.64 按步上限有界(步级 maxMessages,0=不限),防长流撑爆报告区
              var rc = window.ResultTree.pushBounded(rep[ev.index].chunks || [], ev.data, rep[ev.index].maxMessages);
              // 0.3.81 树行/字节数与 chunks 同窗同 max,索引对齐;字节数 append 时缓存,折叠条渲染零 stringify
              var rt = window.ResultTree.pushBounded(rep[ev.index].chunkTrees || [], window.ResultTree.buildResultTree(ev.data), rep[ev.index].maxMessages);
              var rs = window.ResultTree.pushBounded(rep[ev.index].chunkSizes || [], new TextEncoder().encode(JSON.stringify(ev.data)).length, rep[ev.index].maxMessages);
              rep[ev.index] = Object.assign({}, rep[ev.index], {
                chunks: rc.items,
                chunkTrees: rt.items,
                chunkSizes: rs.items,
                dropped: (rep[ev.index].dropped || 0) + rc.dropped,
              });
              this.seqReport = rep;
            }
            break;
          case 'stepUnaryResult': {
            rep = Object.assign({}, this.seqReport);
            var p = ev.payload || {};
            var ok = p.result && p.result.status === 'ok';
            // 0.3.81 与普通结果同构:成功且带结构化 data → 一次构建折叠树;错误/无 data 退原始 <pre>
            var treeable = ok && p.result.data !== undefined;
            rep[ev.index] = Object.assign({}, rep[ev.index], {
              status: ok ? 'ok' : 'error',
              body: p.resultBody || '',
              durationMs: (p.result && p.result.durationMs) || 0,
              error: ok ? '' : (p.resultBody || ''),
              tree: treeable ? window.ResultTree.buildResultTree(p.result.data) : null,
            });
            if (treeable) {
              // 根行种子展开(顶层键可见),同 applyCallResult
              this.seqTreeOpen = Object.assign({}, this.seqTreeOpen, {
                [ev.index]: { nodes: { '': true }, chunks: {} },
              });
            }
            this.seqReport = rep;
            break;
          }
          case 'stepStreamEnd':
            rep = Object.assign({}, this.seqReport);
            rep[ev.index] = Object.assign({}, rep[ev.index], {
              status: ev.ok ? 'ok' : 'error', durationMs: ev.durationMs || 0, error: ev.ok ? '' : (ev.error || ''),
            });
            this.seqReport = rep;
            this.seqStopping = false; // 流步骤已收尾,解除「正在停止」
            break;
          case 'stepAssertions':
            rep = Object.assign({}, this.seqReport);
            rep[ev.index] = Object.assign({}, rep[ev.index], { assertions: Array.isArray(ev.results) ? ev.results : [] });
            this.seqReport = rep;
            break;
          case 'stepFailed':
            rep = Object.assign({}, this.seqReport);
            rep[ev.index] = Object.assign({}, rep[ev.index], { status: 'error', error: ev.error || '' });
            this.seqReport = rep;
            break;
          case 'end':
            this.seqRunning = false;
            this.seqStopping = false;
            this.seqStatus = ev.status;
            // quiet:具体原因(失效步清单/运行前报错/作用域拦截)已由前一个事件弹给用户,
            // 这里只复位状态,不再用笼统的结束通知把它顶掉。
            if (ev.quiet) break;
            if (ev.status === 'completed') this.showSeqNotice(str('seqCompleted'), 'ok');
            else if (ev.status === 'aborted') this.showSeqNotice(str('seqAborted'), 'err');
            else if (ev.status === 'stopped') this.showSeqNotice(str('seqStopped'), 'warn');
            break;
        }
      },

      // 报告行(按当前 seqSteps 顺序对齐步序号)
      seqReportEntries: function () {
        var self = this;
        return this.seqSteps.map(function (s, i) {
          var r = self.seqReport[i];
          return {
            index: i, service: s.service, method: s.method,
            status: r ? r.status : 'pending',
            durationMs: r ? r.durationMs : 0,
            body: r ? r.body : '',
            error: r ? r.error : '',
            chunks: r ? r.chunks : [],
            dropped: r ? (r.dropped || 0) : 0,
            assertions: r ? (r.assertions || []) : [],
            responseStream: s.responseStream,
          };
        });
      },

      // 0.3.81 序列报告折叠树(与普通结果同构):展开态 seqTreeOpen[index] = {nodes, chunks}
      seqTreeAvailable: function (index) {
        var r = this.seqReport[index];
        return Boolean(r && r.tree);
      },

      seqTreeRows: function (index) {
        var r = this.seqReport[index];
        var t = this.seqTreeOpen[index];
        var nodes = (t && t.nodes) || {};
        return window.ResultTree.visibleRows((r && r.tree) || [], function (path) {
          return nodes[path] === true;
        });
      },

      seqIsTreeNodeOpen: function (index, path) {
        var t = this.seqTreeOpen[index];
        return Boolean(t && t.nodes[path] === true);
      },

      seqToggleTreeNode: function (index, path) {
        var t = this.seqTreeOpen[index] || { nodes: {}, chunks: {} };
        this.seqTreeOpen = Object.assign({}, this.seqTreeOpen, {
          [index]: Object.assign({}, t, {
            nodes: Object.assign({}, t.nodes, { [path]: !t.nodes[path] }),
          }),
        });
      },

      seqStreamTreeable: function (index) {
        var r = this.seqReport[index];
        return Boolean(r && r.chunks && r.chunks.length > 0);
      },

      // 每 chunk 一条折叠条(#绝对序号 · 大小);序号带 dropped 偏移,窗口滑出后展开态仍稳定
      seqChunkSections: function (index) {
        var r = this.seqReport[index];
        if (!r || !r.chunks) return [];
        var dropped = r.dropped || 0;
        var sizes = r.chunkSizes || [];
        return r.chunks.map(function (_c, i) {
          var idx = i + dropped;
          return { idx: idx, label: window.ResultTree.formatChunkLabel(idx, sizes[i] || 0) };
        });
      },

      seqIsChunkTreeOpen: function (index, idx) {
        var t = this.seqTreeOpen[index];
        return Boolean(t && t.chunks[idx] === true);
      },

      seqToggleChunkTree: function (index, idx) {
        var t = this.seqTreeOpen[index] || { nodes: {}, chunks: {} };
        this.seqTreeOpen = Object.assign({}, this.seqTreeOpen, {
          [index]: Object.assign({}, t, {
            chunks: Object.assign({}, t.chunks, { [idx]: !t.chunks[idx] }),
          }),
        });
      },

      seqChunkTreeRows: function (index, idx) {
        var t = this.seqTreeOpen[index];
        if (!t || t.chunks[idx] !== true) return [];
        var r = this.seqReport[index];
        if (!r) return [];
        var rows = (r.chunkTrees || [])[idx - (r.dropped || 0)] || [];
        if (rows.length === 0) return []; // 已被窗口挤出的早期块
        var nodes = t.nodes || {};
        return window.ResultTree.visibleRows(rows, function (path) {
          return nodes[path] === true;
        });
      },

      // 全部展开/收起(树级):任一步有容器节点或 chunk 条未开 → 全展开,否则全收起
      allSeqReportOpen: function () {
        for (var k in this.seqReport) {
          if (!Object.prototype.hasOwnProperty.call(this.seqReport, k)) continue;
          var r = this.seqReport[k];
          var t = this.seqTreeOpen[k] || { nodes: {}, chunks: {} };
          var trees = (r.tree ? [r.tree] : []).concat(r.chunkTrees || []);
          for (var i = 0; i < trees.length; i++) {
            var paths = window.ResultTree.collectContainerPaths(trees[i]);
            for (var j = 0; j < paths.length; j++) {
              if (t.nodes[paths[j]] !== true) return false;
            }
          }
          var dropped = r.dropped || 0;
          for (var c = 0; c < (r.chunks || []).length; c++) {
            if (t.chunks[c + dropped] !== true) return false;
          }
        }
        return true;
      },

      toggleAllSeqReport: function () {
        var open = !this.allSeqReportOpen();
        var next = {};
        for (var k in this.seqReport) {
          if (!Object.prototype.hasOwnProperty.call(this.seqReport, k)) continue;
          var r = this.seqReport[k];
          var nodes = {};
          var chunks = {};
          if (open) {
            var dropped = r.dropped || 0;
            if (r.tree) {
              window.ResultTree.collectContainerPaths(r.tree).forEach(function (p) { nodes[p] = true; });
            }
            (r.chunkTrees || []).forEach(function (rows, ci) {
              chunks[ci + dropped] = true;
              window.ResultTree.collectContainerPaths(rows).forEach(function (p) { nodes[p] = true; });
            });
          }
          next[k] = { nodes: nodes, chunks: chunks };
        }
        this.seqTreeOpen = next;
      },

      // ---- 步骤断言(0.3.78):路径相对 {data | chunks/count, durationMs} ----

      assertOps: function () {
        return ASSERT_OPS;
      },

      assertNeedsExpected: function (op) {
        return op !== 'exists' && op !== 'notExists';
      },

      getAsserts: function (id) {
        return this.seqAsserts[id] || [];
      },

      addAssert: function (id) {
        this.seqAsserts = Object.assign({}, this.seqAsserts, {
          [id]: this.getAsserts(id).concat([{ path: 'data.', op: 'eq', expected: '' }]),
        });
      },

      removeAssert: function (id, idx) {
        this.seqAsserts = Object.assign({}, this.seqAsserts, {
          [id]: this.getAsserts(id).filter(function (_a, i) { return i !== idx; }),
        });
      },

      setAssertField: function (id, idx, field, value) {
        this.seqAsserts = Object.assign({}, this.seqAsserts, {
          [id]: this.getAsserts(id).map(function (a, i) {
            if (i !== idx) return a;
            var next = Object.assign({}, a);
            next[field] = value;
            return next;
          }),
        });
      },

      // 空路径丢弃;exists 类不带 expected
      collectAsserts: function (id) {
        var self = this;
        return this.getAsserts(id)
          .filter(function (a) { return (a.path || '').trim(); })
          .map(function (a) {
            var out = { path: a.path.trim(), op: a.op };
            if (self.assertNeedsExpected(a.op)) out.expected = a.expected || '';
            return out;
          });
      },

      assertLine: function (r) {
        var label = r.op;
        for (var i = 0; i < ASSERT_OPS.length; i++) {
          if (ASSERT_OPS[i].op === r.op) label = ASSERT_OPS[i].label;
        }
        var text = (r.ok ? '\u2713 ' : '\u2717 ') + r.path + ' ' + label + (r.expected != null ? ' ' + r.expected : '');
        if (r.error) return text + '  \u2014 ' + r.error;
        if (!r.ok) text += '  \u2014 ' + str('assertActual', { value: r.actual === undefined ? 'undefined' : JSON.stringify(r.actual) });
        return text;
      },

      seqStepTitle: function (entry) {
        return '#' + (entry.index + 1) + '  ' + entry.method;
      },

      // 报告卡可见性:任一步已启动(seqReport 有条目)即显示;@alpinejs/csp 不支持模板内函数表达式,收敛到这里
      hasSeqReport: function () {
        for (var k in this.seqReport) {
          if (Object.prototype.hasOwnProperty.call(this.seqReport, k)) return true;
        }
        return false;
      },

      seqChunkText: function (chunks) {
        return (chunks || []).map(function (c) { return JSON.stringify(c, null, 2); }).join('\n\n');
      },

      // 0.3.64 步级 maxMessages 解析:空/非法 = null(不写字段,引擎缺省 100);0 = 不限
      seqMaxMsgsValue: function (id) {
        var raw = (this.seqMaxMsgs[id] || '').trim();
        if (raw === '') return null;
        var n = Number(raw);
        if (!isFinite(n) || n < 0) return null;
        return Math.floor(n);
      },

      // 0.3.64 写入上限输入值:@alpinejs/csp 模板不支持内联 Object.assign 赋值,必须走方法
      setSeqMaxMsgs: function (id, value) {
        this.seqMaxMsgs = Object.assign({}, this.seqMaxMsgs, { [id]: value });
      },

      // 报告行 chunk 计数:含被挤出的早期块,总量真实(与单调用 streamChunkCountText 同语义)
      seqChunkCountText: function (entry) {
        var total = (entry.chunks ? entry.chunks.length : 0) + (entry.dropped || 0);
        return str('chunkCount', { count: total });
      },

      copySeqReport: function () {
        var self = this;
        var text = this.seqReportEntries().map(function (e) {
          var head = self.seqStepTitle(e) + '  [' + e.status + (e.durationMs ? ' ' + e.durationMs + 'ms' : '') + ']';
          var body = e.responseStream ? self.seqChunkText(e.chunks) : e.body;
          var asserts = e.assertions.map(function (a) { return self.assertLine(a); }).join('\n');
          // 0.3.96(P1-8):窗口挤出的早期 chunk 必须写进粘贴文本——否则报告写 N 条、粘出来少了早期块,
          // 用户以为拿到的是全量。计数文本 seqChunkCountText 本就含 dropped,复制不能装不知道。
          var droppedNote = e.dropped > 0 ? '\n' + str('seqDroppedNote', { count: e.dropped }) : '';
          return head + (asserts ? '\n' + asserts : '') + '\n' + (body || e.error || '') + droppedNote;
        }).join('\n\n');
        if (!text) return;
        copyText(text).then(function (ok) {
          if (ok) showNotice(workbenchStore(), str('seqReportCopied'), 'ok');
        });
      },
    };
    });
  });
})();
