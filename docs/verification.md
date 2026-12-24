# Frame 3.2 验证范围

- macOS 原生版：已运行实际转换与重新导出，包含透明 PAG 解码验证。
- Windows 共享实现：在 macOS 上用 Electron 45.1.0、FFmpeg 8.1 运行全部五类转换，验证实际桌面 IPC、文件导入、设置变更、重新导出、取消和界面切换。
- PAG 写入模块：用独立 libpag 解码，检查原尺寸、帧率、时长、颜色及 alpha；覆盖奇数尺寸、透明帧、半透明和倒序定位。
- Windows 打包产物：Electron 45.1.0 x64、FFmpeg 9.0 BtbN shared 20261029；检查 PE 架构、DLL 依赖、ASAR 内容、NSIS 完整性及解包内容哈希。
- **未完成**：Windows 真机上安装、运行和卸载验证；商业代码签名及 macOS 公证。

以上是已有交付版本的验证记录，不代表每次提交都会自动完成这些检查。功能修改后请按改动范围重新验证。

## 3.3 新增验证

新增 SVGA / PAG → PNG 序列：测试原尺寸全帧导出、降低帧率、缩小尺寸、透明 / 半透明像素、同名不覆盖、设置变更后重新导出及取消。测试代码见 tests/png-export.electron.cjs；需要提供有权使用的透明 SVGA / PAG 测试素材。Windows 真机验证仍待完成。

## 3.4 图片压缩

使用程序生成的静态图片测试：PNG 优化前后 RGBA 像素完全一致；透明 WebP alpha 一致；JPEG 白底、EXIF 方向、画质档位重导出、混合格式批量、尺寸调整、取消、同名不覆盖、已优化图片保留原文件、动态和损坏图片拒绝均通过。原生 macOS WebKit 与 Electron 共享实现分别验证；八种空状态在 1240×820 / 900×560 检查通过。Windows 包尚未完成真机运行验证。

## 3.5 PNG 序列合成

使用同尺寸的合成素材测试 PNG 多选、文件夹导入、含两位数字和大写扩展名的文件顺序及尺寸不一致时的提示。macOS 原生版与 Electron 实现各输出 SVGA 和 PAG，再解码检查 65×49 像素、12 fps、帧数、画面顺序和透明度。SVGA 样本像素值一致，PAG 在视频编码容差内。另验证了调整帧率后重新导出以及旧文件保留。

原有 SVGA / PAG → PNG 序列用 100 帧样本复测，覆盖原始导出、降采样、半透明像素与取消。图片压缩集成测试也已复跑。Windows 真机验证待完成。

## 3.6 PNG → HEIC

- 在 macOS 上执行 `tests/png-heic.cjs`，参数依次为 Frame 原生可执行文件和 Electron 可执行文件。先运行 `node windows/render-ui.cjs`，将 `FRAME_TEST_FFMPEG` 指向含 libx265 的 FFmpeg。
- 原生 ImageIO 和 Electron 编码路径均测试 129 × 97 透明 PNG，分别以 20% 和 95% 导出，用 sips 回读，检查原始尺寸、白底、半透明混合、实色区域及同名文件保留。
- Electron 界面测试多选 4 张 65 × 49 PNG、原图预览及调高画质后重新导出，保留全部 8 个 HEIC 文件。尚未在 Windows 真机运行。
