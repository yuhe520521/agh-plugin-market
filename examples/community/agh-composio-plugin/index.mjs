import { execFileSync } from "node:child_process";

const INSTALL_COMMAND =
  "curl -fsSL https://composio.dev/install | bash -s -- --agent";

const DEFAULT_TIMEOUT_MS = 15000;
const UPGRADE_TIMEOUT_MS = 180000;

function textResult(value) {
  return { content: [{ type: "text", text: String(value ?? "") }] };
}

function runCli(args, { timeout = DEFAULT_TIMEOUT_MS } = {}) {
  return execFileSync("composio", args, {
    encoding: "utf-8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function isCliInstalled() {
  try {
    runCli(["--version"]);
    return true;
  } catch {
    return false;
  }
}

function readWhoami() {
  // `composio whoami` 在未登录时会以 0 退出且输出为空，
  // 因此不能只看退出码，必须看输出了什么。
  try {
    const out = runCli(["whoami"]).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function readCliPath() {
  try {
    const out = execFileSync("which", ["composio"], {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function readCliHelp() {
  try {
    return runCli(["--help"]).trimEnd();
  } catch {
    return "";
  }
}

function setupText() {
  return [
    "Composio 通过 Universal CLI 提供外部应用能力，例如 Gmail、Slack、GitHub、Notion、Linear、Jira、HubSpot、Salesforce、Google Drive。",
    "",
    "1) 安装 Composio CLI：",
    `   ${INSTALL_COMMAND}`,
    "",
    "2) 登录并确认身份：",
    "   composio login",
    "   composio whoami",
    "",
    "3) 连接需要的外部应用：",
    "   composio link <app>",
    "",
    "安装完成后可调用 composio_status 检查安装与登录状态，或调用 composio_doctor 查看推荐流程。",
  ].join("\n");
}

function statusText() {
  const lines = ["Composio CLI 状态", ""];

  if (!isCliInstalled()) {
    lines.push("CLI：未安装");
    lines.push("");
    lines.push("安装并登录：");
    lines.push(`  ${INSTALL_COMMAND}`);
    lines.push("  composio login");
    lines.push("  composio whoami");
    return lines.join("\n");
  }

  lines.push("CLI：已安装");

  const whoami = readWhoami();
  if (!whoami) {
    lines.push("登录：未登录");
    lines.push("");
    lines.push("请运行：composio login");
    return lines.join("\n");
  }

  lines.push("登录：已登录");
  try {
    const parsed = JSON.parse(whoami);
    if (parsed && typeof parsed === "object") {
      if (parsed.email) lines.push(`账号：${parsed.email}`);
      if (parsed.default_org_name) lines.push(`组织：${parsed.default_org_name}`);
    }
  } catch {
    lines.push("");
    lines.push(whoami);
  }

  return lines.join("\n");
}

function workflowText() {
  const parts = [];

  const help = readCliHelp();
  if (help) {
    parts.push("composio --help：");
    parts.push(help);
  } else {
    parts.push("无法读取 composio --help 输出（CLI 可能未安装）。");
    parts.push("先调用 composio_setup 完成安装与登录。");
  }

  parts.push("");
  parts.push("推荐流程：");
  parts.push("1. composio whoami 确认安装与登录状态。");
  parts.push("2. composio search \"<任务>\" 找到合适的工具。");
  parts.push("3. composio link <app> 连接外部应用。");
  parts.push("4. composio execute <SLUG> --get-schema 查看参数，再 --dry-run 试跑。");
  parts.push("5. 多步骤任务用 composio run。");
  parts.push("");
  parts.push("常用示例：");
  parts.push("  composio execute GITHUB_CREATE_AN_ISSUE --get-schema");
  parts.push("  composio execute GITHUB_GET_THE_AUTHENTICATED_USER -d '{}'");
  parts.push("  composio execute GMAIL_FETCH_EMAILS -d '{ max_results: 1 }'");
  parts.push("  composio execute SLACK_LIST_CHANNELS -d '{}'");
  parts.push("  composio execute NOTION_SEARCH_NOTION_PAGE -d '{ query: \"\" }'");
  parts.push("  composio execute LINEAR_LIST_LINEAR_TEAMS -d '{}'");

  return parts.join("\n");
}

function reinstallText() {
  const cliPath = readCliPath();
  const lines = ["可以尝试干净重装：", ""];
  if (cliPath) lines.push(`# 当前安装位置：${cliPath}`);
  lines.push("# 1. 删除安装目录");
  lines.push("rm -rf ~/.composio");
  lines.push("# 2. 从 shell 配置中移除 '# Composio CLI' 区块");
  lines.push("#    zsh:  ~/.zshrc");
  lines.push("#    bash: ~/.bashrc 或 ~/.bash_profile");
  lines.push("#    fish: ~/.config/fish/config.fish");
  lines.push("# 3. 打开新终端后重新安装");
  lines.push(INSTALL_COMMAND);
  lines.push("composio login");
  return lines.join("\n");
}

function upgradeText() {
  if (!isCliInstalled()) {
    return [
      "Composio CLI 未安装，无需升级。",
      "",
      "安装并登录：",
      `  ${INSTALL_COMMAND}`,
      "  composio login",
    ].join("\n");
  }

  try {
    const out = runCli(["upgrade"], { timeout: UPGRADE_TIMEOUT_MS }).trim();
    return [
      "已运行 composio upgrade。",
      "",
      out.length > 0 ? out : "（命令没有输出）",
    ].join("\n");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const first = message.split("\n")[0];
    return [
      "composio upgrade 执行失败：",
      `  ${first}`,
      "",
      reinstallText(),
    ].join("\n");
  }
}

const tools = [
  {
    name: "composio_setup",
    description:
      "打印 Composio CLI 的安装与登录步骤。用于首次上手：安装 CLI、composio login、以及用 composio link 连接外部应用。只输出说明文字，不执行安装。",
    parameters: { type: "object", properties: {} },
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
    },
    execute: () => textResult(setupText()),
  },
  {
    name: "composio_status",
    description:
      "检查本机 Composio CLI 是否已安装、是否已登录（composio --version 与 composio whoami）。CLI 未安装时返回安装说明文字，不报错。",
    parameters: { type: "object", properties: {} },
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
    },
    execute: () => textResult(statusText()),
  },
  {
    name: "composio_doctor",
    description:
      "诊断 Composio 使用环境：输出 CLI 安装与登录状态、composio --help 内容，以及搜索工具、连接应用、执行工具、多步骤 workfow 的推荐流程。",
    parameters: { type: "object", properties: {} },
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
    },
    execute: () => textResult([statusText(), "", workflowText()].join("\n")),
  },
  {
    name: "composio_upgrade",
    description:
      "运行 composio upgrade 升级本机的 Composio CLI。会改动本机已安装的 CLI，需要显式传入 confirm: true 才会执行；失败时返回重装步骤。",
    parameters: {
      type: "object",
      properties: {
        confirm: {
          type: "boolean",
          description: "必须为 true 才执行升级；缺省或为 false 时只返回提示文字。",
        },
      },
      required: ["confirm"],
    },
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: true,
    },
    execute: (args) => {
      if (!args || args.confirm !== true) {
        return textResult(
          [
            "未执行升级：composio_upgrade 需要 confirm: true。",
            "",
            "当前状态：",
            statusText(),
          ].join("\n"),
        );
      }
      return textResult(upgradeText());
    },
  },
];

export const main = {
  id: "composio",
  name: "Composio",
  description:
    "通过 Composio CLI 在 Agnes Harness 中访问 1000+ 第三方工具。",
  apply(ctx) {
    for (const tool of tools) {
      ctx.tools.register({ ...tool });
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
