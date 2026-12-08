/**
 * 0x1E 同步标记帧恢复核心（与切块边界无关的字节级实现）。
 *
 * 线协议（marked JSON frames）
 * ---------------------------
 * 字节流由若干 JSON 负载帧组成，帧与帧之间用**单个**同步标记字节 `0x1E`
 * （ASCII RS, Record Separator）分隔：
 *
 *   <json-frame-0> 0x1E <json-frame-1> 0x1E <json-frame-2> ...
 *
 * 约定：
 *  - 0x1E 只允许出现在帧边界；JSON 字符串里若要表达 U+001E 控制字符，
 *    必须写成 JSON 转义文本 `\u001e`（原始字节为 `5C 75 30 30 31 65`），
 *    因此负载内部永远不会出现裸 0x1E，字节扫描不会把转义文本误判为标记。
 *  - 每个标记切出的区间是一帧完整 UTF-8 JSON。
 *
 * 恢复语义
 * --------
 * 某帧解码 / JSON 解析失败时：
 *  - 丢弃范围 = `[frameStart, markerOffset)`，即损坏帧的全部字节、
 *    直到（但**不包含**）结束它的下一个 0x1E 标记；
 *  - 标记字节本身保留，作为重新同步的锚点：`recoveryMarkerOffset = markerOffset`，
 *    `resumeOffset = markerOffset + 1`；
 *  - 标记后的第一帧（即恢复后的首条完整记录）照常解析并输出，绝不跳过。
 *  - 若损坏帧是 EOF 前没有标记的尾部，则丢弃 `[frameStart, streamLength)`，
 *    `markerOffset = null`（无法再同步），此前已恢复的记录不受影响。
 *
 * 所有偏移均为相对完整字节流的绝对偏移；解析器以增量 chunk 喂入，
 * 因此结果只取决于字节流本身，与切块大小 / 边界无关。
 */

export const MARKER_BYTE = 0x1e

export type JsonValue = unknown

export type RecoveredRecord = {
  /** 输出序号（从 1 开始，仅统计成功记录） */
  seq: number
  /** 在全部标记切分帧中的下标（从 0 开始，含被丢弃的坏帧） */
  frameIndex: number
  /** 帧负载首字节的绝对偏移 */
  start: number
  /** 帧负载末字节之后的偏移（= 终止标记偏移；无标记尾部时 = 流长度） */
  payloadEnd: number
  /** 终止本帧的 0x1E 的绝对偏移；EOF 无标记时为 null */
  markerOffset: number | null
  /** 恢复后继续解析的首字节偏移（markerOffset + 1）；无标记时为 null */
  resumeOffset: number | null
  /** 负载字节数 */
  byteLength: number
  /** 解码后的原始 JSON 文本（保留转义原貌） */
  text: string
  /** JSON.parse 结果 */
  value: JsonValue
}

export type DiscardReason = 'json-parse' | 'utf8-decode' | 'empty-frame'

export type DiscardRange = {
  id: number
  frameIndex: number
  /** 丢弃区间首字节（损坏帧负载起点） */
  start: number
  /** 丢弃区间排他末点，等于下一个同步标记的偏移 */
  end: number
  /** 丢弃字节数 = end - start */
  byteCount: number
  /** 恢复标记 0x1E 的绝对偏移；EOF 无标记时为 null */
  markerOffset: number | null
  /** 标记后首字节偏移（恢复解析位置）；无标记时为 null */
  resumeOffset: number | null
  reason: DiscardReason
  /** 底层错误信息 */
  error: string
  /** 本次丢弃之后成功输出的记录数（finish 时回填） */
  recordsAfter: number
}

export type RecoveryAction =
  | { kind: 'marker'; offset: number }
  | {
      kind: 'record'
      seq: number
      frameIndex: number
      start: number
      markerOffset: number | null
      summary: string
    }
  | {
      kind: 'discard'
      id: number
      frameIndex: number
      start: number
      end: number
      byteCount: number
      markerOffset: number | null
      resumeOffset: number | null
      reason: DiscardReason
      error: string
      recordsAfter: number
    }

export type TraceState = 'WAIT_MARKER' | 'FRAME_OK' | 'RECOVER_DISCARD' | 'EOF_TAIL'

export type RecoveryTraceRow = {
  chunkIndex: number
  /** 本 chunk 首字节在完整流中的绝对偏移 */
  offset: number
  byteLength: number
  /** 本 chunk 处理过程中命中的标记绝对偏移 */
  markerOffsets: number[]
  state: TraceState
  detail: string
  actions: RecoveryAction[]
  recordsTotal: number
  discardsTotal: number
}

