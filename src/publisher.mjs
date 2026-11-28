// 发布者（控制面）：运营提交路由归属与规则版本，边缘独立报送确认。
// 发布者按“用户真正访问的入口（节点）”聚合每条路由的实际暴露范围。

import { EdgeNode } from './topology.mjs';
import { annotateObservation, compareVersions, decideAccess } from './model.mjs';

const BASELINE = 'spring';

export class Publisher {
  constructor({ routes, edges, objectStore }, versions = [BASELINE]) {
    this.routes = routes;
    this.edges = edges;
    this.objectStore = objectStore;
    this.versions = [...versions];
    this.batches = new Map();
    this.withdrawals = [];
    this.clock = 100;
  }

  now() {
    return ++this.clock;
  }

  ensureVersion(version) {
    if (!this.versions.includes(version)) this.versions.push(version);
  }

  getRoute(routeId) {
    const route = this.routes.get(routeId);
    if (!route) throw new Error('未知路由 ' + routeId);
    return route;
  }

  /** 新开一门课：运营通过同一发布入口登记路由归属。 */
  registerRoute({ id, host, path, visibility = 'public', origin }) {
    if (this.routes.has(id)) throw new Error('路由已存在: ' + id);
    const route = {
      id, host, path, visibility, origin,
      requiredRuleVersion: BASELINE,
      registeredAt: this.now(),
      history: [{ at: this.now(), visibility }],
    };
    this.routes.set(id, route);
    return route;
  }

  /**
   * 运营发起一个发布批次：逐路由声明目标公开级别与目标规则版本。
   * 只登记意图；边缘加载与缓存失效确认分别到达后才计入完成。
   */
  publishBatch({ id, targets }) {
    if (this.batches.has(id)) throw new Error('批次已存在: ' + id);
    const targetList = targets.map(t => {
      const route = this.getRoute(t.route);
      this.ensureVersion(t.ruleVersion);
      return {
        route: t.route,
        host: route.host,
        visibility: t.visibility,
        ruleVersion: t.ruleVersion,
      };
    });
    this.batches.set(id, { id, at: this.now(), targets: targetList, status: 'open' });
    return this.batches.get(id);
  }

  /** 目录改级：按最新课程公开级别登记，发布撤回时也要以它为准重新核实。 */
  applyVisibility(routeId, visibility, ruleVersion, at = this.now(), batchId = null) {
    const route = this.getRoute(routeId);
    this.ensureVersion(ruleVersion);
    route.visibility = visibility;
    route.requiredRuleVersion = ruleVersion;
    route.history.push({ at, visibility, ruleVersion, batch: batchId });
  }

