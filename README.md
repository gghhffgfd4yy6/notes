# xbk-push

青龙线报抓取与推送工具：自动获取线报，按规则过滤、去重，再推送到你选择的通知渠道。

## 快速开始

### 1. 安装依赖

需要以下受支持的 Node.js 版本之一：**22.22.2 及以上的 22.x、24.15.0 及以上的 24.x，或 26.x 及以上**。

Node.js 23.x、25.x 和 24.0–24.14 不受 `re2` 原生模块支持。安装前可先检查：

```bash
node --version
```

```bash
npm ci --ignore-scripts
npm rebuild re2
```

`--ignore-scripts` 用于避免安装依赖时自动执行第三方生命周期脚本。随后单独运行 `npm rebuild re2`，只执行 re2 官方安装脚本：优先下载并校验预编译模块，失败时回退到 node-gyp 源码构建。若预编译包不可用且系统没有 Python 与 C/C++ 工具链，源码 fallback 会失败。

### 2. 设置通知渠道

复制配置模板：

```bash
cp push_config.local.js.example push_config.local.js
```

编辑 `push_config.local.js`，填入至少一个通知渠道的密钥。常用渠道包括：

- PushPlus
- Server酱
- Bark
- PushMe
- 企业微信机器人
- WxPusher
- 息知
- PushDeer
- Telegram

模板中已列出各渠道的配置名称和示例。没有使用的渠道可以保持注释。

> WxPusher 支持「点击通知直达」：推送时带上原文链接（`WX_pusher_clickUrl` = `detail`（默认，点通知打开线报原文页）/`deal`（正文第一条商品/活动外链）/`off`），在 App 里把「我的 → 通用 → 通知点击设置」设为「原文链接」后，点通知可直接打开对应页面。`detail` 只在末尾「原文链接」段内取链接，`[文字](url)` 与裸 `https://…` 两种写法都认；该段没有可用链接时不带链接（不会退回正文外链）。

> `push_config.local.js` 含有密钥，已被忽略，不要提交到 Git 或发给别人。

### 3. 运行

```bash
node qinglong/xbk_push.js
```

程序会持续运行并按默认间隔抓取、过滤和推送。

**同一缓存目录同一时刻只会真的跑一轮（v3.421，v3.437 加强告警）**：`node qinglong/xbk_push.js`、`node xbk_function_v3.js`、网页控制台拉起的子进程共用一把 run 级锁，后到的那个不抓取、不推送、也不写缓存/日志/日报，只打印一行 `已有运行在跑（pid=…, started=…），本轮跳过`，并按正常一轮收尾（退出码 0；常驻模式不累计失败、不叠加退避、不停机）。看到这行说明另一个入口正在跑，不是故障。上一轮被 `kill -9` 或崩溃留下的锁会在下次启动时**自动接管**（锁里记了 pid 与进程启动时刻，pid 被系统复用、甚至持有者变成僵尸进程都能识别），不需要人工删文件；只有「判断不出持有者」的情形（锁内容被改写、锁路径被换成目录/管道/符号链接、文件超大）才会一直拒绝，v3.437 起这种情形**响亮失败**并告警（见下一条），不再伪装成「另一轮在跑」静默跳过。控制台的「第二个手动触发返回 409」是另一层锁，行为未变。注意：这把锁只能串行化**运行新代码的入口**——升级前就在跑的旧版本常驻进程不取 `run.lock`、无法被识别，升级到 v3.421+ 后必须重启，见「青龙使用」的升级提示。

**锁「判断不出持有者」时的处置（v3.437 起）**：程序会打印 `⚠️ run 锁内容不可判定（<原因>）：…请检查并删除 <路径>（不修好会持续零推送）` 并以**非零退出码**结束（常驻任务停机等重启，不会每轮假装跑完）。先看告警**括号里的原因**（如 `……（frame_invalid）`，括号里就是错误对象的 `lockIssue`，见 `SYSTEM_CONTRACT.md`），再按两条对号入座（主锁文案是 `run 锁内容不可判定`，哨兵文案多一个「接管哨兵」字样）：

- `RUN_LOCK_UNREADABLE` —— 问题在 `<缓存目录>/run.lock`。确认当前没有任何入口在跑（`ps` 里没有 `node qinglong/xbk_push.js` / `node xbk_function_v3.js`）后，直接删掉这个 `run.lock` 即可，下一轮会重建。
- `RUN_LOCK_SENTINEL_UNREADABLE` —— 问题在 `<缓存目录>/run.lock.takeover`（接管陈旧锁时用的哨兵文件）。**删 `run.lock` 无效**：挡路的是哨兵，删主锁不会有任何变化。同样先确认没有入口在跑，再删掉 `run.lock.takeover`（必要时连 `run.lock` 一起删）。
- 两条都属于「人工修一次就好」的永久失败：程序不会自愈，也不会写坏你的判重缓存（失败轮不写缓存/日志/状态，锁文件内容也一个字都不改）。若反复出现，说明有外部程序在该目录里写同名文件（备份工具、同步盘、另一份部署），先排除它再加锁。

## 青龙使用

依赖安装和升级只在首次部署或更新版本时执行，不要放进每次定时调度的任务脚本：

```bash
cd /项目目录
npm ci --omit=dev --ignore-scripts
npm rebuild re2
```

**升级提示（v3.421+ 必须重启常驻任务）**：run 级锁的锁帧里只有 `pid`/`startedAt`/`token`/`startTicks`，**没有版本或协议字段**；升级前就在运行的常驻进程仍在内存里跑旧代码、完全不取 `run.lock`，新入口无法识别它。因此升级到带 run 级锁的版本（v3.421 及以后）后，**必须重启青龙中的常驻任务**（以及任何其它长驻入口，如 systemd 服务或手工启动的 `node qinglong/xbk_push.js`）——只执行上面的 `npm ci`/`npm rebuild` 不会重启已运行的进程，否则旧进程会在同一缓存目录上与新入口并发双跑、重复推送。

执行 `--check` 前，必须先配置至少一个完整通知渠道。使用本地配置时编辑项目根目录的 `push_config.local.js`；使用青龙环境变量时，先创建一个暂不启用的青龙任务（或先不配置定时），填入渠道变量，并暂时使用以下检查命令：

```bash
cd /项目目录
node qinglong/xbk_push.js --check
```

手动运行该任务并确认检查通过后，把任务命令改为常驻启动，再启用任务：

```bash
cd /项目目录
node qinglong/xbk_push.js
```

该入口会持续运行，青龙中只应保持一个实例，不要再用其他定时任务重复启动。各渠道的环境变量名称请参考 `push_config.local.js.example`。

配置至少一个完整通知渠道后，可先运行环境检查：

```bash
node qinglong/xbk_push.js --check
```

`--check` 只检查 Node.js、依赖和配置，不会抓取或推送。其中「缓存目录」一项打印实际生效目录；`Config.cache.dir` 未通过「项目根内 + 不跟随根外符号链接」检查而回退时，会同时点名被拒绝的配置值和实际回退目录（`push.json` 判重主存、`run.log`、`filter.hash` 都写在回退目录）。

## 常用操作

### 查看运行状态

```bash
node qinglong/xbk_push.js --status
```

可查看最近运行、日报、通知渠道健康状态和过滤情况。它只读状态文件，不会抓取或推送。

### 试运行

```bash
node qinglong/xbk_push.js --dry-run
```

试运行会抓取并处理数据，但不会发送通知，也不会写入成功去重记录。

### 只运行一次

```bash
npm start
```

`npm start` 只执行一轮，适合手动测试；需要持续运行请使用上面的 `node qinglong/xbk_push.js`。

### 通知自检

```bash
node xbk_function_v3.js --notify-test
```

向全部已配置渠道各发一条固定测试消息（标题「xbk-push 通知自检」，正文含版本号、上海时间与主机名），改完 `push_config` 后不用等真实线报即可验证渠道通不通。发送成功（至少一个渠道送达）退出码 0，全失败/无渠道/超时退出码 1；失败原因已脱敏（不泄露密钥）。注意：

- `--notify-test` 只支持直跑入口 `node xbk_function_v3.js --notify-test`；**不要**经 `qinglong/xbk_push.js` 传该参数——它不在青龙入口白名单内，会被当作未知参数告警并进入常驻真实抓取模式。
- 与 `--dry-run` 互斥：同时传两个参数会报错拒绝（退出码 1）。
- 自检消息内容固定（不抓一言、不抓线报），不写缓存、不写运行日志。

### 调整轮询间隔

常驻入口默认每 10 秒检查一次。需要调整时设置毫秒数，例如每 30 秒检查一次：

```bash
XBK_INTERVAL_MS=30000 node qinglong/xbk_push.js
```

## 自定义推送模板

`Config.template.title` / `Config.template.content` 里可以混写占位符（写成 `{标题}` 这样的花括号形式），未在模板中出现的占位符不会参与计算。默认 `content` 是「HTML 正文 + 复制正文按钮」（`<copy data-clipboard-text="{纯文本内容}">复制正文</copy>`，按钮只负责复制正文、不跳转；正文与「原文链接」段之间只留两个 `<br>`，不再用 `&nbsp;` 撑间距；纯图片帖没有正文可复制，这个空按钮会被整段删掉，不会出现点了没反应的死按钮）。

| 占位符 | 含义 |
| --- | --- |
| `{标题}` / `{内容}` | 线报标题 / 原文字段（纯文本） |
| `{Html内容}` / `{Markdown内容}` | 详情页正文（`content_html`）：前者按 HTML 清洗后原样输出（会追加「原文链接」一段），后者转成 Markdown |
| `{链接}` | 原文绝对链接，**Markdown 安全化**：含空格/括号时用 `<>` 包裹（只适合放进 Markdown 正文，放进 HTML 属性会破坏标签） |
| `{链接原文}` | 原文绝对链接，**原样输出（HTML 属性转义后）**：供 HTML 属性使用，如 `data-clipboard-text="{链接原文}"`；URL 为空或危险协议（`javascript:` 等）时输出空串 |
| `{纯文本内容}` | 详情页正文的**纯文本**：按行裁掉末尾「原文链接：…」段（推送出口自己追加的尾巴，不属于正文）、去掉图片、把 Markdown 链接降级成「文本 URL」、去 `**` 与行首 `#`，ASCII 双引号规范为单引号（不能转 `&quot;`：推送出口会递归解码实体，`&quot;` 最终还原成裸引号把属性截断），再把 `&` `<` `>` 转成实体、换行编码成 `&#10;`——**正文纯文本，供 HTML 属性/复制按钮使用**，如 `data-clipboard-text="{纯文本内容}"`；`content_html` 缺失时回退 `content` |
| `{分类名}` / `{类目}` | 分类名（两者同源） |
| `{分类ID}` | 分类 ID |
| `{日期}` / `{时间}` | 帖子日期（`YYYY-MM-DD`）/ 时分（UTC 口径，与部署时区无关） |
| `{楼主}` | 楼主/作者 |
| `{价格}` / `{商城}` / `{品牌}` | 价格 / 商城名 / 品牌 |
| `{图片}` | 图片地址（危险协议时为空） |

