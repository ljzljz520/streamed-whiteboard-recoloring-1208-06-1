# 墨绘白板 · 增量改色

交互白板，消费模型发出的增量改色指令。指令以字节流到达，可能整段、逐字节或
在任意单一字节处断成两块；白板对这三种投递必须给出完全一致的最终色块与确认
事件。缺末字的中文色名可以先预览，但永远不能变成永久改色。

## 运行

```bash
npm install          # 仅需 playwright（浏览器基准用）
npm start            # http://localhost:4317
npm test             # 协议与顶端测试（11 项）
npm run bench:2core  # 见“性能”
```

"界面顶部选择录制：每段录制各有一个“整段 / 逐字节 / 单断点”变体。点“播放”按
固定节拍投递字节（逐字节每块约 12ms，整段 400ms），也可“单条”步进或“重置”。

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

- `seq` 是模 100 的传输计数，`frame` 是提议编号，`cell` 是 0–11 的格号。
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

## 文件

```
server.mjs                     静态服务 + 录制 API（服务端编译，无文本头）
src/wire.js                    记录 head 的编码与解析
src/reader.js                  任意字节切分下的增量记录读取器
src/session.js                 暂定层 / 已确认画布 / 事件流的状态折叠
src/palette.js                 色板与 exact/prefix/ambiguous 解析
src/recording.js               录制编译 + 三种投递枚举
src/app.js                     浏览器界面与播放节拍
index.html, styles.css         界面
recordings/*.scenario.json     录制源
test/protocol.test.mjs         投递一致性、转义引号、前缀解析
test/guard.test.mjs            缺末字永不落定
test/ui-*.mjs                  Playwright 界面回归（非 npm test）
test/harness.mjs               Playwright 启动环境（读 SPRONK_LIBS / SPRONK_FONTS）
bench/browser-bench.mjs        32 路 / 3 MiB/s / 双核 P95 基准
```

## 浏览器依赖说明

`npm start` 与 `npm test` 不依赖浏览器。只有 `test/ui-*.mjs` 与
`bench/browser-bench.mjs` 需要 Playwright 的 Chromium。

常规环境直接运行即可。若 Chromium 的系统库或中日韩字体不在默认搜索路径（例如
无 root 的沙箱），把目录指给环境变量：

```bash
SPRONK_LIBS=/path/to/lib/aarch64-linux-gnu:/path/to/lib \
SPRONK_FONTS=/path/to/fontconfig-dir \
  node test/ui-modes.mjs
```

`SPRONK_LIBS` 会追加到 `LD_LIBRARY_PATH`，`SPRONK_FONTS` 用作 `FONTCONFIG_PATH`。
`CJK_FONTS_DIR` / `CHROME_DEPS_LIBS` 是等价别名。
