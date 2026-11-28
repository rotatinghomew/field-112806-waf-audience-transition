# 教学入口的 WAF 策略切换与共享缓存保护

教学站点演练从两个虚拟边缘收集资源归属、WAF 观察和缓存确认。检测记录是分类后的合成元数据。

使用 Node.js 22.23.4。运行 `npm test` 检查资料，运行 `npm run data` 查看数据源及记录数。
`npm run data -- routes` 只输出这个来源的记录。

## 输入资料

每个来源使用 UTF-8 NDJSON，每行一个对象。id 为源内的记录或业务标识，是否可重复由来源定义决定。多来源记录按各自时间字段解释。

- `data/routes.ndjson`。可用字段为 `id host path visibility origin`。visibility 描述资源登记范围。host 与 path 组合区分路由。origin 是业务资源持有方。
- `data/nodes.ndjson`。可用字段为 `id hosts ruleVersion cacheNamespace`。cacheNamespace 表示共享缓存所属域，两个节点可能使用同一域。
- `data/observations.ndjson`。可用字段为 `id at node route audience ruleVersion classification`。classification 为 WAF 观察出的 clean、block 或 inspect-error。它不是访问授权。
- `data/cache.ndjson`。可用字段为 `id route node audience ruleVersion`。对象是一个可返回的模拟资料标识。audience 是对象写入时的可见性。
- `data/events.ndjson`。可用字段为 `id at kind subject value`。kind 表示目录改级、边缘规则确认、缓存对象失效确认或回撤申请。不同来源的确认单独到达。

`src/data.mjs` 提供按来源读取原始对象的入口，`data/format.json` 保存导出字段和引用的对应关系。
