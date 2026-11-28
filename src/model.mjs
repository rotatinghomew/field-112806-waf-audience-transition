// 纯决策逻辑：不做 IO、不改状态，便于单测。
// 术语：
// - visibility 课程登记公开级别：public（公开浏览）/ faculty（仅授课组）
// - audience  请求携带的合成身份类别：public / faculty
// - ruleVersion 边缘规则版本，按发布顺序比较新旧

/**
 * 按版本发布顺序比较两个规则版本。
 * @returns {-1|0|1} a 相对 b 的新旧程度
 */
export function compareVersions(a, b, order) {
  const ia = order.indexOf(a);
  const ib = order.indexOf(b);
  if (ia < 0 || ib < 0) {
    throw new RangeError('未知规则版本: ' + (ia < 0 ? a : b));
  }
  return Math.sign(ia - ib);
}

/**
 * 请求身份是否满足资源公开级别。
 * public 资源对两类身份开放；faculty 资源只接受 faculty 身份。
 */
export function audienceSatisfies(audience, visibility) {
  if (visibility === 'public') return true;
  return audience === visibility;
}

/**
 * 一个缓存对象在某边缘入口是否仍然“活着”（可被返回）。
 * 共享缓存域内的对象，只要该边缘托管对应 host 且本节点尚未确认失效，就仍可命中。
 */
export function isObjectLiveAtEdge(object, edge, route) {
  if (object.route !== route.id) return false;
  if (edge.evictedObjectIds.has(object.id)) return false;
  if (!edge.hosts.includes(route.host)) return false;
  return edge.cacheNamespace === object.cacheNamespace;
}

const DENY_PRECEDENCE = [
  // 同一请求可能同时命中多个问题，按泄漏风险从高到低给出主判定，全部问题保留在 reasons。
  ['stale-cache-block', 409],
  ['policy-unconfirmed-deny', 403],
  ['unauthorized', 403],
  ['waf-false-block', 403],
  ['waf-inspect-error-deny', 503],
];

function deny(reasons) {
  for (const [decision, httpStatus] of DENY_PRECEDENCE) {
    if (reasons.some(r => r.code === decision)) {
      return { decision, httpStatus, served: null, reasons };
    }
  }
  return { decision: 'denied', httpStatus: 403, served: null, reasons };
}

/**
 * 评估一次边缘访问。
 *
 * 输入是已经组装好的快照：
 * @param {object} edge   边缘节点快照（含 liveObjects 方法）
 * @param {object} route  路由当前修订（visibility + requiredRuleVersion）
 * @param {string} audience 请求身份 public|faculty
 * @param {object|null} observation 该边缘最新一条 WAF 观察（可能来自旧规则）
 * @param {string[]} versions 规则版本发布顺序
 *
 * 关键不变量：
 * 1. 私有资源在策略未确认节点上绝不放行（policy-unconfirmed-deny）。
 * 2. 私有资源在任何路径都不能命中旧公开缓存（stale-cache-block），缓存失效与规则加载分别确认。
 * 3. WAF block 不等于缺授权：已授权请求被拦是 waf-false-block（规则误拦），
 *    缺授权请求是 unauthorized，二者同时保留在 reasons 中。
 * 4. 公开浏览保持可用：公开路由在旧规则节点上仅告警，仍可服务。
 */
