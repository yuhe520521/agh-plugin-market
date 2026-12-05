import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, appendFileSync, accessSync, constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TK = Symbol.for('TypeBox.Kind');
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);

function text(content, isError = false) {
  const result = { content: [{ type: 'text', text: String(content) }] };
  if (isError) result.isError = true;
  return result;
}

function sString() {
  return { type: 'string', [TK]: 'String' };
}
function sInteger() {
  return { type: 'integer', [TK]: 'Integer' };
}
function sBoolean() {
  return { type: 'boolean', [TK]: 'Boolean' };
}
function schemaObject(properties, required) {
  return { type: 'object', properties, required: required || [], additionalProperties: false, [TK]: 'Object' };
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

function resolveNxHome() {
  const env = process.env;
  return firstExisting([
    env.NX_HOME,
    env.UGII_BASE_DIR,
    env.UGII_ROOT_DIR ? path.dirname(env.UGII_ROOT_DIR) : null,
  ]);
}

function resolveRunJournal(nxHome) {
  if (!nxHome) return null;
  return firstExisting([
    path.join(nxHome, 'NXBIN', 'run_journal.exe'),
    path.join(nxHome, 'UGII', 'run_journal.exe'),
    path.join(nxHome, 'run_journal.exe'),
  ]);
}

function runProcess(command, args, options) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ error, code: null, signal: null, stdout: '', stderr: '', timedOut: false, killed: false });
      return;
    }

    let settled = false;
    let timer = null;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killed = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ ...result, stdout, stderr, timedOut, killed });
    };

    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => finish({ error, code: null, signal: null }));
    child.on('close', (code, signal) => finish({ code, signal }));

    if (options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killed = true;
        if (process.platform === 'win32' && child.pid) {
          try {
            const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => {});
          } catch {}
        } else {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, options.timeoutMs);
    }
  });
}

function tailLines(output, count) {
  const lines = output.split(NL).map((line) => line.endsWith(CR) ? line.slice(0, -1) : line);
  return lines.slice(-count).join(NL);
}

