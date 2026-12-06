import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const PLUGIN_NAME = 'meow-memory';

const LAYERS = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules'];

const LAYER_LABELS = {
  soul: 'AI 自身',
  user: '用户信息与偏好',
  project: '项目信息',
  fact: '原子事实',
  lesson: '教训与纠正',
  topic: '进行中的话题',
  rules: '设计原则与行为准则',
};

const STATUS_LABELS = { active: '有效', archived: '已归档', merged: '已合并' };

const DEFAULTS = {
  enabled: true,
  projectDir: '.agh-meow',
  homeDir: '',
  searchTopK: 8,
  titleMax: 80,
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asText(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim();
}

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function nowIso() {
  return new Date().toISOString();
}

function newId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function shorten(text, max) {
  const value = normalizeText(text);
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1))}…`;
}

function okResult(value) {
  return { content: [{ type: 'text', text: asText(value) || '完成。' }] };
}

function errorResult(value) {
  return { content: [{ type: 'text', text: asText(value) || '操作失败。' }], isError: true };
}

function guard(handler) {
  return async (args) => {
    try {
      return await handler(isPlainObject(args) ? args : {});
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      return errorResult(`执行失败：${message}`);
    }
  };
}

const LATIN_TOKEN = /[a-z0-9_]+/g;
const CJK_CHUNK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

function tokensOf(value) {
  const sink = new Set();
  const source = String(value ?? '').toLowerCase();
  for (const word of source.match(LATIN_TOKEN) ?? []) {
    if (word.length > 1) sink.add(word);
  }
  for (const chunk of source.match(CJK_CHUNK) ?? []) {
    for (let index = 0; index < chunk.length; index += 1) {
      sink.add(chunk[index]);
      if (index + 1 < chunk.length) sink.add(chunk.slice(index, index + 2));
    }
  }
  return sink;
}

function coverage(queryTokens, targetTokens) {
  if (!queryTokens.size || !targetTokens.size) return 0;
  let hit = 0;
  for (const token of queryTokens) {
    if (targetTokens.has(token)) hit += 1;
  }
  return hit / queryTokens.size;
}

function jaccard(leftText, rightText) {
  const left = tokensOf(leftText);
  const right = tokensOf(rightText);
  if (!left.size || !right.size) return 0;
  let hit = 0;
  for (const token of left) {
    if (right.has(token)) hit += 1;
  }
  return hit / (left.size + right.size - hit);
}

function recencyWeight(stamp, now) {
  const time = Date.parse(String(stamp ?? ''));
  if (!Number.isFinite(time)) return 0;
  const ageDays = Math.max(0, (now - time) / 86400000);
  return Math.exp(-ageDays / 60);
}

function mergeKeywords(current, extra) {
  const out = [];
  const push = (value) => {
    const keyword = normalizeText(value).slice(0, 40);
    if (!keyword) return;
    if (out.some((item) => item.toLowerCase() === keyword.toLowerCase())) return;
    out.push(keyword);
  };
  for (const item of Array.isArray(current) ? current : []) push(item);
  for (const item of Array.isArray(extra) ? extra : []) push(item);
  return out.slice(0, 12);
}

function normalizeKeywordInput(value, content) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[,，、;；\s]+/)
      : [];
  const cleaned = raw.map((item) => normalizeText(item)).filter(Boolean);
  if (cleaned.length) return cleaned;
  return [...tokensOf(content)].filter((token) => token.length > 1).slice(0, 6);
}

function isStoredEntry(value) {
  return isPlainObject(value) && typeof value.id === 'string' && typeof value.content === 'string';
}

function formatEntry(entry, config) {
  const meta = [`重要度 ${entry.importance ?? 3}`, entry.project ? `项目 ${entry.project}` : '全局'];
  if (entry.subcategory) meta.push(`子分类 ${entry.subcategory}`);
  const status = entry.status ?? 'active';
  if (status !== 'active') meta.push(`状态 ${STATUS_LABELS[status] ?? status}`);
  const keywords = Array.isArray(entry.keywords) ? entry.keywords.join('、') : '';
  if (keywords) meta.push(`关键词 ${keywords}`);
  if (entry.updated_at) meta.push(`更新 ${entry.updated_at}`);
  meta.push(`id ${entry.id}`);
  return `[${entry.layer}] ${shorten(entry.content, config.titleMax)}（${meta.join(' · ')}）`;
}

class MemoryStore {
  constructor(dir, config) {
    this.dir = dir;
    this.file = path.join(dir, 'memory.json');
    this.config = config;
    this.cache = null;
    this.notice = '';
  }

  load() {
    if (this.cache) return this.cache;
    let parsed = null;
    let notice = '';
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      const code = error && error.code ? error.code : '';
      if (code !== 'ENOENT') {
        const backup = `${this.file}.broken-${Date.now()}`;
        try {
          fs.renameSync(this.file, backup);
          notice = `记忆库文件无法解析，已另存为 ${path.basename(backup)}，本次从空库继续。`;
        } catch (inner) {
          notice = `记忆库文件读取失败：${error && error.message ? error.message : String(error)}`;
        }
      }
    }
    const rawEntries = isPlainObject(parsed) && Array.isArray(parsed.entries) ? parsed.entries : [];
    this.cache = { version: 1, entries: rawEntries.filter(isStoredEntry) };
    this.notice = notice;
    return this.cache;
  }

  entries() {
    return this.load().entries;
  }

  save() {
    const data = this.load();
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.file);
  }

  remember(input) {
    const entries = this.entries();
    const content = normalizeText(input.content);
    const signature = content.toLowerCase();
    const project = normalizeText(input.project);
    const existing = entries.find(
      (entry) =>
        (entry.status ?? 'active') !== 'merged' &&
        entry.layer === input.layer &&
        normalizeText(entry.project) === project &&
        normalizeText(entry.content).toLowerCase() === signature,
    );
    if (existing) {
      existing.keywords = mergeKeywords(existing.keywords, input.keywords);
      existing.importance = Math.max(Number(existing.importance) || 1, input.importance);
      if (!existing.subcategory && input.subcategory) existing.subcategory = input.subcategory;
      existing.updated_at = nowIso();
      this.save();
      return { entry: existing, merged: true };
    }
    const stamp = nowIso();
    const entry = {
      id: newId(),
      layer: input.layer,
      project,
      subcategory: normalizeText(input.subcategory),
      content,
      keywords: mergeKeywords([], input.keywords),
      importance: input.importance,
      status: 'active',
      goal: '',
      created_at: stamp,
      updated_at: stamp,
    };
    entries.push(entry);
    this.save();
    return { entry, merged: false };
  }

  search(input) {
    const entries = this.entries();
    const now = Date.now();
    const queryTokens = tokensOf(input.query);
    const layerFilter = normalizeText(input.layer);
    const projectFilter = normalizeText(input.project);
    const statusFilter = normalizeText(input.status) || 'active';
    const days = Number(input.days);
    const includeGlobal = input.includeGlobal !== false;
    const rows = [];
    for (const entry of entries) {
      if (layerFilter && entry.layer !== layerFilter) continue;
      if (statusFilter !== 'all' && (entry.status ?? 'active') !== statusFilter) continue;
      if (projectFilter) {
        const entryProject = normalizeText(entry.project);
        if (entryProject !== projectFilter && !(includeGlobal && !entryProject)) continue;
      }
      if (Number.isFinite(days) && days > 0) {
        const stamp = Date.parse(String(entry.updated_at ?? entry.created_at ?? ''));
        if (Number.isFinite(stamp) && now - stamp > days * 86400000) continue;
      }
      const keywordHit = coverage(queryTokens, tokensOf((entry.keywords ?? []).join(' ')));
      const contentHit = coverage(queryTokens, tokensOf([entry.content, entry.goal ?? ''].join(' ')));
      if (queryTokens.size && keywordHit === 0 && contentHit < 0.2) continue;
      const score =
        keywordHit * 3 +
        contentHit * 1.5 +
        (Number(entry.importance) || 3) * 0.2 +
        recencyWeight(entry.updated_at ?? entry.created_at, now);
      rows.push({ entry, score });
    }
    rows.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return String(right.entry.updated_at ?? '').localeCompare(String(left.entry.updated_at ?? ''));
    });
    const limit = clampInt(input.topK, 1, 20, this.config.searchTopK);
    return rows.slice(0, limit).map((row) => row.entry);
  }

  similar(input) {
    const content = normalizeText(input.content);
    const rawThreshold = Number(input.threshold);
    const threshold = Number.isFinite(rawThreshold) ? rawThreshold : 0.2;
    const limit = clampInt(input.limit, 1, 20, 5);
    const layerFilter = normalizeText(input.layer);
    const projectFilter = normalizeText(input.project);
    const rows = [];
    for (const entry of this.entries()) {
      if ((entry.status ?? 'active') === 'merged') continue;
      if (layerFilter && entry.layer !== layerFilter) continue;
      if (projectFilter && normalizeText(entry.project) !== projectFilter) continue;
      const score = jaccard(content, entry.content);
      if (score >= threshold) rows.push({ entry, score });
    }
    rows.sort((left, right) => right.score - left.score);
    return rows.slice(0, limit);
  }
}

function pickConfig(ctx) {
  const config = { ...DEFAULTS };
  const sources = [];
  if (isPlainObject(ctx)) {
    for (const key of ['config', 'options', 'pluginConfig', 'settings']) {
      if (isPlainObject(ctx[key])) sources.push(ctx[key]);
    }
  }
  for (const source of sources) {
    for (const key of Object.keys(DEFAULTS)) {
      const value = source[key];
      if (value !== undefined && value !== null) config[key] = value;
    }
  }
  return config;
}

function pickWorkspace(ctx) {
  const workspace = isPlainObject(ctx) ? ctx.workspace : undefined;
  const candidates = [
    isPlainObject(ctx) ? ctx.workspaceDir : undefined,
    isPlainObject(ctx) ? ctx.workspacePath : undefined,
    isPlainObject(ctx) ? ctx.cwd : undefined,
    isPlainObject(ctx) ? ctx.root : undefined,
    isPlainObject(workspace) ? workspace.dir : undefined,
    isPlainObject(workspace) ? workspace.path : undefined,
    process.cwd(),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return process.cwd();
}

function resolveStore(ctx) {
  const config = pickConfig(ctx);
  const base = config.homeDir ? String(config.homeDir) : pickWorkspace(ctx);
  const dirName = normalizeText(config.projectDir) || DEFAULTS.projectDir;
  const dir = path.isAbsolute(dirName) ? dirName : path.resolve(base, dirName);
  return new MemoryStore(dir, config);
}

function buildToolDefs(ctx) {
  const layersHint = LAYERS.map((layer) => `${layer}(${LAYER_LABELS[layer]})`).join('、');

  const rememberTool = {
    name: 'memory_remember',
    description: `写入一条长期记忆，跨会话保存。同层、同项目、同正文再次写入会自动合并关键词，不会堆出重复条目。可用记忆层：${layersHint}。关键词请写之后真的会再次提到的词，检索命中就靠它。`,
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '记忆正文，一句话讲清一条事实、教训或规则。' },
        layer: { type: 'string', description: `记忆层，默认 fact。可选 ${LAYERS.join(' / ')}。` },
        project: { type: 'string', description: '所属项目名；全局通用的信息留空。' },
        subcategory: { type: 'string', description: 'project 层的子分类，例如 构建、发布、测试。' },
        keywords: { type: 'array', items: { type: 'string' }, description: '检索关键词列表，建议 2 到 6 个。' },
        importance: { type: 'integer', description: '重要度 1 到 5，默认 3。' },
      },
      required: ['content', 'keywords'],
      additionalProperties: false,
    },
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
    execute: guard(async (args) => {
      const store = resolveStore(ctx);
      const content = normalizeText(args.content);
      if (!content) return errorResult('content 不能为空：请给出要记住的内容。');
      const layer = LAYERS.includes(args.layer) ? args.layer : 'fact';
      const keywords = mergeKeywords([], normalizeKeywordInput(args.keywords, content));
      const result = store.remember({
        layer,
        project: args.project,
        subcategory: args.subcategory,
        content,
        keywords,
        importance: clampInt(args.importance, 1, 5, 3),
      });
      const head = result.merged
        ? `已与已有记忆 ${result.entry.id} 合并`
        : `已写入记忆 ${result.entry.id}`;
      return okResult([head, formatEntry(result.entry, store.config), store.notice].filter(Boolean).join('\n'));
    }),
  };

  const searchTool = {
    name: 'memory_search',
    description: '按关键词检索记忆。以条目关键词为主、正文为辅打分，叠加重要度与更新时间衰减；可限定记忆层、项目、状态与最近天数。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或一句话描述。' },
        layer: { type: 'string', description: `只查某一记忆层，可选 ${LAYERS.join(' / ')}；留空则全层。` },
        project: { type: 'string', description: '只查某项目，默认同时带出全局记忆。' },
        includeGlobal: { type: 'boolean', description: '限定项目时是否带出全局记忆，默认 true。' },
        status: { type: 'string', description: 'active / archived / all，默认 active。' },
        days: { type: 'integer', description: '只看最近多少天内更新过的条目。' },
        topK: { type: 'integer', description: '最多返回几条，默认取插件配置 searchTopK。' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: guard(async (args) => {
      const store = resolveStore(ctx);
      const query = normalizeText(args.query);
      const rows = store.search({
        query,
        layer: args.layer,
        project: args.project,
        includeGlobal: args.includeGlobal,
        status: args.status,
        days: args.days,
        topK: args.topK,
      });
      if (!rows.length) {
        if (query) {
          return okResult(`没有命中与「${shorten(query, 40)}」相关的记忆。可以换关键词，或放宽条件（status 用 all、不限定 layer）。`);
        }
        return okResult('记忆库里还没有符合条件的条目。');
      }
      const lines = [`命中 ${rows.length} 条记忆：`];
      rows.forEach((entry, index) => {
        lines.push(`${index + 1}. ${formatEntry(entry, store.config)}`);
      });
      return okResult(lines.join('\n'));
    }),
  };

  const projectTool = {
    name: 'memory_project',
    description: '取回某个项目的完整记忆段落：按记忆层分组，可直接放进上下文。项目名必填；全局记忆默认不带。',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '项目名，与写入时一致。' },
        includeGlobal: { type: 'boolean', description: '是否附带全局记忆，默认 false。' },
      },
      required: ['project'],
      additionalProperties: false,
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: guard(async (args) => {
      const store = resolveStore(ctx);
      const project = normalizeText(args.project);
      if (!project) return errorResult('project 必填：请给出要取回的项目名。');
      const includeGlobal = args.includeGlobal === true;
      const entries = store.entries().filter((entry) => {
        if ((entry.status ?? 'active') !== 'active') return false;
        const entryProject = normalizeText(entry.project);
        if (entryProject === project) return true;
        return includeGlobal && !entryProject;
      });
      if (!entries.length) {
        return okResult(`项目「${project}」还没有有效记忆条目。先用 memory_remember 写入一条。`);
      }
      const grouped = new Map();
      for (const entry of entries) {
        const list = grouped.get(entry.layer) ?? [];
        list.push(entry);
        grouped.set(entry.layer, list);
      }
      const lines = [`# 项目 ${project}（有效记忆 ${entries.length} 条）`];
      for (const layer of LAYERS) {
        const list = grouped.get(layer);
        if (!list || !list.length) continue;
        lines.push(`## ${LAYER_LABELS[layer] ?? layer}`);
        list.sort((left, right) => (Number(right.importance) || 0) - (Number(left.importance) || 0));
        for (const entry of list) {
          const suffix = entry.subcategory ? `（${entry.subcategory}）` : '';
          lines.push(`- ${normalizeText(entry.content)}${suffix}`);
        }
      }
      return okResult(lines.join('\n'));
    }),
  };

  const readTool = {
    name: 'memory_read',
    description: '按 id 读取一条记忆的完整字段：记忆层、项目、子分类、重要度、状态、目标、关键词与时间戳。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 id，形如 1a2b3c-x9y8z7，来自写入或检索结果。' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: guard(async (args) => {
      const store = resolveStore(ctx);
      const id = normalizeText(args.id);
      if (!id) return errorResult('id 不能为空。');
      const entry = store.entries().find((item) => item.id === id);
      if (!entry) return okResult(`没有找到 id 为 ${id} 的记忆。`);
      const status = entry.status ?? 'active';
      const lines = [
        `id：${entry.id}`,
        `记忆层：${entry.layer}（${LAYER_LABELS[entry.layer] ?? entry.layer}）`,
        `项目：${normalizeText(entry.project) || '全局'}`,
        entry.subcategory ? `子分类：${entry.subcategory}` : '',
        `重要度：${entry.importance ?? 3}`,
        `状态：${STATUS_LABELS[status] ?? status}`,
        entry.goal ? `目标：${entry.goal}` : '',
        `关键词：${Array.isArray(entry.keywords) && entry.keywords.length ? entry.keywords.join('、') : '（无）'}`,
        `创建：${entry.created_at ?? '未知'}`,
        `更新：${entry.updated_at ?? '未知'}`,
        '',
        '内容：',
        normalizeText(entry.content),
      ].filter(Boolean);
      return okResult(lines.join('\n'));
    }),
  };

  const updateTool = {
    name: 'memory_update',
    description: '修正一条已有记忆：正文、记忆层、项目、子分类、关键词、重要度、状态、目标，只改传入的字段，并刷新更新时间。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要修改的记忆 id。' },
        content: { type: 'string', description: '新的正文。' },
        layer: { type: 'string', description: `新的记忆层，可选 ${LAYERS.join(' / ')}。` },
        project: { type: 'string', description: '新的项目名，留空表示改为全局。' },
        subcategory: { type: 'string', description: '新的子分类。' },
        keywords: { type: 'array', items: { type: 'string' }, description: '新的关键词列表，会替换旧列表。' },
        importance: { type: 'integer', description: '新的重要度 1 到 5。' },
        status: { type: 'string', description: 'active / archived / merged。' },
        goal: { type: 'string', description: '话题的目标句，主要给 topic 层用。' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false },
    execute: guard(async (args) => {
      const store = resolveStore(ctx);
      const id = normalizeText(args.id);
      if (!id) return errorResult('id 不能为空。');
      const entry = store.entries().find((item) => item.id === id);
      if (!entry) return okResult(`没有找到 id 为 ${id} 的记忆。`);
      const changes = [];
      if (args.content !== undefined) {
        const content = normalizeText(args.content);
        if (!content) return errorResult('content 不能为空。');
        entry.content = content;
        changes.push('正文');
      }
      if (args.layer !== undefined) {
        if (!LAYERS.includes(args.layer)) return errorResult(`未知记忆层：${args.layer}，可选 ${LAYERS.join(' / ')}。`);
        entry.layer = args.layer;
        changes.push('记忆层');
      }
      if (args.project !== undefined) {
        entry.project = normalizeText(args.project);
        changes.push('项目');
      }
      if (args.subcategory !== undefined) {
        entry.subcategory = normalizeText(args.subcategory);
        changes.push('子分类');
      }
      if (args.keywords !== undefined) {
        entry.keywords = mergeKeywords([], normalizeKeywordInput(args.keywords, entry.content));
        changes.push('关键词');
      }
      if (args.importance !== undefined) {
        entry.importance = clampInt(args.importance, 1, 5, Number(entry.importance) || 3);
        changes.push('重要度');
      }
      if (args.status !== undefined) {
        const status = normalizeText(args.status);
        if (!Object.prototype.hasOwnProperty.call(STATUS_LABELS, status)) {
          return errorResult(`未知状态：${status}，可选 active / archived / merged。`);
        }
        entry.status = status;
        changes.push('状态');
      }
      if (args.goal !== undefined) {
        entry.goal = normalizeText(args.goal);
        changes.push('目标');
      }
      if (!changes.length) {
        return okResult(`没有要修改的字段（${id}）。可改：content / layer / project / subcategory / keywords / importance / status / goal。`);
      }
      entry.updated_at = nowIso();
      store.save();
      return okResult([`已更新记忆 ${id}（${changes.join('、')}）`, formatEntry(entry, store.config)].join('\n'));
    }),
  };

  const similarTool = {
    name: 'memory_find_similar',
    description: '按内容查重与冲突检测：给出相似度达到阈值的已有记忆，写入前先看一眼可以避免重复与矛盾。',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '准备写入的正文。' },
        project: { type: 'string', description: '只在该项目内比较；留空则全库比较。' },
        layer: { type: 'string', description: `只在该记忆层内比较，可选 ${LAYERS.join(' / ')}。` },
        threshold: { type: 'number', description: '相似度阈值 0 到 1，默认 0.2。' },
        limit: { type: 'integer', description: '最多返回几条，默认 5。' },
      },
      required: ['content'],
      additionalProperties: false,
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: guard(async (args) => {
      const store = resolveStore(ctx);
      const content = normalizeText(args.content);
      if (!content) return errorResult('content 不能为空。');
      const rows = store.similar({
        content,
        project: args.project,
        layer: args.layer,
        threshold: args.threshold,
        limit: args.limit,
      });
      if (!rows.length) return okResult('没有找到相似记忆，这条内容可以作为新条目写入。');
      const lines = [`找到 ${rows.length} 条相似记忆：`];
      rows.forEach((row, index) => {
        lines.push(`${index + 1}. 相似度 ${row.score.toFixed(2)} · ${formatEntry(row.entry, store.config)}`);
      });
      lines.push('如果讲的是同一件事，建议用 memory_update 修正原条目，而不是再写一条。');
      return okResult(lines.join('\n'));
    }),
  };

  const homeTool = {
    name: 'memory_home',
    description: '查看记忆数据目录、记忆文件位置、总分条数与当前配置，用来确认记忆到底落在哪里。',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: guard(async () => {
      const store = resolveStore(ctx);
      const entries = store.entries();
      const counts = new Map();
      for (const entry of entries) {
        counts.set(entry.layer, (counts.get(entry.layer) ?? 0) + 1);
      }
      const lines = [
        '记忆数据目录：',
        store.dir,
        `记忆文件：${store.file}`,
        `条目总数：${entries.length}`,
      ];
      if (counts.size) {
        lines.push('分层统计：');
        for (const layer of LAYERS) {
          const count = counts.get(layer);
          if (count) lines.push(`- ${layer}（${LAYER_LABELS[layer] ?? layer}）：${count}`);
        }
      }
      lines.push(`配置：projectDir ${store.config.projectDir} · homeDir ${store.config.homeDir || '未设置（跟随工作区）'} · searchTopK ${store.config.searchTopK} · titleMax ${store.config.titleMax}`);
      if (store.notice) lines.push(store.notice);
      return okResult(lines.join('\n'));
    }),
  };

  return [rememberTool, searchTool, projectTool, readTool, updateTool, similarTool, homeTool];
}

function registerTool(ctx, def) {
  const tools = isPlainObject(ctx) ? ctx.tools : undefined;
  const register = tools ? tools.register : undefined;
  if (typeof register !== 'function') {
    throw new Error('宿主没有提供 ctx.tools.register，记忆工具未注册。');
  }
  try {
    const outcome = register.call(tools, def);
    if (outcome && typeof outcome.then === 'function') outcome.catch(() => {});
  } catch (error) {
    register.call(tools, def.name, def);
  }
}

export const main = {
  name: PLUGIN_NAME,
  inject: ['tools'],
  apply(ctx) {
    const config = pickConfig(ctx);
    if (config.enabled === false) return;
    for (const def of buildToolDefs(ctx)) registerTool(ctx, def);
  },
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