## 配置过滤规则

主要配置在 `xbk_function_v3.js` 顶部的 `Config` 中，常用部分如下：

```js
filter: {
  pingbifenlei: '大类:食品饮料', // 过滤分类：旧三段串如 食品|数码；新大类/细类另起一行写 大类:食品饮料 或 细类:乳品乳饮，一行一条
  pingbibiaoti: '京东|拼多多', // 过滤标题（同样支持一行一个，多行取并集）
  pingbilouzhu: '广告号',     // 过滤发布人
  pingbitime: '5'             // 时间范围
}
```

控制台保存时会自动去掉重复行（首尾空格或大小写不同的算同一条），落盘的就是去重后的列表。

分类屏蔽按「旧三段串」判定：源站 2026-12-03 起 `catename` 变成「频道-顶层-商城」的新串（顶层是 `食品饮料`/`美妆个护` 这类合并大类），旧串在 `catename_legacy`；`pingbifenlei` 优先匹配后者，字段缺失时回落 `catename`（旧源行为不变）。因此 `饮料` 只挡旧分类为「饮料」的条目，不会命中整个「食品饮料」。需要按新大类/细类判定时用行级限定词：`大类:食品饮料` 匹配 `cate_names`，`细类:乳品乳饮` 匹配 `subcate_names`；前缀后的冒号半角 `:` 与全角 `：` 等价，但只写前缀不给值（如单独一行 `细类：`）不算限定词行，按普通行逐字保留——这类行不会命中任何分类（等同无效行），要生效需补上分类值。不带前缀的行行为不变。

不需要的规则留空即可。修改配置后重新启动程序。

### 覆盖文件（v3.310，推荐用控制台改）

上面的 `Config.filter` 是**代码默认层**。运行时可被缓存目录里的覆盖文件 `<缓存目录>/filter-rules.json` 逐字段覆盖（默认 `<项目根>/xianbaoku_cache/filter-rules.json`，权限 0600，内容为 `schema:1` + `revision` + 11 个过滤字段的纯 JSON，可选顶层 `ttl` 记录临时屏蔽词，见下条）：

- **缺字段 = 用代码默认**（不是置空）；显式写 `""` 才表示「这条规则明确清空」。文件不存在时完全按代码默认运行，不会自动生成。
- **每轮探测签名**：`App.run` 每轮开头只探测覆盖文件签名（`dev/ino/size/mtimeNs/ctimeNs`），签名不变就复用同一进程上一轮的那份生效规则（不读盘、不深校验、不重编译）；每 60 轮（约 5 分钟）按内容 sha256 兜底复核一次，控制台保存的原子替换会改 inode（签名必变）、下一轮立即生效；正在跑的一轮不换规则，新进程（如控制台每 5 秒 spawn 的单轮）没有上一轮、首轮必读。每轮校准 `filter-rules.applied.json` 快照（revision/source/hash/appliedAt/lastGoodUsed，以及 `ttlStats {entries,active,expired}` 与存在未到期 TTL 时的 `nextExpiryAt`；规则内容与磁盘上的快照完全一致时不重写、保留原 `appliedAt`（v3.411；TTL 记录变化也算内容变化）；`lastGoodUsed=true` 表示本轮沿用了 LKG，控制台只认这份运行侧快照）供控制台显示「已生效」；TTL 条目到期时 `loadFilterRulesCached` 以 `nextExpiryMs` 强制重载，不依赖文件签名变化。
- **推荐走控制台「过滤规则」页**：保存时做五道校验（字段白名单/长度 → 行语法 → RE2 与嵌套量词 → 编译对账 → 整份字节预算 ≤ 本机 `totalBytes − 32`），非法规则直接 400 拒绝、不落盘；第五道只约束**保存入参**：已落盘且读得回（≤ 读硬顶 `readMaxBytes`）的合法文件不会被判损坏（读路径不再重算这一步）；手改文件没有这层保护，写坏后按下面的降级处理。另有一道**条目闸**（v3.524，v3.527 起交替数按字段分档）：`###` 多行规则全份 >2000 行 / 单字段 >1000 行 / 单字段未转义 `|` >1000 个（主字段 `pingbibiaoti`、`pingbineirong` 为 >5000 个）直接 400 `too_many_lines`（文案给实际行数与上限；只约束保存入参，非 `###` 字段仍按单字段字符上限判）。主字段放 5,000 是因为简单模式下分支数 = 行数 + `|` 数（v3.529 起运行期按 ≤600 分支切块匹配、命中即短路，闸门仍按整字段计），线上银行城市规则单行就有 713 个分支、字段合计 1,057 个——1,000 档会把一份已在跑的合法配置锁在保存之外（控制台任何保存都被 400 拒回）。注意第三道 RE2 校验有例外：**只含天数的 `pingbitime` 规则（不带分类正则）不需要 RE2**——运行期用 `Number` 解析天数，缺 `re2` 时仍能校验/保存；`分类###天数` 的分类段与其它正则字段照旧要求 RE2（缺失时 503 `engine_unavailable`、不落盘）。v3.535 起第三道对简单模式字段改按运行期同一套 ≤600 分支切块**逐块**校验：能切成多块即视同整段有效，不再为校验而构造整条 RE2（4k 分支的整段正则既不进 `_userReCache`、也不再影响保存成败）；判定语义与整段编译逐条一致，契约见 `SYSTEM_CONTRACT.md`。
- **损坏降级**：文件解析失败/不可读/超限/非普通文件时优先沿用 **last-known-good**——先读进程内缓存，再读持久 LKG `<缓存目录>/filter-rules.lastgood.json`（0600，`{schema,revision,hash,override,ttl?}`；只在成功加载合法覆盖文件时原子写入，`override` 只含覆盖文件里实际存在的字段原文，无 TTL 时省略 `ttl` 键，读取时按覆盖文件同口径复验并校验内容哈希），两者都没有才回退代码默认。`filter-rules.applied.json` **不能**当 LKG（它每轮无条件覆盖，连降级轮也写）。**删掉正式覆盖文件时 LKG 一并删除**（保住「删文件 = 恢复默认」，之后出现的畸形文件不得复活旧规则）；控制台读取面零写盘，LKG 的写入与作废都由运行侧完成。所有读取走 `O_NONBLOCK` + 普通文件校验，FIFO/目录等非普通文件立即判「不可读」而不是阻塞整轮。降级轮**不清 `_f`、不推进 `filter.hash`**，所以不会把历史被过滤条目重评补推，也不会放宽规则，并在 `console.warn`、`run.log` WARN 与控制台红条三处告警。LKG 的读上限是**覆盖文件上限 + 包装预算**（1024 字节；另加 TTL 包装预算 1024 字节；LKG 相对覆盖文件的包装实测 +76：`hash` 字段 74 + 键名差 2），写入侧用同一常量预检、超限不落盘并 `console.warn`——否则贴上限的合法覆盖文件会写出「写成功但读不回」的 LKG，新进程静默回代码默认。控制台「覆盖文件损坏」红条按运行侧 `applied.json` 的 `lastGoodUsed` 分两种口径：**沿用上次合法规则**（点名持久 LKG 与 revision，规则没变但要尽快修）/ **已回退代码默认**（规则可能与上次合法版本不同，最危险）；运行侧还没遇到降级时不得声称「已降级」，文案必须点名持久 LKG 文件路径（不得再写「先进程内缓存、首次加载即坏才回退默认」那套旧机制）。
- **回滚/恢复默认**：控制台保存前自动备份 `filter-rules.bak.<revision>.json`（保留最近 3 代），可回滚到任一备份，或恢复代码默认（写空覆盖文件 `filter:{}`，`revision+1`，**不删文件**——删文件会让 revision 归零、备份列表消失）。两者都以 `revision+1` 写入，审计链保持线性；回滚请求必须带页面加载时的 `baseRevision`（不一致返回 409 `revision_mismatch`，防止陈旧页面覆盖新版本）。审计在 `filter-rules.audit.ndjson`（append-only，只记动作/字段名/revision 与 hash，不记规则正文；TTL 到期清理记 `action:'ttl_expire'`、`actor:'system'`、`changedFields:[]`），并发写用 `filter-rules.lock` 串行化。
- **上限是动态预算（v3.525 / F3，v3.526 / F4 抬到 1 MiB）**：单字段/整份/请求体上限不再是写死的 256 KiB / 16000——启动时按本机可用内存（`/proc/meminfo` 的 MemAvailable 与自身 cgroup 的 `memory.max − memory.current`）和缓存目录可用磁盘探测一次，算成 `totalBytes`（默认 softCap **1 MiB** ⇒ 整份 1 MiB、两个主字段各 **160,000 字符**、其余 1000/2048；主字段另有硬顶 `FILTER_MAIN_CHARS_MAX = 160,000`，抬 softCap 也不会再涨）并**钉住整个进程生命周期**（保存时绝不重算：MemAvailable 4 分钟能摆动 18%，重算会让同一份规则时而能存、时而不能存）。console 与 worker 通过 `<缓存目录>/filter-capacity.json`（0600，`schema` 换代即重算）共读同一份，不一致以文件为准并告警；`XBK_FILTER_SOFT_CAP_BYTES=<整数>` 可显式覆盖（夹 256 KiB–8 MiB、向下 4096 对齐，非法值回落默认并告警）；探测失败一律回落 256 KiB / 16,000 字符并标 `degraded`，**绝不回落成无限**。`GET /api/config/filter?view=merged` 的 `limits` 会把这些值（含 `source`/`degraded`）下发给控制台，页面上的「已用 / 上限」与 413 文案都按它显示（这两处不写死数字）；「字段较大 → 只读分页预览」的阈值**不在 `limits` 里**——它是前端写死的常量 `FILTER_FIELD_PAGED_CHARS = 100 * 1024`（100 KiB 档 = 102,400 码元，按 `String.length` 计，严格大于才分页；每页 2000 行），不随 softCap / 机器预算漂移。
- **写放大与容量前置（v3.524）**：LKG 内容（revision + override 字段原文）哈希与磁盘上一致且文件仍是 0600 时**不重写**（旧实现每轮约 5 s 重写一次 ≈ 1.4 GB/天写放大）；保存前的 `/preview` 补推试算最多扫 200 ms 或 200 条 `_f`（先到者，响应带 `budgetMs`/`cappedBy`，`capped:true` 时计数只是下界）；**v3.534 起写盘瘦身让 `_f` 不再带正文**，扫描窗口内出现任一条无正文记录时端点改回 `available:false` + `code:'bodies_unavailable'`（`scanned`/`reEvalCount` 为 `null`、`atLeast:false`、`samples:[]`，`capped`/`cappedBy` 归零，仍带 `budgetMs`/`cacheStatus`，并附 `noBody` 条数），不再给确定性补推数；覆盖文件超过读硬顶 `readMaxBytes` 读不回来时保存直接 500 `rollback_read_failed` 且原文件一个字节不动（旧实现会在审计失败回滚时把它 unlink 掉）。
- **临时屏蔽词（TTL）**：覆盖文件可选顶层 `ttl: {schema:1, entries:[{field,line,createdAt,expiresAt}]}`（无条目不写键，旧文件行为逐字不变）；`field` 必须是 11 个规则字段之一；`line` 单行、去首尾空白后非空、长度 ≤2000、无控制字符/换行/`<br>`；最多 500 条；新写入/改写的 `expiresAt` 距服务器当前时间必须在 `[1h, 365d]`（与上一代完全一致的旧条目豁免窗口/永久冲突检查）；同字段同词（trim+小写）已有永久行返回 `ttl_line_already_permanent`，新条目对应行必须同时出现在提交的 `filter` 里（`ttl_line_missing`），重复键拒绝；重复添加同一键按 max 延长 `expiresAt`（不清 `createdAt`、不缩短）。生效过滤规则按 `now` 剔除已过期条目对应的行；`filterForHash` 剔除**全部** TTL 管理行，因此 TTL 到期/物理清理不改变 `filter.hash`、不清 `_f`、不重评也不补推历史，只影响之后的新条目；`loadFilterRulesCached` 在 `now >= nextExpiryMs` 时强制重载（绕过文件签名复用，`counters.expiredReloads` 递增）；TTL 序列化字节计入保存闸门 5 的整份字节预算。
- **TTL 接口与持久化**：`GET /api/config/filter` 返回 `ttl {entries, serverNow}`（`entries` 原样含过期未清理记录，`serverNow` 每拍变化但不参与 ETag，304 仍可用；`filter` 生效值已剔除过期行）；`POST /api/config/filter` 的 `ttl` 显式整份原子替换，省略则继承当前 `ttl` 并按当前时间 reconcile（到期行/记录、孤儿记录删除），保存响应回带 `ttl {entries,serverNow}`，`ttl_*` 校验错误带 `field:'ttl'`；`/api/config/filter/validate`、`/preview` 同样接受 `ttl` 候选（过期行剔除后再校验/试算）；`GET/POST /api/config/filter/draft` 的草稿可选 `ttl`：GET 返回 `draft.ttl`（无 `ttl` 键为 `null`；有键但 `entries` 为空/全被 reconcile 掉时为 `{schema:1,entries:[]}`；非法 ttl 视为无草稿），POST 省略则清旧草稿 ttl，两者都按「当前生效覆盖规则 + 草稿 dirty patch」合并后的草稿生效规则 reconcile（只改一个字段不丢其它字段的 TTL 记录），响应带 `ttl`；备份导出/导入与 `/api/config/filter/restore` 都携带 `ttl`（导入/回滚用 `trustedTtl` 只验结构并当场丢弃过期条目，旧包无 `ttl` 会清空当前 `ttl`，恢复默认清空 `ttl`）；LKG 可带 `ttl`（只在有 TTL 条目时附加到 `lastGoodHash`；读上限再加 `FILTER_TTL_WRAPPER_BYTES = 1024`），applied 快照新增 `ttlStats {entries,active,expired}` 与存在未到期条目时的 `nextExpiryAt`。
- **TTL 到期清理 sweep**：控制台启动立即执行一次 + `setTimeout` 自续（最迟 60s，有更近 `nextExpiryMs` 按到期时间提前唤醒）；锁外先探（有效草稿/损坏/无 TTL/无需处理时不动锁），取 `filter-rules.lock` 后锁内重读重算；同一时刻到期的多条合并为一次提交（`revision+1`、写上一代备份、审计 `action:'ttl_expire', actor:'system', changedFields:[]`，审计写失败整体回滚不半删）；孤儿记录只删记录不改行；保留 `<br>`/CRLF 等原分隔符；跳过原因 `draft`/`corrupt`/`no_ttl`/`none_due`/`lock_busy`/`audit_full`/`error`/`running`；非 `none_due`/`no_ttl` 的跳过/失败从 5s 起指数退避、封顶 60s，正常一轮后清零，绝不因 `expired>0` 固定 100ms 自旋。
- **临时屏蔽词控制台 UI**：过滤规则页「临时屏蔽词（TTL）」区支持 11 个字段多选（「适用字段」下方默认显示「屏蔽标题、屏蔽内容」，单选时只显示该项名称）、词/正则单行输入（中文输入法 composing 回车不提交）、有效期 pill `1 天/7 天/30 天/自定义`（默认 30 天；自定义填天数或北京时间日期并显示换算后的绝对到期）；「添加并保存」即走 `POST /api/config/filter`（带 `filter+ttl+baseRevision`，校验错误沿用现有错误条；永久行冲突、重复临时取 max 提示）；列表按 pattern+到期合并显示字段徽标、剩余天数（以响应 `serverNow` 为锚点、按本地流逝外推，不信任浏览器时钟；304 沿用锚点继续外推）与绝对到期时间，过期未清理显示「已过期·不生效」；操作含续期 `+1/+7/+30/自定义`（取 max 不缩短）、转永久（只删 ttl 记录保留行）、立即删除（删行+删记录，先走 `/preview` 提示可能放出的历史条数并写明不补推历史/不改变过滤指纹）；存在未保存规则草稿时提示先保存或放弃；按钮 busy 防双击，移动端卡片行按钮 ≥44px。

