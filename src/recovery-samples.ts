/**
 * 0x1E 标记恢复核验样例。
 *
 * 注意转义写法：下面 `\\u001e` 在本 TS 源码中是两个反斜杠 + u001e，
 * 运行时帧字符串里得到的是 JSON 转义文本 `\u001e`（6 个 ASCII 字符：
 * 5C 75 30 30 31 65），TextEncoder 不会把它变成裸 0x1E 字节。
 * 帧之间的分隔标记则使用 `RS = '\x1e'`（运行时真实 U+001E 字符），
 * 编码后正是单字节 0x1E。
 */
import { MARKER_BYTE } from './recovery.ts'

/** 真实同步标记字符 U+001E（编码为单字节 0x1E），仅用于帧间拼接。 */
export const RS = String.fromCharCode(MARKER_BYTE)

export type MarkerSampleDef = {
  id: string
  label: string
  title: string
  description: string
  /** 工作台默认切块大小（字节） */
  defaultChunkSize: number
  /** 每一帧的 JSON 负载文本（帧间以 0x1E 连接） */
  frames: string[]
  /** 预期损坏的帧下标（恢复时应被丢弃） */
  badFrameIndexes: number[]
}

export type MarkerSample = MarkerSampleDef & {
  input: string
  goodFrameIndexes: number[]
  /** 不经恢复器、直接对好帧 JSON.parse 得到的期望记录序列（对照基准） */
  expectedRecords: unknown[]
}

function defineSample(def: MarkerSampleDef): MarkerSample {
  const goodFrameIndexes = def.frames.map((_, index) => index).filter((index) => !def.badFrameIndexes.includes(index))
  return {
    ...def,
    input: def.frames.join(RS),
    goodFrameIndexes,
    expectedRecords: goodFrameIndexes.map((index) => JSON.parse(def.frames[index]) as unknown),
  }
}

export const markerSamples: MarkerSample[] = [
  defineSample({
    id: 'error-frame',
    label: '错误帧',
    title: '样例 A · 错误帧恢复',
    description:
      '第 3 帧是被截断的非法 JSON。恢复器丢弃该损坏帧到下一个 0x1E 之前的全部字节（区间右端 = 标记偏移，不含标记），标记后的 id=4 是首条完整记录，必须与 id=5 一起保留。',
    defaultChunkSize: 7,
    frames: [
      '{"id":1,"name":"alpha","ok":true}',
      '{"id":2,"name":"beta","ok":true}',
      '{"id":3,"name":"gamma","broken":',
      '{"id":4,"name":"delta","ok":true}',
      '{"id":5,"name":"epsilon","ok":true}',
    ],
    badFrameIndexes: [2],
  }),
  defineSample({
    id: 'cross-chunk',
    label: '跨块标记',
    title: '样例 B · 标记跨块输入',
    description:
      '含中文 / emoji 多字节负载与一个损坏帧。核验脚本以 1–24 字节定长块、标记前切点、标记后切点、标记独占块、随机切点等多种分区喂入，要求恢复偏移与丢弃字节数逐字节一致。',
    defaultChunkSize: 6,
    frames: [
      '{"id":"x1","text":"跨块同步"}',
      '{"id":"x2","text":"损坏帧!!!"',
      '{"id":"x3","text":"🌡️ 温度"}',
      '{"id":"x4","text":"boundary"}',
    ],
    badFrameIndexes: [1],
  }),
  defineSample({
    id: 'escaped-marker',
    label: '转义标记',
    title: '样例 C · 负载中转义标记',
    description:
      'JSON 字符串中的 U+001E 按协议写成转义文本 \\u001e，原始字节流里没有裸 0x1E。字节扫描只命中两个帧边界标记；解析后记录文本包含真实控制字符 U+001E，其后记录照常输出。',
    defaultChunkSize: 9,
    frames: [
      '{"id":7,"note":"a\\u001eb","kind":"escaped-rs"}',
      '{"id":8,"note":"after-escape","ok":true}',
      '{"id":9,"note":"尾帧"}',
    ],
    badFrameIndexes: [],
  }),
  defineSample({
    id: 'combined',
    label: '综合样例',
    title: '样例 D · 综合（错误帧 + 跨块 + 转义）',
    description:
      '同一条流叠加两处损坏帧、中文 / emoji 多字节负载与负载内转义 0x1E，用于统计丢弃范围总数、丢弃字节总数以及每次丢弃后的后续记录数。',
    defaultChunkSize: 8,
    frames: [
      '{"id":1,"stage":"start"}',
      '{"id":2,"text":"中文跨块 🌡️"}',
      '{"id":3,"payload":"x\\u001ey"}',
      '{"id":4,"broken":true,',
      '{"id":5,"stage":"after-first-discard"}',
      '{"id":6,"text":"再损坏',
      '{"id":7,"stage":"final"}',
    ],
    badFrameIndexes: [3, 5],
  }),
]

export function getMarkerSample(id: string): MarkerSample {
  const sample = markerSamples.find((item) => item.id === id)
  if (!sample) throw new Error(`unknown marker sample: ${id}`)
  return sample
}
