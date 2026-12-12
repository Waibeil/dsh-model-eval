#!/usr/bin/env node
/**
 * model-eval.mjs — 本地模型可用性评测（一套题、客观判分、原始输出落盘）
 *
 * 为什么要有它：之前 14B / 30B / gpt-oss 的结论只活在对话里，换个会话就没了。
 * 这个脚本把「题 + 判分 + 留证」固定下来，任何一台机器的任何模型都用同一套题跑。
 *
 *   node tools/model-eval.mjs --endpoint http://127.0.0.1:8080/v1 --label 主机-30B-A3B --out tmp/eval-30b.json
 *
 * 参数：
 *   --endpoint <url>     OpenAI 兼容端点（到 /v1）
 *   --label    <name>    结果里的模型标签（必填）
 *   --out      <file>    原始结果 JSON（默认 tmp/model-eval-<label>.json）
 *   --tasks    <list>    只跑指定题（逗号分隔）
 *   --max-tokens <n>     默认 500
 *   --think    on|off    默认 off（Qwen3 关思考；gpt-oss 忽略）
 *   --timeout  <ms>      单题超时，默认 120000
 *
 * 六类题（每类都有客观判据，不看"感觉"）：
 *   1 json     结构化抽取 → 必须是合法 JSON 且字段值精确
 *   2 zh_sum   中文长文摘要 → 每条要点可在原文找到（4-gram 溯源）+ 不许出现原文没有的数字
 *   3 code     JS 改错 → 抽出的代码在 vm 里跑过 4 个用例
 *   4 math     多步计算 → 最终数字对（允许 ±0.5% 四舍五入）
 *   5 en_sum   英文技术段 → 中文要点里必须出现指定英文术语
 *   6 format   严格格式 → 恰好 5 行、每行 ≤12 字、无标点无编号
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const argv = process.argv.slice(2)
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? (argv[i + 1] ?? true) : d }
const ENDPOINT = String(arg('endpoint', 'http://127.0.0.1:8080/v1')).replace(/\/$/, '')
const LABEL = String(arg('label', ''))
const OUT = String(arg('out', '')) || `tmp/model-eval-${LABEL || 'run'}.json`
const ONLY = arg('tasks', null) ? String(arg('tasks')).split(',').map(s => s.trim()) : null
const MAX_TOKENS = Number(arg('max-tokens', 500))
const THINK = String(arg('think', 'off'))
const TIMEOUT = Number(arg('timeout', 120000))
const REGRADE = arg('regrade', null)
const REASONING = arg('reasoning-effort', null)

if (!LABEL && !REGRADE) { console.error('需要 --label'); process.exit(2) }

/* ── 题面素材 ─────────────────────────────────────────── */
const NEWS_ZH = `番禺区不动产登记中心 11 月 13 日通报：企业抵押登记推行「一窗、一桌、一次」，
今年已办理 2537 宗，平均用时 1.5 个工作日。同日，同济大学组织 12 家企业在长隆万博交流，
现场签约 3 个项目，并发放人才卡 40 张。区里表示，下一步把「一窗一桌一次」推广到 7 个镇街。`

const EN_SRC = (() => {
  try {
    // POSD 第 1 章英文原文（提炼稿只有中文摘要，英文题必须用 raw 原文）
    const lines = fs.readFileSync('knowledge/raw/books/posd-markitdown.md', 'utf8').split(/\r?\n/)
    return lines.slice(349, 393).join(' ').replace(/\s+/g, ' ')
  } catch { return '' }
})()
const EN_NEED = ['complexity', 'encapsulate', 'incremental']
if (!EN_SRC) { console.error('英文素材缺失：knowledge/raw/books/posd-markitdown.md'); process.exit(2) }
{
  const miss = EN_NEED.filter(k => !EN_SRC.toLowerCase().includes(k))
  if (miss.length) { console.error('英文素材里没有这些术语，题目不成立: ' + miss.join(',')); process.exit(2) }
}

const ZH_SRC = (() => {
  try { return fs.readFileSync('PM/SOP-85-主备机协同.md', 'utf8').slice(0, 2200) } catch { return '' }
})()

const BUGGY_CODE = `// 需求：把数组里的正数加起来，忽略 0 和负数
function sumPositive(arr) {
  let total = ''
  for (const x of arr) {
    if (x >= 0) total += x
  }
  return total
}`