## 常用环境变量

| 变量 | 作用 |
|---|---|
| `XBK_INTERVAL_MS` | 抓取间隔，单位为毫秒，默认 `10000` |
| `XBK_CONDITIONAL_FETCH=0` | 关闭 `push.json` 的条件请求（默认开启）：默认每轮带 `If-None-Match` / `If-Modified-Since`，服务端回 304（内容未修改）时本轮整轮跳过——不解析、不去重、不写缓存、不推送、**也不预热 DNS/TLS（0 条连接，S6 之后预热等抓取结果出来才发）**，只在 `run.log` 留一行 `reused=1`；设为 `0` 后不带条件头、不认 304，行为与旧版逐字一致（只认字符串 `0`，其它值都算开启）。验证码只存进程内存，重启或换 `push.json` 地址后自然回到全量首拉。**只有「本轮确实带了条件头 + 本地有内容副本 + 没有上一轮留下的待办」时的 304 才算「内容未修改」**：上一轮有推送失败 / 被截断 / 摄入早退 / 取数后抛错 ⇒ 下一轮强制不带条件头全量拉（否则那批没推完的消息要等内容真变了才会重推）；护栏重拉仍是 304 ⇒ 按协议异常处理（`WARN` + 告警 + 下一轮强制全量），绝不静默跳过。**过滤规则指纹变化同样不许跳过**：进程内的验证码记着它是哪份规则下拿到的，`filter.hash` 一变，本轮就不带条件头全量拉（否则 304 早退会跳过 ingest 里的 `_f` 重新评估，改宽规则后该补推的条目要等上游内容变化才重推）；规则稳定后自动恢复条件请求 |
| `XBK_CONDITIONAL_FULL_FETCH_ROUNDS` | 条件请求的周期兜底轮数，默认 `360`：连续 N 轮走条件请求（304 也算）后强制一次不带条件头的全量拉，兜住「上游永远 304 / 验证码失效但内容在变」。正整数；`0`、负数、小数、文本一律告警并回落默认 |
| `XBK_CONDITIONAL_FULL_FETCH_MS` | 同上，按毫秒计的兜底窗口，默认 `1800000`（30 分钟）。与轮数阈值**任一先到**即触发；正整数，非法值告警并回落默认 |
| `XBK_DRY_RUN=1` | 对常驻和单轮入口都生效：不发送通知、不写入成功缓存，**也不改写判重缓存/过滤规则 hash**（诊断只读：连「规则变更 ⇒ 清过滤写入标记」都跳过，跑一次预演不会消费掉规则变更；也不保存条件请求的验证码与内容副本——下一真轮必须自己全量拉一次，否则会带着预演看到的那版 ETag 拿到 304，把预演看到的那批消息整轮跳过）；常驻入口持续运行，`npm start` 只执行一轮 |
| `XBK_CACHE_DIR` | 缓存目录覆盖（`--status`、控制台与常驻/单轮运行共用），必须是绝对路径，相对路径告警后忽略。已部署实例不要修改：`push.json` 判重主存随目录迁移、旧记录不自动搬家，会导致重复推送 |
| `XBK_CONSOLE_TOKEN` | 网页控制台访问令牌（≥16 字符；未设置则控制台拒绝启动） |
| `XBK_CONSOLE_PORT` | 网页控制台端口，默认 `7777`（设 `0` 则绑定随机可用端口；非 0–65535 整数拒绝启动） |
| `XBK_CONSOLE_HOST` | 网页控制台绑定地址，默认 `127.0.0.1` |
| `XBK_RUN_WORKER=0` | 关闭控制台的常驻运行进程，退回「每轮起一个子进程」的旧路径（排障/对照用；默认开启）。常驻进程崩溃会自动重启，连续 3 次起不来时也会自动退回一次性 spawn |
| `XBK_AUTO_INSTALL_DEPS=1` | 应急选项：青龙常驻入口运行时联网安装和构建缺失依赖；默认关闭，优先在部署阶段完成依赖初始化 |
| `XBK_DNS_MAX_INFLIGHT` | DNS **软**性全局在飞上限，默认 `32`：进程内「已交给解析器、回调还没到」的 lookup 达到该数时，新建底层查询立即以 `EAI_AGAIN` 失败（可重试、不新建底层查询）；同 key 仍有等待项（`dnsPending` 记录未摘除）时，新调用不走这道闸而是合流到既有等待项（仅受等待队列上限 `DNS_PENDING_MAX_WAITERS` = 64 约束）；等待项全部超时后记录被摘除、底层查询仍在飞，重试会重新过闸（同 key 另有写死的 2 条上限，正是给这条接班查询留的）。调高只放宽恢复探测的节流，不改变真实并发硬顶 |
| `XBK_DNS_MAX_INFLIGHT_AGE_MS` | 软性在飞条目的单条最长存活时间，默认 `60000`（60s）：过龄条目在过闸时逐条退役、**只归还软名额**（坏解析器永不回调时该主机仍能重新发起探测），真实名额不随之释放；退役只动记账，不改那条底层查询的回调语义 |
| `XBK_DNS_MAX_REAL_INFLIGHT` | **真实**在飞 `getaddrinfo` 硬顶，默认 `64`：只由底层回调到达或 `startInflightLookup` 同步抛错释放，超限时新建底层查询立即 `EAI_AGAIN`（可重试、不静默丢回调；同 key 仍有等待项的调用合流到等待项、不走这道闸（等待项全部超时后重试会重新过闸，并受同 key 2 条上限约束））。它兜的是未完成的查询队列，必须远高于软全局上限 32：调低会同步压低真实并发上限（达到该数后任何主机的新建查询都立即 `EAI_AGAIN`），压到软全局上限 32 之下还会让软名额永远用不满、同 key 的接班查询无处安放 |
| `PUSH_PLUS_TOKEN` | PushPlus Token，可代替本地配置 |
| `PUSH_KEY` | Server酱 Key，可代替本地配置 |
| `BARK_PUSH` | Bark 地址，可代替本地配置 |
| `TG_BOT_TOKEN` / `TG_USER_ID` | Telegram Bot 配置 |

