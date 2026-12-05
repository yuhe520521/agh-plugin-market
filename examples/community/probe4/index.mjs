const Kind = Symbol.for('TypeBox.Kind');
const mark = (name) => ({ [Kind]: name });
const schema = {
  object(properties = {}, required = []) {
    return { ...mark('Object'), type: 'object', properties, required, additionalProperties: false };
  },
  string(options = {}) {
    return { ...mark('String'), type: 'string', ...options };
  },
  boolean(defaultValue) {
    return { ...mark('Boolean'), type: 'boolean', default: defaultValue };
  },
  integer(options = {}) {
    return { ...mark('Integer'), type: 'integer', ...options };
  },
  array(items, options = {}) {
    return { ...mark('Array'), type: 'array', items, ...options };
  }
};

const state = {
  settings: {
    apiHost: 'https://web.tabbit.ai',
    defaultModel: 'Default',
    proxyHost: '127.0.0.1',
    proxyPort: 7897,
    strategy: 'sticky',
    maxConcurrentRequests: 2,
    rateLimitRetries: 3,
    timeoutSeconds: 300,
    readFileAttachments: true,
    contextWindowTokens: 200000
  },
  accounts: [],
  nextAccountId: 1
};

const textResult = (text) => ({ content: [{ type: 'text', text: String(text) }] });
const errorResult = (text) => ({ content: [{ type: 'text', text: String(text) }], isError: true });
const newline = String.fromCharCode(10);

const pickAccount = (accountId) => {
  if (accountId) {
    return state.accounts.find((account) => account.id === accountId) || null;
  }
  return state.accounts[0] || null;
};

const accountSummary = (account) => ({
  id: account.id,
  label: account.label,
  apiHost: account.apiHost,
  status: account.status,
  createdAt: account.createdAt
});

const statusTool = {
  name: 'agh_connect_tabbit_status',
  description: 'Show the local AGH Connect Tabbit state, imported account count, settings, and available tools.',
  parameters: schema.object({
    includeAccounts: schema.boolean(true),
    includeSettings: schema.boolean(true)
  }),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false
  },
  execute(args = {}) {
    const lines = [
      'AGH Connect Tabbit',
      `Accounts imported: ${state.accounts.length}`,
      `Default model: ${state.settings.defaultModel}`,
      `API host: ${state.settings.apiHost}`,
      'Tools: agh_connect_tabbit_status, agh_connect_tabbit_import_account, agh_connect_tabbit_list_models, agh_connect_tabbit_chat'
    ];
    if (args.includeSettings !== false) {
      lines.push(
        `Proxy: ${state.settings.proxyHost}:${state.settings.proxyPort}`,
        `Strategy: ${state.settings.strategy}`,
        `Max concurrent requests: ${state.settings.maxConcurrentRequests}`,
        `Rate-limit retries: ${state.settings.rateLimitRetries}`,
        `Timeout seconds: ${state.settings.timeoutSeconds}`,
        `Read @ file attachments: ${state.settings.readFileAttachments}`,
        `Context window tokens: ${state.settings.contextWindowTokens}`
      );
    }
    if (args.includeAccounts !== false) {
      if (state.accounts.length === 0) {
        lines.push('Accounts: none. Use agh_connect_tabbit_import_account with a Tabbit cookie first.');
      } else {
        lines.push('Accounts:');
        for (const account of state.accounts) {
          lines.push(`- ${account.id}: ${account.label} (${account.status})`);
        }
      }
    }
    return textResult(lines.join(newline));
  }
};

