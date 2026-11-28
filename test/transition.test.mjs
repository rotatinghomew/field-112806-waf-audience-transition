import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../src/runtime.mjs';
import { buildTopology } from '../src/topology.mjs';
import { Publisher, replayFeedEvents, DRILL_VISIBILITY_PLAN } from '../src/publisher.mjs';
import { audienceSatisfies, compareVersions, decideAccess } from '../src/model.mjs';

// 全量回放（含 t8 撤回与 t9 失效）。
async function freshPublisher() {
  const { publisher } = await createRuntime();
  return publisher;
}

// 撤回前的中间态：edge-p 已加载 summer 且已失效 page；edge-q 加载失败且 page 仍活着。
async function publisherBeforeWithdraw() {
  const { publisher } = await createRuntime({ untilAt: 6 });
  return publisher;
}

test('版本顺序比较只按发布顺序，不按字符串', () => {
  const versions = ['spring', 'summer', 'autumn'];
  assert.equal(compareVersions('summer', 'spring', versions), 1);
  assert.equal(compareVersions('spring', 'summer', versions), -1);
  assert.throws(() => compareVersions('winter', 'spring', versions), RangeError);
});

test('公开级别与合成身份的授权判定', () => {
  assert.equal(audienceSatisfies('public', 'public'), true);
  assert.equal(audienceSatisfies('faculty', 'public'), true);
  assert.equal(audienceSatisfies('public', 'faculty'), false);
  assert.equal(audienceSatisfies('faculty', 'faculty'), true);
});

test('回放后 handout 已收紧为 faculty 且要求 summer', async () => {
  const publisher = await freshPublisher();
  const route = publisher.getRoute('handout');
  assert.equal(route.visibility, 'faculty');
  assert.equal(route.requiredRuleVersion, 'summer');
});

test('单个节点加载规则只代表它自己：撤回前 edge-p 在 summer，edge-q 加载失败停在 spring', async () => {
  const publisher = await publisherBeforeWithdraw();
  assert.equal(publisher.edges.get('edge-p').activeRuleVersion, 'summer');
  assert.equal(publisher.edges.get('edge-q').activeRuleVersion, 'spring');
  assert.deepEqual([...publisher.edges.get('edge-q').failedVersions], ['summer']);

  const exposure = publisher.routeExposure('handout');
  const byNode = Object.fromEntries(exposure.entries.map(e => [e.node, e]));
  assert.equal(byNode['edge-p'].policyConfirmed, true);
  assert.equal(byNode['edge-q'].policyConfirmed, false);
  assert.deepEqual(exposure.protectedNodes, ['edge-p']);
});

test('共享缓存对象在未确认失效的节点上仍然可命中', async () => {
  const publisher = await publisherBeforeWithdraw();
  const edgeQ = publisher.edges.get('edge-q');
  const handout = publisher.getRoute('handout');
  // 同一共享域，edge-p 的失效确认不影响 edge-q。
  assert.deepEqual(edgeQ.liveObjects(handout, publisher.objectStore).map(o => o.id), ['page']);
  assert.equal(edgeQ.evictedObjectIds.has('page'), false);

  // edge-q 在 t9 完成失效后，旧对象在该节点也不再活着。
  const full = await freshPublisher();
  assert.equal(full.edges.get('edge-q').liveObjects(handout, full.objectStore).length, 0);
});

test('私有资源在任何路径都不能命中旧公开缓存：edge-q 上 handout 被拦', async () => {
  const publisher = await publisherBeforeWithdraw();
  const result = publisher.evaluate('edge-q', 'handout', 'faculty');
  assert.notEqual(result.httpStatus, 200);
  assert.equal(result.decision, 'stale-cache-block');
  assert.ok(result.reasons.some(r => r.code === 'stale-cache-block'));
  assert.ok(result.reasons.some(r => r.code === 'policy-unconfirmed'));
});

test('edge-p 规则已加载且旧对象已失效：faculty 可服务，public 缺授权', async () => {
  const publisher = await publisherBeforeWithdraw();
  const faculty = publisher.evaluate('edge-p', 'handout', 'faculty');
  assert.equal(faculty.httpStatus, 200);
  assert.equal(faculty.decision, 'served-origin');
  const anon = publisher.evaluate('edge-p', 'handout', 'public');
  assert.equal(anon.decision, 'unauthorized');
  assert.equal(anon.httpStatus, 403);
});

