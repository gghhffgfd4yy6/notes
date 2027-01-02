//* ******* 线报酷推送脚本 v3.570 — 控制台改为灯塔七栏界面，支持手机横滑、推送详情原位返回与临时收藏；修正关注词已读、监控保存、周档刷新和备份文件选择。仅新增版本头，v3-entry 行段 1-863 → 1-864。
//* ******* 线报酷推送脚本 v3.569 — 抽离日志截尾为独立模块 xbk_log_trim.js：把 _logTrimCut（CHUNK=4*1024*1024 及循环边界/返回值）与 appendLog 的 planLogTrim（cut/trimmedLen/action）迁入新文件，_logTrimCut 保留包装委托、行为不变；新增独立变异段 log-trim（TAP 档），矩阵 43→44 段（34→35 TAP），xbk_app.js 变异体 5337→5268、xbk_log_trim.js 86；相关计数/文档同步。本行新增一行：v3-entry 行段 1-862 → 1-863。下行为 v3.568 版本头。
//* ******* 线报酷推送脚本 v3.568 — 每斤价来源门槛改为按 catename 顶层大类判定（scripts/xbk-digest.js）：catename 按 `-` 拆段（少于 3 段视为无效，保持 `好单线报-食品饮料` 两段串不显示），取第 2 段按 `|` 拆出顶层大类集合；含 `食品饮料` 即放行（不限频道：好单线报/微博线报等）、否则含 `更多` 仍须标题/正文命中食品词、其余（生活服务/家居日用/电脑数码/酷安/超话）拒绝；只做 split/精确比较，不新增正则，不改渲染/解析器；另 scripts/xbk-per-jin.js 的 NONFOOD_TERMS 补 `饲料`（鱼饲料不再显示）。test_digest 143→145 例（v3.568-1…2）。本行新增一行：v3-entry 行段 1-861 → 1-862。下行为 v3.567 版本头。
//* ******* 线报酷推送脚本 v3.567 — 每斤价复核修复（scripts/xbk-per-jin.js）：① 无×的 “W N支/根/条” 补 “装” 保护（500g5条装/300g10支装 的 N 是袋内数量，W 按整袋总重，不再误乘；210g10支 仍按 210g×10）；② “800g/箱×2件” 规格倍率判断前移，正文“单件29.95元”“29.95元/件”“每件29.95元”三种措辞统一按整份规格 1600g → 9.36 元/斤，普通“800g 买2件”仍按原口径；③ 补 108.5g*15只 / 2113g30件礼盒 / 2包*480g / 720g×24个 边界回归。test_digest 140→143 例（v3.567-1…3）。本行新增一行：v3-entry 行段 1-860 → 1-861。下行为 v3.566 版本头。
//* ******* 线报酷推送脚本 v3.566 — 攒批发送前按当前生效规则重匹配：`scripts/xbk-batch.js` 的 pruneQueue 在 flush/maybeFlush 里、flushLocked 与 evaluateDue 之前执行（`--tick`/app 每轮抓取/`--flush-now` 都会走到；100ms 快轮询/`--watch` 未到点不进；`--status`/`--preview` 只读重判并报 blocked）——从同一缓存目录经 loadFilterRulesCached（签名缓存+编译缓存）读 filter-rules.json（过期 TTL 行已剔除、带 App 同口径 deps 深度校验）；标题/正文用入队快照原文（title≤256/content≤1024，不回落 digest），楼主/登记时间/分类名与别名也取快照，整份快照 JSON≤256 字符，默认层取 Config.filter；被拦下的移出队列并立即落盘，其余照常发；全拦按空批（不发、windowStart 归零并清 quietSuppressed）；部分拦按剩余条目重算 windowStart 与 quietSuppressed；旧条目无 match 不判；无覆盖文件=默认层不重判不告警，规则损坏/降级 fail-open（一条不删、照原样发、告警每 runtime 一次）；规则按 XBK_CACHE_DIR 读、带 App keyword/defaults（zkt_gjc 白名单也重判）、落盘失败本轮不发并回滚；--tick 全拦也清队列。只删不补（反向不做）。原因：入队后才加的屏蔽词不回溯队列。test_batch 138→164 例（v3.566 二十六例）。本行新增一行：v3-entry 行段 1-859 → 1-860。下行为 v3.565 版本头。
//* ******* 线报酷推送脚本 v3.565 — 每斤价来源门槛扩至“好单线报-更多-”：源站把部分食品归到“更多”（7862715 惠选进口原切牛胸肋条 净重2斤 拍2件 143.82元 → 35.95 元/斤），此前被分类门槛隐藏；现在“食品饮料”与“更多”两类来源都允许显示，生活服务/微博/酷安/超话等仍不显示；“更多”是混合来源，仅标题/正文含食品词才放行（避免非食品因标题带重量误显示）。另补标题“100*3g”数量在前写法（7796181 100*3g 加赠20条 → 360g，86.11 元/斤；100*3g*2袋 → 600g）与旧队列空 perJinText 重算/已发版比对忽略 perJinText。test_digest 133→136 例（v3.565-1…3）。下行为 v3.564 版本头，本行新增一行：v3-entry 行段 1-858 → 1-859。
//* ******* 线报酷推送脚本 v3.564 — 每斤价残余口径加固（scripts/xbk-per-jin.js）：区间重量一律取下限（无×N 的 2.5斤-2.7斤/4.5-5.5斤不再 skip，250-280g*10棒取 250g×10）；正文“带箱X斤”无净重同样按毛重 skip（N ONE红香酥梨 9-10斤）；件数口径修正“拍N件发M包”按 M 包计重、无分隔符仅≥4袋整单（500g2袋→×2）、正文每容器价×包装倍率≈标题价时不再乘件数（1kg*5袋拍5件 44.5→4.45）、包装单位与“元/件”尾价/“每件P”冲突时保留包装倍率（80g*8袋→640g、100g*10袋 1.89元/件→1000g）、300g×10只配“元/袋”按整包、任选9件送1件并计10件；标题每斤价与正文“实付/到手 X元/斤”冲突>10% 时 skip(price_conflict)；test_digest 129→133 例（v3.564-1…4）。下行为 v3.563 版本头，本行新增一行：v3-entry 行段 1-857 → 1-858。
//* ******* 线报酷推送脚本 v3.563 — 每斤价高风险口径修正（v3.562 接入的 scripts/xbk-per-jin.js）：按错误类型修解析规则——多件总价/单件重量按正文单件价×件数还原总重、拍N件/下单N件/凑单按实付总价还原、元/件与每件按单件价、含赠/买赠按到手份数、720g×24个按包内个数、正文元/斤与标题冲突取正文到手价、每件不足1元按单件价；仅对等N件/各选N件混合商品与未知件数赠品 skip（mixed_offer）。STYLE.perJin 改 light-dark 双红（白底6.94:1/深底7.70:1），perJinText 加两位小数白名单；并按复审补区间重量×条数取下限×条数（多宝鱼400g-500g×3条 19.54）、无分隔符 gNN袋整单总重（正文每袋价信号才乘，900g6袋 32.27）、正文共W=单包重按整单（640g32袋 11.56）、正文“P元一箱/件/袋”为单份价不乘拍N件（21元一箱 10.00）；test_digest 119→129 例（v3.563-1…10）。下行为 v3.562 版本头，本行新增一行：v3-entry 行段 1-856 → 1-857。
//* ******* 线报酷推送脚本 v3.562 — 每斤价接入正式推送渲染：新增纯函数解析器 scripts/xbk-per-jin.js（evaluate/analyze，无 IO/无依赖、不按 id/标题特判），仅 好单线报-食品饮料- 来源的条目，xbk-digest 的 renderItem 在解析器返回 computed 时于标题下一行、正文之前显示「≈x.xx元/斤」（红色 #e4393c、14px、600 字重，两位小数）；skip/拿不准/异常一律不显示。攒批与时段汇总共用 renderItem，分条字节/字符预算随渲染自动计入新增行（Σ守恒、verifyPack 不变）；新增 test_digest 12 例 + test_batch 1 例（仅 好单线报-食品饮料- 来源/解析器分支/两位小数与进位/0.00 隐藏/标题与正文截断保留原值/长数字标题性能/分条字节守恒），同步 MUTATION_EXEMPT 登记；README / SYSTEM_CONTRACT / CHANGELOG 同步。下行为 v3.561 版本头，本行新增一行：v3-entry 行段 1-855 → 1-856。
//* ******* 线报酷推送脚本 v3.561 — 临时屏蔽词（TTL）：过滤规则支持 11 字段临时条目（1/7/30 天或自定义到期，默认 30 天），读取时判定过期并缓存 nextExpiryMs，定时 sweep 物理删行；到期不补推、不改 filterHash；规则存储/备份/恢复同文件包含 ttl，草稿按合并后规则 reconcile；控制台过滤规则页新增 TTL 管理（添加/续期取 max/转永久/删除预览，删除用候选 baseRevision 防并发覆盖）；sweep 按条目对象删除避免同词误删未到期记录。下行为 v3.560 版本头，本行新增一行：v3-entry 行段 1-854 → 1-855。
//* ******* 线报酷推送脚本 v3.560 — 攒批提前释放窗口：B 永远是发送点（落在网格上就是最后网格点；不在网格上时在 B 单独补一个结束点收尾，60s 收尾期后恢复常规规则），修复 N=120 时 10:09–10:10 的条目被漏到 10:30 整点才发的问题。改动只在 earlyWindowInfo/closing 判定，改 A/B/N 配置自动生效，无需再改代码；回归 test_batch.js（N=120 收尾发 5 条、N=130 10:08 后由 B 收尾、B 不在网格仍 60s 收尾期、10:11 起恢复 10:30 整点）；文档 XBK_BATCH.md / README / SYSTEM_CONTRACT 同步。下行为 v3.559 版本头，本行新增一行：v3-entry 行段 1-853 → 1-854。
//* ******* 线报酷推送脚本 v3.559 — DR1：汇总推送（xbk-digest --send）全部发送成功后释放攒批队列——从 batch.state.json（目录同 XBK_BATCH_DIR > XBK_CACHE_DIR 绝对路径 > 仓库默认）移除 key 等于已发出条目 id（缺 id 回退其 key）的条目，其它条目与状态字段保留；清理走 xbk-batch 新增的运行时方法 removeKeys：与攒批同一把 batch.lock、同一 readState/writeState 规范化口径（withState 读→按 key 精确过滤→有变化才原子写；无命中不写盘、不建文件；损坏状态只留证不覆盖），队列清空时与「发完清零」同口径重置 windowStart 并清掉 quietSuppressed。只预览/取数失败/任一分条失败不碰队列；队列不存在/为空/损坏/状态过大/锁被占用时 digest 照常发送成功（退出码 0），busy 重试一次仍拿不到则如实告警「未清理队列」，不删别人的锁；--json 提示走 stderr。回归 test_digest.js 100→104、test_batch.js 132→136（DR1-1…DR1-4，旧码新用例 7 红）。文档 XBK_DIGEST.md / XBK_BATCH.md 双向写明，README / SYSTEM_CONTRACT 同步。下行为 v3.558 版本头，本行新增一行：v3-entry 行段 1-852 → 1-853。
//* ******* 线报酷推送脚本 v3.558 — 分类名示例与说明同步源站 2026-12-03 分类换代：控制台「屏蔽分类」提示改为「旧三段串 / 大类: / 细类:」口径，README / 函数头 / 校验告警 / 注释里的过期分类示例（美妆|数码、微博|赚客吧、好单线报-娱乐-淘宝、80+ 分类）全部换成现行写法；无判定逻辑变化。下行为 v3.557 版本头，本行新增一行：v3-entry 行段 1-851 → 1-852。
//* ******* 线报酷推送脚本 v3.557 — UI 专项复核打回三条（只改可见面，不动触发/分条/发送语义）：①「打开原文」热区：v3.556 只把字号改到 14px，复核实测可点区域仍只有 64×16px（手机上点不中），现按方案 A——display:inline-block + padding:11px 0 11px 16px + line-height:21px ⇒ 43px 热区（≥40px 触控下限），左侧 16px 给横向余量，再用 margin:-11px 0 抵掉 padding 的排版高度（视觉行高仍 21px、不撑高条目）；opacity .78 → .68，略低于正文 .74（动作入口不比正文更重，白底 7.7:1 / 深底 8.6:1）；②条目后多余空行：buildChunkHtml 不再用 join('<br>') 拼分隔线，旧串 `…</div><br><hr><br>…` 在手机上让条目底部空出约 40px（分隔线上 2px / 下 42px），现在 `<hr>` 作为块级元素自己分段，上下各约 12px（3 条卡总高 418px → 370px）；分条预算同步从「2×<br> + <hr>」改为「<hr>」，贪心装箱仍按 PACK_LIMIT 装满、Σ 守恒不变；③标题字号写死：STYLE.title = font-size:16px;line-height:24px，有 href 与无 href 两个分支都带，不继承客户端正文基准。回归：test_digest.js 96→97（v3.557-5 热区结构断言：padding/margin/line-height 组合 ≥40px 且负 margin 必须抵消 padding；v3.557-6 拼接后无 `</div><br><hr`、分隔线数量不变、页头 <br> 仍保留；v3.557-7 标题 16px/24px 两分支；v3.557-8 300 条 Σ 守恒），test_batch.js 129→130（⑰-6 攒批出口直接用 Digest.STYLE.link/title、无 `</div><br><hr`、3 条正好 2 条分隔线）；另修两处被新字号顶掉的旧断言（B1-3a 的 16px 判据改成只看价格 span；贪心装箱用例的尺子从硬上限 65,535 改成预算 PACK_LIMIT）。文档 XBK_DIGEST.md 层级与入口两条改写、XBK_BATCH.md 合集外观指向同一份渲染。评审收口（Sourcery 6 条，仍属未发布的 v3.557）：分条页头跨度改取全部条目时刻的 min/max（不是首尾两条）、跨度先去重再取极值、窗口聚合/补发页头写实际入库跨度（计划窗口只留标题）、超范围时间戳统一写 — 不出 NaN，⑰-4 断言收窄到条目自己的元信息行；README/SYSTEM_CONTRACT/XBK_BATCH 同步口径，回归 test_digest 100/0 + test_batch 132/0。下行为 v3.556 版本头，本行新增一行：v3-entry 行段 1-851。
//* ******* 线报酷推送脚本 v3.556 — 攒批可见面三条：① 页头跨度改用入库时间（entries.addedAt 的 min/max 走新的纯函数 Digest.spanOfMs：同日 HH:MM – HH:MM、跨天两侧带日期），源站回填旧发布时间不再把「今天这一批」写成「12-03 → 今天」；旧状态缺 addedAt 与新旧混装整批回退源站时间口径，分条的「本条 N 条 · 起止」同步走同一份排版；② 旧帖标注：源站发布时间比入库早 ≥2 小时的条目在元信息行追加「· 源站标 MM-DD HH:MM」（恰好 2 小时标、早 1:59:59 不标），本版不过滤旧帖；③「打开原文」可点性：12px/.62 → 14px/600/.78（白底 11.2:1、深底 9.9:1）+ inline-block + line-height:20px + 上下 padding 10px = 40px 触控高度 + text-align:right 右对齐，日汇总与攒批共用 renderItem。回归：test_digest.js +5（spanOfMs 同日/跨天/跨月、非法时刻、spanOf 同口径、旧帖标注不挤价格、入口样式结构断言）、test_batch.js +5（同日/跨天页头、旧状态与混装回退、2 小时阈值上下、120 条旧帖 Σ 守恒 + 幂等 + 不回写状态）；旧码 10 例全红、新码 digest 94/0 + batch 129/0。文档 XBK_BATCH.md 新增「页头用入库时间，条目用源站时间」、XBK_DIGEST.md 同步入口外观。下行为 v3.555 版本头，本行新增一行：v3-entry 行段 1-850。
//* ******* 线报酷推送脚本 v3.555 — PR #462 门禁收口：① 沙箱内 test_batch 的进程级用例（⑯-2b）改成条件轮询等待（启动横幅 / lastEarlySlotAt 落盘 / 发送落盘 / --status 对账各有截止时间），不再赌固定 sleep，慢机不误红；② test_run_mutation_cli 的沙箱红断言改抓 ❌ 明细（此前只截 output 末尾 400 字，红在哪条用例被截掉，才让「47/48」被误读成裁剪环境问题）；③ 修 Sonar 8 条（T() 丢掉第 4 个毫秒参数的真实缺陷、NaN→Number.NaN、两处 sort 补 localeCompare、两处超线性正则改正则/线性扫描、mkfifo 改固定绝对路径、测试里写死的 /tmp 路径改私有目录）；④ .codacy.yml 登记攒批三文件的静态误报。下行为 v3.554 版本头，本行新增一行：v3-entry 行段 1-849。
//* ******* 线报酷推送脚本 v3.554 — 复审打回 5 条：① --set 窗口提示改读真实字段（config.earlyEnabled / earlyWindow.enabled），三种情形（仍有窗口当前段移出 / A=B 关闭 / 不在窗口内按新参数生效）分别正确，不再把任何改动都说成「已关闭」；② 生产快轮询迁到 app 进程内（xbk_app startTicker，条目同进程入队、镜像天然同步），独立 --watch 降级为调试口并按每秒 stat 签名（mtime:size:ino）重读镜像，100ms 轮次仍 0 次 fs 读；③ 空发送点也写 lastEarlySlotAt（earlySlotToAdvance），段中入队的条目留到下一个发送点，不再在网格之间插播（210 条/N=30 旧实现 31 次发送 4 次离网格）；④ 状态新增 earlyWindowSent，本窗口已发按实际消息/条目计数，不再拿发送点序号虚报；⑤ quiet-end 补发用 quietSnapshotOf 按条目真实 addedAt 生成「线报补发 · 夜里 03:00–03:03」，不再贴当前窗口 06:59–07:01。测试 119→124 例（⑯-1…⑯-5，含 spawn/execFileSync 进程级回归）。下行为 v3.553 版本头，本行新增一行：v3-entry 行段 1-848。
//* ******* 线报酷推送脚本 v3.553 — 攒批判定改 100ms 快轮询 + 窗口聚合步长改「每 N 秒」。① 提前释放窗口的发送点由「每分钟一条」改为「每隔 earlyStepSeconds（默认 120 秒，30–600 整数）一条」：A 分整先发之前攒的全部，之后 openAt+k×N 秒（k=1..floor(窗口/N)）各一个发送点，发这一段攒的聚合；空段不发、同点不双发、每条只发一次，发送点不越 B，跨小时/跨午夜按实际秒数相加；N=60 退化为每分钟，默认 A=55/B=10/N=120 ⇒ 55/57/59/01/03/05/07/09 共 1+7=8 条/小时；B 正好在网格上（如 N=150 的 10:10）才保留 60s 收尾期，不在网格上则到 B 立即恢复常规规则。② 判定频率独立成 tickIntervalMs（默认 100ms，100–5000）+ 新 CLI `--watch`：独立 setInterval 只拿内存镜像做「到点没有」的纯比较，未到点每轮 0 次 fs 读（用例断言 200 轮 0 次）、不拿锁，到点才读状态/加锁/渲染/发送；入队与发送后同步镜像；防重入（3 秒长发送期间 tick 返回 busy 不叠加），失败退避 30s；实际发送精度 ≈1 秒（渲染+HTTP），文档写明不是 0.1 秒；100ms 只挂攒批判定，不碰上游抓取间隔。③ 可见面 5 条：窗口聚合改「线报快照 · 09:57–09:59 · 4 条」标题与「本段 N 条 · 起止」页头（日汇总/整点仍是「线报汇总 · 日期」）；文档首屏写明默认窗口每小时封顶 8 条与关窗口命令；--status 常驻「提前释放窗口：55→10 · 每 120 秒（2:00） · 本窗口已发 N 条」并接上开关/静默/空队列三态（不再出现「本段待发 0 条（本轮检查即发）」）；--tick 带括号原因不再叠出「）（」；--set 改窗口参数提示「提前释放窗口已关闭（A=B）」/「已改窗口，当前段不再发送」。test_batch.js 100→119 例（⑬ 步长网格/跨小时/空段/Σ 守恒/静默/过 B，⑭ 0 次 fs 读/同点不双发/防重入/假定时器，⑮ 可见面 5 条）。下行为 v3.552 版本头，本行新增一行：v3-entry 行段 1-847。
//* ******* 线报酷推送脚本 v3.552 — 攒批提前释放窗口改为「分钟级聚合」+ 整点默认 30 分。① 窗口 A→B 内不再只发开窗一次：A 分整先把之前攒的全部发出（1 条也发），随后从 A 的下一分钟起、到 B 分（含），每个分钟边界发一条「这一分钟里攒的」聚合合集（空分钟不发、同一分钟绝不发两条、每个条目只发一次）；窗口内继续压住间隔/条数/整点三条规则，过 B 恢复计时计数（间隔从 closeAt 起算），B 边界保留 60s 收尾期保证最后一条能发出去；静默 02:00–07:00 仍优先，07:00 补发一次并记为 07:00 这一分钟已发。② 整点定点默认值由「每小时 0 分」改为「每小时 30 分 00 秒」（hourlyMinute=30），自定义 0–59 能力不变。③ 状态文件新增 lastEarlySlotAt（旧 lastEarlyAt 迁移为 slot，升级不重发），--status 多一行「窗口内逐分钟发送：现在第几分钟 / 本分钟发没发 / 下一分钟会不会发」。test_batch.js 93→100 例（56–10 逐边界、同分钟不双发、空分钟、跨午夜/跨月、A=59/B=0、149 条 Σ 守恒、默认 30 分）。下行为 v3.551 版本头，本行新增一行：v3-entry 行段 1-846。
//* ******* 线报酷推送脚本 v3.551 — xbk-batch 窄复核 3 条 must-fix + 4 项顺手加固（同一 worktree 追加提交，全部带先红后绿回归）。① 撞待发硬上限不再假成功：capped>0 时 enqueue 返回 ok:false/partial:true + capped + acceptedIndexes，app 只为真正入队的下标写 pushedKeys、按已受理条数计 success，capped 计入 ctx.errors 并登记 pendingWork('batch-capped') ⇒ 下轮强制全量重抓（旧码仍返回 ok:true ⇒ app 把整批候选写进判重缓存并全部计成功，没入队的条目下轮接口 304 就永久丢，日志还写「条目不丢」）。② --tick --json 不再泄密：flushLocked 的 error 换成 errorViewOf() 的纯脱敏视图（只留 code/message/failures[].message），CLI 只序列化该视图（旧码把 sender 的可枚举 failures[] 原样打上 stdout，appToken=/token= 明文；用例断言 stdout 不含 AT_SECRET/TKN_SECRET）。③ pending=0 文案统一：开启且队列为空写「—（队列为空，暂无发送计划）」，只开条数写「攒满 N 条才发（当前 0 条，还差 N 条）」（旧码三种开启模式都写「攒到第一条后才有预计时间」，与 hourly/time 固定时刻表矛盾）。④ 关闭意图扩到字符串/截断：enabled:"false"/0/off/no/disabled 与坏 JSON 文本里的 "enabled":false 都按关闭生效，不再静默回落 lastGood 继续发。⑤ 已知窗口写清并用例锁定：消息已发但状态落盘失败 ⇒ sent:true/persisted:false，重启至多重发一整批（XBK_BATCH.md 新增「已知窗口」节，⑭-5 锁语义）。⑥ --tick 只开条数未达标复用纯判定层的 countWaitText，提示「攒满 20 条才发（当前 7 条，还差 13 条）」，与 --status 同口径（旧码只打「等待触发条件」）。⑦ 测试残留：test_batch.js 建临时目录即登记、进程退出统一补删并在汇总判红，.gitignore 加 .tmp-batch-*/ ⇒ 门禁后 git status 干净。test_batch.js 86→93 例。下行为 v3.550 版本头，本行新增一行：v3-entry 行段 1-845。
//* ******* 线报酷推送脚本 v3.550 — xbk-batch 三路复审 13 条 must-fix（同一 worktree 追加提交，全部带先红后绿回归）。① 07:00 补发不再依赖运行期标记 quietSuppressed：由「待发条目里最早 addedAt 早于当天 07:00」推导（quietCarryDue），服务器整夜没跑/重启后第一轮同样补发（旧码整夜未跑 ⇒ 07:00 判 waiting，夜里攒的 3 条不发）。② 状态落盘失败 fail-closed：withState 写盘失败返回 ok:false/persisted:false，xbk_app 不写判重缓存、不计 success、下轮重试（旧码 enqueue 仍返回 ok:true ⇒ 条目只在内存、重启即丢）。③ 入队拿不到锁不得假报成功：busy 计失败并登记 pendingWork，下一轮强制全量（旧码计 success 且不写 pushedKeys ⇒ 下轮 304 直接跳过）。④ 锁改为 token（pid:进程启动时钟）+ 存活判定，发送期间每 30 s 刷新 mtime，释放只删自己的 token（旧码只看 mtime>120 s 就回收 ⇒ 跨 120 s 的发送被第二实例重发一次）。⑤ 关闭开关不得被绕过：配置缺失一律 enabled:false、文件里显式 enabled:false 优先于「其它字段非法 ⇒ 回落 lastGood」，修正 validateConfig 注释。⑥ app 集成缝注入可替换时钟 _batchNow：用例固定 03:00 CST，不再随真实时间 65/1 抖动。⑦ --status 只开条数未达标改人话「攒满 20 条才发（当前 7 条，还差 13 条）」，不再漏英文 token waiting-count。⑧ 关闭但队列非空不再自相矛盾：明确「不会自动发送」+ --flush-now/重新开启两条出路，下次预计写「—（攒批已关闭）」。⑨ 文档主用法补 earlyStartMinute=earlyEndMinute（否则默认 :55 窗口会在 :45 之外再发一次），并加「照文档命令每小时仅一次」用例。⑩ 批次层统一脱敏：lastError/日志/告警走 xbk_failure_policy.summarizeError（appToken=AT_SECRET_123&token=TKN_SECRET_456 不再明文落盘）。⑪ CLI 缓存目录与 MessageStore.cacheDir 同口径（XBK_BATCH_DIR > XBK_CACHE_DIR 绝对路径 > 仓库默认），文档所有 --set/cron 示例带 XBK_BATCH_DIR。⑫ 纯判定层拆到 scripts/xbk-batch-pure.js 并作为 batch-pure 段进变异矩阵（TAP perTest），xbk-batch.js 只剩 IO 编排、继续显式豁免。⑬ readJsonFile 补 openNonBlocking 防 FIFO 阻塞；状态 >32 MiB fail-closed（不写空 .corrupt、不用空状态覆盖原文件）；待发硬上限 5000 条。test_batch.js 66→86 例。下行为 v3.549 版本头，本行变长不改变行数：v3-entry 行段 1-844。
//* ******* 线报酷推送脚本 v3.549 — 新增 `scripts/xbk-batch.js`（线报攒批推送）：过滤通过不再立刻单条发，先攒着（落盘），达到「间隔 1–120 整数分钟」「条数 5–50 整数条」「整点定点 hourlyMinute/hourlySecond 0–59 整数（如每小时 45 分）」任一条件再发一条合集；另有提前释放窗口（默认每小时 55 分先发一次、下一小时 10 分恢复，A=B 关闭）：到 A 分不管其它规则立刻发、窗口内不重复发、过 B 重新计时计数、静默优先（谁先到就发；三种触发各自可单独启用，只开定点时其它两个完全不参与、到点没攒到就不发）；合集排版与分条完全复用 xbk-digest（同一批条目产出逐字相同的 HTML）。夜间静默固定 02:00–07:00（Asia/Shanghai）一条不发（间隔/条数/整点满足也不发），07:00 第一次检查补发夜里攒的并清零；空批不发、发完计时计数归零、手动 `--flush-now` 不受静默限制。enabled=false（默认）时完全走原来的逐条推送路径（该路径一行未改）。失败只丢「已成功发出的分条」、其余保留重试；状态原子写（batch.state.json）⇒ 进程/服务器重启不丢；配置只接受纯整数，非法值逐项报错（含合法范围）且配置不变，坏配置回落到 lastGoodConfig。新增 test_batch.js 66 例（数字边界/整点边界与只开定点主用法/静默/失败不丢与「失败之后」语义/重启不丢/关闭开关/可观测/xbk_app 集成缝/CLI 端到端）。下行为 v3.548 版本头，本行变长不改变行数：v3-entry 行段 1-843。
//* ******* 线报酷推送脚本 v3.548 — xbk-digest 补上 WxPusher content ≤40,000 字符硬上限，分条改为「字节 65,023 + 字符 38,500」双预算取先到者为界（官方文档与 GitHub 均写明 40000；实测字符/字节≈0.85 ⇒ 40,000 字符≈47.2KB，旧码只按字节切：今天 39,914 字符 1 条距上限仅 86 字、昨天 4 条 54,927/54,451/54,330/29,268 字符全部会被业务码 1001 拒）。packLayout/ensureSingleFits/packChunks/verifyPack 全部双预算重算，chunk.report 增 chars，单条超字符预算只截该条；test_digest.js 84→89（中文混合 4 万字符切条、纯 ASCII 4.5 万字符先到界、单条 4.5 万 ASCII 只截该条、verifyPack 字符/字节双不变量、386/932 条 chars≤38,500）。下行为 v3.547 版本头，本行变长不改变行数：v3-entry 行段 1-842。
//* ******* 线报酷推送脚本 v3.547 — xbk-digest 第三轮 B 复审 2 条 must-fix + 1 小项（同一 worktree 追加提交，全部带先红后绿回归）。① 亓/円 价格单位：titleHasPrice 的价格上下文只认 ¥/元/块/圆，标题写「15.8亓/0.01亓/1亓/3/5亓」的真实条目仍在元信息行重复「· ¥」（昨天 125 条有价、5 条显示价，其中 4 条是亓重复：7677249/7677603/7678449/7679652）；单位表扩为 元/块/圆/亓/円，件/个/包/满/减 仍不算，4 条重复归零、上轮三例真价照显。② 无中文分支误杀英文技术句：旧判「无 CJK 且 ≥60 字且 =&?≥3 且 ≤8 词」把 `The endpoint /api/items?page=1&limit=20&sort=desc returns the newest items.` 判参数墙（7 词里只有 1 个参数 token）；改为词数 ≤4 或参数 token 占多数 或元字符密度 ≥12%，自然语句铺正文，纯 query/纯 token 堆/小程序路径仍拦。③ 价格 span 补齐 font-size:12px（旧样式不写字号 ⇒ 继承 16px，与文档第 51 行 12px 不符）。测试 test_digest.js 82 → 84。下行为 v3.546 版本头 *******
//* ******* 线报酷推送脚本 v3.546 — xbk-digest 第二轮三路复审 4 组 must-fix（同一 worktree 追加提交，全部带先红后绿回归）。① 批次内多条超大条目不再整批失败：分条预截断按「本批条目总数」上界并显式取非末条页脚（「；后面还有 j 条」比末条「 · 完」长 11B，旧 999/999 恰好算成末条 ⇒ 10 条 21,420 字条目全部 65,025B 超 65,023 预算 2B）；修复循环改为每轮修完全部超限条（旧实现只修第一个 + 硬上限 4 轮，10 条同时超限永不收敛），并新增 verifyPack 不变量（Σ条目守恒 / 每条 ≤65,023 / 无重复 / 截断只落在单条）。② 参数墙按密度判：长度 ≥120 且 =&? ≥6 且 CJK 占比 <10% 且分词 ≤8（真实 id 7681364 是 388 字 / 5 个中文 / 23 个 =&? ⇒ 判提示句），400+ 字中文长文与英文技术说明不误判。③ 价格三连：价格并入元信息行（08:03 · 分类 · ¥9.9）不再用 <br> 制造孤行；titleHasPrice 只认价格上下文（¥/元/到手价/券后/包邮价/售价…），件/个/满/减 等数量词不算；价格改 color:inherit + 600 字重（旧 #d9480f 白底 4.30:1、深底 4.09:1 低于 4.5:1）。④ 收口：XBK_CONSOLE_URL 与接口返回的 baseUrl 只接受 http/https（预览与真发同一条渲染路径），绝对 URL 拼装后再验一次协议；预览注释 40→48 字对齐代码；CHANGELOG 例数 73→74。测试 test_digest.js 74 → 82。下行为 v3.545 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.545 — 新增 `scripts/xbk-digest.js`（线报时段汇总推送）：把今天/昨天/最近 N 条/任意起止日期已经推送过的线报整理成手机可读的汇总消息发给 WxPusher。只读控制台 /api/messages（已剔除被过滤条目），时区固定 UTC+8；内容完整优先——整批能塞进 1 条就 1 条，超过 65,535 字节按整条切分多条（标题「（k/n）」、页头「本条 N 条 · 范围（第 k/n 条消息，共 M 条线报 · 总范围）」、页尾「（第 k/n 条消息 · 本条 N 条，共 M 条线报；后面还有 j 条）」），不压缩正文、不隐藏「打开原文 ›」、不省略分类、不丢条目；唯一截断是「单条自身 + 所在消息页头页尾」超限时截该条正文并注明「正文过长已截断」。分条预算按该条实际所在消息的页头页脚计算并留 512B 余量；强校验 Σ条目数==总数、同一条目只出现一次。区间抓取与第 1 页 total 核对，翻页期间有新推送插入导致不足时重抓一次、仍不足退出 3；命中 10,000 条缓存窗口且起点更早时退出 3。外观：无裸 URL、标题正文去重（emoji 安全）、1px 分隔线、灰阶层级用 color:inherit+opacity（深浅底实测 ≥4.5:1）、分类截到末 1~2 级；标题已含金额不重复显示价格、价格固定在标题下一行且 nowrap；参数墙/小程序路径正文替换为「（正文为链接参数…）」；预览剥控制字符并截断。URL 含 HTML 实体一律拒绝（防出口解码注入）。多条发送默认间隔 5s，中途失败退出 5 并写明已成功条数；令牌缺失=2、控制台=3、构造失败=4。默认预览，`--send` 才发。测试见 `test_digest.js`（74 例）。下行为 v3.544 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.544 — 新增 `scripts/xbk-digest.js`（线报时段汇总推送）：把今天/昨天/最近 N 条/任意起止日期已经推送过的线报合成一条 WxPusher 消息。数据只读控制台消息列表（已剔除被过滤条目），不抓源站；时区固定 UTC+8；按 65,535 字节硬上限做固定阶梯降级（正文压缩→隐藏「打开原文 ›」入口→省略分类→截断条目），每档都在消息里写明当前级别。渲染分两档：≤150 条舒适档（每条细分隔线+完整正文），>150 条紧凑档（单行标题+时间小字，无正文）；全程不出现裸 URL（URL 只进 href，原文入口统一「打开原文 ›」），标题与正文重复时去重，分类只留末一到两级，灰阶 #767f8a 在浅色/深色主题下都可读。失败显式：令牌缺失=2、控制台不可达=3、构造超限=4、推送拒收=5，错误输出不含令牌。默认只预览，`--send` 才真发。测试见 `test_digest.js`（41 例，含 CLI 端到端与假控制台）。下行为 v3.543 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.543 — 修分类限定词前缀的全角冒号：`大类：`/`细类：`（U+FF1A，中文输入法默认）此前不被识别为前缀行，保存成功但整行被当简单正则编译（含「大类：」字面串 ⇒ 永不命中），分类屏蔽静默失效、该挡的条目照推（多推）。现行首前缀助手 `RuleEngine.scopePrefixOf` 同时识别半角 `:` 与全角 `：`（U+FF1A）：**冒号后 slice+trim 非空**才算限定词行，`compileRules` 的 `source` 仍拼半角常量前缀（原文不做任何归一/改写）；`xbk_filter_store` 的本地回落实现 `CATEGORY_SCOPE_PREFIX_RE` 同步接受 `[:：]`——引擎与 store 两份判定面一致，生产控制台/qinglong 同形 deps 下全角前缀行同样按 `multi` 保存、不再触发 `compile_mismatch`。366e627 修补：只写前缀不给值的行（如单独一行「细类：」「细类:」）按普通行逐字保留、不改写其中的冒号——v3.543 初版「命中前缀即限定词行」把半角「细类:」单独成行剥空丢弃 ⇒ 引擎返回空数组、`compileRules` 出 `null`，而 store 计数仍记 `multi` ⇒ 保存 400 `compile_mismatch`、读回判 `corrupt` 的升级回归，本修补即为此而加。测试 test_filter_store 128 → 133（+5：全角保存/混用/行内冒号/console 同形 deps/只写前缀不给值），test_app_unit 401 → 402（新增 1 例，通过 401 / 跳过 1）。未改 legacy 判空、`checkCategory` 存在性闸门与重复前缀告警（0/9571 例，判不修）。下行为 v3.542 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.542 — 修 r1 审查的唯一 must_fix（CT1-3）：`大类:`/`细类:` 前缀行的保存与读回不再依赖注入引擎是否带 `splitCategoryScopedLines`——生产控制台/qinglong 同形 deps 下用本地同义实现识别前缀行，闸门 2/4 与 `compileRules` 同源，不再 400 `compile_mismatch` / 读回 `corrupt`；判定口径（catename_legacy 优先回落 catename）未动。测试 test_filter 964 → 965。下行为 v3.541 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.541 — 分类换代 PR #456 的 r0 审查两项 must_fix（只修缺陷，方向不变）。① 「大类:」「细类:」行在 cate_names/subcate_names 缺失时不再把 null 交给 RegExp.test（会被 String 化成字面量 'null'，`大类:.*`/`细类:.+` 这类模式会把无该字段的条目全挡 = 多挡）：`xbk_rules.matchesCompiled` 与 `xbk_filter.explainFilter` 的 matchOnce 同口径加守卫（缺字段即该行不命中），两份实现同步。② `pingbitime` 的「分类###天数」分类限定与 `pingbifenlei` 同口径走 catename_legacy：`checkTimeCompiled` 新增可选第 3 参 categoryText，`checkRegisterTime` 与 `explainFilter` 都传 `_categoryMatchText(group)`，判定与诊断（timeMatchedRule）同源、reason.rule 不再退化为空串；未传时维持旧口径。测试 test_filter 959 → 964（+5，含反向验证）。生产配置当前无前缀行、pingbitime='8'，上线零判定变化。下行为 v3.540 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.540 — 适配源站 2026-12-03 分类换代：分类屏蔽（pingbifenlei）判定改吃 catename_legacy（换代前旧三段串，官方脚本口径），字段缺失/空串/非字符串回落 catename；旧源（无该字段）判定逐字不变。① `xbk_filter` 新增 `_categoryMatchText`（legacy→catename 回落）与 `_categoryAltTexts`（cate_names/subcate_names），`checkCategory`、`explainFilter` 分类阶段与 `timeMatchedRule` 的分类限定统一走它们；展示/推送标题/通道/模板仍用 catename 新串。② `xbk_rules.compileRules` 为 pingbifenlei 新增行级限定词「大类:」「细类:」：只有出现前缀行才把该字段编译成 multi（scope=cate/subcate），不带前缀的行行为逐字不变；`matchesCompiled` 新增可选第 4 参 altTexts，不传时前缀行一律不命中（默认关闭）。③ `xbk_filter_store` 闸门 2/4 复用 `RuleEngine.splitCategoryScopedLines` 同源识别前缀行（否则合法配置会被判 compile_mismatch 拒绝保存）。④ 真数据回放（12-03 9,295 条逐条判定 / 4 日 41,617 条）：饮料规则 A 挡 1,959 → B 挡 692，其中 legacy≠饮料 1,300 条、A 下 1,045 条只因误挡而未被推；11-30/12-01/12-02 三日 A/B 差异 0。下行为 v3.539 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.539 — 推送模板新增 {纯文本内容}（正文纯文本，供复制按钮使用）+ 详情页三段间距收紧（CB2）。① `xbk_formatter` 新增 `{纯文本内容}`：由 `content_html`（缺失/空串回退 `content`）经现有 `htmlToMarkdown` 转文本后，按行裁掉末尾「原文链接：…」段（推送出口自己追加的尾巴，不属于正文）、去掉图片 `![alt](src)`、Markdown 链接降级为纯文本（`t !== u` ⇒ `t u`，否则只留 `u`）、去 `**` 与行首 `#`，最后做属性转义（ASCII `"` 先规范成 `'`——不能转 `&quot;`：推送出口会递归解码实体，`&quot;` 最终还原成裸引号截断 `data-clipboard-text`；再把 `&` `<` `>` 转实体、换行转 `&#10;`，裸换行会让复制结果多出空行）；懒计算守卫 `text.includes('{纯文本内容}')`，模板没用到时零成本（完全不跑 htmlToMarkdown）；`TPL_PLACEHOLDER_RE` 同步加入该键（漏加会让占位符原样输出，线上临时版踩过）。② `{Html内容}` 间距收紧：`getContentHtml()` 由 `${rawHtml}<br>&nbsp;<br>&nbsp;<br>原文链接：…<br>&nbsp;<br>&nbsp;<br>` 改为 `${rawHtml}<br><br>原文链接：<a …>`（无 URL 分支同口径 `${rawHtml}<br><br>原文链接：`），不再输出任何 `&nbsp;`，正文/原文链接/复制按钮三段紧凑。③ 默认 `template.content` 的按钮改为复制正文：`data-clipboard-text="{纯文本内容}"`、文案「复制正文」、样式补 `font-weight:600`（CB1 的 `{链接原文}` 保留，自定义模板仍可用）。④ `xbk_app` 的 `SUPPORTED_TPL_KEYS` 增加 `纯文本内容`，否则用默认模板启动会误报「模板含未知占位符」。⑤ 测试：`test_formatter` 新增 17 条（基线 153 → 170，`grep -c '^check('` = 170）——`{纯文本内容}` 相关 9 条（规格 5 条：正文+URL 且无「原文链接」/图片/`**`/`<a` 残留；`\"` `<` `&` 属性可整段捕获且引号规范成 `'`；换行编码为 `&#10;`；图片 URL 不进纯文本；`TPL_PLACEHOLDER_RE` 覆盖性。回归 3 条：正文自带方括号不误吞、括号/空格 URL 降级、`{Html内容}` 间距。A8 端到端 1 条：走真实出口解码链后属性仍整段可捕获）+ 截断后 copy 按钮完整性 4 条（2000 字正文重建完整标签且值可捕获/为正文前缀、2800 字要么完整要么整段省略且绝无未闭合属性、短正文逐字不变、切在实体中间去掉残缺实体）+ `stripEmptyCopyTag` 4 条（空值标签整段删并连带前导 `<br>`、有值不动、畸形原样返回、U+0130（İ）大小写折叠保长不错位）；删掉 map 项 ⇒ 9 条变红，还原后 170/170 全绿；默认模板契约与支持清单在 `test_utils_pure` / `test_filter` / `test_app_unit` 同步。⑥ 超长正文截断保护（用户可见）：新增 `Formatter.fitTrailingCopyTag`，`xbk_app.pushOne` 在 `truncateUtf16` 之后、v3.152 链接保留之前调用——尾标签被截断则裁到 `<copy` 之前用完整标签重建，`data-clipboard-text` 按剩余预算 `Utils.truncateUtf16` 截短并去掉尾部残缺实体（`&quot;`/`&#10;` 不被切半），预算 <120 字符整段省略按钮，短正文逐字不变；v3.152 补链的二次截断同口径。⑦ 复制正文引号（用户可见，r2/A8）：出口 `xbk_pusher` 对 desp 执行 `sanitizeDecodedHtml(decodeHtmlEntities(desp))`，递归解码到不动点 ⇒ `&quot;`/`&#34;`/`&#x22;` 必被还原成裸引号、`data-clipboard-text="…"` 在第一个引号处截断（10k 生产缓存 46 条正文含 `"`，端到端全截断）。故 `_plainTextAttr` 先把 ASCII `"` 规范成 `'` 再做 `&` `<` `>` 转义与 `&#10;` 换行编码，载荷里不再有会产生裸引号的字符；test_formatter 的 A8 端到端用例走真实出口链锁定。⑧ 纯图片帖空按钮（用户可见，r2/C2）：`content_html` 只有 `<img>`、`content` 空 ⇒ `{纯文本内容}` 为空串，模板照发 `data-clipboard-text=""` 的死按钮（10k 中 1143 条、11.4%）。新增 `Formatter.stripEmptyCopyTag`，`pushOne` 在 desp 定稿后（v3.152 补链之后、preview 之前）删掉空值 copy 标签及紧邻其前的一个 `<br>`（大小写不敏感，无闭合/无 `>` 原样保留，只删不改故长度仍 ≤ `contentMax`，text/title 不动）；test_app 纯图片帖用例锁定。下行为 v3.538 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.538 — 推送模板新增 {链接原文}（HTML 属性用的原样绝对 URL）+ 默认模板改 HTML + 复制按钮（CB1）。① `xbk_formatter`：占位符 map 新增 `{链接原文}`，值与 `{链接}` 同源（同一份 `Utils.safeUrl` 结果）但**不走** `_mdDestination` 的 Markdown 安全化——`{链接}` 对含空格/括号的 URL 会加 `<>` 包裹，放进 HTML 属性会破坏标签；`{链接原文}` 直接复用本文件已有的 `escUrl`（`&` / `"` / `<` / `>` 四字符 HTML 属性转义），不截断、不加引号；懒计算守卫 `text.includes('{链接原文}')` 与 `{链接}` 一致；空 URL / 危险协议（`javascript:`、`data:` 等）由 `Utils.safeUrl` 归零 ⇒ 属性值为空串，不留裸引号也不留可执行串。② `xbk_function_v3` 默认 `template.content` 改为 `{Html内容}<br><copy data-clipboard-text="{链接原文}" …>复制链接</copy>`（WxPusher 正文的复制按钮；`<copy>` 与 `data-clipboard-text` 不在 `sanitizeDecodedHtml` 的主动标签/事件属性清单内，清洗后原样保留）。③ `xbk_app` 的 `SUPPORTED_TPL_KEYS` 增加 `链接原文`，启动期不再误报「模板含未知占位符」。④ 测试：`test_formatter` 新增 4 条（属性内输出完整绝对 URL 且与 `{链接}` 形态不同 / URL 含 `"` `&` `<` 时属性转义后可解析回原值 / `sanitizeDecodedHtml` 不剥离 `copy`+`data-clipboard-text` / 危险协议与空值渲染成空属性），删掉 map 项即 3 条变红；`test_app_unit` 与 `test_filter` 的支持清单、默认模板契约同步。下行为 v3.537 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.537 — push.json 拉取改条件请求（ETag / If-Modified-Since）：内容未修改（304）的轮次整轮跳过。① `xbk_http.fetchJson` 新增 `options.withMeta`：开启时 200 额外返回 `headers.etag`/`headers.lastModified`，304 作为「未修改」结果 resolve（`notModified:true`、0 字节、不解析），**不传 withMeta 时行为一字不变**（304 仍按 XHTTP-06 抛 `HTTP_304`）；`withMeta` 从 options 摘下、不进 got 的请求选项。② `xbk_network.fetchData(options)` 新增 `conditional: { etag, lastModified }`（有 ETag 发 `If-None-Match`、只有 Last-Modified 才发 `If-Modified-Since`）与 `meta: true`（只回报验证码）；两者任一成立时返回 `{ notModified, data, etag, lastModified }`，304 是成功结果、不重试也不进失败归类；都不传时返回值与旧版完全相同（数组）。③ `xbk_app` 抓取阶段只在**内存**留 `etag`/`lastModified`/内容副本（`_conditionalFetch`，不落盘）：无副本（首次启动/重启/换源）不带条件头直接全量拉，200 刷新验证码，304 整轮早退——不 JSON.parse、不去重、不写判重缓存/近似去重窗口/日报累计、不推送、不推进任何水位，只写一行摘要（`reused=1` 可核对标记，计数全 0，控制台「最近运行」/运行历史照常）；「304 但本地无副本」等不可信 304 是护栏分支：最多无条件重拉一次，仍是 304 ⇒ 按协议异常处理（WARN+告警+下一轮强制全量），绝不静默跳过；上一轮留下待办（推送失败/被截断/摄入早退/取数后抛错/缓存未落盘）⇒ 下一轮强制不带条件头全量拉。④ 一键关闭 `XBK_CONDITIONAL_FETCH=0`（默认开启）：不带条件头、不认 304，请求与返回值与改动前逐字一致；另有周期兜底（`XBK_CONDITIONAL_FULL_FETCH_ROUNDS` 默认 360 轮 / `XBK_CONDITIONAL_FULL_FETCH_MS` 默认 1800000ms，任一先到即无条件全量拉一次）。⑤ 服务端不给验证码时两个字段清空 ⇒ 下一轮自动退回全量拉；3xx/5xx/解析失败仍走原错误与重试路径。⑥ `xbk_state_schema` 摘要行新增 `reused=1`（排在 `elapsed` 之后第一位，不挤占末 64 字符窗口），解析侧只展示不聚合。下行为 v3.536 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.536 — W3 收尾：写盘投影身份对齐 + 字节上限 `_f` 优先 + 控制台恢复投影 + drop 行投影（W5）。① 投影判据与 `getMessageIdentity` 同源：新增 `canDropBody(m, Utils)`——同一对象「原样」与「删掉 content/content_html 后」的身份 kind+key 必须相同才可丢正文；`toDiskEntry` 收紧为「原 id+url 齐全口径（字符串 id 改 trim() 判空）∩ canDropBody」，legacy「anon:<hex> id + 不可用 url」与空白 id 的 `_f` 不再被投影（原本删正文会把内容 anon 身份翻转成 id:anon:…，重启后 has() 变 false、saveBatch 重复收录、journal drop 回放 removed:0）；缺 url 的 `_f` 仍保留正文（既有行为不变）。② 条数/字节两条上限共用 selectEvictionIndices（先按数组序取 `_f`、不足再取其余最旧）：_trimCacheByBytes 不再按数组头 splice，字节到顶时不再挤掉最旧的已推送条目而留下最新 `_f`；产物仍 ≤ maxBytes、单条即超限仍返 null 且不记丢弃、被淘汰条目仍进 droppedOut（墓碑与 journal drop 语义不变）。③ 控制台恢复（console.js 唯一一处直写 push.json）改走 store 导出的 projectMessagesText（紧凑 JSON + 逐条 toDiskEntry，与 saveMessages 落盘同格式；解析失败返 null 走既有 write_failed 回滚）：真实 11-22 旧格式备份实测 11,071,546 → 5,144,492 B（−53.5%）、7,054 条 `_f` 正文 0 残留、非正文字段差异 0、身份翻转 0。④ journal 的 drop 行只留 id/url/timestamp（journalDropEntry，判据与投影同源），被淘汰的已推送条目不再把全文写进日志（w3b 实测单行 939 条 drop 带 523.7 KB）；不能脱离正文的身份原样保留，旧行读取兼容。⑤ scripts/console.js 净 0 行（6775），不新增依赖 / test_*.js / scripts/*.js。下行为 v3.535 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.535 — W4 有分块时不再编译整段正则（校验路径同样不编整段）。① `compileRules` 简单模式先切块，`blocks.length > 1` 即产出 `{ _type:'re', re:null, source, blocks }`、不再 `compileUserRegex(整段)`（`matchesCompiled` 只要 blocks 非空就只走块，整条正则在热路径 0 调用）；只切 1 块时保留 `re` 且 `blocks[0].re === re`（同一实例），blocks 缺失/为空仍回落 `re`。② `buildSimpleBlocks` 新增命名组保守守卫：任一行含 `(?P<` 或 `(?<` ⇒ 不切块（RE2 对整段重复命名组报 `duplicate capture group name`、逐块却能编，切块会把原本被跳过（判非法）的规则变活 = 判定面变宽 = 少推）。③ 新增 `RuleEngine.simpleSourceCompiles`，`validateConfig` 简单模式与 `FilterStore` 闸门 3 改走它（可切块即视同整段有效、只编块），否则校验路径会把 4k 分支的整条 RE2 编出来常驻 `_userReCache`，抵消本项收益。④ `xbk_filter._passIfMissing` 的 re 载荷条件放宽为「`re` 非 null **或** `blocks` 为非空数组」，两者都缺仍告警并保守放行；`explainFilter` 经 `matchesCompiled` 走块、不为此懒编译。实测（只读生产规则 r367 副本，`--expose-gc` 克隆进程，5 次取中位）：RE2 对象 **21 → 19**（按字段去重；整进程去重实例 15 → 13，两条 4k 分支主字段的前 6 块源码跨字段命中同一缓存键）、编译 RSS 增量 **7.8 → 4.4 MiB**、300 轮暖匹配后 RSS **91.3 → 88.7 MiB**、冷编译 **102.7 → 39.5 ms**；300 帖 × 7 字段判定 CPU p50 **7.085 → 7.275 ms**（min 6.42 → 6.48，在自身抖动内）；`validateFilterRules(fromDisk)` + `compileRules` 于线上规则：长度 >5,000 的源码编译 **0 次**（整段 15,905 / 15,806 字符从未构造；回退 `compileOk` 则 2 次）。`filter.hash` 冻结值不变。下行为 v3.534 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.534 — push.json 瘦身：`_f`（过滤未推）条目写盘只留身份 + 达 maxSize 时 `_f` 优先淘汰（W3）。① 写盘投影 `toDiskEntry`：`_f === true` 且 id（非空字符串/有限数字）+ url（非空字符串）齐全时，快照（saveMessages / _compact / 超限尾部恢复重建）与 journal 行（put 与 drop 数组）都不写 content / content_html；内存快照仍保存原对象（判重身份 / 过滤判定 / 控制台消息列表与统计口径一律不变），带正文的旧文件照常读入、下一次保存自然瘦身，缺 id/url 的 `_f` 保留正文兜底。② 条数淘汰 `trimMessagesToMaxSize`：超 maxSize 先淘汰 `_f`（同类内数组序最旧优先），不足再淘汰其余最旧，替换四处 splice(0, length-maxSize)；墓碑口径不变（仍跳过 `_f`）。③ `_trimCacheByBytes` 增加可选投影参数（逐条 sizes 与终稿同一条投影，避免按未瘦身字节多裁）。④ 补推预览降级：`POST /api/config/filter/preview` 读的是磁盘记录，`_f` 瘦身后无正文 ⇒ 正文类规则必然不命中；扫描窗口内 `noBody > 0` 即回 `available:false` + `code:'bodies_unavailable'`、`scanned`/`reEvalCount` 为 `null`、`atLeast:false`、`samples:[]`（附 `noBody` 条数），前端 `reEvalText` 与两处预览 meta 按 `code` 分两种文案（「旧记录已瘦身（无正文），无法估算本次补推数量」/「无法读取推送历史，本次不显示补推估算」）；不为预览恢复正文落盘。实测证据夹具（6,013,344 B / 5,685 条 / 2,274 条 `_f`）save 后 4,029,040 B（−33.0%）、JSON.parse 5 次口径中位 17.29 → 13.47 ms（单独 9 次口径中位 10.36 ms）、320 条 has() 探针差异 0。上版 v3.533 — 控制台接口与轮询优化（W2，四个子项各自可独立回退）。① run.log 读取+解析记忆化：`readStatus` / `readTrends` / `readRunHistory` 此前各读一遍 672 KB run.log、各 split 一次、各跑一遍 `parseRunSummaryLine`（取证 `/api/status` 每拍 52.5 ms CPU，`parseRunSummaryLine` 占 22.9%），本版把「读 → 切行 → 逐行摘要 → 轮界归属 → 按日聚合 → 尾窗指纹」收进唯一入口 `readRunLog()`，键为 `(dir, maxBytes, tail, dev, ino, size, mtimeMs, ctimeMs)`、只留最近 1 份；解析仍只走 `parseRunSummaryLines` / `deriveRunStatsFromParsed`（单一来源），`report.state` / `channel-health.state` 不缓存（每拍整读、超限仍 tooLarge）。实测（20 次 `process.cpuUsage` 均值，真实生产 cache run.log 967,159 B / 8,888 行）：`readStatus` 38.80 → 4.21 ms CPU（9.2×），刨掉 4.17 MB diagnostics 的 1 MiB 尾读后同一份 948,400 B / 8,718 行副本：缓存命中 0.41 ms，但每轮 `resetRunLogParseStats()` 的强制冷读仍 25.1 ms（origin/main 同夹具 45.5 ms，仅 ≈1.8×；83× 只是「新命中态 vs 旧冷读」的上限口径）——run.log 每轮追加即改签名（dev/ino/size/mtime/ctime）⇒ 命中立即失效，稳态收益主要来自同一次轮询里 status+trends+run-history 共用同一份解析（以及文件确实未变时的再次读）。② `/api/logs` 默认改为「尾部 ≤2000 行且 ≤256 KiB」窗口（按整行从尾部累加，绝不按字节切 UTF-8）+ 内容哈希 ETag/304：实测（同一份 948,400 B / 8,718 行夹具）默认响应 957,142 → 223,341 B（−76.7%）、br6 后 9,850 B，304 为 0 字节；`?list=1` 与 `?file=&page=&size=` 行为字节级不变，前端默认取尾部窗口并新增「跳到最新」。③ SSE 不压缩：`/api/stream` 与 `/api/runs/stream` 加回归断言（`Accept-Encoding: gzip, deflate, br` 下都不得出现 `Content-Encoding`）；Caddy `00-compress.caddy` 目前只排除 `/api/stream`，`/api/runs/stream` 的排除属运维项（RUNBOOK 第 5 项）。④ 前端 tick 两级闸：`TICK_MERGE_MS=1000` 合并窗（1 s 内多次 tick 只刷一次）+ `AUTO_REFRESH_MIN_MS=15000` 自动刷新下限 ⇒ 稳态 3600/15 = 240 次/h（旧实现实测 720 次/h），手动刷新不经闸；轮询 effect 只在节奏值真变时重建定时器、补发只由调度开关触发（`locking` 翻转不再白打请求）；`/api/auto` 轮询 2 s → 5 s（`AUTO_POLL_MS`，1,800 → 720 次/h）。下行为 v3.532 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.532 — 控制台静态资产去注释 + Node 侧 br(q11)/gzip(9) 预压（W1）。① 去注释：JS/MJS 用 acorn 的 onComment 取语法树认定的注释区间，把注释替换成**等长空白**（换行一个不删 ⇒ 行号/列号与源码完全一致，堆栈还对得上；字符串里的 `//` 与正则里的 `/*` 由解析器保证不误判），解析失败一律抛错（fail-closed，不许「跳过去注释继续伺服」）；CSS 剥 `/* … */`，跳过字符串字面量与 `\` 转义、未闭合即抛错。② 版本哈希按**剥离后**字节算（sha256 前 16 位）⇒ 注释一改 URL 就换，旧 immutable 缓存不会指向新字节。③ 每份资产预生成 br（BROTLI_PARAM_QUALITY=11）与 gzip（level 9），serveStatic 按 Accept-Encoding 协商：br 显式 q>0 且不低于 gzip 时发 br（同 q 取 br），否则 gzip q>0 发 gzip，否则 identity；Content-Encoding / Content-Length / ETag（`-br` / `-gz` 后缀）/ `Vary: Accept-Encoding` 与 304 命中全部按**实际发送的表示**对齐。实测量（TZ=UTC，16 份资产全量）：raw 835,678 → 699,444 B（−16.3%）、br 237,844 → 138,281 B（−41.9%）、gzip 289,661 → 164,316 B（−43.3%）；pages.js 单件 324,315 → 270,291 B、br 86,244 → 50,761 B（−41.1%）；buildAssetStore 26.4 → 1,269 ms/进程（br q11 1.12 s + acorn 剥离 0.37 s，启动一次性，页面 TTFB 不受影响）。边界：Caddy 控制台路由仍是 `header_up -Accept-Encoding`，但该头只摘客户端请求头、Go 反代 transport 会向上游补回 gzip ⇒ 经公网边缘时 Node 发的是 gzip 变体（ETag 带 `-gz`），Caddy 解压后再 br6 重压（最终 ETag 带 `-gz-br` 后缀）；Node 的 br 变体只在直连 127.0.0.1/隧道时生效，去掉该头才省掉这次解压重压（运维项，不在本版）。下行为 v3.531 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.531 — O4 小项打包（五项互相独立、各自可回退出红）：① channel-health.state 写前比较：内容与磁盘逐字节相同就跳过原子写（inode/mtime 不变），实测真实 fs + 真实 writeAtomic 写 5.50~8.91 ms → 跳过 0.27~0.31 ms（中位省 5.2~8.6 ms/轮，93% 轮次命中；计数器/告警时间/恢复认领一变必写）。② report.state 保留每轮 tmp+rename 原子提交但跳过两次 fsync（writeAtomic 新增 options.durable=false），104 B 原子写 4.71~9.45 → 0.155~0.190 ms（省 4.6~9.3 ms/轮）：进程崩溃仍安全，只有整机掉电可能丢最后一次 +1；**不做 60 秒去抖**——那要跨轮内存态，而常驻 worker 每轮 _resetRunState 会清 _reportMemoryStateByPath，窗口内会丢计数。③ TLS 预热连接固定夹到 2（PREWARM_TLS_CONNECTIONS，min(resolveParallelWindow,2)）：5 s/轮 ⇒ 120 → 24 条/分钟，96.6% 空转轮不再空开 8 条；首次推送最多多 1 个握手 RTT。④ run.log 摘要行 elapsed 之后新增 `pp=<ms>`（preprocessMs，保留 1 位小数）：插在全部尾部片段**最前**，既有字段到行尾的距离不变（parseRunSummaryExtras 只看末 64 字符窗口），解析器不读 pp、旧行照常解析。⑤ 用户正则编译缓存按规则 revision 整表清空（clearUserRegexCache）：_userReCache 旧条目按源码键只增不减（实测 50 轮×7 条不清 = 256 条上限，每轮清峰值 7），同 revision 内不清以保证「同一份规则重复编译仍命中同一实例」。下行为 v3.530 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.530 — O3 判重身份索引的 validUrl 进程内命中缓存：常驻 worker 每 5 s 一轮，每轮都按 3,713 条历史重算身份四索引，其中 validUrl 6.98 µs/条（贵在 safeUrl 3.09 + isDangerousUrl 2.66，normUrl 只 0.17 µs——只 memo normUrl 省不到 3%）⇒ 每轮 26 ms、100% 轮次都在付。本版在 createUtils 闭包内给 validUrl 加实例级有界 LRU：键=原始 URL 字符串（纯函数，字符串→返回值一一确定；非字符串不进缓存）、值=最终返回值（归一化 URL 或 ''，危险/非法结果一并缓存，判定不受影响），上限 20,000、命中 delete+set 移到最近使用位、写满淘汰最旧；不落盘、不随规则保存清空、进程重启自然为空，getMessageIdentity 与 saveBatch 共用同一 Utils 实例即共用同一份（不另建模块）。实测（TZ=UTC、process.cpuUsage 中位、3,713 条真实身份=push.json 3,182+journal 首 531 put）：四索引重建 24.7~27.1 → 1.51~1.62 ms（16~17×，min 1.29）、identOf 全量身份 22.8~23.2 → 1.0 ms（22~24×）；冷态首轮 24.6~26.2 → 25.4~28.6 ms（+1~3 ms，一次性）。等价性：3,713 条身份 valid/kind/key/idKey/url 0 差异、3,713 个 URL 0 差异、50 条构造危险/畸形样本 0 差异。残余风险：热态 1.51~1.62 ms 中位未严格达 spec ≤1.5 ms（超 0.7%~8%，最好样本 1.29 ms 已达标），剩余约 0.8 ms 不在 validUrl（身份拼装 ~0.5 + 四索引 Set ~0.34），要再降需复用身份索引（另项）；内存上限约 2~3 MB。下行为 v3.529 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.529 — O2 简单模式正则拆块：整字段 `a|b|…` 的巨型 alternation 在 RE2 约 1,300 个顶层分支处建不出 DFA、整条回退 NFA（成本 ∝ 分支数 × 文本长度），本版按行切成 ≤600 分支的块、逐块短路。边界与 joinSimpleRegexLines 同一份行拆分口径（SIMPLE_LINE_SPLIT_RE + trim + 丢空行），单行自身 >600 分支的巨行独占一块（混进别的行会让整块 163~196 µs vs 单独 2.1 µs），块数 >512 退化为每 1,000 分支一块并只告警一次；matchesCompiled 逐块 _safeTestText、任一命中立即 true，blocks 缺失/非数组/空数组回落整条 re（旧编译产物与手搓 { _type:'re', re } 的契约逐字不变）。compiled.re 仍是整段原文编译的整条正则、source 仍是整段原文（诊断 ruleHash 与既有断言口径不变），_type 仍为 re（compileStateOf 仍输出 keyword=re）；安全网：某行括号不配平/行尾悬挂反斜杠、行内出现无作用域内联标志 (?i)（RE2 里它会改掉其后整段的标志）、\Q…\E 引用块跨行（两块各自编译都能成功、语义却不同）、或某块编不出来（跨行未闭合分组）⇒ 整字段不切块、退回原来的整条正则，判定逐字不变。实测（TZ=UTC，同机 CPU 时间、3 轮各 7 样本取中位）：真实规则 r365（标题 4,088 / 正文 4,073 分支、7 块/字段）20 条两字段 matchesCompiled 33.2~33.8 → 0.55~0.67 ms（50~61×）、explainFilter 整轮 33.7~34.4 → 0.87~1.00 ms（34~39×）；160k×2 夹具（41,360/41,519 分支、71 块/字段）343~406 → 1.67~1.97 ms（203~207×）；3,182 条真实帖 + 6,094 条规则行正样本的 explainFilter passed/reason.stage 0 差异。代价：冷编译 69.6 → 93.8 ms（+24 ms，一次性）、热编译 0.98 → 2.06 ms、600~1,300 分支窄带多出 1 次块调用（≈+1.4 µs/字段）。下行为 v3.528 及更早版本头 *******
//* ******* 线报酷推送脚本 v3.528 — O1 规则签名短路：常驻 worker 每 5.3 s 一轮、覆盖文件一天只改约 2 次，却每轮重读 82 KB + 深校验 + 两次编译 + 无条件原子重写 filter.hash；本版按 (dev,ino,size,mtimeNs,ctimeNs) 签名判定「没变就复用上一轮的 active/编译产物/filterHash」（不读文件、不深校验、不重编译、不写 LKG），每 60 轮按内容 sha256 兜底复核一次，filter.hash 内容不变不写盘——实测 _runPrepare：82 KB 生产规则 9.40 ms → 0.88 ms；CJK 160k×2（1000 行/字段、942 KB）63.6 ms → 6.44 ms、真实整行拼装 160k×2（159,998/159,591 字符、820 KB）83.2 ms → 7.42 ms（均未达 spec ≤5 ms，稳态残余是 writeAppliedSnapshot 每轮重读 942 KB applied 快照，归 O4）；旧口径 33.5 ms → 2.45 ms 只对应 ASCII 322 KB 夹具（复跑 25.5 → 0.92 ms）；filter.hash 8.42 ms → 0.056 ms/轮；上版 v3.527 — 交替闸按字段分档（主字段 5,000 / 其余 1,000），修「1,057 个 | 把一份已在跑的合法规则锁在保存之外」；上版 F4（把上限抬到 1 MiB / 主字段 160,000，并把「读面 / 草稿 / 大字段编辑」一起收口：① 默认 softCap 512 KiB → **1 MiB**（`FILTER_DEFAULT_SOFT_CAP_BYTES`），公式能摊到 167,000 但主字段对外数字钉在 `FILTER_MAIN_CHARS_MAX = 160,000`（spec/文档/前端文案/GET limits 共用同一个数，8 MiB 覆盖也不再上浮）；容量文件 schema 1 → **2**，换代即按当前默认重算并重写——否则升级后两侧都「以文件为准」沿用上代钉住的 512 KiB，新默认永不生效；② 前端大字段分页：单字段 >100 KiB（102,400 码元；前端固定常量 `FILTER_FIELD_PAGED_CHARS`，不随 `limits`/softCap 漂移）默认渲染只读分页预览（`<pre class="fr-paged-lines">`、每页 2000 行、`fieldPageOf` 切页、页码越界夹取），点「编辑全部」才换成可写 textarea（4× CPU 节流实测：160k 字符 textarea 327.9 ms vs 分页预览 70.6 ms、切页 70.6 ms）；③ 草稿只存 dirty 字段（本机 localStorage 与服务器 PUT 同一口径；11 个字段全按 perField 上限填满也只有 333,410 码元、三份 ≈1.0 M 码元约占 5M 码元配额 20%，增量为 5 MiB 配额留余量并省掉每 500 ms 的全量序列化），恢复时以当前生效值为底 `mergeFilterDraft`；④ `GET /api/config/filter?view=merged` 只下发一份规则（override 退化成 overrideFields、applied 只留元信息，实测 1,732,633 B → 867,137 B）并走 `sendJsonConditional`（规则没变 304）；保存响应不再回吐整份 filter，只回 revision/diff/deduped + 去重字段的 `dedupedFilter`（实测 160,000×2 字符保存往返 884.5 ms 首存 / 423 ms 稳态，<8 s 验收）；响应形状搬进 store 的 `buildFilterGetPayload`（`scripts/console.js` 净 −22 行，mutation 尾部 part13 6680）：assertshape C8 r8（computed 键否定判据 / 负面扫描面恢复字符串面 + 键名解析横扫）：v3.385 错误边界的「不混用 getDerivedStateFromError」只读 `key.name`，`static ['getDerivedStateFromError'] ()` 与 `const GDSE = 'getDerivedStateFromError'; static [GDSE] ()` 整类放行（preact 边界与 componentDidCatch 双轨）；新增 `literalTextOf` / `stringConstTableOf` / `memberKeyOf`（test_console.js:112-150）统一解析 Property / MethodDefinition / PropertyDefinition 的键（标识符、字面量、`['k']`、模块内字符串常量 `[K]`），否定判据改成三类键名一起数；C7-052 ④ 的两条负面判据原本扫 7 个模块整份源码，被收窄成注释语料后把旧措辞写进字符串字面量不再报错——扫描面恢复为「注释 ∪ 全部前端模块字符串 / 模板静态段」（正向两条仍只看注释）；同判据横扫本包 44 个改写块：41 处键名判据改写 40 处 + 空 catch 否定改 memberPathEndsWith，15 处成员访问型正向存在判据按不同形状保留；反向验证（副本）：computed 字面量键 / computed 常量键 / format.js 字符串注入三处破坏均 375/1 变红（红点 @16472 / @17777），c8c6955 套件同破坏 376/0 放行、origin/main 旧套件 375/1，还原 cmp 一致后 376/0；白名单 total 427 / test_console.js 56 未变；生产逻辑一行未改；v3.527：交替闸按字段分档（主字段 5,000 / 其余 1,000，`maxAlternationsOfField` 唯一取档口），修「线上 1,057 个 | 让控制台任何保存都被 400 too_many_lines 拒回」，测试新增线上形状回归用例 *******

