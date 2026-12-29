<p align="center">
  <img src="./icon.svg" width="104" height="104" alt="OpenCode Mobile Bridge">
</p>

<h1 align="center">OpenCode 手机桥接 · DeepSeek Harness 插件</h1>

<p align="center">
  <a href="https://github.com/Leon426/dsh-opencode-mobile-bridge/releases/latest"><img src="https://img.shields.io/github/v/release/Leon426/dsh-opencode-mobile-bridge?style=flat-square" alt="Latest release"></a>
  <a href="https://github.com/Leon426/dsh-opencode-mobile-bridge/releases"><img src="https://img.shields.io/github/downloads/Leon426/dsh-opencode-mobile-bridge/total?style=flat-square" alt="Total release downloads"></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&amp;logo=deepseek&amp;logoColor=white" width="121" height="20" alt="powered by dsh"></a>
</p>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

用官方 OpenCode Mobile 扫码，就能在手机上继续电脑里的 DeepSeek Harness（DSH）会话。离开电脑后，你仍然可以实时看回复、检查工具调用、追加指令，或处理等待中的权限审批。

这是独立开发的社区插件，与 DeepSeek 和 OpenCode 官方无隶属关系。插件运行在电脑端的 DSH 内，实现了 OpenCode Mobile V2 协议的一部分。模型请求和工具执行仍由 DSH 按你原有的配置处理。

> [!IMPORTANT]
> 请只在可信网络中配对。插件默认通过未加密的 HTTP 监听所有 IPv4 网络接口。已配对的手机可以读取会话、发送指令、批准工具调用。请勿分享二维码或配对链接。

## 快速开始

电脑需要安装 DeepSeek Harness，手机需要安装 OpenCode Mobile。请让两台设备连接同一可信 Wi-Fi。插件已在 DSH `0.4.0-rc.1` 上联调，无需编译或运行 `npm install`。