test('规则误拦与缺少授权是两个不同结论', async () => {
  const publisher = await publisherBeforeWithdraw();
  publisher.ingestObservation({
    node: 'edge-p', route: 'handout', audience: 'faculty',
    ruleVersion: 'summer', classification: 'block',
  });
  const blocked = publisher.evaluate('edge-p', 'handout', 'faculty');
  assert.equal(blocked.decision, 'waf-false-block');

  const anon = publisher.evaluate('edge-p', 'handout', 'public');
  assert.equal(anon.decision, 'unauthorized');

  // 再报送一条公开身份被 block 的观察：它不是误拦，而是“缺授权的拦截”。
  publisher.ingestObservation({
    node: 'edge-p', route: 'handout', audience: 'public',
    ruleVersion: 'summer', classification: 'block',
  });
  const interpretations = publisher.reviewObservations('handout').map(o => o.interpretation);
  assert.ok(interpretations.includes('false-block'));
  assert.ok(interpretations.includes('unauthorized-block'));
});

test('inspect-error 对私有资源 fail-closed，对公开资源不断流', async () => {
  const publisher = await freshPublisher();
  // upload 在 edge-q 上有 spring/inspect-error 观察，且节点未确认 summer。
  const privateResult = publisher.evaluate('edge-q', 'upload', 'faculty');
  assert.notEqual(privateResult.httpStatus, 200);
  assert.ok(privateResult.reasons.some(r =>
    r.code === 'waf-inspect-error' || r.code === 'policy-unconfirmed-deny'));

  const poster = publisher.evaluate('edge-p', 'poster', 'public');
  assert.equal(poster.httpStatus, 200);
});

test('公开浏览保持可用：poster 在两个入口都服务，open 只在 edge-p 有入口', async () => {
  const publisher = await freshPublisher();
  assert.equal(publisher.evaluate('edge-p', 'poster', 'public').httpStatus, 200);
  assert.equal(publisher.evaluate('edge-q', 'poster', 'public').httpStatus, 200);
  const openAtQ = publisher.evaluate('edge-q', 'open', 'public');
  assert.equal(openAtQ.decision, 'entry-unavailable');
  assert.equal(publisher.evaluate('edge-p', 'open', 'public').httpStatus, 200);
});

test('同批只收紧一条子路由，其他公开视频继续共享缓存', async () => {
  const publisher = await publisherBeforeWithdraw();
  const poster = publisher.routeExposure('poster');
  assert.deepEqual(poster.publicExposure.sort(), ['edge-p', 'edge-q']);
  const handout = publisher.routeExposure('handout');
  // handout 的公开缓存只在尚未失效的 edge-q 上还活着，但因路由已收紧而不可服务。
  assert.equal(handout.publicExposure.length, 0);
});

test('撤回后按最新公开级别重新核实：收紧资料不会因旧规则重新公开', async () => {
  // 从撤回前状态出发，手工触发 edge-p 撤回（与事件 e5 同一动作）。
  const publisher = await publisherBeforeWithdraw();
  assert.equal(publisher.evaluate('edge-p', 'handout', 'faculty').httpStatus, 200);
  publisher.withdraw('edge-p', 'spring', 8);
  assert.equal(publisher.edges.get('edge-p').activeRuleVersion, 'spring');

  const faculty = publisher.evaluate('edge-p', 'handout', 'faculty');
  assert.notEqual(faculty.httpStatus, 200);
  assert.equal(faculty.decision, 'policy-unconfirmed-deny');
  const anon = publisher.evaluate('edge-p', 'handout', 'public');
  // 策略未确认优先于缺授权，但两个原因都保留下来。
  assert.equal(anon.httpStatus, 403);
  assert.ok(anon.reasons.some(r => r.code === 'policy-unconfirmed'));
  assert.ok(anon.reasons.some(r => r.code === 'unauthorized'));

  const pending = publisher.pendingAfterWithdraw('edge-p');
  const handoutPending = pending.find(r => r.route === 'handout');
  assert.ok(handoutPending.blockers.includes('policy-unconfirmed'));
  // 公开路由不在待处置清单。
  assert.equal(pending.find(r => r.route === 'poster'), undefined);
  // 已失效对象不会被撤回恢复。
  assert.equal(publisher.edges.get('edge-p').evictedObjectIds.has('page'), true);
});

test('全量回放终态：两个节点都回到 spring，handout 在所有入口都不可服务但公开视频可用', async () => {
  const publisher = await freshPublisher();
  assert.equal(publisher.edges.get('edge-p').activeRuleVersion, 'spring');
  assert.equal(publisher.edges.get('edge-q').activeRuleVersion, 'spring');
  for (const node of publisher.edges.keys()) {
    assert.notEqual(publisher.evaluate(node, 'handout', 'faculty').httpStatus, 200);
    assert.equal(publisher.evaluate(node, 'poster', 'public').httpStatus, 200);
  }
  const pendingQ = publisher.pendingAfterWithdraw('edge-q');
  assert.ok(pendingQ.some(r => r.route === 'handout' && r.blockers.includes('policy-unconfirmed')));
});