export type RecoveryStats = {
  byteLength: number
  markerCount: number
  frameCount: number
  recordCount: number
  discardCount: number
  discardedBytes: number
  /** 第一次丢弃之前输出的记录数 */
  recordsBeforeFirstDiscard: number
  /** 最后一次丢弃之后输出的记录数 */
  recordsAfterLastDiscard: number
  /** 带后续标记、成功重新同步的丢弃次数 */
  resyncedDiscards: number
  /** 是否存在 EOF 无标记的未恢复尾部丢弃 */
  unrecoveredTail: boolean
}

export type RecoveryResult = {
  byteLength: number
  markerOffsets: number[]
  records: RecoveredRecord[]
  discards: DiscardRange[]
  trace: RecoveryTraceRow[]
  stats: RecoveryStats
}

export type ItemComparison = {
  index: number
  expected: unknown
  actual: unknown
  equal: boolean
}

export type ComparisonResult = {
  matched: boolean
  expectedCount: number
  actualCount: number
  items: ItemComparison[]
  missing: unknown[]
  extra: unknown[]
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/** 独立的原始字节扫描：返回所有裸 0x1E 的绝对偏移（不做任何 JSON 转义解释）。 */
export function findMarkerOffsets(bytes: Uint8Array, marker: number = MARKER_BYTE): number[] {
  const offsets: number[] = []
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === marker) offsets.push(i)
  }
  return offsets
}

/** 稳定的 JSON 深度相等比较（对象键排序，数组按序）。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

export function deepEqualJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b)
}

/**
 * 逐项对照期望记录序列与恢复出的记录值序列。
 * 用于证明标记后的首条完整记录没有被误跳、没有重复或乱序。
 */
export function compareRecordValues(expected: unknown[], actual: unknown[]): ComparisonResult {
  const items: ItemComparison[] = expected.map((expectedValue, index) => {
    const actualValue = index < actual.length ? actual[index] : undefined
    return { index, expected: expectedValue, actual: actualValue, equal: deepEqualJson(expectedValue, actualValue) }
  })
  const matched = expected.length === actual.length && items.every((item) => item.equal)
  return {
    matched,
    expectedCount: expected.length,
    actualCount: actual.length,
    items,
    missing: actual.length < expected.length ? expected.slice(actual.length) : [],
    extra: actual.length > expected.length ? actual.slice(expected.length) : [],
  }
}

/**
 * 增量式 0x1E 帧恢复解析器。
 * 每次 feed 任意字节块；所有跨块状态（未消费缓冲、绝对基址、帧起点）都保存在实例中。
 */
