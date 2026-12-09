# 墨绘白板 · 增量改色

交互白板，消费模型发出的增量改色指令。指令以字节流到达，可能整段、逐字节或
在任意单一字节处断成两块；白板对这三种投递必须给出完全一致的最终色块与确认
事件。缺末字的中文色名可以先预览，但永远不能变成永久改色。

在此之上，已确认色块接入「印刷样票」流程：两位作者按 **作者 / 板号 / 版次**
发起送样与撤回，印刷员签领；两条作者流在全部字节位置切分、交错、重拼后，
票面上的作者、板号、色值、版次与独立底簿必须逐项一致（见下文
「印刷样票」）。

## 运行

```bash
npm install          # 仅需 playwright（浏览器回归与基准用）
npm start            # http://localhost:4317
npm test             # 32 项 node:test（协议/守卫 + 印刷底簿 + 流式矩阵）
npm run bench:2core  # 白板 32 路并发基准，见“性能”
npm run bench:print  # 印刷样票 80 调用/秒 · 150ms 取回 SLA 基准
```

"界面顶部选择录制：每段录制各有一个“整段 / 逐字节 / 单断点”变体。点“播放”按
固定节拍投递字节（逐字节每块约 12ms，整段 400ms），也可“单条”步进或“重置”。
录制下拉里的「双作者湖蓝样票（18 条）」驱动下方的印刷样票面板，完整故事与
严测见下文「印刷样票」。

## 协议

每条记录以 `LF` 结尾，结构为 `head US payload`，`US = 0x1F`，payload 是 JSON。
因为可能逐字节到达，一条记录大部分时间处于写了一半的状态。

| head | 含义 | payload |
| --- | --- | --- |
| `c.seq` | 配置 | `{ cells, palette, recording, seed }` |
| `p.frame.seq.cell` | 提议 | `{ name }` → 该格暂定色 |
| `x.frame.seq` | 撤回 | `{}` → 清掉该 frame 的暂定色 |
| `k.frame.seq` | 确认 | `{ cells }` → 追加一帧已确认画布 |
| `q.seq` | 收流 | `{ frames, commits, paletteSize }` |
| `s.author.plate.edition.seq2` | 印刷送样 | `{ rid, name, hex }` → 生成样票并预留一张色纸 |
| `w.author.plate.edition.seq2` | 作者撤回 | `{ rid }` → 取消预约，或对已签票开一张冲销凭据 |
| `m.author.seq2` | 作者留言 | `{ text }` → 仅入底簿；正文里的同名词永不产生样票 |

- `seq` 是模 100 的传输计数，`frame` 是提议编号，`cell` 是 0–11 的格号。
- 印刷头末段 `seq2` 同样是模 100 两位补零；`author` 为作者席位
  （规范两席 `A`=甲席、`B`=乙席，字母开头、最长 8 字符），`plate` 是板号，
  `edition` 是该作者该板的版次。样票业务键为 `author:plate:edition`
  （板号印在票面上），因此两位作者同名“湖蓝”、同板号也严格隔离。
- 提议是幂等的折叠：暂定层是提议序列的纯函数，因此任何投递切分都得到相同的
  最终暂定状态。
- 读取器只按结构处理 JSON：花括号配平、字符串内外、`\\` 与 `\"` 转义都在字节层
  判断，中文 UTF-8 可以断在任意字节之间。payload 只在闭合那一刻才解码。

## 缺末字预览与永不落定

`resolveName` 返回四种状态：

- `exact`：整名命中色板，可确认；
- `prefix`：恰好是唯一色名的真前缀（如 `黛` → `黛蓝`、`墨玉` → `墨玉黑`），
  **可预览、不可确认**；
- `ambiguous`：多个色名共享前缀（如 `石` 同时是 `石青`/`石绿`），不解析；
- `unknown`：无匹配。

确认记录里只要出现非 `exact` 的名，该格被拒绝（计入 `rejects`），画布保持原状。
因此“缺末字可以预览、不能留下永久改色”在数据层就是硬约束。`partial-guard`
录制专门演示这点：`珊`/`珊瑚`/`石`/`朱砂` 全部被拒绝，同一条确认里的
`珊瑚红`/`石青`/`石绿`/`朱砂"红"` 正常落定。

## 转义引号

色板里 `朱砂"红"` 带字面双引号。线上 JSON 写成 `{"name":"朱砂\"红\""}`，读取器
的结构扫描必须把 `\"` 视作字符串内的引号，否则会在引号处提前判定闭合。测试
`escaped quotes in a colour name round-trip` 直接断言录制流里含有 `\"`，并且最终
画布保留了完整的 `朱砂"红"`。

## 三种投递一致性

`src/recording.js` 的 `deliveries(bytes)` 生成：

