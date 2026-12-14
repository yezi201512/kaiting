# 你还是剁手吧

[![CI](https://github.com/yezi201512/kaiting/actions/workflows/ci.yml/badge.svg)](https://github.com/yezi201512/kaiting/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-7A3E86.svg)](LICENSE)

想买又下不了手？开个庭，让朋友来判。

一个朋友之间用的小网页：你写下想买的东西，把链接发给朋友，他们当陪审员，判你「准了」还是「驳回」，还可以留下意见。不用注册，不用下载。

**在线体验：<https://kaiting.aixing.app>**

<p>
  <img src="docs/images/desktop.jpg" alt="电脑上的首页：法庭场景里，戴手铐的小猫站在被告席后面" width="62%">
  <img src="docs/images/mobile.jpg" alt="手机上的发起页：法庭画面固定在顶部，下面是填写表单" width="27%">
</p>

[English](#english)

## 功能

- **开庭**：写下想买什么、涉案金额（欧元、人民币、美元、日元、港币）、辩护词和替代品。证物可以选一个图标，也可以传一张照片（在浏览器里先压缩）。
- **投票**：陪审员可以留名，也可以匿名；一人一票，不能更改。投完还能追加意见，每人最多 5 条。
- **看判决**：投过票的人才能看到别人的判决，避免跟风。被告随时都能看到。被告可以结案，也可以删除整个案子。
- **分享**：一键复制邀请语和链接，支持系统分享面板和微信转发；还能在浏览器里生成一张带二维码的长图海报。
- **一点小动画**：被告是一只又穷又惨的小猫。投票后法官连敲两下法槌，小猫要么被当庭释放，要么放下执念、头顶光环。开了「减少动态效果」的设备上不播动画。

没有登录系统。「一人一票」靠的是浏览器里随机生成的编号，再加上按 IP 限制频率（同一个 IP 对同一个案子每小时最多 15 票）。换浏览器或开无痕模式可以手动多投一两票，对朋友之间的玩笑局影响不大。

## 技术

- 整个网站是**一个 Cloudflare Worker**，加一个 **D1 数据库**。没有框架，也没有第三方依赖；连二维码都是页面自己生成的。
- 页面是一个 HTML 文件，里面带着样式和脚本；场景图是用代码画的 SVG。
- 没接服务器时，页面以「预览版」运行，数据只存在本机浏览器里。Worker 发网页时注入 `window.JG_API`，页面就切换成正式版。
- 第一次有请求进来时自动建表，不用手动执行 SQL。

```
src/
  index.html      页面（样式、场景图、海报、二维码、全部前端逻辑）
  worker.js       服务器：接口、可见性规则、频率限制
  share.png       分享卡片的小图，也用作网站图标
scripts/build.mjs 把上面三个文件合成 dist/worker.js
test/             接口测试（Node 自带的测试工具 + 内存里的 SQLite 模拟 D1）
docs/             部署步骤、设计说明、接口说明
```

## 本地开发

需要 Node.js 22.13 或更新的版本。

```bash
npm test          # 构建并运行接口测试
npm run build     # 只构建，生成 dist/worker.js
```

直接用浏览器打开 `src/index.html` 就是预览版，可以试遍所有流程（页面上有「换个陪审员」的按钮，方便自己给自己投票）。

想在本地跑完整的 Worker 加数据库：

```bash
npm install
npx wrangler dev  # 会自动先构建，并在本地模拟一个 D1
```

## 部署

两种方式，详见 [docs/部署步骤.md](docs/部署步骤.md)：

1. **在 Cloudflare 后台粘贴**：不用装任何东西。从 [Releases](https://github.com/yezi201512/kaiting/releases) 下载 `worker.js`（或自己 `npm run build`），建一个 D1 数据库和一个 Worker，绑定变量名 `DB`，把代码贴进去部署。
2. **用 wrangler**：在 `wrangler.toml` 里填上自己的 D1 数据库编号，运行 `npm run deploy`。

后台变量（都是可选的）：

| 变量 | 作用 |
|---|---|
| `CONTACT_EMAIL` | 隐私政策页上的联系邮箱 |
| `CONTACT_WECHAT` | 隐私政策页上的微信号 |
| `IP_SALT` | 计算 IP 指纹用的密钥，建议设成一串随机字符 |

## 隐私

- 服务器不保存 IP 本身，只保存加盐后的指纹，用来限制频率。
- 匿名投票不记录任何名字，对被告也是匿名的。
- 浏览器编号是随机生成的，和任何身份信息都没有关联。
- 页面唯一的第三方请求是 Google Fonts。

完整说明见网站上的「隐私政策」页（就在 `src/index.html` 里）。

## 参与

欢迎提 Issue 和 Pull Request，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

[MIT](LICENSE)

---

## English

**你还是剁手吧** ("Just don't buy it") is a tiny web app for friends. You describe something you're tempted to buy and send the link to your friends. They act as the jury and vote **准了** (approved) or **驳回** (rejected), optionally leaving a comment, anonymously or under a name. The UI is in Chinese.

- One Cloudflare Worker with the page inlined, plus a D1 database. No frameworks or runtime dependencies.
- Without a backend the page runs as a local-only preview (localStorage).
- One vote per browser (random visitor ID) plus a per-IP rate limit; the server stores only salted IP hashes.
- `npm test` builds `dist/worker.js` and runs the API tests against an in-memory SQLite stand-in for D1.
- Deploy by pasting `dist/worker.js` into the Cloudflare dashboard, or with `npm run deploy` (wrangler).

Licensed under MIT.
