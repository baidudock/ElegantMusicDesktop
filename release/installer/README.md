# MusicFree 安装器

本目录有两类安装包，**共用同一个 AppId**（`{D1286FEF-7F3B-40BA-8881-36005EE2895E}`），
所以两种包可以互相覆盖升级，升级链不断。

| 文件 | 体积 | 说明 |
| --- | --- | --- |
| `MusicFreeSetup-Online-1.0.0-beta.10.exe` | 约 2.3MB | **在线安装器 stub**：安装时从本仓库的 GitHub Release 下载完整程序包 `MusicFree-payload.7z` 再解压 |
| `build-offline-installer.iss` | 编译产物约 80MB | **离线安装器**：把程序直接打进安装包，可离线安装。产物 `MusicFreeSetup-1.0.0-beta.10.exe` 作为 Release 资产发布，不入库（单文件太大） |

## 为什么在线安装器用 stub

- 完整程序约 274MB（未压缩），GitHub 提交单文件上限 100MB；离线安装包虽可提交，
  但每次发版都会往 git 历史里永久追加一个几十 MB 的二进制 blob，克隆越来越慢。
- stub 只有 2.3MB，提交进仓库毫无负担；payload 作为 Release 资产（单文件上限 2GB）不占 git 历史。
- 离线安装器仍然保留，作为 Release 资产发布：应用内自动更新在安装版上会直接下载并静默运行它。

## 使用

1. 双击 `MusicFreeSetup-Online-1.0.0-beta.10.exe`。
2. 保持联网，向导会自动下载程序包（约 69MB，走 GitHub CDN；**大陆网络直连失败时请开代理**）。
3. 选择安装方式：管理员安装到 Program Files，或免管理员安装到用户目录。
4. 安装完成后可直接启动 MusicFree。

payload 固定下载地址（写死在 `.iss` 里）：
`https://github.com/baidudock/ElegantMusicFreeDesktop/releases/download/mf-v1.0.0-beta.10/MusicFree-payload.7z`

## 构建 / 发版流程（维护者）

前置：`npm run package`（产物在 `out\MusicFree-win32-x64\`）、Inno Setup 6.7+
（`ISCC.exe`，可用 `winget install JRSoftware.InnoSetup`）。

1. **打 payload**（从打包产物直接取，与 CI 的便携 zip 同源）：

   ```powershell
   Push-Location out\MusicFree-win32-x64
   & ..\..\release\installer\7z\7zr.exe a -t7z -mx=9 -xr!portable -xr!debug.log ..\..\tmp\MusicFree-payload.7z .\*
   Pop-Location
   ```

   `-xr!portable` 必须带上：便携模式的 `portable` 目录装到安装版会让程序静默切到便携模式，
   `userData` 被重定向，用户的设置和歌单会「消失」。

2. **上传 Release**：
   `gh release create <新tag> out\MusicFree-payload.7z --target master`
   （资产名保持 `MusicFree-payload.7z`，靠 tag 区分版本）。

3. **改 `.iss`**：`PayloadTag`、`MyAppVersion`、`PayloadName`，
   以及 `DownloadPage.Add` 第三参数的 **SHA256**（Inno 下载后自动校验，不符即中止安装）。

4. **编译**：

   ```powershell
   & "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe" build-online-installer.iss
   & "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe" build-offline-installer.iss
   ```

   产物都在 `out\installer\`。在线 stub 复制回本目录提交；离线安装器只作为 Release 资产发布。

5. **AppId 永不更改**：`{D1286FEF-7F3B-40BA-8881-36005EE2895E}`，升级识别依赖它。

## 写 `.iss` 时的两个坑

- **`Excludes` 的多个模式要写在同一对引号里、用逗号分隔**：`Excludes: "portable*, debug.log"`。
  写成 `"portable*", "debug.log"` 会被 Inno 的引号解析器判成
  「Mismatched or misplaced quotes」直接编译失败。
- **`Excludes` 里的 `\*` 也不行**：反斜杠是 Inno 字符串的转义符，`"portable\*"` 同样报引号错误。
  目录用 `portable*` 这种不带反斜杠的前缀通配即可（已验证能连目录带内容一起排除）。

## 内含第三方组件

- `7z\7zr.exe` —— 7-Zip 独立控制台版（LGPL，许可证 `7z\License.txt`），编译进 stub，安装时释放解压 payload。
- `languages\ChineseSimplified.isl` —— Inno Setup 官方仓库的非官方简中翻译（jrsoftware/issrc，tag is-6_7_3）。

## 实测体积与耗时（2026-12-07，v1.0.0-beta.10）

| 项 | 实测 |
| --- | --- |
| 打包产物（未压缩） | 278MB / 1588 文件 |
| `MusicFree-payload.7z`（LZMA2 固体压缩） | **68.5MB**（71,878,026 字节） |
| 便携 zip | **110.7MB**（116,080,700 字节，本地打的；CI 产物约 127MB） |
| 在线 stub | **2.27MB**（2,378,771 字节） |
| 离线安装器 | **79.4MB**（83,252,777 字节） |

payload SHA256：`031976EEBF67013960B33310F23B28D1854E026FCDA3865EDCEB62C50C138372`
（已写死在 stub 的 `DownloadPage.Add` 第三参数，Inno 下载后自动校验，不符即中止安装。）

> 历史记录（2026-12-02，v1.0.0-beta.7）：payload 68.5MB / 便携 zip 110.6MB / 离线安装器 79.3MB。

## 打 payload 时的三个坑

- **7z 是「追加」不是「重建」**：目标文件已存在时 `7zr a` 会往旧归档里加内容，
  产出的包会含旧版本甚至把归档文件自己打进去。**每次打之前先删掉旧的**。
- **`.\*` 在 PowerShell 里不会被展开**：7-Zip 收到的是字面量 `.\*`，会报
  「系统找不到指定的文件」。用 `Get-ChildItem` 拿到文件列表再传进去，
  或在 Bash 里用 `"./*"`。
- **Electron 会在打包目录里写 `.log`**：打包完应用若被启动过，源目录顶层会多出
  一个 `.log`（本例 226MB），`-xr!debug.log` 匹配不到它。要用 `-xr!*.log` 排除，
  否则 payload 会膨胀到 279MB。

## 卸载行为

卸载会**删除整个安装目录**：payload 文件由 7zr 解压而来、不在 Inno 的卸载清单里，
由 `.iss` 的 `CurUninstallStepChanged(usPostUninstall)` 兜底整目录删除
（安全护栏：仅当目录内存在 `MusicFree.exe` 时才执行）。
用户数据在 `%APPDATA%\MusicFree`，卸载**保留**、不删除。

## 与应用内自动更新的关系

应用内「检查更新」（`src/main/updater`）对两种形态都能就地覆盖：

- **便携版**：下载 `MusicFree-<版本>-win32-x64-portable.zip`，解压后用 robocopy 覆盖 `resources/app` 与 `resources/res`；
- **安装版**：同一个 zip，覆盖 `{app}` 目录。因为 `{app}` 默认在 `C:\Program Files`，
  普通令牌写不进去，更新器会自动用 `-Verb RunAs` 提权重跑一次 helper。

两条路径都不需要用户去 GitHub 手动下载 —— 弹窗里点「下载并安装」即可。