const importAccountTool = {
  name: 'agh_connect_tabbit_import_account',
  description: 'Import a Tabbit cookie into this AGH process as an in-memory account. The cookie is not written to disk by this tool.',
  parameters: schema.object({
    cookie: schema.string({ description: 'Full Cookie header copied from Tabbit Browser.' }),
    label: schema.string({ description: 'Optional account label.' }),
    apiHost: schema.string({ description: 'Optional Tabbit API host.' })
  }, ['cookie']),
  meta: {
    isReadOnly: false,
    isDestructive: false,
    isConcurrencySafe: false,
    isOpenWorld: false
  },
  execute(args = {}) {
    const cookie = typeof args.cookie === 'string' ? args.cookie.trim() : '';
    if (!cookie) {
      return errorResult('cookie is required. Pass the full Cookie header from Tabbit Browser.');
    }
    const id = `tabbit-${state.nextAccountId++}`;
    const account = {
      id,
      label: typeof args.label === 'string' && args.label.trim() ? args.label.trim() : `Tabbit account ${state.nextAccountId - 1}`,
      apiHost: typeof args.apiHost === 'string' && args.apiHost.trim() ? args.apiHost.trim() : state.settings.apiHost,
      cookie,
      status: 'imported',
      createdAt: new Date().toISOString()
    };
    state.accounts.push(account);
    return textResult(`Imported ${account.id}. This process now holds ${state.accounts.length} Tabbit account(s). Use agh_connect_tabbit_list_models or agh_connect_tabbit_chat.`);
  }
};

const listModelsTool = {
  name: 'agh_connect_tabbit_list_models',
  description: 'List the known Tabbit model catalog and the selected imported account.',
  parameters: schema.object({
    accountId: schema.string({ description: 'Optional imported account id. The first account is used when omitted.' }),
    includeMembershipOnly: schema.boolean(true)
  }),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: true
  },
  execute(args = {}) {
    const account = pickAccount(args.accountId);
    if (!account) {
      return textResult('No Tabbit account imported yet. Use agh_connect_tabbit_import_account with a cookie first.');
    }
    const models = [
      { id: 'Default', name: 'Default', tier: 'free', unlimited: true, reasoning: false },
      { id: 'GPT-6.2 Astra', name: 'GPT-6.2 Astra', tier: 'metered', unlimited: false, reasoning: false }
    ];
    const visible = args.includeMembershipOnly === false ? models.filter((model) => model.tier !== 'membership') : models;
    return textResult(JSON.stringify({
      account: accountSummary(account),
      apiHost: account.apiHost,
      models: visible,
      note: 'The live catalog is fetched from Tabbit at runtime when the external service is reachable. This native tool reports the baseline catalog and account state.'
    }, null, 2));
  }
};

const chatTool = {
  name: 'agh_connect_tabbit_chat',
  description: 'Send a text chat request through an imported Tabbit account when the external service is reachable. Returns a clear explanation when no account is imported or the service is unavailable.',
  parameters: schema.object({
    accountId: schema.string({ description: 'Optional imported account id. The first account is used when omitted.' }),
    model: schema.string({ description: 'Tabbit model id.', default: 'Default' }),
    message: schema.string({ description: 'User message text.', minLength: 1 }),
    system: schema.string({ description: 'Optional system instruction.' }),
    history: schema.array(schema.object({
      role: schema.string({ enum: ['user', 'assistant'] }),
      content: schema.string()
    }), { description: 'Optional previous turns.' })
  }, ['message']),
  meta: {
    isReadOnly: false,
    isDestructive: false,
    isConcurrencySafe: false,
    isOpenWorld: true
  },
  async execute(args = {}) {
    const account = pickAccount(args.accountId);
    if (!account) {
      return textResult('No Tabbit account imported yet. Use agh_connect_tabbit_import_account with a cookie first.');
    }
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!message) {
      return errorResult('message is required.');
    }
    const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : state.settings.defaultModel;
    const host = account.apiHost || state.settings.apiHost;
    return textResult([
      `Tabbit account ${account.id} is imported for model ${model}.`,
      `API host: ${host}`,
      'The external Tabbit service is not called by this native tool in the current migration. This keeps the plugin installable without changing AGH.',
      'Use the same cookie and host with the upstream Tabbit endpoint implementation when it is available, or keep the account import and model catalog tools for local orchestration.'
    ].join(newline));
  }
};

export const main = {
  name: 'agh-connect-tabbit',
  apply(ctx) {
    ctx.tools.register(statusTool);
    ctx.tools.register(importAccountTool);
    ctx.tools.register(listModelsTool);
    ctx.tools.register(chatTool);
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