更多通知渠道配置请直接参考 `push_config.local.js.example`。

## 常用命令

```bash
npm start                         # 启动程序
node qinglong/xbk_push.js --check # 检查环境
node qinglong/xbk_push.js --status # 查看状态
node qinglong/xbk_push.js --dry-run # 试运行
node xbk_function_v3.js --notify-test # 通知自检（真实发送一条测试消息到全部已配置渠道）
npm run lint                      # 检查代码格式
npm test                          # 运行测试
npm run console                   # 启动网页控制台（需先设置 XBK_CONSOLE_TOKEN）
```

青龙入口目前只支持 `--check`、`--status` 和 `--dry-run`。其他参数会被忽略并发出警告；不要把 `--help` 或拼写错误的参数当作安全检查命令。`--notify-test` 通知自检走直跑入口 `node xbk_function_v3.js --notify-test`（见「常用操作 → 通知自检」），不在此白名单内。

### 变异测试（超时治理）

变异测试只在 CI 跑（`.github/workflows/mutation.yml`，本机入口 fail-closed）。触发面只有三种：**main 上改动本工作流的 push、手动 dispatch、每日两次定时（UTC 16:17 主跑 / 04:17 补偿）**；不接 `pull_request`——PR 分支照常跑 `test.yml` 的完整门禁，变异本体不占评审时间。单次等待上限按段下发：`console-part1..13` 是 **60s**，其余 31 段 **300s**——取值写进矩阵的 `timeout_ms`，再由「变异测试」步骤用 CLI `--timeoutMS` 覆盖配置文件的 300000ms（只改等待上限，不进缓存身份，合并后不需要一次性全量重跑）。

- 段耗时的头号来源不是「变异体真的跑不动」，而是**测试进程收尾泄漏**：`test_console.js` 的 server 在 `listen` 时登记、`finally` 里统一收割，每条用例再挂一层看门狗——断言提前失败也不会留下监听句柄把事件循环钉住。否则进程打印完汇总照样不退出，tap-runner 只能等满上限才杀，一段白等几小时。
- TAP 档**每个测试文件子进程**另有一层看门狗（`XBK_TAP_FILE_TIMEOUT_MS` 按段注入：`console-part1..13` 300s、其余 TAP 段 600s；`scripts/tap-shim.js` 的 Worker 线程实现）：同步死循环变异体让主线程事件循环回不来，Worker 到点写 `not ok` 再 SIGKILL。SIGKILL 不触发 hook 的 exit 钩子，所以它还**先补写** `stryker-output-<pid>.json`（dry run 带空 `mutantCoverage`，设了 `STRYKER_HIT_LIMIT` 时带 `hitLimit`+`hitCount:0`），否则真 tap-runner 的 `runFile()` 读它会 ENOENT ⇒ 整段 RuntimeError，而不是「该变异体被 Killed」。阈值依据：CI dry run 日志实测「Ran 48 tests … net 218.7s」是串行 48 个文件的总耗时，`test_console.js` 422 用例本机实测 84–86s；旧 90s 会误杀正常套件（240s 只比串行总耗时高 1.1×，是已废弃的历史中间值）。300s/600s 均远高于**单文件**实测（约 3.5× / 7×），用于及时截住内存炸弹/真挂死。注意 TAP perTest 下 netTime 是**覆盖集各测试文件耗时之和**，Stryker 有效上限 ≈ netTime×1.5+timeoutMS（console 覆盖集 ≈129.6s ⇒ ≈254s；utils 23 文件 ≈248s ⇒ ≈672s）⇒ 多文件聚合时看门狗**可能先于** Stryker 有效超时触发；此时该变异体记 Killed，守卫的 timeout-stats 按看门狗标记（`TAP file timeout after` / `TAP file memory limit reached`）归入「真挂死」。**残余风险（已登记）**：① 看门狗先于 Stryker 触发时，若单个测试文件在 600s 后才完成且本可通过，该变异体会被记成 **Killed** 而非 Timeout（更不是 Survived）⇒ 分数**虚高**（原本应存活却被算作已检出）；utils 等覆盖集 ≈672s 的段尤其暴露，分数只能当上界读，不能因「Killed/Timeout 都计入 detected」就宣称口径不变；② 看门狗只杀直接 pid、不杀后代——tap-runner 未 setsid，子进程与 runner 同进程组，不能 `kill(-pgid)`。
- TAP 档看门狗还盯**内存线**（`scripts/tap-shim.js` 的 Worker 每 50ms 读 `process.memoryUsage.rss()`，越过 `heap_size_limit − max(128MiB, 30%)` 就按同一路径写 `not ok 1 - <file> # TAP file memory limit reached (rss NMB > MMB)`、补写 `stryker-output-<pid>.json` 再 SIGKILL）：死循环变异体若边循环边分配（如线性扫描表/`out += slice` 不前进），V8 会先于 600s 时间线撞堆上限并 `FATAL ERROR: ... JavaScript heap out of memory`（SIGABRT、不跑 exit 钩子、无 TAP 点）⇒ tap-runner 记 `Tap process exited with code null` ⇒ 整段多出 RuntimeError 被守卫判红（一次手动冷跑：formatter 4 / failure-policy 1 / sendnotify-part2 2 个即此，**不是** 600s 看门狗触发）。阈值依据（本机实测 heap_size_limit 624MB：最重 test_filter.js 峰值 RSS 308MB、test_console.js 279MB；CI `--max-old-space-size=768` 下阈值 ≈605MB（app 段 512MB 下 ≈426MB），正常套件约 300–500MB（test_app_unit 实测 190MB））。**残余风险**：RSS 含非堆内存（外部 Buffer 等），正常套件若合法超过该阈值会被误记成看门狗 Killed；重内存新套件上线前须重测此余量。

- TAP 档 dry run 的**子进程覆盖桥**（`scripts/tap-child-coverage-bridge.js`，`scripts/tap-shim.js` 经 `NODE_OPTIONS=--require` 注入子/孙进程）：子/孙进程退出时把 `mutantCoverage` 写到 `$XBK_TAP_CHILD_COV_DIR/<pid>-<tid>.json`（threadId 主线程 0；worker_threads 与主线程同 pid，只按 pid 会互覆盖），父进程退出时按 mutation id 累加合并进自己的 `stryker-output-<pid>.json` 并清理临时目录；嵌套 shim 复用外层目录、不新建不属主清理；仅 dry run 启用、不改被测代码语义，无桥时退化为旧行为（单测锁定）。真实 instrumenter 对照把 `v3-entry` 的子进程探针覆盖归因从 264 补到 355/634，故该段切回 TAP 档（单段预算 ≈45–55min）。
- `Timeout` 仍计入 detected（`分数` = (被杀 + 超时) / 全部变异体），**分数口径不变**；变的是「慢但通过」的变异体被判成超时的那部分，所以读分要与日报的 `真挂死` / `上限触发` 两列一起看。
- 段 job 的守卫（`scripts/mutation-guard.js`）在剥离 `statusReason` **之前**按前缀分类，把 `timeout-stats.json` 写到报告同目录并随 artifact 上传；日报据此分列 `超时上限` / `真挂死` / `上限触发`，第三类「其他超时」在 `超时` 格里注明，取证缺失显示 `—` 而不是 0。
- 日报固定发在**一条**跟踪 issue（`🧬 变异测试日报（持续更新）`）里：每天把当日汇总作为评论追加，同日重复运行按评论（或跟踪 issue 初始正文）里的 `<!-- mutation-daily:YYYY-MM-DD -->` 标记跳过；被手动关掉会自动重开。历史上按日新建的 issue 仍由清理逻辑收掉，跟踪 issue 不在清理口径内。

## 网页控制台

在浏览器里查看运行状态、手动触发一轮抓取（可选试运行），适合不想敲命令的场景：

```bash
XBK_CONSOLE_TOKEN=请换成至少16位的随机字符串 npm run console
```

