import { promises as fsp, createWriteStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const K = Symbol.for('TypeBox.Kind');
const PLUGIN = 'agh-script-runner';
const ROOT = path.join(os.homedir(), '.agh', PLUGIN);
const REGISTRY_PATH = path.join(ROOT, 'registry.json');
const SETTINGS_PATH = path.join(ROOT, 'settings.json');
const RUNS_DIR = path.join(ROOT, 'runs');
const activeRuns = new Map();

const S = (description) => ({ [K]: 'String', type: 'string', ...(description ? { description } : {}) });
const B = (description) => ({ [K]: 'Boolean', type: 'boolean', ...(description ? { description } : {}) });
const I = (description) => ({ [K]: 'Integer', type: 'integer', ...(description ? { description } : {}) });
const A = (items, description) => ({ [K]: 'Array', type: 'array', items, ...(description ? { description } : {}) });
const O = (properties, required = [], additionalProperties = false) => ({ [K]: 'Object', type: 'object', properties, required, additionalProperties });
const R = (description) => ({ [K]: 'Object', type: 'object', additionalProperties: true, ...(description ? { description } : {}) });

const paramSchema = O({ name: S('参数名'), label: S('显示名'), description: S('说明'), flag: S('命令行标志'), position: I('位置参数顺序'), required: B('是否必填'), default: {}, values: A(S('枚举值'), '可选值'), inferred: B('是否推断') }, ['name'], true);
const toolListParams = O({ tag: S('标签过滤'), visibility: S('可见性过滤') });
const toolDescribeParams = O({ scriptId: S('脚本 id') }, ['scriptId']);
const toolAddParams = O({ id: S('可选 id'), name: S('脚本名'), path: S('脚本文件绝对路径'), argv: A(S('argv 元素'), '完整 argv'), cwd: S('工作目录绝对路径'), description: S('说明'), params: A(paramSchema, '参数声明'), encoding: S('auto、utf8、gbk、big5'), tags: A(S('标签')) }, ['name', 'cwd'], true);
const toolUpdateParams = O({ scriptId: S('脚本 id'), name: S('新名称'), description: S('新说明'), params: A(paramSchema, '参数声明'), encoding: S('编码'), timeoutMs: I('超时毫秒'), tags: A(S('标签')), visibility: S('normal、agent-only、archived'), path: S('新脚本文件绝对路径'), argv: A(S('argv 元素')), cwd: S('新工作目录绝对路径') }, ['scriptId'], true);
const toolRunParams = O({ scriptId: S('脚本 id'), values: R('参数值对象'), wait: B('是否等待结束'), maxBytes: I('等待结束时返回的 tail 字节数') }, ['scriptId'], true);
const toolReadParams = O({ runId: S('运行 id'), stream: S('stdout 或 stderr'), offset: I('字节偏移'), maxBytes: I('最多读取字节数') }, ['runId'], true);

function textResult(text, isError = false) {
  const out = { content: [{ type: 'text', text: String(text) }] };
  if (isError) out.isError = true;
  return out;
}
function jsonResult(value, isError = false) {
  return textResult(JSON.stringify(value, null, 2), isError);
}
async function safe(fn) {
  try { return await fn(); } catch (e) { return textResult('error: ' + (e && e.message ? e.message : String(e)), true); }
}
function clamp(n, min, max) {
  const x = Number(n);
  if (!Number.isFinite(x)) return min;
  return Math.min(max, Math.max(min, x));
}
function isValidDate(value) {
  const s = String(value);
  if (s.length !== 10 || s[4] !== '-' || s[7] !== '-') return false;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}
function stripQuotes(s) {
  let v = String(s).trim();
  const sq = String.fromCharCode(39);
  const dq = String.fromCharCode(34);
  while (v.length >= 2 && ((v[0] === sq && v[v.length - 1] === sq) || (v[0] === dq && v[v.length - 1] === dq))) {
    v = v.slice(1, -1);
  }
  return v;
}

async function ensureDirs() {
  await fsp.mkdir(ROOT, { recursive: true, mode: 0o700 });
  await fsp.mkdir(RUNS_DIR, { recursive: true, mode: 0o700 });
}
async function readJson(file, fallback) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fallback; }
}
async function writeJsonAtomic(file, data) {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, file);
}
async function loadRegistry() {
  const raw = await readJson(REGISTRY_PATH, null);
  if (!raw || typeof raw !== 'object') return { version: 1, revision: 0, scripts: [] };
  if (raw.version !== 1) return { version: 1, revision: 0, scripts: [], error: 'registry 版本 ' + raw.version + '，只支持 1' };
  const scripts = Array.isArray(raw.scripts) ? raw.scripts : [];
  const revision = Number.isFinite(raw.revision) ? raw.revision : 0;
  return { version: 1, revision, scripts };
}
async function saveRegistry(reg) {
  await writeJsonAtomic(REGISTRY_PATH, { version: 1, revision: reg.revision, scripts: reg.scripts });
}
async function loadSettings() {
  const raw = await readJson(SETTINGS_PATH, {});
  const s = raw && typeof raw === 'object' ? raw : {};
  const runs = s.runs && typeof s.runs === 'object' ? s.runs : {};
  const stream = s.stream && typeof s.stream === 'object' ? s.stream : {};
  const form = s.form && typeof s.form === 'object' ? s.form : {};
  return {
    enabled: s.enabled !== false,
    runs: {
      maxConcurrent: clamp(runs.maxConcurrent ?? 2, 1, 4),
      queueLimit: clamp(runs.queueLimit ?? 8, 0, 32),
      hardKillBytes: clamp(runs.hardKillBytes ?? 268435456, 1048576, 1073741824),
      keep: clamp(runs.keep ?? 200, 1, 2000),
      maxTotalMB: clamp(runs.maxTotalMB ?? 1024, 16, 10240)
    },
    stream: { maxClients: clamp(stream.maxClients ?? 32, 1, 128) },
    form: { rememberLast: form.rememberLast !== false }
  };
}
function slug(name) {
  const s = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (s) return s.slice(0, 48);
  return 's-' + crypto.createHash('sha1').update(String(name)).digest('hex').slice(0, 8);
}
function uniqueId(reg, base) {
  let id = base;
  let n = 2;
  while (reg.scripts.some((s) => s.id === id)) { id = base + '-' + n; n += 1; }
  return id;
}
function commandForPath(p) {
  const ext = path.extname(p).toLowerCase();
  if (ext === '.ps1') return ['pwsh', '-NoProfile', '-NonInteractive', '-File', p];
  if (ext === '.py') return ['python', p];
  if (ext === '.sh') return ['bash', p];
  if (ext === '.cmd' || ext === '.bat') return ['cmd.exe', '/c', p];
  return [p];
}
function inferPowerShell(content) {
  const params = [];
  const seen = new Set();
  for (const line of content.split(String.fromCharCode(10))) {
    const idx = line.indexOf('$');
    if (idx < 0) continue;
    const lower = line.toLowerCase();
    let type = 'string';
    if (lower.includes('[switch]') || lower.includes('[bool]') || lower.includes('[boolean]')) type = 'switch';
    else if (lower.includes('[int]') || lower.includes('[int32]') || lower.includes('[long]') || lower.includes('[double]') || lower.includes('[float]')) type = 'number';
    else if (!lower.includes('[string]')) continue;
    let name = '';
    let i = idx + 1;
    while (i < line.length) {
      const ch = line[i];
      if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_') { name += ch; i += 1; }
      else break;
    }
    if (!name || seen.has(name)) continue;
    seen.add(name);
    let def;
    const eq = line.indexOf('=', i);
    if (eq >= 0) {
      let raw = line.slice(eq + 1).trim();
      const comma = raw.indexOf(',');
      if (comma >= 0) raw = raw.slice(0, comma);
      def = stripQuotes(raw);
      if (def === '') def = undefined;
    }
    if (type === 'switch') def = false;
    const required = lower.includes('mandatory=$true');
    params.push({ name, label: name, flag: '-' + name, type, ...(def !== undefined ? { default: def } : {}), ...(required ? { required: true } : {}), inferred: true });
  }
  return params;
}
function inferPython(content) {
  const params = [];
  const seen = new Set();
  const parts = content.split('add_argument(');
  for (let p = 1; p < parts.length; p += 1) {
    let args = parts[p];
    const end = args.indexOf(')');
    if (end >= 0) args = args.slice(0, end);
    const flagMatch = args.match(/-{1,2}[A-Za-z0-9_-]+/);
    if (!flagMatch) continue;
    const flag = flagMatch[0];
    const name = flag.replaceAll('-', '_').replace(/^_+/, '');
    if (seen.has(name)) continue;
    seen.add(name);
    let type = 'string';
    if (args.includes('store_true')) type = 'switch';
    else if (args.includes('type=int') || args.includes('type=float')) type = 'number';
    let values;
    const ci = args.indexOf('choices=[');
    if (ci >= 0) {
      const start = ci + 'choices=['.length;
      const endBracket = args.indexOf(']', start);
      if (endBracket > start) {
        values = args.slice(start, endBracket).split(',').map((x) => stripQuotes(x)).filter(Boolean);
        if (values.length) type = 'enum';
      }
    }
    let def;
    const di = args.indexOf('default=');
    if (di >= 0) {
      let raw = args.slice(di + 'default='.length);
      const comma = raw.indexOf(',');
      if (comma >= 0) raw = raw.slice(0, comma);
      def = stripQuotes(raw);
      if (def === '') def = undefined;
    }
    if (type === 'switch') def = false;
    const required = args.includes('required=True');
    params.push({ name, label: name, flag, type, ...(values ? { values } : {}), ...(def !== undefined ? { default: def } : {}), ...(required ? { required: true } : {}), inferred: true });
  }
  return params;
}
function inferShell(content) {
  const params = [];
  const marker = 'getopts ';
  let idx = content.indexOf(marker);
  while (idx >= 0) {
    let i = idx + marker.length;
    while (i < content.length && (content[i] === ' ' || content[i] === String.fromCharCode(9))) i += 1;
    const quote = content[i];
    if (quote !== String.fromCharCode(39) && quote !== String.fromCharCode(34)) { idx = content.indexOf(marker, idx + 1); continue; }
    i += 1;
    let spec = '';
    while (i < content.length && content[i] !== quote) { spec += content[i]; i += 1; }
    for (let s = 0; s < spec.length; s += 1) {
      const ch = spec[s];
      if (ch === ':') continue;
      const needsValue = spec[s + 1] === ':';
      params.push({ name: ch, label: ch, flag: '-' + ch, type: needsValue ? 'string' : 'switch', ...(needsValue ? { required: true } : { default: false }), inferred: true });
      if (needsValue) s += 1;
    }
    idx = content.indexOf(marker, i);
  }
  return params;
}
async function inferParams(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  let content = '';
  try {
    const st = await fsp.stat(filePath);
    if (st.size <= 1048576) content = await fsp.readFile(filePath, 'utf8');
  } catch {}
  if (ext === '.ps1') return inferPowerShell(content);
  if (ext === '.py') return inferPython(content);
  if (ext === '.sh') return inferShell(content);
  return [];
}
async function fileFingerprint(p) {
  try { const st = await fsp.stat(p); return { path: p, mtimeMs: st.mtimeMs, size: st.size }; } catch { return { path: p }; }
}
function normalizeParams(params) {
  if (!Array.isArray(params)) return [];
  return params.filter((p) => p && typeof p === 'object' && typeof p.name === 'string').map((p) => ({ ...p, name: p.name, label: p.label || p.name, type: p.type || 'string', inferred: !!p.inferred }));
}
async function collectWarnings(script, content) {
  const warnings = [];
  try { const st = await fsp.stat(script.cwd); if (!st.isDirectory()) warnings.push('cwd 不是目录'); } catch { warnings.push('cwd 不存在或不可读'); }
  if (script.file && script.file.path) { try { await fsp.stat(script.file.path); } catch { warnings.push('脚本文件不存在'); } }
  if (content && (content.includes('%TEMP%') || (content.includes('AppData') && content.includes('Temp')) || content.includes('$env:TEMP') || content.includes('/tmp/') || content.includes('mktemp'))) warnings.push('依赖临时路径，重开会话后可能失效');
  const parts = script.cwd.split(path.sep);
  if (parts.includes('.agh') && (parts.includes('sessions') || parts.includes('tmp'))) warnings.push('工作目录是临时的，建议换到项目目录');
  if (script.cwd.includes('AppData') && script.cwd.includes('Temp')) warnings.push('工作目录是临时的，建议换到项目目录');
  return warnings;
}
function validateValues(script, values) {
  const errors = [];
  for (const p of script.params || []) {
    const raw = values && Object.prototype.hasOwnProperty.call(values, p.name) ? values[p.name] : undefined;
    const v = raw === undefined ? p.default : raw;
    if ((v === undefined || v === null || v === '') && p.required) { errors.push({ name: p.name, message: '必填' }); continue; }
    if (v === undefined || v === null || v === '') continue;
    if (p.type === 'number') {
      const n = Number(v);
      if (!Number.isFinite(n)) errors.push({ name: p.name, message: '必须是数字' });
      else {
        if (p.integer && !Number.isInteger(n)) errors.push({ name: p.name, message: '必须是整数' });
        if (p.min !== undefined && n < Number(p.min)) errors.push({ name: p.name, message: '不能小于 ' + p.min });
        if (p.max !== undefined && n > Number(p.max)) errors.push({ name: p.name, message: '不能大于 ' + p.max });
      }
    }
    if (p.type === 'enum' && Array.isArray(p.values) && !p.values.map(String).includes(String(v))) errors.push({ name: p.name, message: '必须是可选值之一' });
    if (p.type === 'date') {
      const s = String(v);
      const sentinel = s === 'today' || s === 'now' || s === 'last';
      if (!sentinel && !isValidDate(s)) errors.push({ name: p.name, message: '日期格式必须是 YYYY-MM-DD' });
    }
  }
  return errors;
}
function buildArgv(script, values) {
  const argv = [...(script.command || [])];
  const positional = [];
  for (const p of script.params || []) {
    let v = values && Object.prototype.hasOwnProperty.call(values, p.name) ? values[p.name] : p.default;
    if (p.type === 'switch') {
      if (v === true || v === 'true' || v === 1 || v === '1' || v === 'on') argv.push(p.flag || ('-' + p.name));
      continue;
    }
    if (v === undefined || v === null || v === '') continue;
    if (v === 'today' || v === 'now') {
      if (v === 'today') v = new Date().toISOString().slice(0, 10);
      else v = new Date().toISOString();
    }
    if (p.flag) argv.push(p.flag, String(v));
    else positional.push({ position: Number.isFinite(p.position) ? p.position : 999, value: String(v) });
  }
  positional.sort((a, b) => a.position - b.position).forEach((x) => argv.push(x.value));
  return argv;
}
function makeDecoder(enc) {
  try { return new TextDecoder(enc, { fatal: false }); } catch { return new TextDecoder('utf-8', { fatal: false }); }
}
function isAscii(buf) {
  for (let i = 0; i < buf.length; i += 1) if (buf[i] >= 128) return false;
  return true;
}
function isIncompleteUtf8(buf) {
  let i = buf.length - 1;
  for (let n = 1; n <= Math.min(4, buf.length); n += 1) {
    const b = buf[buf.length - n];
    if ((b & 192) !== 128) {
      let need = 1;
      if ((b & 128) === 0) need = 1;
      else if ((b & 224) === 192) need = 2;
      else if ((b & 240) === 224) need = 3;
      else if ((b & 248) === 240) need = 4;
      else return false;
      return n < need;
    }
  }
  return false;
}
class AutoDecoder {
  constructor(encoding) {
    this.encoding = encoding || 'auto';
    this.buffer = Buffer.alloc(0);
    this.decoder = null;
    this.ended = false;
    if (this.encoding !== 'auto') this.decoder = makeDecoder(this.encoding);
  }
  write(chunk) {
    if (this.ended) return '';
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.decoder) return this.decoder.decode(buf, { stream: true });
    this.buffer = Buffer.concat([this.buffer, buf]);
    if (this.buffer.length === 0) return '';
    if (isAscii(this.buffer)) { const text = this.buffer.toString('utf8'); this.buffer = Buffer.alloc(0); return text; }
    if (isIncompleteUtf8(this.buffer)) return '';
    try {
      const strict = new TextDecoder('utf-8', { fatal: true });
      strict.decode(this.buffer);
      this.decoder = new TextDecoder('utf-8', { fatal: false });
      const text = this.decoder.decode(this.buffer, { stream: true });
      this.buffer = Buffer.alloc(0);
      return text;
    } catch {
      this.decoder = makeDecoder('gbk');
      const text = this.decoder.decode(this.buffer, { stream: true });
      this.buffer = Buffer.alloc(0);
      return text;
    }
  }
  end() {
    if (this.ended) return '';
    this.ended = true;
    let text = '';
    if (this.decoder) text = this.decoder.decode();
    else if (this.buffer.length) {
      try {
        const strict = new TextDecoder('utf-8', { fatal: true });
        strict.decode(this.buffer);
        text = this.buffer.toString('utf8');
      } catch { text = makeDecoder('gbk').decode(this.buffer); }
      this.buffer = Buffer.alloc(0);
    }
    return text;
  }
}
function closeStream(stream) {
  return new Promise((resolve) => { try { stream.end(resolve); } catch { resolve(); } });
}
function terminateChild(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { try { child.kill(); } catch {} }
    return;
  }
  try { child.kill('SIGTERM'); } catch {}
  setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000);
}
function mergedEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/KEY|PASSWORD|SECRET|TOKEN/i.test(k)) continue;
    if (k.startsWith('AGH_')) continue;
    if (v !== undefined) env[k] = v;
  }
  if (extra && typeof extra === 'object') {
    for (const [k, v] of Object.entries(extra)) if (typeof v === 'string') env[k] = v;
  }
  return env;
}
async function getRunIndex() {
  const raw = await readJson(path.join(RUNS_DIR, 'index.json'), []);
  return Array.isArray(raw) ? raw : [];
}
async function writeRunMeta(runId, meta) {
  const dir = path.join(RUNS_DIR, runId);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(path.join(dir, 'meta.json'), meta);
  const idx = await getRunIndex();
  const i = idx.findIndex((x) => x.runId === runId);
  if (i >= 0) idx[i] = meta; else idx.unshift(meta);
  idx.sort((a, b) => (b.queuedAt || 0) - (a.queuedAt || 0));
  idx.splice(200);
  await writeJsonAtomic(path.join(RUNS_DIR, 'index.json'), idx);
}
async function readRunMeta(runId) {
  return await readJson(path.join(RUNS_DIR, runId, 'meta.json'), null);
}
async function createRun(script, values, argv) {
  await ensureDirs();
  const runId = 'r-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const dir = path.join(RUNS_DIR, runId);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const meta = { runId, scriptId: script.id, scriptName: script.name, argv, cwd: script.cwd, status: 'running', reason: null, exitCode: null, signal: null, queuedAt: now, startedAt: now, endedAt: null, durationMs: null, bytes: { stdout: 0, stderr: 0 }, truncated: { stdout: false, stderr: false }, values: { ...(values || {}) } };
  await writeRunMeta(runId, meta);
  return { runId, dir, meta };
}
async function startRun(script, values) {
  const argv = buildArgv(script, values);
  const errors = validateValues(script, values);
  if (errors.length) return { error: 'invalid_params: ' + errors.map((e) => e.name + ' ' + e.message).join('; ') };
  if (!script.cwd || !path.isAbsolute(script.cwd)) return { error: 'bad_cwd: cwd 必须是绝对路径' };
  try { const st = await fsp.stat(script.cwd); if (!st.isDirectory()) return { error: 'bad_cwd: cwd 不是目录' }; } catch { return { error: 'bad_cwd: cwd 不存在或不可读' }; }
  const created = await createRun(script, values, argv);
  const runId = created.runId;
  const dir = created.dir;
  const meta = created.meta;
  const stdoutPath = path.join(dir, 'stdout.log');
  const stderrPath = path.join(dir, 'stderr.log');
  const outStream = createWriteStream(stdoutPath, { flags: 'a' });
  const errStream = createWriteStream(stderrPath, { flags: 'a' });
  outStream.on('error', () => {});
  errStream.on('error', () => {});
  const outDecoder = new AutoDecoder(script.encoding || 'auto');
  const errDecoder = new AutoDecoder(script.encoding || 'auto');
  let ended = false;
  let timer;
  let child;
  const finish = async (status, reason, exitCode, signal) => {
    if (ended) return;
    ended = true;
    if (timer) clearTimeout(timer);
    const outTail = outDecoder.end();
    if (outTail) outStream.write(outTail);
    const errTail = errDecoder.end();
    if (errTail) errStream.write(errTail);
    await closeStream(outStream);
    await closeStream(errStream);
    meta.status = status;
    meta.reason = reason || null;
    meta.exitCode = exitCode === undefined ? null : exitCode;
    meta.signal = signal === undefined ? null : signal;
    meta.endedAt = Date.now();
    meta.durationMs = meta.endedAt - (meta.startedAt || meta.queuedAt);
    await writeRunMeta(runId, meta);
    activeRuns.delete(runId);
  };
  try {
    child = spawn(argv[0], argv.slice(1), { cwd: script.cwd, env: mergedEnv(script.env), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    await finish('failed', 'spawn-error', null, null);
    return { runId, status: 'failed', error: String(e && e.message ? e.message : e) };
  }
  const timeoutMs = clamp(script.timeoutMs ?? 300000, 1000, 3600000);
  timer = setTimeout(() => {
    if (meta.status === 'running') {
      meta.status = 'killed';
      meta.reason = 'timeout';
      terminateChild(child);
    }
  }, timeoutMs);
  child.stdout.on('data', (chunk) => { const text = outDecoder.write(chunk); if (text) outStream.write(text); meta.bytes.stdout += chunk.length; });
  child.stderr.on('data', (chunk) => { const text = errDecoder.write(chunk); if (text) errStream.write(text); meta.bytes.stderr += chunk.length; });
  child.on('error', async () => { await finish('failed', 'spawn-error', null, null); });
  child.on('close', async (code, signal) => {
    const status = meta.status === 'running' ? 'exited' : meta.status;
    const reason = meta.status === 'running' ? null : meta.reason;
    await finish(status, reason, code, signal);
  });
  activeRuns.set(runId, { child, meta, finish });
  return { runId, status: 'running', argv, startedAt: meta.startedAt };
}
async function waitForRun(runId, maxWaitMs) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const meta = await readRunMeta(runId);
    if (meta && (meta.status === 'exited' || meta.status === 'killed' || meta.status === 'failed')) return meta;
    await new Promise((r) => setTimeout(r, 200));
  }
  return await readRunMeta(runId);
}
async function readTail(file, maxBytes) {
  try {
    const st = await fsp.stat(file);
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    await fh.close();
    return buf.toString('utf8');
  } catch { return ''; }
}
async function readRunText(runId, streamName, offset, maxBytes) {
  const dir = path.join(RUNS_DIR, runId);
  const meta = await readRunMeta(runId);
  if (!meta) return null;
  const s = streamName === 'stderr' ? 'stderr' : 'stdout';
  const file = path.join(dir, s + '.log');
  let size = 0;
  try { const st = await fsp.stat(file); size = st.size; } catch {}
  let off = Number(offset);
  if (!Number.isFinite(off) || off < 0) off = 0;
  if (off > size) off = size;
  const max = clamp(maxBytes ?? 65536, 1024, 65536);
  const len = Math.min(max, Math.max(0, size - off));
  let text = '';
  if (len > 0) {
    try {
      const fh = await fsp.open(file, 'r');
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, off);
      await fh.close();
      text = buf.toString('utf8');
    } catch {}
  }
  const nextOffset = off + len;
  return { text, nextOffset, eof: nextOffset >= size, truncated: !!meta.truncated?.[s], status: meta.status, exitCode: meta.exitCode ?? null, reason: meta.reason ?? null };
}
async function handleList(args) {
  const reg = await loadRegistry();
  if (reg.error) return textResult(reg.error, true);
  const tag = args.tag ? String(args.tag) : '';
  const visibility = args.visibility ? String(args.visibility) : '';
  const idx = await getRunIndex();
  const scripts = reg.scripts.filter((s) => s.visibility !== 'archived').filter((s) => !visibility || s.visibility === visibility).filter((s) => !tag || (Array.isArray(s.tags) && s.tags.includes(tag))).map((s) => {
    const last = idx.find((r) => r.scriptId === s.id);
    return { id: s.id, name: s.name, description: s.description || '', params: (s.params || []).map((p) => ({ name: p.name, type: p.type || 'string', required: !!p.required, default: p.default })), ...(last ? { lastRun: { status: last.status, endedAt: last.endedAt } } : {}) };
  });
  return jsonResult({ scripts });
}
async function handleDescribe(args) {
  const reg = await loadRegistry();
  if (reg.error) return textResult(reg.error, true);
  const s = reg.scripts.find((x) => x.id === args.scriptId && x.visibility !== 'archived');
  if (!s) return textResult('unknown_script: ' + args.scriptId, true);
  const { env, ...rest } = s;
  return jsonResult({ ...rest, ...(env ? { env: Object.keys(env) } : {}) });
}
async function handleAdd(args) {
  const settings = await loadSettings();
  if (!settings.enabled) return textResult('disabled: 插件已禁用', true);
  const reg = await loadRegistry();
  if (reg.error) return textResult(reg.error, true);
  const name = String(args.name || '').trim();
  if (!name) return textResult('invalid_script: name 必填', true);
  if (name.length > 40) return textResult('invalid_script: name 不能超过 40 字', true);
  const cwd = String(args.cwd || '');
  if (!path.isAbsolute(cwd)) return textResult('invalid_script: cwd 必须是绝对路径', true);
  let command;
  let file;
  let content = '';
  if (Array.isArray(args.argv) && args.argv.length > 0) {
    command = args.argv.map(String);
  } else if (args.path) {
    const p = String(args.path);
    if (!path.isAbsolute(p)) return textResult('invalid_script: path 必须是绝对路径', true);
    command = commandForPath(p);
    file = await fileFingerprint(p);
    try { const st = await fsp.stat(p); if (st.size <= 1048576) content = await fsp.readFile(p, 'utf8'); } catch {}
  } else {
    return textResult('invalid_script: path 与 argv 至少给一个', true);
  }
  let id;
  if (args.id) {
    id = String(args.id);
    if (!/^[a-z0-9][a-z0-9-]{0,48}$/.test(id)) return textResult('invalid_script: id 格式不合法', true);
    if (reg.scripts.some((s) => s.id === id)) return textResult('id_taken: ' + id, true);
  } else {
    id = uniqueId(reg, slug(name));
  }
  const params = Array.isArray(args.params) ? normalizeParams(args.params) : (file ? await inferParams(file.path) : []);
  const now = new Date().toISOString();
  const script = { id, name, description: args.description ? String(args.description) : '', source: 'agent', ...(file ? { file } : {}), command, cwd, encoding: args.encoding ? String(args.encoding) : 'auto', timeoutMs: 300000, tags: Array.isArray(args.tags) ? args.tags.map(String).slice(0, 8) : [], params, createdAt: now, updatedAt: now };
  const warnings = await collectWarnings(script, content);
  reg.scripts.push(script);
  reg.revision = (reg.revision || 0) + 1;
  await saveRegistry(reg);
  return jsonResult({ id, name, warnings });
}
async function handleUpdate(args) {
  const settings = await loadSettings();
  if (!settings.enabled) return textResult('disabled: 插件已禁用', true);
  const reg = await loadRegistry();
  if (reg.error) return textResult(reg.error, true);
  const script = reg.scripts.find((s) => s.id === args.scriptId);
  if (!script) return textResult('unknown_script: ' + args.scriptId, true);
  if (args.name !== undefined) { const name = String(args.name).trim(); if (!name || name.length > 40) return textResult('invalid_script: name 不合法', true); script.name = name; }
  if (args.description !== undefined) script.description = String(args.description);
  if (args.params !== undefined) script.params = normalizeParams(args.params);
  if (args.encoding !== undefined) script.encoding = String(args.encoding);
  if (args.timeoutMs !== undefined) script.timeoutMs = clamp(args.timeoutMs, 1000, 3600000);
  if (args.tags !== undefined) script.tags = Array.isArray(args.tags) ? args.tags.map(String).slice(0, 8) : [];
  if (args.visibility !== undefined) {
    const v = String(args.visibility);
    if (v !== 'normal' && v !== 'agent-only' && v !== 'archived') return textResult('invalid_script: visibility 不合法', true);
    script.visibility = v;
    if (v === 'archived') script.archivedAt = new Date().toISOString();
    else delete script.archivedAt;
  }
  if (args.path !== undefined) {
    const p = String(args.path);
    if (!path.isAbsolute(p)) return textResult('invalid_script: path 必须是绝对路径', true);
    script.command = commandForPath(p);
    script.file = await fileFingerprint(p);
  }
  if (args.argv !== undefined) {
    if (!Array.isArray(args.argv) || args.argv.length === 0) return textResult('invalid_script: argv 必须是非空数组', true);
    script.command = args.argv.map(String);
  }
  if (args.cwd !== undefined) {
    const cwd = String(args.cwd);
    if (!path.isAbsolute(cwd)) return textResult('invalid_script: cwd 必须是绝对路径', true);
    script.cwd = cwd;
  }
  script.updatedAt = new Date().toISOString();
  reg.revision = (reg.revision || 0) + 1;
  await saveRegistry(reg);
  const { env, ...rest } = script;
  return jsonResult({ revision: reg.revision, script: { ...rest, ...(env ? { env: Object.keys(env) } : {}) } });
}
async function handleRun(args) {
  const settings = await loadSettings();
  if (!settings.enabled) return textResult('disabled: 插件已禁用', true);
  const reg = await loadRegistry();
  if (reg.error) return textResult(reg.error, true);
  const script = reg.scripts.find((s) => s.id === args.scriptId && s.visibility !== 'archived');
  if (!script) return textResult('unknown_script: ' + args.scriptId, true);
  const result = await startRun(script, args.values || {});
  if (result.error) {
    if (result.runId) return jsonResult({ runId: result.runId, status: 'failed', error: result.error }, true);
    return textResult(result.error, true);
  }
  if (args.wait) {
    const meta = await waitForRun(result.runId, 120000);
    const maxBytes = clamp(args.maxBytes ?? 4096, 1024, 65536);
    const tail = await readTail(path.join(RUNS_DIR, result.runId, 'stdout.log'), maxBytes);
    return jsonResult({ runId: result.runId, status: meta ? meta.status : 'unknown', exitCode: meta ? meta.exitCode : null, tail });
  }
  return jsonResult({ runId: result.runId, status: 'running', startedAt: result.startedAt });
}
async function handleRead(args) {
  const runId = String(args.runId || '');
  const data = await readRunText(runId, args.stream || 'stdout', args.offset, args.maxBytes);
  if (!data) return textResult('unknown_run: ' + runId, true);
  return jsonResult(data);
}