- `whole`：一块；
- `bytewise`：N 个单字节块；
- `splits`：对每个 `at ∈ [1, N)` 生成两块 `[0, at)` 与 `[at, N)`。

`test/protocol.test.mjs` 对两段录制分别跑全部三种投递（`N-1` 个断点逐一比对），
断言记录数、画布、事件列表、拒绝数全部深相等。界面里的「全断点自检」按钮在
浏览器内做同一件事，输出例如：

```
一致 · 1683 字节 · 1682 个断点 · 逐字节 OK
```

## 性能

基准 `bench/browser-bench.mjs`：在一个浏览器进程内跑 32 路并发回放，整进程用
`taskset -c 0,1` 限定双核，合计投递速率 3 MiB/s，持续 15s（约 47 MiB）。每路流
各自维护 `Session + RecordReader`，把录制按 256 字节块轮转投递，渲染也落在同一
rAF 循环里。

延迟定义：从一条 `k`（确认）记录收齐（读取器回调触发的时刻）到该确认对应的
画布格子在 DOM 中取回正确背景色（下个 rAF 之后）的间隔。这覆盖了解析、折叠、
应用到实际显色。

2 核实测（arm64，10 核机器上限制为 0,1）：

```
streams       32
mbps          3
bytesFed      47,185,920   (45 MiB)
commits       168,192  / 168,192   (全部收齐)
p50           15.6 ms
p95           18.6 ms
p99           19.5 ms
max           25.1 ms
visibleFail  0
sigAllEqual   true         (32 路最终画布快照逐字节相同)
```

P95 18.6ms，低于 60ms 上限。`framesAllEqual`/`sigAllEqual` 同时保证 32 路并发下
每路都收齐了全部 5256 帧确认，且最终画布与单路一致。

## 印刷样票 · 作者 / 板号 / 版次签领

白板确认下来的色块接入印刷流程：两位作者席位（`A`=甲席、`B`=乙席）各自发起
送样与撤回，印刷员按 **作者 + 板号 + 版次** 签领。领域核心是
`src/printshop.js` 的 `PrintShop`——与字节读取器独立的确定性折叠状态机，
在界面里和白板 `Session` 挂在同一个 `RecordReader` 回调上，各折各的状态。

### 出单门槛与对抗内容

- 只有已经通过 `k` 确认帧落定（或界面取色时同步 `confirmBlocks`）的板号
  才能出单；送样的 `name/hex` 必须与该板已确认色块逐项一致，否则记
  `submit-rejected`（`color-unconfirmed` / `color-mismatch` /
  `bad-color-value` / `unknown-author`），不生成样票、不耗色纸。
- 传到一半的半个色值在字节层无法完成 JSON 闭合，读取器不会回调；即便
  构造出缺少合法 `hex` 的记录，提交折叠也以 `bad-color-value` 拒绝。
- 正文里顺口提到的同名词走 `m.*` 留言头（录制里有
  `m.B.11 {"text":"湖蓝这个名字我也给色块起了；我的迟到撤回只撤我自己的版次"}`），
  只产生 `message` 台账事件，永远不产生样票。

### 生命周期与“恰好一张凭据”

```
s 送样                      reserved   色纸余额 -1（预留一张色纸）
印刷员 lock                 locked     锁定待签，余额不动
印刷员 sign                 signed     实物签走，写入该席实物签单（确认事件顺序）
作者 w（reserved/locked）  cancelled  只取消预约，余额 +1，不开凭据
作者 w（signed）            reversed   已实际签走 → 恰好一张冲销凭据
                                      RV-<author>:<plate>:<edition>
```

- 业务键 `author:plate:edition` 唯一；同一版次的重复声明（尾片重发、
  重连后重放）落 `submit-duplicate`，绝不重复耗纸。记录身份先用
  `payload.rid`、否则用整条 `head`，在 `seen` 集合去重，业务键再兜一层。
- 已签票撤回只开一张冲销凭据（如 `RV-B:3:1`），并把 `reversalId` 盖到
  该席那条实物签单上；锁定未签的撤回只释放预约。对已终态票的重复撤回
  落 `withdraw-noop`，不会开出第二张凭据。
- 同名隔离：A、B 都对板 3 送“湖蓝”第 1 版，A 的迟到撤回只取消 `A:3:1`，
  `B:3:1` 及其后续版次不受影响。

### 双作者全字节切分交错严测

`src/print-matrix.js` 构造两条独立作者流（A 流 295 字节、B 流 253 字节，
各 5 条记录：送样 / 留言 / 送样 / 撤回 / 送样），把两条流在**每一个内部
字节位置**切开（A 294 切位 × B 252 切位 = 74,088 个切分对），每对再用
两种交错调度（`cross`：A 前片→B 前片→A 后片→B 后片；`cross-alt`：
B 先起）重拼，合计 **148,176 个变体**。每个变体都与两条流整条直接解析
的参考结果比对：