- 默认地址 `http://127.0.0.1:7777`。两种鉴权方式：命令行/API 用请求头 `Authorization: Bearer <XBK_CONSOLE_TOKEN>`；浏览器直接打开 `http://127.0.0.1:7777/` 会看到登录页，在登录框输入同一个 token 提交（`POST /login` 的表单 body）即登录，成功后 303 回到干净的 `/` 并下发 HttpOnly 会话 Cookie。**`?token=` 查询参数不再接受**（v3.433 起）：它会进访问日志、浏览器历史与 Referer，旧书签只会看到登录页——这是有意的安全收紧，不是故障。页面内的 fetch 走 `Authorization` 头（凭证由页面 JSON 岛注入，URL 不复述凭证；看板每 5 秒自动刷新，任务运行期间加密到 2 秒）。token 未设置或短于 16 字符时服务直接拒绝启动。
- 前端资产按内容哈希做版本号，**写在路径里**（`/assets/<sha16>/app.js`）：模块内部的相对 import 自动继承同一前缀，整张 ESM 图共享一个版本、全部走 `immutable` 长缓存；旧版本路径仍可取（`no-store`，避免把新字节写进旧缓存键）；裸 URL 仍 `no-cache` + ETag（命中 `If-None-Match` 返回 304）；**JS/CSS 在 Node 侧先按语法树去注释、再预压**（acorn `onComment` 收集注释区间并替换成等长空白、保留换行 ⇒ 行号不变，解析失败抛错；CSS 跳过字符串与 `\` 转义后剥 `/* */`；版本哈希按**剥离后**字节算，注释一改 URL 就换）；每份资产预生成 `br`（q11）与 `gzip`（9），按 `Accept-Encoding` 协商直发（br q>0 且不低于 gzip 时发 br、同 q 取 br），`Content-Encoding` / `Content-Length` / `ETag`（`-br` / `-gz` 后缀）/ 304 都按**实际发送的表示**对齐并带 `Vary: Accept-Encoding`；实测 16 份资产 br 总量 237,844 → 138,281 B、`pages.js` 单件 86,244 → 50,761 B。页面 HTML 与 JSON 仍是 identity、压缩交边缘（`br 6 → zstd → gzip 6`，只排除 `/api/stream`；
- SSE 压缩边界（v3.533 登记）：`/api/runs/stream` 目前**没有**在 Caddy 的 `@compressible` 排除名单里——事件流被 br6 攒块会让运行输出的 tick 延迟、代理还要解压重压，排除它是运维项（RUNBOOK 第 5 项，改 `/etc/caddy/acli.d/routes/00-compress.caddy`）；代码侧只加回归断言钉住「两个 SSE 端点响应无 `Content-Encoding`」+ 在 `writeHead` 注明契约。
- **Caddy 的控制台路由仍是 `header_up -Accept-Encoding`**：该头只摘客户端请求头，Go 反代 transport 会自动给上游补回 `Accept-Encoding: gzip`，所以经公网边缘时 Node 下发的是 gzip 预压变体（ETag 带 `-gz`）、Caddy 解压后再按客户端能力 br6 重压（浏览器拿到的 ETag 带 `-gz-br`），Node 的 br 变体只在直连 `127.0.0.1`/隧道时生效——「省每请求解压重压」要等运维去掉该头，不在本版。首屏 12 个模块用 `modulepreload` 预加载（与入口同版本基址，和 import 说明符逐字一致）。页面 HTML 始终 `no-store`（含会话凭证）。
- 数据面（v3.363，v3.373 扩面）：轮询仍是主通道（15s / 任务运行 2s，v3.533 起**自动刷新有 15 s 下限、1 s 合并窗** ⇒ 常驻标签稳态 ≤240 次/h，旧实现被 500ms 的 SSE tick 打成 720 次/h；手动刷新不受限），`GET /api/runs`、`/api/messages`、`/api/auto`、`/api/trends`、`/api/run-history`、`/api/cache-health`、`/api/config`、`/api/logs`（v3.533：默认尾部窗口）支持 `ETag` + `If-None-Match`——内容没变时服务端回 304 空体，前端复用内存里的上一份（`no-store`，连缓存存储都不允许；`/api/status` 因为带 `generatedAt`/锁龄、`/api/sys` 因为带 uptime/rss，明确不发 ETag）。概览页的 `/api/auto` 独立轮询 v3.533 起 2 s → 5 s（该端点只有 on/interval/nextAt，倒计时本来就是前端每秒本地算的；1,800 → 720 次/h）。运行中日志的 SSE 帧带 `id:`，断线重连由浏览器回传 `Last-Event-ID`，服务端只补缺口（游标不可用时回 `event: reset` 整段替换）。最近一次成功的状态与历史另存 `localStorage`（按实例 id + 版本守卫、多标签页不倒退），冷启动/弱网先用它渲染首屏再被真实轮询覆盖，不含 token。
- 前端模块（v3.365 起分批拆）：`app.js` 只做挂载（`render` + BFCache + 失败兜底清理），外壳（App + 主题/快照/回顶）在 `ui.js`，各页面面板在 `pages.js`，公用零件（徽章/卡片/按钮/日期区间/触发条/确认弹窗）在 `components.js`，常量在 `constants.js`、时间/字节格式化在 `format.js`、HTTP 端点与凭证（`BOOT`）在 `api.js`；全部浏览器原生 ESM，无打包步骤。新增模块必须同时登记 `STATIC_ASSETS`，否则闭包用例直接红。
- 加载兜底（v3.364）：前端是浏览器原生 ES module，任一分片 404/401 都会让模块图崩掉、整页白屏且没有任何提示。兜底内容由服务端直接渲染进 `#app`（`div.boot-fallback`），CSS 延迟 5 秒显形、挂载成功后删除——它不依赖任何 JS 或资产，所以「连兜底脚本都取不到」的死角也能看见提示。新增分片必须同时登记 `STATIC_ASSETS`——测试会用 acorn 解析每个模块的 import 逐条对账。
- 动效层（v3.360，v3.361 起弹窗从触发点展开/缩回）：移动端横向切页、桌面切页过渡、弹窗从触发按钮的位置等比放大到原位（取消/点遮罩/Esc 沿原路缩回按钮后再卸载，退场期间按钮禁用）、校验失败字段抖动+红圈、记录列表内部重排补间（FLIP），首次加载、整页替换或整页滚动不重播整列动画、主题切换颜色过渡。只动 `opacity`/`transform`（合成层，不触发重排），动画结束即清内联样式；入场只在挂载/首次拿到数据/真正切页时播一次，5 秒轮询不重播。系统开了「减少动效」（`prefers-reduced-motion: reduce`）时全部关闭、直接到终态。动画库是 vendored 单文件（motion/mini，MIT），走 `/assets` 白名单，无 CDN。切页在桌面上用原生 View Transitions（v3.374），`html` 与 `::view-transition` 都带 `--bg` 底色、`theme-color` 跟主题走（v3.376）；触摸设备（`(pointer: fine)` 不成立或存在 `(any-pointer: coarse)`）一律停用快照过渡；粗指针设备也不做整页淡入——Android 的快照管线会偶发整屏白帧。
- 灯塔界面：手机底部依次为「概览、推送记录、线报搜索、运行日志、更多」。配置、过滤规则、系统在「更多」中，桌面七项直接可达。横滑切页；输入框、表格横滚和弹窗优先处理各自手势。概览展示今日推送、运行时刻与最近推送，向下滚动可见执行与排程、详细统计、运行历史、趋势和缓存。
- 推送记录：点标题看详情，点原文单独打开来源。详情内可收藏，跨页保留在**当前标签页内存**，刷新、关闭或会话失效即清空，不写入服务器或备份。「更多」中可选日期区间、每页条数或导出筛选结果。
- 抽屉（v3.378–v3.381）：推送记录详情、数据备份与恢复、过滤规则保存前复核在桌面从右侧滑出（默认 520px），手机从底部滑出并占满屏宽，按住标题下拉可收起；推送详情还可用系统返回关闭；同一页面会话中，浏览器前进可重新打开刚看的详情。背后的列表/表单留在原处但被遮罩压暗，不能并排对照。Esc / 点遮罩 / 关闭按钮都能关；打开时锁背景滚动，关闭后焦点回到触发元素（触发行已被轮询换掉就跳过）；切页签自动收起，固定层与滚动锁不会漏到别的页。进场只做位移、不做淡入，退场整块滑出屏幕、也不淡出——面板全程不透明，背后的列表不会从抽屉里透出来（v3.380 修进场、v3.381 修退场）；遮罩的变暗挂在 `.drawer-backdrop::before` 上，因为给父级做 `opacity` 动画会连带把面板压成半透明；它的静态值是 0（否则动画起手前会先黑一帧），退场由 `:has(.drawer-closing)` 做 1→0。系统开了「减少动效」时两者都直接到终态。
- 吸顶落点（v3.404）：顶栏（`.topbar`，`sticky top:0`）和页签（`.tabs`，`sticky top:var(--topbar-h)`）在桌面是两段吸顶带，手机只计顶部状态栏。翻页、过滤规则报错行定位、日志行跳转的落点统一按 `max(顶栏实测高度, 页签吸顶偏移 + 页签高度) + 8px` 预留（`stickyPad()` 一份实现，五处调用）。只算页签高度会少掉顶栏那 40px，翻页后每页第一条会被页签压掉一截；两段简单相加又会在顶栏报错换行变高时多留空白，所以取并集右端点。
- ⚠️ 旧 `?token=` 链接里的 token 可能已留在浏览器历史、旧书签与代理日志里——本版起它不再能登录（打开只会看到登录页），若曾把这种链接发到聊天/截图/工单里，请轮换 `XBK_CONSOLE_TOKEN`。`XBK_CONSOLE_HOST` 绑定非回环地址时 token 以明文过网（HTTP 无加密），请仅在受信内网使用，跨网访问务必前置 TLS 反代（nginx/caddy 终止 TLS 后转发本端口）。
- 「试运行」抓取但不推送、不写去重记录（等价 `--dry-run`）；「正式运行一轮」会**真实推送通知**；「通知自检」向全部已配置渠道各发一条固定测试消息（真实推送，`POST /api/notify-test`，无 body）。同一时刻只允许一个触发任务，重复触发返回 409；锁残留（进程被 kill -9 等留下损坏锁文件）时人工删除缓存目录下的 `console-trigger.lock` 即可恢复。
- 「自动正式运行」：在手动触发区把间隔调到 3–20 秒（数字框 + 加减 + 保存），点「开始」并二次确认后按「上一轮结束后等待 N 秒」循环正式运行。调度在**控制台服务器进程内**，关闭页面、切后台、锁屏都不影响，只有点「停止」才停——连续失败 12 次后不会永久停机，而是转入每 10 秒一轮的降级重试，任意一轮成功即回到原间隔（降级态落盘，控制台重启后继续重试）；子进程启动失败连续 3 次、锁获取失败连续 12 次则仍会停机。控制台重启后若仍处于开启状态会恢复。独立动作 `run-auto` 共用同一把单飞锁，不会与手动/自动轮次叠跑；间隔与开关落盘到缓存目录 `console-auto.json`，运行轮数/错误只存内存。v3.401 起支持**分时段间隔**：可加多条「起–止 / 秒数」窗口（最多 8 条、3–600 秒，支持跨午夜，重叠时后一条优先），窗口内按该间隔跑，并在窗口边界自动唤醒切回主间隔。
- 触发有**幂等重放窗**：同一动作在窗口内的重复提交返回 409（响应带首轮 runId，`replayBlocked: true`），防止「提交成功但响应丢失 → 重试 → 再跑一轮真实推送」的重复推送；跨动作不受影响，确需重跑同一动作请等窗口过后再触发。通知自检的重复提交拦截窗默认 60 秒，可在「系统」页的设置块里 0–3600 秒内调整（0 = 关闭拦截，立即生效），同一处还能关掉顶栏时间的年月日（只显示 时:分:秒），普通动作的重放窗为 60 秒；自动调度由服务器内部直接触发，不经 HTTP 重放窗，轮间互斥由单飞锁保证。
- 浏览器会话：在登录页输入 token（`POST /login`）成功后服务端下发 `xbk_session` Cookie（HttpOnly、SameSite=Lax、有效期 1 天，过期后重新打开页面再登录一次即续期），此后同源请求（含 ESM/静态资产）自动携带，`/assets/*` 无凭证返回 401。页面鉴权只认这个 Cookie，不再有 URL 凭证。`XBK_CONSOLE_TOKEN` 仅允许可见 ASCII 字符（长度 16–200，禁空格与 `; , " \\ & # + %`）——含这些字符时服务拒绝启动（它们会让 raw URL 打开、Cookie 传输或 URL 解码失配，浏览器端必然失败）。
- 两步验证（v3.357）：系统页「两步验证」可开启 Google Authenticator。开启时显示二维码（也可手动输入密钥，账户名 `xbk-push`），确认 6 位码后下发 10 个一次性恢复码；之后打开控制台要先过访问令牌、再输手机上的 6 位数字（或恢复码），验证通过才发 12 小时 `xbk_2fa` Cookie。配置存 `<stateDir>/console-2fa.json`（0600，损坏时控制台拒启）；恢复码只存哈希、只显示一次。**本版只保护浏览器打开页面，接口仍用访问令牌**；登录失败按来源 IP 限速。控制台按**单实例**部署（systemd 先停旧再起新），2FA 配置在进程启动时加载；不要把启用 2FA 的实例和旧版本实例同时挂在负载均衡后面。
- ⚠️ 已知边界：控制台触发锁只约束「控制台触发的任务」，不感知青龙定时任务/常驻进程——定时任务正在推送时再从控制台触发一轮，可能出现重复推送。避免在定时任务运行窗口内手动触发。
- 线报全站搜索（v3.370 / v3.371）：服务端代理线报酷 `/search.php`，搜的是**全站**（含没推给你的条目）。固定上游 host、只透传 `q`/`page`（查询词钳制 120 字节、上游页码 1–5）、8 秒超时、4 MiB 响应上限、同词同页 60 秒缓存；上游改版导致解析失败时明确报告「无法解析」（不伪装成 0 条，也不是 500）。搜索页每页 N 条可配（1–100，默认 20），按条目偏移翻页，不跳过中间条目。关注词存 `<stateDir>/console-watch.json`（0600，最多 12 个、单词 120 字节），与 `push.json` 完全分离；「检查更新」逐词拉第 1 页，按 `lastReadAt` + 上次读到的最新条目标识（`lastReadId`）标出「N 条新」，点开关注词后标为已读。v3.371 起支持定时监控：间隔 1–1440 分钟可配（默认 10），逐词从最新往回翻到上次已读位置（最多 5 页/500 条），这段时间有几条新就**逐条推送**（不汇总），没有就完全不推；已推条目 id 与已读锚点随每条成功推送落盘，重启不重推，推送失败不记账、下轮重试。推送正文取该条的**详情页正文**并复用主推送的 `htmlToMarkdown` 渲染（保留真实领券/下单链接与海报图，通知点击落在领券链接上）；详情页抓不到时退回纯文本正文，绝不因此漏推。搜索页的「每页 N 条」只影响搜索页翻页，不限制监控范围（v3.372）。
- 只读部分与 `--status` 同源：日报计数、最近一轮、通道健康、过滤诊断（缓存目录解析逻辑与 `--status` 完全一致）。
- 七个栏目：**概览**（近 N 日运行趋势（14/30/60 天可切换）+ 缓存健康 + 状态卡片 + 手动触发/自动正式运行 + 触发历史）、**推送记录**（判重缓存 `push.json` 的已推送消息：关键词搜索、分类筛选、分页浏览，点标题打开详情）、**线报搜索**（v3.370：搜线报酷全站，含没推给你的条目；v3.371：每页条数/监控间隔可配，关注词可定时逐条推送）、**运行日志**（`run.log` 尾部窗口：最新 2000 行 / 256 KiB（v3.533，旧口径是整段尾部 1 MiB），带 ETag、内容未变时 304 空体；页面默认取尾部窗口并可按页码/周档翻看，「跳到最新」一键回到尾页；任务运行中自动跟随）、**配置**（运行配置脱敏视图：推送模式/上限/开关/过滤规则的实际生效值——覆盖文件优先、文件里显式提供的字段带「覆盖」徽章，推送渠道只显示「已配置/未配置」——**所有推送密钥的值永不出现在页面或接口响应中**）、**系统**（版本、Node、进程内存、运行时长、缓存目录 + 缓存目录文件清单：大小/类型/异常符号链接提示）、**过滤规则**（v3.310：过滤规则覆盖文件的编辑面，见下条）。查历史日志时，下拉刷新重读所选周档和页码，不切回实时窗口。
- 点关注词时，等本次查询返回才标记已读，不会拿上一次搜索的结果清除新消息提示。监控设置保存期间不能重复提交，失败后可重新编辑。
- 恢复备份时请核对确认框中的文件名和数据类别。改选文件后只认最新选择，取消或离开系统页会丢弃未确认的选择。
- v3.307 运维工作台：概览首屏四卡回答「今日 / 近 7 天 / 最近一轮 / 通道与过滤」，有失败时顶部红色横幅可一键跳到带日期与异常筛选的日志；「正式运行一轮」「通知自检」触发前二次确认并列出真实推送渠道；运行日志按 全部/异常/错误/告警/摘要/控制台 分级（异常与错误默认排除控制台停止记录）；逐轮历史默认「仅运行」隐藏取消留痕，可切「全部 / 只看异常」，支持按日期筛选与页码；推送记录与导出生效「今天 / 近 3/7/30 天」时间窗；页签写 hash（刷新/后退不丢）、标题带状态点、自动刷新可暂停。
- v3.310「过滤规则」页：按判定顺序分组（时间 → 分类 → 楼主 → 标题 → 内容）编辑覆盖文件，`zhanxian*` 标注「保护（命中即保留）」、`pingbitime` 标注「屏蔽注册不足 N 天」；顶部显示来源（代码默认 / 覆盖文件 rN / 损坏降级）、已生效 revision 与时间、未保存修改。保存前先回放最近 N 条给出「将重评 N 条历史被过滤记录（单次最多扫 200 ms / 200 条 `_f`，超预算显示 ≥N），后续每轮最多补推 `Config.push.maxPerRun`（默认 100）条」——但 v3.534 起写盘瘦身后的 `_f` 已无正文：扫描窗口里只要出现任一条无正文记录，端点就回 `available:false` + `code:'bodies_unavailable'`、`scanned`/`reEvalCount` 为 `null`（`atLeast:false`、`samples:[]`、`capped`/`cappedBy` 归零，附 `noBody` 条数与 `cacheStatus`），页面按 `code` 分两种降级文案（「旧记录已瘦身（无正文），无法估算本次补推数量」/「无法读取推送历史，本次不显示补推估算」），两种都不显示条数；`.*` 全命中与「覆盖损坏文件」需二次确认；revision 冲突返回 409 并提示重新加载合并。写操作只认 `Authorization: Bearer`（仅 Cookie 或 URL 里的 token 会被拒），保存后下一轮生效，可回滚备份或恢复代码默认。
- 只读 API 一览（均需鉴权，与页面同一 token）：`/api/status`、`/api/messages`、`/api/trends`（可选 `?days=14|30|60`）、`/api/logs`、`/api/run-history`（逐轮运行历史，可选 `?limit=&before=` 分页）、`/api/cache-health`（判重缓存字节占用与两级上限、临近裁剪预警、墓碑计数）、`/api/files`（状态目录文件清单）、`/api/config`（脱敏配置视图）、`/api/sys`。写操作 API（改状态类一律**仅 Bearer**；`?token=` 已不再作为任何凭证——读面带它同样 401，写面带它返回 400 `query_token_not_allowed`，仅 Cookie 返回 401 `cookie_not_allowed`）：`/trigger`（手动触发，仅 Bearer）、`/api/notify-test`（通知自检，真实推送一条测试消息，仅 Bearer）、`/api/runs/cancel`（停止运行中的触发任务，仅 Bearer）、`/api/backup/import`（导入数据备份，仅 Bearer）、`/api/config/filter`（保存过滤规则，仅 Bearer）、`/api/config/filter/validate`（预检，仅 Bearer）、`/api/config/filter/preview`（回放补推数，仅 Bearer）、`/api/config/filter/restore`（回滚/恢复默认，仅 Bearer）。过滤规则读面：`GET /api/config/filter`（来源/revision/合并后的生效规则/`override`＝覆盖文件里实际存在的字段原文/已生效快照（含 `lastGoodUsed`）/审计链状态）。其他：`GET /api/runs/stream?id=&since=`（运行中任务输出的 SSE 实时流：每进程连接上限 8、单连接待发积压上限 1MiB 超限断开、15s 心跳、任务完结或被淘汰时服务端收尾关流；`/api/messages/export` 按分类导出 CSV/JSON）、`GET /api/access-log`（最近 200 条访问日志 + 未授权计数，仅本进程内存、重启即空）。
- `GET /api/config/filter` 另下发 `limits`（`totalBytes` / `perField`（11 字段 `{chars}`）/ `fieldMaxLen`（同一份数据的扁平视图）/ `rulesFileMaxBytes` / `requestBodyMaxBytes` / `readMaxBytes` / `saveHeadroomBytes` / `source` / `degraded` / `maxRuleLines` / `maxRuleLinesPerField` / `maxAlternationsPerField`，全部取自 `xbk_filter_store.FILTER_LIMITS`）与 `usage`（`rulesFileBytes` + 11 字段字符数），v3.524 起有；F3 起前端已接：字段计数器显示「已用 / 上限」（上限取 `perField[name].chars`，服务端没下发就不显示），413 文案用 `fmtBytes(limits.requestBodyMaxBytes)`；`draftFieldMaxLen` 已删除（草稿闸读的就是 `perField`，留着只会是两个数字）。
- 触发历史仅保存在控制台进程内存（最多 20 条，重启即空）；持久记录仍以缓存目录的状态文件与 `run.log` 为准（概览页「逐轮运行历史」直接解析 run.log 摘要行，取尾窗最近 200 轮，默认「仅运行」隐藏取消留痕，支持「全部 / 只看异常」与日期筛选、页码跳转、行尾「日志」直达；v3.531 起摘要行 `elapsed` 之后带 `pp=<ms>`（本轮预处理毫秒，读侧不依赖它、旧行照常解析）；run.log 超 100 MiB 后更早轮次已物理轮转（v3.403，保留最新 10 MiB；每周一另存周档），`truncated` 如实标注）。控制台停止时会终止由它拉起的子进程。
- 触发历史里运行中的任务可点**「停止」**：控制台对子进程先 SIGTERM、3 秒宽限后 SIGKILL。两个如实披露：①被停止的任务若已推送部分通知但尚未写缓存，这些条目**下轮会重推**（与任务超时被杀的语义一致）；②取消后同一动作的重放冷却窗照常生效（普通动作 60 秒）——这是防止「手滑停止后误触重推」的保护，确需立即重跑请等窗口过后再触发。自动运行不接受 HTTP 触发，没有外部冷却窗。
- 相关变量：`XBK_CONSOLE_PORT`（默认 `7777`）、`XBK_CONSOLE_HOST`（默认 `127.0.0.1`，对外暴露需显式修改并自行做好访问控制）。