const TOOLS = [
  { name: 'script_list', description: '列出本机脚本库中的脚本摘要，不返回完整 manifest。', parameters: toolListParams, meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }, execute: (args = {}) => safe(() => handleList(args)) },
  { name: 'script_describe', description: '返回指定脚本的完整 manifest，env 只给键名。', parameters: toolDescribeParams, meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }, execute: (args = {}) => safe(() => handleDescribe(args)) },
  { name: 'script_add', description: '把本机脚本加入脚本库，按扩展名补解释器并推断参数。', parameters: toolAddParams, meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false }, execute: (args = {}) => safe(() => handleAdd(args)) },
  { name: 'script_update', description: '更新脚本库条目的名称、参数、编码、超时、标签、可见性或命令来源。', parameters: toolUpdateParams, meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false }, execute: (args = {}) => safe(() => handleUpdate(args)) },
  { name: 'script_run', description: '按 scriptId 和参数值启动脚本，默认立即返回 runId。', parameters: toolRunParams, meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: true }, execute: (args = {}) => safe(() => handleRun(args)) },
  { name: 'script_read', description: '按字节偏移分页读取一次运行的 stdout 或 stderr。', parameters: toolReadParams, meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }, execute: (args = {}) => safe(() => handleRead(args)) }
];

export const main = {
  name: PLUGIN,
  apply(ctx) {
    for (const tool of TOOLS) ctx.tools.register(tool);
  }
};

