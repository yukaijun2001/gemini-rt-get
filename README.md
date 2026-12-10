# gemini-rt-get

批量导入 Google 账号，自动完成 Antigravity OAuth 登录并提取 refresh token（RT）。

## 付费模式（必读）

项目内置「按次付费」：打开首页先进入 `/pay` 购买页，支付成功并绑定当前浏览器后才能使用操作页；每次**成功提取**扣 1 次，失败自动退回。

- 单价：默认 1 USDT / 次（后台「收款设置」可改）
- 收款：`USDT` 多网络（TRC20 / BEP20 / Polygon / ERC20），在后台「收款设置」启用并填写地址
- 订单有效期：默认 30 分钟（后台可改）
- 数据：`data/app.sqlite`（订单、使用次数、会话；勿删）

### 1. 在管理后台配置收款

所有支付配置都在网页里填写，保存在本地数据库 `data/app.sqlite`，不写入 `.env`，保存后即时生效、无需重启。

1. 启动服务后访问 `/admin`，首次会要求设置后台密码（至少 8 位），设置后即登录；后续使用该密码登录。
2. 打开「收款设置」标签页。
3. 填写 **收款地址**（Binance → 钱包 → 现货 → 充值 → USDT → TRC20 地址）。
4. 如需自动确认到账，再填写 Binance API Key / Secret（API 权限只开「允许读取」，不要开交易和提现，并绑定服务器出口 IP）。
5. 保存后打开 `/pay` 验证地址是否显示正确。

两种运行模式：

- **只填收款地址**：用户转账后订单不会自动变为已支付，需要管理员在「订单」里手动补单。
- **同时填 API Key / Secret**：系统每 20 秒查询一次 Binance 充值记录，自动匹配金额并开通。

> 本地演示可打开「测试模式」，支付页会出现「模拟支付」按钮，不会查询真实链上数据；生产环境请关闭。

### 2. 使用流程

1. 用户打开站点 → 自动跳转 `/pay`。
2. 选择支付网络和购买次数 → 生成订单 → 页面显示应付金额、对应网络地址和二维码。
3. 用户链上转账后：配置了 API 的自动匹配充值并开通；没配 API 的由管理员在订单里手动补单。未支付订单可在支付页手动取消。
4. 到账后跳转操作页，顶部显示「剩余次数」。
5. 管理员访问 `/admin`：查看订单、手动补单、删除未支付订单（二次确认）、查看未匹配充值。

### 3. 授权链接（免付款访问）

管理后台 →「授权链接」可以生成临时访问链接：

- 设置备注、可开槽位数量、有效时长（小时）
- 复制链接发给用户，用户打开后自动绑定当前浏览器并进入操作页
- 链接到期自动失效；后台删除链接后立即失效并踢出已绑定用户
- 每条链接只绑定一个浏览器，不能多人共用

### 4. 本地联调

启动后在 `/admin` →「收款设置」勾选「测试模式」并保存，支付页会出现「模拟支付」按钮，可在不产生真实转账的情况下走完整流程：

```bash
npm start
```

测试完成后记得关闭「测试模式」。

### 5. 注意事项

- 务必按用户订单选择的网络核对到账；用户转错网络/币种无法自动入账，需要在 `/admin` 的「未匹配充值」里人工处理。
- 同一个充值地址下靠「金额 + 时间」匹配订单；用户可回填 TxID 精确验证，建议引导用户填写。
- 加密货币转账不可撤销；退款政策由管理员人工处理。
- `data/app.sqlite` 包含订单与使用次数数据，迁移服务器时请一并备份。
- 反向代理（Nginx / Caddy）请透传 `X-Forwarded-Proto: https`，应用会据此给登录 Cookie 加 `Secure`；站点请全程使用 HTTPS。
- 升级前的历史任务没有归属会话，不会展示给付费用户；原始记录仍保留在 `data/jobs.json`。

## 一键部署

```bash
git clone https://github.com/yukaijun2001/gemini-rt-get.git
cd gemini-rt-get
./deploy.sh
```

脚本会依次完成：

- 自动安装缺失的 git / curl / Docker（Linux 用官方脚本，macOS 需已装 Docker Desktop）
- 拉取 `main` 最新代码（`git reset --hard origin/main`，本地改动会被覆盖）
- 检测服务器局域网 IP，自动生成 `.env` 并注入端口和 IP
- 构建并启动容器、放行 ufw 端口、等待健康检查通过
- 输出本机/局域网/公网地址和管理后台入口
- 首次部署后访问 `/admin`，在「收款设置」填写收款地址即可开始收款

端口默认 `20000`，可用 `PORT=8080 ./deploy.sh` 修改；应用目录默认脚本所在目录，可用 `APP_DIR=/opt/gemini-rt-get` 指定。
浏览器并发槽位默认 2，可用 `CONCURRENCY=3 ./deploy.sh` 或写在 `.env` 中调整（建议不超过 5）。

## Docker 使用（推荐）

可选：复制模板调整端口/并发（无需填 OAuth 凭证）：

```bash
cp .env.example .env
```

```bash
./scripts/docker-up.sh
```

脚本会自动探测服务器局域网 IP 并打印访问地址（如 `http://192.168.1.10:20000`）。也可以手动指定：

```bash
HOST_IP=192.168.1.10 docker compose up -d --build
```

不指定 IP 时直接 `docker compose up -d --build` 也能用，页面打开后会显示当前实际访问地址。

```bash
docker compose logs -f      # 查看启动日志
docker compose down         # 停止
```

镜像内用 Xvfb 提供虚拟显示，Chrome 仍在有头模式运行（仅最小化），避免无头浏览器被风控。

## 本地使用

```bash
npm install
npm start
```

默认端口 20000，可用 `PORT=xxxx` 覆盖。按行粘贴账号：

```
邮箱----密码----2FA密钥
```

2FA 密钥支持 Base32（空格可有可无）或 `otpauth://totp/...?secret=...` 链接。点「开始提取」后：

- 每个槽位只放一个账号；槽位上限等于累计购买次数，达到上限后「+ 添加槽位」会自动禁用；任务按 `CONCURRENCY`（默认 2）并行执行，超出排队。
- 某个槽位失败后可单独「重置」，不影响其他槽位。
- 浏览器以有头模式启动后立即最小化（CDP `windowState: minimized`），每个账号单独 profile。
- 自动填邮箱/密码，选择「身份验证器」，用本地算法生成 TOTP，完成同意页。
- 捕获 `http://localhost:20000/oauth-callback` 的授权码，用 Antigravity client 兑换 RT。
- 结果以卡片展示，可一键复制；失败时保留页面截图（`recordings/<任务ID>.png`）。

账号按提交顺序串行处理，重启服务会清空任务记录，`recordings/` 与 `profiles/` 可随时删除。

## 说明

- 复用 antigravity2api 的 Antigravity `client_id` / `client_secret` 与 `localhost:20000` 回调，不做 projectId / 配额校验。
- 登录入口使用标准 `https://accounts.google.com/o/oauth2/v2/auth`，每次都会生成新的 `dsh` 会话；直连 v3 `accountchooser` 固定链路容易 400。
- 输出仅为 RT，用于后续 `oauth2.googleapis.com/token` 刷新 access token。
