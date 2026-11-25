import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveRunnerConfig, resolveScanExcludes, isDirExcluded } from '../runner/config';

const ROOT = path.resolve('/ws/root');

test('defaults: server localhost:50051, protoDir = workspace root', () => {
  const cfg = resolveRunnerConfig(() => undefined, ROOT);
  assert.equal(cfg.server, 'localhost:50051');
  assert.equal(cfg.protoDir, ROOT);
  assert.equal(cfg.protoDirExplicit, false);
});

test('explicit values pass through; relative protoDir resolves against workspace root', () => {
  const values: Record<string, unknown> = { 'runner.server': '10.0.0.1:9000', 'runner.protoDir': 'protos' };
  const cfg = resolveRunnerConfig((k) => values[k], ROOT);
  assert.equal(cfg.server, '10.0.0.1:9000');
  assert.equal(cfg.protoDir, path.join(ROOT, 'protos'));
  assert.equal(cfg.protoDirExplicit, true);
});

test('服务器地址三层回退(0.3.75):持久化值 ?? 老配置项残值 ?? 默认', () => {
  const legacy = (k: string) => (k === 'runner.server' ? '10.0.0.1:9000' : undefined);
  // 顶栏编辑持久化值优先于老配置项
  assert.equal(resolveRunnerConfig(legacy, ROOT, '192.168.1.9:7000').server, '192.168.1.9:7000');
  // 持久化空/纯空格/null → 回退老配置项(老用户 settings.json 残值即迁移默认)
  assert.equal(resolveRunnerConfig(legacy, ROOT, '  ').server, '10.0.0.1:9000');
  assert.equal(resolveRunnerConfig(legacy, ROOT, null).server, '10.0.0.1:9000');
  assert.equal(resolveRunnerConfig(legacy, ROOT, undefined).server, '10.0.0.1:9000');
  // 新安装(两者皆无)→ 默认
  assert.equal(resolveRunnerConfig(() => undefined, ROOT, null).server, 'localhost:50051');
});

test('absolute protoDir is used as-is', () => {
  const abs = path.resolve('/elsewhere/protos');
  const cfg = resolveRunnerConfig((k) => (k === 'runner.protoDir' ? abs : undefined), ROOT);
  assert.equal(cfg.protoDir, abs);
});

test('garbage values fall back to defaults', () => {
  const values: Record<string, unknown> = { 'runner.server': 42, 'runner.protoDir': ['x'] };
  const cfg = resolveRunnerConfig((k) => values[k], ROOT);
  assert.equal(cfg.server, 'localhost:50051');
  assert.equal(cfg.protoDir, ROOT);
});

test('no workspace folder and no protoDir configured → protoDir null', () => {
  const cfg = resolveRunnerConfig(() => undefined, undefined);
  assert.equal(cfg.protoDir, null);
});

test('tls 默认关闭;证书路径空串 → null,相对路径相对 workspace 根 join,绝对路径原样规范化', () => {
  const cfg = resolveRunnerConfig(() => undefined, ROOT);
  assert.deepEqual(cfg.tls, { enabled: false, rootCert: null, clientCert: null, clientKey: null });

  const values: Record<string, unknown> = {
    'runner.tls': true,
    'runner.tlsRootCert': 'certs/ca.pem',
    'runner.tlsClientCert': path.resolve('/abs/client.pem'),
    'runner.tlsClientKey': '  ',
  };
  const cfg2 = resolveRunnerConfig((k) => values[k], ROOT);
  assert.equal(cfg2.tls.enabled, true);
  assert.equal(cfg2.tls.rootCert, path.join(ROOT, 'certs/ca.pem'));
  assert.equal(cfg2.tls.clientCert, path.normalize(path.resolve('/abs/client.pem')));
  assert.equal(cfg2.tls.clientKey, null);
});

test('metadata 解析:首个冒号切开、两端 trim;无冒号/空 key/非字符串行跳过', () => {
  const values: Record<string, unknown> = {
    'runner.metadata': ['authorization: Bearer abc', 'x-env:prod', 'no-colon-line', ': orphan', 42, 'x-a: b: c'],
  };
  const cfg = resolveRunnerConfig((k) => values[k], ROOT);
  assert.deepEqual(cfg.metadata, [
    { key: 'authorization', value: 'Bearer abc' },
    { key: 'x-env', value: 'prod' },
    { key: 'x-a', value: 'b: c' },
  ]);

  // 非数组 → 空
  assert.deepEqual(resolveRunnerConfig((k) => (k === 'runner.metadata' ? 'oops' : undefined), ROOT).metadata, []);
});

test('timeoutMs 兜底:非有限数/负数/非 number → 15000;0 合法(不限)', () => {
  assert.equal(resolveRunnerConfig(() => undefined, ROOT).timeoutMs, 15000);
  const at = (v: unknown) => resolveRunnerConfig((k) => (k === 'runner.timeoutMs' ? v : undefined), ROOT).timeoutMs;
  assert.equal(at(-1), 15000);
  assert.equal(at(Number.NaN), 15000);
  assert.equal(at('3000'), 15000);
  assert.equal(at(0), 0);
  assert.equal(at(3000), 3000);
});