/* eslint promise/param-names: off */ // new Promise(r => ...) 短参数名为项目既有风格

/* eslint no-control-regex: off, no-new: off */ // 控制字符正则用于脱敏、new RegExp 用于配置正则合法性验证（均有意）
// 按职责分层：配置 → 工具 → 格式化 → 规则 → 过滤 → 缓存 → 网络 → 推送 → 主流程

'use strict'

const crypto = require('node:crypto') // SonarCloud S7772：优先 node: 前缀内置模块
const os = require('node:os') // 内置模块零副作用，不影响「加载链零写盘」（批次④ 4.1：通知自检消息带主机名）

// ============================================================
// ♻️ 常驻 worker 模式（P3）：`node xbk_function_v3.js --worker`
// ============================================================
// 控制台常驻一个本进程，每轮从 stdin 读一行命令、把结果摘要写成一行 JSON 到 stdout。
// 关键约束：stdout 只走协议（控制台按行解析），业务日志一律改道 stderr——否则
// console.log 会把 JSON 协议行搅碎，控制台永远等不到结果。改道必须在任何业务代码
// 打印之前完成，故放在模块顶部（此时还没有任何模块级日志）。
const WORKER_MODE = require.main === module && process.argv.slice(2).includes('--worker')
if (WORKER_MODE) {
  const util = require('node:util')
  const stderrWrite = process.stderr.write.bind(process.stderr)
  const toStderr = (...parts) => {
    try { stderrWrite(util.format(...parts) + '\n') } catch (e) { /* 日志失败不影响本轮 */ }
  }
  console.log = toStderr
  console.info = toStderr
  console.debug = toStderr
}

