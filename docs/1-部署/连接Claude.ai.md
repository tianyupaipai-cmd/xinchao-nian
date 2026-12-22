# 连接 Claude.ai MCP 连接器

心潮·念自带 OAuth 2.1 MCP 端点，可直接作为 Claude.ai 的 MCP 连接器使用。

**重要：连接器必须指向你自己的心潮（端口 18110），不是公开网页，也不是 Ombre Brain（端口 18001）。**
OB 的 18001 端口仅用于 Dashboard 管理和内部通信，不要把它当 MCP 连接器添加到 Claude.ai。

在 `.env` 中启用并重启：

```env
MCP_ENABLED=true
OAUTH_ENABLED=true
OAUTH_PUBLIC_BASE_URL=https://你的心潮公网地址    # 必须 HTTPS，指向心潮 18110 端口的反代
OAUTH_APPROVAL_TOKEN=自己生成的授权口令至少16字符  # 添加连接器时在授权页面输入这个
```

然后在 Claude.ai 添加 MCP 连接器，URL 填 `https://你的心潮公网地址/mcp`。
授权页面会显示「心潮念」，输入你设置的 `OAUTH_APPROVAL_TOKEN` 即可。

如果你看到的授权页面显示的是「Ombre Brain」而不是「心潮念」，说明你连错了端口——
检查你的反代/隧道是否指向 18110（心潮），而不是 18001（OB）。
