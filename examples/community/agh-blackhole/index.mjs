/**
 * 黑洞 · 压缩即归档（AGH 社区包）。
 *
 * 只迁「能带走」的部分：原文块仓 + 折叠索引卡检索 + 冷库取回 + 状态台账。
 * 自动压缩那一段依赖宿主自己的压缩引擎闸口，社区包碰不到，故不在本包里假装实现；
 * 本包只做「原文一定还在」这件事：压进来、找得到、取得回。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const name = 'agh-blackhole';

export const inject = ['tools'];

/* ------------------------------------------------------------------ *
 * 基础：hash / 时间 / 路径
 * ------------------------------------------------------------------ */

const sha256 = (text) => crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');

const dayStamp = (date) => new Date(date).toISOString().slice(0, 10).replace(/-/g, '');

const firstLine = (text) => {
  const s = String(text ?? '').replace(/\r\n/g, '\n');
  return (s.split('\n').find((x) => x.trim()) ?? '').trim().slice(0, 80);
};

/* ------------------------------------------------------------------ *
 * 块仓：原文逐字落盘（compress / restore / search 都走它）
 * ------------------------------------------------------------------ */

const BLOCK_ID_PREFIX = 'bhb';
const DEFAULT_READ_LIMIT = 30000;
const DEFAULT_SUMMARY_CHARS = 256;
const ID_RE = /^[A-Za-z0-9_-]{4,80}$/;

class BlockStoreError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'BlockStoreError';
    this.code = code;
    this.detail = detail;
  }
}

const splitTags = (tags) => {
  const list = Array.isArray(tags) ? tags : String(tags ?? '').split(/[,，\s]+/);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const tag = String(raw ?? '').trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
};

const tokenize = (query) =>
  String(query ?? '')
    .toLowerCase()
    .split(/[\s,，、;；]+/)
    .map((t) => t.trim())
    .filter(Boolean);

/** 抽取式摘要：取前若干句，够用就好，不花模型。 */
const extractiveSummary = (text, maxChars = DEFAULT_SUMMARY_CHARS) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  const cut = flat.slice(0, maxChars);
  const stop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('.'), cut.lastIndexOf('！'), cut.lastIndexOf('\n'));
  return stop > maxChars * 0.5 ? cut.slice(0, stop + 1) : `${cut}…`;
};

const snippetOf = (text, tokens, width = 120) => {
  const s = String(text ?? '');
  const lower = s.toLowerCase();
  for (const token of tokens) {
    const at = lower.indexOf(token);
    if (at >= 0) {
      const start = Math.max(0, at - Math.floor(width / 3));
      return s.slice(start, start + width);
    }
  }
  return s.slice(0, width);
};

class BlockStore {
  constructor({ stateRoot, blocksRoot, now = () => new Date() } = {}) {
    const root = blocksRoot || (stateRoot ? path.join(stateRoot, 'blocks') : '');
    if (!root) throw new BlockStoreError('E_NO_ROOT', 'BlockStore 需要 stateRoot 或 blocksRoot');
    this.root = root;
    this.now = now;
  }

  get indexPath() {
    return path.join(this.root, 'index.jsonl');
  }

  ensure() {
    fs.mkdirSync(this.root, { recursive: true });
  }

  fileFor(id) {
    if (!ID_RE.test(String(id ?? ''))) {
      throw new BlockStoreError('E_BAD_ID', `不是合法的块 id：${id}`);
    }
    return path.join(this.root, `${id}.md`);
  }

  metaFor(id) {
    return path.join(this.root, `${id}.json`);
  }

