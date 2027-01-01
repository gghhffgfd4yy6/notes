'use strict'

/**
 * 食品每斤价（元/500g）通用解析器（v3.562 从离线验证稿移植）。
 * 纯函数、不做任何 IO/联网、不读文件、不按 id/标题硬编码；只吃 { title, content } 文本。
 * 口径宁缺毋滥：拿不准（skip）一律不返回价格，由调用方隐藏每斤价。
 *
 * 纯函数：evaluate({title, content, catename}) -> {
 *   status: 'computed' | 'skip',
 *   yuan_per_jin: number | null,
 *   total_price: number | null,
 *   total_weight_g: number | null,
 *   reason: string | null,      // skip 原因
 *   evidence: string
 * }
 *
 * 规则要点（宁缺毋滥）：
 *  - 只看 title / content；content 仅用于消歧（单件价/总价、下单件数、整单净重）。
 *  - 500g = 1斤；质量单位 g/克/kg/千克/公斤/斤/两。
 *  - 规格×数量（500g*2袋、200g*10盒*3箱、125g×20盒×2提、12盒×100g）逐级相乘；
 *    买一送一/买一赠一/拍一赠一 重量×2；任选N件/拍N件 按件数乘（正文出现单件价/
 *    需买N件/元每袋等单位价信号时不乘，按单件计）。
 *  - 标题已写“X元/斤 / X元一斤 / 每斤X”直接采用，不再重复乘件数。
 *  - “共W”/“净重W”优先作为总净重；带箱/含箱/毛重且没有净重一律 skip。
 *  - 只有体积(ml/L)、只有件数/只数/果径、非食品、无价格或重量不确定 -> skip。
 *  - 多段组合（A+B 各带重量）相加；多个互不相同的重量无法判定 -> skip。
 */

// 进入解析器前的硬上限：超长数字串会让正则回溯成 O(n²)（8000 位标题实测 2.3s）。
// 解析器只看标题前 512 字与正文前 512 字（覆盖现网食品来源正文最大 414 字）；截断先于
// normalize，保证归一化也不会吃进整篇长文。
const MAX_TITLE_CHARS = 512
const CONTENT_EVAL_CHARS = 512

const UNIT_G = {
  kg: 1000,
  KG: 1000,
  Kg: 1000,
  kG: 1000,
  千克: 1000,
  公斤: 1000,
  g: 1,
  G: 1,
  克: 1,
  斤: 500,
  两: 50
}

// 拉丁单位后不能紧跟字母（避免 5GB / 5mL 之类），但允许 "5kgx2" 的 x 连接符；
// 中文单位（斤/两/克…）后可跟字母（如 "5斤J级"）。
const UNIT_ALT = 'kg|KG|Kg|kG|千克|公斤|g|G|克|斤|两'
const LATIN_GUARD = '(?!(?:[A-WYZa-wyz]|[xX](?!\\d)))'
const W_UNIT = '(?:(?:kg|KG|Kg|kG|g|G)' + LATIN_GUARD + '|千克|公斤|克|斤|两)'
const W_SRC = '(\\d+(?:\\.\\d+)?)\\s*(' + W_UNIT + ')'

const W_RE = new RegExp(W_SRC, 'g')
const NET_PER_RE = new RegExp(
  '净重\\s*(\\d+(?:\\.\\d+)?)\\s*(' + UNIT_ALT + ')\\s*/\\s*(袋|盒|包|瓶|罐|桶|箱)'
)
const NET_RE = new RegExp(
  '净\\s*(?:重|含量|虾|肉|果)?\\s*(\\d+(?:\\.\\d+)?)\\s*(' + UNIT_ALT + ')(?![A-Za-z])'
)
const GONG_W_RE = new RegExp('共\\s*(\\d+(?:\\.\\d+)?)\\s*(' + UNIT_ALT + ')(?![A-Za-z])')
const CRAB_RE = new RegExp(W_SRC + '\\s*[×xX*＊]\\s*(\\d+)\\s*对\\s*(\\d+)\\s*只', 'g')
const BEFORE_RE = new RegExp(
  '(\\d+)\\s*(袋|盒|包|瓶|罐|桶|箱|件|提|组|杯|串|支|根|条|枚|颗|只|个|片|对)([^0-9+×xX*＊]{0,16}?)\\s*[*×xX＊]\\s*' + W_SRC,
  'g'
)
const AFTER_RE = new RegExp(
  W_SRC + '\\s*(约)?\\s*(\\d+)\\s*(袋|盒|包|瓶|罐|桶|箱|件|提|组|杯|碗|串|支|根|条|枚|颗|只|个|片|对)',
  'g'
)

// 单果克重/果径（不是整箱净重）剥离
const FRUIT_SIZE_RE = /(?:单果径|单果|单颗|单个|单只|单条|单片|单粒|单枚|单包|单袋|单盒|单瓶|中大果|特大果|大果|中果|小果)\s*\d{1,3}(?:\.\d+)?(?:\s*[-~—]\s*\d+(?:\.\d+)?)?\s*(?:g|G|克|mm|cm|两)(?:起|\+)?/g
// 营养成分/电子产品等噪声克数剥离
// 营养成分噪声：只有“小克数(<100g)”才可能是蛋白/钙等营养宣称，避免误剥 250g 等高重量
const NOISE_RE = /(?<!\d)(\d{1,2}(?:\.\d+)?)\s*(?:g|G|克)(?:乳铁蛋白|乳蛋白|酪蛋白|高钙|蛋白|蛋白质|脂肪|碳水|钙|乳清|膳食纤维|益生菌|(?:DHA|EPA)(?![A-Za-z]))|(?<!\d)(\d{1,2}\.\d+)\s*(?:g|G|克)(?=\s*(?:水牛|纯牛|牛|羊|奶|脱脂|全脂))|(?:\d+(?:\.\d+)?)\s*G(?:B)?\s*(?:网口|手机|内存|运行|显存|WiFi|wifi)/g

const PER_JIN_RE = /(\d+(?:\.\d+)?)\s*元\s*\/\s*斤|(\d+(?:\.\d+)?)\s*元\s*一\s*斤|每斤\s*(\d+(?:\.\d+)?)/

const GROSS_RE = /带箱|含箱|毛重|连箱|箱重/
const BONUS_RE = /买一[送赠]一|买1[送赠]1|买一送1|买1赠1|拍一赠一|拍1赠1/
const VOLUME_RE = /\d+(?:\.\d+)?\s*(?:ml|mL|ML|毫升|[lL]|升)(?![A-Za-z])/

