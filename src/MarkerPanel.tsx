import { useMemo, useState } from 'react'
import { Anchor, Check, CircleAlert, FileText, ShieldCheck } from 'lucide-react'
import { buildByteMapCells, compareRecordValues, parseMarkedStream } from './recovery'
import { markerSamples } from './recovery-samples'

const traceStateClass = (state: string): string =>
  state === 'RECOVER_DISCARD' ? 'state-warn' : 'state-ok'

/**
 * 0x1E 标记恢复工作台面板：
 * 样例切换 / 切块大小 / 字节图（标记与丢弃区间着色）/ 丢弃范围表 /
 * 期望-实际逐项对照 / 切块轨迹。所有数字均来自 src/recovery.ts 的同一实现。
 */
export function MarkerPanel() {
  const [sampleId, setSampleId] = useState(markerSamples[0].id)
  const [chunkSize, setChunkSize] = useState(markerSamples[0].defaultChunkSize)

  const sample = markerSamples.find((item) => item.id === sampleId) ?? markerSamples[0]
  const result = useMemo(() => parseMarkedStream(sample.input, chunkSize), [sample, chunkSize])
  const comparison = useMemo(
    () => compareRecordValues(sample.expectedRecords, result.records.map((record) => record.value)),
    [sample, result],
  )
  const bytes = useMemo(() => new TextEncoder().encode(sample.input), [sample])
  const cells = useMemo(() => buildByteMapCells(bytes, result), [bytes, result])
  const stats = result.stats

  function selectSample(id: string, defaultChunk: number) {
    setSampleId(id)
    setChunkSize(defaultChunk)
  }

  return (
    <section id="marker" className="console-panel marker-panel">
      <div className="panel-bar">
        <span>
          <Anchor size={15} />
          0x1E 同步标记恢复
        </span>
        <span className={comparison.matched ? 'parse-badge' : 'parse-badge error'}>
          {comparison.matched ? <ShieldCheck size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} /> : <CircleAlert size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />}
          {comparison.matched ? `逐项对照一致 · ${stats.recordCount} 条记录` : '恢复对照不一致'}
        </span>
      </div>

      <div className="marker-controls">
        <div className="marker-sample-group" role="tablist" aria-label="恢复核验样例">
          {markerSamples.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={item.id === sampleId}
              className={item.id === sampleId ? 'marker-sample-btn active' : 'marker-sample-btn'}
              onClick={() => selectSample(item.id, item.defaultChunkSize)}
            >
              {item.label}
            </button>
          ))}
          <a className="marker-report-link" href="recovery-report.md" target="_blank" rel="noreferrer">
            <FileText size={12} />
            完整核验报告
          </a>
        </div>
        <label className="marker-chunk-control">
          每块字节数
          <input type="range" min={1} max={32} value={chunkSize} onChange={(event) => setChunkSize(Number(event.target.value))} aria-label="标记恢复切块字节数" />
          <b>{chunkSize} B</b>
        </label>
      </div>

      <p className="marker-desc">{sample.description}</p>

      <div className="marker-stats">
        <div>
          <b>{stats.byteLength}</b>
          <span>流字节总数</span>
        </div>
        <div>
          <b>{stats.markerCount}</b>
          <span>0x1E 标记数</span>
        </div>
        <div className={stats.discardCount > 0 ? 'stat-warn' : ''}>
          <b>{stats.discardCount}</b>
          <span>丢弃范围</span>
        </div>
        <div className={stats.discardedBytes > 0 ? 'stat-warn' : ''}>
          <b>{stats.discardedBytes}</b>
          <span>丢弃字节数</span>
        </div>
        <div className="stat-good">
          <b>{stats.recordCount}</b>
          <span>恢复记录数</span>
        </div>
        <div>
          <b>{stats.discardCount > 0 ? stats.recordsAfterLastDiscard : '—'}</b>
          <span>末次丢弃后记录</span>
        </div>
      </div>

      <div className="marker-map-block">
        <div className="marker-map-legend">
          <span><i className="byte-cell legend-marker" />0x1E 帧边界标记</span>
          <span><i className="byte-cell legend-discard" />丢弃区间</span>
          <span><i className="byte-cell legend-record" />记录负载</span>
          <span className="marker-map-hint">单元格悬停可见绝对偏移；图中 ␞ 即字节 0x1E</span>
        </div>
        <div className="marker-byte-map" aria-label="带偏移着色的字节图">
          {cells.map((cell) => (
            <span
              key={cell.offset}
              className={`byte-cell ${cell.cls}`}
              title={`绝对偏移 ${cell.offset}（0x${cell.offset.toString(16).padStart(2, '0')}）· 字节 0x${cell.hex} · ${cell.cls}${cell.discardId ? ` · 丢弃范围 #${cell.discardId}` : ''}`}
            >
              {cell.ascii}
            </span>
          ))}
        </div>
      </div>

      <div className="marker-grid">
        <div className="marker-subpanel">
          <div className="marker-sub-bar">丢弃范围与恢复偏移</div>
          <div className="marker-table-wrap">
            <table className="marker-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>帧</th>
                  <th>丢弃区间 [start,end)</th>
                  <th>字节</th>
                  <th>标记 @</th>
                  <th>续读 @</th>
                  <th>其后记录</th>
                  <th>原因</th>
                </tr>
              </thead>
              <tbody>
                {result.discards.length === 0 && (
                  <tr>
                    <td colSpan={8} className="marker-empty">
                      本样例无损坏帧，没有丢弃范围。
                    </td>
                  </tr>
                )}
                {result.discards.map((discard) => (
                  <tr key={discard.id} className="discard-row">
                    <td>{discard.id}</td>
                    <td>#{discard.frameIndex}</td>
                    <td className="mono">[{discard.start}, {discard.end})</td>
                    <td className="num">{discard.byteCount}</td>
                    <td className="mono marker-offset">{discard.markerOffset ?? 'null'}</td>
                    <td className="mono resume-offset">{discard.resumeOffset ?? 'null'}</td>
                    <td className="num good-text">{discard.recordsAfter}</td>
                    <td title={discard.error}>{discard.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="marker-subpanel">
          <div className="marker-sub-bar">恢复后数据对照（期望序列 vs 实际输出，逐项可复核）</div>
          <div className="marker-table-wrap">
            <table className="marker-table compare-table">
              <thead>
                <tr>
                  <th>项</th>
                  <th>帧</th>
                  <th>偏移</th>
                  <th>期望记录</th>
                  <th>实际记录</th>
                  <th>核对</th>
                </tr>
              </thead>
              <tbody>
                {comparison.items.map((item, index) => {
                  const record = result.records[index]
                  return (
                    <tr key={index} className={item.equal ? 'compare-row row-ok' : 'compare-row row-bad'}>
                      <td className="num">{index + 1}</td>
                      <td>#{record?.frameIndex ?? '—'}</td>
                      <td className="mono">{record ? `${record.start}–${record.markerOffset ?? 'EOF'}` : '—'}</td>
                      <td>
                        <code>{JSON.stringify(item.expected)}</code>
                      </td>
                      <td>
                        <code>{JSON.stringify(item.actual)}</code>
                      </td>
                      <td className="check-cell">{item.equal ? <Check size={14} /> : <CircleAlert size={14} />}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <details className="marker-trace">
        <summary>切块状态机轨迹（{result.trace.length} 行 · 当前 {chunkSize} B/块；跨块结论与 1–24 B 全分区核验见 <code>npm run verify</code>）</summary>
        <div className="marker-trace-head trace-head">
          <span>CHUNK</span>
          <span>OFFSET</span>
          <span>BYTES</span>
          <span>STATE</span>
          <span>DETAIL</span>
        </div>
        <div className="trace-body marker-trace-body">
          {result.trace.map((row, index) => (
            <div className="trace-row marker-trace-row" key={`${row.chunkIndex}-${index}`}>
              <span>{row.chunkIndex}</span>
              <span>{row.offset}</span>
              <span>{row.byteLength}</span>
              <span className={traceStateClass(row.state)}>{row.state}</span>
              <span title={row.detail}>{row.detail}</span>
            </div>
          ))}
        </div>
      </details>
    </section>
  )
}