  put({ content, title = '', summary = '', source = '', tags = [], maxSummaryChars = DEFAULT_SUMMARY_CHARS } = {}) {
    const text = String(content ?? '');
    if (!text.trim()) throw new BlockStoreError('E_EMPTY', 'content 为空，没什么可压的');
    this.ensure();

    const hash = sha256(text);
    const created = this.now();
    const id = `${BLOCK_ID_PREFIX}_${dayStamp(created)}_${hash.slice(0, 8)}`;
    const file = this.fileFor(id);

    if (fs.existsSync(file) && fs.existsSync(this.metaFor(id))) {
      const meta = this.readMeta(id);
      return { ...meta, deduped: true };
    }

    const effectiveSummary = String(summary ?? '').trim() || extractiveSummary(text, maxSummaryChars);
    const meta = {
      id,
      title: String(title ?? '').trim() || firstLine(text),
      summary: effectiveSummary,
      bytes: Buffer.byteLength(text, 'utf8'),
      chars: text.length,
      hash,
      source: String(source ?? '').trim(),
      tags: splitTags(tags),
      createdAt: created.toISOString(),
      path: file,
    };

    fs.writeFileSync(file, text, 'utf8');
    fs.writeFileSync(this.metaFor(id), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    fs.appendFileSync(this.indexPath, `${JSON.stringify(meta)}\n`, 'utf8');
    return { ...meta, deduped: false };
  }

  readMeta(id) {
    this.fileFor(id);
    const file = this.metaFor(id);
    if (!fs.existsSync(file)) {
      throw new BlockStoreError('E_NOT_FOUND', `没有这个块：${id}`, { id });
    }
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new BlockStoreError('E_BAD_META', `块的元数据损坏：${id}`, {
        id,
        cause: String(error?.message ?? error),
      });
    }
  }

  read(id, { offset = 0, limit = DEFAULT_READ_LIMIT } = {}) {
    this.readMeta(id);
    const file = this.fileFor(id);
    const text = fs.readFileSync(file, 'utf8');
    const start = Math.max(0, Number(offset) || 0);
    const size = Math.max(1, Number(limit) || DEFAULT_READ_LIMIT);
    return {
      id,
      text: text.slice(start, start + size),
      offset: start,
      limit: size,
      chars: text.length,
      truncated: start + size < text.length,
    };
  }

  readIndex() {
    if (!fs.existsSync(this.indexPath)) return { rows: [], broken: 0 };
    const rows = [];
    let broken = 0;
    for (const line of fs.readFileSync(this.indexPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        broken += 1;
      }
    }
    return { rows, broken };
  }

  search(query, { limit = 8, full = false, source = '' } = {}) {
    const tokens = tokenize(query);
    if (!tokens.length) throw new BlockStoreError('E_EMPTY_QUERY', 'query 为空');
    const { rows } = this.readIndex();
    const hits = [];
    for (const row of rows) {
      if (source && row.source !== source) continue;
      const title = String(row.title ?? '');
      const summary = String(row.summary ?? '');
      const tags = Array.isArray(row.tags) ? row.tags.join(' ') : '';
      let score = 0;
      for (const token of tokens) {
        if (title.includes(token)) score += 3;
        if (summary.includes(token)) score += 2;
        if (tags.includes(token)) score += 1;
      }
      let bodyHit = false;
      if (full && score === 0) {
        try {
          const text = fs.readFileSync(this.fileFor(row.id), 'utf8');
          bodyHit = tokens.some((token) => text.includes(token));
          if (bodyHit) score = 1;
        } catch {
          /* 原文丢了不影响其余结果 */
        }
      }
      if (score > 0) hits.push({ ...row, score, snippet: snippetOf(summary, tokens), bodyHit });
    }
    hits.sort((a, b) => b.score - a.score || String(b.createdAt).localeCompare(String(a.createdAt)));
    return hits.slice(0, Math.max(1, Number(limit) || 8));
  }

  status() {
    const { rows, broken } = this.readIndex();
    let bytes = 0;
    let missing = 0;
    for (const row of rows) {
      try {
        bytes += fs.statSync(this.fileFor(row.id)).size;
      } catch {
        missing += 1;
      }
    }
    const recent = [...rows].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 5);
    return { root: this.root, blocks: rows.length, bytes, missing, brokenIndexLines: broken, recent };
  }
}

/* ------------------------------------------------------------------ *
 * 索引卡：折叠归档生成的 index.jsonl 检索入口
 * ------------------------------------------------------------------ */

const CJK_RE = /[\u4e00-\u9fff]/;

const cardTokens = (query) => {
  const base = String(query ?? '')
    .toLowerCase()
    .split(/[\s,，、;；]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const out = new Set(base);
  // 中文长词补二元组：整词匹配不上时还能按字面相邻命中。
  for (const token of base) {
    if (!CJK_RE.test(token) || token.length < 3) continue;
    for (let i = 0; i + 1 < token.length; i += 1) out.add(token.slice(i, i + 2));
  }
  return [...out];
};

const indexPathOf = (archiveRoot) => path.join(archiveRoot, 'index.jsonl');

const readCards = (archiveRoot) => {
  const file = indexPathOf(archiveRoot);
  const rows = [];
  let broken = 0;
  if (!fs.existsSync(file)) return { rows, broken, file };
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      broken += 1;
    }
  }
  return { rows, broken, file };
};