// 非食品关键词（成分/品类/服务等；宁漏勿错，避免误伤食品）
const NONFOOD_TERMS = [
  '肥皂', '香皂', '药皂', '透明皂', '硫磺皂', '内衣皂', '洗脸皂', '洗衣皂',
  '皂(?!角)', '洗衣液', '洗衣粉', '洗衣凝珠', '凝珠', '留香珠', '柔顺剂', '漂白',
  '彩漂', '还原剂', '爆炸盐', '氧净', '去渍', '洗洁精', '洗洁剂', '清洗剂',
  '清洁剂', '清洁', '去污', '除垢', '除霉', '除菌', '消毒液', '消毒剂',
  '杀菌', '除醛', '除甲醛', '甲醛', '除味', '除湿', '干燥剂', '空气清新',
  '香薰', '香氛', '檀香', '线香', '盘香', '香炉', '香盘', '蚊香',
  '驱蚊', '电蚊香', '杀虫', '蟑螂', '粘鼠', '灭蚊', '洁厕', '厕宝',
  '蓝月亮', '马桶', '油污', '锅底除黑', '锅底黑', '除黑泥膜', '泥膜', '吸油',
  '抹布', '百洁布', '钢丝球', '垃圾袋', '保鲜膜', '保鲜袋', '保鲜罩', '密封袋',
  '一次性', '纸杯', '餐盒', '厨房纸', '吸油纸', '烘焙纸', '锡纸', '铝箔',
  '洗碗机', '果蔬净', '洗护', '洗手液', '洗手', '卸妆', '牙膏', '牙刷',
  '漱口', '口腔', '牙线', '冲牙', '脱敏膏', '医用', '牙套', '剃须',
  '刀头', '刀架', '须泡', '吉列', '剃毛', '脱毛', '蜜蜡', '修眉',
  '指甲刀', '指甲剪', '美甲', '卸甲', '指甲油', '护手霜', '手膜', '足膜',
  '面霜', '眼霜', '颈霜', '身体乳', '润肤', '保湿霜', '修护霜', '手足霜',
  '防裂', '皲裂', '磨砂膏', '爽肤水', '化妆水', '精华液', '精华', '乳液',
  '水乳', '洗面奶', '洁面', '面膜', '鼻贴', '去黑头', '黑头贴', '粉底',
  '气垫', '遮瑕', '口红', '唇釉', '唇膏', '润唇', '睫毛膏', '眉笔',
  '眼线', '眼影', '腮红', '高光', '修容', '防晒霜', '隔离霜', '素颜霜',
  '妆前乳', '香水(?!奶椰|椰)', '香水座', '粉扑', '化妆刷', '假睫毛', '双眼皮贴', '染发',
  '护发', '发膜', '发泥', '发蜡', '发胶', '发油', '造型', '洗发',
  '护发素', '沐浴露', '沐浴', '香波', '护发精油', '祛痘', '去痘', '痘痘',
  '痤疮', '粉刺', '淡斑', '抗皱', '紧致', '玻尿酸', '胶原蛋白肽', '提亮液',
  '花知晓', '珀芙研', '薇诺娜', '玉泽', '理肤泉', '雅漾', '珂润', '芙丽芳丝',
  '修丽可', '玉兰油', '凡士林', '曼秀雷敦', '大宝', '百雀羚', '自然堂', '珀莱雅',
  '韩束', '一叶子', '相宜本草', '佰草集', '欧诗漫', '丸美', '橘朵', '完美日记',
  '卡姿兰', '美宝莲', '芦荟胶', '木瓜膏', '紫草膏', '青草膏', '药膏', '软膏',
  '乳膏', '眼膏', '贴膏', '膏药', '凝胶', '药房', '大药房', '中药',
  '中药材', '饮片', '药业', '制药', '药片', '药丸', '药水', '药品',
  '药酒', '药邦', '胶囊', '颗粒剂', '冲剂', '口服液', '糖浆', '喷雾',
  '碘伏', '酒精棉', '棉签', '纱布', '绷带', '口罩', '体温计', '血压计',
  '血糖仪', '雾化', '制氧机', '呼吸机', '艾灸', '艾条', '足贴', '暖贴',
  '暖宝宝', '叶黄素', '维生素', '钙片', '氨糖', '软骨素', '鱼油', '辅酶',
  '褪黑素', '益生菌粉', '益生菌胶囊', '钙咀嚼', '液体钙', '钙锌', '钙铁锌', '补铁',
  '铁剂', '硒片', '补硒', '熊胆粉', '同仁堂', '普乐安', '保列通', '顺气丸',
  '木香顺气', '六味地黄', '金匮肾气', '补中益气', '逍遥丸', '归脾丸', '健脾丸', '藿香正气',
  '十滴水', '人丹', '清凉油', '风油精', '米诺地尔', '生发', '育发', '脱发',
  '创可贴', '足浴', '泡脚', '按摩仪', '按摩器', '筋膜枪', '颈椎仪', '猫粮',
  '狗粮', '犬粮', '猫砂', '猫条', '猫罐', '狗罐', '犬罐', '猫零食',
  '狗零食', '宠物', '犬用', '猫用', '猫爬架', '猫抓板', '尿垫', '猫草',
  '逗猫', '鱼粮', '龟粮', '鸟粮', '兔粮', '仓鼠', '鹦鹉', '鱼缸',
  '过滤棉', '硝化', '水草', '化毛', '木薯砂', '豆腐砂', '膨润土', '矿砂',
  '松木砂', '混砂', '猫砂盆', '除臭珠', '全价粮', '手机', '平板', '电脑',
  '主机', '整机', '显示器', '键盘', '鼠标', '耳机', '音箱', '音响',
  '投影', '电视', '洗衣机', '冰箱', '空调', '热水器', '油烟机', '燃气灶',
  '微波炉', '烤箱', '空气炸锅', '破壁机', '豆浆机', '电饭煲', '电压力锅', '电水壶',
  '烧水壶', '养生壶', '榨汁机', '咖啡机', '面包机', '和面机', '厨师机', '电煮锅',
  '电火锅', '电蒸锅', '电烤炉', '电磁炉', '洗碗机', '消毒柜', '净水器', '饮水机',
  '加湿器', '除湿机', '净化器', '吸尘器', '扫地机', '洗地机', '挂烫机', '熨斗',
  '吹风机', '电动牙刷', '体脂秤', '体重秤', '温度计', '轮椅', '拐杖', '助听器',
  '充电器', '充电宝', '数据线', '插线板', '插座', '灯泡', '灯管', '灯具',
  '电池', '电蚊拍', '电风扇', '风扇', '取暖器', '暖风机', '电热毯', '电热垫',
  '热水袋', '暖手宝', '水泵', '电机', '电源', '逆变器', '控制器', '传感器',
  '路由器', '交换机', '摄像头', '监控', '门铃', '智能锁', '指纹锁', '智能手表',
  '手环', '硬盘', '内存', '显卡', '主板', '机箱', '散热', '网线',
  '音频播放器', '播放器', '录音笔', '对讲机', '摄像机', '录像机', '可视', '线缆',
  '视频线', '连接线', 'HDMI', '音频线', 'PETG', '3D打印', '耗材', '墨盒',
  '硒鼓', '碳粉', '打印耗材', 'WIFI', 'LPDDR', 'DDR', '盈通', '梵想',
  '天钡', 'MACO', '极夜', '营养土', '花土', '花盆', '花肥', '肥料',
  '缓释肥', '复合肥', '有机肥', '种子', '花种', '多肉植物', '多肉盆栽', '多肉专用',
  '多肉土', '多肉肥', '绿植', '盆栽', '鲜花', '腊梅', '树苗', '花苗',
  '园艺', '喷壶', '斧', '锤', '扳手', '螺丝刀', '电钻', '角磨机',
  '切割机', '电锯', '钳', '螺丝', '钉子', '膨胀', '胶枪', '玻璃胶',
  '密封胶', '防水', '涂料', '油漆', '木蜡油', '墙漆', '乳胶漆', '腻子',
  '水泥', '瓷砖', '地板', '壁纸', '窗帘', '地毯', '地垫', '床垫',
  '被子', '被芯', '四件套', '枕头', '床单', '被套', '毛巾', '浴巾',
  '浴帽', '衣架', '收纳', '置物架', '挂钩', '粘钩', '垃圾桶', '拖把',
  '扫把', '簸箕', '刷子', '马桶刷', '水龙头', '花洒', '地漏', '软管',
  '阀门', '水管', '水表', '电线', '电缆', '工具', '五金', '合页',
  '滑轨', '万向轮', '脚轮', '保温杯', '水杯', '杯子', '筷子', '勺子',
  '叉子', '菜板', '刀具', '收纳箱', '收纳盒', '整理箱', '编织袋', '真空袋',
  '晾衣架', '鞋架', '鞋盒', '防尘罩', '防滑垫', '桌布', '沙发套', '沙发垫',
  '枕套', '凉席', '蚊帐', '冰袋', '雨伞', '雨衣', '雨鞋', '围裙',
  '袖套', '耳罩', '帽子', '围巾', '袜子', '内衣', '内裤', '文胸',
  'T恤', '衬衫', '卫衣', '外套', '羽绒服', '冲锋衣', '裤子', '裙子',
  '连衣裙', '牛仔裤', '休闲裤', '打底', '睡衣', '家居服', '运动服', '泳衣',
  '拖鞋', '凉鞋', '运动鞋', '跑步鞋', '靴子', '双肩包', '背包(?!款)', '行李箱',
  '钱包', '皮带', '腰带', '首饰', '项链', '耳环', '戒指', '手链',
  '手表', '眼镜', '墨镜', '老花镜', '隐形眼镜', '美瞳', '护理液', '发饰',
  '发夹', '头绳', '丝巾', '羊羔绒', '男款', '女款', '竹炭', '木炭',
  '果木炭', '烧烤炭', '炭包', '活性炭', '瑜伽垫', '瑜伽', '呼啦圈', '跳绳',
  '哑铃', '杠铃', '拉力器', '臂力器', '握力器', '健身', '篮球', '足球',
  '羽毛球', '网球', '乒乓', '球拍', '球杆', '护具', '头盔', '骑行',
  '自行车', '滑雪', '泳镜', '泳帽', '浮板', '帐篷', '睡袋', '登山',
  '鱼竿', '钓鱼', '鱼饵', '鱼钩', '渔具', '跑步机', '椭圆机', '动感单车',
  '划船机', '蹦床', '卡式炉', '气罐', '望远镜', '手电筒', '头灯', '营地车',
  '折叠椅', '折叠桌', '吊床', '防冻液', '玻璃水', '机油', '润滑油', '刹车油',
  '车蜡', '汽车', '车载', '车用', '车仆', '雨刮', '轮胎', '轮毂',
  '镀晶', '脚垫', '座套', '车衣', '车膜', '贴膜', '行车记录仪', '充气泵',
  '补胎', '搭电', '拖车', '洗车', '火花塞', '滤芯', '空滤', '蓄电池',
  '电瓶', '遮阳挡', '方向盘套', '安全座椅', '摩托车', '快递', '寄递', '运费',
  '上门取件', '物流', '标快', '取件', '搬家', '保洁', '维修', '安装服务',
  '代金券', '话费', '流量', '充值', '酒店', '门票', '机票', '打车',
  '加油卡', 'A4', '打印纸', '复印纸', '双面复印', '复印', '笔记本', '中性笔',
  '圆珠笔', '记号笔', '铅笔', '水笔', '替芯', '笔芯', '橡皮', '尺子',
  '圆规', '订书', '回形针', '文件夹', '档案袋', '资料册', '胶棒', '胶水',
  '双面胶', '透明胶', '胶带', '剪刀', '美工刀', '计算器', '玩具', '积木',
  '拼图', '手办', '模型', '遥控', '童车', '婴儿车', '奶瓶', '奶嘴',
  '爬行垫', '围栏', '餐椅', '学步', '早教机', '故事机', '绘本', '童书',
  '图书', '书籍', '小说', '漫画', '字帖', '教材', '考试', '真题',
  '辅导', '杂志', '竖笛', '笛子', '吉他', '钢琴', '口琴', '乐器',
  '打击乐', '避孕套', '情趣', '验孕', '排卵', '早孕', '润滑液', '饲料'
]
// 追加：纸品/宠物/床品/服务等
const NONFOOD_TERMS_EXTRA = [
  '按摩', '泡脚', '足浴', '药包', '枕头', '枕芯', '枕套', '枕巾', '复合枕', '中枕', '定型枕', '肚皮枕', '头枕', '腰靠', '靠枕', '抱枕', '乳胶枕', '艺术枕', 'U型枕', '颈托', '颈椎枕', '卷纸', '抽纸', '纸巾', '面巾纸', '卫生纸', '纸品', '纸尿裤', '拉拉裤', '卫生巾', '安睡裤', '护垫', '湿巾', '棉柔巾', '洗脸巾', '床笠', '床盖', '凉被', '夏凉被', '毛毯', '盖毯', '毯子', '毛巾被', '衣领净', '领净', 'kimpets', 'KimPets', 'Kimpets', '海洋之星', '鲜朗', '妙冠', '宠尚拾光', '狗狗', '猫咪', '护臀膏', '护臀', '裂可宁', '米桶', '乳胶剂', '扶他林', '深睡被', '泡芙被', '棉被', '夏被', '空调被', '羽绒被', '蚕丝被', '羊毛被', '被褥', '缓释颗粒', '充电桩', '充电枪', '新能源', '主食汤罐', '犬软粮', '猫软粮', '犬零食', '猫湿粮', '猫罐头', '狗罐头', '券纸', '小柴胡', '柴胡颗粒', '猫主食罐', '主食罐', '舔舔']
NONFOOD_TERMS.push(...NONFOOD_TERMS_EXTRA)
const NONFOOD_RE = new RegExp(NONFOOD_TERMS.join('|'))

/** 统一全角/数学粗体/圈号数字与全角符号，便于正则识别（纯字符归一，不改变语义）。 */
function normalizeText (s) {
  if (!s) return ''
  let out = ''
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0)
    if (cp >= 0xFF10 && cp <= 0xFF19) { out += String.fromCharCode(cp - 0xFEE0); continue }
    if (cp >= 0x2460 && cp <= 0x2473) { out += String(cp - 0x2460 + 1); continue }
    if (cp >= 0x2776 && cp <= 0x277F) { out += String(cp - 0x2776 + 1); continue }
    if (cp >= 0x2780 && cp <= 0x2789) { out += String(cp - 0x2780 + 1); continue }
    if (cp >= 0x278A && cp <= 0x2793) { out += String(cp - 0x278A + 1); continue }
    if (cp >= 0x1D7CE && cp <= 0x1D7FF) { out += String((cp - 0x1D7CE) % 10); continue }
    // 数学粗体/斜体/无衬线拉丁字母 -> ASCII
    if (cp >= 0x1D400 && cp <= 0x1D6A3) {
      const block = cp >= 0x1D5D4 && cp <= 0x1D607 ? 0x1D5D4 : (cp >= 0x1D4D0 ? 0x1D4D0 : (cp >= 0x1D434 && cp <= 0x1D467 ? 0x1D434 : 0x1D400))
      const off = cp - block
      if (off >= 0 && off < 52) { out += off < 26 ? String.fromCharCode(65 + off) : String.fromCharCode(97 + off - 26); continue }
    }
    if (cp === 0xFF0A) { out += '*'; continue }
    if (cp === 0xFF0B) { out += '+'; continue }
    if (cp === 0x00D7) { out += '×'; continue }
    out += ch
  }
  return out
}

function num (s) {
  return parseFloat(s)
}

function round4 (x) {
  return Math.round(x * 10000) / 10000
}

function near (a, b, eps) {
  return Math.abs(a - b) <= (eps == null ? 0.02 : eps)
}

function escNum (x) {
  return String(x).replace('.', '\\.')
}

