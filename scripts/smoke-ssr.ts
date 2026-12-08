/**
 * 工作台面板 SSR 冒烟检查（零浏览器依赖）：
 * 通过 Vite SSR 加载真实的 src/MarkerPanel.tsx 并 renderToStaticMarkup，
 * 断言默认「错误帧」样例的关键恢复数字与对照记录真的进入渲染输出。
 *
 *   npm run smoke
 */
import { createServer } from 'vite'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { writeFileSync } from 'node:fs'

const server = await createServer({
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
})

const failures: string[] = []
function expectContains(label: string, html: string, needle: string): void {
  const ok = html.includes(needle)
  console.log(`${ok ? 'PASS' : 'FAIL'}  SSR 渲染包含 ${label}: ${JSON.stringify(needle)}`)
  if (!ok) failures.push(`${label}: missing ${JSON.stringify(needle)}`)
}

try {
  const module = await server.ssrLoadModule('/src/MarkerPanel.tsx')
  const html = renderToStaticMarkup(createElement(module.MarkerPanel))
  console.log(`MarkerPanel 静态渲染长度: ${html.length} 字符`)
  writeFileSync('/tmp/marker-ssr.html', html, 'utf8')

  expectContains('面板标题', html, '0x1E 同步标记恢复')
  expectContains('样例按钮', html, '错误帧')
  expectContains('丢弃区间 [67, 99)', html, '[67, 99)')
  expectContains('丢弃字节 32', html, '<b>32</b>')
  expectContains('恢复标记偏移 99', html, '>99<')
  expectContains('续读偏移 100', html, '>100<')
  // renderToStaticMarkup 会把文本中的双引号转义为 &quot;；期望列与实际列各出现一次
  expectContains('标记后首条记录 id=4（期望/实际列）', html, 'id&quot;:4,&quot;name&quot;:&quot;delta&quot;')
  expectContains('后续记录 id=5', html, 'id&quot;:5,&quot;name&quot;:&quot;epsilon&quot;')
  expectContains('坏帧 #2 的解析错误进入丢弃表', html, 'Unexpected end of JSON input')
  expectContains('字节图标记符号', html, '␞')
  expectContains('核验命令提示', html, 'npm run verify')
  expectContains('报告链接', html, 'recovery-report.md')
  const checkIcons = html.match(/lucide-check/g)?.length ?? 0
  const okIcons = checkIcons === 4
  console.log(`${okIcons ? 'PASS' : 'FAIL'}  SSR 渲染包含 4 个逐项核对勾（实际 ${checkIcons}）`)
  if (!okIcons) failures.push(`compare check icons: expected 4 got ${checkIcons}`)

  // 切换到转义样例需要交互；这里直接核验同一解析管线在组件外的输出已由 verify 覆盖，
  // SSR 默认态只证明组件挂载与默认样例渲染链路无误。
  if (failures.length > 0) {
    console.error(`\nSSR 冒烟失败 ${failures.length} 项`)
    process.exit(1)
  }
  console.log('\nSSR 冒烟全部通过 ✅')
} finally {
  await server.close()
}
