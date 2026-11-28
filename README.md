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

## 模型与不变量

- `src/model.mjs`：纯决策函数。规则版本按**发布顺序**比较新旧，不按字符串。
- `src/topology.mjs`：路由、边缘节点与共享缓存对象的状态投影。规则加载与缓存失效是两条独立通道，加载成功/失败、失效确认分别记录，互不推断。
- `src/publisher.mjs`：发布批次、目录改级、撤回再核实、暴露面查询与 WAF 观察研判。
- `src/edge-server.mjs` / `src/publisher-server.mjs`：零依赖 HTTP 入口。
- `src/runtime.mjs` / `src/cli.mjs` / `src/scenario.mjs`：运行时装配、命令入口与端到端演练。

判定规则（私有 = faculty，公开 = public）：

1. 私有资源在未确认所需规则版本的节点上一律不放行（`policy-unconfirmed-deny`）。单个节点宣布加载只代表它自己，同一路径上的用户仍可能经过未变更节点。
2. 私有资源在任何路径都不能命中旧公开缓存：共享缓存域内本节点尚未确认失效、且对象写入可见性与当前级别不一致时拦截（`stale-cache-block`，HTTP 409）。加载完成不等于失效完成，反之亦然。
3. WAF 观察不是授权。已授权身份被 block 研判为 `false-block`（规则误拦），未授权身份被 block 研判为 `unauthorized-block`；`inspect-error` 对私有资源 fail-closed，对公开浏览不断流；没有观察证据不构成拒绝理由。
4. 公开浏览保持可用：公开路由在旧规则节点上只带 `policy-unconfirmed` 告警继续服务；同批只收紧某条子路由时，其他公开视频继续共享缓存。
5. 撤回只回退规则版本，不恢复任何已失效对象、不改课程公开级别；撤回后按最新公开级别逐条路由重新核实，已收紧资料不会因退回旧规则重新公开，未达标节点进入待处置清单。

## 命令

- `npm test`：23 个单元/集成测试，覆盖上述全部不变量。
- `npm run demo`：端到端场景脚本，分阶段打印批次进度、逐入口暴露面、误拦研判、撤回再核实，以及新开课程再收紧的完整流程。
- `npm run replay`：回放全部事件并打印每条路由的终态暴露面。
- `npm run serve`：启动三个本地 HTTP 入口（默认 7100 发布者、7101 edge-p、7102 edge-q）。
  设 `REPLAY_UNTIL=6` 可停在撤回前的中间态（edge-p 已加载 summer，edge-q 加载失败且旧缓存未失效）。

### 发布者入口（:7100）

| 方法与路径 | 用途 |
| --- | --- |
| `POST /routes` | 新开课程/登记路由归属（与后续收紧共用同一入口） |
| `POST /batches` | 运营提交发布批次：逐路由声明公开级别与边缘规则版本 |
| `GET /batches/:id` | 批次进度，按节点分别给出 ruleState 与 cacheState |
| `POST /visibility` | 目录改级 |
| `GET /routes/:id/exposure` | 按路由查询实际暴露范围、受保护/待处置入口、两类身份各自能否服务 |
| `GET /routes/:id/observations` | WAF 观察的误拦/缺授权研判 |
| `GET /nodes/:id/pending` | 撤回后剩下的待处置节点与阻塞原因 |
| `GET /withdrawals` | 撤回再核实记录 |

### 边缘入口（:7101 / :7102）

| 方法与路径 | 用途 |
| --- | --- |
| `GET /access?host=&path=&audience=` | 值班员从该边缘实际访问模拟资源，返回判定、原因与模拟对象标识 |
| `POST /rules/load` | 边缘独立报送规则加载结果（失败不改变当前生效版本） |
| `POST /cache/evict` | 边缘独立报送缓存对象在本节点失效 |
| `POST /observations` | 边缘独立报送 WAF 观察（clean/block/inspect-error） |
| `POST /withdraw` | 发布撤回，按最新公开级别重新核实 |

所有资料与响应均为无敏感性的模拟对象；身份只以合成类别 `public`/`faculty` 表达，不携带真实凭据。