export class MarkerRecoveryParser {
  private buffer: Uint8Array = new Uint8Array(0)
  /** buffer[0] 在完整字节流中的绝对偏移（等于已消费字节数） */
  private base = 0
  /** 当前帧负载首字节的绝对偏移 */
  private frameStart = 0
  private feedCount = 0
  private totalBytes = 0
  private frameCount = 0
  private discardSeq = 0
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })

  readonly markerOffsets: number[] = []
  readonly records: RecoveredRecord[] = []
  readonly discards: DiscardRange[] = []
  readonly trace: RecoveryTraceRow[] = []

  feed(chunk: Uint8Array): RecoveryTraceRow {
    const chunkIndex = this.feedCount
    const offset = this.base + this.buffer.length
    this.totalBytes += chunk.length
    this.feedCount += 1
    this.buffer = concatBytes(this.buffer, chunk)

    const markerOffsets: number[] = []
    const actions: RecoveryAction[] = []
    let state: TraceState = 'WAIT_MARKER'
    const summaries: string[] = []

    // 每轮处理一个“到下一个标记为止”的完整帧。
    for (;;) {
      let rel = -1
      for (let i = 0; i < this.buffer.length; i += 1) {
        if (this.buffer[i] === MARKER_BYTE) {
          rel = i
          break
        }
      }
      if (rel === -1) {
        summaries.push(`缓冲 ${this.buffer.length} B，等待 0x1E`)
        break
      }

      const markerOffset = this.base + rel
      const start = this.frameStart
      const payload = this.buffer.subarray(0, rel)
      this.markerOffsets.push(markerOffset)
      markerOffsets.push(markerOffset)
      actions.push({ kind: 'marker', offset: markerOffset })

      const outcome = this.processFrame(payload, start, markerOffset, actions)
      if (outcome === 'record') {
        state = 'FRAME_OK'
        summaries.push(`帧#${this.frameCount} 记录 #${this.records.length} @${start}–${markerOffset}`)
      } else {
        state = 'RECOVER_DISCARD'
        summaries.push(`帧#${this.frameCount} 坏帧丢弃 ${start}–${markerOffset}（${rel} B），重同步标记 @${markerOffset}`)
      }

      // 消费到标记（含标记字节）；标记保留在流语义中作为下一帧锚点，
      // 从待处理缓冲移除的只是“已切分”的前缀。
      const consume = rel + 1
      this.buffer = this.buffer.slice(consume)
      this.base += consume
      this.frameStart = this.base
      this.frameCount += 1
    }

    const row: RecoveryTraceRow = {
      chunkIndex,
      offset,
      byteLength: chunk.length,
      markerOffsets,
      state,
      detail: summaries.join('；') || `chunk ${chunk.length} B`,
      actions,
      recordsTotal: this.records.length,
      discardsTotal: this.discards.length,
    }
    this.trace.push(row)
    return row
  }

  /**
   * 处理一帧完整负载。markerOffset 非 null 表示帧由标记终止；
   * null 表示 EOF 尾部。返回处理结果类别。
   */
  private processFrame(
    payload: Uint8Array,
    start: number,
    markerOffset: number | null,
    actions: RecoveryAction[],
  ): 'record' | 'discard' {
    const payloadEnd = markerOffset === null ? start + payload.length : markerOffset
    const resumeOffset = markerOffset === null ? null : markerOffset + 1

    let text: string
    try {
      // 每帧都是完整区间，直接致命解码；跨 chunk 的 UTF-8 半截序列只会在
      // 帧尚未闭合时留在缓冲里，不会在这里被解码。
      text = this.decoder.decode(payload)
    } catch (caught) {
      const error = caught instanceof Error ? caught.message : 'invalid UTF-8 sequence'
      this.addDiscard(start, payloadEnd, payload.length, markerOffset, resumeOffset, 'utf8-decode', error, actions)
      return 'discard'
    }

    if (payload.length === 0) {
      this.addDiscard(start, payloadEnd, 0, markerOffset, resumeOffset, 'empty-frame', 'empty frame between markers', actions)
      return 'discard'
    }

    try {
      const value: JsonValue = JSON.parse(text)
      const record: RecoveredRecord = {
        seq: this.records.length + 1,
        frameIndex: this.frameCount,
        start,
        payloadEnd,
        markerOffset,
        resumeOffset,
        byteLength: payload.length,
        text,
        value,
      }
      this.records.push(record)
      actions.push({
        kind: 'record',
        seq: record.seq,
        frameIndex: record.frameIndex,
        start,
        markerOffset,
        summary: summarizeValue(value),
      })
      return 'record'
    } catch (caught) {
      const error = caught instanceof Error ? caught.message : 'JSON parse failed'
      this.addDiscard(start, payloadEnd, payload.length, markerOffset, resumeOffset, 'json-parse', error, actions)
      return 'discard'
    }
  }

  private addDiscard(
    start: number,
    end: number,
    byteCount: number,
    markerOffset: number | null,
    resumeOffset: number | null,
    reason: DiscardReason,
    error: string,
    actions: RecoveryAction[],
  ): void {
    this.discardSeq += 1
    const discard: DiscardRange = {
      id: this.discardSeq,
      frameIndex: this.frameCount,
      start,
      end,
      byteCount,
      markerOffset,
      resumeOffset,
      reason,
      error,
      recordsAfter: 0,
    }
    this.discards.push(discard)
    actions.push({
      kind: 'discard',
      id: discard.id,
      frameIndex: discard.frameIndex,
      start,
      end,
      byteCount,
      markerOffset,
      resumeOffset,
      reason,
      error,
      recordsAfter: 0,
    })
  }

  /** 输入结束：处理没有终止标记的尾部帧，回填统计并产出结果。 */
  finish(): RecoveryResult {
    if (this.buffer.length > 0) {
      const payload = this.buffer
      const start = this.frameStart
      const actions: RecoveryAction[] = []
      this.processFrame(payload, start, null, actions)
      this.buffer = new Uint8Array(0)
      this.base += payload.length
      this.frameCount += 1

      const row: RecoveryTraceRow = {
        chunkIndex: this.feedCount,
        offset: this.totalBytes,
        byteLength: 0,
        markerOffsets: [],
        state: 'EOF_TAIL',
        detail: actions.some((a) => a.kind === 'discard')
          ? 'EOF 尾部帧损坏：丢弃至流末尾，无后续标记可同步'
          : `EOF 尾部帧作为最后一条记录输出（${this.records.length} records）`,
        actions,
        recordsTotal: this.records.length,
        discardsTotal: this.discards.length,
      }
      this.trace.push(row)
    }

    // 回填每条丢弃之后的记录数：记录起点位于恢复标记之后即计入。
    for (const discard of this.discards) {
      discard.recordsAfter =
        discard.markerOffset === null
          ? 0
          : this.records.filter((record) => record.start > (discard.markerOffset as number)).length
    }
    // 同步更新 trace 动作里的 recordsAfter（动作对象与 discard 不共享引用）。
    for (const row of this.trace) {
      for (const action of row.actions) {
        if (action.kind === 'discard') {
          const live = this.discards.find((d) => d.id === action.id)
          if (live) action.recordsAfter = live.recordsAfter
        }
      }
    }

    const firstDiscardFrame = this.discards[0]?.frameIndex ?? Number.POSITIVE_INFINITY
    const lastDiscardFrame = this.discards[this.discards.length - 1]?.frameIndex ?? Number.NEGATIVE_INFINITY

    const stats: RecoveryStats = {
      byteLength: this.totalBytes,
      markerCount: this.markerOffsets.length,
      frameCount: this.frameCount,
      recordCount: this.records.length,
      discardCount: this.discards.length,
      discardedBytes: this.discards.reduce((sum, d) => sum + d.byteCount, 0),
      recordsBeforeFirstDiscard: this.records.filter((r) => r.frameIndex < firstDiscardFrame).length,
      recordsAfterLastDiscard: this.records.filter((r) => r.frameIndex > lastDiscardFrame).length,
      resyncedDiscards: this.discards.filter((d) => d.markerOffset !== null).length,
      unrecoveredTail: this.discards.some((d) => d.markerOffset === null),
    }

    return {
      byteLength: this.totalBytes,
      markerOffsets: [...this.markerOffsets],
      records: [...this.records],
      discards: [...this.discards],
      trace: [...this.trace],
      stats,
    }
  }
}