### 运行日志与周档（v3.403）

- `run.log` / `filter-diagnostics.ndjson` 上限 **100MB**（`XBK_LOG_LIMIT_BYTES` 可覆盖，测试用）。
- 每周一 00:00（北京时间）在写锁内把上一周压成 `xianbaoku_cache/logs/<run|diag>-YYYYMMDD-YYYYMMDD.log.gz`：多成员 gzip（1MiB/成员）+ 同名 `.idx.json`（成员偏移/长度/行数），保留 53 周（一年）。没有 `.idx.json` 的 gz 视为半成品，控制台不列出。
- 控制台「运行日志」页可选当周/历史周，按页读（默认 200 行/页）：打开只取首页、翻页只解目标页所在成员；上一页/下一页、页码跳转（输入停手 600ms 才预判目标页，打字过程不发请求）。
- 备份导出只带运行日志**尾部 24MiB**（`BACKUP_RUN_LOG_MAX_BYTES`）；完整历史看周档，不在备份里。

## 线报时段汇总（xbk-digest）

把一个时段里已经推送过的线报整理成手机可读的汇总消息（`scripts/xbk-digest.js`）：

```bash
node scripts/xbk-digest.js --today          # 今天（上海时区）
node scripts/xbk-digest.js --yesterday      # 昨天
node scripts/xbk-digest.js --last 20        # 最近 20 条
node scripts/xbk-digest.js --from 2026-12-05 --to 2026-12-06
node scripts/xbk-digest.js --yesterday --send   # 加 --send 才真发
```

