# MiPlay Multi-Room 全屋妙播发送端（Electron + C++20 跨平台核心）

一款不依赖 MIUI / HyperOS 系统组件的小米妙播（MiPlay）独立多设备全屋同步音频发送端。

- **表现层**：Electron + React + TypeScript + Vite（支持 Windows / macOS / Linux 三端桌面应用）
- **核心引擎**：独立无 GC 停顿的 C++20 `miplay-core`（CMake 构建，提供本地 WebSocket Sidecar 与跨平台 C-ABI，后续可无缝交叉编译复用到 Android / iOS）
- **协议文档**：
  - 总体架构设计：[docs/MIPLAY_SENDER_DESIGN.md](docs/MIPLAY_SENDER_DESIGN.md)
  - 实机抓包字节级协议规范：[docs/PROTOCOL_WIRE_SPEC.md](docs/PROTOCOL_WIRE_SPEC.md)

## 核心特性

1. **多设备毫秒级全屋同步（Multi-Room Sync）**
   - 内置实机实证的 **40 字节 UDP `TimerService` 主时钟校时服务器**，通过 RTSP M1 `wfd_timer_server_port` 下发给全屋所有接收端。
   - 统一主时钟 `MasterMediaClock` 与会话全局基准 `TIME_OFFSET`，保证中途热加入的音箱也能与现有音箱比特级对齐 PTS。
   - 支持 **单设备 `-300ms ~ +300ms` 延迟微调**（1ms 步进），消除不同型号音箱/电视的硬件 DAC 固有延迟差。
   - **一源多发零重复打包**：无偏置节点共享同一份 MPEG-TS（PAT `0x0000` / PMT `0x0100` / PCR `0x1000` / Audio PES `0x1100`）+ RTP-over-TCP（`PT=33` / `SSRC=0xDEADBEEF`），单节点异常自动隔离不卡顿其他房间。
2. **双模式音源采集**
   - **系统全局环回抓音**（Linux PipeWire/PulseAudio Monitor；Windows WASAPI / macOS ScreenCaptureKit 预留统一接口）
   - **内置无损 WAV 播放器** + **柔和全屋同步校准测试音** + 16 段实时频谱
3. **局域网发现 + 手动添加**
   - 自动在 UDP `5355`（`_miplay_lan._tcp.local.`）与 UDP `5353` 扫描设备，支持网卡选择与手动添加 IP:Port。

## 快速构建与运行

### 1. 编译 C++20 核心引擎与单元测试
```bash
cmake -S core -B core/build -DCMAKE_BUILD_TYPE=Release
cmake --build core/build -j$(nproc)
ctest --test-dir core/build --output-on-failure
```

### 2. 启动 Electron 全屋控制台
```bash
cd desktop
npm install
npm start
```

### 3. 全平台打包
```bash
cd desktop
npm run dist:linux   # AppImage / deb
npm run dist:win     # Windows NSIS 安装包
npm run dist:mac     # macOS DMG
```

## 音流 · 全屋收发一体

两端共用 `soundflow-android/web` 的四栏界面。Android 通过 JNI 装载
`libsoundflow.so`，其中包含 Rust MiPlay 接收以及两端共用的 MPEG-TS、
RTP 和校时模块。Windows 的 `soundflow-core.exe` 在同一进程内运行 Rust
MiPlay、DLNA 接收和 C++ 发送引擎。桌面发送支持从 Windows 10 Build 20348
起使用进程树环回采集。选择全局内录时由系统音频混音层排除内核进程的接收输出。

```bash
npm ci --prefix soundflow-android/web
python3 build.py --dry-run
python3 build.py
cargo test --locked --manifest-path soundflow-android/Cargo.toml --workspace
```

根目录构建脚本默认生成 Windows x64 便携 ZIP 和四个 Android APK（ARM64、ARM32、x86、x86_64）。
Android 包位于 `release/android/`，Windows 包位于 `release/windows/`。两端构建清单记录文件和校验值。
可用 `--target android-arm32`、`--target android-x86` 或 `--target android-x86_64` 单独构建对应的 APK。
Windows 便携 ZIP 使用已有的 Authenticode 签名配置。本地仅需运行目录时可用 `--windows-format dir`。

Android 编译需要 Android 35 平台、NDK、JDK 和 Rust 的
`aarch64-linux-android`、`armv7-linux-androideabi`、`i686-linux-android` 和 `x86_64-linux-android` 目标。
标准 APK 支持 Android 10 及以上。升级已有安装时，用
`SOUNDFLOW_KS_FILE`、`SOUNDFLOW_KS_ALIAS`、`SOUNDFLOW_KS_PASS` 传入原签名。
Android 6 兼容包使用 `soundflow-android/scripts/build_android6_x86.py` 构建，`--arch` 可选 `x86` 或 `x86_64`。
应用内录按 UID 采集，受目标应用的 Android Playback Capture 策略约束，本机继续发声。
ADB 免投屏可在具备音频路由权限的机型上仅将指定应用的声音送往音箱，停止发送时释放该路由。

在 Windows 上安装 CMake、Visual Studio C++ 工具链、Windows SDK、NSIS 及 Rust
的 `x86_64-pc-windows-msvc` target，执行 `python desktop/package_windows.py`。
Linux 交叉构建使用 `desktop/build_windows.sh`，需要 Zig、MinGW-w64、NSIS
和 Rust 的 `x86_64-pc-windows-gnu` target。也可用
`package_windows.py --rust-core <exe> --sender-dll <dll>` 打包已经交叉编译的二进制。
`--electron-dist` 可指定本地 Windows x64 Electron 目录或 ZIP。

[各版本安装包](https://github.com/Paramecium-max/sound-share/releases) · [历史提交中文说明](docs/提交记录.md)
