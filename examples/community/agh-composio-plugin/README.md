# Composio（Agnes Harness 社区插件）

用 Composio CLI 在 Agnes Harness 里访问 1000+ 第三方工具：Gmail、Slack、GitHub、Notion、Linear、Jira、HubSpot、Salesforce、Google Drive 等。

这个包故意做得很小：它把「安装 CLI、登录、检查状态、执行工具」的流程做成工具，让代理和用户都走同一条 Composio CLI 路径。不再通过插件直接注册 MCP 工具。

## 安装 Composio CLI

```bash
curl -fsSL https://composio.dev/install | bash -s -- --agent
```

然后登录：

```bash
composio login
composio whoami
```

## 插件提供的工具

| 工具 | 说明 |
| --- | --- |
| `composio_setup` | 打印 CLI 安装与登录步骤，供首次上手使用 |
| `composio_status` | 检查 CLI 是否安装、是否已登录（读取 `composio --version` 与 `composio whoami`） |
| `composio_doctor` | 输出状态、`composio --help` 和推荐流程，安装出现问题时优先看它 |
| `composio_upgrade` | 需要显式传入 `confirm: true` 才执行 `composio upgrade`；失败时给出干净重装步骤 |

## 日常用法

先看要做什么，再让 CLI 帮你找到工具名：

```bash
composio search "create a github issue"
composio execute GITHUB_CREATE_AN_ISSUE --get-schema
composio execute GITHUB_CREATE_AN_ISSUE --dry-run -d '{ owner: "acme", repo: "app", title: "Bug report" }'
```

如果 CLI 提示某个应用还没连接，先连上再重试：

```bash
composio link github
composio execute GITHUB_GET_THE_AUTHENTICATED_USER -d '{}'
```

多步骤任务用 `composio run`：

```bash
composio run '
  const me = await execute("GITHUB_GET_THE_AUTHENTICATED_USER");
  console.log(me);
'
```

## 首次上手流程

1. 用 `composio_status` 或 `composio whoami` 检查 CLI 是否安装、是否已登录。
2. 需要时按 `composio_setup` 的说明安装并 `composio login`。
3. 问用户想自动化什么。
4. 推荐 2-4 个相关应用，逐个用 `composio link <app>` 连接。
5. 用一条很小的 `composio execute ...` 命令验证连接。

常用验证命令：

```bash
composio execute GITHUB_GET_THE_AUTHENTICATED_USER -d '{}'
composio execute GMAIL_FETCH_EMAILS -d '{ max_results: 1 }'
composio execute SLACK_LIST_CHANNELS -d '{}'
composio execute NOTION_SEARCH_NOTION_PAGE -d '{ query: "" }'
composio execute LINEAR_LIST_LINEAR_TEAMS -d '{}'
```

## 说明

- 插件只负责引导和状态检查，真正的外部应用调用都走 Composio CLI；不要把 Composio 说成插件注册的 MCP 工具。
- CLI 未安装时，工具会返回安装说明文字，而不是抛错。
- 本机文件、shell、浏览器、网页搜索请用宿主自带工具，Composio 只处理第三方应用。

## 链接

- [Composio CLI 文档](https://docs.composio.dev/docs/cli)
- [Composio Dashboard](https://app.composio.dev)