// ============================================================
// ⏱️ 启动性能诊断（仅 XBK_PROFILE=3 收集，不改变默认行为）
// ============================================================
const PROFILE3 = process.env.XBK_PROFILE === '3'
const PROFILE3_BOOT_START = process.hrtime.bigint()
const PROFILE3_BOOT_MARKS = []

// ReDoS 防护：优先用 Google RE2（线性时间无回溯）；不支持反向引用等特性时回落原生 RegExp。
let RE2C = null
try { RE2C = require('re2') } catch (e) { RE2C = null }
const _reCache = new Map()
// P1-04（收尾）：RE2 → V8 回落不再无声。safeRe 在生产热路径上被每条内部正则调用，逐条打印会刷屏，
// 故进程内只在**首次**回落时告警一次，内容含模式源码与失败原因，运维据此定位哪条模式失去线性防护。
// 通道沿用 RE2_MISSING_WARNING 的 console.warn；模式串与原因经既有脱敏通道
// xbk_failure_policy.summarizeError（redact 屏蔽凭据 + 折叠换行 + 截断）后再输出。
let _re2FallbackWarned = false
function warnRe2Fallback (src, error) {
  if (_re2FallbackWarned) return
  _re2FallbackWarned = true
  try {
    const pick = (value) => { const info = summarizeError(value); return typeof info.message === 'string' ? info.message.slice(0, 200) : '' }
    console.warn(`⚠️ RE2 编译失败，已回落 V8 原生 RegExp（RE2 的线性时间防护对该模式不成立）——模式：${pick(src)}；原因：${pick(error) || '未知原因'}`)
  } catch (e) { /* 告警自身失败不得影响回落路径 */ }
}
const safeRe = (src, flags) => {
  const k = src + '\u0000' + flags
  let r = _reCache.get(k)
  if (r) return r
  if (RE2C) { try { r = new RE2C(src, flags); _reCache.set(k, r); return r } catch (e) { warnRe2Fallback(src, e) /* 反向引用等不支持特性：回落 V8，但留一次告警 */ } }
  r = new RegExp(src, flags)
  _reCache.set(k, r)
  return r
}