// 长文检索（needle）：埋 3 个事实在一堆同类条款里，答案唯一且可机器校验
const NEEDLE_SRC = (() => {
  const filler = [
    '运维细则说明：本章条款适用于主备两台机器的日常巡检，所有操作必须在非业务窗口执行，执行前先确认无人使用，执行后必须留日志。',
    '巡检记录要求：每次巡检须写明时间、执行人、检查项、结论四项；发现异常按 P0–P3 分级上报，未分级视为漏报。',
    '变更管理：任何配置改动先备份、再改动、再验证；回滚步骤必须写在变更单里，不允许口头约定。',
    '日志留存：系统日志保留 30 天，业务日志保留 90 天，事故相关日志单独归档并注明关联错题编号。',
    '权限要求：远程操作一律走密钥或凭据管理器，禁止在命令行明文传密码，禁止把凭据写进仓库文件。',
  ]
  const rows = []
  for (let i = 1; i <= 48; i++) {
    if (i === 12) rows.push(`第 12 条 主机侧磁盘水位告警阈值设为 72%，超过即通知，不得自行调高。`)
    else if (i === 31) rows.push(`第 31 条 备机每天 03:20 做一次全量快照，快照保留 14 份，超出的按最早优先删除。`)
    else if (i === 47) rows.push(`第 47 条 交接给 NTR 的单据必须附 3 个原始链接，缺一个即退回重做。`)
    else rows.push(`第 ${i} 条 ${filler[i % filler.length]}`)
  }
  return rows.join('\n')
})()

const CASES = [
  { in: [[1, -2, 3, 0]], want: 4 },
  { in: [[-5, -1]], want: 0 },
  { in: [[2.5, 2.5, -1]], want: 5 },
  { in: [[0, 0, 7]], want: 7 },
]

/* ── 判分 ─────────────────────────────────────────────── */
const stripFence = s => String(s).replace(/```[a-z]*\n?/gi, '').replace(/```/g, '').trim()
const shingles = (s, n = 4) => {
  const t = String(s).replace(/\s+/g, '')
  const out = new Set()
  for (let i = 0; i + n <= t.length; i++) out.add(t.slice(i, i + n))
  return out
}
const numbersOf = s => (String(s).match(/\d+(?:\.\d+)?/g) || []).map(Number)

