const PLUGIN_NAME = '@vfvrpq/agh-baton'
const TOOL_NAME = 'agh_baton_candidates'
const KIND = Symbol.for('TypeBox.Kind')
const MAX_TEXT = 60
const PLACEHOLDERS = new Set(['继续', '好的', 'next', 'continue', 'ok', '好', '可以', '继续吧', 'nextstep'])

function textSchema(description) {
  return { [KIND]: 'String', type: 'string', description }
}

function arraySchema(items, description) {
  return { [KIND]: 'Array', type: 'array', items, description }
}

function objectSchema(properties, required) {
  return { [KIND]: 'Object', type: 'object', properties, required, additionalProperties: false }
}

const parameters = objectSchema(
  {
    context: textSchema('Recent conversation, file names, commands, tests or errors. Max 4000 characters.'),
    language: textSchema('Preferred language: en or zh. Defaults to the language of context.'),
    examples: arraySchema(textSchema('A previously accepted candidate used as a style example.'), 'Up to two previously accepted candidates.')
  },
  ['context']
)

function cleanText(value, fallback = '') {
  let text = typeof value === 'string' ? value : ''
  text = text.replace(/\s+/g, ' ').trim()
  text = text.replace(/^[\s,，。.;；:：!！?？-]+|[\s,，。.;；:：!！?？-]+$/g, '')
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT - 1).trim() + '…'
  if (text.length < 2) text = fallback
  return text
}

function normalizeKey(text) {
  return text.toLowerCase().replace(/[\s,，。.;；:：!！?？'“”‘’-]/g, '')
}

function uniqueItems(items) {
  const seen = new Set()
  const result = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const kind = item.kind === 'verify' || item.kind === 'next' || item.kind === 'fix' ? item.kind : 'next'
    const text = cleanText(item.text)
    if (text.length < 2) continue
    const key = normalizeKey(text)
    if (PLACEHOLDERS.has(key) || seen.has(key)) continue
    seen.add(key)
    result.push({ text, kind })
    if (result.length === 3) break
  }
  return result
}

function firstMatch(pattern, text) {
  const match = text.match(pattern)
  return match && match[0] ? match[0].trim() : ''
}

function extractFacts(context) {
  return {
    file: firstMatch(/(?:[A-Za-z0-9_@./-]+[.](?:js|mjs|cjs|ts|tsx|jsx|json|md|py|go|rs|java|kt|css|html|yml|yaml|toml|sh|bash|sql|vue|svelte))/i, context),
    command: firstMatch(/(?:pnpm|npm|yarn|bun|node|npx|deno|go|cargo|pytest|python|make|docker|git|rg|grep|ls|cat)\s+[^。.!?；;]+/i, context),
    test: firstMatch(/(?:test|tests|spec|测试|用例)[^。.!?；;]*/i, context),
    error: firstMatch(/(?:error|failed|failure|exception|错误|失败|异常)[^。.!?；;]*/i, context)
  }
}

function looksChinese(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0x4e00 && code <= 0x9fff) return true
  }
  return false
}

function detectLanguage(context, requested, examples) {
  if (requested === 'zh' || requested === 'en') return requested
  const sample = [context, ...(Array.isArray(examples) ? examples : [])].join(' ')
  return looksChinese(sample) ? 'zh' : 'en'
}

function zhItems(facts) {
  const command = facts.command || '测试'
  const test = facts.test || '结果'
  const error = facts.error || '刚才提到的失败项'
  const file = facts.file || '这次改动'
  return [
    { text: cleanText(`跑一下 ${command}，确认 ${test}`, `跑一下 ${command}，确认结果`), kind: 'verify' },
    { text: cleanText(`先把 ${error} 修了`, '先把刚才提到的失败项修了'), kind: 'next' },
    { text: cleanText(`先确认 ${file} 不会影响公共接口`, '先确认这次改动不会影响公共接口'), kind: 'fix' }
  ]
}

function enItems(facts) {
  const command = facts.command || 'the tests'
  const test = facts.test || 'the result'
  const error = facts.error || 'the failing item'
  const file = facts.file || 'this change'
  return [
    { text: cleanText(`Run ${command} and check ${test}`, `Run ${command} and check the result`), kind: 'verify' },
    { text: cleanText(`Fix ${error} first`, 'Fix the failing item first'), kind: 'next' },
    { text: cleanText(`Check ${file} does not change the public API`, 'Check this change does not affect the public API'), kind: 'fix' }
  ]
}

function generateItems(context, language, examples) {
  const facts = extractFacts(context)
  const lang = detectLanguage(context, language, examples)
  const items = lang === 'zh' ? zhItems(facts) : enItems(facts)
  return uniqueItems(items)
}

const tool = {
  name: TOOL_NAME,
  description: 'Generate three concrete next-step candidates from recent session context. Returns JSON with verify, next and fix items. Does not send or persist anything.',
  parameters,
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false
  },
  async execute(input) {
    try {
      const context = typeof input?.context === 'string' ? input.context.trim() : ''
      if (context === '') {
        return {
          content: [{ type: 'text', text: 'Baton status: ready. Pass context with recent conversation text to get three next-step candidates.' }],
        }
      }
      const items = generateItems(context, input?.language, input?.examples)
      if (items.length === 0) {
        return {
          content: [{ type: 'text', text: 'No concrete candidate could be derived from the supplied context.' }],
          isError: true
        }
      }
      return { content: [{ type: 'text', text: JSON.stringify({ items }) }] }
    } catch (error) {
      return {
        content: [{ type: 'text', text: `Baton could not generate candidates: ${error instanceof Error ? error.message : String(error)}` }],
        isError: true
      }
    }
  }
}

export function apply(ctx) {
  ctx.tools.register(tool)
}

export const main = {
  name: PLUGIN_NAME,
  inject: ['tools'],
  apply
}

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