1. 打开 [最新 Release](https://github.com/Leon426/dsh-opencode-mobile-bridge/releases/latest)，在 **Assets** 中下载插件包并解压。请选择以 `dsh-opencode-mobile-bridge-v` 开头的 ZIP，跳过 GitHub 自动生成的 `Source code` 压缩包。[直接下载 v0.3.1 插件 ZIP](https://github.com/Leon426/dsh-opencode-mobile-bridge/releases/download/v0.3.1/dsh-opencode-mobile-bridge-v0.3.1.zip)
2. 在 DSH 中打开 **插件 → 添加插件**，选择解压后的 **dsh-opencode-mobile-bridge** 文件夹，确认其中包含 `package.json` 和 `cordis.patch.yml`。启用插件，如有提示则重启 DSH。
3. 打开 **插件 → OpenCode 手机桥接 → 手机配对**，用 OpenCode Mobile 扫码或粘贴配对链接。配对码只能使用一次，默认 5 分钟有效。
4. 打开一条已有会话，发送一条短消息。手机和电脑上都应能看到回复。如果列表为空，先在电脑端的根会话里发送一条消息。

配对区域无法显示时，可在**运行 DSH 的电脑上**打开[备用配对页](http://127.0.0.1:4196/)。使用手机时请保持电脑端 DSH 运行。

## 手机端功能

| 场景 | 可以做什么 |
| --- | --- |
| 管理会话 | 搜索、新建、重命名、分叉、归档和恢复会话，查看历史、图片、工具调用及结果。 |
| 跟进任务 | 实时查看回答，中断当前回合，排队发送消息，将排队消息改为立即转向，或撤回排队消息。 |
| 审批和提问 | 允许一次、拒绝或回答问题。表单支持多选和自定义答案。 |
| 文件与附件 | 上传附件，用 `@` 搜索文件和文件夹，读取授权目录内的文件。PDF 能否解析取决于 DSH 和所选模型。 |
| 模型与 Agent | 切换模型、选择可用的推理档位、切换主 Agent 预设、执行支持的斜杠命令。 |
| 后台任务 | 查看会话目标和任务，读取 Bash 或 PowerShell 输出，停止任务，或将允许分离的前台任务转入后台。 |

### 审批会出现在哪里？

只要有手机保持实时事件连接，根会话的审批和提问就会交给手机处理，桌面端不会同时弹出。最后一台手机断开后，未处理的请求会交还 DSH。锁屏或切到后台可能中断连接。手机上的“允许一次”不会产生永久授权。

### 手机能读取哪些文件？

桥接按文件请求中的 `location[directory]` 校验权限：该目录必须是某个未归档根会话的会话目录，且该会话已关联 DSH 工作区、目录位于该工作区的项目目录内。自动授权不再取决于手机最近打开了哪个会话。系统盘等磁盘的根目录和用户主目录不会自动开放。

在手机上新建会话或选择文件夹不会授予读取权限。目录选择器仍可显示其他位置的子目录名。**所有已配对手机都能读取 `fileRoots` 中额外授权的目录。** 这些规则只约束桥接提供的直接文件访问，DSH 工具仍遵循自身权限。

单次上传或读取上限为 64 MiB。每条消息最多包含 16 个附件或引用，普通文件合计不超过 64 MiB。JSON 请求体另有 64 MiB 上限，Base64 编码也会占用这部分空间。

## 配置

在 DSH 中覆盖插件的 `config` 字段。默认配置见 [cordis.patch.yml](cordis.patch.yml)。

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `host` | `0.0.0.0` | 监听地址。使用本机反向代理时，可设为 `127.0.0.1`，仅接受本机连接。 |
| `port` | `4196` | 电脑端 HTTP 端口。 |
| `publicUrl` | 空 | 写入配对信息的外部地址，例如 `https://bridge.example.com`。只使用协议、主机和端口。此项不会创建隧道或启用 TLS。 |
| `pairingTtlSeconds` | `300` | 未使用的配对码有效期，单位为秒。 |
| `tokenTtlHours` | `720` | 配对凭据有效期，单位为小时。重启 DSH 会清空全部凭据。 |
| `fileRoots` | `[]` | 额外授权的绝对目录列表，例如 `['D:/Projects/example']`。 |

**远程访问。** 请使用 HTTPS，仅转发 `/auth/connect/*` 和 `/api/*`，包括 `/api/event` 的 SSE 实时连接。不要对外代理 `/` 或 `/pairing/*`。保留原始 Host 或转发头，避免把外部请求伪装成本机回环请求。

**手机丢失时**，在配对页点击 **断开所有手机**。这会吊销全部凭据、作废未使用的配对码并关闭现有实时连接。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 扫码后无法连接 | 刷新二维码，检查 Wi-Fi 是否开启设备隔离、配对地址是否正确，以及电脑防火墙是否允许该端口入站。 |
| 重启后提示未授权 | 凭据仅保存在内存中，请重新扫码。 |
| 文件预览提示“服务器未接受此设备的密码” | 手机 App 会把 403 和 401 都显示成这句话。确认文件位于已关联 DSH 工作区的未归档根会话目录内，其他目录需加入 `fileRoots`；若刚重启或重载过 DSH，请重新扫码。 |
| 删除会话返回 409 | DSH 仍占用写入句柄时，可先归档，等句柄释放后再删除。 |
| 命令为空或没有推理档位 | 在同目录打开一个根会话。可选推理档位取决于模型提供方。 |

插件暂不支持直接启动新 Shell、移动会话、撤销或重做、语音通话和推送通知。压缩会话需要 DSH 启用 `compaction` 服务。部分新功能尚未完成 Android 和 iOS 真机界面验证。

## 开发与反馈

如需修改代码，请克隆仓库。

```sh
git clone https://github.com/Leon426/dsh-opencode-mobile-bridge.git
cd dsh-opencode-mobile-bridge
```

安装 Node.js 和 npm 后，在仓库根目录运行 `npm test`。四组离线测试使用临时目录、模拟服务和本机回环 HTTP，无需配对手机。

- 查看[已知问题](KNOWN_ISSUES.md)和[使用与验证说明](docs/DETAIL.md)。
- [提交问题](https://github.com/Leon426/dsh-opencode-mobile-bridge/issues)时请附上版本、复现步骤和 HTTP 状态码。请先遮挡二维码、配对链接、凭据、个人文件路径和会话内容。

## 许可

本项目采用 [MIT 许可证](LICENSE)。内置二维码编码器为 Kazuhiko Arase 开发的 [qrcode-generator 1.4.4](vendor/QRCODE-NOTICE.txt)。
