#!/usr/bin/env node
// model-catalog.mjs — 每天第一次派活前刷新「三家外部额度平台」的最新可用模型
//   node tools/model-catalog.mjs            # 打印摘要 + 写 PM/state/model-catalog.json + 源数据
//   node tools/model-catalog.mjs --json     # 只打印 JSON
//
// 数据源：
//   qiniu       公开 GET /v1/models（不鉴权）
//   opencode-go 读 profile 配置里的 provider 列表（/models 端点 401，不用它）
//   workbuddy   解析 `codebuddy --help` 的 "Currently supported:" 列表
// 免费判定：id/name 含 free（qiniu 的 *-free / conatus-free 等）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh/profiles/desktop');
const OUT_STATE = path.join(ROOT, 'PM/state/model-catalog.json');
const OUT_RAW = path.join(ROOT, '产出/源数据', `model-catalog-${new Date().toISOString().slice(0, 10)}.json`);
const JSONONLY = process.argv.includes('--json');

const isFree = (id, name = '') => /free/i.test(id + ' ' + name);

async function qiniu() {
  const r = await fetch('https://api.qnaigc.com/v1/models');
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  return {
    platform: 'qiniu', baseURL: 'https://api.qnaigc.com/v1',
    models: (j.data || []).map(m => ({ id: m.id, ctx: m.context_length ?? null, free: isFree(m.id) })),
  };
}

function opencode() {
  const req = createRequire(path.join(PROFILE, 'package.json'));
  let yaml;
  try { yaml = req('js-yaml'); } catch { yaml = req('yaml'); }
  const text = fs.readFileSync(path.join(PROFILE, 'cordis.patch.yml'), 'utf8');
  const doc = yaml.load ? yaml.load(text) : yaml.parse(text);
  const row = (Array.isArray(doc) ? doc : []).find(e => e.id === 'llm-pi-ai');
  const p = row && row.config && row.config.providers && row.config.providers['opencode-go'];
  if (!p) throw new Error('opencode-go provider not found in profile config');
  return {
    platform: 'opencode-go', baseURL: p.baseURL,
    models: (p.models || []).map(m => ({ id: m.id, name: m.name, ctx: m.contextWindow ?? null, free: isFree(m.id, m.name) })),
  };
}

function workbuddy() {
  const r = spawnSync('codebuddy', ['--help'], { encoding: 'utf8', shell: true });
  const txt = (r.stdout || '') + (r.stderr || '');
  const m = txt.match(/Currently supported:\s*\(([^)]+)\)/);
  if (!m) throw new Error('parse failed');
  return {
    platform: 'workbuddy', channel: 'codebuddy CLI',
    models: m[1].split(',').map(s => s.trim()).filter(Boolean).map(id => ({ id, free: isFree(id) })),
  };
}

const out = { fetchedAt: new Date().toISOString(), results: {} };
for (const [name, fn] of Object.entries({ qiniu, opencode, workbuddy })) {
  try { out.results[name] = { ok: true, ...(await fn()) }; }
  catch (e) { out.results[name] = { ok: false, error: String(e.message || e) }; }
}

fs.mkdirSync(path.dirname(OUT_RAW), { recursive: true });
fs.writeFileSync(OUT_RAW, JSON.stringify(out, null, 2));
fs.writeFileSync(OUT_STATE, JSON.stringify(out, null, 2));

if (JSONONLY) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }
for (const [name, r] of Object.entries(out.results)) {
  if (!r.ok) { console.log(`✗ ${name}: ${r.error}`); continue; }
  const free = r.models.filter(m => m.free).map(m => m.id);
  console.log(`✓ ${name}: ${r.models.length} 个模型${free.length ? '；免费: ' + free.join(', ') : '；无免费档'}`);
}
console.log(`\n已写 PM/state/model-catalog.json 与 ${path.relative(ROOT, OUT_RAW)}`);