/** 标题尾部价格（整单价）；支持 “X元/罐” 这类单位尾价（按单件价处理）。 */
function parsePrice (title) {
  // 去掉 “+0.73元淘金币” 这类附加项
  let t = title.replace(/\s*\+\s*\d+(?:\.\d+)?\s*元\s*(?:淘金币|红包|京豆|券|补贴|立减)[^0-9]*$/, '')
  // 去掉 “淘金币可抵0.12元起 / 淘金币可抵扣2.48元” 这类抵扣说明：它是优惠金额，不是商品价。
  // 否则 “2.5kg 18.9元 淘金币可抵0.12元起” 会把 0.12 当标题价。
  t = t.replace(/淘金币\s*(?:可\s*抵(?:扣)?|抵(?:扣)?)\s*\d+(?:\.\d+)?\s*元(?:起)?/g, '')
  // 否定式/负数价格（“-5元”）不是有效商品价；否则末尾正则会把 5 当价格。
  if (/(?:^|[^0-9])-\s*\d+(?:\.\d+)?\s*元\s*$/.test(t)) return null
  let m = /(\d+(?:\.\d+)?)\s*元\s*\/\s*(件|袋|盒|包|瓶|箱|罐|个|只|提|桶)\s*$/.exec(t)
  if (m) return { price: num(m[1]), unitTail: true, tailUnit: m[2] }
  m = /(\d+(?:\.\d+)?)\s*元(?:\s*\d+\s*(?:件|袋|盒|包|瓶|罐|桶|箱|提|个|只|份))?\s*$/.exec(t)
  if (m) return { price: num(m[1]), unitTail: false }
  // 多档价格（两个商品并列）：取第一个主价（排除 折X元/单位、+X元抵扣）
  const re = /(\d+(?:\.\d+)?)\s*元(?!\s*\/\s*(?:件|袋|盒|包|瓶|罐|个|只|斤|桶|箱|提))(?!\s*(?:淘金币|红包|京豆|券|补贴|立减))/g
  let first = null
  while ((m = re.exec(t))) {
    const before = t.slice(Math.max(0, m.index - 2), m.index)
    if (/折/.test(before)) continue
    first = m; break
  }
  if (first) return { price: num(first[1]), unitTail: false }
  return null
}

function parsePerJin (title) {
  const m = PER_JIN_RE.exec(title)
  if (!m) return null
  const v = m[1] || m[2] || m[3]
  return v != null ? num(v) : null
}

function parseNet (t) {
  // v3.563：区间净重 + 条数（“净重400g-500g*3条”）：取下限×条数（保守口径），
  // 不能只抓 400g（旧口径漏掉 ×3条）也不能取上限 500g 把每斤价压低估。
  let m = new RegExp('净\\s*重\\s*' + W_SRC + '\\s*[-~—–]\\s*' + W_SRC +
    '(?:\\s*[*×xX＊]\\s*(\\d+)\\s*(条|只|个|袋|盒|包|瓶|罐|桶|棒|支|根))').exec(t)
  if (m) {
    const lower = num(m[1]) * UNIT_G[m[2]]
    const n = parseInt(m[5], 10)
    return { g: lower * n, source: '净重区间下限' + m[1] + m[2] + '×' + n + m[6] }
  }
  m = NET_PER_RE.exec(t)
  if (m) {
    const g = num(m[1]) * UNIT_G[m[2]]
    const unit = m[3]
    const cm = new RegExp('(\\d+)\\s*' + unit).exec(t)
    if (cm) return { g: g * parseInt(cm[1], 10), source: '净重/单位×数量' }
    return { g, source: '净重/单位' }
  }
  m = NET_RE.exec(t)
  if (m) return { g: num(m[1]) * UNIT_G[m[2]], source: '净重' }
  return null
}

/** 无×的 "W N容器" 是否按 W×N 处理（阈值与例外见调用处注释）。 */
function markConsumed (consumed, start, end) {
  for (let i = start; i < end; i++) consumed[i] = true
}

function shouldMultiplyNoX (base, unit, cnt, title, tail) {
  if (/组合装|礼盒|整箱/.test(title)) return false
  // 小包装容器（袋/盒/罐/包/瓶/桶/提/碗/杯）默认 W×N；
  // 大规格（≥1000g）只在明确的“2 份”写法（5kg2袋 / 10斤2袋 / 1kg 2罐）按 W×2，
  // “4kg4包”“2斤4包” 这类仍按整单总重（袋内分包），不乘。
  if (/^(袋|盒|罐|包|瓶|桶|提|碗|杯)$/.test(unit)) {
    return base < 1000 || cnt === 2
  }
  if (!(base < 1000)) return false
  if (unit === '个' || unit === '件') {
    // “10个装/10件装”=一包内含 N 个，W 是整单重量
    if (/^装/.test(tail)) return false
    return true
  }
  if (unit === '只' && cnt <= 4) return true
  // 无×的 “W N支/根/条”（如 210g10支）是单件重量×件数，不是整单总重；
  // “500g5条装/300g10支装” 的 N 是袋内条/支数，W 是整袋总重（与 个/件 装 同口径）。
  if (/^(支|根|条)$/.test(unit) && base < 1000 && cnt <= 20) return !/^装/.test(tail)
  return false
}

/**
 * 解析重量：返回 {baseG, mult, uncertainCount, uncertainUnit, g, source}
 * 或 {ambiguous:true, values:[...]} 或 null。
 */