// 用户配置正则不允许在缺少 RE2 时回退到 V8 原生 RegExp：复杂模式可能阻塞单线程事件循环；内部固定正则仍由 safeRe() 处理。
// ⚠️ RE2 兼容性（取舍说明）：RE2 为线性时间、无回溯，因此不支持 V8 的部分语法——反向引用 /(a)\1/、lookbehind、
// 命名捕获组的部分写法等。装了 re2 后，原本在 V8 下可用的这类用户正则可能编译失败被跳过（有告警），表现为规则
// 静默不生效；未安装 re2 时同样跳过（不回退 V8），不存在「不装就能用反向引用/lookbehind」的选项——只能改写为 RE2 兼容语法，这是「防 ReDoS 卡死事件循环」的刻意取舍。
// C1-023：编译失败原因曾被内部 catch 吞掉，调用方只剩「无效或环境不支持」的泛化告警——三种失败（源码非字符串 /
// 未安装 re2 / RE2 语法不支持）的处置完全不同，故经 onError 回传，供调用方写进告警与 run.log，不再有无原因的失败。
// C6-009：同一用户模式在单轮运行里被重复编译——zkt_gjc 先编译一次判空、随即又交给 whitelistFilter 重建，
// validateConfig 与 compileRules 对同一条规则也各编译一次。故按 (源码, 标志) 做有限缓存：命中原样返回
// 同一 RE2 实例，超限淘汰最旧键（Map 插入序，FIFO），防动态关键词把缓存撑爆。编译失败不缓存（保留
// 每次 onError 回传原因的行为）；带 g/y 的模式有 lastIndex 状态，共享实例会改变调用方可见语义，故不缓存
// （现有调用方标志均为 'i'，不受影响）。
// v3.531（O4-5）缓存生命周期：进程内按 (源码,标志) 复用，**规则 revision 变化时由 App 整表清空**
// （_runPrepare 见 revision 变化即调 clearUserRegexCache）——每次保存约 7 个新键，单条大字段规则的编译
// 产物各约 1 MB；不清则每次保存的旧条目永不归还（实测 140 次保存 RSS 68 → 198.6 MB）。同一 revision
// 内不清，重复编译同一份规则仍命中缓存（不退化）。
const USER_RE_CACHE_MAX = 256
const _userReCache = new Map()
function compileUserRegex (source, flags = 'i', onError) {
  const fail = (reason) => { if (typeof onError === 'function') onError(reason); return null }
  if (typeof source !== 'string') return fail(new Error('正则源码不是字符串'))
  if (!RE2C) return fail(new Error('当前环境未安装可用的 re2，用户配置正则被跳过'))
  const flagText = String(flags) // 缓存键必须含标志：同源码不同标志是两个不同的正则
  const key = source + '\u0000' + flagText
  const cached = _userReCache.get(key)
  if (cached) return cached
  try {
    const re = new RE2C(source, flags)
    if (!/[gy]/.test(flagText)) {
      _userReCache.set(key, re)
      if (_userReCache.size > USER_RE_CACHE_MAX) _userReCache.delete(_userReCache.keys().next().value)
    }
    return re
  } catch (e) { return fail(e) }
}

