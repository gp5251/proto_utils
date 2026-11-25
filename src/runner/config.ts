import path from 'node:path';

/**
 * 调用面配置(用户 spec 的配置面):VS Code settings → RunnerConfig。
 * 纯函数,vscode 适配层在 extension.ts;键名不带 'protoUtils.' 前缀,
 * 由调用方用 workspace.getConfiguration('protoUtils').get 传入。
 */

/** 一条请求 metadata(对应设置 runner.metadata 的一行 "Key: Value")。 */
export interface MetadataEntry {
  key: string;
  value: string;
}

/** TLS 设置:证书路径已解析为绝对路径;空配置为 null。 */
export interface TlsSettings {
  enabled: boolean;
  rootCert: string | null;
  clientCert: string | null;
  clientKey: string | null;
}

export interface RunnerConfig {
  /** gRPC 服务器地址 host:port */
  server: string;
  /** proto 目录绝对路径;无工作区且未配置(或配置目录不存在)时为 null(调用方负责报错提示) */
  protoDir: string | null;
  /** runner.protoDir 是否被显式配置(非空)且未因目录不存在被回退;false 时 protoDir 为 workspace 回退值(0.3.14 起 codegen 依此决定扫描根) */
  protoDirExplicit: boolean;
  /** TLS 通道设置(0.3.35) */
  tls: TlsSettings;
  /** 每次调用默认携带的 metadata(0.3.35) */
  metadata: MetadataEntry[];
  /** 一元调用超时毫秒数;0 = 不限(0.3.35) */
  timeoutMs: number;
  /** 连接自动探测间隔毫秒;0 = 关闭周期自动探测(0.3.63;刷新服务按钮 0.3.76 移除,探测触发=打开/刷新/地址改动) */
  connProbeIntervalMs: number;
}

const DEFAULT_SERVER = 'localhost:50051';
const DEFAULT_TIMEOUT_MS = 15000;
/** 序列流步骤接收上限缺省值(0.3.65 起为 100;0.3.64 曾为 200);步级 maxMessages 优先;收满即停;0 = 不限 */
export const DEFAULT_SEQ_STREAM_CHUNK_LIMIT = 100;
/** 连接自动周期复探间隔默认值(0.3.63);0 = 关闭 */
export const DEFAULT_CONN_PROBE_INTERVAL_MS = 5000;

/** 目录扫描排除集:names 命中任一路径段,paths 命中规范化绝对路径自身或子目录。 */
export interface ScanExcludes {
  readonly names: ReadonlySet<string>;
  readonly paths: readonly string[];
}

export const EMPTY_SCAN_EXCLUDES: ScanExcludes = { names: new Set(), paths: [] };

/** win32 路径比较不分大小写;统一规范化为比较形态。 */
function normalizeForCompare(p: string): string {
  const n = path.normalize(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

/**
 * protoUtils.scan.excludeDirs → ScanExcludes。
 * 条目三种形态:裸目录名(命中任一路径段,如 "out-vscode")、
 * 含分隔符的相对路径(相对 workspace 根)、绝对路径。
 */
export function resolveScanExcludes(get: (key: string) => unknown, workspaceRoot: string | undefined): ScanExcludes {
  const raw = get('scan.excludeDirs');
  if (!Array.isArray(raw)) return EMPTY_SCAN_EXCLUDES;
  const names = new Set<string>();
  const paths: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const v = item.trim();
    if (!v) continue;
    if (path.isAbsolute(v) || v.includes('/') || v.includes('\\')) {
      paths.push(normalizeForCompare(path.isAbsolute(v) ? v : path.join(workspaceRoot ?? '', v)));
    } else {
      names.add(process.platform === 'win32' ? v.toLowerCase() : v);
    }
  }
  return { names, paths };
}

/** 目录是否被排除:name 为当前路径段,fullPath 为该目录的绝对路径。
 *  paths 条目就地规范化:调用方绕过 resolveScanExcludes 直接构造时同样可靠。 */
export function isDirExcluded(name: string, fullPath: string, excludes: ScanExcludes): boolean {
  const key = process.platform === 'win32' ? name.toLowerCase() : name;
  if (excludes.names.has(key)) return true;
  const full = normalizeForCompare(fullPath);
  return excludes.paths.some((p) => {
    const target = normalizeForCompare(p);
    return full === target || full.startsWith(target + path.sep);
  });
}

/**
 * 文件是否落在某目录内(0.3.83,钉住文件的免钉判定)。
 * 相对路径按 dir 解析;win32 走 normalizeForCompare 的不分大小写比较,
 * 与 isDirExcluded 同一套路径比较语义。
 */
export function isInsideDir(file: string, dir: string): boolean {
  const root = normalizeForCompare(path.resolve(dir));
  const target = normalizeForCompare(path.resolve(file));
  return target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** 证书路径:空串/非字符串 → null;相对路径相对 workspace 根 join。 */
function resolveCertPath(raw: unknown, workspaceRoot: string | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const v = raw.trim();
  if (v === '') {
    return null;
  }
  return path.isAbsolute(v) ? path.normalize(v) : path.join(workspaceRoot ?? '', v);
}

/** runner.metadata 解析:"Key: Value" 按首个冒号切开,两端 trim;无冒号/空 key 的行跳过。 */
export function parseMetadataEntries(raw: unknown): MetadataEntry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: MetadataEntry[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      continue;
    }
    const colon = item.indexOf(':');
    if (colon < 0) {
      continue;
    }
    const key = item.slice(0, colon).trim();
    if (!key) {
      continue;
    }
    out.push({ key, value: item.slice(colon + 1).trim() });
  }
  return out;
}

