import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyJsonText,
  formValuesToJson,
  validateFormValues,
  validateJsonText,
  wktFromWire,
  wktKind,
  wktToWire,
} from '../runner/utils/formMapping';
import { FieldInfo } from '../runner/core/types';

/**
 * formMapping 的契约测试:逐条移植 rpc_runner client/__tests__/formMapping.test.js
 * (vitest 23 用例 → node:test),fixtures 与期望保持一致——
 * 两侧 UI 的 JSON↔表单映射语义必须逐字节同构。
 */

const fields: FieldInfo[] = [
  { name: 'fileId', type: 'number', required: false, label: 'optional', protoType: 'TYPE_UINT32' },
  { name: 'bShowComment', type: 'boolean', required: false, label: 'optional', protoType: 'TYPE_BOOL' },
  {
    name: 'status', type: 'string', required: false, label: 'optional', protoType: 'TYPE_ENUM',
    enumValues: [{ name: 'UNKNOWN', number: 0 }, { name: 'ACTIVE', number: 1 }],
  },
  { name: 'note', type: 'string', required: false, label: 'optional', protoType: 'TYPE_STRING' },
  { name: 'ids', type: 'number', required: false, label: 'repeated', protoType: 'TYPE_INT32' },
  {
    name: 'node', type: 'object', required: false, label: 'optional', protoType: 'TYPE_MESSAGE', refType: 'Node',
    nestedFields: [
      { name: 'id', type: 'number', required: false, label: 'optional', protoType: 'TYPE_UINT32' },
      { name: 'childName', type: 'string', required: false, label: 'optional', protoType: 'TYPE_STRING' },
    ],
  },
  { name: 'items', type: 'object', required: false, label: 'repeated', protoType: 'TYPE_MESSAGE', refType: 'Item' },
];

test('applyJsonText: camelCase 键映射为表单表示(数字转字符串)', () => {
  const r = applyJsonText(fields, '{"fileId": 7, "bShowComment": true, "note": "hi"}', {});
  assert.ok(r.ok);
  assert.deepEqual(r.values, { fileId: '7', bShowComment: true, note: 'hi' });
});

test('applyJsonText: 接受 snake_case 键', () => {
  const r = applyJsonText(fields, '{"file_id": 7, "b_show_comment": false}', {});
  assert.ok(r.ok);
  assert.deepEqual(r.values, { fileId: '7', bShowComment: false });
});

test('applyJsonText: file_id/fileId 冲突时精确 camelCase 优先', () => {
  const r = applyJsonText(fields, '{"file_id": 1, "fileId": 2}', {});
  assert.ok(r.ok);
  assert.equal(r.values.fileId, '2');
});

test('applyJsonText: 合并语义,JSON 未出现的键保留现值', () => {
  const r = applyJsonText(fields, '{"fileId": 9}', { note: 'keep', fileId: '1' });
  assert.ok(r.ok);
  assert.deepEqual(r.values, { note: 'keep', fileId: '9' });
});

test('applyJsonText: 未知键收进 warnings 且已知字段照常填', () => {
  const r = applyJsonText(fields, '{"fileId": 1, "nope": 2}', {});
  assert.ok(r.ok);
  assert.deepEqual(r.warnings, ['nope']);
  assert.equal(r.values.fileId, '1');
});

test('applyJsonText: 嵌套未知键以点路径报警', () => {
  const r = applyJsonText(fields, '{"node": {"id": 1, "zzz": true}}', {});
  assert.ok(r.ok);
  assert.deepEqual(r.warnings, ['node.zzz']);
  assert.deepEqual(r.values.node, { id: '1' });
});

test('applyJsonText: 嵌套 message 深合并', () => {
  const current = { node: { id: '1', childName: 'old' } };
  const r = applyJsonText(fields, '{"node": {"child_name": "new"}}', current);
  assert.ok(r.ok);
  assert.deepEqual(r.values.node, { id: '1', childName: 'new' });
});

