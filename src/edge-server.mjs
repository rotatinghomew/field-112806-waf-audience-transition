// 边缘入口服务：值班员从不同本地边缘实际访问模拟资源。
// 每个边缘是一个独立 HTTP 监听，只使用自己节点的状态做判定。

import { createJsonRouter } from './http.mjs';

function findRoute(publisher, host, path) {
  return [...publisher.routes.values()].find(r => r.host === host && r.path === path) ?? null;
}

export function createEdgeServer(publisher, nodeId) {
  const edge = publisher.edges.get(nodeId);
  if (!edge) throw new Error('未知边缘节点 ' + nodeId);

  const router = createJsonRouter([
    ['GET', '/state', () => ({
      body: {
        node: edge.id,
        hosts: edge.hosts,
        cacheNamespace: edge.cacheNamespace,
        activeRuleVersion: edge.activeRuleVersion,
        failedVersions: [...edge.failedVersions],
        evictedObjects: [...edge.evictedObjectIds],
      },
    })],

    ['GET', '/routes', () => ({
      body: [...publisher.routes.values()]
        .filter(route => edge.hosts.includes(route.host))
        .map(route => ({ id: route.id, host: route.host, path: route.path, visibility: route.visibility })),
    })],

    // 访问入口：GET /access?host=courses.test&path=/m/week/handout&audience=faculty
    // 也可用 Host 头指定入口；身份以合成类别表达，不携带任何真实凭据。
    ['GET', '/access', (_params, query, req) => {
      const host = query.host || req.headers.host.split(':')[0];
      const route = findRoute(publisher, host, query.path);
      if (!route) {
        return { httpStatus: 404, body: { decision: 'entry-unavailable', host, path: query.path } };
      }
      const audience = query.audience === 'faculty' ? 'faculty' : 'public';
      const result = publisher.evaluate(edge.id, route.id, audience);
      return { httpStatus: result.httpStatus, body: { node: edge.id, host, audience, ...result } };
    }],

    // 边缘独立报送 WAF 观察（clean / block / inspect-error；观察不是授权）。
    ['POST', '/observations', (_params, body) => {
      const obs = publisher.ingestObservation({
        node: edge.id,
        route: body.route,
        audience: body.audience,
        ruleVersion: body.ruleVersion ?? edge.activeRuleVersion,
        classification: body.classification,
      });
      return { httpStatus: 202, body: obs };
    }],

    // 边缘报送缓存对象在本节点失效。
    ['POST', '/cache/evict', (_params, body) => {
      publisher.applyEviction(body.objectId, edge.id);
      return { httpStatus: 202, body: { node: edge.id, objectId: body.objectId, evicted: true } };
    }],

    // 边缘报送规则加载结果（成功或失败；失败不改变当前生效版本）。
    ['POST', '/rules/load', (_params, body) => {
      publisher.applyLoad(edge.id, body.ruleVersion, body.ok !== false);
      return {
        httpStatus: 202,
        body: { node: edge.id, ruleVersion: body.ruleVersion, activeRuleVersion: edge.activeRuleVersion },
      };
    }],

    // 发布撤回：回到旧规则，发布者按最新公开级别重新核实。
    ['POST', '/withdraw', (_params, body) => {
      const record = publisher.withdraw(edge.id, body.fallbackRuleVersion);
      return { httpStatus: 202, body: record };
    }],
  ]);

  router.nodeId = nodeId;
  return router;
}
