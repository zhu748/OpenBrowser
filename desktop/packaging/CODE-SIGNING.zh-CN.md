# 正式代码签名与公证配置指南

本文档说明 OpenBrowser 重构版在具备正式证书后，如何以 **fail-closed（缺证即停、绝不伪造/自签名）** 方式完成 Windows Authenticode 签名与 macOS Developer ID 签名、公证及装订（stapling）。

## 安全原则

- 严禁使用自签名证书或 ad-hoc 签名冒充正式发行签名。
- 严禁在仓库、日志、脚本或工单中明文写入私钥、`.pfx`/`.p12` 或口令。
- 所有签名脚本在缺少证书或验签失败时立即以非零状态退出。

## Windows（Authenticode）

脚本：[Sign-ReleaseBinary.ps1](file:///home/antigravity/OpenBrowser/desktop/packaging/windows/Sign-ReleaseBinary.ps1)

所需 GitHub Actions Secrets（或本地环境变量）：

| Secret / 变量 | 说明 |
| --- | --- |
| `WINDOWS_CERT_PFX_BASE64` | 正式 OV/EV 代码签名证书 `.pfx` 的 Base64 编码 |
| `WINDOWS_CERT_PASSWORD` | `.pfx` 文件密码 |

执行流程：

1. 自动定位 Windows SDK `signtool.exe`（`x64`）。
2. 将 Base64 解码至临时目录并在 `finally` 中立即删除。
3. 使用 `/fd SHA256 /tr http://timestamp.digicert.com /td SHA256` 执行时间戳签名（或通过 `-Thumbprint` 使用系统证书库）。
4. 使用 `signtool verify /pa /all /v` 与 `Get-AuthenticodeSignature` 强制校验 `Status -eq 'Valid'` 及时间戳证书存在。
5. 可选输出包含 SHA-256、证书 Subject、Thumbprint 的 JSON 回执。

## macOS（Developer ID + Notarization）

脚本：[sign-and-notarize.sh](file:///home/antigravity/OpenBrowser/desktop/packaging/macos-preview/sign-and-notarize.sh)

所需 GitHub Actions Secrets（或本地环境变量）：

| Secret / 变量 | 说明 |
| --- | --- |
| `MACOS_CERT_P12_BASE64` | `Developer ID Application` 证书 `.p12` 的 Base64 编码 |
| `MACOS_CERT_PASSWORD` | `.p12` 密码 |
| `MACOS_SIGN_IDENTITY` | 必须以 `Developer ID Application:` 开头的签名身份 |
| `APPLE_ID` | Apple Developer 账号邮箱 |
| `APPLE_APP_PASSWORD` | App 专用密码（非主密码） |
| `APPLE_TEAM_ID` | 10 位 Apple Team ID |

执行流程：

1. 在临时目录创建一次性钥匙串（随机密码）并在 `trap EXIT` 中销毁钥匙串与临时 `.p12`。
2. 执行 `codesign --force --deep --options runtime --timestamp` 并用 `codesign --verify --deep --strict --verbose=2` 验证。
3. 使用 `ditto -c -k --keepParent` 打包并调用 `xcrun notarytool submit --wait` 提交公证。
4. 调用 `xcrun stapler staple`、`xcrun stapler validate` 与 `spctl --assess --type exec -vvv` 完成装订与 Gatekeeper 校验。

## 手动触发工作流

工作流：[wails-signed-release.yml](file:///home/antigravity/OpenBrowser/.github/workflows/wails-signed-release.yml)

- 仅支持 `workflow_dispatch` 手动触发，不会在普通 push 上执行，也不会自动发布正式 GitHub Release。
- 选择 `windows-x64` 或 `macos-arm64` 后，若任意所需 Secret 未配置，流程会在构建前立即失败并列出缺失变量名。
