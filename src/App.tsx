import { useMemo, useState } from 'react'
import { Anchor, Braces, Bug, Check, CircleAlert, FileCode2, FlaskConical, ListTree, Play, RotateCcw, Scissors, Terminal } from 'lucide-react'
import { parseChunks, partitionSignature, sampleInput } from './domain'
import { MarkerPanel } from './MarkerPanel'

const tabs = [
  { id: 'grammar', label: '协议语法', icon: Braces },
  { id: 'chunks', label: '输入切片', icon: Scissors },
  { id: 'trace', label: '状态机轨迹', icon: ListTree },
  { id: 'recovery', label: '错误恢复', icon: Bug },
  { id: 'marker', label: '0x1E 标记恢复', icon: Anchor },
  { id: 'properties', label: '属性测试', icon: FlaskConical },
]

export function App() {
  const [active, setActive] = useState('chunks')
  const [input, setInput] = useState(sampleInput.replaceAll('\\n', '\n'))
  const [chunkSize, setChunkSize] = useState(5)
  const [tested, setTested] = useState(true)
  const result = useMemo(() => parseChunks(input, chunkSize), [input, chunkSize])
  const byteLength = new TextEncoder().encode(input).length
  const properties = [1, 2, 3, 5, 8, 13].map((size) => ({ size, output: partitionSignature(input, [size]), result: parseChunks(input, size) }))
  const same = properties.every((property) => property.output === properties[0].output)

  function loadTruncated() {
    setInput('{"type":"hello","text":"跨块 UTF-8 🌡️"}\n{"type":"metric","value":23.4}')
    setTested(false)
  }

  return <main className="console-shell">
    <header className="console-top"><div className="console-brand"><span className="brand-glyph"><Terminal size={18} /></span><div><b>Chunk Protocol Workbench</b><small>STREAM PARSER / SESSION 8F2A</small></div></div><div className="top-right"><span className="build-state"><i />local fixture</span><span className="top-sep" /> UTF-8 · JSONL <button className="icon-btn" aria-label="重置样例" onClick={() => { setInput(sampleInput.replaceAll('\\n', '\n')); setTested(true) }}><RotateCcw size={15} /></button></div></header>
    <div className="console-layout">
      <aside className="console-sidebar"><div className="side-label">PARSER PIPELINE</div><nav>{tabs.map(({ id, label, icon: Icon }) => <button key={id} onClick={() => { setActive(id); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' }) }} className={active === id ? 'side-item active' : 'side-item'}><Icon size={16} /><span>{label}</span>{id === 'properties' && same && <Check size={14} className="side-ok" />}</button>)}</nav><div className="side-info"><span>PROTOCOL</span><b>JSONL + 0x1E / v2</b><small>UTF-8 JSON records; RS marker at frame boundary</small><div className="side-divider"/><span>BOUNDS</span><b>chunk size 1–64 bytes</b><small>input ≤ 8 KB / trace retained</small></div></aside>
      <section className="console-main"><div className="console-title"><div><div className="kicker">WORKSPACE / {active.toUpperCase()}</div><h1>任意切块解析器</h1><p>改变字节边界，结果应与一次性输入保持一致。</p></div><button className="run-button" onClick={() => setTested(true)}><Play size={14} fill="currentColor"/>解析输入</button></div>
        <div className="editor-grid"><section id="chunks" className="console-panel input-panel"><div className="panel-bar"><span><FileCode2 size={15}/>输入字节流</span><span>{byteLength} bytes</span></div><textarea aria-label="输入协议数据" value={input} onChange={(event) => { setInput(event.target.value); setTested(false) }} spellCheck={false}/><div className="editor-controls"><label>每块字节数 <input type="range" min="1" max="16" value={chunkSize} onChange={(event) => setChunkSize(Number(event.target.value))}/><b>{chunkSize} B</b></label><button onClick={loadTruncated}>载入截断样例</button></div><div className="byte-ruler">{Array.from({ length: Math.min(24, byteLength) }, (_, index) => <span key={index} className={index % chunkSize === 0 ? 'chunk-start' : ''}>{index.toString(16).padStart(2, '0')}</span>)}</div></section>
          <section id="recovery" className="console-panel output-panel"><div className="panel-bar"><span><Braces size={15}/>解析结果</span><span className={result.error ? 'parse-badge error' : 'parse-badge'}>{result.error ? 'INCOMPLETE' : 'VALID'}</span></div><div className="result-count"><strong>{result.records.length.toString().padStart(2, '0')}</strong><span>complete records</span><b>{result.error ? <CircleAlert size={15}/> : <Check size={15}/>}</b></div><pre>{result.records.length ? JSON.stringify(result.records, null, 2) : <span className="placeholder">等待完整记录</span>}</pre>{result.error && <div className="parse-error"><CircleAlert size={15}/><span>{result.error}</span></div>}</section></div>
        <section id="trace" className="console-panel trace-panel"><div className="panel-bar"><span><ListTree size={15}/>状态机轨迹</span><span>DECODER → LINE BUFFER → JSON VALUE</span></div><div className="trace-head"><span>OFFSET</span><span>BYTES</span><span>STATE</span><span>OUTPUT</span></div><div className="trace-body">{tested && result.trace.map((row, index) => <div className="trace-row" key={`${row.offset}-${index}`}><span>{row.offset.toString().padStart(4, '0')}</span><span>{row.bytes}</span><span className={row.state.includes('ERROR') || row.state.includes('TRUNCATED') ? 'state-warn' : 'state-ok'}>{row.state}</span><span>{row.output}</span></div>)}</div></section>
        <MarkerPanel />
        <div className="lower-grid"><section id="properties" className="console-panel property-panel"><div className="panel-bar"><span><FlaskConical size={15}/>切分不变性</span><span>{same ? 'ALL PARTITIONS AGREE' : 'DIVERGENCE'}</span></div><p>同一字节流按不同边界送入，最终记录序列逐项比较。</p><div className="property-list">{properties.map((property) => <div key={property.size}><span>{property.size} B chunks</span><i style={{ width: `${Math.min(100, property.result.trace.length * 7)}%` }}/><b className={property.result.error ? 'bad' : 'good'}>{property.result.error ? 'TRUNCATED' : property.result.records.length + ' records'}</b></div>)}</div></section><section id="grammar" className="console-panel grammar-panel"><div className="panel-bar"><span><Braces size={15}/>帧约定</span><span>JSONL + 0x1E</span></div><div className="grammar-row"><code>record</code><span>UTF-8 bytes → newline → JSON value</span></div><div className="grammar-row"><code>0x1E</code><span>RS 单字节同步 / 恢复标记，只出现在帧边界，用于分隔 JSON 帧</span></div><div className="grammar-row"><code>{'\\u001e'}</code><span>负载中的 U+001E 必须写成 JSON 转义文本，原始流不含裸 0x1E</span></div><div className="grammar-row"><code>escape</code><span>quote, slash and control escapes are JSON-decoded</span></div><div className="grammar-row"><code>recover</code><span>坏帧丢弃 [start, 下一标记偏移)（不含标记）；标记后首条完整记录不得跳过</span></div><div className="grammar-row"><code>eof</code><span>non-empty tail remains incomplete until delimiter</span></div><div className="grammar-note">0x1E 恢复的偏移 / 丢弃字节 / 逐项对照由 <code>npm run verify</code> 核验（109 项断言），报告见 recovery-report.md。</div></section></div>
        <footer className="console-footer"><span>{active === 'grammar' ? '协议语法视图' : active === 'recovery' ? '错误恢复视图' : active === 'marker' ? '0x1E 标记恢复视图 · npm run verify 可复核' : '解析器状态已本地计算'}</span><span>{same ? 'partition invariance: pass' : 'partition invariance: fail'} · {byteLength} bytes</span></footer>
      </section>
    </div>
  </main>
}
