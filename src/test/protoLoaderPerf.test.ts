import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadProtoDefinitions, scanProtoFiles } from '../runner/core/protoLoader';

/**
 * 0.3.94 性能回归:工作台 schema 构建的类型解析曾是
 * O(候选名 × 文件数 × 每文件类型数) 的同步线性扫(findTypeDef),autoshop 大仓
 * (87 文件/480 方法)实测一次 load 占死扩展宿主主线程 ~7s,CodeLens 请求饿死、
 * ▶ 调用按钮不渲染,宿主被反复判无响应重启。修复后同规模必须回到亚秒级。
 */

/** 造 autoshop 形状的大仓 fixture:N 个类型文件 + 1 个服务文件(跨包全限定引用)。 */
function makeBigFixture(prefix: string, typeFiles: number, msgsPerFile: number, methods: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const imports: string[] = [];
  for (let i = 0; i < typeFiles; i++) {
    const name = `t${i}.proto`;
    imports.push(`import "${name}";`);
    const lines = [`syntax = "proto3";`, `package t${i}.v1;`];
    lines.push(`enum E${i} { E${i}_UNSPECIFIED = 0; E${i}_A = 1; }`);
    for (let j = 0; j < msgsPerFile; j++) {
      // 链式嵌套:每 message 带一个指向同文件下一 message 的字段(递归展开压力)
      const next = (j + 1) % msgsPerFile;
      lines.push(
        `message M${j} { string s0 = 1; int32 i1 = 2; bool b2 = 3; string s3 = 4; M${next} child = 5; E${i} kind = 6; }`,
      );
    }
    // 服务面引用的 Req/Res:跨包 message 字段 + enum,模拟 autoshop 的请求形状
    lines.push(`message Req { string id = 1; int32 n = 2; M0 a = 3; M1 b = 4; E${i} kind = 5; }`);
    lines.push(`message Res { string id = 1; M2 a = 2; M3 b = 3; E${i} kind = 4; }`);
    fs.writeFileSync(path.join(dir, name), lines.join('\n') + '\n');
  }
  const svc = [`syntax = "proto3";`, `package svc.v1;`, ...imports];
  for (let k = 0; k < methods; k++) {
    const t = k % typeFiles;
    svc.push(`rpc M${k}(t${t}.v1.Req) returns (t${t}.v1.Res);`);
  }
  // imports 在文件顶层,rpc 行在 service 块内
  const head = svc.slice(0, 2 + imports.length).join('\n');
  const body = svc.slice(2 + imports.length).join('\n');
  fs.writeFileSync(path.join(dir, 'svc.proto'), `${head}\nservice Svc {\n${body}\n}\n`);
  return dir;
}

