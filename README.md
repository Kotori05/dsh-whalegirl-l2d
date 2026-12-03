# DeepFish 桌宠 · DSH 插件

DeepFish 是一个大肥鱼桌宠，可以悬浮在桌面，也可以嵌入 DeepSeek Harness（DSH）网页。支持 Agent 工作事件、待机动作、小剧场、临时配饰和带动作的说话气泡。

## 安装

在 DSH 插件管理器的 npm 安装入口输入 `dsh-deepfish-desktop-pet`，或在终端运行：

```sh
dsh plugin --profile web add dsh-deepfish-desktop-pet
```

该包面向提供 Web 界面的 DSH Profile，已在 DSH `0.2.1-rc.4` 验证。Windows 10/11 x64 支持独立悬浮窗口。启动 DSH 后，叫 DeepFish 出来，或使用 `show`。在桌宠上短按右键可打开菜单，选择「网页内嵌」，或直接调用 `deepfish_presentation` 切换显示位置。

如已在同一个 Profile 安装过 `@local/deepfish-desktop-pet`，先通过插件管理器移除旧的本地链接，再安装 npm 版。桌宠的设置和记忆保存在 DSH 数据目录。

## 可选的 Live2D 画面

安装后可以直接使用内置矢量角色。缺少 Live2D 模型或渲染器时，已登录的 DSH 网页右下角会显示安装指南，列出获取入口和实际放置目录。准备好后重启桌宠。独立悬浮窗口可复用 DSH 的 Electron，也可按插件配置在首次使用时下载。

本仓库与 npm 包分发插件代码和矢量角色。Live2D 模型、Cubism SDK、编译后的渲染器和 Electron 需单独获取。相关目录与链接见 [DSH 网页内嵌说明](docs/dsh-page-mode.md)。

## 用法和开发

- [动作、配饰和小剧场](docs/actions.md)
- [显示模式、窗口与安装提示](docs/dsh-page-mode.md)
- [版本记录](CHANGELOG.md)

从本仓库检出源码后可运行 `npm test`。如需在 DSH 中试用本地改动，可使用 `dsh plugin --profile web add "link:<本仓库绝对路径>"`。

## 许可与署名

这是基于 [Rockau 的 DeepFish-desktop-pet](https://github.com/Rockau/DeepFish-desktop-pet) 的 DSH 适配项目，完全插件化方便一键安装使用。插件代码沿用 [PolyForm Noncommercial 1.0.0](LICENSE)。上游在 [NOTICE](NOTICE) 中标明角色设定采用 CC BY-NC-SA 4.0，配布模型另有作者的使用须知。本包提供模型作者的获取入口，保留原作者署名。这是非官方同人项目，与深度求索（DeepSeek）无隶属关系。
