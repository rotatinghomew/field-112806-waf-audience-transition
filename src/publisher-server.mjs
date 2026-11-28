// 发布者入口服务：运营提交发布批次与路由归属，查询暴露面与撤回待处置项。

import { createJsonRouter } from './http.mjs';

export function createPublisherServer(publisher) {
  return createJsonRouter([
    ['GET', '/health', () => ({ body: { ok: true, versions: publisher.versions } })],

    // 新开一门课：相同的发布入口登记路由。
    ['POST', '/routes', (_params, body) => {
      const route = publisher.registerRoute(body);
      return { httpStatus: 201, body: route };
    }],

    ['GET', '/routes/:routeId/exposure', params => ({
      body: publisher.routeExposure(params.routeId),
    })],

    ['GET', '/routes/:routeId/observations', params => ({
      body: publisher.reviewObservations(params.routeId),
    })],

    // 运营发起发布批次：逐路由声明公开级别与边缘规则版本。
    ['POST', '/batches', (_params, body) => ({
      httpStatus: 201,
      body: publisher.publishBatch(body),
    })],

    ['GET', '/batches/:batchId', params => ({
      body: publisher.batchStatus(params.batchId),
    })],

    // 目录改级。
    ['POST', '/visibility', (_params, body) => {
      publisher.applyVisibility(body.route, body.visibility, body.ruleVersion);
      return { httpStatus: 202, body: publisher.getRoute(body.route) };
    }],

    // 撤回后剩下的待处置节点。
    ['GET', '/nodes/:nodeId/pending', params => ({
      body: { node: params.nodeId, pending: publisher.pendingAfterWithdraw(params.nodeId) },
    })],

    ['GET', '/withdrawals', () => ({ body: publisher.withdrawals })],

    // 从任一入口模拟访问（发布者视角，聚合判定；边缘自身的访问走各自端口）。
    ['GET', '/evaluate', (_params, query) => ({
      body: publisher.evaluate(query.node, query.route, query.audience ?? 'public'),
    })],
  ]);
}
