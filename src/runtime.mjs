// 本地演练运行时：一个进程内同时拉起发布者入口与多个边缘入口（不同端口）。
// 边缘之间状态独立：规则加载、缓存失效、WAF 观察都挂在各自的 EdgeNode 上，
// 发布者只是把它们的独立报送聚合起来。

import { buildTopology } from './topology.mjs';
import { Publisher, replayFeedEvents, DRILL_BATCH, DRILL_VISIBILITY_PLAN } from './publisher.mjs';
import { readFeed, listFeeds } from './data.mjs';

export async function loadFeeds() {
  const names = await listFeeds();
  const feeds = Object.fromEntries(
    await Promise.all(names.map(async name => [name, await readFeed(name)]))
  );
  return feeds;
}

/** 构建包含五组资料的发布者，规则版本顺序按演练 spring -> summer。 */
export async function createRuntime({ replay = true, untilAt } = {}) {
  const feeds = await loadFeeds();
  const topology = buildTopology(feeds);
  const publisher = new Publisher(topology, ['spring', 'summer']);
  publisher.publishBatch(DRILL_BATCH);
  if (replay) {
    replayFeedEvents(publisher, feeds.events, DRILL_VISIBILITY_PLAN, untilAt);
  }
  return { feeds, publisher };
}