test('大仓规模 load 必须在亚秒级完成(0.3.94:类型解析线性扫致宿主卡死、CodeLens 饿死)', () => {
  const dir = makeBigFixture('loader-perf-', 60, 24, 240);
  try {
    const files = scanProtoFiles(dir);
    const t0 = performance.now();
    const result = loadProtoDefinitions(files, dir);
    const ms = performance.now() - t0;
    assert.deepEqual(result.errors, []);
    assert.equal(result.services.length, 1);
    assert.equal(result.services[0].methods.length, 240);
    assert.ok(ms < 800, `load 耗时 ${Math.round(ms)}ms,预算 800ms(修复前同形状约数秒)`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 语义等价锁:索引化/记忆化不得改变解析语义 ----

test('同 fqn 出现在多个文件:精确档按文件序首中(索引 first-wins 不得改语义)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loader-dupfqn-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.proto'), 'syntax = "proto3";\npackage d;\nmessage X { string from_a = 1; }\n');
    fs.writeFileSync(path.join(dir, 'b.proto'), 'syntax = "proto3";\npackage d;\nmessage X { string from_b = 1; }\n');
    fs.writeFileSync(path.join(dir, 'svc.proto'), 'syntax = "proto3";\npackage d;\nimport "a.proto";\nservice S { rpc M(X) returns (X); }\n');
    const result = loadProtoDefinitions([path.join(dir, 'a.proto'), path.join(dir, 'b.proto'), path.join(dir, 'svc.proto')], dir);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.services[0].methods[0].requestFields.map((f) => f.name), ['fromA']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('短名兜底档按文件序首中:跨包同短名不得被后加载文件遮蔽', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loader-short-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.proto'), 'syntax = "proto3";\npackage pa;\nmessage Req { string from_a = 1; }\n');
    fs.writeFileSync(path.join(dir, 'b.proto'), 'syntax = "proto3";\npackage pb;\nmessage Req { string from_b = 1; }\n');
    fs.writeFileSync(path.join(dir, 'svc.proto'), 'syntax = "proto3";\npackage s;\nimport "a.proto";\nservice S { rpc M(Req) returns (Req); }\n');
    const result = loadProtoDefinitions([path.join(dir, 'a.proto'), path.join(dir, 'b.proto'), path.join(dir, 'svc.proto')], dir);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.services[0].methods[0].requestFields.map((f) => f.name), ['fromA']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('嵌套面绝对名(.pkg.Type)只精确匹配:不受文件序与短名兜底影响', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loader-abs-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.proto'), 'syntax = "proto3";\npackage pa;\nmessage Req { string from_a = 1; }\n');
    fs.writeFileSync(path.join(dir, 'b.proto'), 'syntax = "proto3";\npackage pb;\nmessage Req { string from_b = 1; }\n');
    // service 面 descriptor 只带短名(既有语义);绝对名精度在嵌套面锁:字段引用源码原样带点
    fs.writeFileSync(
      path.join(dir, 'svc.proto'),
      'syntax = "proto3";\npackage s;\nimport "b.proto";\nmessage Res { .pb.Req d = 1; }\nservice S { rpc M(Res) returns (Res); }\n',
    );
    const result = loadProtoDefinitions([path.join(dir, 'a.proto'), path.join(dir, 'b.proto'), path.join(dir, 'svc.proto')], dir);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      result.services[0].methods[0].requestFields.find((f) => f.name === 'd')?.nestedFields?.map((f) => f.name),
      ['fromB'],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('递归 message 环在深度预算处截断(记忆化键必须含剩余深度)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loader-cycle-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'a.proto'),
      'syntax = "proto3";\npackage c;\nmessage A { B b = 1; }\nmessage B { A a = 1; }\nservice S { rpc M(A) returns (A); }\n',
    );
    const result = loadProtoDefinitions([path.join(dir, 'a.proto')], dir);
    assert.deepEqual(result.errors, []);
    let depth = 0;
    let fields = result.services[0].methods[0].requestFields;
    while (fields.length && fields[0].nestedFields?.length) {
      depth++;
      fields = fields[0].nestedFields;
    }
    assert.equal(depth, 8, '嵌套展开必须在 maxDepth=8 处截断,环不得无限递归');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('被 import 的 message 字段变更须反映到 nestedFields(记忆化不得跨 load 串污染)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loader-nested-stale-'));
  try {
    const dep = path.join(dir, 'dep.proto');
    const svc = path.join(dir, 'svc.proto');
    fs.writeFileSync(dep, 'syntax = "proto3";\npackage p;\nmessage Dep { string v1 = 1; }\n');
    fs.writeFileSync(
      svc,
      'syntax = "proto3";\npackage p;\nimport "dep.proto";\nmessage Req { string id = 1; }\nmessage Res { Dep d = 1; }\nservice S { rpc M(Req) returns (Res); }\n',
    );
    const files = [svc, dep];
    const before = loadProtoDefinitions(files, dir);
    assert.deepEqual(
      before.services[0].methods[0].responseFields.find((f) => f.name === 'd')?.nestedFields?.map((f) => f.name),
      ['v1'],
    );
    fs.writeFileSync(dep, 'syntax = "proto3";\npackage p;\nmessage Dep { string v1 = 1; string v2 = 2; }\n');
    const after = loadProtoDefinitions(files, dir);
    assert.deepEqual(
      after.services[0].methods[0].responseFields.find((f) => f.name === 'd')?.nestedFields?.map((f) => f.name),
      ['v1', 'v2'],
      '第二次 load 必须看到 dep 的新字段,记忆化缓存不得跨 load 存活',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});