默认只打印统计与预览。数据来自控制台消息列表接口（已剔除被过滤条目），不抓源站；时区固定 UTC+8。
内容完整优先：整批能塞进 1 条就 1 条，超过 65,535 字节按整条切分多条（页头/页尾标注「第 k/n 条消息」与
「本条 N 条」），不压缩正文、不隐藏原文入口、不省略分类、不丢条目；只有单条自身+所在消息页头页尾超限时
才截断该条正文并注明（批次里多条同时贴线也逐条收敛，不会整批 0 条发出）。分条预算按该条实际所在消息的
页头页脚计算、留 512B 余量，并在分条后强校验「每条 ≤65,023 / Σ条目数 == 总数 / 无重复」；区间抓取与第 1 页
`total` 对账，翻页期间有新推送插入导致不足时重抓一次，仍不足退出 3。`XBK_CONSOLE_URL` 只接受 http/https。
多条发送默认间隔 5 秒。`--send` 全部分条发送成功后还会把这批条目从攒批队列移除（走攒批同一把锁与状态
口径，避免攒批稍后再推一遍）；只预览/取数失败/任一分条失败不动队列，队列不存在/损坏/锁被占用不影响汇总发送成功。
2026-12-24 起（v3.562，v3.563 收紧高风险口径，v3.564 加固残余口径，v3.565 纳入“更多”分类且仅食品词放行，v3.566 加购不算购买件数，v3.567 补 `/单位×N`、`N支/根`、`N条装` 口径），`catename` 顶层大类为 `食品饮料`（不限频道）或含 `更多` 且标题/正文带食品词的线报若能从标题/正文可靠算出每斤价，会在标题下一行显示 `≈x.xx元/斤`
（v3.568 起来源门槛从固定频道前缀改为按 `catename` 顶层大类判定：复合大类含 `食品饮料` 同样放行，生活服务/家居日用/电脑数码/酷安/超话与不足 3 段串拒绝）
（红色 `light-dark(#b31414,#ff8a80)` / 14px / 600 字重，两位小数；白底 6.94:1、深底 `#191919` 7.70:1，旧客户端回退继承色）；
被门槛拒绝的来源、解析器只给 `skip` 或拿不准时不显示，不改动其它版式、链接与分条。
该行与攒批合集共用同一份渲染，且计入分条字节预算；截断只影响展示，每斤价按截断前的原条目计算。
用法、分条规则、退出码与已知限制见 [XBK_DIGEST.md](XBK_DIGEST.md)。

## 线报攒批（xbk-batch）

把「过滤通过就立刻推一条」改成「先攒着，达到条件再发一条合集」（`scripts/xbk-batch.js`）。默认关闭，
关闭时行为与改动前逐字一致（逐条立即推送）。

生产环境的目录必须与运行入口（systemd 的 `XBK_CACHE_DIR`）一致，否则 CLI 写的配置运行侧读不到：

```bash
export XBK_BATCH_DIR=/home/ubuntu/xbk-prod-cache
# 主用法：只按整点——每小时 30 分（v3.552 起默认）把这一小时攒的合成一条发出去。
# 必须同时把提前释放窗口关掉（A=B），否则默认 A=55 会让 :30 和 :55 各发一次（随后每 2 分钟还会聚合一条）。
node scripts/xbk-batch.js --set enabled=true,hourlyEnabled=true,hourlyMinute=30,hourlySecond=0,timeEnabled=false,countEnabled=false,earlyStartMinute=30,earlyEndMinute=30
# 也可以叠加：每 5 分钟 / 攒满 20 条 / 每小时 30 分，谁先到就发
node scripts/xbk-batch.js --set enabled=true,timeEnabled=true,timeMinutes=5,countEnabled=true,count=20,hourlyEnabled=true,hourlyMinute=30,hourlySecond=0,earlyStartMinute=30,earlyEndMinute=30
node scripts/xbk-batch.js --status       # 待发多少条/最早一条/上次发送/下次预计
node scripts/xbk-batch.js --flush-now    # 手动把现在攒的发掉（不受夜间静默限制）
node scripts/xbk-batch.js --set enabled=false   # 关闭，回到逐条推送
```

- 触发：间隔 1–120 整数分钟、条数 5–50 整数条、整点定点（分 0–59 / 秒 0–59 整数），各自可单独启用，
  组合时谁先到就发；只开定点时其它两个条件完全不参与，到点没攒到东西就不发。
  另有「提前释放窗口」（默认每小时 55 分先发一次、之后每 2 分钟一条聚合（57/59/01/03/05/07/09）、10:10 结束点收尾，
  A=B 即关闭）：到 A 分不管其它规则立刻发，窗口内压住三条规则，过 B 重新计时计数；静默 02:00–07:00 优先。
  步长 `earlyStepSeconds` 默认 120 秒（30–600，1–10 分钟）；默认窗口每小时最多 1+7+1=9 条（B 结束点永远会发）。
  只接受纯整数，非法值逐项报错且配置不变（坏配置回落到上一次合法配置，不会静默生效）。
- 夜间静默 02:00–07:00（北京时间）：一条都不发，07:00 第一次检查补发夜里攒的并清零——补发按「最早一条入队时间
  早于当天 07:00」判定，服务器整夜没跑、重启后第一轮同样补发。
- 空批不发；发完计时计数都归零；合集排版与分条完全沿用 `xbk-digest`（内容不降级）。
- **页头跨度按入库时间**（v3.556）：`共 N 条 · 起止` 与分条的 `本条 N 条 · 起止` 取**去重后条目** `addedAt` 的
  min/max（同日 `09:57 – 09:59`、跨天两侧带日期），不是源站发布时间——源站会重贴旧内容并保留原时间，
  否则「今天这一批」会被写成「12-03 19:40 → 今天」。旧状态缺 `addedAt` 或新旧混装时**整批**回退源站时间，
  不会出现半新半旧的页头。窗口聚合/补发的页头写**实际**跨度，计划窗口（「09:57–09:59」「夜里 03:00–03:03」）
  只留在标题里。
- **旧帖标注与条目外观**：源站发布时间比入库早 ≥2 小时的条目，元信息行追加「· 源站标 MM-DD HH:MM」
  （恰好 2 小时标、早 1:59:59 不标；本版不过滤旧帖）。每条标题 16px/24px 加粗可点、正文 14px，
  右下角「打开原文 ›」14px/600、右对齐、43px 触控热区；日汇总与攒批共用同一份渲染。
- 发送失败条目保留并自动重试（多分条只丢已发出的部分），进程/服务器重启后仍在（`batch.state.json` 原子写）。
- **发送前按当前规则重匹配（v3.566）**：攒批发送前（求 due 之前）用当前生效规则重判队列（标题/正文 + 楼主/分类/时间，读规则带 App 同口径校验），被拦下的移出队列并落盘、窗口按剩余条目重算，其余照常发；规则缺失=按默认层不重判，损坏时 fail-open 不删条目；`--status`/`--preview` 同口径只读重判（不写状态，会生成 0600 的 filter-capacity.json）；落盘失败本轮不发；只删不补。
- **汇总已发条目会从队列移除（v3.559）**：`xbk-digest --send` 全部分条成功后调运行时 `removeKeys`，按 key
  且内容版本一致移除已发条目（走同一把 `batch.lock` 与同一状态口径）；其它条目与状态字段保留，队列清空时重置
  `windowStart`/`quietSuppressed`。
- 到点检查在每轮运行入口执行（含 304 轮），另可加 cron 每分钟 `--tick` 保证准点（cron 同样要带
  `XBK_BATCH_DIR=/home/ubuntu/xbk-prod-cache`）。
- 入队以「已原子落盘」为准：落盘失败会按失败收尾并下轮重试，不会出现「内存里成功、重启即丢」。

配置项、合法范围、默认值、部署、退出码与已知限制见 [XBK_BATCH.md](XBK_BATCH.md)。

## 自动部署（拉取式）

线上目录 `~/notes-live` 是 git worktree（detached HEAD），由 systemd 服务 `xbk-console`（`127.0.0.1:7777`）跑着。`scripts/auto-deploy.sh` 让这台机器**自己拉取**：定时 `git fetch origin main`，有更新且没有任务在跑时 `checkout -f` 到新提交、重启服务、按 `/api/sys` 的 `version` 与 `package.json` 对账；30 秒内对不上就自动回滚到旧提交再验一次。仓库侧不需要任何私钥，也不需要 GitHub Actions。