test('connProbeIntervalMs(0.3.63):默认 5000;0 合法(关闭自动探测);负数/非数字回退 5000', () => {
  assert.equal(resolveRunnerConfig(() => undefined, ROOT).connProbeIntervalMs, 5000);
  const at = (v: unknown) =>
    resolveRunnerConfig((k) => (k === 'runner.connProbeIntervalMs' ? v : undefined), ROOT).connProbeIntervalMs;
  assert.equal(at(0), 0, '0 = 关闭周期自动探测');
  assert.equal(at(-1), 5000);
  assert.equal(at(Number.NaN), 5000);
  assert.equal(at('1000'), 5000);
  assert.equal(at(1000), 1000);
});

test('scan.excludeDirs:裸名进 names,相对/绝对路径进 paths(规范化)', () => {
  const abs = path.resolve('/elsewhere/protos');
  const ex = resolveScanExcludes(
    (k) => (k === 'scan.excludeDirs' ? ['out-vscode', 'src/third_party/protos', abs, '  ', 42] : undefined),
    ROOT,
  );
  const nameKey = process.platform === 'win32' ? 'out-vscode' : 'out-vscode';
  assert.ok(ex.names.has(nameKey));
  assert.equal(ex.paths.length, 2);
  assert.ok(isDirExcluded('out-vscode', path.join(ROOT, 'out-vscode'), ex));
  assert.ok(isDirExcluded('protos', path.join(ROOT, 'src', 'third_party', 'protos'), ex));
  assert.ok(isDirExcluded('deep', path.join(ROOT, 'src', 'third_party', 'protos', 'deep'), ex));
  assert.ok(isDirExcluded('protos', abs, ex));
  assert.ok(!isDirExcluded('common', path.join(ROOT, 'src', 'common'), ex));
});

test('scan.excludeDirs:非数组/空配置 → 空排除集', () => {
  assert.equal(resolveScanExcludes(() => undefined, ROOT).names.size, 0);
  assert.equal(resolveScanExcludes((k) => (k === 'scan.excludeDirs' ? 'out' : undefined), ROOT).paths.length, 0);
});

// ---- protoDir 存在性回退(0.3.93):配置的目录在磁盘上不存在(或不是目录)→ 默认工作区根 ----
// dirExists 由宿主注入真实 fs 检查;不注入时保持旧行为(上方既有用例均未注入)。

test('protoDir 存在性回退:显式相对目录不存在 → 回退工作区根且 explicit=false', () => {
  const values: Record<string, unknown> = { 'runner.protoDir': 'protos' };
  // 只有工作区根真实存在;ROOT/protos 不存在
  const cfg = resolveRunnerConfig((k) => values[k], ROOT, undefined, (p) => p === ROOT);
  assert.equal(cfg.protoDir, ROOT);
  assert.equal(cfg.protoDirExplicit, false);
});

test('protoDir 存在性回退:目录存在 → 原样采用;检查的是解析后的绝对路径', () => {
  const values: Record<string, unknown> = { 'runner.protoDir': 'protos' };
  const resolved = path.join(ROOT, 'protos');
  // 谓词只认解析后的绝对路径:若拿未解析的相对路径来检查则判不存在而错误回退
  const cfg = resolveRunnerConfig((k) => values[k], ROOT, undefined, (p) => p === resolved);
  assert.equal(cfg.protoDir, resolved);
  assert.equal(cfg.protoDirExplicit, true);
});

test('protoDir 存在性回退:显式绝对目录不存在 → 回退工作区根', () => {
  const abs = path.resolve('/elsewhere/protos');
  const cfg = resolveRunnerConfig((k) => (k === 'runner.protoDir' ? abs : undefined), ROOT, undefined, (p) => p === ROOT);
  assert.equal(cfg.protoDir, ROOT);
  assert.equal(cfg.protoDirExplicit, false);
});

test('protoDir 存在性回退:无工作区且显式目录不存在 → protoDir null', () => {
  const cfg = resolveRunnerConfig(
    (k) => (k === 'runner.protoDir' ? 'protos' : undefined),
    undefined,
    undefined,
    () => false,
  );
  assert.equal(cfg.protoDir, null);
});

test('protoDir 存在性回退:空配置不走存在性检查,直接工作区根', () => {
  const cfg = resolveRunnerConfig(() => undefined, ROOT, undefined, () => false);
  assert.equal(cfg.protoDir, ROOT);
  assert.equal(cfg.protoDirExplicit, false);
});

test('项目级配置分层(0.3.82):projectGet ?? vscodeGet;persistedServer 仍最高', () => {
  const project: Record<string, unknown> = { 'runner.server': 'proj:1', 'runner.timeoutMs': 3000 };
  const vs: Record<string, unknown> = { 'runner.server': 'vs:2', 'runner.protoDir': 'protos' };
  const layered = (k: string) => project[k] ?? vs[k];
  const cfg = resolveRunnerConfig(layered, ROOT);
  assert.equal(cfg.server, 'proj:1'); // 项目文件压过 VS Code 设置
  assert.equal(cfg.timeoutMs, 3000);
  assert.equal(cfg.protoDir, path.join(ROOT, 'protos')); // 项目文件没写的键回退 VS Code 设置
  // 顶栏编辑持久化值 > 项目文件 runner.server
  assert.equal(resolveRunnerConfig(layered, ROOT, 'top:9').server, 'top:9');
});