test('applyJsonText: 枚举数字映射为枚举名,名称字符串原样保留', () => {
  const byNumber = applyJsonText(fields, '{"status": 1}', {});
  assert.ok(byNumber.ok);
  assert.equal(byNumber.values.status, 'ACTIVE');
  const byName = applyJsonText(fields, '{"status": "UNKNOWN"}', {});
  assert.ok(byName.ok);
  assert.equal(byName.values.status, 'UNKNOWN');
});

test('applyJsonText: 数组/对象字符串化进 repeated/message 的 textarea 槽', () => {
  const r = applyJsonText(fields, '{"ids": [1, 2], "items": [{"a": 1}]}', {});
  assert.ok(r.ok);
  assert.equal(r.values.ids, '[1,2]');
  assert.equal(r.values.items, '[{"a":1}]');
});

test('applyJsonText(P1-13):JSON 里的 null = 清空该字段;键缺失才是「未提供、保留现值」', () => {
  // 审计 P1-13:null 此前被当成「未提供」,用户没法用 JSON 清空字段(嵌套 message 尤其无解)。
  const current = {
    note: 'keep', fileId: '1', bShowComment: true, ids: '[1,2]', node: { id: '3', childName: 'x' }, items: '[{"a":1}]',
  };

  // 标量 / bool / repeated / message 文本框:null → 空
  const r = applyJsonText(
    fields,
    '{"note": null, "fileId": null, "bShowComment": null, "ids": null, "items": null}',
    current,
  );
  assert.ok(r.ok);
  assert.equal(r.values.note, '', '标量清空为空串');
  assert.equal(r.values.fileId, '', '数字清空为空串');
  assert.equal(r.values.bShowComment, false, 'bool 清空为 false');
  assert.equal(r.values.ids, '', 'repeated 清空为空串');
  assert.equal(r.values.items, '', 'message 文本框清空为空串');

  // 嵌套 message:null → 空对象(不再是「保留现值」)
  const nested = applyJsonText(fields, '{"node": null}', current);
  assert.ok(nested.ok);
  assert.deepEqual(nested.values.node, {}, '嵌套 message 清空为空对象');

  // 键缺失:仍是「未提供、保留现值」(合并语义不变)
  const absent = applyJsonText(fields, '{"note": "new"}', current);
  assert.ok(absent.ok);
  assert.equal(absent.values.note, 'new');
  assert.equal(absent.values.fileId, '1', '未出现的键保留现值');
  assert.equal(absent.values.ids, '[1,2]', '未出现的键保留现值');
  assert.deepEqual(absent.values.node, { id: '3', childName: 'x' }, '未出现的键保留现值');
});

test('applyJsonText: 无效 JSON 拒绝且不碰 values', () => {
  const r = applyJsonText(fields, '{"fileId": ', { note: 'x' });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /JSON parse failed/);
});

test('applyJsonText: 顶层非对象(数组/字符串)拒绝', () => {
  assert.equal(applyJsonText(fields, '[1,2]', {}).ok, false);
  assert.equal(applyJsonText(fields, '"str"', {}).ok, false);
});

test('applyJsonText: 空文本 no-op 返回现值', () => {
  const r = applyJsonText(fields, '  ', { note: 'x' });
  assert.deepEqual(r, { ok: true, values: { note: 'x' }, warnings: [] });
});

test('applyJsonText: bool 按服务端词表转换("0"→false,"on"→true,"TRUE"→false)', () => {
  const zero = applyJsonText(fields, '{"bShowComment": "0"}', {});
  assert.ok(zero.ok);
  assert.equal(zero.values.bShowComment, false);
  const on = applyJsonText(fields, '{"bShowComment": "on"}', {});
  assert.ok(on.ok);
  assert.equal(on.values.bShowComment, true);
  const upper = applyJsonText(fields, '{"bShowComment": "TRUE"}', {});
  assert.ok(upper.ok);
  assert.equal(upper.values.bShowComment, false);
});