const searchCards = ({ archiveRoot, query, limit = 8, includeNoise = false } = {}) => {
  if (!archiveRoot) {
    return { ok: false, code: 'E_NO_ARCHIVE_ROOT', message: '未配置归档目录，无法检索索引卡。' };
  }
  const tokens = cardTokens(query);
  if (!tokens.length) {
    return { ok: false, code: 'E_EMPTY_QUERY', message: 'query 为空' };
  }
  const { rows, broken, file } = readCards(archiveRoot);
  const cap = Math.min(20, Math.max(1, Number(limit) || 8));
  const hits = [];
  const nowMs = Date.now();
  for (const row of rows) {
    if (!includeNoise && String(row.tier ?? '') === 'noise') continue;
    const title = String(row.title ?? '');
    const tags = Array.isArray(row.tags) ? row.tags.join(' ') : String(row.tags ?? '');
    const decision = String(row.decision ?? '');
    const summary = String(row.summary ?? '');
    const srcPath = String(row.path ?? row.src ?? '');
    let score = 0;
    for (const token of tokens) {
      if (title.toLowerCase().includes(token)) score += 6;
      if (tags.toLowerCase().includes(token)) score += 3;
      if (decision.toLowerCase().includes(token)) score += 2;
      if (summary.toLowerCase().includes(token)) score += 2;
      if (srcPath.toLowerCase().includes(token)) score += 1;
    }
    if (score === 0) continue;
    // 近期略加分：同样相关时先给新鲜的那段。
    const ts = Date.parse(String(row.at ?? row.createdAt ?? ''));
    if (Number.isFinite(ts)) {
      const days = Math.max(0, (nowMs - ts) / 86400000);
      score += Math.max(0, 1.5 - days * 0.02);
    }
    hits.push({
      session: row.session ?? null,
      day: row.day ?? null,
      seqFrom: row.seqFrom ?? row.from ?? null,
      seqTo: row.seqTo ?? row.to ?? null,
      title,
      summary,
      src: srcPath,
      score: Number(score.toFixed(3)),
    });
  }
  hits.sort((a, b) => b.score - a.score);
  return {
    ok: true,
    index: file,
    brokenIndexLines: broken,
    count: Math.min(hits.length, cap),
    hits: hits.slice(0, cap),
  };
};

/* ------------------------------------------------------------------ *
 * 冷库：按「会话 + seq 区间」取回原文
 * ------------------------------------------------------------------ */

const DEFAULT_COLD_STORE = path.join('coldstore', 'billion-context');

class ColdStoreError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'ColdStoreError';
    this.code = code;
    this.detail = detail;
  }
}

class ColdStore {
  constructor({ root } = {}) {
    if (!root) throw new ColdStoreError('E_NO_ROOT', 'ColdStore 需要 root');
    this.root = root;
  }

  get sessionsDir() {
    return path.join(this.root, 'sessions');
  }