// v3.531（O4-5）：规则 revision 变化时整表清空（App 调用；仅测试/诊断直接调用）。生产不在每轮清——
// 同一 revision 内必须复用，否则等于关掉缓存。
function clearUserRegexCache () {
  _userReCache.clear()
}

// 只读观测口（测试/诊断用，生产不调用）：当前缓存条数。
function userRegexCacheSize () {
  return _userReCache.size
}

function isRe2Available () {
  return Boolean(RE2C)
}

const RE2_MISSING_WARNING = '⚠️ 当前环境未安装可用的 re2，用户过滤正则将被跳过，以避免 V8 原生 RegExp 阻塞事件循环。建议执行：npm install re2'

// 跨进程防重：re2 缺失提醒用按天命名的状态文件 + wx 独占创建（cron 每次运行为新进程，
// 仅靠进程内 flag 防不住每天多次提醒）；文件已存在 = 今天已提醒过，同一环境最多每天提醒一次。
const RE2_WARN_STATE_FILE = 're2warn.state'

function profile3NowMs () {
  return Number(process.hrtime.bigint() - PROFILE3_BOOT_START) / 1e6
}
function profile3BootMark (name) {
  if (PROFILE3) PROFILE3_BOOT_MARKS.push({ name, ms: profile3NowMs() })
}
function profile3Require (name, loader) {
  if (!PROFILE3) return loader()
  const started = profile3NowMs()
  const value = loader()
  const now = profile3NowMs()
  PROFILE3_BOOT_MARKS.push({ name: `require:${name}`, ms: now, deltaMs: now - started })
  return value
}