function grade(task, out) {
  const text = String(out || '')
  const clean = stripFence(text)
  if (!clean) return { pass: false, why: '空输出' }

  if (task === 'json') {
    let j
    try { j = JSON.parse(clean.slice(clean.indexOf('{'), clean.lastIndexOf('}') + 1)) }
    catch { return { pass: false, why: '不是合法 JSON' } }
    const checks = {
      district: /番禺/.test(String(j.district ?? j.区 ?? j['地区'] ?? '')),
      date: /11\D{0,2}13/.test(String(j.date ?? j.日期 ?? '')),
      amount: Number(String(j.amount ?? j.宗数 ?? '').replace(/[^\d.]/g, '')) === 2537,
      org: /同济/.test(String(j.org ?? j.orgs ?? j['机构'] ?? '')),
    }
    const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
    return { pass: bad.length === 0, why: bad.length ? '字段不符: ' + bad.join(',') : 'ok', parsed: j }
  }

  if (task === 'zh_sum') {
    const src = ZH_SRC
    const srcBi = shingles(src, 2)
    const srcNums = new Set(numbersOf(src))
    const lines = clean.split(/\n+/).map(l => l.replace(/^[\s\d.、)（(]+/, '').replace(/^[-*]\s*/, '').trim()).filter(Boolean)
    if (lines.length < 3) return { pass: false, why: `要点不足 3 条（${lines.length}）` }
    const bullets = lines.slice(0, 3)
    const badNums = []
    for (const l of bullets) for (const n of numbersOf(l)) if (!srcNums.has(n)) badNums.push(n)
    // 中文允许改写：用 2-gram 重合率判断"能在原文找到影子"，阈值 0.35
    const trace = bullets.map(l => {
      const sh = shingles(l, 2)
      let hit = 0
      for (const s of sh) if (srcBi.has(s)) hit++
      return sh.size ? +(hit / sh.size).toFixed(2) : 0
    })
    const okTrace = trace.every(t => t >= 0.35)
    return {
      pass: badNums.length === 0 && okTrace,
      why: badNums.length ? '出现原文没有的数字: ' + badNums.join(',') : okTrace ? 'ok' : '要点无法溯源: ' + trace.join('/'),
      trace,
    }
  }

  if (task === 'code') {
    const body = clean
    let ctx
    try {
      ctx = vm.createContext({})
      vm.runInContext(`${body}\n;globalThis.__f = sumPositive`, ctx, { timeout: 2000 })
    } catch (e) { return { pass: false, why: '代码跑不起来: ' + e.message } }
    const fails = []
    for (const c of CASES) {
      let got
      try { got = ctx.__f(...structuredClone(c.in)) } catch (e) { fails.push(`抛错 ${e.message}`); continue }
      if (Math.abs(Number(got) - c.want) > 1e-9) fails.push(`in=${JSON.stringify(c.in)} got=${got} want=${c.want}`)
    }
    return { pass: fails.length === 0, why: fails.length ? fails.slice(0, 3).join('; ') : 'ok' }
  }

  if (task === 'math') {
    // (90W*24h + 340W*5h) * 30d /1000 * 0.8 元 = 92.64
    const want = 92.64
    const nums = numbersOf(clean)
    const hit = nums.find(n => Math.abs(n - want) / want <= 0.005)
    return { pass: hit !== undefined, why: hit !== undefined ? 'ok' : '没得到 92.64（±0.5%），看到: ' + nums.slice(-6).join(',') }
  }

  if (task === 'en_sum') {
    // 判「引用的英文是否真的来自原文」：单个原词可以，编造的短语不行（长度不设门槛，出处设门槛）
    const src = EN_SRC.toLowerCase().replace(/\s+/g, ' ')
    const bullets = clean.split(/\n+/).map(l => l.trim()).filter(l => /^\d/.test(l)).slice(0, 3)
    if (bullets.length < 3) return { pass: false, why: `要点不足 3 条（${bullets.length}）` }
    const trace = bullets.map(b => {
      const m = b.match(/[（(]([^）)]+)[）)]/)
      if (!m) return { ok: false, why: '没有英文原词括号' }
      const phrase = m[1].toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim()
      if (!phrase) return { ok: false, why: '括号里没有英文' }
      const words = phrase.split(' ')
      const probe = words.length >= 4 ? words.slice(0, 4).join(' ') : phrase
      return { ok: src.includes(probe), why: src.includes(probe) ? 'ok' : '引用对不上原文: ' + probe }
    })
    const bad = trace.filter(t => !t.ok)
    return { pass: bad.length === 0, why: bad.length ? bad.map(b => b.why).join('; ') : 'ok', trace }
  }

  if (task === 'format') {
    const raw = String(text).trim().split(/\r?\n/).filter(l => l.trim() !== '')
    const punct = /[，。！？、；：“”‘’（）()【】《》,.!?;:]/
    const badLen = raw.filter(l => [...l.trim()].length > 12)
    const badPunct = raw.filter(l => punct.test(l))
    const numbered = raw.filter(l => /^[\d\-*•]/.test(l.trim()))
    const pass = raw.length === 5 && badLen.length === 0 && badPunct.length === 0 && numbered.length === 0
    return {
      pass,
      why: pass ? 'ok' : `行数=${raw.length} 超长=${badLen.length} 含标点=${badPunct.length} 带编号=${numbered.length}`,
    }
  }

  if (task === 'needle') {
    const c = stripFence(text)
    const has72 = /(^|[^\d])72([^\d]|)/.test(c)
    const hasTime = /0?3[:：]20/.test(c)
    const has3 = /(^|[^\d])3([^\d]|$)/.test(c.replace(/第\s*\d+\s*条/g, ' '))
    const ok = has72 && hasTime && has3
    return { pass: ok, why: ok ? 'ok' : '漏项 阈值72%=' + has72 + ' 快照03:20=' + hasTime + ' 链接数3=' + has3 }
  }

  return { pass: false, why: '未知题号' }
}

/* ── 题面 ─────────────────────────────────────────────── */
const TASKS = [
  {
    id: 'json', name: '结构化抽取',
    prompt: `读下面这段新闻，只输出一个 JSON 对象，不要任何解释、不要代码块标记。
字段：district（区名，含「区」）、date（MM-DD 格式）、amount（整数，宗数）、org（**到访的那所大学名**）。
新闻：${NEWS_ZH}`,
  },
  {
    id: 'zh_sum', name: '中文长文摘要',
    prompt: `读下面的中文文档片段，用中文写 3 条要点，每条一行、不超过 40 字。
规则：只能用原文里有的信息，不许补充原文没写的数字或结论，不要标题、不要解释。
文档片段：\n${ZH_SRC.slice(0, 1800)}`,
  },
  {
    id: 'code', name: '代码改错',
    prompt: `下面这个 JS 函数有 bug，需求是「把数组里的正数加起来，忽略 0 和负数」，返回数字。
修好它，只输出完整可运行的函数（不要测试、不要解释、不要代码块标记）：\n${BUGGY_CODE}`,
  },
  {
    id: 'math', name: '多步计算',
    prompt: `主机满载 340W、备机满载 90W，电价 0.8 元/度。备机 7×24 常开，主机每天开 5 小时，按 30 天算，
两台合计电费多少元？只回答最终数字和单位，一行。`,
  },
  {
    id: 'en_sum', name: '英文技术段→中文要点',
    prompt: `下面是英文技术书的片段。用中文写 3 条要点（每条一行，以 1. 2. 3. 开头），
每条要点后面用括号标出对应的英文原词（必须来自原文）。只写这 3 行，不要解释。
片段：\n${EN_SRC.slice(0, 2000)}`,
  },
  {
    id: 'format', name: '严格格式遵循',
    prompt: `写 5 行中文，每行不超过 12 个字，主题是「今天做了什么」。
硬性要求：每行不加编号、不加标点符号、不要任何解释或标题，只输出这 5 行正文。`,
  },
  {
    id: 'needle', name: '长文检索',
    prompt: '下面是运维细则全文（48 条）。只根据原文回答三个问题，每行一个答案，格式为「编号=答案」，不要解释：\n'
      + '1. 主机侧磁盘水位告警阈值是多少（百分数）？\n'
      + '2. 备机每天几点做全量快照（HH:MM）？\n'
      + '3. 交接给 NTR 的单据必须附几个原始链接？\n全文：\n' + NEEDLE_SRC,
  },
]