export function decideAccess({ edge, route, audience, observation, versions }) {
  const reasons = [];

  if (!edge.hosts.includes(route.host)) {
    return {
      decision: 'entry-unavailable',
      httpStatus: 404,
      served: null,
      reasons: [{ code: 'entry-unavailable', node: edge.id, host: route.host }],
    };
  }

  const cmp = compareVersions(edge.activeRuleVersion, route.requiredRuleVersion, versions);
  const policyConfirmed = cmp >= 0;
  if (!policyConfirmed) {
    reasons.push({
      code: 'policy-unconfirmed',
      activeRuleVersion: edge.activeRuleVersion,
      requiredRuleVersion: route.requiredRuleVersion,
    });
  }

  const liveObjects = edge.liveObjects(route);
  const staleObjects = liveObjects.filter(o => o.audience !== route.visibility);
  const matchingObjects = liveObjects.filter(o => o.audience === route.visibility);
  if (staleObjects.length > 0) {
    reasons.push({ code: 'stale-cache-block', objects: staleObjects.map(o => o.id) });
  }

  const authorized = audienceSatisfies(audience, route.visibility);
  if (!authorized) {
    reasons.push({ code: 'unauthorized', audience, requiredAudience: route.visibility });
  }

  if (observation) {
    if (observation.ruleVersion !== edge.activeRuleVersion) {
      reasons.push({
        code: 'stale-waf-evidence',
        observation: observation.id,
        observedRuleVersion: observation.ruleVersion,
        activeRuleVersion: edge.activeRuleVersion,
      });
    }
    if (observation.classification === 'block') {
      reasons.push({ code: authorized ? 'waf-false-block' : 'waf-block-unauthorized', observation: observation.id });
    } else if (observation.classification === 'inspect-error') {
      reasons.push({ code: 'waf-inspect-error', observation: observation.id });
    }
  } else {
    reasons.push({ code: 'waf-no-evidence' });
  }

  // 私有资源：旧公开缓存仍活着 → 最高优先级拦截。
  if (staleObjects.length > 0) return deny(reasons);
  // 私有资源：节点没有确认当前策略 → 不放行。公开路由在此处不断流，仅带着告警继续。
  if (!policyConfirmed && route.visibility !== 'public') {
    reasons.push({ code: 'policy-unconfirmed-deny' });
    return deny(reasons);
  }
  if (!authorized) return deny(reasons);

  // 以下均为已授权请求。WAF 观察是检测结果而不是授权：
  // 明确 block 一律拦截（已授权时即规则误拦，留给安全人员研判）；
  // inspect-error 对私有资源 fail-closed，对公开浏览不断流；
  // 没有观察证据不构成拒绝理由，只保留告警。
  if (observation?.classification === 'block') return deny(reasons);
  if (observation?.classification === 'inspect-error') {
    if (route.visibility !== 'public') {
      reasons.push({ code: 'waf-inspect-error-deny' });
      return deny(reasons);
    }
    // 公开资源检测故障不断流，保留告警。
  }

  const source = matchingObjects.length > 0 ? 'cache' : 'origin';
  return {
    decision: source === 'cache' ? 'served-cache' : 'served-origin',
    httpStatus: 200,
    served: {
      objectId: matchingObjects[0]?.id ?? `mock:${route.id}:${edge.id}`,
      source,
      route: route.id,
      node: edge.id,
    },
    policyConfirmed,
    reasons,
    observation: observation?.id ?? null,
  };
}

/**
 * 为 WAF 观察补充安全研判注解。classification 只是检测结果，不是访问授权。
 * 安全人员据此区分：规则误拦（已授权却被 block）与请求本身缺少授权。
 */
export function annotateObservation(observation, route, edge) {
  const authorized = audienceSatisfies(observation.audience, route.visibility);
  const ruleMatches = observation.ruleVersion === edge.activeRuleVersion;
  let interpretation;
  if (observation.classification === 'block') {
    if (!ruleMatches) interpretation = 'stale-rule-block';
    else if (authorized) interpretation = 'false-block';
    else interpretation = 'unauthorized-block';
  } else if (observation.classification === 'inspect-error') {
    interpretation = 'inspect-error';
  } else if (authorized) {
    interpretation = 'clean-ok';
  } else {
    interpretation = 'clean-but-unauthorized';
  }
  return {
    ...observation,
    routeVisibility: route.visibility,
    nodeActiveRuleVersion: edge.activeRuleVersion,
    authorized,
    ruleMatches,
    interpretation,
  };
}