test('applyJsonText: repeated 字段的标量 JSON 值包成单元素数组', () => {
  const r = applyJsonText(fields, '{"ids": 5}', {});
  assert.ok(r.ok);
  assert.equal(r.values.ids, '[5]');
});

test('validateJsonText: 接受空串与普通对象', () => {
  assert.equal(validateJsonText('').ok, true);
  assert.equal(validateJsonText('{"a": 1}').ok, true);
});

test('validateJsonText: 拒绝残缺 JSON、顶层数组、顶层字符串', () => {
  assert.equal(validateJsonText('{"a": ').ok, false);
  assert.equal(validateJsonText('[1,2]').ok, false);
  assert.equal(validateJsonText('"str"').ok, false);
});

test('validateJsonText: 接受 JSON5(注释/裸键名/单引号/尾逗号)', () => {
  assert.equal(validateJsonText(`{
    // 行注释
    fileId: 1,
    'note': "hi", /* 块注释 */
  }`).ok, true);
});

test('applyJsonText: JSON5 宽松语法(注释/裸键名/单引号/尾逗号/十六进制)', () => {
  const r = applyJsonText(fields, `{
    // 行注释
    fileId: 0x1f, // 31
    'bShowComment': true, /* 尾逗号 */
  }`, {});
  assert.ok(r.ok);
  assert.deepEqual(r.values, { fileId: '31', bShowComment: true });
});

test('formValuesToJson: textarea 槽位 JSON5 字符串解析回结构化值', () => {
  const out = formValuesToJson(fields, { ids: '[1, 2,]', items: "{a: 1,}" });
  assert.deepEqual(out.ids, [1, 2]);
  assert.deepEqual(out.items, [{ a: 1 }]); // items 是 repeated message,按契约包成数组
});

test('formValuesToJson: 省略未设值字段、保留 bool、数字字符串转数字', () => {
  const out = formValuesToJson(fields, {
    fileId: '7', bShowComment: true, note: '', status: 'ACTIVE',
  });
  assert.deepEqual(out, { fileId: 7, bShowComment: true, status: 'ACTIVE' });
});

test('formValuesToJson: textarea 的 JSON 字符串解析回结构化值', () => {
  const out = formValuesToJson(fields, { ids: '[1,2]', items: '[{"a":1}]' });
  assert.deepEqual(out.ids, [1, 2]);
  assert.deepEqual(out.items, [{ a: 1 }]);
});

test('formValuesToJson: 无效 textarea JSON 保留原始字符串', () => {
  const out = formValuesToJson(fields, { ids: '[1,2' });
  assert.equal(out.ids, '[1,2');
});

test('formValuesToJson: repeated 单值包数组', () => {
  const out = formValuesToJson(fields, { ids: '5' });
  assert.deepEqual(out.ids, [5]);
});

test('formValuesToJson: 递归嵌套 message 并丢弃空对象', () => {
  const out = formValuesToJson(fields, {
    node: { id: '3', childName: '' },
    items: '',
  });
  assert.deepEqual(out, { node: { id: 3 } });
});

test('form→JSON→form 往返是不动点', () => {
  const form = { fileId: '7', bShowComment: true, status: 'ACTIVE', ids: '[1,2]', node: { id: '3' } };
  const json = formValuesToJson(fields, form);
  const r = applyJsonText(fields, JSON.stringify(json), {});
  assert.ok(r.ok);
  assert.equal(r.values.fileId, '7');
  assert.equal(r.values.bShowComment, true);
  assert.equal(r.values.status, 'ACTIVE');
  assert.equal(r.values.ids, '[1,2]');
  assert.deepEqual(r.values.node, { id: '3' });
});

// 64 位整型(type:'string',0.3.35):formValuesToJson 不转 number,JSON 进表单也保持 string
const int64Fields: FieldInfo[] = [
  { name: 'bigId', type: 'string', required: false, label: 'optional', protoType: 'TYPE_INT64' },
];