  #getEdge(nodeId) {
    const edge = this.edges.get(nodeId);
    if (!edge) throw new Error('未知边缘节点 ' + nodeId);
    return edge;
  }

  applyLoad(nodeId, version, ok, at = this.now()) {
    this.ensureVersion(version);
    this.#getEdge(nodeId).applyLoad(version, ok, at);
  }

  applyEviction(objectId, nodeId, at = this.now()) {
    if (!this.objectStore.objects.has(objectId)) throw new Error('未知缓存对象 ' + objectId);
    this.#getEdge(nodeId).applyEvict(objectId, at);
  }

  /**
   * 发布撤回：节点规则回到旧版本，但已收紧的资料不会因此重新公开——
   * 撤回后逐条路由按最新公开级别重新核实，未达标节点进入待处置而不是继续放行。
   */
  withdraw(nodeId, fallbackVersion, at = this.now()) {
    const edge = this.#getEdge(nodeId);
    edge.withdraw(fallbackVersion, at);
    const record = {
      id: 'w' + (this.withdrawals.length + 1),
      at, node: nodeId, fallbackVersion,
      recheck: this.#routeHostsForNode(nodeId).map(route => ({
        route: route.id,
        visibility: route.visibility,
        requiredRuleVersion: route.requiredRuleVersion,
        confirmed: compareVersions(fallbackVersion, route.requiredRuleVersion, this.versions) >= 0,
      })),
    };
    this.withdrawals.push(record);
    return record;
  }

  /** 边缘独立报送 WAF 观察。观察只含检测分类，绝不是访问授权。 */
  ingestObservation({ node, route, audience, ruleVersion, classification, id = `s${this.now()}` }) {
    const edge = this.#getEdge(node);
    this.getRoute(route);
    const obs = { id, at: this.now(), node, route, audience, ruleVersion, classification };
    edge.recordObservation(obs);
    return obs;
  }

  /** 边缘访问入口对一次模拟请求的判定。 */
  evaluate(nodeId, routeId, audience) {
    const edge = this.#getEdge(nodeId);
    const route = this.getRoute(routeId);
    const observation = edge.latestObservation(routeId, audience);
    const edgeView = {
      id: edge.id,
      hosts: edge.hosts,
      activeRuleVersion: edge.activeRuleVersion,
      cacheNamespace: edge.cacheNamespace,
      evictedObjectIds: edge.evictedObjectIds,
      liveObjects: route0 => edge.liveObjects(route0, this.objectStore),
    };
    return decideAccess({
      edge: edgeView,
      route,
      audience,
      observation,
      versions: this.versions,
    });
  }

  #routeHostsForNode(nodeId) {
    const edge = this.#getEdge(nodeId);
    return [...this.routes.values()].filter(route => edge.hosts.includes(route.host));
  }

  /** 批次进度：每个托管 host 的入口分别汇报规则与缓存两条通道的状态。 */
  batchStatus(batchId) {
    const batch = this.batches.get(batchId);
    if (!batch) throw new Error('未知批次 ' + batchId);
    const entries = [];
    for (const target of batch.targets) {
      const route = this.getRoute(target.route);
      for (const edge of this.edges.values()) {
        if (!edge.hosts.includes(target.host)) continue;
        const versionCmp = compareVersions(edge.activeRuleVersion, target.ruleVersion, this.versions);
        let ruleState;
        if (versionCmp >= 0) ruleState = 'loaded';
        else if (edge.failedVersions.has(target.ruleVersion)) ruleState = 'load-failed';
        else ruleState = 'pending';

        const routeObjects = edge.liveObjects(route, this.objectStore);
        const stale = routeObjects.filter(o => o.audience !== target.visibility);
        // 缓存通道按该路由的对象判定：还有旧可见性存活对象即未完成。
        // partial = 该路由的旧对象已失效过一部分；pending = 一个都还没失效。
        const knownObjects = this.objectStore.objectsForRoute(route.id)
          .filter(o => o.cacheNamespace === edge.cacheNamespace);
        const evictedForRoute = knownObjects.filter(o => edge.evictedObjectIds.has(o.id)).length;
        let cacheState;
        if (stale.length === 0) cacheState = 'cleared';
        else if (evictedForRoute > 0) cacheState = 'partial';
        else cacheState = 'pending';

        entries.push({
          route: route.id,
          node: edge.id,
          ruleState,
          cacheState,
          staleObjects: stale.map(o => o.id),
          ready: ruleState === 'loaded' && cacheState === 'cleared',
        });
      }
    }
    const ready = entries.every(e => e.ready);
    batch.status = ready ? 'complete' : 'in-progress';
    return { batchId, status: batch.status, entries };
  }

  /**
   * 按路由查询实际暴露范围：用户真正访问的每个入口分别判定，
   * 并区分公开流量与授课组流量各自是否已受新规则保护。
   */
  routeExposure(routeId) {
    const route = this.getRoute(routeId);
    const hostEdges = [...this.edges.values()].filter(e => e.hosts.includes(route.host));
    const entries = hostEdges.map(edge => {
      const decisions = {
        public: this.evaluate(edge.id, route.id, 'public'),
        faculty: this.evaluate(edge.id, route.id, 'faculty'),
      };
      return {
        node: edge.id,
        activeRuleVersion: edge.activeRuleVersion,
        requiredRuleVersion: route.requiredRuleVersion,
        policyConfirmed: compareVersions(
          edge.activeRuleVersion, route.requiredRuleVersion, this.versions
        ) >= 0,
        liveObjects: edge.liveObjects(route, this.objectStore).map(o => ({
          id: o.id, audience: o.audience, stale: o.audience !== route.visibility,
        })),
        decisions,
        canServePublic: decisions.public.httpStatus === 200,
        canServeFaculty: decisions.faculty.httpStatus === 200,
      };
    });

    const protectedNodes = entries.filter(e => e.policyConfirmed).map(e => e.node);
    return {
      route: route.id,
      host: route.host,
      path: route.path,
      visibility: route.visibility,
      requiredRuleVersion: route.requiredRuleVersion,
      servingEntries: entries.filter(e => e.canServePublic || e.canServeFaculty).map(e => e.node),
      protectedNodes,
      pendingNodes: entries.filter(e => !e.policyConfirmed).map(e => e.node),
      facultyExposure: entries.filter(e => e.canServeFaculty).map(e => e.node),
      publicExposure: entries.filter(e => e.canServePublic).map(e => e.node),
      entries,
    };
  }

  /** 撤回后剩下的待处置节点：规则落后、或旧共享对象仍可能被命中。 */
  pendingAfterWithdraw(nodeId) {
    const edge = this.#getEdge(nodeId);
    return this.#routeHostsForNode(nodeId).map(route => {
      const cmp = compareVersions(edge.activeRuleVersion, route.requiredRuleVersion, this.versions);
      const stale = edge.liveObjects(route, this.objectStore)
        .filter(o => o.audience !== route.visibility).map(o => o.id);
      const blockers = [];
      if (cmp < 0) blockers.push('policy-unconfirmed');
      if (stale.length > 0) blockers.push('stale-cache');
      return {
        route: route.id,
        visibility: route.visibility,
        activeRuleVersion: edge.activeRuleVersion,
        requiredRuleVersion: route.requiredRuleVersion,
        blockers,
        pending: blockers.length > 0,
      };
    }).filter(r => r.pending);
  }

  /** 安全人员视角：规则误拦 vs 请求确实缺少授权。 */
  reviewObservations(routeId) {
    const route = this.getRoute(routeId);
    const rows = [];
    for (const edge of this.edges.values()) {
      for (const obs of edge.observations.values()) {
        if (obs.route !== routeId) continue;
        rows.push(annotateObservation(obs, route, edge));
      }
    }
    return rows.sort((a, b) => a.at - b.at);
  }
}

