// 拓扑与边缘状态机：把 NDJSON 原始记录投影成“发布者 + 边缘 + 缓存对象”的当前状态。
// 规则加载确认与缓存失效确认是两条独立通道，分别记录，不互相推断。

const OBSERVATION_SEPARATOR = '\u0001';

export class EdgeNode {
  constructor(raw) {
    this.id = raw.id;
    this.hosts = [...raw.hosts];
    this.cacheNamespace = raw.cacheNamespace;
    // 节点当前实际生效的规则版本；加载失败不改变它。
    this.activeRuleVersion = raw.ruleVersion;
    this.failedVersions = new Set(); // 曾尝试加载但失败的版本
    this.evictedObjectIds = new Set(); // 本节点已确认失效的对象
    this.observations = new Map(); // 最新 WAF 观察，键为 route + 分隔符 + audience
    this.log = [];
  }

  static observationKey(routeId, audience) {
    return routeId + OBSERVATION_SEPARATOR + audience;
  }

  recordObservation(obs) {
    const key = EdgeNode.observationKey(obs.route, obs.audience);
    const prev = this.observations.get(key);
    if (!prev || obs.at >= prev.at) this.observations.set(key, obs);
  }

  latestObservation(routeId, audience) {
    return this.observations.get(EdgeNode.observationKey(routeId, audience)) ?? null;
  }

  /** 边缘独立报送规则加载结果。单个节点宣布加载，只代表它自己能用这份规则。 */
  applyLoad(version, ok, at) {
    if (ok) {
      this.activeRuleVersion = version;
      this.failedVersions.delete(version);
    } else {
      this.failedVersions.add(version);
    }
    this.log.push({ at, kind: ok ? 'loaded' : 'load-failed', value: version });
  }

  /** 缓存对象在本节点的失效确认；共享域内其他节点不受影响。 */
  applyEvict(objectId, at) {
    this.evictedObjectIds.add(objectId);
    this.log.push({ at, kind: 'evicted', value: objectId });
  }

  /** 发布撤回：只回退规则版本，不恢复任何已失效对象、不改课程公开级别。 */
  withdraw(version, at) {
    this.activeRuleVersion = version;
    this.log.push({ at, kind: 'withdraw', value: version });
  }

  /**
   * 该边缘上对某条路由仍然可返回的缓存对象。
   * 共享缓存域 + 托管对应 host + 本节点尚未确认失效，三者同时成立才算活着。
   */
  liveObjects(route, objectStore) {
    if (!this.hosts.includes(route.host)) return [];
    return objectStore.objectsForRoute(route.id).filter(object =>
      object.cacheNamespace === this.cacheNamespace &&
      !this.evictedObjectIds.has(object.id)
    );
  }
}

export class ObjectStore {
  constructor() {
    this.objects = new Map();
    this.byRoute = new Map();
  }

  add(object) {
    this.objects.set(object.id, object);
    if (!this.byRoute.has(object.route)) this.byRoute.set(object.route, []);
    this.byRoute.get(object.route).push(object);
  }

  objectsForRoute(routeId) {
    return this.byRoute.get(routeId) ?? [];
  }
}

/**
 * 从五组演练资料构建静态投影（不含发布批次语义，批次由 Publisher 管理）。
 */
export function buildTopology(feeds) {
  const routes = new Map(feeds.routes.map(row => [row.id, {
    ...row,
    requiredRuleVersion: 'spring',
    history: [{ visibility: row.visibility }],
  }]));
  const edges = new Map(feeds.nodes.map(row => [row.id, new EdgeNode(row)]));
  const objectStore = new ObjectStore();

  for (const row of feeds.cache) {
    const writer = edges.get(row.node);
    if (!writer) throw new Error('缓存对象 ' + row.id + ' 引用未知节点 ' + row.node);
    objectStore.add({
      id: row.id,
      route: row.route,
      writerNode: row.node,
      audience: row.audience,
      ruleVersion: row.ruleVersion,
      cacheNamespace: writer.cacheNamespace,
    });
  }

  for (const obs of feeds.observations) {
    const edge = edges.get(obs.node);
    if (!edge) throw new Error('观察 ' + obs.id + ' 引用未知节点 ' + obs.node);
    edge.recordObservation(obs);
  }

  return { routes, edges, objectStore };
}