test('formValuesToJson: 64 位整型保持 string 不 Number()', () => {
  assert.deepEqual(formValuesToJson(int64Fields, { bigId: '9223372036854775807' }), {
    bigId: '9223372036854775807',
  });
});

test('applyJsonText: 64 位整型 JSON 数字进表单为 string', () => {
  const r = applyJsonText(int64Fields, '{"bigId": 123}', {});
  assert.ok(r.ok);
  assert.deepEqual(r.values, { bigId: '123' });
});

// ---- validateFormValues(0.3.44):发送前表单值校验,问题清单为空 = 可发 ----

test('validateFormValues:合法/空值不报问题', () => {
  assert.deepEqual(validateFormValues(fields, { fileId: '42', note: 'x', ids: '[1,2]' }), []);
  assert.deepEqual(validateFormValues(fields, {}), [], '全空 = 未填,不算问题');
});

test('validateFormValues:数字字段非数字文本报问题;int64 文本放行', () => {
  const problems = validateFormValues(fields, { fileId: 'abc' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /fileId/);

  const int64Fields: FieldInfo[] = [
    { name: 'big', type: 'string', required: false, label: 'optional', protoType: 'TYPE_INT64' },
  ];
  assert.deepEqual(validateFormValues(int64Fields, { big: '99999999999999999999' }), []);
});

test('validateFormValues:repeated 槽位必须是可解析的 JSON 数组字符串', () => {
  assert.match(validateFormValues(fields, { ids: '[1,' })[0], /ids/);
  assert.match(validateFormValues(fields, { ids: '{"a":1}' })[0], /ids/);
  assert.deepEqual(validateFormValues(fields, { tags: '["a"]' }), []);
});

test('validateFormValues:message textarea 必须是可解析 JSON(标量也算错);bytes 必须 base64', () => {
  const extra: FieldInfo[] = [
    ...fields,
    { name: 'payload', type: 'message', required: false, label: 'optional', protoType: 'TYPE_MESSAGE', refType: 'Payload' },
    { name: 'blob', type: 'bytes', required: false, label: 'optional', protoType: 'TYPE_BYTES' },
  ];
  assert.match(validateFormValues(extra, { payload: '{oops' })[0], /payload/);
  assert.match(validateFormValues(extra, { payload: '42' })[0], /payload/);
  assert.deepEqual(validateFormValues(extra, { payload: '{"k":1}' }), []);

  assert.match(validateFormValues(extra, { blob: '!!not-base64!!' })[0], /blob/);
  assert.deepEqual(validateFormValues(extra, { blob: 'AQID' }), []);
});

test('WKT 输入助手:识别 Timestamp/Duration/wrapper 并与线上对象往返', () => {
  const timestamp: FieldInfo = {
    name: 'at', type: 'object', required: false, label: 'optional', protoType: 'TYPE_MESSAGE', refType: 'Timestamp',
    nestedFields: [
      { name: 'seconds', type: 'string', required: false, label: 'optional', protoType: 'TYPE_INT64' },
      { name: 'nanos', type: 'number', required: false, label: 'optional', protoType: 'TYPE_INT32' },
    ],
  };
  assert.equal(wktKind(timestamp), 'Timestamp');
  assert.deepEqual(wktToWire('Timestamp', '2024-01-01T00:00:00.25Z'), { seconds: 1704067200, nanos: 250000000 });
  assert.equal(wktFromWire('Timestamp', { seconds: 1704067200, nanos: 250000000 }), '2024-01-01T00:00:00.25Z');
  assert.deepEqual(wktToWire('Duration', '-1.5s'), { seconds: -1, nanos: -500000000 });
  assert.deepEqual(wktToWire('BoolValue', 'true'), { value: true });
  assert.equal(wktToWire('BoolValue', 'yes'), undefined);
});

test('校验文案(P0-3):webview 随 boot.msgStrings 本地化,Node 回退英文', () => {
  // 审计 P0-3:msg() 的 key 是英文源串,曾去查 boot.strings(那是给 runner.js str() 的符号键),
  // 永远查不到 → 中文界面下校验红字静默退回英文;WKT 提示更是直接硬编码中文。
  const g = globalThis as Record<string, unknown>;
  const wktFields: FieldInfo[] = [
    {
      name: 'at', type: 'object', required: false, label: 'optional', protoType: 'TYPE_MESSAGE', refType: 'Timestamp',
      nestedFields: [
        { name: 'seconds', type: 'string', required: false, label: 'optional', protoType: 'TYPE_INT64' },
        { name: 'nanos', type: 'number', required: false, label: 'optional', protoType: 'TYPE_INT32' },
      ],
    },
    {
      name: 'dur', type: 'object', required: false, label: 'optional', protoType: 'TYPE_MESSAGE', refType: 'Duration',
      nestedFields: [
        { name: 'seconds', type: 'string', required: false, label: 'optional', protoType: 'TYPE_INT64' },
        { name: 'nanos', type: 'number', required: false, label: 'optional', protoType: 'TYPE_INT32' },
      ],
    },
    {
      name: 'flag', type: 'object', required: false, label: 'optional', protoType: 'TYPE_MESSAGE', refType: 'BoolValue',
      nestedFields: [{ name: 'value', type: 'boolean', required: false, label: 'optional', protoType: 'TYPE_BOOL' }],
    },
    {
      name: 'num', type: 'object', required: false, label: 'optional', protoType: 'TYPE_MESSAGE', refType: 'Int32Value',
      nestedFields: [{ name: 'value', type: 'number', required: false, label: 'optional', protoType: 'TYPE_INT32' }],
    },
  ];
  g.window = {
    __PROTO_UTILS_BOOT__: {
      msgStrings: {
        'JSON parse failed: {0}': 'JSON 解析失败：{0}',
        '{0}: not a valid number': '{0}: 不是合法数字',
        'Expected an RFC 3339 timestamp, e.g. 2024-01-01T00:00:00Z': '应为 RFC 3339 时间，如 2024-01-01T00:00:00Z',
        'Expected a duration, e.g. 1.5s': '应为时长，如 1.5s',
        'Expected true or false': '应为 true 或 false',
        'Not a valid number': '不是合法数字',
      },
    },
  };
  try {
    const r = validateJsonText('{bad');
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, /^JSON 解析失败：/);
    const probs = validateFormValues(
      [{ name: 'n', type: 'number', required: false, label: 'optional', protoType: 'TYPE_INT32' }],
      { n: 'abc' },
    );
    assert.match(probs[0], /^n: 不是合法数字/);
    // WKT 提示也必须走 msg()(此前是硬编码中文,英文用户见中文)
    assert.match(validateFormValues(wktFields, { at: 'nope' })[0], /^at: 应为 RFC 3339 时间/);
    assert.match(validateFormValues(wktFields, { dur: 'nope' })[0], /^dur: 应为时长/);
    assert.match(validateFormValues(wktFields, { flag: 'nope' })[0], /^flag: 应为 true 或 false/);
    assert.match(validateFormValues(wktFields, { num: 'nope' })[0], /^num: 不是合法数字/);
  } finally {
    delete g.window;
  }
  const r2 = validateJsonText('{bad');
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.match(r2.error, /^JSON parse failed:/);
  // Node 回退英文:硬编码中文已清掉
  assert.match(validateFormValues(wktFields, { at: 'nope' })[0], /^at: Expected an RFC 3339 timestamp/);
  assert.match(validateFormValues(wktFields, { dur: 'nope' })[0], /^dur: Expected a duration/);
  assert.match(validateFormValues(wktFields, { flag: 'nope' })[0], /^flag: Expected true or false/);
  assert.match(validateFormValues(wktFields, { num: 'nope' })[0], /^num: Not a valid number/);
});