- 每个作者通道还原出的记录序列（`head` / `malformed` / `payload`）
  逐 JSON 深相等，`reader.malformed === 0`；
- 规范账本 `bookCanon` 完全一致：余额、全部样票的
  `key|status|name|hex`、分作者的送样 / 取消 / 冲销动作序列；
- 跨作者交错只重排全局台账 `seq`，不改变任一席位的字节内顺序与票面字段。

`test/print-stream.test.mjs` 把矩阵固化为 9 项 node:test，另含：
`chunkSize ∈ {1,2,3,7,16,64}` 的逐块轮转（chunkSize=1 即真正的逐字节
双作者交错）；每条泳道在每个切位上的记录深相等；尾片在全部 294 个切位
重复三次的“恰好一张色纸”断言；18 条场景录制的整条 + 全部 1,681 个
单断点拆分的账本 JSON 相等；以及锁定混沌的切位/分支参数化用例。整套在
Node 下约 5 s 跑完，当前 `npm test` 32/32 全绿。

锁定混沌的调度刻意模拟现场：票已锁定待签时，先推入新撤回的第一个片段
（记录未闭合，无任何效果），随后按「旧版重复尾片 ×3（均为自终止记录，
在空闲边界推入）→ 新版确认切成 29 字节块连续推入 → 旧尾片再重发两次 →
旧送样记录前后半片补推并重复后半片」交错。两个分支分别断言：

- 未签（`signed=false`）：新撤回补全后票 `cancelled`、`cancelFrom='locked'`、
  0 张凭据、0 条席签单，余额 = 库存 10 − 两张新票 + 1 次取消 = 9；
- 已签（`signed=true`）：票 `reversed`、恰好一张 `RV-A:3:1`、
  `stats.reversals===1`、A 席唯一签单带 `reversalId`，余额 = 10 − 两票 = 8
  （签走与冲销都不动余额）。

每个混沌变体后都跑 `reconnectVerify()`，并把三条合成记录重放进
`PrintShop.fromLedger(shop.ledger, …)`，断言重建书逐项一致且重放不新增票。

### 独立底簿与重连核验

`PrintShop.ledger` 是只追加的独立底簿（事件 `seq` 单调递增）；色纸余额、
已确认色板、样票、冲销凭据、两席实物签单全部由同一个 `reduceEvent`
折叠派生，`bookProjection()` 给出可 JSON 比较的逐项读模型。界面
「重连两席 · 逐项核验底簿」调用 `reconnectVerify()`：从台账
`PrintShop.fromLedger` 重建一个活店，与当前店投影做 JSON 相等比较。
重建不清空、不重放已发票；`reduceEvent` 对每个带 `key` 的事件恢复
`seen` 身份，因此之后再投递已处理记录仍被去重，不会二次耗纸。

场景源 `recordings/print-two-authors.scenario.json`（16 个步骤编译为
1682 字节、18 条记录，`paperStock: 24`、作者 A/B）讲完整故事：A、B 各送
板 3“湖蓝”，中间夹两条正文同名词留言；`sc-B-s3` 把色值写成截断的
`#e8c1`（半个色值），以 `bad-color-value` 被拒；`sc-A-s4` 持有合法
`#7b63a3` 但板 10 从未确认，以 `color-unconfirmed` 被拒；A 撤回 `A:3:1`、
B 撤回 `B:5:1`。整条折叠后读取器 `malformed=0`，印店底簿落 13 个事件
（2 个确认帧 / 5 次受理 / 2 条留言 / 2 次取消 / 2 次拒绝），余额 21、
5 张票（`A:3:1`、`B:5:1` 已取消），重连核验通过。`server.mjs` 的录制
API 在列表里附带 `paperStock` / `authors`，界面据此建店。

### 印刷性能

`bench/print-bench.mjs`（`npm run bench:print`，纯 Node、不需要浏览器）
按 80 调用/秒的截止节拍派发 800 次双作者交替送样，每次在同一个 tick 内
同步完成 编码 → 分席位 `RecordReader` 推送 → `PrintShop.apply` →
`lock` → `sign`；随后在 `setImmediate` 里取回票，逐字段校验
作者 / 板号 / 色值 / 版次 / 状态 / 票号 `T-<key>` 及该席签单匹配，
并采样“落签时刻 → 取回校验完成”的延迟。10 秒实测（arm64 容器，
脚本在任一不变量被破坏时以非零码退出）：