  sessions() {
    if (!fs.existsSync(this.sessionsDir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(this.sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(this.sessionsDir, entry.name);
      let segments = 0;
      let bytes = 0;
      let last = null;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const item of entries) {
        if (!item.isFile() || !item.name.endsWith('.json')) continue;
        segments += 1;
        const full = path.join(dir, item.name);
        try {
          bytes += fs.statSync(full).size;
        } catch {
          /* 统计不到就跳过 */
        }
        if (!last || item.name > last) last = item.name;
      }
      out.push({ session: entry.name, segments, bytes, last: last?.replace(/\.json$/, '') ?? null });
    }
    out.sort((a, b) => String(b.last ?? '').localeCompare(String(a.last ?? '')));
    return out;
  }

  resolveSession(input) {
    const key = String(input ?? '').trim();
    if (!key) throw new ColdStoreError('E_BAD_SESSION', 'session 不能为空');
    if (!fs.existsSync(this.sessionsDir)) {
      throw new ColdStoreError('E_NOT_FOUND', `冷库里还没有任何会话：${this.root}`);
    }
    const names = fs
      .readdirSync(this.sessionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    const exact = names.find((n) => n === key);
    if (exact) return exact;
    const prefixed = names.filter((n) => n.startsWith(key));
    if (prefixed.length === 1) return prefixed[0];
    if (prefixed.length > 1) {
      throw new ColdStoreError('E_AMBIGUOUS', `会话前缀 ${key} 匹配到多个：${prefixed.slice(0, 5).join(', ')}`, {
        matches: prefixed,
      });
    }
    throw new ColdStoreError('E_NOT_FOUND', `冷库里没有会话 ${key}`);
  }

  readSpan({ session, from = 0, to, maxChars } = {}) {
    const name = this.resolveSession(session);
    const start = Math.max(0, Math.trunc(Number(from) || 0));
    const end = Math.max(start, Math.trunc(Number(to ?? start) || start));
    const dir = path.join(this.sessionsDir, name);
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      throw new ColdStoreError('E_READ_FAILED', `读冷库目录失败：${error?.message ?? error}`, { session: name });
    }
    const segments = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort();
    const parts = [];
    let bytes = 0;
    for (const fileName of segments) {
      const full = path.join(dir, fileName);
      let segment;
      try {
        segment = JSON.parse(fs.readFileSync(full, 'utf8'));
      } catch (error) {
        throw new ColdStoreError('E_CORRUPT', `冷库分段损坏：${fileName}`, { session: name, file: fileName });
      }
      const seqFrom = Number(segment.from ?? segment.seqFrom ?? 0);
      const seqTo = Number(segment.to ?? segment.seqTo ?? seqFrom);
      if (seqTo < start || seqFrom > end) continue;
      const text = String(segment.text ?? '');
      const digest = String(segment.sha256 ?? segment.digest ?? '');
      if (digest && sha256(text) !== digest) {
        throw new ColdStoreError('E_CORRUPT', `冷库分段校验失败：${fileName}`, { session: name, file: fileName });
      }
      bytes += Buffer.byteLength(text, 'utf8');
      parts.push({ from: seqFrom, to: seqTo, text });
    }
    if (!parts.length) {
      throw new ColdStoreError('E_NOT_FOUND', `冷库里没有会话 ${name} 的 seq ${start}-${end} 段`);
    }
    parts.sort((a, b) => a.from - b.from);
    let text = parts.map((p) => p.text).join('\n');
    let truncated = false;
    const cap = Number(maxChars);
    if (Number.isFinite(cap) && cap > 0 && text.length > cap) {
      text = text.slice(0, Math.trunc(cap));
      truncated = true;
    }
    return {
      session: name,
      from: start,
      to: end,
      segments: parts.length,
      bytes,
      digest: sha256(text),
      truncated,
      text,
    };
  }
}

/* ------------------------------------------------------------------ *
 * 台账：events.jsonl 与归档件统计
 * ------------------------------------------------------------------ */

const EVENT_TYPE = {
  ARCHIVED: 'compact.archived',
  SKIPPED: 'compact.skipped',
  FAILED: 'archive.failed',
  RECALL_HIT: 'recall.hit',
};

const eventsPathOf = (stateRoot) => path.join(stateRoot, 'state', 'events.jsonl');

const readEvents = (stateRoot) => {
  const file = eventsPathOf(stateRoot);
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
};

const appendEvent = (stateRoot, event) => {
  const file = eventsPathOf(stateRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`, 'utf8');
};

const compactionStats = (config) => {
  const stateRoot = config.stateRoot;
  if (!stateRoot) return null;
  const counts = { archived: 0, skipped: 0, failed: 0 };
  let lastArchivedAt = null;
  for (const event of readEvents(stateRoot)) {
    const type = event?.type;
    if (type === EVENT_TYPE.ARCHIVED) {
      counts.archived += 1;
      if (event.ts) lastArchivedAt = event.ts;
    } else if (type === EVENT_TYPE.SKIPPED) {
      counts.skipped += 1;
    } else if (type === EVENT_TYPE.FAILED) {
      counts.failed += 1;
    }
  }

  let archiveFiles = 0;
  let archiveBytes = 0;
  const root = config.archiveRoot;
  if (root && fs.existsSync(root)) {
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && entry.name.endsWith('.md') && !entry.name.endsWith('.abandoned')) {
          archiveFiles += 1;
          try {
            archiveBytes += fs.statSync(full).size;
          } catch {
            /* 单个文件读不到就跳过 */
          }
        }
      }
    }
  }

  return { ...counts, lastArchivedAt, archiveFiles, archiveBytes, events: eventsPathOf(stateRoot) };
};

/* ------------------------------------------------------------------ *
 * 配置解析：插件配置优先，其次环境变量，最后是默认值
 * ------------------------------------------------------------------ */

const pick = (config, key, envKey, fallback) => {
  const value = config?.[key];
  if (value != null && value !== '') return value;
  const env = envKey ? process.env[envKey] : undefined;
  if (env != null && env !== '') return env;
  return fallback;
};

const resolveConfig = (config = {}) => {
  const stateRoot = pick(config, 'stateRoot', 'AGH_BLACKHOLE_STATE_ROOT', path.join(process.cwd(), '.agh-blackhole'));
  const archiveRoot = pick(config, 'archiveRoot', 'AGH_BLACKHOLE_ARCHIVE_ROOT', path.join(stateRoot, 'archive'));
  return {
    stateRoot,
    archiveRoot,
    blocksRoot: pick(config, 'blocksRoot', 'AGH_BLACKHOLE_BLOCKS_ROOT', path.join(stateRoot, 'blocks')),
    coldStoreRoot: pick(config, 'coldStoreRoot', 'AGH_BLACKHOLE_COLDSTORE_ROOT', ''),
    toolPrefix: config.toolPrefix == null ? 'bh' : String(config.toolPrefix),
  };
};

/* ------------------------------------------------------------------ *
 * 工具结果壳：AGH 只认 content[{type:'text'}]，失败加 isError
 * ------------------------------------------------------------------ */

const ok = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});

const fail = (error) => {
  const code =
    error instanceof BlockStoreError || error instanceof ColdStoreError
      ? error.code
      : 'E_INTERNAL';
  const body = { ok: false, code, message: String(error?.message ?? error) };
  if (error?.detail) body.detail = error.detail;
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], isError: true };
};

/* ------------------------------------------------------------------ *
 * 工具定义
 * ------------------------------------------------------------------ */

const makeTools = (config) => {
  const cfg = resolveConfig(config);
  const store = new BlockStore({ stateRoot: cfg.stateRoot, blocksRoot: cfg.blocksRoot });
  const prefix = cfg.toolPrefix;
  const toolName = (base) => (prefix ? `${prefix}_${base}` : base);

  return [
    {
      name: toolName('compress'),
      description:
        '把一段原文压成摘要：原文逐字存到本地块仓，返回块 id 与摘要，之后可 restore 取回。不依赖外部服务。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要压缩的原文' },
          title: { type: 'string', description: '给这块起的名字（默认取首行）' },
          summary: { type: 'string', description: '可选：你自己写好的摘要；不传则用抽取式摘要' },
          source: { type: 'string', description: '来源标记（会话 id / 文件名）' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签，便于以后筛' },
        },
        required: ['content'],
      },
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
      },
      timeoutMs: 20000,
      async execute(args = {}) {
        try {
          const meta = store.put({
            content: args.content,
            title: args.title,
            summary: args.summary,
            source: args.source,
            tags: args.tags,
          });
          return ok({ ok: true, ...meta });
        } catch (error) {
          return fail(error);
        }
      },
    },
    {
      name: toolName('restore'),
      description: '按块 id 取回原文（可分段）。块不存在时返回 E_NOT_FOUND，不抛异常。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '块 id（bhb_YYYYMMDD_xxxxxxxx）' },
          offset: { type: 'number', description: '从第几个字符开始（默认 0）' },
          limit: { type: 'number', description: `一次最多取多少字符（默认 ${DEFAULT_READ_LIMIT}）` },
        },
        required: ['id'],
      },
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      timeoutMs: 20000,
      async execute(args = {}) {
        try {
          return ok({ ok: true, ...store.read(args.id, { offset: args.offset, limit: args.limit }) });
        } catch (error) {
          return fail(error);
        }
      },
    },
    {
      name: toolName('search'),
      description:
        '在本地块库里按关键词搜（标题/摘要/标签计分；full=true 时再扫原文）。返回命中的块 id 与片段。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词，空格分隔多个' },
          limit: { type: 'number', description: '最多几条（默认 8）' },
          full: { type: 'boolean', description: '命中不足时是否扫原文（慢一些）' },
          source: { type: 'string', description: '只看某个来源' },
        },
        required: ['query'],
      },
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      timeoutMs: 30000,
      async execute(args = {}) {
        try {
          const hits = store.search(args.query, { limit: args.limit, full: Boolean(args.full), source: args.source });
          return ok({ ok: true, count: hits.length, hits });
        } catch (error) {
          return fail(error);
        }
      },
    },
    {
      name: toolName('cards_search'),
      description:
        '在折叠索引卡里按相关性找历史内容（标题/标签/决策/摘要/路径加权，近期略加分），返回卡片摘要与原文路径；要细节再用 read 读 src。默认不搜运行时快照段。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词，空格分隔多个；中文长词会自动补二元组' },
          limit: { type: 'number', description: '最多几条（默认 8，上限 20）' },
          includeNoise: { type: 'boolean', description: '是否连 tier=noise 的运行时快照段一起搜（默认 false）' },
        },
        required: ['query'],
      },
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      timeoutMs: 15000,
      async execute(args = {}) {
        try {
          return ok(
            searchCards({
              archiveRoot: cfg.archiveRoot,
              query: args.query,
              limit: args.limit,
              includeNoise: Boolean(args.includeNoise),
            })
          );
        } catch (error) {
          return fail(error);
        }
      },
    },
    {
      name: toolName('restore_span'),
      description:
        '从冷库按「会话 + seq 区间」取回原文。每片解压后校验 sha256，对不上报 E_CORRUPT。不传 session 时列出冷库里有哪些会话。',
      parameters: {
        type: 'object',
        properties: {
          session: { type: 'string', description: '会话 id 或唯一前缀；省略则列会话清单' },
          from: { type: 'number', description: '起始 seq（含）' },
          to: { type: 'number', description: '结束 seq（含，默认等于 from）' },
          maxChars: { type: 'number', description: '最多返回多少字符（默认不限；给值时可能截断，truncated=true）' },
          query: { type: 'string', description: '可选：这次召回是为了回答什么（写进召回事件，便于评测归因）' },
          caller: { type: 'string', description: '可选：调用方名字' },
        },
        required: [],
      },
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      timeoutMs: 30000,
      async execute(args = {}) {
        try {
          const root = cfg.coldStoreRoot;
          if (!root) {
            return ok({
              ok: false,
              code: 'E_NO_COLDSTORE',
              message: '未配置冷库目录（coldStoreRoot），无法取回分段原文。',
            });
          }
          const cold = new ColdStore({ root });
          if (!args.session) {
            const sessions = cold.sessions();
            return ok({ ok: true, root: cold.root, count: sessions.length, sessions });
          }
          const startedAt = Date.now();
          const span = cold.readSpan(args);
          const latencyMs = Date.now() - startedAt;
          try {
            appendEvent(cfg.stateRoot, {
              type: EVENT_TYPE.RECALL_HIT,
              subject: `召回 ${span.session} ${span.from}-${span.to}`,
              payload: {
                session: span.session,
                seqFrom: span.from,
                seqTo: span.to,
                query: args.query ?? '',
                caller: args.caller ?? '',
                bytes: span.bytes,
                digest: span.digest,
                latencyMs,
                truncated: span.truncated,
              },
            });
          } catch {
            /* 事件写不进不影响召回结果 */
          }
          return ok({ ok: true, latencyMs, ...span });
        } catch (error) {
          return fail(error);
        }
      },
    },
    {
      name: toolName('status'),
      description:
        '黑洞现状：块仓（块数/占用/丢没丢原文/坏索引）+ 压缩台账（归档/跳过/失败次数、最近归档时间、归档件份数与占用）。只读。',
      parameters: { type: 'object', properties: {} },
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      timeoutMs: 15000,
      async execute() {
        try {
          return ok({
            ok: true,
            ...store.status(),
            roots: { stateRoot: cfg.stateRoot, blocksRoot: cfg.blocksRoot, archiveRoot: cfg.archiveRoot },
            compaction: compactionStats(cfg),
          });
        } catch (error) {
          return fail(error);
        }
      },
    },
  ];
};

/* ------------------------------------------------------------------ *
 * 插件出口
 * ------------------------------------------------------------------ */

export const main = {
  name: 'blackhole',
  apply(ctx, config = {}) {
    if (!ctx?.tools?.register) {
      ctx?.logger?.warn?.('blackhole: tools 服务不在，跳过工具注册');
      return;
    }
    const tools = makeTools(config);
    for (const tool of tools) {
      try {
        ctx.tools.register(tool);
      } catch (error) {
        ctx?.logger?.warn?.(`blackhole: 注册工具 ${tool.name} 失败：${error?.message ?? error}`);
      }
    }
  },
};

export default main;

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