function aghToolResult(value) {
  if (value && typeof value === 'object' && Array.isArray(value.content)) {
    const blocks = value.content.filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    if (blocks.length === value.content.length && blocks.length > 0) {
      const result = { content: blocks.map((block) => ({ type: 'text', text: block.text })) }
      if (value.isError === true || value.ok === false) result.isError = true
      return result
    }
  }
  const text = typeof value === 'string' ? value : value && typeof value === 'object' && typeof value.text === 'string' ? value.text : value == null ? '' : JSON.stringify(value)
  const failed = !String(text).trim() || (value && typeof value === 'object' && (value.ok === false || value.isError === true))
  return { content: [{ type: 'text', text: String(text || 'tool returned no text') }], ...(failed ? { isError: true } : {}) }
}
function aghCompleteExecute(run) {
  if (typeof run !== 'function' || run.aghToolResult === true) return run
  async function wrapped(args, ctx) {
    try {
      return aghToolResult(await run.call(this, args, ctx))
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      return { content: [{ type: 'text', text: text || 'tool failed' }], isError: true }
    }
  }
  wrapped.aghToolResult = true
  return wrapped
}
function aghCompleteSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const Kind = Symbol.for('TypeBox.Kind')
  if (typeof schema[Kind] === 'string') return schema
  const kind = { object: 'Object', string: 'String', boolean: 'Boolean', number: 'Number', integer: 'Integer', array: 'Array', null: 'Null' }[schema.type]
  if (!kind) return schema
  const next = { ...schema, [Kind]: kind }
  if (kind === 'Object' && next.properties && typeof next.properties === 'object') {
    next.properties = Object.fromEntries(Object.entries(next.properties).map(([key, value]) => [key, aghCompleteSchema(value)]))
  }
  if (kind === 'Array' && next.items && typeof next.items === 'object') next.items = aghCompleteSchema(next.items)
  return next
}
function aghCompleteToolMeta(tool) {
  if (!tool || typeof tool !== 'object') return tool
  const meta = { ...(tool.meta && typeof tool.meta === 'object' ? tool.meta : {}) }
  if (typeof meta.isReadOnly !== 'boolean') meta.isReadOnly = false
  if (typeof meta.isDestructive !== 'boolean') meta.isDestructive = meta.isReadOnly !== true
  if (meta.isReadOnly === true) meta.isDestructive = false
  if (typeof meta.isConcurrencySafe !== 'boolean') meta.isConcurrencySafe = meta.isReadOnly === true && meta.isDestructive === false
  if (typeof meta.isOpenWorld !== 'boolean') meta.isOpenWorld = false
  if (meta.replay !== 'safe' && meta.replay !== 'never' && meta.replay !== 'idempotent') meta.replay = meta.isReadOnly === true ? 'safe' : 'never'
  if (meta.replay === 'safe' && meta.isReadOnly !== true) meta.replay = 'never'
  const parameters = aghCompleteSchema(tool.parameters)
  const inputSchema = aghCompleteSchema(tool.inputSchema)
  const execute = aghCompleteExecute(tool.execute)
  const handler = aghCompleteExecute(tool.handler)
  return { ...tool, meta, ...(parameters ? { parameters } : {}), ...(inputSchema ? { inputSchema } : {}), ...(execute ? { execute } : {}), ...(handler ? { handler } : {}) }
}
function aghArmToolContext(ctx) {
  if (!ctx?.tools || typeof ctx.tools.register !== 'function') return ctx
  const register = ctx.tools.register.bind(ctx.tools)
  return { ...ctx, tools: { ...ctx.tools, register(tool) { return register(aghCompleteToolMeta(tool)) } } }
}
{
  const plugin = main
  const call = typeof plugin === 'function' ? plugin : plugin && plugin.apply
  if (typeof call === 'function' && call.aghToolMeta !== true) {
    function wrapped(ctx) { return call.call(this, aghArmToolContext(ctx)) }
    wrapped.aghToolMeta = true
    if (typeof plugin === 'function') Object.defineProperty(plugin, 'apply', { value: wrapped, configurable: true, writable: true })
    else plugin.apply = wrapped
  }
}