```
dispatched/accepted/locked/signed/retrieved  800 / 800 / 800 / 800 / 800
achieved                                      80.1 calls/s (span 9988 ms)
process ms                                    avg 0.21  p99 0.48  max 1.16
retrieve ms                                   avg 0.73  p95 1.88  p99 2.18  max 2.91
SLA 150 ms violations                         0
book                                          balance 8 / stock 808
                                              800 seat signings · 2401 ledger events
                                              reconnectOk = true
BENCH PASS: 80 calls/s, every ticket retrieved within 150ms
```

取回最大 2.91 ms，相对 150 ms 上限有约 50 倍余量。可用
`RATE` / `DURATION` / `SLA_MS` 环境变量调整负载与阈值。

### 界面

主界面下方的「印刷样票 · 作者 / 板号 / 版次签领」整宽面板分三列：

- **左列**：色纸余额 / 库存、样票数、冲销凭据数徽标；全部票行——
  票面带 甲/乙席与席位 id、板号、色块与色值、第 N 版、状态徽标
  （待锁定 / 锁定待签 / 已签走 / 已取消 / 已冲销）；`reserved` 行给
  「锁定」「作者撤回」，`locked` 行给「签领」「作者撤回」，`signed` 行给
  「撤回冲销」，终态无动作按钮。按钮走 `#print-tickets` 事件委托。
- **中列**：作者席位、已确认板号·色值下拉、版次输入（切换作者/板号时
  自动建议该作者该板“现有最大版次 +1”）与「发起送样」；下方是
  「重连两席 · 逐项核验底簿」和「印刷严测自检 · 双作者全字节切分交错」
  两个按钮及结果行（浏览器内跑完整 148,176 变体矩阵，实测
  4303.8 ms、`0 失败`）。
- **右列**：两席实物签单（按确认事件顺序排列，冲销行带
  `冲销 RV-…` 标记）、冲销凭据列表、独立底簿最近事件。

在色板点选并确认颜色时，`applyUserColor` 把同一对 propose/confirm 记录
同时应用到白板 `Session` 与 `PrintShop`，手工落定的板号随即出现在送样
下拉里。`test/ui-print.mjs` 用真实 Chromium 走通场景播放、
锁定→签领→撤回冲销（唯一凭据 + 席单标记）、手工表单同名同板隔离、
重连按钮与页内矩阵自检，并断言零页面/控制台错误。

## 文件

```
server.mjs                     静态服务 + 录制 API（服务端编译，无文本头）
src/wire.js                    记录 head 的编码与解析（含 s./w./m. 印刷头）
src/reader.js                  任意字节切分下的增量记录读取器
src/session.js                 暂定层 / 已确认画布 / 事件流的状态折叠
src/printshop.js               印刷样票状态机、独立底簿折叠与 fromLedger 重建
src/print-matrix.js            双作者全字节切分交错矩阵与规范账本
src/palette.js                 色板与 exact/prefix/ambiguous 解析
src/recording.js               录制编译 + 三种投递枚举
src/app.js                     浏览器界面、播放节拍与印刷样票面板
index.html, styles.css         界面
recordings/*.scenario.json     录制源（含 print-two-authors）
test/protocol.test.mjs         投递一致性、转义引号、前缀解析
test/guard.test.mjs            缺末字永不落定
test/print-shop.test.mjs       印店领域：门槛/隔离/幂等/凭据/底簿（12 项）
test/print-stream.test.mjs     148,176 变体矩阵、混沌交错、场景拆分（9 项）
test/ui-print.mjs              Playwright 印刷面板端到端（非 npm test）
test/ui-*.mjs                  其余 Playwright 界面回归（非 npm test）
test/harness.mjs               Playwright 启动环境（读 SPRONK_LIBS / SPRONK_FONTS）
bench/browser-bench.mjs        32 路 / 3 MiB/s / 双核 P95 基准
bench/print-bench.mjs          印刷 80 调用/秒 · 落签取回 <150ms SLA 基准
```

## 浏览器依赖说明

`npm start`、`npm test` 与 `npm run bench:print` 不依赖浏览器。只有
`test/ui-*.mjs`（含 `test/ui-print.mjs`）与 `bench/browser-bench.mjs`
需要 Playwright 的 Chromium。

常规环境直接运行即可。若 Chromium 的系统库或中日韩字体不在默认搜索路径（例如
无 root 的沙箱），把目录指给环境变量：

```bash
SPRONK_LIBS=/path/to/lib/aarch64-linux-gnu:/path/to/lib \
SPRONK_FONTS=/path/to/fontconfig-dir \
  node test/ui-modes.mjs
```

`SPRONK_LIBS` 会追加到 `LD_LIBRARY_PATH`，`SPRONK_FONTS` 用作 `FONTCONFIG_PATH`。
`CJK_FONTS_DIR` / `CHROME_DEPS_LIBS` 是等价别名。