// ============================================================
// 📦 外部依赖
// ============================================================
const fs = profile3Require('fs', () => require('node:fs'))
const { fetchJson } = profile3Require('xbk_http', () => require('./xbk_http'))
const { prewarmDns, prewarmTls } = profile3Require('xbk_agents', () => require('./xbk_agents'))
const { isRegularOrMissing, readSafeTextResult, writeAtomic, writeAtomicIfAbsent } = profile3Require('xbk_storage', () => require('./xbk_storage'))
const { summarizeError, RETRYABLE_CODES, classifySummary } = profile3Require('xbk_failure_policy', () => require('./xbk_failure_policy'))
const path = profile3Require('path', () => require('path'))
// 版本号一致性由 package.json、文件头和 CHANGELOG 的测试自动校验
// 缺 package.json、坏 JSON 或 version 字段非法（null/空串/非字符串且非有限数值）时回退 '3.x'（移植性防御）
let PKG_VERSION = '3.x'
try { const v = profile3Require('package.json', () => require('./package.json')).version; PKG_VERSION = (typeof v === 'string' && v.trim() !== '') ? v.trim() : (typeof v === 'number' && Number.isFinite(v) ? String(v) : '3.x') } catch (e) { /* package.json 缺失/坏 JSON 时用默认 */ }

// 推送模块（xbk_sendNotify_slim → got）是启动最重的依赖（约 300ms）。
// 主流程只在真正推送前才用到它——延迟到接口返回后再加载（首推前），
// 与接口拉取并行进行，减少冷启动路径上的串行等待。
// 测试（test_app/test_filter）在 require 主模块前预置 require.cache mock——
// 若模块尚未加载，延迟加载会在推送阶段才命中 mock 缓存（require.cache 已就绪），
// 语义一致；这里保留顶层同步 require 兼容性探测：同步加载过的直接复用。
let notify = null
let notifyLoading = null
function getNotify () {
  if (notify) return Promise.resolve(notify)
  if (!notifyLoading) {
    // 只检查已加载的缓存，不能用 require() 探测：require() 本身会同步执行模块，
    // 那样会在接口请求发出前加载推送模块，直接抵消延迟加载收益。
    let notifyPath
    try {
      notifyPath = require.resolve('./xbk_sendNotify_slim')
    } catch (e) {
      // v3.235：模块缺失时不在此同步抛（曾导致 getNotify() 同步崩溃、.catch 来不及接住，
      // 主流程中断）——与旧行为一致，延迟到推送阶段以 promise 形式真实报错。
      notifyLoading = Promise.resolve().then(() => profile3Require('xbk_sendNotify_slim', () => require('./xbk_sendNotify_slim')))
        .then((mod) => { notify = mod; return notify })
        .catch((err) => { notifyLoading = null; throw err })
      return notifyLoading
    }
    const cached = require.cache[notifyPath]
    if (cached && cached.loaded && cached.exports) {
      notify = cached.exports
      return Promise.resolve(notify)
    }
    // 真实模式：接口请求已发出后再在微任务中同步 require，加载与网络并行；
    // 主流程不等待它（首推前 await getNotify() 才汇合）。
    notifyLoading = Promise.resolve().then(() => profile3Require('xbk_sendNotify_slim', () => require(notifyPath)))
      .then((mod) => { notify = mod; return notify })
      .catch((e) => { notifyLoading = null; throw e })
  }
  return notifyLoading
}

// ============================================================
// ⚙️ Config — 配置层
// ============================================================
const Config = {
  domain: 'https://new.ixbk.net',

  api: {
    // v3.94：domain 尾斜杠防御——`https://x.com/` + 路径曾拼成 `//plus/...` 双斜杠 404
    // R2：domain 非字符串（数字/对象脏配置）→ 空串（避免 getter 内 .replace 崩溃）
    get pushUrl () { return `${(typeof Config.domain === 'string' ? trimTrailingSlashes(Config.domain.trim()) : '')}/plus/json/push.json` }, // v3.158: domain trim
    timeout: 5000,
    retry: 2
  },

  filter: {
    // v3.176：默认不再携带个人过滤配置（'美妆' 曾硬编码于此——克隆用户意外继承屏蔽）。
    // 需要屏蔽分类请自行配置，例如：pingbifenlei: '大类:美妆个护'
    pingbifenlei: '',
    pingbibiaoti: '',
    zhanxianbiaoti: '',
    pingbibiaotiplus: '',
    pingbineirong: '',
    zhanxianneirong: '',
    pingbineirongplus: '',
    pingbilouzhu: '',
    zhanxianlouzhu: '',
    pingbilouzhuplus: '',
    pingbitime: '5'
  },

  keyword: {
    zkt_gjc: ''
  },

  timing: {
    // pushInterval：推送间隔（毫秒）。顺序模式=全局逐条间隔；并行模式=每 worker 完成后的补位间隔
    // （并行全局速率 = parallelLimit × interval；20 条量级 + 自动重试兜底，不构成频控问题——已知取舍）
    pushInterval: 0,
    finalWait: 0
  },

  // 推送模式：sequential=顺序逐条 | parallel=并行滑动窗口(默认)
  // parallelLimit：并发上限；并行模式下完成一条立即补下一条，0=按消息总数作为窗口（夹取口径唯一实现在 xbk_app.resolveParallelWindow：取整 / 0→消息总数 / 上限 50 / 兜底 1）
  // titleMax/contentMax：推送截断长度（v3.69 可配置；各通道 API 限制不一，如 Server酱 title 限 32 字符）
  push: {
    mode: 'parallel',
    parallelLimit: 10,
    titleMax: 100,
    contentMax: 3000,
    // v3.129：单次推送上限（防接口异常返回海量 → 推送风暴/长时间运行；正常 ~20 条无影响）
    maxPerRun: 100
  },

  // 推送模板（v3.68 可配置）：title=标题、content=内容；默认值与历史硬编码完全一致。
  // 支持占位符：{分类名} {分类ID} {标题} {链接} {链接原文} {日期} {时间} {楼主} {类目} {价格} {商城} {品牌} {图片} {Html内容} {Markdown内容} {纯文本内容}
  // v3.538（CB1）：默认模板改为 HTML + 复制按钮，{链接原文} 是给 HTML 属性用的原样绝对 URL
  // （{链接} 走 Markdown 安全化，含括号/空格时带 <> 包裹，放进属性会破坏标签）。
  // v3.539（CB2）：按钮改复制**正文**——{纯文本内容} 是正文纯文本（已做属性转义与换行编码），
  // WxPusher 详情页里「复制正文」比「复制链接」更贴合用户诉求；{链接原文} 仍保留给自定义模板。
  template: {
    title: '【{分类名}】{标题}',
    content: '{Html内容}<br><copy data-clipboard-text="{纯文本内容}" style="display:inline-block;padding:10px 18px;border-radius:999px;background:#07c160;color:#fff;font-size:15px;font-weight:600;text-decoration:none">复制正文</copy>'
  },

  cache: {
    // v3.120 上限 100 → 10000：真实接口 N 固定 ~20 条，查询量 N×M=20 万次可接受（实测 35ms）
    maxSize: 10000,
    dir: 'xianbaoku_cache'
  },

  // v3.123：接口异常告警——接口挂/密钥失效时主动通知本人（防"跑了但没推没人知道"）
  // enabled: 开关；intervalMs: 限频（同错误间隔内不重复轰炸，默认 1 小时）
  alert: {
    enabled: true,
    intervalMs: 3600000
  },

  // v3.125：运行日报——每天一条推送汇总（前一天统计），不用翻 run.log
  report: {
    enabled: true
  },

  // 通道健康：仅记录正常线报推送的通道结果；健康告警自身不反哺状态，避免告警递归。
  channelHealth: {
    enabled: true,
    consecutiveFailures: 3,
    intervalMs: 3600000
  },

  // 过滤诊断：每轮将屏蔽/保护决策追加到缓存目录的 NDJSON 文件，供跨轮排查。
  diagnostics: {
    filterLog: {
      enabled: true,
      maxDetailsPerRun: 100,
      includePassed: false
    }
  },

  // 磁盘余量监测：仅告警，不阻断推送；不支持 statfs 的旧 Node/平台自动跳过。
  storage: {
    minFreeBytes: 50 * 1024 * 1024
  }
}

// ============================================================
// 🔧 Utils — 工具层
// ============================================================
const {
  FILTER_FIELDS,
  DEFAULT_MAX_SIZE,
  STATE_TEXT_MAX_BYTES,
  MESSAGE_CACHE_MAX_BYTES,
  TOMBSTONE_MAX_KEYS,
  TOMBSTONE_MAX_BYTES,
  TOMBSTONE_LOCK_STALE_MS,
  trimTrailingSlashes,
  normalize,
  createUtils
} = profile3Require('xbk_utils', () => require('./xbk_utils'))
const Utils = createUtils({ fs, safeRe })
// Utils 内部调用链（含 _decodeNumeric）由此单例承载；_decodeNumeric 仍由 Utils.decodeHtmlEntities 调用。

// ============================================================
// 🔄 Formatter — 格式化层（纯函数，不修改输入参数）
// ============================================================
const { createFormatter } = profile3Require('xbk_formatter', () => require('./xbk_formatter'))
const Formatter = createFormatter({ Utils, safeRe })