async function runJournal(args) {
  if (process.platform !== 'win32') {
    return text('run_journal.exe is a Windows program. This host is ' + process.platform + '; no NX batch run was attempted.', true);
  }
  const journalInput = String(args.journal || '').trim();
  if (!journalInput) return text('journal path is required', true);
  const journal = path.resolve(journalInput);
  if (!existsSync(journal)) return text('journal not found: ' + journal, true);
  const nxHome = resolveNxHome();
  if (!nxHome) return text('NX_HOME or UGII_BASE_DIR is not set to an existing Siemens NX install. Set NX_HOME and retry.', true);
  const runner = resolveRunJournal(nxHome);
  if (!runner) return text('run_journal.exe was not found under ' + nxHome + '. Check that NX_HOME points at the NX install.', true);

  let workdir = args.workdir ? path.resolve(String(args.workdir)) : (process.env.NX_MCP_WORKSPACE ? path.resolve(process.env.NX_MCP_WORKSPACE) : path.dirname(journal));
  try { mkdirSync(workdir, { recursive: true }); } catch {}
  let writable = true;
  try { accessSync(workdir, constants.W_OK); } catch { writable = false; }
  if (!writable) {
    workdir = path.join(os.tmpdir(), 'agh-nx-run-' + process.pid);
    try { mkdirSync(workdir, { recursive: true }); } catch {}
  }

  const logPath = args.logFile ? path.resolve(String(args.logFile)) : path.join(workdir, 'run_journal.log');
  try { mkdirSync(path.dirname(logPath), { recursive: true }); } catch {}

  const timeoutSeconds = Number(args.timeoutSeconds) > 0 ? Number(args.timeoutSeconds) : 600;
  const env = { ...process.env, NX_HOME: nxHome, UGII_BASE_DIR: nxHome, NX_MCP_WORKSPACE: workdir };
  const started = Date.now();
  const result = await runProcess(runner, [journal], { cwd: workdir, env, timeoutMs: timeoutSeconds * 1000 });
  const duration = ((Date.now() - started) / 1000).toFixed(1);
  const output = String(result.stdout || '') + String(result.stderr || '');
  try {
    appendFileSync(logPath, NL + '===== ' + new Date().toISOString() + ' =====' + NL + output + NL, 'utf8');
  } catch {}

  if (result.error) {
    return text('verdict: fail' + NL + 'NX could not start: ' + result.error.message + NL + 'workdir: ' + workdir + NL + 'log: ' + logPath, true);
  }

  const reasons = [];
  const warnings = [];
  const failSignals = ['General Fault Exception', 'failed to initialize UFUN', 'FATAL ERROR', '_FAIL', 'BRIDGE_FAIL'];
  for (const signal of failSignals) {
    if (output.includes(signal)) reasons.push('log contains ' + signal);
  }
  const traceback = output.includes('Traceback (most recent call last)');
  const clean = result.code === 0 || result.code === 3221225479 || result.code === -1073740791;
  if (result.timedOut) reasons.push('timeout after ' + timeoutSeconds + 's; killed=' + (result.killed ? 'yes' : 'no'));
  if (args.expect && !output.includes(String(args.expect))) reasons.push('expected token not found: ' + args.expect);
  if (traceback) {
    if (!clean) reasons.push('uncaught exception (exit ' + String(result.code) + ')');
    else if (!args.allowTraceback) reasons.push('traceback found; set allowTraceback when the journal catches and continues');
    else warnings.push('traceback found (allowed)');
  }
  if (!clean && !result.timedOut && !reasons.some((reason) => reason.startsWith('uncaught exception'))) {
    reasons.push('exit code ' + String(result.code) + (result.signal ? ' signal ' + result.signal : ''));
  }

  const verdict = reasons.length ? 'fail' : 'ok';
  const lines = [
    'verdict: ' + verdict,
    'duration: ' + duration + 's',
    'exit: ' + (result.code === null ? 'none' : String(result.code)),
    'workdir: ' + workdir,
    'log: ' + logPath,
  ];
  if (warnings.length) lines.push('warnings:', ...warnings.map((warning) => '- ' + warning));
  if (reasons.length) lines.push('reasons:', ...reasons.map((reason) => '- ' + reason));
  const tail = tailLines(output.trim(), 20);
  if (tail) lines.push('output tail:', tail);
  return text(lines.join(NL), verdict !== 'ok');
}

function status() {
  const env = process.env;
  const nxHome = resolveNxHome();
  const runner = resolveRunJournal(nxHome);
  const lines = [
    'AGH NX status',
    'platform: ' + process.platform,
    'NX_HOME: ' + (nxHome || '(not set or missing)'),
    'UGII_BASE_DIR: ' + (env.UGII_BASE_DIR || '(not set)'),
    'run_journal.exe: ' + (runner || '(not found)'),
  ];
  if (!nxHome) lines.push('Set NX_HOME to the Siemens NX install directory, then retry.');
  else if (!runner) lines.push('run_journal.exe was not found under NX_HOME; check the install layout.');
  else lines.push('NX batch runner is available.');
  return text(lines.join(NL));
}

const runJournalParameters = schemaObject({
  journal: sString(),
  workdir: sString(),
  timeoutSeconds: sInteger(),
  expect: sString(),
  allowTraceback: sBoolean(),
  logFile: sString(),
}, ['journal']);

const statusParameters = schemaObject({}, []);

const runJournalTool = {
  name: 'agh_nx_run_journal',
  description: 'Run a Siemens NX journal with run_journal.exe, judge the run from its log, and report a verdict.',
  parameters: runJournalParameters,
  meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: true },
  execute: runJournal,
};

const statusTool = {
  name: 'agh_nx_status',
  description: 'Check whether a Siemens NX installation and run_journal.exe are available on this machine.',
  parameters: statusParameters,
  meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
  execute: async () => status(),
};

export const main = {
  name: 'agh-nx',
  apply(ctx) {
    ctx.tools.register(runJournalTool);
    ctx.tools.register(statusTool);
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