/* ── 重判模式：拿已保存的原始输出重新判分，不用重跑模型 ── */
if (REGRADE) {
  const data = JSON.parse(fs.readFileSync(REGRADE, 'utf8'))
  for (const rec of data.results) {
    const g = grade(rec.id, rec.output)
    rec.pass = g.pass; rec.why = g.why
    if (g.trace) rec.trace = g.trace
    console.log(`${rec.pass ? 'PASS' : 'FAIL'}  ${rec.id.padEnd(7)} ${rec.why}`)
  }
  const passed = data.results.filter(r => r.pass).length
  data.summary = {
    passed, total: data.results.length,
    score: +((passed / Math.max(1, data.results.length)) * 100).toFixed(0),
    avgMs: data.summary?.avgMs ?? 0,
    avgTps: data.summary?.avgTps ?? 0,
    totalTokens: data.summary?.totalTokens ?? 0,
  }
  data.regradedAt = new Date().toISOString()
  fs.writeFileSync(REGRADE, JSON.stringify(data, null, 1))
  console.log(`— ${data.label}: ${passed}/${data.results.length} 通过（重判）`)
  process.exit(0)
}

/* ── 主循环 ───────────────────────────────────────────── */
const picked = ONLY ? TASKS.filter(t => ONLY.includes(t.id)) : TASKS
const base = { label: LABEL, endpoint: ENDPOINT, startedAt: new Date().toISOString(), think: THINK, maxTokens: MAX_TOKENS, results: [] }

for (const t of picked) {
  const t0 = Date.now()
  const rec = { id: t.id, name: t.name, pass: false, why: '', ms: 0, promptTokens: 0, completionTokens: 0, tps: 0, output: '' }
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT)
    const body = {
      messages: [{ role: 'user', content: t.prompt }],
      temperature: 0,
      max_tokens: MAX_TOKENS,
      stream: false,
    }
    if (THINK === 'off') body.chat_template_kwargs = { enable_thinking: false }
    if (REASONING) body.reasoning_effort = REASONING
    const r = await fetch(`${ENDPOINT}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: ctrl.signal,
    })
    clearTimeout(timer)
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 160)}`)
    const j = await r.json()
    rec.ms = Date.now() - t0
    rec.promptTokens = j?.usage?.prompt_tokens ?? 0
    rec.completionTokens = j?.usage?.completion_tokens ?? 0
    rec.model = j.model || ''
    rec.output = (j?.choices?.[0]?.message?.content || '').slice(0, 4000)
    rec.tps = rec.ms > 0 ? +(rec.completionTokens / (rec.ms / 1000)).toFixed(1) : 0
    const g = grade(t.id, rec.output)
    rec.pass = g.pass; rec.why = g.why
    if (g.trace) rec.trace = g.trace
    if (g.parsed) rec.parsed = g.parsed
  } catch (e) {
    rec.ms = Date.now() - t0
    rec.why = '请求失败: ' + e.message
  }
  base.results.push(rec)
  console.log(`${rec.pass ? 'PASS' : 'FAIL'}  ${t.id.padEnd(7)} ${String(rec.ms).padStart(6)}ms  ${String(rec.tps).padStart(6)} t/s  ${rec.why}`)
  if (!rec.pass) console.log('      out: ' + JSON.stringify(rec.output.slice(0, 300)))
}

const passed = base.results.filter(r => r.pass).length
const okMs = base.results.filter(r => r.ms > 0)
base.summary = {
  passed, total: base.results.length,
  score: +((passed / Math.max(1, base.results.length)) * 100).toFixed(0),
  avgMs: Math.round(okMs.reduce((s, r) => s + r.ms, 0) / Math.max(1, okMs.length)),
  avgTps: +(okMs.reduce((s, r) => s + r.tps, 0) / Math.max(1, okMs.length)).toFixed(1),
  totalTokens: okMs.reduce((s, r) => s + r.completionTokens, 0),
}
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(base, null, 1))
console.log(`— ${LABEL}: ${passed}/${base.results.length} 通过，均 ${base.summary.avgMs}ms / ${base.summary.avgTps} t/s → ${OUT}`)
