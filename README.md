# adc-002 Chunk Protocol Workbench

Local run

```bash
npm ci
npm run dev
```

Container run

```bash
docker compose up --build
```

The parser accepts UTF-8 JSON Lines input and lets you compare deterministic byte chunk boundaries.

## 0x1E 同步标记恢复

除 JSON Lines 切块解析外，工作台新增 **0x1E 标记帧恢复**（侧边栏
`0x1E 标记恢复` 标签页，实现见 `src/recovery.ts`，样例见
`src/recovery-samples.ts`）。

线格式为 `<JSON 帧> 0x1E <JSON 帧> …`：

- 恢复标记固定为单字节 `0x1E`（ASCII RS），只允许出现在帧边界。
- JSON 负载中的 U+001E 必须写成转义文本 `\u001e`（原始字节
  `5C 75 30 30 31 65`），因此负载内不存在裸 `0x1E`，字节扫描不会误判。
- 某帧解析失败时，丢弃区间为 `[frameStart, markerOffset)`——损坏帧字节直到
  **下一个标记之前、不含标记**；标记偏移即恢复锚点，`resumeOffset = markerOffset + 1`；
  标记后的首条完整记录照常解析，绝不跳过。
- 所有偏移都是相对完整字节流的绝对偏移；解析器增量消费 chunk，结果与切块
  大小 / 边界无关。

### 可复核核验

```bash
npm run verify   # 109 项断言：偏移、丢弃字节数、逐项对照、跨块分区不变性
npm run smoke    # 通过 Vite SSR 真实渲染 MarkerPanel，断言关键数字进入界面
npm run typecheck
npm run build
```

`npm run verify` 会打印逐项 PASS/FAIL，退出码非 0 即失败，并生成：

- `recovery-report.md`（仓库根目录，完整字节图 / 偏移表 / 对照表 / 汇总）
- `public/recovery-report.md`（同内容副本，`npm run dev` 或构建后可在工作台
  「完整核验报告」链接打开）

核验覆盖四个固定样例与一个 EOF 无标记坏尾边界：

| 样例 | 字节 | 标记偏移 | 丢弃范围 | 丢弃字节 | 恢复后记录 |
| --- | --- | --- | --- | --- | --- |
| A 错误帧 | 169 | 33, 66, **99**, 133 | `[67, 99)`（坏帧 #2） | 32 | id `[1,2,4,5]`；标记 @99 → 续读 @100，id=4 为标记后首条记录，其后记录数 2 |
| B 标记跨块 | 132 | 33, **66**, 102 | `[34, 66)`（坏帧 #1） | 32 | id `[x1,x3,x4]`；标记 @66 → 续读 @67 |
| C 负载转义标记 | 112 | 46, 87 | 无 | 0 | id `[7,8,9]`；首条 note 解码为 `a<U+001E>b`，负载内无裸 0x1E |
| D 综合 | 206 | 24, 63, 93, **116**, 155, **181** | `[94,116)` 22B；`[156,181)` 25B | 47 | id `[1,2,3,5,7]`；两次丢弃后续记录数分别为 2、1 |

每个样例都用独立的帧布局预言核对标记偏移与丢弃区间，并以 1–24 字节定长切块、
标记前 / 后切点、标记独占单字节块、固定 2 字节块（劈开 UTF-8）、确定性随机
切点共 29 种分区比对规范化签名，全部与一次性输入一致。

> 运行 `npm run verify` 需要 Node ≥ 22.6（脚本通过
> `--experimental-strip-types` 直接执行 TypeScript，无需额外依赖）。