function parseWeightCore (rawTitle) {
  const t = rawTitle.replace(FRUIT_SIZE_RE, ' 单果 ').replace(NOISE_RE, ' ')

  // 1) 净重 优先
  const net = parseNet(t)
  if (net) {
    return {
      baseG: net.g,
      mult: 1,
      uncertainCount: 0,
      uncertainUnit: null,
      g: net.g,
      source: net.source,
      fixedTotal: false
    }
  }

  // 2) “共W” 作为总净重
  const gm = GONG_W_RE.exec(t)
  if (gm) {
    const g = num(gm[1]) * UNIT_G[gm[2]]
    return { baseG: g, mult: 1, uncertainCount: 0, uncertainUnit: null, g, source: '共W', fixedTotal: true }
  }

  // 2.5) “拍N件/单发W斤” -> 发货总量为 W
  {
    const sm = new RegExp('(?:拍|买|下单|任选|购买)\\s*\\d+\\s*(?:件|单|包|袋|盒)?\\s*发\\s*(\\d+(?:\\.\\d+)?)\\s*(' + W_UNIT + ')').exec(t)
    if (sm) {
      const g = num(sm[1]) * UNIT_G[sm[2]]
      return { baseG: g, mult: 1, uncertainCount: 0, uncertainUnit: null, g, source: '发W总量', fixedTotal: true }
    }
  }

  const consumed = new Array(t.length + 1).fill(false)
  const candidates = []

  function addCandidate (baseG, mult, note, extra) {
    candidates.push(Object.assign({
      baseG,
      mult: mult == null ? 1 : mult,
      note,
      uncertainCount: 0,
      uncertainUnit: null
    }, extra || {}))
  }

  // 2.545) “8根单根220-250g”：件数在前 + 单根描述 + 区间重量 -> 区间下限×件数。
  //        必须先于 2.55 的通用区间扫描并标记已消费，否则会同时产生 8×下限 与 下限 两个候选。
  {
    const countBeforeRange = '(?<![\\d.])(\\d+)\\s*(支|根|条|只|个|枚|颗)\\s*单\\s*(?:支|根|条|只|个|枚|颗)\\s*'
    const afterRange = '(?:\\s*(?:[*×xX＊]\\s*)?(\\d+)\\s*(条|只|个|袋|盒|包|瓶|罐|桶|棒|支|根)(?:\\s*装)?)?'
    const fullRe = new RegExp(countBeforeRange + W_SRC + '\\s*[-~—–]\\s*' + W_SRC + afterRange, 'g')
    let bm
    while ((bm = fullRe.exec(t))) {
      if (consumed[bm.index]) continue
      const lower = num(bm[3]) * UNIT_G[bm[4]]
      const n = parseInt(bm[1], 10) * (bm[7] ? parseInt(bm[7], 10) : 1)
      addCandidate(lower, n, t.slice(bm.index, fullRe.lastIndex) + '（区间取下限×' + n + '）', { multUnit: bm[2] })
      markConsumed(consumed, bm.index, fullRe.lastIndex)
    }
    const sharedRe = new RegExp(
      countBeforeRange + '(?<![\\d.])(\\d+(?:\\.\\d+)?)\\s*[-~—–]\\s*(\\d+(?:\\.\\d+)?)\\s*(' + UNIT_ALT + ')' + afterRange, 'g'
    )
    while ((bm = sharedRe.exec(t))) {
      if (consumed[bm.index]) continue
      const lower = num(bm[3]) * UNIT_G[bm[5]]
      const n = parseInt(bm[1], 10) * (bm[6] ? parseInt(bm[6], 10) : 1)
      addCandidate(lower, n, t.slice(bm.index, sharedRe.lastIndex) + '（区间取下限×' + n + '）', { multUnit: bm[2] })
      markConsumed(consumed, bm.index, sharedRe.lastIndex)
    }
  }

  // 2.55) 区间重量（“400g-500g×3条 / 750g-780g×2只 / 2.5斤-2.7斤 / 250-280g×10棒”）：
  //       一律取下限（保守口径）；有 ×N 条/只/袋 时再乘 N。旧口径只处理带 ×N 的
  //       “W1-W2×N”，普通区间会当多个重量 skip，或误取上限把每斤价压低。
  //       v3.564：无分隔符的两段单位（W1u-W2u）和共享单位（N1-N2u）都覆盖。
  {
    // 区间后跟 “/只N条装”（250-300g/只2条装）同样按下限×N；尾单位补支/根。
    const tail = '(?:\\s*(?:\\/\\s*(?:只|条|根|支|个|枚|颗)\\s*(?:[*×xX＊]\\s*)?|[*×xX＊]\\s*)(\\d+)\\s*(条|只|个|袋|盒|包|瓶|罐|桶|棒|支|根)(?:\\s*装)?)?'
    const rangeRe = new RegExp(W_SRC + '\\s*[-~—–]\\s*' + W_SRC + tail, 'g')
    let rm
    while ((rm = rangeRe.exec(t))) {
      if (consumed[rm.index]) continue
      const lower = num(rm[1]) * UNIT_G[rm[2]]
      const n = rm[5] ? parseInt(rm[5], 10) : 1
      const note = rm[5]
        ? rm[0] + '（区间取下限×' + n + '）'
        : rm[0] + '（区间取下限）'
      addCandidate(lower, n, note, { multUnit: rm[6] || null })
      markConsumed(consumed, rm.index, rangeRe.lastIndex)
    }
    const sharedRangeRe = new RegExp(
      '(?<![\\d.])(\\d+(?:\\.\\d+)?)\\s*[-~—–]\\s*(\\d+(?:\\.\\d+)?)\\s*(' + UNIT_ALT + ')' + tail, 'g')
    while ((rm = sharedRangeRe.exec(t))) {
      if (consumed[rm.index]) continue
      const lower = num(rm[1]) * UNIT_G[rm[3]]
      const n = rm[4] ? parseInt(rm[4], 10) : 1
      const note = rm[4]
        ? rm[0] + '（区间取下限×' + n + '）'
        : rm[0] + '（区间取下限）'
      addCandidate(lower, n, note, { multUnit: rm[5] || null })
      markConsumed(consumed, rm.index, sharedRangeRe.lastIndex)
    }
  }

  // 2.6) “12罐360g”/“12枚50g”：件数在前、重量在后（无×）
  {
    // 只/枚/个 仅在“小单件(<=80g)”且数量>=5 时视为 N 件（如 12枚50g）；
    // 容器写法（7盒322g / 12罐360g）多数表示“N 件共 W”，不乘。
    const nw = new RegExp('(\\d+)\\s*(枚|只|个)\\s*(\\d+(?:\\.\\d+)?)\\s*(' + W_UNIT + ')', 'g')
    let nm
    while ((nm = nw.exec(t))) {
      const n = parseInt(nm[1], 10)
      const base = num(nm[3]) * UNIT_G[nm[4]]
      if (n >= 5 && base <= 80) {
        addCandidate(base, n, nm[0], { multUnit: nm[2] })
        markConsumed(consumed, nm.index, nw.lastIndex)
      }
    }
  }

  // 2.7) “100条3g/条”：每条重 W，共 N 条
  {
    const tiao = /(\d+)\s*条\s*(\d+(?:\.\d+)?)\s*(?:g|G|克)\s*\/\s*条/.exec(t)
    if (tiao) {
      addCandidate(num(tiao[2]), parseInt(tiao[1], 10), tiao[0], { multUnit: '条' })
      markConsumed(consumed, tiao.index, tiao.index + tiao[0].length)
    }
  }

  // 2.8) “100*3g”：数量在前、无单位，按 N 份 × W 计（与“100条3g/条”同口径）
  {
    const starBefore = new RegExp('(?<![\\d.])(\\d+)\\s*[*×xX＊]\\s*' + W_SRC, 'g')
    let sb
    while ((sb = starBefore.exec(t))) {
      if (consumed[sb.index]) continue
      let end = starBefore.lastIndex
      let count = parseInt(sb[1], 10)
      const trail = /^\s*[*×xX＊]\s*(\d+)\s*(?:袋|包|盒|件|份|个|瓶|罐|桶|箱)/.exec(t.slice(end))
      if (trail) {
        count *= parseInt(trail[1], 10)
        end += trail[0].length
      }
      addCandidate(num(sb[2]) * UNIT_G[sb[3]], count, t.slice(sb.index, end), { multUnit: '条' })
      markConsumed(consumed, sb.index, end)
      starBefore.lastIndex = end
    }
  }

  // 3) 大闸蟹 “3.0两×4对8只” -> 按 8 只计
  CRAB_RE.lastIndex = 0
  let m
  while ((m = CRAB_RE.exec(t))) {
    if (consumed[m.index]) continue
    const base = num(m[1]) * UNIT_G[m[2]]
    const cnt = parseInt(m[4], 10)
    addCandidate(base, cnt, m[0])
    markConsumed(consumed, m.index, CRAB_RE.lastIndex)
  }

  // 4) W×N（可链式：200g*10盒*3箱）
  W_RE.lastIndex = 0
  while ((m = W_RE.exec(t))) {
    const start = m.index
    if (consumed[start]) continue
    const base = num(m[1]) * UNIT_G[m[2]]
    let pos = W_RE.lastIndex
    let mult = 1
    let any = false
    let multUnit = null
    while (pos < t.length) {
      const rest = t.slice(pos)
      // “800g/箱×2件”：重量与 × 之间带“/单位”（如 /箱）
      const mm = /^\s*(?:\/\s*(?:袋|盒|包|瓶|罐|桶|箱|件|提|组|杯|串|支|根|条|枚|颗|只|个|片|对|粒|棒))?\s*[*×xX＊]\s*(\d+)\s*(?:(袋|盒|包|瓶|罐|桶|箱|件|提|组|杯|串|支|根|条|枚|颗|只|个|片|对|粒|棒))?/.exec(rest)
      if (!mm) break
      // 避免把 “* 3.5” 的小数拆开；(?!) 由 \d+ 后紧跟 '.' 判断
      if (mm[2] === undefined && /^\s*\./.test(rest.slice(mm[0].length))) break
      mult *= parseInt(mm[1], 10)
      if (mm[2]) multUnit = mm[2]
      pos += mm[0].length
      any = true
    }
    // “108.5g*15只” 这类：单件很小(只)通常是袋内只数，不是整单倍率
    if (any && mult > 0 && multUnit === '只' && base / mult < 25) {
      any = false
      mult = 1
    }
    // v3.563：“720g×24个”这类大包装内个数（个/只/枚/颗 × 16 以上且单包≥500g），
    // W 是整包净重、N 是包内个数，不是 N 份商品（例：安井猪肉包 720g×24个）。
    if (any && mult >= 16 && base >= 500 && /^(个|只|枚|颗)$/.test(multUnit || '')) {
      any = false
      mult = 1
    }
    if (any && mult > 0) {
      addCandidate(base, mult, t.slice(start, pos), { multUnit })
      markConsumed(consumed, start, pos)
    }
  }

  // 5) N盒...×W （数量在前，如 “12支*30g”、“12盒中果14mm×100g”）
  //    - 件数单位为 支/根/条/枚/颗/只/个/片/对：按每件 W 乘
  //    - 容器单位为 袋/盒/包...：仅当中间有规格描述时按每件 W 乘
  //      （“2包*480g” 通常指 2 包共 480g，不乘）
  BEFORE_RE.lastIndex = 0
  while ((m = BEFORE_RE.exec(t))) {
    if (consumed[m.index]) continue
    const unit = m[2]
    const desc = m[3] || ''
    const pieceUnit = /^(支|根|条|枚|颗|只|个|片|对)$/.test(unit)
    if (!pieceUnit && !desc.trim()) {
      // v3.564：“N包*W”无规格描述：小包装（单包 <200g，如 5包*80g）按 N×W；
      // 大规格（如 2包*480g 豆奶粉）按整单总重，与旧金标一致。
      const base0 = num(m[4]) * UNIT_G[m[5]]
      if (!/^(袋|包|盒|罐|瓶|桶|箱|提|杯|串|组)$/.test(unit) || base0 >= 200) continue
    }
    const cnt = parseInt(m[1], 10)
    const base = num(m[4]) * UNIT_G[m[5]]
    addCandidate(base, cnt, m[0], { multUnit: unit })
    markConsumed(consumed, m.index, BEFORE_RE.lastIndex)
  }

  // 6) W 后紧跟件数（无×）：
  //    - “约N只” -> 总重就是 W
  //    - 小包装容器件数（袋/盒/罐/包/瓶/桶/提、个、件，且 W<1000g）-> W×N
  //      （“2113g30件礼盒”“4kg4包”“2斤4包”“10个装” 等仍是整单总重）
  //    - 其余（只/枚/粒/片/支/根/条...）-> 不确定件数，默认不乘
  AFTER_RE.lastIndex = 0
  while ((m = AFTER_RE.exec(t))) {
    const start = m.index
    if (consumed[start]) continue
    const base = num(m[1]) * UNIT_G[m[2]]
    const approx = !!m[3]
    const cnt = parseInt(m[4], 10)
    const unit = m[5]
    const tail = t.slice(AFTER_RE.lastIndex)
    if (approx) {
      addCandidate(base, 1, m[0] + '（约数，按总重）', { approxCount: true })
    } else if (shouldMultiplyNoX(base, unit, cnt, t, tail)) {
      addCandidate(base, cnt, m[0] + '×' + cnt, { multUnit: unit })
    } else {
      addCandidate(base, 1, m[0], { uncertainCount: cnt, uncertainUnit: unit })
    }
    markConsumed(consumed, start, AFTER_RE.lastIndex)
  }

  // 6.5) W/单位 ... 后面另有 N个同单位（如 “100g/盒…2盒”）-> W×N
  const PER_UNIT_RE = new RegExp(W_SRC + '\\s*/\\s*(袋|盒|包|瓶|罐|桶|箱|提)', 'g')
  m = PER_UNIT_RE.exec(t)
  while (m) {
    if (!consumed[m.index]) {
      const base = num(m[1]) * UNIT_G[m[2]]
      const unit = m[3]
      const countRe = new RegExp('(\\d+)\\s*' + unit, 'g')
      let cm
      let count = 0
      while ((cm = countRe.exec(t))) {
        if (cm.index >= m.index && cm.index < PER_UNIT_RE.lastIndex) continue
        count = parseInt(cm[1], 10)
        break
      }
      if (count > 0) addCandidate(base, count, m[0] + ' × ' + count + unit)
      else addCandidate(base, 1, m[0])
      markConsumed(consumed, m.index, PER_UNIT_RE.lastIndex)
    }
    m = PER_UNIT_RE.exec(t)
  }

  // 7) 剩余普通重量
  W_RE.lastIndex = 0
  while ((m = W_RE.exec(t))) {
    if (consumed[m.index]) continue
    const base = num(m[1]) * UNIT_G[m[2]]
    addCandidate(base, 1, m[0])
    markConsumed(consumed, m.index, W_RE.lastIndex)
  }

  if (!candidates.length) return null

  // 合并同一总量（例如 5kg*4袋 与 40斤 都等于 20kg）
  const byG = new Map()
  for (const c of candidates) {
    const key = Math.round(c.baseG * c.mult * 100) / 100
    if (!byG.has(key)) byG.set(key, c)
  }
  if (byG.size > 1) {
    // 多个不同重量：仅在能确定其中一个带倍率且其余为同义重复时不放弃
    return { ambiguous: true, values: Array.from(byG.keys()) }
  }
  const c = candidates[0]
  return {
    baseG: c.baseG,
    mult: c.mult,
    multUnit: c.multUnit || null,
    uncertainCount: c.uncertainCount || 0,
    uncertainUnit: c.uncertainUnit || null,
    approxCount: !!c.approxCount,
    g: c.baseG * c.mult,
    source: c.note
  }
}

/** 标题里的赠送重量（“赠400g”“赠水果麦片360g”“+赠27g”）：从主重量串中剥离并单独累加。 */
function extractGift (rawTitle) {
  const re = /(?:赠|送)(?![一1])\s*[^0-9+×xX*]{0,10}?(\d+(?:\.\d+)?)\s*((?:kg|KG|Kg|kG|g|G)(?!(?:[A-WYZa-wyz]|[xX](?!\d)))|千克|公斤|克|斤|两)(?:\s*[*×xX]\s*(\d+)\s*(?:杯|盒|袋|包|瓶|罐|桶|条|只|个))?/g
  let g = 0
  let m
  const parts = []
  let last = 0
  while ((m = re.exec(rawTitle))) {
    g += num(m[1]) * UNIT_G[m[2]] * (m[3] ? parseInt(m[3], 10) : 1)
    parts.push(rawTitle.slice(last, m.index))
    last = re.lastIndex
  }
  if (!g) return { g: 0, cleaned: rawTitle }
  parts.push(rawTitle.slice(last))
  return { g, cleaned: parts.join(' ') }
}

function parseWeight (rawTitle) {
  // “共W”是整单总净重（含组合/赠送），优先于 “+” 分段求和
  const gift = extractGift(rawTitle)
  const baseTitle = gift.g ? gift.cleaned : rawTitle
  if (GONG_W_RE.test(baseTitle) && !/净重/.test(baseTitle)) {
    return parseWeightCore(baseTitle)
  }
  const plusIdx = baseTitle.indexOf('+')
  if (plusIdx >= 0) {
    const segs = baseTitle.split('+')
    const parts = segs.map((s) => parseWeightCore(s.trim()))
    const valid = parts.filter((p) => p && !p.ambiguous && p.g > 0)
    if (valid.length >= 2) {
      const total = valid.reduce((a, p) => a + p.g, 0)
      return {
        baseG: total,
        mult: 1,
        uncertainCount: 0,
        uncertainUnit: null,
        g: total,
        giftG: gift.g,
        source: '多段组合相加' + (gift.g ? '+赠' + gift.g + 'g' : ''),
        fixedTotal: true
      }
    }
  }
  const w = parseWeightCore(baseTitle)
  if (!w || w.ambiguous) return w
  // 明确“净重W”时赠品重量不计入（但“共净重W”视为整包含赠）
  const hasExplicitNet = /净重/.test(w.source || '') && !/共\s*净重|共净重/.test(baseTitle)
  const giftG = (!hasExplicitNet && gift.g > 0) ? gift.g : 0
  if (giftG > 0) {
    return Object.assign({}, w, { giftG, source: (w.source || '') + ' + 赠' + giftG + 'g', fixedTotal: false })
  }
  return Object.assign({}, w, { giftG: 0 })
}

