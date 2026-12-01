import fs from 'fs';
import path from 'path';
import { ServiceInfo, MethodInfo, FieldInfo, EnumOption } from './types';
import * as protoLoader from '@grpc/proto-loader';
import { clearPackageDefinitionCache, getPackageDefinition } from './protoCache';
import { buildProtoCommentIndex, lookupEnumValueComment, lookupFieldComment, ProtoCommentIndex } from '../utils/protoComments';
import { readProtoFile } from '../../runtime/protoEncoding';
import { scanProto } from '../../index/scanner';
import { SCAN_EXCLUDED_DIRS } from '../../runtime/protoFrontend';
import { EMPTY_SCAN_EXCLUDES, isDirExcluded, ScanExcludes } from '../config';

export function scanProtoFiles(protoDir: string, excludes: ScanExcludes = EMPTY_SCAN_EXCLUDES): string[] {
  if (!fs.existsSync(protoDir)) return [];
  const results: string[] = [];
  walkDir(protoDir, results, excludes);
  return results;
}

function walkDir(dir: string, results: string[], excludes: ScanExcludes): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // 构建产物/历史约定目录必须排除(与 ProtoFrontend.scan 同一清单):
      // 扫进 out/ 等拷贝会让服务列表/诊断出现 duplicate name
      if (
        entry.name.startsWith('.') ||
        (SCAN_EXCLUDED_DIRS as readonly string[]).includes(entry.name) ||
        isDirExcluded(entry.name, fullPath, excludes)
      ) {
        continue;
      }
      walkDir(fullPath, results, excludes);
    } else if (entry.name.endsWith('.proto')) {
      results.push(fullPath);
    }
  }
}

export interface ProtoLoadResult {
  services: ServiceInfo[];
  errors: string[];
}

export function loadProtoDefinitions(protoFiles: string[], protoDir: string): ProtoLoadResult {
  const { allPkgDefs, errors, comments } = prepareLoad(protoFiles, protoDir);
  if (allPkgDefs.length === 0) return { services: [], errors };

  const serviceMap = new Map<string, ServiceInfo>();
  for (const pkgDef of allPkgDefs) {
    extractServices(pkgDef, serviceMap, allPkgDefs, comments);
  }

  return { services: Array.from(serviceMap.values()), errors };
}

/**
 * 异步分块版(0.3.94):registry.load 专用。每 CHUNK 个文件让出一次事件循环,
 * 大仓下 schema 构建不再一次性占死扩展宿主主线程——CodeLens/hover 请求能插队,
 * ▶ 调用按钮不会因宿主无响应而饿死(0.3.93 autoshop 现场:单次 load ~7s 同步块)。
 * 同步导出 loadProtoDefinitions 契约不变(测试/既有调用方仍走同步路径)。
 */