function summarizeValue(value: JsonValue): string {
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (typeof record.id !== 'undefined') return `id=${String(record.id)}`
    const keys = Object.keys(record)
    return `{${keys.slice(0, 3).join(',')}${keys.length > 3 ? ',…' : ''}}`
  }
  return JSON.stringify(value)
}

/** 按固定字节块大小喂入字符串 / 字节流的便捷入口。 */
export function parseMarkedStream(input: string | Uint8Array, chunkSize = 64): RecoveryResult {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const parser = new MarkerRecoveryParser()
  const size = Number.isFinite(chunkSize) && chunkSize > 0 ? Math.floor(chunkSize) : bytes.length
  for (let offset = 0; offset < bytes.length; offset += size) {
    parser.feed(bytes.subarray(offset, Math.min(bytes.length, offset + size)))
  }
  return parser.finish()
}

/** 按调用方给定的任意块边界喂入（用于“标记跨块”的显式分区核验）。 */
export function parseMarkedChunks(chunks: readonly Uint8Array[]): RecoveryResult {
  const parser = new MarkerRecoveryParser()
  for (const chunk of chunks) parser.feed(chunk)
  return parser.finish()
}

/** 把字节流切成指定切点（绝对偏移，升序、不含 0/len 时会自动补首尾）。 */
export function partitionAtCuts(bytes: Uint8Array, cuts: readonly number[]): Uint8Array[] {
  const points = [...new Set(cuts.filter((c) => c > 0 && c < bytes.length))].sort((a, b) => a - b)
  const boundaries = [0, ...points, bytes.length]
  const chunks: Uint8Array[] = []
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    chunks.push(bytes.subarray(boundaries[i], boundaries[i + 1]))
  }
  return chunks
}

/** 生成字节图单元格（UI 与报告共用的分类依据）。 */
export type ByteMapCell = {
  offset: number
  hex: string
  ascii: string
  cls: 'marker' | 'discard' | 'record' | 'plain'
  discardId: number | null
}

export function buildByteMapCells(bytes: Uint8Array, result: RecoveryResult): ByteMapCell[] {
  const markerSet = new Map(result.markerOffsets.map((o) => [o, true]))
  const discardAt = new Map<number, number>()
  for (const d of result.discards) {
    for (let o = d.start; o < d.end; o += 1) discardAt.set(o, d.id)
  }
  const recordRanges = result.records.map((r) => [r.start, r.payloadEnd] as const)
  return Array.from(bytes, (byte, offset) => {
    let cls: ByteMapCell['cls'] = 'plain'
    let discardId: number | null = null
    if (markerSet.has(offset)) cls = 'marker'
    else if (discardAt.has(offset)) {
      cls = 'discard'
      discardId = discardAt.get(offset) ?? null
    } else if (recordRanges.some(([start, end]) => offset >= start && offset < end)) {
      cls = 'record'
    }
    const printable = byte >= 0x20 && byte <= 0x7e
    return {
      offset,
      hex: byte.toString(16).padStart(2, '0'),
      ascii: byte === MARKER_BYTE ? '␞' : printable ? String.fromCharCode(byte) : '·',
      cls,
      discardId,
    }
  })
}