// ============================================================
// 📐 RuleEngine — 规则引擎层
// ============================================================
const { createRuleEngine } = profile3Require('xbk_rules', () => require('./xbk_rules'))
const RuleEngine = createRuleEngine({ Utils, FILTER_FIELDS, compileUserRegex, isRe2Available })

// ============================================================
// 🎯 FilterEngine — 过滤引擎层
// ============================================================
const { createFilterEngine } = profile3Require('xbk_filter', () => require('./xbk_filter'))
const FilterEngine = createFilterEngine({ Utils, RuleEngine, FILTER_FIELDS, compileUserRegex })

// ============================================================
// 💾 MessageStore — 缓存管理层
// ============================================================
const { createMessageStore } = profile3Require('xbk_message_store', () => require('./xbk_message_store'))
const MessageStore = createMessageStore({
  Config,
  Utils,
  fs,
  path,
  crypto,
  normalize,
  storage: { readSafeTextResult, writeAtomic, writeAtomicIfAbsent, isRegularOrMissing },
  constants: {
    DEFAULT_MAX_SIZE,
    MESSAGE_CACHE_MAX_BYTES,
    TOMBSTONE_MAX_KEYS,
    TOMBSTONE_MAX_BYTES,
    TOMBSTONE_LOCK_STALE_MS
  }
})

// ============================================================
// 🌐 Network — 网络请求层
// ============================================================
const { createNetwork } = profile3Require('xbk_network', () => require('./xbk_network'))
const Network = createNetwork({
  Config,
  Utils,
  fetchJson,
  prewarmDns,
  getNotify,
  crypto,
  RETRYABLE_CODES,
  PKG_VERSION,
  PROFILE3,
  logger: console
})

// ============================================================
// 📤 Pusher — 推送层
// ============================================================
// C8-006：只注入工厂真正解构的依赖。此前这里还传了 looksLikeHtmlLinear（第三个键）——出口门槛
// 在 v3.273 换成 looksLikeHtmlEnvelope 后，createPusher 早已不再解构它，这个注入是死接线：工厂静默
// 丢弃、却让测试把「注入 3 键」钉成参数契约（test_utils_pure.js 的 pusherArgKeys）。
// looksLikeHtmlLinear 仍保留**导出**：它不是死代码，test_filter.js 用它锁定「不跨界」语义（遇到 <
// 就跳过，与宽松包络 looksLikeHtmlEnvelope 有意不同），只是生产链已不再用它当出口门槛。
const { createPusher, looksLikeHtmlLinear } = profile3Require('xbk_pusher', () => require('./xbk_pusher'))
// 注入面只留工厂真正解构的两个键（looksLikeHtmlLinear 只用于本文件的导出面，见下方 module.exports）
const Pusher = createPusher({ Utils, getNotify })
// ============================================================
// 🗂️ FilterStore — 过滤规则覆盖文件存储层
// ============================================================
// 只读存储层（不反向 require 本文件，避免循环依赖）；App.run 每轮走 loadFilterRulesCached：签名不变即复用，不读盘。
const FilterStore = profile3Require('xbk_filter_store', () => require('./xbk_filter_store'))

// ============================================================
// 🚀 App — 主流程层
// ============================================================
const { createApp, formatRunBusyLine } = profile3Require('xbk_app', () => require('./xbk_app'))
const App = createApp({
  Config,
  Utils,
  Formatter,
  RuleEngine,
  FilterEngine,
  MessageStore,
  FilterStore,
  Network,
  Pusher,
  fs,
  path,
  crypto,
  readSafeTextResult,
  writeAtomic,
  isRegularOrMissing,
  STATE_TEXT_MAX_BYTES,
  DEFAULT_MAX_SIZE,
  RE2C,
  RE2_WARN_STATE_FILE,
  RE2_MISSING_WARNING,
  summarizeError,
  PROFILE3,
  PROFILE3_BOOT_MARKS,
  prewarmDns,
  prewarmTls,
  getNotify,
  PKG_VERSION,
  trimTrailingSlashes,
  compileUserRegex,
  // v3.531（O4-5）：规则 revision 变化时整表清空用户正则编译缓存（App 在 _runPrepare 里调）。
  clearUserRegexCache
})
profile3BootMark('module-load-complete') // 时点：全部本地模块 require 与工厂构造之后（此前放在文件头版本兜底处，会让 boot 画像漏计这段装配耗时）

async function runSingleEntry (app = App) {
  const summary = await app.run()
  // R1：run 级锁 busy（另一进程正在跑同一缓存目录）**不是失败**——打一行提示、退出码保持 0，
  // 也不进 classifySummary 的失败分支（它的 failed=0 本就会返回 null，这里显式早退是为了
  // 让「本轮跳过」在 cron 日志里可读，而不是一片空白）。
  if (summary && summary.skipped === true) {
    console.log(formatRunBusyLine(summary))
    return summary
  }
  // 单次入口与常驻入口统一失败语义：App.run 保持返回摘要兼容，
  // 但待推送项全部失败时设置非零退出码，不能让调度器误认为成功。
  try {
    // C6-010：classifySummary 与顶层 profile3Require 同一来源，此处不再 require 一次
    const decision = classifySummary(summary)
    if (decision) {
      console.error(`程序运行失败（${decision.reason}）：${decision.kind === 'permanent' ? '不可恢复' : '可重试'}`)
      process.exitCode = 1
    }
  } catch (e) {
    // 失败分类模块异常时保守设置非零，避免全失败被静默吞掉。
    // P3（审查 2026-09-15）：原实现只置非零、不输出任何信息，调度器只能看到「退出码 1
    // 但日志里没有失败原因」，无法与「确实失败」区分。与非零退出码同点补一条诊断。
    console.error('失败分类判定异常，保守置非零退出码:', Utils.safeErrorText(e, Utils.safeText(e, '未知错误')))
    process.exitCode = 1
  }
  return summary
}

// provider 返回的错误文本即使经过 safeErr 脱敏仍可能含 ANSI/OSC 终端控制序列（可清屏、
// 改标题）——自检在终端跑，所有打印前必须剥掉。D2-S14：旧实现只剥了成功路径的
// `✅/❌` 行，main guard 的 catch（失败汇总）原样打印，provider 仍能控制终端。
// 模块级而非 runNotifyTest 内局部：失败路径也要用同一实现。
const stripTerminalCtrl = (s) => String(s)
  // OSC 序列：ESC ] … 直到 BEL 或 ST（ESC \）
  .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, '')
  // CSI 序列：ESC [ 参数字节…终止字节
  .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
  // 残余 C0/C1 控制字符（TAB/换行除外）
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')

// ── 通知自检（批次④ 4.1）：纯推送面动作，绝不触发抓取/写缓存/写 run.log ──
// 只允许出现在直跑入口 main guard 的早退分支；落入 runSingleEntry 会真跑一轮。
// args 参数化（默认 process.argv.slice(2)）供进程内测试注入，避免改全局 argv。
async function runNotifyTest (args = process.argv.slice(2)) {
  // 防线7 互斥（fail-closed）：自检是真实发送，拒绝在 dry-run 语义下执行。
  // argv 与 env 双查：qinglong 入口以 XBK_DRY_RUN=1 表达 dry-run，一并拒绝防语义混淆。
  // D2-S15：环境变量判据必须与真实运行同一口径（xbk_app.js 只在 === '1' 时进 dry-run）。
  // 旧实现把任何非空串（XBK_DRY_RUN=0/false/no）都当 dry-run，于是「显式关闭 dry-run」
  // 的部署反而自检被拒、普通运行却真跑——同一变量两种语义。
  if (args.includes('--dry-run') || process.env.XBK_DRY_RUN === '1') {
    console.error('❌ --notify-test 与 --dry-run 互斥：通知自检是真实发送动作，拒绝执行（fail-closed）')
    process.exitCode = 1
    return
  }
  const notify = await getNotify() // 缺 got 时以 promise reject 冒泡 → 顶层 catch（脱敏后提示部署命令）
  // 固定测试消息：标题 + 版本 + 上海戳（与 xbk_app._localStamp 同款 sv-SE/Asia/Shanghai 口径，
  // console.js cancel 留痕同形态）+ 主机名——用户可核对到达时间与来源机器。
  const stampFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  const title = 'xbk-push 通知自检'
  const desp = `版本 v${PKG_VERSION}\n时间：${stampFmt.format(new Date())}（Asia/Shanghai）\n主机：${os.hostname()}\n\n收到本条仅代表该渠道送达（--notify-test 会对每个渠道各发一条；其他渠道是否成功以命令行汇总为准）。内容固定，不含线报数据。`
  // 防线4 HITOKOTO 抑制：开关只读模块级 push_config.HITOKOTO（slim 开启条件 true/'true'），
  // 临时置禁 + finally 恢复；自检消息必须内容固定且零额外外部请求。push_config 是 slim 导出的同一活对象。
  const savedHitokoto = notify.push_config.HITOKOTO
  notify.push_config.HITOKOTO = 'false'
  let result
  try {
    // 防线3 单次广播：sendNotify 一次调用 allSettled 并发全渠道，每渠道恰一份。
    // 逐渠道循环 Pusher.send 会让每渠道收 N 份——绝不可循环。
    result = await Pusher.send(title, desp)
  } finally {
    notify.push_config.HITOKOTO = savedHitokoto
  }
  // 结果汇总（防线5）：successfulChannels/failures 直接送渠道粒度（sendNotify 返回形态），
  // failures[].message 已是 slim safeErr 脱敏产物；禁止 console.log(e)/JSON.stringify(e)。
  const okChannels = Array.isArray(result && result.successfulChannels) ? result.successfulChannels : []
  const failures = Array.isArray(result && result.failures) ? result.failures : []
  console.log(`通知自检完成：成功 ${okChannels.length} 个渠道，失败 ${failures.length} 个渠道`)
  for (const ch of okChannels) console.log(`  ✅ ${stripTerminalCtrl(ch)}`)
  for (const f of failures) {
    const status = f && f.statusCode ? `（HTTP ${f.statusCode}）` : ''
    console.log(`  ❌ ${stripTerminalCtrl((f && f.channel) || '未知渠道')}：${stripTerminalCtrl((f && (f.message || f.code)) || '发送失败')}${status}`)
  }
  // 退出码口径 D3：≥1 渠道成功 → 0；否则 1（全失败路径走不到这里——sendNotify 抛
  // ALL_CHANNELS_FAILED/NO_CHANNEL_CONFIG → 顶层 catch；此处兜底空数组形态）。
  process.exitCode = okChannels.length > 0 ? 0 : 1
}

// ============================================================
// ♻️ 常驻 worker 入口（P3）
// ============================================================
// 每轮开始前把「一次性 spawn 每轮天然从零」的进程内状态复位。逐项（run() 依赖的可变状态）：
//   · _re2FallbackWarned（本文件）——RE2 回落告警的一次性闸门，复位后与每轮新进程一样可再告警一次；
//   · App 的限频/告警去重表（_diskWarningAt / _logRotateBackoffByPath / _archiveWarnAtByKey /
//     _weekMarkerWarnAtByKey / _alertLastAtByPath / _reportMemoryStateByPath / 通道健康锁状态 /
//     channelRecoverClaimSeq）——见 xbk_app._resetRunState；
//   · FilterEngine 的两个编译缓存（键随配置内容变化，清空只为与新进程口径一致）；
//   · Formatter 的单槽 attrSpanCache（避免把上一轮的整份 HTML 挂在常驻进程里）；
//   · MessageStore 的告警去重标记（warnedEnvDir/warnedEnvOverride/_journalWarned/_residualTombstoneWarned）。
// **有意不复位**：MessageStore._memoryCache（常驻方案要复用的热数据，另有磁盘签名新鲜度校验）、
//   _verified/_readFailed（读写闸门，提前复位会放大误写风险）、xbk_agents 的 DNS 在飞计数
//   （+1/-1 必须在真实回调里结算，清零会把计数减成负数）。规则由 createApp 闭包 rulesReuse
//   跨轮复用（签名命中即连 active/compiled/hash/warnings 一起复用，每 60 轮按内容复核，
//   只认本进程、不落盘），故不在 worker 轮间复位。
// 返回值 { steps } 是**逐项**复位摘要：每一项只由它自己那条复位语句生成（「复位调用」与「该项
// 摘要」写在同一语句内），所以单独删掉 5 条语句中的任意一条，摘要必缺该项、被复位状态也不会被
// 清空——test_worker_protocol.js 的逐项用例因此能逐条咬住每个调用点。
// XBK_WORKER_TRACE_RESET=1 时把同一份摘要写进 stderr（stdout 是协议通道）：
//   [worker] reset-run-state steps=re2,app,filter,formatter,message-store
// 真实 --worker 连跑两轮的接线用例逐轮断言五项明细齐全（痕迹行不再是无条件固定字符串）。
function resetRunStateForWorker () {
  const steps = []
  // 登记器的条件读的是**该项复位调用自己的返回值**（不是常量），调用与登记仍留在同一条语句里。
  const record = (name, done) => { if (done === true) steps.push(name) }
  // ⚠️ 每条复位调用必须与它自己的 record(...) 留在**同一条语句**里：删掉任一语句时该项从 steps 消失。
  // 不要改成「先统一复位、再无条件 push 固定清单」——那样删掉调用点也照样全绿（P3 审查 must_fix）。
  // re2 项：复位动作包进一个函数，登记的值就是该函数**自己读回的运行期状态**（`!变量`，不是常量比较，
  // Sonar S6638 由此消除）。把函数体里的赋值改成 true，`!true` 为 false ⇒ re2 从 steps 消失、对应
  // 逐项用例当场变红——「删掉/改坏这条语句 → 该项消失」的可咬性保持不变。
  const resetRe2FallbackWarned = () => { _re2FallbackWarned = false; return !_re2FallbackWarned }
  record('re2', resetRe2FallbackWarned())
  record('app', App._resetRunState())
  record('filter', FilterEngine._resetRunCaches())
  record('formatter', Formatter._resetRunCaches())
  record('message-store', MessageStore._resetRunWarnings())
  if (process.env.XBK_WORKER_TRACE_RESET === '1') console.error(`[worker] reset-run-state steps=${steps.join(',')}`)
  return { steps }
}

