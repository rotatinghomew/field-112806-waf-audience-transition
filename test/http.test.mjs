import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../src/runtime.mjs';
import { createPublisherServer } from '../src/publisher-server.mjs';
import { createEdgeServer } from '../src/edge-server.mjs';
import { listen } from '../src/http.mjs';

async function request(port, method, path, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test('发布者与两个边缘入口通过 HTTP 协同', async () => {
  // 撤回前投影：edge-p 已确认 summer 且缓存已清，edge-q 仍停在 spring 且旧缓存活着。
  const { publisher } = await createRuntime({ untilAt: 6 });
  const publisherServer = createPublisherServer(publisher);
  const edgeP = createEdgeServer(publisher, 'edge-p');
  const edgeQ = createEdgeServer(publisher, 'edge-q');
  const pp = await listen(publisherServer, 0);
  const portP = await listen(edgeP, 0);
  const portQ = await listen(edgeQ, 0);

  try {
    const health = await request(pp, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.body.versions, ['spring', 'summer']);

    // 按路由查询暴露面。
    const exposure = await request(pp, 'GET', '/routes/handout/exposure');
    assert.equal(exposure.status, 200);
    assert.equal(exposure.body.visibility, 'faculty');
    assert.deepEqual(exposure.body.protectedNodes, ['edge-p']);

    // edge-p 已确认 summer 且缓存已清：faculty 访问成功。
    const ok = await request(
      portP, 'GET', '/access?host=courses.test&path=/m/week/handout&audience=faculty'
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.body.decision, 'served-origin');

    // edge-q 未确认 summer 且旧公开缓存仍活着：拦截，并给出双重原因。
    const blocked = await request(
      portQ, 'GET', '/access?host=courses.test&path=/m/week/handout&audience=faculty'
    );
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.decision, 'stale-cache-block');

    // 公开视频在边缘上继续可用。
    const poster = await request(
      portQ, 'GET', '/access?host=courses.test&path=/m/week&audience=public'
    );
    assert.equal(poster.status, 200);

    // other.test 不是 edge-q 的入口。
    const noEntry = await request(
      portQ, 'GET', '/access?host=other.test&path=/m/week/handout&audience=public'
    );
    assert.equal(noEntry.status, 404);

    // 边缘独立报送观察，发布者可做误拦研判。
    const ingest = await request(portP, 'POST', '/observations', {
      route: 'handout', audience: 'faculty', ruleVersion: 'summer', classification: 'block',
    });
    assert.equal(ingest.status, 202);
    const review = await request(pp, 'GET', '/routes/handout/observations');
    assert.ok(review.body.some(o => o.interpretation === 'false-block'));

    // 撤回后查询待处置节点。
    await request(portP, 'POST', '/withdraw', { fallbackRuleVersion: 'spring' });
    const pending = await request(pp, 'GET', '/nodes/edge-p/pending');
    assert.ok(pending.body.pending.some(r => r.route === 'handout'));

    // 新开课程走同一个发布入口。
    const created = await request(pp, 'POST', '/routes', {
      id: 'newlab', host: 'courses.test', path: '/m/newlab', visibility: 'public', origin: 'faculty',
    });
    assert.equal(created.status, 201);
    const batch = await request(pp, 'POST', '/batches', {
      id: 'b-http',
      targets: [{ route: 'newlab', visibility: 'faculty', ruleVersion: 'autumn' }],
    });
    assert.equal(batch.status, 201);
    await request(pp, 'POST', '/visibility', {
      route: 'newlab', visibility: 'faculty', ruleVersion: 'autumn',
    });
    const tightened = await request(
      portP, 'GET', '/access?host=courses.test&path=/m/newlab&audience=faculty'
    );
    assert.notEqual(tightened.status, 200);
    assert.equal(tightened.body.decision, 'policy-unconfirmed-deny');
  } finally {
    publisherServer.close();
    edgeP.close();
    edgeQ.close();
  }
});