/**
 * 按时间顺序回放演练事件，把静态投影推进到当前状态。
 * visibilityPlan 给出每次改级对应的目标规则版本（运营批次里声明的版本）。
 * untilAt 存在时只回放 at <= untilAt 的事件，用于观察撤回前的中间态。
 */
export function replayFeedEvents(publisher, events, visibilityPlan = {}, untilAt = Infinity) {
  const sorted = [...events].sort((a, b) => a.at - b.at);
  for (const event of sorted) {
    if (event.at > untilAt) break;
    switch (event.kind) {
      case 'visibility': {
        const plan = visibilityPlan[event.subject];
        if (!plan || plan.visibility !== event.value) {
          throw new Error('事件 ' + event.id + ' 缺少对应的发布批次计划');
        }
        publisher.applyVisibility(event.subject, event.value, plan.ruleVersion, event.at);
        break;
      }
      case 'loaded':
        publisher.applyLoad(event.subject, event.value, true, event.at);
        break;
      case 'load-failed':
        publisher.applyLoad(event.subject, event.value, false, event.at);
        break;
      case 'evicted': {
        // subject 是缓存对象，value 是确认失效的节点。
        publisher.applyEviction(event.subject, event.value, event.at);
        break;
      }
      case 'withdraw':
        publisher.withdraw(event.subject, event.value, event.at);
        break;
      default:
        throw new Error('未知事件类型: ' + event.kind);
    }
  }
  return publisher;
}

/** 演练场景对应的批次声明：handout 从公开收紧为授课组，使用 summer 规则。 */
export const DRILL_VISIBILITY_PLAN = {
  handout: { visibility: 'faculty', ruleVersion: 'summer' },
};

export const DRILL_BATCH = {
  id: 'batch-drill-summer',
  targets: [{ route: 'handout', visibility: 'faculty', ruleVersion: 'summer' }],
};