脚本行为（环境变量全部有默认值，见脚本头部注释）：

- 已是最新 ⇒ 打印 `unchanged`，退出 0。
- `/api/status` 显示有任务在跑（`running` / `lock.held` 非空）⇒ 打印 `busy`，退出 0，等下一轮——**不会打断正在进行的真实推送**。
- 部署失败（`restart` 失败，或 30s 内 `/api/sys` 的版本对不上）⇒ 回滚到旧 sha、`restart`、复验，退出 1，原因逐行进 journal。
- `--check` 只比对（用 `ls-remote`，不 fetch、不写本地 ref、不重启）；`--dry-run` 打印将要执行的命令，不做任何变更。
- 单飞用 `flock`：上一轮还没结束时，新的一轮直接退出 0。

安装（一次性，装到 `/etc/systemd/system` 需要 root）：

```bash
sudo install -m 0644 deploy/xbk-deploy.service deploy/xbk-deploy.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now xbk-deploy.timer
systemctl list-timers xbk-deploy.timer        # 看下一次触发时间
```

触发节奏是「上一次结束之后 2 分钟」（`OnUnitActiveSec=2min`），`Persistent=true` 补上关机期间错过的那次。先干跑看计划、再手动跑一轮看真实输出：

```bash
cd ~/notes-live && bash scripts/auto-deploy.sh --check
cd ~/notes-live && bash scripts/auto-deploy.sh --dry-run
sudo systemctl start xbk-deploy.service && journalctl -u xbk-deploy -n 50 --no-pager
```

看日志（脚本所有输出都进 journal，stdout 即失败原因）：

```bash
journalctl -u xbk-deploy -n 100 --no-pager              # 最近一次
journalctl -u xbk-deploy -f                             # 实时跟
journalctl -u xbk-deploy --since '1 hour ago' | grep -E 'unchanged|busy|deployed OK|DEPLOY FAILED|rollback'
```

暂停 / 恢复自动部署（只停部署，控制台本身不受影响）：

```bash
sudo systemctl stop xbk-deploy.timer          # 停定时器；正在跑的那一轮不受影响
sudo systemctl disable xbk-deploy.timer       # 开机也不再启动
sudo systemctl start xbk-deploy.timer         # 恢复
```

重启权限：服务以 `User=ubuntu` 运行，重启 `xbk-console` 需要 root——脚本检测到非 root 且 `sudo -n true` 可用时，会自动给 `systemctl` 加 `sudo -n` 前缀。本机 ubuntu 已有 `NOPASSWD: ALL`；换到不免密 sudo 的机器时加一条（`visudo -f /etc/sudoers.d/xbk-deploy`）：

```
ubuntu ALL=(root) NOPASSWD: /bin/systemctl restart xbk-console
```

依赖：`git`、`curl`、`flock`（util-linux）、`node`（读 JSON，与控制台同一套运行时）。手动等价操作仍是 `git -C ~/notes-live checkout -f <sha>` + `sudo systemctl restart xbk-console`，脚本只是给这两步加上「单飞 + 忙碌保护 + 版本对账 + 自动回滚」。

## 常见问题

### 提示 `Cannot find module 're2'` 或原生模块加载失败

确认 Node.js 版本满足要求，然后执行（不要改用会自动执行生命周期脚本的裸 `npm ci`）：

```bash
npm ci --ignore-scripts
npm rebuild re2
```

`npm rebuild re2` 会先尝试 re2 官方校验预编译包，失败时才源码构建；若走到源码构建 fallback，系统需要 Python 与 C/C++ 工具链。网络可用只解决预编译包下载，不能替代源码构建所需工具链。

### 没有收到通知

按顺序检查：

1. `push_config.local.js` 是否填写正确；
2. 是否至少配置了一个完整的通知渠道；
3. 运行 `node qinglong/xbk_push.js --check` 检查依赖；
4. 查看实际运行缓存目录中的 `run.log`：缓存目录由 `Config.cache.dir` 决定（默认 `<项目根>/xianbaoku_cache`，必须位于项目根内；绝对路径、`..` 或符号链接越出项目根时会回退到默认或安全目录）。`XBK_CACHE_DIR`（必须是绝对路径，相对路径告警后忽略）会覆盖 `Config.cache.dir`，并同时决定 `--status`、控制台与常驻/单轮运行（含 `run.log`、`report.state`、`push.json`）使用的目录——读取位置与写入位置因此永远一致。**已部署实例不要修改它**：`push.json` 是判重主存，改目录不会迁移旧记录，下一轮会把已推送条目当新条目重推；确需迁移时请连同目录内文件一起搬。运行 `--status` 时它会打印实际读取目录；若未设置该变量且自定义了 `Config.cache.dir`，请把该根内绝对路径通过 `XBK_CACHE_DIR` 传给 `--status` 与控制台；若设置了绝对 `XBK_CACHE_DIR`，以输出中的该路径为准；

5. 用 `--dry-run` 确认抓取和过滤是否正常。

某一轮到底算不算成功，看 `run.log` 摘要与退出码即可：判据是 `summary.failed`（`total` 不参与）——合法计数（含显式 `failed: 0`）优先；`failed` 缺失或非法（`null`、空串、纯空白、数组、布尔、对象、负数等）时按 `summary.failures` 的条数计，因此「报了 failures 却没报计数」照样判失败，不会被当成成功。完整口径见 `SYSTEM_CONTRACT.md` 的推送段。

### 重复推送或不推送

程序使用 `xianbaoku_cache/` 保存去重记录。判重由**三个文件共同构成**：`push.json`（快照：已推送记录）、`push.json.journal.ndjson`（增量日志：最近一次合并之后写入的变更，每行一条 `{"v":1,"at":ms,"put":[...]}`，读时按行回放；日志达到 8 MiB 或满 6 小时会把内存全量写回 `push.json` 并清空它）与 `push.json.seen.json`（缓存裁剪/淘汰掉的身份墓碑，防止上游重放把旧条目再推一遍）。日志是程序自己维护的追加文件，**不要手工编辑**；末尾半行/坏行会被逐行忽略并告警，不会整份作废，下一次追加会先把没有换行结尾的半行**封口**（补一个换行），不会把新记录拼在坏行后面；回放会跳过身份已在 `.seen.json` 里的条目——被裁剪过的旧记录不会「复活」占掉条数上限、把还在缓存里的记录挤掉。不要在多个相互独立的实例之间共用同一个缓存目录；如果缓存损坏，先备份该目录，再根据日志处理。v3.421 起，**同一份缓存目录**上的多个入口（青龙定时、直跑、控制台子进程）由 run 级锁串行化，重叠的那一轮直接跳过（`已有运行在跑…本轮跳过`），不会重复推送、也不会互相覆盖判重记忆；这把锁**管不到**两份各自独立的部署目录（各有一份 `xianbaoku_cache`）同时抓取同一推送源，也管不到升级前就在运行的旧版本常驻进程（旧进程不取锁，升级后必须重启，见「青龙使用」的升级提示）。**要彻底清空判重（例如想全量重推一遍）必须先停实例、再同时删除这三个文件**——只删 `push.json` 时 `.seen.json` 里的身份仍会把上游重放判成「已推送」，日志里只会出现一条 `判重主存已按空缓存重建…仍有 N 个墓碑身份` 的告警（程序不代删判重数据，也不会自动清墓碑）；重启后 `push.json` 缺失会按空缓存重建，`push.json.seen.json` 仍在就继续生效。控制台「数据备份」导入同样按这个口径对齐：备份里不带判重历史（旧备份，或导出时墓碑读取失败）时，导入会删掉机器上残留的 `push.json.seen.json`（有回滚备份，先备份后删除），并在响应的 `imported.dedupCleared` 里标明；导入前已存在的墓碑不会被静默保留成「另一份历史」。
**近似去重（v3.397）**：除按身份判重外，还会把标题归一化（去掉空白/标点/符号、转小写）后用相似度比对：与最近 10 分钟内**推送成功**的标题相似度 ≥ 0.78 且标题本身不短于 10 个字，就视为重复、不再推送（同一句话改几个字重发的情况）；标题不够像时，正文相似度 ≥0.95 且标题 ≥0.5 也算重复。例外两条：两边都写了满减/券档位（`1000-150`、`满1000减150`）且档位不同，或两边都写了价格且价格不同（降价/改价），都按不同线报处理、不判重。窗口为 10 分钟；真正保护「降价」的是价格护栏。窗口存在缓存目录的 `similar-<推送源>.json`，只记录推送成功的标题，最多 300 条（读取上限 512 KiB）。该文件确定性损坏（JSON 解析失败/非数组/超限/非普通文件）会先改名成 `.corrupt-<时间戳>` 隔离再重建，每个窗口最多保留 10 份隔离件；并发替换导致的瞬时读失败会退避重读一次，仍失败只按空窗口处理、**不会**搬走文件。窗口写失败时 `run.log` 留 WARN，摘要行追加 `similardrop=N`。命中条数记在 `run.log` 行尾的 `similar=N`（有命中才写）。**每次拦截的明细**（v3.410）另追加到缓存目录的 `similar-blocked.ndjson`：每行一条 JSON，`at`（与 `run.log` 同格式的时间）、`title`（被拦下的原标题）、`matched`（撞上的那条窗口标题）、`price`/`mprice`（两侧价格签名，没写价格为 `null`）；标题各截 160 字，正文/HTML/URL 一律不记。每轮最多 200 条（超出只计数不落盘），文件超 2 MiB 时先改名成 `similar-blocked.ndjson.1`（覆盖旧 `.1`）再新建，磁盘上恒为两份、最坏约 4 MiB；实际写入条数记在摘要行 `similarlogged=N`（0 时不写，旧格式不变）。明细写入失败只告警，不影响推送结果与退出码。


## 安全提醒

- 不要把 `push_config.local.js`、Token、Bot 密钥提交到 Git。
- 不要把包含密钥的日志或配置截图发到公开地方。
- 使用 `--dry-run` 调整规则，可以避免误发通知。

## 相关文件

- `push_config.local.js.example`：通知渠道配置模板
- `xbk_function_v3.js`：主要配置和运行逻辑
- `qinglong/xbk_push.js`：青龙入口
- `SYSTEM_CONTRACT.md`：更完整的行为说明
- `XBK_DIGEST.md`：线报时段汇总（xbk-digest）用法、分条规则与已知限制
- `XBK_BATCH.md`：线报攒批（xbk-batch）配置、触发语义与已知限制
- `CHANGELOG.md`：版本记录
- `SECURITY.md`：安全问题报告说明