// 摘要必须能安全序列化（一条异常对象/循环引用不能让整条协议行丢失）。
function safeSummaryForWorker (summary) {
  try { return JSON.parse(JSON.stringify(summary)) } catch (e) {
    const picked = {}
    // R1-r4 #4：白名单必须含**轮次判据**，不能只有计数：`skipped` 是控制台认「本轮因 RUN_BUSY
    // 跳过」的唯一机器信号（scripts/console.js 的 autoRunOutcome），`lockReleaseFailed` 是常驻
    // worker 停机判据。旧白名单只有 total…cacheSaved，兜底一旦触发（summary 里混进循环引用等），
    // busy 轮被降级成「ok + exitCode 0」——控制台按成功清 auto.fails、清降级态并打印「✅ 自动运行
    // 已恢复」，正是 v3.422 修掉的那个缺陷重新出现。
    // R1-r5 #1：`sentinelReleaseFailed`（接管哨兵没删掉）同理是停机判据，兜底时不能丢。
    for (const key of ['total', 'dedup', 'filtered', 'truncated', 'pushed', 'failed', 'cacheSaved',
      'skipped', 'reason', 'lockReleaseFailed', 'sentinelReleaseFailed']) {
      const value = summary ? summary[key] : undefined
      if (value === null || ['number', 'boolean', 'string'].includes(typeof value)) picked[key] = value
    }
    // holder 是浅对象（{ pid, startedAt }）：只搬这两个数值，不把任意对象透传进协议行。
    const holder = summary ? summary.holder : null
    if (holder && typeof holder === 'object' && Number.isSafeInteger(holder.pid)) {
      picked.holder = {
        pid: holder.pid,
        startedAt: Number.isSafeInteger(holder.startedAt) ? holder.startedAt : null
      }
    }
    return picked
  }
}

async function runWorkerCommand (line) {
  let command
  try { command = JSON.parse(line) } catch (e) {
    return { reply: { ok: false, error: '命令不是合法 JSON' } }
  }
  if (!command || typeof command !== 'object' || Array.isArray(command)) {
    return { reply: { ok: false, error: '命令必须是 JSON 对象' } }
  }
  if (command.cmd === 'exit') return { stop: true, status: 0 }
  if (command.cmd !== 'run') return { reply: { ok: false, error: `未知命令：${String(command.cmd)}` } }
  const args = Array.isArray(command.args) ? command.args : []
  if (args.length > 0) {
    // --dry-run / --notify-test 的入口语义与「无参数单轮」不同（argv/env 分支），
    // 绝不能在这里静默降级成一次真实运行——fail-closed 交给控制台走一次性 spawn。
    return { reply: { ok: false, error: '常驻 worker 只支持无参数单轮运行（args 必须为空）' } }
  }
  resetRunStateForWorker()
  const startedAt = Date.now()
  const prevExitCode = process.exitCode
  process.exitCode = 0
  let summary
  try {
    summary = await runSingleEntry()
  } catch (e) {
    const info = summarizeError(e)
    process.exitCode = prevExitCode
    // 与一次性 spawn 一致：抛错即进程以 1 退出（下一轮控制台自动重启 worker）。
    return { reply: { ok: false, error: info.message || '本轮运行异常' }, stop: true, status: 1 }
  }
  const exitCode = process.exitCode === 1 ? 1 : 0
  process.exitCode = prevExitCode
  // R1-r4 #1：锁释放失败必须让 worker 退出，与上面 catch 同形状。锁会以**本进程 pid** 留在盘上，
  // 下一轮 _acquireRunLock() 只看到「持有者还活着（就是自己）」⇒ busy ⇒ runSingleEntry 返回
  // skipped:true；旧实现仍回 {ok:true, exitCode:0}，控制台按 busy 只加一次 auto.busyRuns 就完了
  // （不清也不报错、不重启 worker）——永久空转、零推送、零报错，还把原因归给一个并不存在的并发进程。
  // 现在返回 stop:true + 退出码 1：worker 退出，控制台下一轮拉起新进程，新进程按「持有者已死」
  // 接管那把残留锁（与 qinglong/xbk_push.js 的 permanent 停机语义一致）。
  if (summary && summary.lockReleaseFailed === true) {
    return {
      reply: {
        ok: false,
        error: '本轮 run 锁释放失败：run.lock 仍以本进程 pid 留在缓存目录，继续常驻会每轮被判「已有运行」而永久跳过；按失败退出，由控制台重启新进程接管'
      },
      stop: true,
      status: 1
    }
  }
  // R1-r5 #1：接管哨兵（run.lock.takeover）没删掉同理——它以**本进程活 pid** 留在缓存目录，
  // 此后该目录下所有入口的接管都会被 readRunLockState 判成 busy（「已有运行在跑（pid=自己）」），
  // 死锁再也接管不了。App.run 内部会先尝试按「本进程残留」回收，回收不掉才把事实标出来；到这一步
  // 说明回收也失败了，继续常驻只会永久空转 ⇒ 按失败退出，由控制台重启新进程（pid 变了 ⇒ 哨兵按
  // 陈旧可回收）。
  if (summary && summary.sentinelReleaseFailed === true) {
    return {
      reply: {
        ok: false,
        error: '本轮接管哨兵释放失败：run.lock.takeover 仍以本进程 pid 留在缓存目录，继续常驻会让后续接管永远被判「已有运行」；按失败退出，由控制台重启新进程回收'
      },
      stop: true,
      status: 1
    }
  }
  return {
    reply: { ok: true, summary: safeSummaryForWorker(summary), exitCode, roundMs: Date.now() - startedAt }
  }
}

function startWorkerEntry () {
  const readline = require('node:readline')
  const out = process.stdout
  // 控制台被 kill 后管道会 EPIPE：这些错误事件不接就是未捕获异常（会把本轮结果行吞掉）。
  out.on('error', () => {})
  process.stdin.on('error', () => {})
  let rl = null
  // exit 只能走一次：`rl.close()` 会**同步**触发下面的 'close' 处理器，而那个处理器里也会调
  // finish(0)。没有这道闸时「失败路径 stop:true + status:1」会被紧随其后的 finish(0) 覆盖成
  // 退出码 0（实测：加闸前释放锁失败那一轮本该 exit 1、实际 exit 0）——控制台只看协议行，
  // 所以一直没人发现；但 SYSTEM_CONTRACT.md 承诺的是「常驻入口走失败路径 ⇒ 退出码非零」。
  let finishing = false
  const finish = (status) => {
    if (finishing) return
    finishing = true
    try { if (rl) rl.close() } catch (e) { /* 已关闭 */ }
    process.exit(status)
  }
  const writeLine = (payload) => new Promise((resolve) => {
    try { out.write(JSON.stringify(payload) + '\n', () => resolve()) } catch (e) { resolve() }
  })
  rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  const queue = []
  let running = false
  let inputClosed = false
  const drain = async () => {
    if (running) return
    running = true
    while (queue.length > 0) {
      const line = queue.shift()
      if (String(line).trim() === '') continue
      const outcome = await runWorkerCommand(line)
      if (outcome.reply) await writeLine(outcome.reply)
      if (outcome.stop) {
        running = false
        finish(outcome.status || 0)
        return
      }
    }
    running = false
    if (inputClosed && queue.length === 0) finish(0) // stdin 关闭即退出
  }
  rl.on('line', (line) => { queue.push(line); drain().catch(() => finish(1)) })
  rl.on('close', () => { inputClosed = true; if (!running) finish(0) })
}

if (WORKER_MODE) {
  startWorkerEntry()
} else if (require.main === module) {
  const cliArgs = process.argv.slice(2)
  // 审查 D2-M2（#232）：旧实现只认精确的 `--notify-test`，`--notify-test=1` 这类近似写法
  // 会静默落进 runSingleEntry() —— 生产上就是真抓取 + 真推送 + 写缓存。改为前缀分发；
  // 其余未识别的 `--` 参数一律 fail-closed，绝不让拼写错误变成一次真实运行。
  const notifyArg = cliArgs.find((a) => a === '--notify-test' || a.startsWith('--notify-test='))
  if (notifyArg) {
    // 批次④ 4.1：通知自检早退分支——必须在 runSingleEntry() 之前分发，
    // 否则掉进完整抓取/推送/缓存流程（自检变成真跑一轮）。
    runNotifyTest(cliArgs).catch(e => {
      // 统一脱敏出口：summarizeError 承诺不抛且 message 已 redact + 截断；
      // 绝不 console.log(e)/JSON.stringify(e)（error.options/response 可能带 URL query 凭证）。
      // C6-010：用顶部 profile3Require 注入的 summarizeError，不再 require 一次（会遮蔽模块级绑定）
      const info = summarizeError(e)
      console.error(`通知自检失败：${stripTerminalCtrl(info.message || '未知错误')}`)
      if (Array.isArray(info.failures)) {
        for (const f of info.failures) {
          const status = f && f.statusCode ? `（HTTP ${f.statusCode}）` : ''
          console.error(`  ❌ ${stripTerminalCtrl((f && f.channel) || '未知渠道')}：${stripTerminalCtrl((f && (f.message || f.code)) || '发送失败')}${status}`)
        }
      }
      if (info.name === 'MODULE_NOT_FOUND' || /Cannot find module/.test(info.message || '')) {
        console.error('依赖缺失：请先执行 npm ci --omit=dev --ignore-scripts')
      }
      process.exitCode = 1
    })
  } else if (cliArgs.some((a) => a.startsWith('--'))) {
    const unknown = cliArgs.filter((a) => a.startsWith('--'))
    console.error(`❌ 未识别参数：${unknown.join(' ')}；直跑入口仅支持 --notify-test（试运行请用 XBK_DRY_RUN=1 环境变量），拒绝执行（fail-closed）`)
    process.exitCode = 1
  } else {
    runSingleEntry().catch(e => {
      console.error('程序运行失败:', Utils.safeErrorText(e, Utils.safeText(e, '未知错误')))
      process.exitCode = 1
    })
  }
}

// ============================================================
// 📤 导出（供测试用）
// ============================================================
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    listfilter: FilterEngine.listfilter.bind(FilterEngine),
    explainFilter: FilterEngine.explainFilter.bind(FilterEngine),
    filterByKeyword: FilterEngine.filterByKeyword.bind(FilterEngine),
    validateConfig: RuleEngine.validateConfig.bind(RuleEngine),
    tuisong_replace: Formatter.tuisong_replace.bind(Formatter),
    htmlToMarkdown: Formatter.htmlToMarkdown.bind(Formatter),
    looksLikeHtmlLinear,
    isMessageInFile: MessageStore.has.bind(MessageStore),
    appendMessageToFile: MessageStore.save.bind(MessageStore),
    getFileName: MessageStore.getFileName.bind(MessageStore),
    fetchData: Network.fetchData.bind(Network),
    // 主流程（集成测试用）
    run: App.run.bind(App),
    runSingleEntry,
    runNotifyTest,
    // 推送层（测试/扩展用）
    Pusher,
    // 补充导出（供更全面的测试）
    whitelistFilter: FilterEngine.whitelistFilter.bind(FilterEngine),
    compileRules: RuleEngine.compileRules.bind(RuleEngine),
    // 校验路径专用（validateConfig / FilterStore 闸门 3）：有分块形态时只编块、不编整段。
    simpleSourceCompiles: RuleEngine.simpleSourceCompiles.bind(RuleEngine),
    // FILTER-01：规则「实际编译生效」指纹。App.run 把它折进 filter.hash；控制台保存规则后
    // 要用**同一口径**算摘要，否则两边 hash 永远不相等（控制台的那份成了无意义的纯配置摘要）。
    compileStateOf: RuleEngine.compileStateOf.bind(RuleEngine),
    matchesCompiled: RuleEngine.matchesCompiled.bind(RuleEngine),
    checkTimeCompiled: RuleEngine.checkTimeCompiled.bind(RuleEngine),
    saveBatch: MessageStore.saveBatch.bind(MessageStore),
    init: MessageStore.init.bind(MessageStore),
    decodeHtmlEntities: Utils.decodeHtmlEntities.bind(Utils),
    filterHash: Utils.filterHash.bind(Utils),
    anonKey: Utils.anonKey.bind(Utils),
    hasValidId: Utils.hasValidId.bind(Utils),
    getMessageIdentity: Utils.getMessageIdentity.bind(Utils),
    normUrl: Utils.normUrl.bind(Utils),
    safeUrl: Utils.safeUrl.bind(Utils),
    validUrl: Utils.validUrl.bind(Utils),
    daysComputed: Utils.daysComputed.bind(Utils),
    // 过滤子方法
    checkRegisterTime: FilterEngine.checkRegisterTime.bind(FilterEngine),
    checkCategory: FilterEngine.checkCategory.bind(FilterEngine),
    checkFields: FilterEngine.checkFields.bind(FilterEngine),
    // 规则解析内部方法
    _splitLines: RuleEngine._splitLines.bind(RuleEngine),
    // UTF-16 安全截断（代理对感知）
    truncateUtf16: Utils.truncateUtf16.bind(Utils),
    // 统一数值配置转换（供常驻入口复用，保持字符串环境变量与主流程同一语义）
    num: Utils.num.bind(Utils),
    safeText: Utils.safeText.bind(Utils),
    safeErrorText: Utils.safeErrorText.bind(Utils),
    sanitizeDecodedHtml: Utils.sanitizeDecodedHtml.bind(Utils),
    // ReDoS 防护检测（嵌套量词）
    hasNestedQuantifier: RuleEngine.hasNestedQuantifier.bind(RuleEngine),
    // 过滤规则覆盖文件的读路径深度校验（console GET / qinglong --check 与 App.run 同口径）
    compileUserRegex,
    // v3.531（O4-5）：用户正则编译缓存的观测口与清空口（App 在规则 revision 变化时调后者；
    // 生产入口不直接调，导出供测试/诊断）。
    clearUserRegexCache,
    userRegexCacheSize,
    _normalizeReInput: RuleEngine._normalizeReInput.bind(RuleEngine),
    // 缓存内部方法
    getFilePath: MessageStore.getFilePath.bind(MessageStore),
    _ensureFileExists: MessageStore._ensureFileExists.bind(MessageStore),
    readMessages: MessageStore.readMessages.bind(MessageStore),
    saveMessages: MessageStore.saveMessages.bind(MessageStore),
    Config,
    // v3.258：导出 App 供测试直接打内部方法（_enabledFlag 等纯函数）
    App,
    // P4（CodeAnt）：导出 MessageStore 供墓碑身份一致性测试直接验证四类身份 × 各判重入口
    MessageStore,
    // v3.418（P3 审查 must_fix）：常驻 worker 复位面的最小导出。
    // resetRunStateForWorker 的返回值是逐项摘要（steps），用例逐项断言五项齐全 + 每项脏状态真被清空；
    // workerResetHooks 只补外部拿不到的三样：模块级 _re2FallbackWarned 闸门（let，无法从外部置真/
    // 读取）与它清空的两个单例（Formatter 的单槽 attrSpanCache 在闭包里、FilterEngine 的两个 Map
    // 只在单例上）。生产路径不读 workerResetHooks。
    resetRunStateForWorker,
    // R1-r4 #4：常驻 worker 摘要兜底白名单的**纯函数**导出。协议级用例要验证「JSON.stringify 抛错
    // 时 skipped/holder/lockReleaseFailed 仍在」，而在进程内全局替换 JSON.stringify 会连协议行
    // 自身的序列化一起打坏（writeLine 也用它）。生产路径不读这个导出。
    safeSummaryForWorker,
    workerResetHooks: {
      setRe2FallbackWarned: (value) => { _re2FallbackWarned = Boolean(value) },
      isRe2FallbackWarned: () => _re2FallbackWarned,
      FilterEngine,
      Formatter
    }
  }
}