test('撤回再核实记录保留每条路由的确认结果', async () => {
  const publisher = await freshPublisher();
  const record = publisher.withdraw('edge-p', 'spring', 901);
  const handout = record.recheck.find(r => r.route === 'handout');
  assert.equal(handout.confirmed, false);
  const poster = record.recheck.find(r => r.route === 'poster');
  assert.equal(poster.confirmed, true);
});

test('加载成功与缓存失效可以只完成一半，批次状态分别体现', async () => {
  const publisher = await freshPublisher();
  publisher.registerRoute({
    id: 'lab', host: 'courses.test', path: '/m/lab', visibility: 'public', origin: 'faculty',
  });
  publisher.publishBatch({
    id: 'b-lab',
    targets: [{ route: 'lab', visibility: 'faculty', ruleVersion: 'autumn' }],
  });
  publisher.applyVisibility('lab', 'faculty', 'autumn', 901);
  publisher.objectStore.add({
    id: 'lab-page', route: 'lab', writerNode: 'edge-p', audience: 'public',
    ruleVersion: 'spring', cacheNamespace: 'shared-campus',
  });

  // edge-q：加载成功，失效未完成。
  publisher.applyLoad('edge-q', 'autumn', true, 902);
  // edge-p：失效完成，加载失败。
  publisher.applyEviction('lab-page', 'edge-p', 903);
  publisher.applyLoad('edge-p', 'autumn', false, 904);

  const status = Object.fromEntries(
    publisher.batchStatus('b-lab').entries.map(e => [e.node, e])
  );
  assert.equal(status['edge-q'].ruleState, 'loaded');
  assert.equal(status['edge-q'].cacheState, 'pending');
  assert.equal(status['edge-p'].ruleState, 'load-failed');
  assert.equal(status['edge-p'].cacheState, 'cleared');

  assert.equal(publisher.evaluate('edge-q', 'lab', 'faculty').decision, 'stale-cache-block');
  assert.equal(publisher.evaluate('edge-p', 'lab', 'faculty').decision, 'policy-unconfirmed-deny');

  // 两条通道都补齐后才 ready。
  publisher.applyEviction('lab-page', 'edge-q', 905);
  publisher.applyLoad('edge-p', 'autumn', true, 906);
  assert.equal(publisher.batchStatus('b-lab').status, 'complete');
  assert.equal(publisher.evaluate('edge-p', 'lab', 'faculty').httpStatus, 200);
});

test('新开课程走同一发布入口，暴露面查询按入口逐个汇报', async () => {
  const publisher = await freshPublisher();
  publisher.registerRoute({
    id: 'seminar', host: 'other.test', path: '/m/seminar', visibility: 'public', origin: 'partner',
  });
  const exposure = publisher.routeExposure('seminar');
  // other.test 只有 edge-p 托管。
  assert.deepEqual(exposure.servingEntries, ['edge-p']);
  assert.equal(publisher.evaluate('edge-q', 'seminar', 'public').decision, 'entry-unavailable');
});

test('批次目标版本未知时自动登记版本顺序', async () => {
  const publisher = await freshPublisher();
  publisher.publishBatch({
    id: 'b-new',
    targets: [{ route: 'upload', visibility: 'faculty', ruleVersion: 'winter' }],
  });
  assert.ok(publisher.versions.includes('winter'));
});

test('回放计划与事件不符时报错，防止静默错误改级', async () => {
  const feeds = {
    routes: [{ id: 'r1', host: 'h.test', path: '/x', visibility: 'public', origin: 'o' }],
    nodes: [{ id: 'n1', hosts: ['h.test'], ruleVersion: 'spring', cacheNamespace: 'ns' }],
    cache: [],
    observations: [],
    events: [{ id: 'x1', at: 1, kind: 'visibility', subject: 'r1', value: 'faculty' }],
  };
  const publisher = new Publisher(buildTopology(feeds), ['spring']);
  assert.throws(
    () => replayFeedEvents(publisher, feeds.events, {}),
    /缺少对应的发布批次计划/
  );
});

test('纯决策函数在策略未确认节点上拒绝私有请求', () => {
  const edge = {
    id: 'n', hosts: ['h.test'], activeRuleVersion: 'spring',
    evictedObjectIds: new Set(),
    liveObjects: () => [],
  };
  const route = { id: 'r', host: 'h.test', visibility: 'faculty', requiredRuleVersion: 'summer' };
  const result = decideAccess({
    edge, route, audience: 'faculty', observation: null, versions: ['spring', 'summer'],
  });
  assert.equal(result.decision, 'policy-unconfirmed-deny');
});
