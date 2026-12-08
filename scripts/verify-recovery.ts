/**
 * 0x1E 标记恢复 —— 可复核核验脚本（零依赖，Node >= 22.6 可运行）：
 *
 *   npm run verify
 *   或 node --experimental-strip-types scripts/verify-recovery.ts
 *
 * 核验内容：
 *  1. 三个规定样例（错误帧 / 标记跨块 / 负载内转义标记）+ 综合样例；
 *  2. 用独立的帧布局计算（不经过恢复器）核对每个恢复标记偏移、丢弃区间
 *     [start,end)、丢弃字节数、resumeOffset；
 *  3. 恢复后记录与“好帧期望序列”逐项深比较，证明标记后首条完整记录未被跳过；
 *  4. 1–24 字节定长切块 + 多种显式跨块分区，签名必须与一次性输入完全一致；
 *  5. 额外 EOF 无标记坏尾边界用例；
 *  6. 生成 recovery-report.md 供人工复核，任一断言失败则退出码 1。
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MARKER_BYTE,
  canonicalJson,
  compareRecordValues,
  parseMarkedChunks,
  parseMarkedStream,
  partitionAtCuts,
  type ComparisonResult,
  type RecoveryResult,
} from '../src/recovery.ts'
import { markerSamples, type MarkerSample } from '../src/recovery-samples.ts'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const encoder = new TextEncoder()

type LayoutFrame = {
  index: number
  frame: string
  payload: Uint8Array
  start: number
  payloadEnd: number
  markerOffset: number | null
  byteLength: number
  bad: boolean
}

function buildLayout(sample: MarkerSample): { bytes: Uint8Array; frames: LayoutFrame[] } {
  const bytes = encoder.encode(sample.input)
  let pos = 0
  const frames: LayoutFrame[] = sample.frames.map((frame, index) => {
    const payload = encoder.encode(frame)
    const start = pos
    const payloadEnd = start + payload.length
    const isLast = index === sample.frames.length - 1
    const markerOffset = isLast ? null : payloadEnd // frames.join(0x1E)：标记紧随负载
    pos = payloadEnd + (isLast ? 0 : 1)
    return { index, frame, payload, start, payloadEnd, markerOffset, byteLength: payload.length, bad: sample.badFrameIndexes.includes(index) }
  })
  // 独立校验拼接结果与样例 input 编码一致
  const rebuilt: number[] = []
  frames.forEach((layout, i) => {
    rebuilt.push(...layout.payload)
    if (i < frames.length - 1) rebuilt.push(MARKER_BYTE)
  })
  if (Buffer.compare(Buffer.from(rebuilt), Buffer.from(bytes)) !== 0) {
    throw new Error(`样例 ${sample.id} 的 input 与帧布局拼接不一致`)
  }
  return { bytes, frames }
}

function signature(result: RecoveryResult): string {
  return JSON.stringify({
    markers: result.markerOffsets,
    records: result.records.map((r) => [r.frameIndex, r.start, r.markerOffset, canonicalJson(r.value)]),
    discards: result.discards.map((d) => [d.frameIndex, d.start, d.end, d.byteCount, d.markerOffset, d.reason]),
  })
}

function chunkSpans(chunks: readonly Uint8Array[]): { start: number; end: number; bytes: Uint8Array }[] {
  let start = 0
  return chunks.map((bytes) => {
    const span = { start, end: start + bytes.length, bytes }
    start += bytes.length
    return span
  })
}

function visible(text: string): string {
  return text.replaceAll('\x1e', '␞').replaceAll('\n', '↵').slice(0, 72)
}

function hexDump(bytes: Uint8Array, markerOffsets: number[]): string {
  const markers = new Set(markerOffsets)
  const lines: string[] = []
  for (let off = 0; off < bytes.length; off += 16) {
    const slice = bytes.subarray(off, Math.min(off + 16, bytes.length))
    const hex: string[] = []
    const ascii: string[] = []
    for (let j = 0; j < slice.length; j += 1) {
      const offset = off + j
      const b = slice[j]
      const h = b.toString(16).padStart(2, '0')
      hex.push(markers.has(offset) ? `«${h}»` : h)
      ascii.push(b === MARKER_BYTE ? '␞' : b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '·')
    }
    lines.push(`${off.toString(16).padStart(6, '0')}  ${hex.join(' ').padEnd(52)}  ${ascii.join('')}`)
  }
  return lines.join('\n')
}

type Check = { name: string; ok: boolean; detail: string }
const checks: Check[] = []
function check(name: string, ok: boolean, detail = ''): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ::  ${detail}` : ''}`)
}

type PartitionEvidence = { name: string; ok: boolean; detail: string }

type SampleReport = {
  sample: MarkerSample
  bytes: Uint8Array
  layout: LayoutFrame[]
  result: RecoveryResult
  comparison: ComparisonResult
  partitions: PartitionEvidence[]
  special: string[]
}

const reports: SampleReport[] = []

for (const sample of markerSamples) {
  console.log(`\n================  ${sample.title}  ================`)
  const { bytes, frames: layout } = buildLayout(sample)
  const oneShot = parseMarkedChunks([bytes])
  const result = parseMarkedStream(sample.input, sample.defaultChunkSize)
  const comparison = compareRecordValues(sample.expectedRecords, result.records.map((r) => r.value))

  // --- 1. 标记偏移：独立字节扫描 + 布局预言 + 解析器三者一致 ---
  const rawMarkers: number[] = []
  for (let i = 0; i < bytes.length; i += 1) if (bytes[i] === MARKER_BYTE) rawMarkers.push(i)
  const layoutMarkers = layout.filter((f) => f.markerOffset !== null).map((f) => f.markerOffset as number)
  check(`[${sample.id}] 裸 0x1E 扫描数 = 布局标记数 = 解析器标记数`,
    JSON.stringify(rawMarkers) === JSON.stringify(layoutMarkers) && JSON.stringify(rawMarkers) === JSON.stringify(result.markerOffsets),
    `markers=${JSON.stringify(result.markerOffsets)}`)

  // --- 2. 丢弃范围 / 偏移 / 字节数逐项核对 ---
  const badLayout = layout.filter((f) => f.bad)
  check(`[${sample.id}] 丢弃范围数量 = 损坏帧数 (${badLayout.length})`, result.discards.length === badLayout.length,
    `discards=${result.discards.length}`)
  for (const bad of badLayout) {
    const discard = result.discards.find((d) => d.frameIndex === bad.index)
    const prefix = `[${sample.id}] 坏帧#${bad.index}`
    check(`${prefix} 丢弃起点 = ${bad.start}`, !!discard && discard.start === bad.start, discard ? `got ${discard.start}` : 'missing')
    check(`${prefix} 丢弃右端(不含标记) = 标记偏移 ${bad.markerOffset}`, !!discard && discard.end === bad.markerOffset,
      discard ? `got end=${discard.end}` : 'missing')
    check(`${prefix} 丢弃字节数 = 负载长度 ${bad.byteLength}`, !!discard && discard.byteCount === bad.byteLength,
      discard ? `got ${discard.byteCount}` : 'missing')
    check(`${prefix} 恢复标记偏移 markerOffset = ${bad.markerOffset}`, !!discard && discard.markerOffset === bad.markerOffset,
      discard ? `got ${discard.markerOffset}` : 'missing')
    check(`${prefix} 恢复续读偏移 resumeOffset = ${(bad.markerOffset ?? -1) + 1}`,
      !!discard && discard.resumeOffset === (bad.markerOffset === null ? null : bad.markerOffset + 1),
      discard ? `got ${discard.resumeOffset}` : 'missing')
    const sliced = bytes.subarray(bad.start, bad.markerOffset ?? bytes.length)
    check(`${prefix} 实际切片与坏帧负载逐字节相同`, Buffer.compare(Buffer.from(sliced), Buffer.from(bad.payload)) === 0)
    if (bad.markerOffset !== null) {
      check(`${prefix} 标记字节确为 0x1E`, bytes[bad.markerOffset] === MARKER_BYTE)
      const nextFrame = layout[bad.index + 1]
      check(`${prefix} 标记后首帧起点 = resumeOffset`, !!nextFrame && nextFrame.start === (bad.markerOffset + 1),
        `next.start=${nextFrame?.start}`)
    }
  }

  // --- 3. 恢复记录逐项对照（防误跳 / 防重复 / 防乱序）---
  check(`[${sample.id}] 恢复记录序列与期望好帧逐项深比较`, comparison.matched,
    `expected=${comparison.expectedCount} actual=${comparison.actualCount}${comparison.matched ? '' : ` mismatches=${comparison.items.filter((i) => !i.equal).map((i) => i.index).join(',')}`}`)
  result.records.forEach((record, k) => {
    const goodIndex = sample.goodFrameIndexes[k]
    const layoutFrame = layout[goodIndex]
    check(`[${sample.id}] 记录#${record.seq} 对应帧#${goodIndex} 的偏移 [${layoutFrame.start},${layoutFrame.markerOffset})`,
      record.frameIndex === goodIndex && record.start === layoutFrame.start && record.markerOffset === layoutFrame.markerOffset && record.byteLength === layoutFrame.byteLength,
      `got frame=${record.frameIndex} start=${record.start} marker=${record.markerOffset} bytes=${record.byteLength}`)
  })

  // --- 4. 切块不变性：定长 1..24 + 显式跨块分区 ---
  const baselineSig = signature(oneShot)
  const partitions: PartitionEvidence[] = []
  let sweepOk = true
  const sweepDetail: string[] = []
  for (let size = 1; size <= 24; size += 1) {
    const got = parseMarkedStream(sample.input, size)
    if (signature(got) !== baselineSig) {
      sweepOk = false
      sweepDetail.push(`chunkSize=${size} 不一致`)
    }
  }
  check(`[${sample.id}] 定长切块 1–24 B 与一次性输入签名一致`, sweepOk, sweepDetail.join('; ') || '24/24 sizes identical')
  partitions.push({ name: '定长块 1–24 B 扫描', ok: sweepOk, detail: sweepOk ? '24 种切块全部一致' : sweepDetail.join('; ') })

  const markerOffsets = layout.filter((f) => f.markerOffset !== null).map((f) => f.markerOffset as number)
  const explicit: { name: string; chunks: Uint8Array[] }[] = [
    { name: '标记前切点（标记位于块首）', chunks: partitionAtCuts(bytes, markerOffsets) },
    { name: '标记后切点（标记位于块尾）', chunks: partitionAtCuts(bytes, markerOffsets.map((m) => m + 1)) },
    { name: '标记独占单字节块', chunks: partitionAtCuts(bytes, markerOffsets.flatMap((m) => [m, m + 1])) },
    { name: '固定 2 B 块（劈开 UTF-8 序列）', chunks: partitionAtCuts(bytes, Array.from({ length: Math.max(0, Math.ceil(bytes.length / 2) - 1) }, (_, k) => (k + 1) * 2)) },
  ]
  let seed = 0x1e1e
  const randomCuts: number[] = []
  for (let i = 0; i < 14; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    randomCuts.push(1 + (seed % Math.max(1, bytes.length - 1)))
  }
  explicit.push({ name: 'LCG 确定性随机切点', chunks: partitionAtCuts(bytes, randomCuts) })

  for (const plan of explicit) {
    const got = parseMarkedChunks(plan.chunks)
    const ok = signature(got) === baselineSig
    const spans = chunkSpans(plan.chunks)
    let evidence = `${plan.chunks.length} chunks`
    if (plan.name.includes('独占')) {
      const solo = spans.filter((s) => s.end - s.start === 1 && s.bytes[0] === MARKER_BYTE)
      evidence = `${plan.chunks.length} chunks；标记独占块 ${solo.length} 个，偏移 ${solo.map((s) => s.start).join(',')}`
      check(`[${sample.id}] 分区「${plan.name}」签名一致且所有标记均为独占块`, ok && solo.length === markerOffsets.length, evidence)
    } else if (plan.name.includes('块尾')) {
      const tailMarkers = spans.filter((s) => s.end - s.start > 0 && s.bytes[s.bytes.length - 1] === MARKER_BYTE)
      evidence = `${plan.chunks.length} chunks；末字节为标记的块 ${tailMarkers.length} 个（块末偏移 ${tailMarkers.map((s) => s.end - 1).join(',')}）`
      check(`[${sample.id}] 分区「${plan.name}」签名一致且标记落在块尾`, ok && tailMarkers.length === markerOffsets.length, evidence)
    } else if (plan.name.includes('块首')) {
      const headMarkers = spans.filter((s) => s.bytes[0] === MARKER_BYTE)
      evidence = `${plan.chunks.length} chunks；首字节为标记的块 ${headMarkers.length} 个（偏移 ${headMarkers.map((s) => s.start).join(',')}）`
      check(`[${sample.id}] 分区「${plan.name}」签名一致且标记落在块首`, ok && headMarkers.length === markerOffsets.length, evidence)
    } else {
      check(`[${sample.id}] 分区「${plan.name}」签名一致`, ok, evidence)
    }
    partitions.push({ name: plan.name, ok, detail: evidence })
  }

  const special: string[] = []

  // --- 5. 样例专属语义核验 ---
  if (sample.id === 'error-frame') {
    const d = result.discards[0]
    check('[error-frame] 仅 1 个丢弃范围且为坏帧#2', result.discards.length === 1 && d.frameIndex === 2, `discard#${d?.id} frame#${d?.frameIndex}`)
    check('[error-frame] 丢弃字节总数 = 坏帧长度', result.stats.discardedBytes === layout[2].byteLength,
      `${result.stats.discardedBytes} vs ${layout[2].byteLength}`)
    const fourth = result.records.find((r) => (r.value as { id?: number }).id === 4)
    check('[error-frame] 标记后首条记录 id=4 未被跳过且序号为 3', !!fourth && fourth.seq === 3 && fourth.frameIndex === 3 && fourth.start === layout[3].start,
      fourth ? `seq=${fourth.seq} frame=${fourth.frameIndex} start=${fourth.start}` : 'id=4 missing')
    check('[error-frame] id=5 紧随其后输出（序号 4）', result.records[3] && (result.records[3].value as { id?: number }).id === 5 && result.records[3].seq === 4)
    check('[error-frame] 丢弃后后续记录数 = 2 (id=4,id=5)', d.recordsAfter === 2, `recordsAfter=${d.recordsAfter}`)
    check('[error-frame] 恢复后存活 id 序列 = [1,2,4,5]',
      JSON.stringify(result.records.map((r) => (r.value as { id: number }).id)) === '[1,2,4,5]')
    special.push('关键防跳项：恢复标记 @' + d.markerOffset + ' 之后首字节 @' + d.resumeOffset + ' 正是 id=4 帧起点，该记录 seq=3 已输出。')
  }

  if (sample.id === 'cross-chunk') {
    const decoded3 = result.records.find((r) => (r.value as { id?: string }).id === 'x3')
    check('[cross-chunk] emoji/中文多字节负载跨块后解码正确',
      !!decoded3 && (decoded3.value as { text: string }).text === '🌡️ 温度',
      decoded3 ? JSON.stringify((decoded3.value as { text: string }).text) : 'missing')
    const decoded0 = result.records.find((r) => (r.value as { id?: string }).id === 'x1')
    check('[cross-chunk] 中文负载解码正确', !!decoded0 && (decoded0.value as { text: string }).text === '跨块同步')
    const d = result.discards[0]
    check('[cross-chunk] 坏帧#1 丢弃范围与跨块分区结果一致（签名已覆盖）', d.frameIndex === 1 && d.byteCount === layout[1].byteLength,
      `[${d.start},${d.end}) ${d.byteCount}B marker@${d.markerOffset}`)
    check('[cross-chunk] 恢复后 id 序列 = [x1,x3,x4]',
      JSON.stringify(result.records.map((r) => (r.value as { id: string }).id)) === '["x1","x3","x4"]')
    special.push(`坏帧恢复标记 @${d.markerOffset}（十六进制 0x${(d.markerOffset ?? 0).toString(16)}），resume @${d.resumeOffset}；该标记在多种切块下分别位于块首/块尾/独占块，偏移不变。`)
  }

  if (sample.id === 'escaped-marker') {
    const first = result.records[0]
    const note = (first?.value as { note?: string })?.note
    check('[escaped-marker] 转义文本解析后得到真实 U+001E 控制字符', note === 'a\u001eb', `note=${JSON.stringify(note)}`)
    const escapeBytes = encoder.encode('\\u001e')
    const frame0 = layout[0]
    const frameBytes = bytes.subarray(frame0.start, frame0.markerOffset as number)
    let hasEscapeSeq = false
    outer: for (let i = 0; i + escapeBytes.length <= frameBytes.length; i += 1) {
      for (let j = 0; j < escapeBytes.length; j += 1) {
        if (frameBytes[i + j] !== escapeBytes[j]) continue outer
      }
      hasEscapeSeq = true
      break
    }
    const rawMarkerInside = Array.from(frameBytes).some((b) => b === MARKER_BYTE)
    check('[escaped-marker] 负载原始字节含 ASCII 转义序列 5C 75 30 30 31 65', hasEscapeSeq)
    check('[escaped-marker] 负载原始字节内无裸 0x1E（不会误判边界）', !rawMarkerInside)
    check('[escaped-marker] 仅命中 2 个帧边界标记（3 帧）', result.markerOffsets.length === 2, `markers=${result.markerOffsets.length}`)
    check('[escaped-marker] 转义帧之后的 id=8、id=9 均未丢失',
      JSON.stringify(result.records.map((r) => (r.value as { id: number }).id)) === '[7,8,9]')
    special.push('字节扫描只在 ' + JSON.stringify(result.markerOffsets) + ' 命中裸 0x1E；`\\u001e` 是 6 个 ASCII 字节，JSON.parse 后才还原为 U+001E。')
  }

  if (sample.id === 'combined') {
    check('[combined] 两处损坏帧 → 2 个丢弃范围', result.discards.length === 2)
    check('[combined] 丢弃字节总数 = 两坏帧长度之和',
      result.stats.discardedBytes === layout[3].byteLength + layout[5].byteLength,
      `${result.stats.discardedBytes} vs ${layout[3].byteLength + layout[5].byteLength}`)
    check('[combined] 恢复后 id 序列 = [1,2,3,5,7]',
      JSON.stringify(result.records.map((r) => (r.value as { id: number }).id)) === '[1,2,3,5,7]')
    check('[combined] 第 1 次丢弃后续记录数 = 2 (id5,id7)', result.discards[0].recordsAfter === 2, `got ${result.discards[0].recordsAfter}`)
    check('[combined] 第 2 次丢弃后续记录数 = 1 (id7)', result.discards[1].recordsAfter === 1, `got ${result.discards[1].recordsAfter}`)
    const escaped = result.records.find((r) => (r.value as { id?: number }).id === 3)
    check('[combined] 转义标记记录解码为 x<RS>y', !!escaped && (escaped.value as { payload: string }).payload === 'x\u001ey')
  }

  reports.push({ sample, bytes, layout, result, comparison, partitions, special })
}

// --- 6. 额外边界：EOF 前没有下一个标记的损坏尾部 ---
console.log('\n================  额外边界 · EOF 无标记坏尾  ================')
{
  const tailInput = '{"id":1}\x1e{"id":2}\x1e{"id":3,"broken":'
  const bytes = encoder.encode(tailInput)
  const result = parseMarkedStream(tailInput, 4)
  // 前缀 = 帧0 `{"id":1}`(8B) + 标记(1B) + 帧1 `{"id":2}`(8B) + 标记(1B) = 18B
  const prefixLen = encoder.encode('{"id":1}').length + 1 + encoder.encode('{"id":2}').length + 1
  const badTailLen = bytes.length - prefixLen
  check('[tail] 无标记坏尾产生 1 个 markerOffset=null 的丢弃', result.discards.length === 1 && result.discards[0].markerOffset === null,
    JSON.stringify(result.discards.map((d) => [d.start, d.end, d.markerOffset])))
  check('[tail] 尾部丢弃区间 [prefixLen, length) 且字节数正确',
    result.discards[0].start === prefixLen && result.discards[0].end === bytes.length && result.discards[0].byteCount === badTailLen,
    `prefixLen=${prefixLen} badTailLen=${badTailLen} total=${bytes.length}`)
  check('[tail] 此前两条记录完整保留 [1,2]',
    JSON.stringify(result.records.map((r) => (r.value as { id: number }).id)) === '[1,2]')
  check('[tail] stats.unrecoveredTail = true', result.stats.unrecoveredTail === true)
  checks.push({ name: '[tail] 布局交叉验算：坏尾起点恰为前缀长度且坏尾负载可独立编码', ok: prefixLen === 18 && badTailLen === encoder.encode('{"id":3,"broken":').length, detail: `prefixLen=${prefixLen} badTailLen=${badTailLen}` })
}

const passed = checks.filter((c) => c.ok).length
const failed = checks.length - passed
console.log(`\n===== 核验汇总：${passed} passed, ${failed} failed (共 ${checks.length} 项) =====`)

// --- 生成 Markdown 复核报告 ---
function mdTable(headers: string[], rows: (string | number)[][]): string {
  const esc = (cell: string | number): string => String(cell).replaceAll('|', '\\|').replaceAll('\n', ' ')
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(esc).join(' | ')} |`),
  ].join('\n')
}

const md: string[] = []
md.push('# 0x1E 同步标记恢复 · 核验报告')
md.push('')
md.push(`- 生成时间：${new Date().toISOString()}`)
md.push(`- 运行环境：Node ${process.version} / 零依赖脚本 \`scripts/verify-recovery.ts\``)
md.push(`- 复现命令：\`npm run verify\``)
md.push(`- 核验项：**${checks.length}** 项，通过 **${passed}**，失败 **${failed}**`)
md.push(`- 总体结论：${failed === 0 ? '✅ **全部通过**：恢复偏移、丢弃字节数、跨块一致性与恢复后记录对照均与独立布局预言一致。' : '❌ **存在失败项**，见下文与控制台输出。'}`)
md.push('')
md.push('## 1. 协议与恢复规则')
md.push('')
md.push('- 同步标记固定为单字节 `0x1E`（ASCII RS / `␞`），只出现在帧边界；线格式为 `<JSON 帧> 0x1E <JSON 帧> …`。')
md.push('- JSON 负载中的 U+001E 必须写成转义文本 `\\u001e`（原始字节 `5C 75 30 30 31 65`），负载内不出现裸 `0x1E`。')
md.push('- 恢复动作：坏帧丢弃区间为 `[frameStart, markerOffset)`——到下一个标记之前、不含标记；标记偏移即恢复锚点，`resumeOffset = markerOffset + 1`；标记后的首条完整记录正常输出。')
md.push('')
md.push('## 2. 三个规定样例 + 综合样例明细')

for (const report of reports) {
  const { sample, bytes, layout, result, comparison, partitions, special } = report
  md.push('')
  md.push(`### ${sample.title}`)
  md.push('')
  md.push(`> ${sample.description}`)
  md.push('')
  md.push(`字节流总长 **${bytes.length} B**，裸标记偏移：\`${JSON.stringify(result.markerOffsets)}\`（十六进制：${result.markerOffsets.map((o) => '0x' + o.toString(16)).join(', ')}）。`)
  md.push('')
  md.push('字节图（`«1e»` 表示帧边界标记，`·` 为不可打印字节）：')
  md.push('')
  md.push('```text')
  md.push(hexDump(bytes, result.markerOffsets))
  md.push('```')
  md.push('')
  md.push('帧布局与恢复偏移（独立布局预言 vs 解析器）：')
  md.push('')
  md.push(mdTable(
    ['帧#', '角色', '负载起点', '负载结束', '标记偏移', '恢复续读', '负载字节', '负载预览'],
    layout.map((f) => [
      f.index,
      f.bad ? '❌ 损坏' : '✅ 正常',
      f.start,
      f.payloadEnd,
      f.markerOffset ?? '—（EOF）',
      f.markerOffset === null ? '—' : f.markerOffset + 1,
      f.byteLength,
      visible(f.frame),
    ]),
  ))
  md.push('')
  md.push('丢弃范围统计：')
  md.push('')
  if (result.discards.length === 0) {
    md.push('本样例无丢弃范围。')
  } else {
    md.push(mdTable(
      ['丢弃#', '帧#', '丢弃区间 [start,end)', '丢弃字节数', '恢复标记 @', 'resumeOffset', '原因', '错误信息', '其后记录数'],
      result.discards.map((d) => [
        d.id, d.frameIndex, `[${d.start}, ${d.end})`, d.byteCount,
        d.markerOffset ?? 'null', d.resumeOffset ?? 'null', d.reason,
        d.error, d.recordsAfter,
      ]),
    ))
  }
  md.push('')
  md.push('恢复后数据对照（期望 = 好帧直接 JSON.parse；实际 = 恢复器输出）：')
  md.push('')
  md.push(mdTable(
    ['序号', '帧#', '偏移区间', '标记@', '字节', '期望记录', '实际记录', '逐项'],
    comparison.items.map((item) => {
      const rec = result.records[item.index]
      return [
        item.index + 1,
        rec?.frameIndex ?? '—',
        rec ? `[${rec.start}, ${rec.payloadEnd})` : '—',
        rec?.markerOffset ?? '—',
        rec?.byteLength ?? '—',
        JSON.stringify(item.expected),
        JSON.stringify(item.actual),
        item.equal ? '✅ 一致' : '❌ 不一致',
      ]
    }),
  ))
  md.push('')
  md.push(`对照结论：期望 ${comparison.expectedCount} 条 / 实际 ${comparison.actualCount} 条，${comparison.matched ? '**全部逐项一致，无跳过、无重复、无乱序**' : '**存在差异**'}。`)
  md.push('')
  md.push('切块 / 跨块一致性：')
  md.push('')
  for (const p of partitions) md.push(`- ${p.ok ? '✅' : '❌'} ${p.name}：${p.detail}`)
  for (const s of special) md.push(`- 🔎 ${s}`)
}

md.push('')
md.push('## 3. 汇总统计（丢弃范围与后续记录数）')
md.push('')
md.push(mdTable(
  ['样例', '字节数', '标记数', '帧数', '丢弃范围数', '丢弃字节总数', '恢复记录数', '首次丢弃前记录', '末次丢弃后记录', '成功重同步'],
  reports.map((r) => [
    r.sample.label,
    r.result.stats.byteLength,
    r.result.stats.markerCount,
    r.result.stats.frameCount,
    r.result.stats.discardCount,
    r.result.stats.discardedBytes,
    r.result.stats.recordCount,
    r.result.stats.recordsBeforeFirstDiscard,
    r.result.stats.recordsAfterLastDiscard,
    r.result.stats.resyncedDiscards,
  ]),
))
md.push('')
md.push('每条丢弃的后续记录明细（`recordsAfter` = 恢复标记之后成功输出的记录数）：')
md.push('')
md.push(mdTable(
  ['样例', '丢弃#', '帧#', '丢弃区间', '字节数', '标记偏移', 'resumeOffset', '后续记录数'],
  reports.flatMap((r) => r.result.discards.map((d) => [
    r.sample.label, d.id, d.frameIndex, `[${d.start},${d.end})`, d.byteCount,
    d.markerOffset ?? 'null', d.resumeOffset ?? 'null', d.recordsAfter,
  ])),
))
md.push('')
md.push('## 4. 人工复核指引')
md.push('')
md.push('1. 在字节图中定位 `«1e»`：它的偏移应与“标记偏移”列完全相同，且只出现在帧之间。')
md.push('2. 对每条 ❌ 坏帧，确认丢弃区间起点 = 坏帧首字节、右端 = 紧随其后的 `0x1E` 偏移（标记本身不在丢弃区间内）。')
md.push('3. 沿 `resumeOffset` 向右看第一帧：它必须出现在“恢复后数据对照”表中（样例 A 即 id=4）。')
md.push('4. 改变工作台“每块字节数”滑块或运行 `npm run verify` 的分区检查，记录序列与偏移不变。')
md.push('')

writeFileSync(join(repoRoot, 'recovery-report.md'), md.join('\n'), 'utf8')
// 同步一份到 public/，Vite 构建时会原样拷入 dist，工作台可直接打开复核报告。
mkdirSync(join(repoRoot, 'public'), { recursive: true })
writeFileSync(join(repoRoot, 'public', 'recovery-report.md'), md.join('\n'), 'utf8')
console.log(`\n报告已写入: ${join(repoRoot, 'recovery-report.md')}`)
console.log(`报告副本: ${join(repoRoot, 'public', 'recovery-report.md')}（构建后随站点发布）`)

if (failed > 0) {
  console.error(`\n核验失败 ${failed} 项：`)
  for (const c of checks.filter((c) => !c.ok)) console.error(`  - ${c.name}${c.detail ? ` :: ${c.detail}` : ''}`)
  process.exit(1)
}
console.log('全部核验通过 ✅')
