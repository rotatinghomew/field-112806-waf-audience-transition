// 端到端演练脚本：用同一套发布/访问入口把需求中的关键不变量逐条跑出来。
// 课程内容均为无敏感性的模拟对象；观察只含路由、合成身份类别与检测分类。

import { createRuntime } from './runtime.mjs';

function line(title) {
  return '\n=== ' + title + ' ===';
}

function decision(publisher, node, route, audience) {
  const result = publisher.evaluate(node, route, audience);
  return `${node} ${audience.padEnd(7)} -> ${result.decision.padEnd(24)} [${result.reasons.map(r => r.code).join(',') || 'no-warnings'}]`;
}

export async function runScenario() {
  const out = [];
  // 第一阶段：截至 t6（撤回前）。edge-p 已加载 summer 且失效完成；edge-q 加载失败、缓存未失效。
  const stage1 = await createRuntime({ untilAt: 6 });
  const publisher = stage1.publisher;

  out.push(line('1. 批次进度：两条独立通道（规则加载 / 缓存失效）分别确认'));
  out.push(JSON.stringify(publisher.batchStatus('batch-drill-summer'), null, 2));

  out.push(line('2. handout（已收紧为 faculty）逐入口实际暴露面'));
  for (const row of publisher.routeExposure('handout').entries) {
    out.push(`${row.node}: 规则 ${row.activeRuleVersion}/${row.requiredRuleVersion} ` +
      `存活对象 ${JSON.stringify(row.liveObjects)} 公开可服务=${row.canServePublic} 授课组可服务=${row.canServeFaculty}`);
  }

  out.push(line('3. 值班员从两个本地边缘实际访问模拟资源'));
  for (const node of publisher.edges.keys()) {
    out.push(decision(publisher, node, 'handout', 'public'));
    out.push(decision(publisher, node, 'handout', 'faculty'));
  }

  out.push(line('4. 同批其他公开视频继续共享，公开浏览保持可用（poster / open）'));
  out.push(decision(publisher, 'edge-p', 'poster', 'public'));
  out.push(decision(publisher, 'edge-q', 'poster', 'public'));
  out.push(decision(publisher, 'edge-p', 'open', 'public'));
  out.push(decision(publisher, 'edge-q', 'open', 'public'));

  out.push(line('5. 安全人员区分规则误拦与缺少授权（upload 观察为 inspect-error，handout 有 block 观察）'));
  for (const routeId of ['handout', 'upload']) {
    for (const obs of publisher.reviewObservations(routeId)) {
      out.push(`${obs.id} ${obs.node}/${obs.route} audience=${obs.audience} ` +
        `${obs.classification} -> ${obs.interpretation}（身份已授权=${obs.authorized}，规则匹配=${obs.ruleMatches}）`);
    }
  }
  // 补一条“已授权却被新规则拦截”的观察，验证误拦研判。
  const falseBlock = publisher.ingestObservation({
    node: 'edge-p', route: 'handout', audience: 'faculty',
    ruleVersion: 'summer', classification: 'block',
  });
  out.push(`新增观察 ${falseBlock.id} 后访问判定：`);
  out.push(decision(publisher, 'edge-p', 'handout', 'faculty'));
  out.push(`研判注解：${publisher.reviewObservations('handout').find(o => o.id === falseBlock.id).interpretation}`);

  out.push(line('6. 撤回 edge-p 到 spring：按最新公开级别重新核实，收紧资料不会重新公开'));
  const withdrawal = publisher.withdraw('edge-p', 'spring', 8);
  out.push(JSON.stringify(withdrawal, null, 2));
  out.push('撤回后 handout 访问（旧规则 + 已失效缓存，仍不得放出 faculty 资料）：');
  out.push(decision(publisher, 'edge-p', 'handout', 'faculty'));
  out.push(decision(publisher, 'edge-p', 'handout', 'public'));
  out.push('撤回后待处置节点明细：');
  out.push(JSON.stringify(publisher.pendingAfterWithdraw('edge-p'), null, 2));
  out.push('公开路由 poster 在撤回节点上仍保持可用：');
  out.push(decision(publisher, 'edge-p', 'poster', 'public'));
  out.push('edge-q 随后完成缓存失效（对应事件 e9），但规则仍未确认：');
  publisher.applyEviction('page', 'edge-q', 9);
  out.push(decision(publisher, 'edge-q', 'handout', 'faculty'));

  out.push(line('7. 新开一门课，再把资料转为教师可见：复用同一发布入口'));
  publisher.registerRoute({
    id: 'lab', host: 'courses.test', path: '/m/lab', visibility: 'public', origin: 'faculty',
  });
  out.push('lab 刚上线（公开）：');
  out.push(decision(publisher, 'edge-p', 'lab', 'public'));

  publisher.publishBatch({
    id: 'batch-lab-autumn',
    targets: [{ route: 'lab', visibility: 'faculty', ruleVersion: 'autumn' }],
  });
  publisher.applyVisibility('lab', 'faculty', 'autumn', 901);
  out.push('lab 收紧后、边缘尚未确认 autumn 规则（私有资源不得放行）：');
  for (const node of publisher.edges.keys()) {
    out.push(decision(publisher, node, 'lab', 'faculty'));
  }
  // 模拟旧公开缓存写入后两个边缘分别完成失效与加载的不同组合。
  publisher.objectStore.add({
    id: 'lab-page', route: 'lab', writerNode: 'edge-p', audience: 'public',
    ruleVersion: 'spring', cacheNamespace: 'shared-campus',
  });
  out.push('edge-q 先加载 autumn 但未失效旧对象（规则好了，缓存没清）：');
  publisher.applyLoad('edge-q', 'autumn', true, 902);
  out.push(decision(publisher, 'edge-q', 'lab', 'faculty'));
  out.push('edge-p 先失效旧对象但加载失败（缓存清了，规则没好）：');
  publisher.applyEviction('lab-page', 'edge-p', 903);
  publisher.applyLoad('edge-p', 'autumn', false, 904);
  out.push(decision(publisher, 'edge-p', 'lab', 'faculty'));
  out.push(JSON.stringify(publisher.batchStatus('batch-lab-autumn'), null, 2));
  out.push('两侧通道都补齐后：');
  publisher.applyEviction('lab-page', 'edge-q', 905);
  publisher.applyLoad('edge-p', 'autumn', true, 906);
  out.push(decision(publisher, 'edge-p', 'lab', 'faculty'));
  out.push(decision(publisher, 'edge-q', 'lab', 'faculty'));
  out.push(JSON.stringify(publisher.batchStatus('batch-lab-autumn'), null, 2));

  return out.join('\n');
}