export function resolveRunnerConfig(
  get: (key: string) => unknown,
  workspaceRoot: string | undefined,
  persistedServer?: string | null,
  /** 目录存在性检查(宿主注入真实 fs);不注入则不做存在性回退,保持旧行为。 */
  dirExists?: (p: string) => boolean,
): RunnerConfig {
  // 服务器地址三层回退(0.3.75):顶栏编辑持久化值 ?? 老配置项 runner.server ?? 默认。
  // 配置项声明移除后 settings.json 残值仍作老用户迁移默认,新安装直接落默认。
  const rawServer =
    typeof persistedServer === 'string' && persistedServer.trim() !== '' ? persistedServer : get('runner.server');
  const server = typeof rawServer === 'string' && rawServer.trim() !== '' ? rawServer.trim() : DEFAULT_SERVER;

  const rawDir = get('runner.protoDir');
  const dir = typeof rawDir === 'string' ? rawDir.trim() : '';
  let protoDir: string | null;
  let protoDirExplicit = dir !== '';
  if (dir === '') {
    protoDir = workspaceRoot ?? null;
  } else {
    protoDir = path.isAbsolute(dir) ? path.normalize(dir) : path.join(workspaceRoot ?? '', dir);
    // 配置的目录在磁盘上不存在(或不是目录)→ 回退工作区根(0.3.93);
    // explicit 随之置 false,语言服务/codegen 扫描根一并回到全工作区。
    if (dirExists && !dirExists(protoDir)) {
      protoDir = workspaceRoot ?? null;
      protoDirExplicit = false;
    }
  }

  const tls: TlsSettings = {
    enabled: get('runner.tls') === true,
    rootCert: resolveCertPath(get('runner.tlsRootCert'), workspaceRoot),
    clientCert: resolveCertPath(get('runner.tlsClientCert'), workspaceRoot),
    clientKey: resolveCertPath(get('runner.tlsClientKey'), workspaceRoot),
  };

  const rawTimeout = get('runner.timeoutMs');
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 0
      ? rawTimeout
      : DEFAULT_TIMEOUT_MS;

  // 0 = 关闭周期自动探测;负数/非数字回退默认(0.3.63)
  const rawProbe = get('runner.connProbeIntervalMs');
  const connProbeIntervalMs =
    typeof rawProbe === 'number' && Number.isFinite(rawProbe) && rawProbe >= 0
      ? Math.floor(rawProbe)
      : DEFAULT_CONN_PROBE_INTERVAL_MS;

  return {
    server,
    protoDir,
    protoDirExplicit,
    tls,
    metadata: parseMetadataEntries(get('runner.metadata')),
    timeoutMs,
    connProbeIntervalMs,
  };
}