/** “800g/箱×2件”：重量与 × 之间带“/单位”，×N 件是规格本身（W/单位×N）。 */
const SPEC_MULT_TITLE_RE = /\d+(?:\.\d+)?\s*(?:kg|KG|Kg|g|G|克|斤|ml|mL|ML|l|L)\s*\/\s*(?:袋|盒|包|瓶|罐|桶|箱|件|提|组|杯|串|支|根|条|枚|颗|只|个|片|对|粒|棒)\s*[*×xX＊]\s*\d+\s*件/

/**
 * 正文消歧：判断标题价是否为“单件价”。
 * 只在有明确信号时成立：
 *  - “P元/袋(包/件/盒...)”（非“折P/袋”；“折P/袋”只有同时出现整单=P×件数才算）
 *  - “单件P元”（但排除“实付单件P元”，那只是整单单件实付）
 *  - “需买N件”且标题件数与 N 相同
 *  - “折P元/单位为单件价”且正文同时给出整单 P×标题件数
 */
function contentSaysPerUnit (content, price, titleMult, contentCountsList, title, priceUnitTail, baseG, multUnit) {
  // v3.563：标题价写成“29.99元/件、5.9元/袋”这种单位尾价时，价格天然是单件价。
  if (priceUnitTail) return true
  // v3.567：“800g/箱×2件” 的 ×N 件 是规格本身（W/单位×N），标题价覆盖整份规格；
  // 正文无论写“单件29.95元”“29.95元/件”还是“每件29.95元”，都不能把规格倍率清零。
  if (title && SPEC_MULT_TITLE_RE.test(title)) return false
  if (!content) return false
  const p = escNum(price)
  // “5.9一份”：标题价是一份/一件的价格，不乘件数
  if (new RegExp('(?:^|[^0-9.])' + p + '\\s*元?\\s*一份').test(content)) return true
  // v3.563：“每件💰5.9” / “每件 5.9 元”同样说明标题价是单件价
  // （如 “400g 拍10件 5.9元” + 正文“每件💰5.9” → 应按单件 400g 计算，不能乘 10 件）。
  {
    const perPiece = /每件[^0-9]{0,4}(\d+(?:\.\d+)?)/.exec(content)
    if (perPiece && near(num(perPiece[1]), price, Math.max(0.01, price * 0.01))) return true
    const perPieceTitle = /每件[^0-9]{0,4}(\d+(?:\.\d+)?)/.exec(title || '')
    if (perPieceTitle && near(num(perPieceTitle[1]), price, Math.max(0.01, price * 0.01))) return true
  }
  const unitRe = new RegExp(p + '\\s*元?\\s*/\\s*(袋|包|件|盒|瓶|罐|个|只|桶|箱|提)')
  const folded = new RegExp('折合?\\s*' + p + '\\s*元?\\s*/\\s*(?:袋|包|件|盒|瓶|罐|个|只|桶|箱|提)')
  const mUnit = unitRe.exec(content)
  if (mUnit) {
    const before = content.slice(Math.max(0, mUnit.index - 8), mUnit.index)
    const win = content.slice(Math.max(0, mUnit.index - 25), mUnit.index)
    // 正文提到另一个规格重量（如正文 400g 而标题 900g）→ 该单件价属于别的规格
    const wm = [...win.matchAll(/(\d+(?:\.\d+)?)\s*(kg|KG|Kg|g|G|克|斤)/g)]
    let otherSpec = false
    if (wm.length && baseG) {
      const last = wm[wm.length - 1]
      const val = num(last[1]) * (last[2] === '斤' ? 500 : (/^(kg|KG|Kg)$/.test(last[2]) ? 1000 : 1))
      if (!near(val, baseG, Math.max(1, baseG * 0.02))) otherSpec = true
    }
    // “最终到手价P元/件 / 实付低至P元/件” 是整单价，不是单件价信号
    if (otherSpec || /(?:到手价?|实付|最终|低至|包邮|仅)\s*[¥￥]?\s*$/.test(before)) {
      // fallthrough to other signals
    } else if (!/折合?\s*$/.test(before)) {
      // 正文单位与标题包件单位一致（如 1320g*3袋 + 15元/袋）→ 标题价为单包价
      if (multUnit && mUnit[1] === multUnit) return true
    }
    // “折P元/袋”只有同时给出整单 P×件数 时才按单件价处理
    const totals = contentTotals(content)
    if (titleMult > 1 && totals.some((x) => near(x, price * titleMult, Math.max(0.05, price * 0.005)))) {
      return true
    }
  }
  if (folded.test(content)) {
    const totals = contentTotals(content)
    if (titleMult > 1 && totals.some((x) => near(x, price * titleMult, Math.max(0.05, price * 0.005)))) {
      return true
    }
  }
  // 单件P元：排除 实付单件
  const singleRe = new RegExp('单件\\s*[（(]?\\s*' + p + '\\s*元')
  const ms = singleRe.exec(content)
  if (ms) {
    const before = content.slice(Math.max(0, ms.index - 2), ms.index)
    if (!/实付/.test(before)) {
      // “（单件6.8元）”“单件5.99元”= 标题价就是单件价。
      // 标题用“N件”表购买件数时（如 “298g*10件任选 6.8元”）按单件重量计；
      // 标题是容器包装规格时（如 “100g×2罐 单件7元”）保留包装倍率。
      if (titleMult <= 1) return true
      return /\d+\s*件/.test(title)
    }
  }
  // “X元/件 + 返Y元卡” => 标题价 = 单件净价
  {
    const perM = /(\d+(?:\.\d+)?)\s*元?\s*\/\s*(?:件|袋|盒|包|瓶|罐)/.exec(content)
    const rebM = /返\s*(\d+(?:\.\d+)?)\s*元?\s*(?:卡|超市卡|京豆)?/.exec(content)
    if (perM && rebM && near(num(perM[1]) - num(rebM[1]), price, 0.05)) return true
  }
  // 需买N件：若与标题件数一致，则标题价为单件价
  const mx = /需买\s*(\d+)\s*件/.exec(content)
  if (mx) {
    const n = parseInt(mx[1], 10)
    if (titleMult <= 1 || n === titleMult) return true
  }
  return false
}

