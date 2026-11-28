#!/usr/bin/env node
// 演练命令入口：
//   node src/cli.mjs serve     启动发布者与各边缘 HTTP 入口
//   node src/cli.mjs replay    回放资料事件并打印每条路由的暴露面
//   node src/cli.mjs demo      端到端场景（含撤回再核实与新开课程）
import { createRuntime } from './runtime.mjs';
import { listen } from './http.mjs';
import { createPublisherServer } from './publisher-server.mjs';
import { createEdgeServer } from './edge-server.mjs';
import { runScenario } from './scenario.mjs';

const command = process.argv[2];

if (command === 'serve') {
  const basePort = Number(process.env.PORT ?? 7100);
  // REPLAY_UNTIL=6 可停在撤回前：edge-p 已加载 summer、edge-q 加载失败且旧缓存未失效。
  const untilAt = process.env.REPLAY_UNTIL ? Number(process.env.REPLAY_UNTIL) : undefined;
  const { publisher } = await createRuntime({ untilAt });
  const publisherServer = createPublisherServer(publisher);
  const publisherPort = await listen(publisherServer, basePort);
  console.log(`发布者入口  http://127.0.0.1:${publisherPort}`);

  const edgePorts = [];
  let index = 0;
  for (const nodeId of publisher.edges.keys()) {
    const server = createEdgeServer(publisher, nodeId);
    const port = await listen(server, basePort + 1 + index);
    edgePorts.push({ node: nodeId, port });
    console.log(`边缘入口 ${nodeId}  http://127.0.0.1:${port}`);
    index += 1;
  }
  console.log(JSON.stringify({ publisherPort, edgePorts }, null, 2));
} else if (command === 'replay') {
  const { publisher } = await createRuntime();
  for (const route of publisher.routes.values()) {
    console.log(JSON.stringify(publisher.routeExposure(route.id), null, 2));
  }
} else if (command === 'demo') {
  const report = await runScenario();
  console.log(report);
} else {
  console.error('用法: node src/cli.mjs <serve|replay|demo>');
  process.exit(1);
}