export async function loadProtoDefinitionsAsync(protoFiles: string[], protoDir: string): Promise<ProtoLoadResult> {
  const CHUNK = 8;
  const allPkgDefs: protoLoader.PackageDefinition[] = [];
  const errors: string[] = [];
  // 解析也分块:冷缓存下 87 个 loadSync 曾是 ~1.5s 的单一同步块(0.3.93 现场基线),
  // 与 schema 构建一样会让 CodeLens 饿死;每 CHUNK 个文件让出一次事件循环。
  for (let i = 0; i < protoFiles.length; i++) {
    loadOne(protoFiles[i], protoDir, allPkgDefs, errors);
    if ((i + 1) % CHUNK === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  if (allPkgDefs.length === 0) return { services: [], errors };

  const comments = buildProtoCommentIndex(protoFiles);
  const serviceMap = new Map<string, ServiceInfo>();
  for (let i = 0; i < allPkgDefs.length; i++) {
    extractServices(allPkgDefs[i], serviceMap, allPkgDefs, comments);
    if ((i + 1) % CHUNK === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  return { services: Array.from(serviceMap.values()), errors };
}

/** 逐文件 loadSync + 注释索引:同步/异步两条加载路径共用。 */
function prepareLoad(
  protoFiles: string[],
  protoDir: string,
): { allPkgDefs: protoLoader.PackageDefinition[]; errors: string[]; comments: ProtoCommentIndex } {
  const allPkgDefs: protoLoader.PackageDefinition[] = [];
  const errors: string[] = [];
  const emptyComments: ProtoCommentIndex = { fieldComments: new Map(), enumValueComments: new Map() };
  if (protoFiles.length === 0) return { allPkgDefs, errors, comments: emptyComments };
  for (const file of protoFiles) {
    loadOne(file, protoDir, allPkgDefs, errors);
  }
  // 注释索引随本次文件集现建:模块级缓存会在 protoDir 切换/测试间串污染
  const comments = allPkgDefs.length > 0 ? buildProtoCommentIndex(protoFiles) : emptyComments;
  return { allPkgDefs, errors, comments };
}

function loadOne(
  file: string,
  protoDir: string,
  allPkgDefs: protoLoader.PackageDefinition[],
  errors: string[],
): void {
  try {
    allPkgDefs.push(getPackageDefinition(file, protoDir));
  } catch (e: unknown) {
    const err = e as Error;
    errors.push(`${file}: ${err.message || String(e)}`);
  }
}

/**
 * 服务→定义文件 解析缓存(#12 性能,0.3.44):同一 (protoDir, serviceName, excludes)
 * 的全树同步扫描只做一次——此前每次 RPC 前都重扫整棵 proto 目录。
 * 失效两条路:resetProtoLoaderCache(watcher → registry.invalidate 的既有链路连带调用),
 * 以及 excludes 对象引用变化(会话内该引用恒定,仅多客户端/测试构造时出现)。
 * 作用域文件(0.3.86)刻意不入缓存键:它由 findProtoFileForService 的作用域优先在查缓存
 * 之前短路,故 ServiceRegistry 切换作用域无需清本缓存——点击 CodeLens 不会引发整树重扫。
 */
interface ServiceFileCacheEntry {
  file: string | null;
  excludes: ScanExcludes;
}

const serviceFileCache = new Map<string, ServiceFileCacheEntry>();

function serviceFileCacheKey(protoDir: string, serviceName: string): string {
  const normalized = path.normalize(protoDir);
  const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  return `${key}\u0000${serviceName}`;
}

export function clearServiceFileCache(): void {
  serviceFileCache.clear();
}

/**
 * 按服务名找定义文件。serviceName 认两种写法:
 * - 全限定名(pkg.Service,CodeLens/工作台身份):精确档,同fullName多拷贝按方法数竞选;
 * - 裸短名(历史入口):宽松档,沿用「最多方法」启发式。
 * 精确档恒优先于宽松档;excludes 与服务列表扫描同源(0.3.44),陈旧拷贝不参选。
 * 结果经服务文件缓存(见上),proto 变更由 resetProtoLoaderCache 统一失效。
 *
 * scopedFile(0.3.83 引入,0.3.86 改单文件且不回落):作用域态下服务列表只含该文件的
 * 接口,调用面必须同口径——命中就用它,未命中直接 null,**不回落 protoDir 扫描**。
 * 回落会造出反向劈叉(列表里没有的服务却能被调用/grpcurl 导出),把错误藏得更深。
 * 判定早于缓存:缓存键不含作用域,放后面会命中此前缓存的 null 或错配文件。
 */
export function findProtoFileForService(
  protoDir: string,
  serviceName: string,
  excludes: ScanExcludes = EMPTY_SCAN_EXCLUDES,
  scopedFile?: string | null,
): string | null {
  if (scopedFile) {
    return pickServiceFile([scopedFile], serviceName);
  }

  const key = serviceFileCacheKey(protoDir, serviceName);
  const cached = serviceFileCache.get(key);
  if (cached && cached.excludes === excludes) {
    return cached.file;
  }

  const file = computeProtoFileForService(protoDir, serviceName, excludes);
  serviceFileCache.set(key, { file, excludes });
  return file;
}

function computeProtoFileForService(
  protoDir: string,
  serviceName: string,
  excludes: ScanExcludes,
): string | null {
  return pickServiceFile(scanProtoFiles(protoDir, excludes), serviceName);
}

/**
 * 在给定文件集里按服务名竞选定义文件(扫描档与钉住档共用):
 * 全限定名精确档恒优先于裸短名宽松档,同档取方法最多者。返回值统一 path.resolve
 * 规范化,两条路径的结果可直接比较。
 */
function pickServiceFile(files: readonly string[], serviceName: string): string | null {
  let bestFile: string | null = null;
  let bestMethodCount = -1;
  let bestExact = false;

  for (const file of files) {
    let content: string;
    try {
      content = readProtoFile(file);
    } catch {
      continue;
    }

    const scanned = scanProto(content);
    for (const svc of scanned.services) {
      const fullName = scanned.packageName ? `${scanned.packageName}.${svc.name}` : svc.name;
      const exact = fullName === serviceName;
      if (!exact && svc.name !== serviceName) continue;

      const better =
        bestFile === null ||
        (exact && !bestExact) ||
        (exact === bestExact && svc.methods.length > bestMethodCount);
      if (better) {
        bestFile = path.resolve(file);
        bestMethodCount = svc.methods.length;
        bestExact = exact;
      }
    }
  }

  return bestMethodCount > 0 ? bestFile : null;
}

export function resetProtoLoaderCache(): void {
  clearPackageDefinitionCache();
  clearServiceFileCache();
}

function isMethodDef(value: unknown): boolean {
  return typeof value === 'object' && value !== null
    && 'requestType' in value && 'responseType' in value;
}

function extractServices(
  pkgDef: Record<string, unknown>,
  serviceMap: Map<string, ServiceInfo>,
  allPkgDefs: protoLoader.PackageDefinition[],
  comments: ProtoCommentIndex
): void {
  for (const [fqn, value] of Object.entries(pkgDef)) {
    if (typeof value !== 'object' || value === null) continue;
    const ns = value as Record<string, unknown>;

    const methodEntries = Object.entries(ns).filter(([, v]) => isMethodDef(v));
    if (methodEntries.length === 0) continue;

    const segments = fqn.split('.');
    const svcName = segments[segments.length - 1];
    const pkg = segments.slice(0, -1).join('.');

    const methodInfos: MethodInfo[] = [];
    for (const [methodName, methodDef] of methodEntries) {
      const m = methodDef as Record<string, unknown>;
      const reqTypeObj = m.requestType as { name?: string; type?: { name?: string } } | null;
      const resTypeObj = m.responseType as { name?: string; type?: { name?: string } } | null;

      const reqType = reqTypeObj?.type?.name || reqTypeObj?.name || 'unknown';
      const resType = resTypeObj?.type?.name || resTypeObj?.name || 'unknown';

      const reqFields = extractMessageFields(allPkgDefs, reqTypeObj, comments, 0, 8, pkg);
      const resFields = extractMessageFields(allPkgDefs, resTypeObj, comments, 0, 8, pkg);

      methodInfos.push({
        name: methodName,
        requestType: reqType,
        responseType: resType,
        requestStream: m.requestStream === true,
        responseStream: m.responseStream === true,
        requestFields: reqFields,
        responseFields: resFields,
      });
    }

    const fullName = pkg ? `${pkg}.${svcName}` : svcName;

    const existing = serviceMap.get(fullName);
    if (existing) {
      const methodMap = new Map(existing.methods.map(m => [m.name, m]));
      for (const m of methodInfos) {
        methodMap.set(m.name, m);
      }
      serviceMap.set(fullName, {
        ...existing,
        methods: Array.from(methodMap.values()),
      });
      continue;
    }

    serviceMap.set(fullName, {
      name: svcName,
      fullName,
      package: pkg,
      methods: methodInfos,
    });
  }
}

function extractMessageFields(
  allPkgDefs: protoLoader.PackageDefinition[],
  typeObj: { name?: string; type?: { name?: string } } | null,
  comments: ProtoCommentIndex,
  depth = 0,
  maxDepth = 8,
  scopeHint?: string
): FieldInfo[] {
  if (!typeObj) return [];

  // typeName:service 面是短名(descriptor 只带短名,靠 scopeHint=service 包消歧);
  // nested 面是源码原样书写的引用名(同包短名/相对名/带点绝对名都可能)。
  const typeName = typeObj.type?.name || typeObj.name;
  if (!typeName) return [];

  const resolved = findTypeDef(allPkgDefs, typeName, 'Protocol Buffer 3 DescriptorProto', scopeHint);
  if (!resolved) return [];

  const memo = fieldsMemoFor(allPkgDefs);
  const memoKey = `${resolved.fqn}|${maxDepth - depth}`;
  const cached = memo.get(memoKey);
  if (cached) return cached;

  const type = resolved.def.type as Record<string, unknown>;
  if (!type || !Array.isArray(type.field)) return [];

  const fields: FieldInfo[] = [];
  for (const field of type.field as Array<Record<string, unknown>>) {
    const ft = field.type as string;
    const fl = field.label as string;
    const refName = field.typeName as string | undefined;
    const fieldInfo: FieldInfo = {
      name: field.name as string,
      type: mapProtoType(ft),
      required: fl === 'LABEL_REQUIRED',
      label: fl.replace('LABEL_', '').toLowerCase(),
      protoType: ft,
      optional: field.options != null,
      comment: lookupFieldComment(comments, resolved.fqn, field.name as string),
    };

    if (refName && (ft === 'TYPE_MESSAGE' || ft === 'TYPE_ENUM')) {
      const shortName = refName.replace(/^\./, '').split('.').pop();
      if (shortName) {
        fieldInfo.refType = shortName;
      }
    }

    if (ft === 'TYPE_ENUM') {
      const enumValues = extractEnumValues(allPkgDefs, refName, comments, resolved.fqn);
      if (enumValues.length > 0) {
        fieldInfo.enumValues = enumValues;
      }
    }

    if (ft === 'TYPE_MESSAGE' && refName && depth < maxDepth) {
      // 相对引用必须在容器 message 的作用域里解析:跨包同名 message
      // (如 var.global/ldprog 各有 LDElemt_Info)短名首中即错配。
      fieldInfo.nestedFields = extractMessageFields(allPkgDefs, { name: refName }, comments, depth + 1, maxDepth, resolved.fqn);
    }

    fields.push(fieldInfo);
  }

  memo.set(memoKey, fields);
  return fields;
}

/**
 * 跨包类型解析:pkgDef 键是全限定名,而 descriptor 的 typeName 是源码原样名。
 * 按 protobuf 作用域外扩语义解析:绝对名(.)只精确匹配;相对名从 scopeHint
 * (容器 message 或 service 所在包)逐层外扩精确匹配;最后退回短名 endsWith
 * (历史行为,兼容 req/res 类型与 service 不同包)。
 *
 * 0.3.94 性能:候选键改查 per-load Map 索引(O(1)),不再对每个字段引用线性扫
 * 全部文件的全部类型表。索引 first-wins 与原「文件序 × 表内序首中」逐字等价;
 * 索引与记忆化都挂在本次 load 的 allPkgDefs 数组上(WeakMap),不跨 load 存活。
 */
function findTypeDef(
  allPkgDefs: protoLoader.PackageDefinition[],
  typeName: string,
  format: 'Protocol Buffer 3 DescriptorProto' | 'Protocol Buffer 3 EnumDescriptorProto',
  scopeHint?: string
): { def: Record<string, unknown>; fqn: string } | null {
  const absolute = typeName.startsWith('.');
  const bare = absolute ? typeName.slice(1) : typeName;
  const shortName = bare.split('.').pop() || bare;

  const tryKeys: string[] = [];
  if (absolute) {
    tryKeys.push(bare);
  } else {
    let scope = scopeHint ?? '';
    while (scope !== '') {
      tryKeys.push(`${scope}.${bare}`);
      const dot = scope.lastIndexOf('.');
      scope = dot > 0 ? scope.slice(0, dot) : '';
    }
    tryKeys.push(bare);
  }

  const index = typeIndexFor(allPkgDefs, format);
  for (const want of tryKeys) {
    const hit = index.byFqn.get(want);
    if (hit) return hit;
  }
  return index.byShort.get(shortName) ?? null;
}

interface TypeIndex {
  byFqn: Map<string, { def: Record<string, unknown>; fqn: string }>;
  byShort: Map<string, { def: Record<string, unknown>; fqn: string }>;
}

const typeIndexCache = new WeakMap<protoLoader.PackageDefinition[], Map<string, TypeIndex>>();

/** 按 format 惰性建索引:同 fqn/同短名首中者胜,复刻原线性扫的首中语义。 */
function typeIndexFor(
  allPkgDefs: protoLoader.PackageDefinition[],
  format: string,
): TypeIndex {
  let perFormat = typeIndexCache.get(allPkgDefs);
  if (!perFormat) {
    perFormat = new Map();
    typeIndexCache.set(allPkgDefs, perFormat);
  }
  const existing = perFormat.get(format);
  if (existing) return existing;

  const byFqn = new Map<string, { def: Record<string, unknown>; fqn: string }>();
  const byShort = new Map<string, { def: Record<string, unknown>; fqn: string }>();
  for (const pkgDef of allPkgDefs) {
    for (const [key, val] of Object.entries(pkgDef as Record<string, unknown>)) {
      const v = val as Record<string, unknown>;
      if (v.format !== format || !v.type) continue;
      const point = { def: v, fqn: key };
      if (!byFqn.has(key)) byFqn.set(key, point);
      const short = key.split('.').pop() || key;
      if (!byShort.has(short)) byShort.set(short, point);
    }
  }
  const index: TypeIndex = { byFqn, byShort };
  perFormat.set(format, index);
  return index;
}

/**
 * 0.3.94 性能:message 字段展开按 (fqn, 剩余深度预算) 记忆化——480 个方法共享
 * 同一批 message 的展开结果,不再每方法重复递归解析。键含剩余预算:环状引用
 * (A→B→A)仍按 maxDepth 截断,语义与逐次递归逐字等价。
 * 返回的 FieldInfo[] 为共享只读 schema:消费方(formMapping/schemaRows/序列化)
 * 只读不改;缓存挂在本次 load 的 allPkgDefs 上,文件变更后的新 load 自然重建。
 */
const fieldsMemoCache = new WeakMap<protoLoader.PackageDefinition[], Map<string, FieldInfo[]>>();

function fieldsMemoFor(allPkgDefs: protoLoader.PackageDefinition[]): Map<string, FieldInfo[]> {
  let memo = fieldsMemoCache.get(allPkgDefs);
  if (!memo) {
    memo = new Map();
    fieldsMemoCache.set(allPkgDefs, memo);
  }
  return memo;
}

function extractEnumValues(
  allPkgDefs: protoLoader.PackageDefinition[],
  typeName: string | undefined,
  comments: ProtoCommentIndex,
  scopeHint?: string
): EnumOption[] {
  if (!typeName) {
    return [];
  }

  const bare = typeName.replace(/^\./, '');
  if (!bare) {
    return [];
  }

  const resolved = findTypeDef(allPkgDefs, typeName, 'Protocol Buffer 3 EnumDescriptorProto', scopeHint);
  if (!resolved) {
    return [];
  }
  const enumType = resolved.def.type as { value?: Array<{ name?: string; number?: number }> };
  if (!Array.isArray(enumType.value)) {
    return [];
  }
  return enumType.value
    .filter(item => typeof item.name === 'string')
    .map(item => ({
      name: item.name as string,
      number: typeof item.number === 'number' ? item.number : 0,
      comment: lookupEnumValueComment(comments, resolved.fqn, item.name as string),
    }));
}

// 64 位整型标为 'string'(0.3.35 起,原 'number'):配合 protoCache 的 longs:String,
// 表单用文本输入、提交时保持 string 不 Number() 强转,避免 2^53 截断;32 位整型不变。
const TYPE_LABEL_BY_PROTO: Record<string, string> = {
  TYPE_STRING: 'string',
  TYPE_INT32: 'number',
  TYPE_INT64: 'string',
  TYPE_UINT32: 'number',
  TYPE_UINT64: 'string',
  TYPE_SINT32: 'number',
  TYPE_SINT64: 'string',
  TYPE_FIXED32: 'number',
  TYPE_FIXED64: 'string',
  TYPE_SFIXED32: 'number',
  TYPE_SFIXED64: 'string',
  TYPE_BOOL: 'boolean',
  TYPE_DOUBLE: 'number',
  TYPE_FLOAT: 'number',
  TYPE_BYTES: 'bytes',
  TYPE_ENUM: 'enum',
  TYPE_MESSAGE: 'message',
};

function mapProtoType(protoType: string): string {
  return TYPE_LABEL_BY_PROTO[protoType] ?? 'string';
}