/** 正文里提到的“整单实付/到手/拍下”总金额。 */
function contentTotals (content) {
  const vals = []
  if (!content) return vals
  const res = [
    /(?:实付(?:低至|：|:)?|去?结算|凑付|凑单|到手价?|拍下|折合|共)\s*[【[（(]?\s*[¥￥]?\s*(\d+(?:\.\d+)?)\s*元/g,
    /(?:实付|到手)[^0-9]{0,6}(\d+(?:\.\d+)?)\s*元/g
  ]
  for (const re of res) {
    let m
    while ((m = re.exec(content))) vals.push(num(m[1]))
  }
  // “买3件99元 / 任选3件38.94💰 / 拍5件【57元】/ 下单3件，实付低至81.96元” 等件数+金额连写
  {
    const re3 = /(?:下单|任选|购买|买|拍|加购|加购物车|选)\s*([0-9一二两三四五六七八九十]+)\s*(?:件|袋|盒|包|瓶|罐|箱|提|桶|份|单)\s*(?:[，,：:；;]\s*)?(?:(?:实付|到手|低至|仅|才|共|合计|包邮|优惠后|返后|凑付)\s*){0,2}[【[（(]?\s*(?:💰|¥|￥)?\s*(\d+(?:\.\d+)?)\s*(?:元|💰|¥|￥)?/g
    let m
    while ((m = re3.exec(content))) vals.push(num(m[2]))
    // 裸 “2件73.8元”（最多 2 个非数字间隔，避免跨句误抓单件价）
    const re4 = /(?:^|[^0-9])(?<![-~—])(\d+)\s*件[^0-9]{0,2}?(\d+(?:\.\d+)?)\s*元/g
    while ((m = re4.exec(content))) { if (parseInt(m[1], 10) > 1) vals.push(num(m[2])) }
  }
  return vals
}

/** 正文里“下单/任选/购买 N 件/袋...”的件数。 */
function contentCounts (content) {
  const out = []
  if (!content) return out
  // 注意：“加购/加购物车 N 件”只是加购物车动作，不是实际购买件数（例：“自动跳金币，加购2件”），
  // 不能拿来当件数倍率（否则“2斤 42元”会被算成 42÷4=10.5）。
  const reVerb = /(?:下单|任选|购买|买|拍|共|到手)\s*([0-9一二两三四五六七八九十]+)\s*(?:件|袋|盒|包|瓶|罐|箱|提|桶)/g
  let m
  while ((m = reVerb.exec(content))) { const n = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : ({ 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }[m[1]] || 0); if (n) out.push({ n, at: m.index }) }
  // 裸件数（如 “360g 10袋...拍下59.9元”）
  const reBare = /(\d+)\s*(袋|盒|包|瓶|罐|箱|提)/g
  while ((m = reBare.exec(content))) {
    out.push({ n: parseInt(m[1], 10), at: m.index, bare: true })
  }
  return out
}

/** 标题中的件数线索。返回 {n, kind, parts}；n 为多个件数线索的乘积。 */
function titleCounts (title) {
  // 1) 拍N件发M包/袋 -> 按发货件数 M
  let m = /(?:拍|买|下单|任选|购买)\s*\d+\s*(?:件|包|袋|盒|套)?\s*发\s*(\d+)\s*(?:包|袋|盒|瓶|罐|桶|件)/.exec(title)
  if (m) return { n: parseInt(m[1], 10), kind: 'shipped', parts: [parseInt(m[1], 10)] }

  // 2) 共N袋/盒/包...（且紧挨在重量后面表“总计”时不算件数倍率）
  m = /共\s*(\d+)\s*(?:袋|盒|包|瓶|罐|箱|提|桶|串|杯|组)/.exec(title)
  if (m) {
    const before = title.slice(Math.max(0, m.index - 8), m.index)
    // “916g共2盒” 是 916g 分 2 盒，重量已是总重
    if (!new RegExp('\\d+(?:\\.\\d+)?\\s*(?:' + UNIT_ALT + ')\\s*$').test(before)) {
      return { n: parseInt(m[1], 10), kind: 'gong', parts: [parseInt(m[1], 10)] }
    }
  }

  // 3) 任选N件 / 拍N件 / 下单N件 / 买N件 / 选N件；可叠加（拍3包拍2件 = 6）
  const parts = []
  // “A+B 各1罐” -> 2 件
  const ge = /各\s*([0-9一二两三四五六七八九十]+)\s*(?:罐|袋|盒|包|瓶|桶|箱)/.exec(title)
  if (ge) {
    const gn = /^\d+$/.test(ge[1]) ? parseInt(ge[1], 10) : ({ 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6 }[ge[1]] || 0)
    if (gn >= 1) parts.push(2 * gn)
  }
  const re = /(?:任选|拍|下单|购买|买|选)\s*([0-9一二两三四五六七八九十]+)\s*(件|袋|盒|包|瓶|罐|箱|提|桶|组|杯|份)/g
  const cn = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
  while ((m = re.exec(title))) {
    const n = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : (cn[m[1]] || 0)
    if (n > 1) parts.push(n)
  }

  // 4) N件任选（如 “约10只*10件任选”）
  if (!parts.length) {
    m = /(\d+)\s*件\s*任选/.exec(title)
    if (m && parseInt(m[1], 10) > 1) parts.push(parseInt(m[1], 10))
  }
  // 5) 裸 “N件”（如 “洋琪…70g 9件 7.78元”）
  if (!parts.length) {
    m = /(?:^|\s)(\d+)\s*件(?=\s|$|元|，|,)/.exec(title)
    if (m && parseInt(m[1], 10) > 1) parts.push(parseInt(m[1], 10))
  }
  // 6) 标题前部“约N只”之后另有 M袋/盒（如 “1kg约54只 12袋”）
  if (!parts.length) {
    m = /约\s*\d+\s*(?:只|个|枚|根|条|片|粒|支)[^0-9]{0,4}(\d+)\s*(?:袋|盒|包|罐|箱)/.exec(title)
    if (m && parseInt(m[1], 10) > 1) parts.push(parseInt(m[1], 10))
  }
  if (parts.length) {
    const n = parts.reduce((a, b) => a * b, 1)
    return { n, kind: 'verb', parts }
  }
  return null
}

/** 正文件数：优先“到手/发M件”，否则取明确的 下单/任选/购买/买/拍 N件 最大值。 */
function contentOrderCount (content) {
  if (!content) return 0
  const cn = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
  let m = /到手\s*([0-9一二两三四五六七八九十]+)\s*件/.exec(content)
  if (m) {
    const n = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : (cn[m[1]] || 0)
    if (n > 1) return n
  }
  m = /发\s*(\d+)\s*(?:包|袋|盒|瓶|罐|桶|件)/.exec(content)
  if (m && parseInt(m[1], 10) > 1) return parseInt(m[1], 10)
  // “加购/加购物车”是购物车动作而非购买件数，不参与件数倍率。
  const re = /(?:下单|任选|购买|买|拍|选)\s*([0-9一二两三四五六七八九十]+)\s*(件|份|单|袋|盒|包|瓶|罐|箱|提|桶)/g
  let best = 0
  while ((m = re.exec(content))) {
    const n = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : (cn[m[1]] || 0)
    if (n > 1 && n > best) best = n
  }
  // 裸 “2件73.8元”
  const bare = /(?:^|[^0-9])(?<![-~—])(\d+)\s*件[^0-9]{0,2}?(\d+(?:\.\d+)?)\s*元/g
  while ((m = bare.exec(content))) { const n = parseInt(m[1], 10); if (n > 1 && n > best) best = n }
  return best
}

function evaluate (input) {
  const rawTitle = String((input && input.title) || '').trim()
  const title = normalizeText(rawTitle.slice(0, MAX_TITLE_CHARS))
  const rawContent = String((input && input.content) || '')
  const content = normalizeText(rawContent.slice(0, CONTENT_EVAL_CHARS))

  const skip = (reason, evidence) => ({
    status: 'skip',
    yuan_per_jin: null,
    total_price: null,
    total_weight_g: null,
    reason,
    evidence
  })

  if (!title) return skip('no_weight', '空标题')

  // v3.563 不可判定兜底（只留真正算不出总重的口径，不用来掩盖可修的错误）：
  //  - “A等7件凑单 60元”：7 件是不同商品、重量各不相同，标题只给了其中一件的重量；
  //  - “火锅丸子各选1件 62元”：各选 1 件是不同单品，总重无法从单一规格推出；
  //  - “赠6件”：赠品件数已知但单件重量未知，整单净重无法确定。
  if (/等\s*\d+\s*件|各选\s*\d+\s*件|(?:赠|送)\s*\d+\s*件(?!\s*[×xX*])/.test(title)) {
    return skip('mixed_offer', '多件混合/赠品件数的总重无法从标题确定')
  }

  // 非食品
  if (NONFOOD_RE.test(title)) {
    return skip('non_food', '标题含非食品关键词')
  }

  // 标题已写每斤价：直接采用，不重复乘件数
  const pj = parsePerJin(title)
  if (pj != null && Number.isFinite(pj) && pj > 0) {
    // 标题只有营销/页面噪声（“选桃金币/足迹/拍下”）且没有任何重量时，不算每斤价
    if (/金币|足迹|拍下/.test(title) && !parseWeight(title)) {
      return skip('no_weight', '每斤价只出现在页面噪声文案里，且没有重量')
    }
    // v3.564：标题明写每斤价，正文又明确“实付/到手/才/折合 X元/斤”且与标题不一致（>10%）
    // 时无法判定哪个是成交口径 —— 宁可不显示也不显示错价，skip 而不是押任一边。
    {
      const cq = /(?:实付|到手|才|最终|折合)\s*[¥￥]?\s*(\d+(?:\.\d+)?)\s*(?:元\s*)?(?:\/\s*斤|一斤|每斤)/g
      let qm
      while ((qm = cq.exec(content))) {
        const q = num(qm[1])
        if (q > 0 && Math.abs(q - pj) > Math.max(0.05, pj * 0.1)) {
          return skip('price_conflict', '标题每斤价 ' + pj + ' 与正文到手每斤价 ' + q + ' 冲突')
        }
      }
    }
    return {
      status: 'computed',
      yuan_per_jin: round4(pj),
      total_price: null,
      total_weight_g: null,
      reason: null,
      evidence: '标题已写 ' + pj + ' 元/斤，直接采用（不重复乘件数）'
    }
  }

  // 带箱/含箱/毛重：必须有净重（正文也写“带箱X斤”而标题/正文都没净重时同样 skip）
  const hasGross = GROSS_RE.test(title) || GROSS_RE.test(content)
  let netInfo = null
  if (hasGross) {
    const tClean = title.replace(FRUIT_SIZE_RE, ' 单果 ').replace(NOISE_RE, ' ')
    netInfo = parseNet(tClean)
    if (!netInfo && /净重/.test(content)) {
      const cClean = content.replace(FRUIT_SIZE_RE, ' 单果 ').replace(NOISE_RE, ' ')
      netInfo = parseNet(cClean)
    }
    if (!netInfo) {
      return skip('gross_weight_only', '只有带箱/含箱/毛重，未给净重')
    }
  }

  const firstOffer = title.split('，')
  const multiOffer = firstOffer.length > 1 && firstOffer.every((p) => /元/.test(p))
  let priceInfo = parsePrice(multiOffer ? firstOffer[0] : title)
  if (!priceInfo) return skip('no_weight', '标题没有明确整单价格')

  let w = netInfo
    ? { baseG: netInfo.g, mult: 1, uncertainCount: 0, uncertainUnit: null, g: netInfo.g, source: netInfo.source, fixedTotal: true }
    : parseWeight(title)

  if (!w) {
    // 标题只有件数（如 “玉米8根 拍3件”），正文明确给出“共W斤”时才采用
    if (!VOLUME_RE.test(title)) {
      const gm = GONG_W_RE.exec(content)
      if (gm && !/带箱|含箱|毛重/.test(title)) {
        const g = num(gm[1]) * UNIT_G[gm[2]]
        w = {
          baseG: g,
          mult: 1,
          uncertainCount: 0,
          uncertainUnit: null,
          g,
          source: '正文共W',
          fixedTotal: false,
          fromContent: true
        }
      }
    }
  }

  if (!w) {
    if (VOLUME_RE.test(title)) return skip('volume_only', '只有体积 ml/L，没有质量单位')
    // 标题完全无重量、正文是淘宝“规格：…/单根/单果”或有“W任选N件”时才采用正文
    if (!VOLUME_RE.test(title)) {
      let cw = null
      if (/规格/.test(content)) cw = parseWeight(content)
      else if (/单(根|颗|只|个|枚|片)/.test(content)) {
        cw = parseWeight(content)
        if (cw && !cw.ambiguous) {
          const tm = /(\d+)\s*(根|颗|只|个|枚)/.exec(title)
          if (tm && parseInt(tm[1], 10) > 1) cw = Object.assign({}, cw, { mult: parseInt(tm[1], 10), source: cw.source + '×' + tm[1] + tm[2] })
        }
      } else if (titleCounts(title) && /\d+(?:\.\d+)?\s*(?:g|G|克|kg|斤)[^0-9]{0,3}任选\s*\d+\s*件/.test(content)) {
        cw = parseWeight(content)
      } else if (/\d+(?:\.\d+)?\s*(?:g|G|克)\s*[*×xX]\s*\d+\s*(?:包|袋|盒)/.test(content) && !/赠|送/.test(content.slice(Math.max(0, content.indexOf('g') - 6), content.indexOf('g') + 6))) {
        cw = parseWeight(content)
      }
      if (cw && !cw.ambiguous) w = Object.assign({}, cw, { fromContent: true })
    }
  }
  // 正文“N件W斤/克”（如标题 4斤、正文“2件8斤”）：N>1 且大于标题单件重量时，
  // 按正文给出的整单总净重计（标题是单件规格，件数在正文里写明）。
  if (w && w.baseG && (w.mult || 1) === 1 && !w.fixedTotal) {
    const cm = /(\d+)\s*件\s*(\d+(?:\.\d+)?)\s*(kg|KG|Kg|公斤|千克|斤|g|G|克)/.exec(content)
    if (cm) {
      const cg = num(cm[2]) * UNIT_G[cm[3]]
      if (parseInt(cm[1], 10) > 1 && cg > w.baseG) {
        w = Object.assign({}, w, {
          baseG: cg,
          mult: 1,
          g: cg,
          giftG: 0,
          source: '正文' + cm[0],
          fixedTotal: true
        })
      }
    }
  }
  if (!w) return skip('no_weight', '标题没有质量重量')
  // “3.8g*12盒” 的 g 是蛋白质含量，不是净重
  if (w.baseG > 0 && w.baseG < 5 && /奶/.test(title) && /盒/.test(title) && !/奶酪/.test(title)) {
    return skip('no_weight', '小 g 值是蛋白/营养含量，不是质量')
  }
  if (w.ambiguous) {
    // 标题并列多个重量，正文明确“净重W”（非“左右”）时可消歧
    if (/净重|净\s*\d/.test(content) && !/左右/.test(content)) {
      const cn2 = parseNet(content)
      if (cn2) w = { baseG: cn2.g, mult: 1, uncertainCount: 0, uncertainUnit: null, g: cn2.g, source: '正文' + cn2.source }
    }
    // 标题是两档商品并列（A 22.9元，B 29.9元）：取第一档
    if (w.ambiguous && /，/.test(title) && title.split('，').every((p2) => /元/.test(p2))) {
      const cw0 = parseWeight(title.split('，')[0])
      if (cw0 && !cw0.ambiguous) {
        w = cw0
        priceInfo = parsePrice(title.split('，')[0]) || priceInfo
      }
    }
    if (w.ambiguous) return skip('no_weight', '多个重量无法判定：' + w.values.join('/'))
  }

  const price = priceInfo.price
  if (!Number.isFinite(price) || !(price > 0)) {
    return skip('no_weight', '标题价格无效（非正数或 NaN）')
  }

  // v3.563：正文明确“共W”且 W 与标题单包重量一致 → 视为整单总重，不乘标题件数。
  // （例：盼盼瑞士卷640g32袋装…“*32袋装；共1.28斤量”：1.28斤=640g 是整单，32 是包内小袋）
  if (!w.fixedTotal && (w.mult || 1) > 1) {
    const gm = GONG_W_RE.exec(content)
    if (gm) {
      const cg = num(gm[1]) * UNIT_G[gm[2]]
      // “共250g*2袋 / 含料包共141g*5袋”是每包重量×件数，不是整单总重，不能压成单包。
      const afterGong = content.slice(gm.index + gm[0].length)
      const perPackGong = /^\s*[*×xX＊]\s*\d+\s*(?:袋|包|盒|瓶|罐|桶|提)/.test(afterGong)
      if (!perPackGong && cg > 0 && near(cg, w.baseG, Math.max(1, w.baseG * 0.02))) {
        w = Object.assign({}, w, {
          mult: 1,
          g: w.baseG,
          fixedTotal: true,
          source: (w.source || '') + '（正文共' + gm[1] + gm[2] + '=整单总重）'
        })
      }
    }
  }

  // v3.563：无分隔符“gNN袋/包”默认按整单总重（例：安井虾滑900g6袋 = 整包900g、6 个内袋），
  // 不乘标题件数；仅当正文给出“折X元/袋、每袋X元”等每袋单价且 X×件数≈标题价时，
  // 才说明 900g 是每袋重、按每袋重×件数计。小包装零食（单包装<100g，如“10g40包”）
  // 仍按每袋重×件数（“10g40包”不可能合计只剩 10g）；≥100g 的“140g20包”这类
  // 无分隔符写法按整单总重（实际是 7g×20 小包，不能把 140g 再乘 20）。
  if (w && !w.fixedTotal && (w.mult || 1) > 1 && /^(袋|包)$/.test(w.multUnit || '')) {
    const ns = /(\d+(?:\.\d+)?)\s*(?:g|G|克)(\d+)\s*(袋|包)/.exec(title)
    if (ns && parseInt(ns[2], 10) === w.mult && ns[3] === w.multUnit &&
      w.mult >= 4 && w.baseG >= 100) {
      // v3.564：仅 4 袋以上才默认“整单总重内的内袋数”；“500g2袋/900g3袋”这类
      // 2~3 袋无分隔符是小零售包装规格（每袋 W×N），旧口径会误压成单袋重量。
      let contentPerBag = false
      const bagRes = [
        new RegExp('(?:折合?|合)?\\s*(\\d+(?:\\.\\d+)?)\\s*元?\\s*/\\s*' + w.multUnit, 'g'),
        new RegExp('每\\s*' + w.multUnit + '\\s*(\\d+(?:\\.\\d+)?)\\s*元?', 'g')
      ]
      for (const bre of bagRes) {
        let bm
        while ((bm = bre.exec(content))) {
          const unitPrice = num(bm[1])
          if (unitPrice > 0 && near(unitPrice * w.mult, price, Math.max(1, price * 0.03))) {
            contentPerBag = true
            break
          }
        }
        if (contentPerBag) break
      }
      if (!contentPerBag) {
        w = Object.assign({}, w, {
          mult: 1,
          g: w.baseG,
          fixedTotal: true,
          source: (w.source || '') + '（无分隔符整单总重，不乘' + w.mult + '件）'
        })
      }
    }
  }

  // 正文明确 “P元/斤（一斤/每斤P）” 且 P=标题价：直接作为每斤价
  {
    const p = escNum(price)
    const jinRe = new RegExp('(?:' + p + ')\\s*元?\\s*(?:/\\s*斤|一斤|每斤)|每斤\\s*' + p + '(?![0-9.])')
    if (jinRe.test(content) || jinRe.test(title)) {
      return {
        status: 'computed',
        yuan_per_jin: round4(price),
        total_price: null,
        total_weight_g: null,
        reason: null,
        evidence: '正文/标题明确 ' + price + ' 元/斤，直接采用'
      }
    }
  }

  // 内容提到“净重W”且 W 与当前主重量一致 → 赠品不计入
  if (w.giftG) {
    const nm = /(?<!共)净重\s*(\d+(?:\.\d+)?)\s*(kg|KG|Kg|g|G|克|斤)/.exec(content)
    if (nm) {
      const ng = num(nm[1]) * (nm[2] === '斤' ? 500 : (/^(kg|KG|Kg)$/.test(nm[2]) ? 1000 : 1))
      if (near(ng, w.baseG, Math.max(1, w.baseG * 0.02))) w = Object.assign({}, w, { giftG: 0 })
    }
  }
  // 标题无赠品、正文明确“赠 W(*N)”且 >=100g → 计入赠品重量
  if (!w.giftG && w.baseG && !/[赠送]/.test(title) && /赠/.test(content)) {
    const gf = extractGift(content)
    if (gf.g >= 100) w = Object.assign({}, w, { giftG: gf.g })
  }

  // “100条3g/条 … 赠20条” -> 赠品按条数×每条重量
  if (w.multUnit === '条' && w.baseG <= 5) {
    const gm = /赠\s*(\d+)\s*条/.exec(content)
    if (gm) w = Object.assign({}, w, { giftG: (w.giftG || 0) + parseInt(gm[1], 10) * w.baseG })
  }

  // 正文“总共到手…净重W”优先（如 1900g 标题、实际净重1800g）
  {
    const hm = /(?:总共|一共|合计|到手)[^0-9]{0,10}净重\s*(\d+(?:\.\d+)?)\s*(kg|KG|Kg|g|G|克|斤)/.exec(content)
    if (hm && !/净重/.test(w.source || '')) {
      const hg = num(hm[1]) * (hm[2] === '斤' ? 500 : (/^(kg|KG|Kg)$/.test(hm[2]) ? 1000 : 1))
      if (hg > 0 && !near(hg, w.baseG, Math.max(1, w.baseG * 0.02))) {
        w = Object.assign({}, w, { baseG: hg, mult: 1, g: hg, giftG: 0, source: '正文净重' + hg + 'g' })
      }
    }
  }

  const baseMult = w.mult || 1
  let mult = baseMult
  let effPrice = price

  // 标题件数线索（任选N件/拍N件/共N袋/拍N件发M包）。
  // - 共W/组合总重（fixedTotal）不再乘。
  // - 标题件数股票乘积 = 包装倍率时，多为同一含义（如 “117g*7桶 拍7件”），不重复乘。
  // v3.563：标题价是“X元/袋、X元/件”这种单位尾价时，价格已经是单件/单袋价，
  // 不能再按“拍N件”去乘重量（例：5kg 拍2件 29.9元/件 → 2.99元/斤，而不是 1.495）。
  // 正文“P元一箱/一件/一袋（P=标题价）”说明标题价是单份价，不再乘标题“拍N件”
  // （例：统一小浣熊35g*30包拍7件 21元 + 正文“拍7件 🈴21元一箱” → 21元/箱，箱=35g×30包）。
  const contentUnitTail = new RegExp('(?:^|[^0-9.])' + escNum(price) + '\\s*元?\\s*一(?:箱|件|袋|包|盒|提|桶|罐|瓶|份)').test(content)
  const tc = (w.fixedTotal || priceInfo.unitTail || contentUnitTail) ? null : titleCounts(title)
  let tcApplied = contentUnitTail
  if (tc && tc.n > 1 && price / tc.n >= 1) {
    if (tc.kind === 'gong') {
      mult = tc.n
      tcApplied = true
    } else if (tc.kind === 'shipped') {
      // “拍1发3袋”：发货件数已经体现在重量倍率里，不能再乘一次。
      // v3.564：“100g拍10件发14包”这类标题重量是单包重、包装倍率仍为 1 时，
      // 必须按发货件数 14 包计重（旧口径只标记已处理，导致重量只剩 100g）。
      if (!w.fixedTotal && baseMult === 1 && tc.n > 1 && tc.n <= 60) {
        mult = tc.n
        w = Object.assign({}, w, { mult: tc.n, g: w.baseG * tc.n, source: (w.source || '') + '×' + tc.n })
      }
      tcApplied = true
    } else if (w.multUnit === '件') {
      // “70g 9件”“720g 3件”：W×件数本身就是标题的件数，不是“规格 × 购买件数”。
      tcApplied = true
    } else {
      // v3.563：包装倍率与件数相同也不能默认“同一含义”。“85g*3袋 拍3件”是
      // 一件含 3 袋、共拍 3 件（9 袋）；旧口径跳过倍率只算 3 袋。
      // v3.564：但正文明确每容器单价且单价×包装倍率≈标题价时（如 “1kg*5袋拍5件
      // 44.5元” + “共发1kg*5袋 折8.9元/袋”），包装数本身已是整单量，不能再乘件数。
      let baseOnly = false
      if (baseMult > 1 && /^(袋|包|盒|罐|瓶|桶|提|箱)$/.test(w.multUnit || '')) {
        const ur = new RegExp('(?:折合?\\s*)?(\\d+(?:\\.\\d+)?)\\s*元?\\s*/\\s*' + w.multUnit, 'g')
        let um
        while ((um = ur.exec(content))) {
          const up = num(um[1])
          if (up > 0 && near(up * baseMult, price, Math.max(1, price * 0.2)) &&
            !near(up * baseMult * tc.n, price, Math.max(1, price * 0.1))) {
            baseOnly = true
            break
          }
        }
        if (!baseOnly) {
          const eu = new RegExp('每\\s*' + w.multUnit + '\\s*(\\d+(?:\\.\\d+)?)\\s*元?').exec(content)
          if (eu) {
            const up = num(eu[1])
            if (up > 0 && near(up * baseMult, price, Math.max(1, price * 0.2)) &&
              !near(up * baseMult * tc.n, price, Math.max(1, price * 0.1))) baseOnly = true
          }
        }
      }
      mult = baseOnly ? baseMult : baseMult * tc.n
      tcApplied = true
    }
  }

  // v3.564：正文“任选9件79.9送1件，折7.9/件” → 到手是 10 件；只有正文单件价
  // 与 price/(N+赠数) 对得上时才把赠品件数并进总件数（必须是同规格可计重商品）。
  if (tc && tcApplied && tc.kind === 'verb' && /(?:送|加赠|加送)\s*(\d+)\s*件/.test(content)) {
    const extra = parseInt(/(?:送|加赠|加送)\s*(\d+)\s*件/.exec(content)[1], 10)
    const n2 = tc.n + extra
    if (extra >= 1 && extra <= 5 && n2 <= 60 && price / n2 >= 1) {
      const fu = /(?:折合?|每件)\s*(\d+(?:\.\d+)?)\s*元?\s*\/\s*件/.exec(content)
      if (fu && near(num(fu[1]), price / n2, Math.max(0.05, (price / n2) * 0.03))) {
        mult = baseMult * n2
      }
    }
  }

  // 买一送一/买一赠一/拍一赠一 -> 重量×2
  if (BONUS_RE.test(title)) { mult *= 2; tcApplied = true }

  const cCounts = contentCounts(content)
  const totals = contentTotals(content)
  const totalMatchesTitle = totals.some((x) => near(x, price, 0.02))

  // “*2只说 拍2件 + 正文明确整单价”的例外（正文件数=包装倍率但单位不同）
  const specialContentN = !w.fixedTotal && !tcApplied && /^(盒|只)$/.test(w.multUnit || '') && baseMult === 2 &&
    contentOrderCount(content) === baseMult &&
    new RegExp('(?:拍|下单|买|购买|任选)\\s*' + baseMult + '\\s*件').test(content) &&
    new RegExp(escNum(price) + '\\s*元').test(content)

  // 正文“单件价”信号：不乘件数（标题价按单件计）
  // v3.564：标题已有包装倍率且单位是容器时，正文“每件 P / 一份 P”指的是整包（含全部
  // 内袋）的单价，不能把包装倍率也清零（“80g*8袋 6元” + “每件6”仍是 640g/件）；
  // 单位尾价与包装单位不同（“100g*10袋 1.89元/件”）同理保留 ×10，只有“元/袋”同单位
  // 才表示按单袋重计。
  const perOuterPiece = new RegExp('(?:每件|一份)[^0-9]{0,4}' + escNum(price) + '(?![0-9.])').test(content)
  const outerTail = !!(priceInfo.unitTail && priceInfo.tailUnit && w.multUnit && priceInfo.tailUnit !== w.multUnit)
  const keepPackMult = baseMult > 1 && /^(袋|包|盒|罐|瓶|桶|提|箱)$/.test(w.multUnit || '') &&
    (outerTail || (!priceInfo.unitTail && perOuterPiece))
  if (contentSaysPerUnit(content, price, mult, cCounts, title, priceInfo.unitTail, w.baseG, w.multUnit)) {
    mult = keepPackMult ? baseMult : 1
  } else if (!w.fixedTotal && (totalMatchesTitle || specialContentN) && !tcApplied) {
    // v3.563：不再因为正文出现“凑单/凑单1件”就放弃件数换算——大量京东条目的
    // “下单N件，实付低至X元”紧挨着“凑单1件”，旧口径会把总价当单件价（例：馄饨
    // 500g 下单4件 实付26.84，旧值 26.84元/斤，实际 6.71元/斤）。
    if (w.uncertainCount > 1) {
      // 标题 W 后无×件数（如 720g 3件 / 360g10袋）：只有正文给出同件数或“1件”时才调整
      const same = cCounts.find((c) => c.n === w.uncertainCount)
      const one = cCounts.find((c) => c.n === 1)
      if (one) mult = 1
      else if (same) mult = w.uncertainCount
    }
    if (mult === baseMult) {
      // 正文明确“下单/买/拍/任选 N件（实付=标题价）”：按 N 件计。
      // N 与标题包装倍率相同（如 “10斤装*2 拍2件”）时不重复乘。
      const N = contentOrderCount(content)
      if (N > 1 && N !== baseMult && !/[*×xX]\s*\d+\s*件/.test(w.source || title) && !(w.uncertainCount > 0 && /个\s*装/.test(title))) {
        // v3.563：“下12袋到手7.23元”这类总价低到每件不足 1 元，说明 7.23 是单件价
        // （12 袋 1kg 水饺不可能 7.23 元）；不能把重量乘 12 去算 0.30 元/斤。
        if (price / N < 1) {
          // 按单件价处理，不乘件数
        } else {
          mult = baseMult * N
          // 正文同时给出 p×N 的整单实付时，用整单实付作为价格口径
          const T = totals.find((x) => near(x, price * N, Math.max(0.3, price * N * 0.03)))
          if (T) effPrice = T
        }
      } else if (N === baseMult && baseMult === 1) {
        mult = N
      } else if (N === baseMult && baseMult === 2 && /^(盒|只)$/.test(w.multUnit || '') && new RegExp('(?:拍|下单|买|购买|任选)\\s*' + N + '\\s*件').test(content) && (totals.some((x) => near(x, price, Math.max(0.3, price * 0.02))) || new RegExp(escNum(price) + '\\s*元').test(content))) {
        // “300g×2盒 拍2件 💰29.8 整只” 这类：总和价与标题价相同 → 按 N 倍计
        mult = baseMult * N
      }
    }
    // 兜底：正文“N件 + 折合单件价×N=标题价”且标题无件数
    if (mult === baseMult && baseMult === 1) {
      const N2 = cCounts.find((c) => !c.bare && c.n > 1)
      if (N2) {
        const unitRe = /折合?\s*(\d+(?:\.\d+)?)\s*元?\s*\/\s*(袋|包|件|盒|瓶|罐|个|只)/g
        let um
        let confirmed = false
        while ((um = unitRe.exec(content))) {
          if (near(num(um[1]) * N2.n, price, Math.max(0.1, price * 0.03))) {
            confirmed = true
            break
          }
        }
        if (confirmed) mult = N2.n
      }
    }
  }

  // v3.563：正文给出“单件价 × 件数 = 共X元（=标题价）”但没有明说件数的情况。
  // 例：“2.99元/件（共29.9元）” → 10 件，应按 100g×10=1000g 计，而不是单件 100g。
  if (!w.fixedTotal && mult === baseMult && baseMult === 1) {
    const bulkUnit = /(\d+(?:\.\d+)?)\s*元?\s*\/\s*(?:件|个|袋|盒|包|瓶|罐)/.exec(content)
    const bulkTotal = /共\s*(\d+(?:\.\d+)?)\s*元/.exec(content)
    if (bulkUnit && bulkTotal) {
      const unitPrice = num(bulkUnit[1])
      const total = num(bulkTotal[1])
      if (unitPrice > 0 && near(total, price, Math.max(0.05, price * 0.01))) {
        const cnt = total / unitPrice
        const rounded = Math.round(cnt)
        if (rounded >= 2 && rounded <= 100 && near(cnt, rounded, 0.05)) mult = rounded
      }
    }
  }

  // v3.563：正文“29元含赠6袋，折合4.8元/袋” → 到手是 6 袋，不是 1 袋。
  if (!w.fixedTotal && mult === baseMult && baseMult === 1) {
    const giftCount = /含赠\s*(\d+)\s*(袋|包|盒|瓶|罐|件|个|只)/.exec(content)
    if (giftCount) {
      const n = parseInt(giftCount[1], 10)
      if (n >= 2 && n <= 60) mult = n
    }
  }
  // v3.563：正文“买一赠一 / 到手共2袋”而标题只写了单袋重量时，按 2 份计。
  if (!w.fixedTotal && mult === baseMult && !BONUS_RE.test(title)) {
    if (/买一[送赠]一|买1[送赠]1|拍一赠一|拍1赠1/.test(content)) mult = baseMult * 2
  }

  // v3.564：标题“300g×10只”配正文“折6.87元/袋” → 300g 是整包净重、10 只是包内个数，
  // 不是 10 只每只 300g；只有正文明确按“袋/盒/包/份”计价的同价信号才压成整包重。
  if (!w.fixedTotal && (w.mult || 1) > 1 && /^(只|枚)$/.test(w.multUnit || '') &&
    w.baseG / w.mult <= 40) {
    const packPriceRe = new RegExp('(?:折合?|每)\\s*' + escNum(price) + '\\s*元?\\s*/\\s*(?:袋|盒|包|份)')
    if (packPriceRe.test(content)) {
      mult = 1
      w = Object.assign({}, w, {
        mult: 1,
        g: w.baseG,
        source: (w.source || '') + '（包内个数，按整包重）'
      })
    }
  }

  // v3.563：标题只写单份价、正文明确整单实付（P的整数倍）时，用整单实付计总价。
  // 例：思念水饺10斤 13.4元，正文“实付53.59元”；13.4×4=53.6，实际 10斤总价 53.59。
  if (!w.fixedTotal && mult === baseMult && baseMult === 1 && effPrice === price &&
    /\d+\s*斤/.test(title) && /[0-9一二两三四五六七八九十]+\s*斤/.test(content) &&
    contentOrderCount(content) <= 1 && !/[*×xX]\s*\d+\s*件/.test(title) &&
    !/(?:下单|任选|购买|加购|买|拍)\s*[0-9一二两三四五六七八九十]+\s*件/.test(content)) {
    const T = totals.find((x) => {
      if (!(x > price * 1.5)) return false
      const n = x / price
      const rn = Math.round(n)
      return rn >= 2 && rn <= 12 && near(n, rn, 0.03)
    })
    if (T) effPrice = T
  }

  // v3.569：标题按件卖、正文明确“P元/件（每件）”时，标题价是单件价；
  // 若重量按购买件数放大（mult/baseMult=N），总价也要同步 ×N。
  // 例：湾仔码头 1000g/件 任选4件，正文“到手22.97元/件” → 总价 91.88、总重 4kg。
  if (effPrice === price && baseMult > 0 && mult > baseMult) {
    const p = escNum(price)
    const perPiece = new RegExp('(?:^|[^0-9.])' + p + '\\s*元?\\s*/\\s*(?:件|袋|盒|包|瓶|罐|个|只)').test(content) ||
      new RegExp('(?:每件|单件|一件)\\s*[^0-9]{0,4}' + p + '(?![0-9.])').test(content)
    if (perPiece) {
      const n = mult / baseMult
      if (Number.isFinite(n) && n > 1 && Math.abs(n - Math.round(n)) < 1e-9) {
        effPrice = Math.round(price * n * 100) / 100
      }
    }
  }

  // v3.569：“买2件41.72，共返32超市卡”的标题价是返卡前总价，按净价扣返卡。
  // 若标题/正文已是单件净价（如“每件20.86返16卡”对应标题 4.86），不重复扣。
  if (effPrice === price && content) {
    const rebM = /返\s*(?:¥|￥)?\s*(\d+(?:\.\d+)?)\s*元?\s*(?:超市卡|购物卡|京东卡|京豆|卡)/.exec(content)
    if (rebM) {
      const reb = num(rebM[1])
      const p = escNum(price)
      const perUnit = new RegExp('(?:^|[^0-9.])' + p + '\\s*元?\\s*/\\s*(?:件|袋|盒|包|瓶|罐|个|只)').test(content)
      const perUnitReb = /(?:每件|单件|一件)?\s*(\d+(?:\.\d+)?)\s*元?\s*[^。；;\n]{0,8}?返\s*(\d+(?:\.\d+)?)\s*元?\s*(?:超市卡|购物卡|京东卡|京豆|卡)/.exec(content)
      const alreadyNet = perUnit || !!(perUnitReb && near(num(perUnitReb[1]) - num(perUnitReb[2]), price, 0.05))
      const orderTotal = /(?:买|拍|下单|购买)\s*\d+\s*件/.test(content) && /(?:共返|返)\s*\d/.test(content)
      if (!alreadyNet && orderTotal && reb > 0 && reb < effPrice) {
        effPrice = Math.round((effPrice - reb) * 100) / 100
      }
    }
  }

  const totalWeight = w.baseG * mult + (w.giftG || 0)
  if (!(totalWeight > 0)) return skip('no_weight', '总重无效')

  const totalPrice = effPrice // 标题价口径；若标题是单件价则与单件重量相配
  let ypj = totalPrice / (totalWeight / 500)
  if (!Number.isFinite(ypj) || !(ypj > 0)) return skip('no_weight', '每斤价无效')

  // v3.563：正文明确写出“P元/斤 / P一斤 / 每斤P”，且与按标题价/重量算出的值明显冲突时，
  // 正文的到手口径优先（例：5kg×2 4.8元，正文两次写 2.4 一斤 → 取 2.4；
  // 10kg 25元 正文写拍下实付 2.5元/斤 → 取 2.5；2件 99.1 正文才 9.9/斤 → 取 9.9）。
  // 排除“平时/原价/日常/市价/超市/至少”这类对比价，避免把参考价当成交价。
  {
    const claims = []
    const cRe = /(\d+(?:\.\d+)?)\s*(?:元\s*)?(?:\/\s*斤|一斤|每斤)|每斤\s*(\d+(?:\.\d+)?)\s*元?/g
    let cm
    while ((cm = cRe.exec(content))) {
      const before = content.slice(Math.max(0, cm.index - 10), cm.index)
      if (/平时|原价|日常|市价|超市|至少|之前|以前|正常/.test(before)) continue
      claims.push(num(cm[1] || cm[2]))
    }
    let picked = null
    for (const p of claims) {
      if (!(p > 0) || !Number.isFinite(p)) continue
      // 成交价通常不高于按标题算出的单价；若标题价明显不合理（<1.5 元/斤）也接受更高的正文价。
      if (p < ypj * 0.85 || (ypj < 1.5 && p > ypj && p <= 15)) { picked = p; break }
    }
    if (picked !== null) ypj = picked
  }

  return {
    status: 'computed',
    yuan_per_jin: round4(ypj),
    total_price: Math.round(totalPrice * 100) / 100,
    total_weight_g: Math.round(totalWeight * 10) / 10,
    reason: null,
    evidence: '价格 ' + totalPrice + ' 元；重量 ' + w.source + ' = ' + totalWeight + 'g；' +
      totalPrice + '÷' + (totalWeight / 500) + '=' + round4(ypj) + '元/斤'
  }
}

// analyze 兼容导出
const analyze = evaluate

module.exports = { evaluate, analyze, parseWeight, parsePrice, parsePerJin }
