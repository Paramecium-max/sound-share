const { spawn } = require('child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

/**
 * Windows 原生 SMTC (GlobalSystemMediaTransportControlsSessionManager) + 网易云音乐 PC (cloudmusic.exe) + 酷我音乐 PC (kwmusic.exe) 三模桥接：
 * - 优先通过 Windows Runtime SMTC 读取支持 SMTC 的现代播放器（QQ 音乐 / Spotify / 浏览器等）元数据与进度
 * - 当网易云音乐 PC 版（3.x 默认禁用 MediaSessionService）活跃时，通过 OrpheusBrowserHost 窗口标题 + WASAPI 音频会话状态
 *   + 本地 playingList / Cache\Cache\*.info 毫秒级精准提取歌名、歌手、专辑、封面 URL、songId、总时长与播放/暂停进度
 * - 当酷我音乐 PC 版 (kwmusic.exe) 正在运行且活跃时，通过 act.log 与 Kw_Song_Cache 提取元数据与进度
 * - 非 SMTC 播放器统一通过 Win32 系统媒体键支持接收端反向控制（播放/暂停/上一首/下一首）
 */
const PS_SMTC_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @"
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

[Guid("BCDE0395-E52F-467C-8E3D-C4579291692E"), ComImport] class SfMMDeviceEnumerator {}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISfMMDeviceEnumerator { int EnumAudioEndpoints(int dataFlow, int dwStateMask, out ISfMMDeviceCollection ppDevices); }
[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISfMMDeviceCollection { int GetCount(out uint pcDevices); int Item(uint nDevice, out ISfMMDevice ppDevice); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISfMMDevice { int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface); }
[Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISfAudioSessionManager2 { int a(); int b(); int GetSessionEnumerator(out ISfAudioSessionEnumerator SessionEnum); }
[Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISfAudioSessionEnumerator { int GetCount(out int SessionCount); int GetSession(int n, out ISfAudioSessionControl2 s); }
[Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISfAudioSessionControl2 {
    int GetState(out int p); int c1(IntPtr a); int c2(IntPtr a, Guid b); int c3(IntPtr a); int c4(IntPtr a, Guid b);
    int c5(out Guid g); int c6(Guid g, Guid b); int c7(IntPtr a); int c8(IntPtr a);
    int c9([MarshalAs(UnmanagedType.LPWStr)] out string s); int c10([MarshalAs(UnmanagedType.LPWStr)] out string s);
    int GetProcessId(out uint pid); int IsSystemSoundsSession(); int SetDuckingPreference(bool b);
}
[Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISfAudioMeterInformation { int GetPeakValue(out float pfPeak); }

public class SfWinHelper {
    static readonly ConcurrentQueue<string> commands = new ConcurrentQueue<string>();
    static volatile bool inputClosed;
    static Task<int[]> audioTask;
    static int[] audio = new int[] { -1, 0 };

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder strText, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    public static void StartReadingCommands() {
        var thread = new Thread(() => {
            try {
                using (var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8)) {
                    string line;
                    while ((line = reader.ReadLine()) != null) commands.Enqueue(line);
                }
            } catch (IOException) {} finally { inputClosed = true; }
        });
        thread.IsBackground = true;
        thread.Start();
    }

    public static string TakeCommand() {
        string command;
        return commands.TryDequeue(out command) ? command : null;
    }

    public static bool InputClosed { get { return inputClosed && commands.IsEmpty; } }

    public static void SendMediaKey(byte vk) {
        keybd_event(vk, 0, 0, UIntPtr.Zero);
        keybd_event(vk, 0, 2, UIntPtr.Zero);
    }

    public static bool IsProcessRunning(string name) {
        try { return Process.GetProcessesByName(name).Length > 0; } catch { return false; }
    }

    static int[] QueryNeteaseAudio(HashSet<uint> pids) {
        int audioState = -1;
        int audioActive = 0;
        ISfMMDeviceEnumerator en = null;
        ISfMMDeviceCollection col = null;
        try {
            en = (ISfMMDeviceEnumerator)(new SfMMDeviceEnumerator());
            if (en.EnumAudioEndpoints(0, 1, out col) == 0 && col != null) {
                uint cnt = 0; col.GetCount(out cnt);
                Guid iidMgr = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
                for (uint i = 0; i < cnt; i++) {
                    ISfMMDevice dev = null;
                    object o = null;
                    ISfAudioSessionEnumerator se = null;
                    try {
                        if (col.Item(i, out dev) != 0 || dev == null) continue;
                        if (dev.Activate(ref iidMgr, 23, IntPtr.Zero, out o) != 0 || o == null) continue;
                        var mgr = (ISfAudioSessionManager2)o;
                        if (mgr.GetSessionEnumerator(out se) != 0 || se == null) continue;
                        int sc = 0; se.GetCount(out sc);
                        for (int j = 0; j < sc; j++) {
                            ISfAudioSessionControl2 s2 = null;
                            try {
                                if (se.GetSession(j, out s2) != 0 || s2 == null) continue;
                                uint spid = 0;
                                if (s2.GetProcessId(out spid) != 0 || !pids.Contains(spid)) continue;
                                int st = -1; s2.GetState(out st);
                                if (st == 1) audioState = 1;
                                else if (audioState < 0 && st == 0) audioState = 0;
                                var meter = s2 as ISfAudioMeterInformation;
                                if (meter != null) {
                                    float pk = 0f;
                                    if (meter.GetPeakValue(out pk) == 0 && pk > 0.0005f) audioActive = 1;
                                }
                            } finally {
                                if (s2 != null) try { Marshal.ReleaseComObject(s2); } catch {}
                            }
                        }
                    } finally {
                        if (se != null) try { Marshal.ReleaseComObject(se); } catch {}
                        if (o != null) try { Marshal.ReleaseComObject(o); } catch {}
                        if (dev != null) try { Marshal.ReleaseComObject(dev); } catch {}
                    }
                }
            }
        } catch {} finally {
            if (col != null) try { Marshal.ReleaseComObject(col); } catch {}
            if (en != null) try { Marshal.ReleaseComObject(en); } catch {}
        }
        return new int[] { audioState, (audioState == 1 || audioActive == 1) ? 1 : 0 };
    }

    public static object[] GetNeteaseState() {
        var pids = new HashSet<uint>();
        try {
            foreach (var p in Process.GetProcessesByName("cloudmusic")) {
                try { pids.Add((uint)p.Id); } catch {} finally { p.Dispose(); }
            }
        } catch {}
        if (pids.Count == 0) {
            audio = new int[] { -1, 0 };
            audioTask = null;
            return new object[] { false, "", -1, false };
        }

        string bestTitle = "";
        string iconTitle = "";
        try {
            EnumWindows((hWnd, lParam) => {
                uint pid = 0;
                GetWindowThreadProcessId(hWnd, out pid);
                if (!pids.Contains(pid)) return true;
                var cls = new StringBuilder(128);
                GetClassName(hWnd, cls, cls.Capacity);
                string c = cls.ToString();
                if (c != "OrpheusBrowserHost" && c != "icon") return true;
                var txt = new StringBuilder(512);
                int len = GetWindowText(hWnd, txt, txt.Capacity);
                if (len <= 0) return true;
                string t = txt.ToString().Trim();
                if (t.Length == 0 || t == "网易云音乐" || t == "迷你播放器" || t == "桌面歌词" ||
                    t.Equals("NetEase Cloud Music", StringComparison.OrdinalIgnoreCase) ||
                    t.Equals("cloudmusic", StringComparison.OrdinalIgnoreCase)) return true;
                if (c == "OrpheusBrowserHost" && bestTitle.Length == 0) bestTitle = t;
                else if (c == "icon" && t.Length > 0 && iconTitle.Length == 0) iconTitle = t;
                return true;
            }, IntPtr.Zero);
        } catch {}
        if (bestTitle.Length == 0) bestTitle = iconTitle;

        // WASAPI can stall under loopback. Keep at most one sample in flight and never wait here.
        if (audioTask != null && audioTask.IsCompleted) {
            if (audioTask.Status == TaskStatus.RanToCompletion) audio = audioTask.Result;
            audioTask = null;
        }
        if (audioTask == null) audioTask = Task.Run(() => QueryNeteaseAudio(pids));
        return new object[] { true, bestTitle, audio[0], audio[1] != 0 };
    }
}
"@

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function Await-WinRT($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  if ($netTask.Wait(1500)) {
    return $netTask.Result
  }
  return $null
}

[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime] | Out-Null
try {
  $mgr = Await-WinRT ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
} catch { $mgr = $null }

[SfWinHelper]::StartReadingCommands()
$lastSig = ''
$lastNcmSig = ''
$nextPoll = [DateTime]::UtcNow
$nextPing = [DateTime]::UtcNow.AddSeconds(3)
$targetImage = ''
function Selected-Session {
  if (-not $mgr) { return }
  if (-not $targetImage) { return $mgr.GetCurrentSession() }
  $targetName = [IO.Path]::GetFileNameWithoutExtension($targetImage)
  return $mgr.GetSessions() | Where-Object {
    $sourceId = [string]$_.SourceAppUserModelId
    $sourceName = [IO.Path]::GetFileNameWithoutExtension($sourceId)
    $sourceName -eq $targetName -or
      $sourceId -match ('(?:^|[.])' + [regex]::Escape($targetName) + '(?:_|!|$)')
  } | Select-Object -First 1
}

while ($true) {
  $cmdLine = [SfWinHelper]::TakeCommand()
  if ($null -ne $cmdLine) {
    $parts = $cmdLine.Trim().Split(' ')
    $act = $parts[0]
    if ($act -eq 'TARGET') {
      $targetImage = if ($parts.Length -ge 2) {
        [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[1]))
      } else { '' }
      $lastSig = ''
      $lastNcmSig = ''
    } elseif ($act -eq 'REFRESH') {
      $lastSig = ''
      $lastNcmSig = ''
    } elseif ($act -eq 'MEDIAKEY' -and $parts.Length -ge 2) {
      try { [SfWinHelper]::SendMediaKey([byte]([int]$parts[1])) } catch {}
    } else {
      $session = Selected-Session
      if ($session) {
        try {
          if ($act -eq 'PAUSE') { [void](Await-WinRT ($session.TryPauseAsync()) ([bool])) }
          elseif ($act -eq 'RESUME') { [void](Await-WinRT ($session.TryPlayAsync()) ([bool])) }
          elseif ($act -eq 'NEXT') { [void](Await-WinRT ($session.TrySkipNextAsync()) ([bool])) }
          elseif ($act -eq 'PREVIOUS') { [void](Await-WinRT ($session.TrySkipPreviousAsync()) ([bool])) }
          elseif ($act -eq 'SEEK' -and $parts.Length -ge 2) {
            $ms = [int64]$parts[1]
            [void](Await-WinRT ($session.TryChangePlaybackPositionAsync($ms * 10000)) ([bool]))
          }
        } catch {}
      }
    }
    $nextPoll = [DateTime]::UtcNow
  } elseif ([SfWinHelper]::InputClosed) {
    break
  }

  $now = [DateTime]::UtcNow
  if ($now -ge $nextPoll) {
    $nextPoll = $now.AddMilliseconds(750)
    $session = Selected-Session
    $emittedSmtc = $false
    if ($session) {
      try {
        $props = Await-WinRT ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
        $tl = $session.GetTimelineProperties()
        $pb = $session.GetPlaybackInfo()
        $title = if ($props -and $props.Title) { [string]$props.Title } else { '' }
        $artist = if ($props -and $props.Artist) { [string]$props.Artist } else { '' }
        $album = if ($props -and $props.AlbumTitle) { [string]$props.AlbumTitle } else { '' }
        $durMs = if ($tl -and $tl.EndTime) { [int64][Math]::Max(0, $tl.EndTime.TotalMilliseconds) } else { 0 }
        $posMs = if ($tl -and $tl.Position) { [int64][Math]::Max(0, $tl.Position.TotalMilliseconds) } else { 0 }
        $status = if ($pb) { [string]$pb.PlaybackStatus } else { 'Unknown' }
        if ($title) {
          $emittedSmtc = $true
          $payload = @{
            available = $true
            targetImage = $targetImage
            source = [string]$session.SourceAppUserModelId
            title = $title
            artist = $artist
            album = $album
            durationMs = $durMs
            positionMs = $posMs
            paused = ($status -ne 'Playing')
            status = $status
          } | ConvertTo-Json -Compress
          if ($payload -ne $lastSig) {
            $lastSig = $payload
            [Console]::Out.WriteLine("SMTC " + $payload)
            [Console]::Out.Flush()
          }
        }
      } catch {}
    }
    if (-not $emittedSmtc) {
      $kwRun = [SfWinHelper]::IsProcessRunning('kwmusic')
      $empty = @{ available = $false; targetImage = $targetImage; kwmusicRunning = $kwRun } | ConvertTo-Json -Compress
      if ($empty -ne $lastSig) {
        $lastSig = $empty
        [Console]::Out.WriteLine("SMTC " + $empty)
        [Console]::Out.Flush()
      }
      $ncm = [SfWinHelper]::GetNeteaseState()
      $ncmPayload = @{
        targetImage = $targetImage
        running = [bool]$ncm[0]
        windowTitle = [string]$ncm[1]
        audioState = [int]$ncm[2]
        audioActive = [bool]$ncm[3]
        kwmusicRunning = $kwRun
      } | ConvertTo-Json -Compress
      if ($ncmPayload -ne $lastNcmSig) {
        $lastNcmSig = $ncmPayload
        [Console]::Out.WriteLine("NCM " + $ncmPayload)
        [Console]::Out.Flush()
      }
    } else {
      # Force a fresh fallback report the next time native SMTC stops producing a track.
      $lastNcmSig = ''
    }
    if ($now -ge $nextPing) {
      $nextPing = $now.AddSeconds(3)
      [Console]::Out.WriteLine("PING")
      [Console]::Out.Flush()
    }
  }
  Start-Sleep -Milliseconds 80
}
`;

function locateKuwoDataRoot() {
  const candidates = [
    process.env.ALLUSERSPROFILE ? path.join(process.env.ALLUSERSPROFILE, 'Kuwodata', 'kwmusic2013') : '',
    'B:\\ProgramData\\Kuwodata\\kwmusic2013',
    'C:\\ProgramData\\Kuwodata\\kwmusic2013',
    'D:\\ProgramData\\Kuwodata\\kwmusic2013',
  ].filter(Boolean);
  return candidates.find((dir) => fs.existsSync(dir)) || '';
}

function locateKuwoActLog(kuwoDataRoot) {
  const candidates = [];
  if (kuwoDataRoot) {
    try {
      const cfgPath = path.join(kuwoDataRoot, 'Conf', 'User', 'config.ini');
      if (fs.existsSync(cfgPath)) {
        const raw = fs.readFileSync(cfgPath);
        const text = new TextDecoder('gb18030').decode(raw);
        const m = text.match(/^htmlpath=(.+)$/im);
        if (m && m[1]) {
          // htmlpath=<KwMusic>\bin\html\webdata\netsong -> ascend 3 levels to <KwMusic>\bin
          const binDir = path.resolve(m[1].trim(), '..', '..', '..');
          candidates.push(path.join(binDir, 'Log', 'act.log'));
        }
      }
    } catch {}
  }
  candidates.push(
    'C:\\Documents\\酷我音乐 v9.1.0.0\\KwMusic\\Bin\\Log\\act.log',
    'C:\\Documents\\酷我音乐 v9.1.0.0\\KwMusic\\bin\\Log\\act.log',
    'C:\\Program Files (x86)\\kuwo\\kwmusic\\Bin\\Log\\act.log',
    'C:\\Program Files\\kuwo\\kwmusic\\Bin\\Log\\act.log'
  );
  return candidates.find((p) => fs.existsSync(p)) || '';
}

function parseActLogTimestampMs(line) {
  // Format: [][act][11-27 16:24:08.338][KNF]: ...
  const m = line.match(/\[(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/);
  if (!m) return 0;
  const now = new Date();
  const month = Number(m[1]) - 1;
  const day = Number(m[2]);
  const hour = Number(m[3]);
  const min = Number(m[4]);
  const sec = Number(m[5]);
  const ms = m[6] ? Number(m[6].padEnd(3, '0')) : 0;
  const d = new Date(now.getFullYear(), month, day, hour, min, sec, ms);
  return d.getTime();
}

function locateNeteaseDataRoot() {
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'NetEase', 'CloudMusic') : '',
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local', 'NetEase', 'CloudMusic') : '',
  ].filter(Boolean);
  return candidates.find((dir) => fs.existsSync(dir)) || '';
}

function normalizeTrackToken(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, '');
}

function parseNeteaseWindowTitle(rawTitle) {
  const clean = String(rawTitle || '').trim();
  if (!clean) return null;
  const low = clean.toLowerCase();
  if (low === '网易云音乐' || low === 'netease cloud music' || low === 'cloudmusic' || low === '迷你播放器' || low === '桌面歌词') {
    return null;
  }
  const sepIdx = clean.lastIndexOf(' - ');
  if (sepIdx > 0 && sepIdx + 3 < clean.length) {
    return {
      title: clean.slice(0, sepIdx).trim(),
      artist: clean.slice(sepIdx + 3).trim(),
    };
  }
  return { title: clean, artist: '' };
}

class SmtcBridge {
  constructor(onTrackUpdate, log = () => {}) {
    this.onTrackUpdate = onTrackUpdate;
    this.log = log;
    this.proc = null;
    this.available = false;
    this.smtcAvailable = false;
    this.ncmActive = false;
    this.kuwoActive = false;
    this.kwmusicRunning = false;
    this.lastTrack = { available: false };
    this.stdoutBuf = '';
    this.targetImage = '';
    this.fallbackTimer = null;
    this.lastBridgeActivityMs = 0;
    this.stopped = false;
    this.kuwoDataRoot = '';
    this.kuwoActLogPath = '';
    this.kuwoState = {
      key: '',
      title: '',
      artist: '',
      album: '',
      kuwoMusicId: '',
      durationMs: 0,
      anchorEpochMs: 0,
    };
    this.ncmDataRoot = '';
    this.ncmRaw = null;
    this.ncmPending = null;
    this.ncmPlaylistCache = { mtimeMs: 0, size: 0, items: [] };
    this.ncmState = {
      key: '',
      title: '',
      artist: '',
      album: '',
      picUrl: '',
      neteaseSongId: '',
      durationMs: 0,
      paused: false,
      accumulatedMs: 0,
      lastTickEpochMs: 0,
      lastInfoMtimeMs: 0,
    };
  }

  start() {
    if (process.platform !== 'win32' || this.proc) return;
    this.stopped = false;
    this.kuwoDataRoot = locateKuwoDataRoot();
    this.kuwoActLogPath = locateKuwoActLog(this.kuwoDataRoot);
    this.ncmDataRoot = locateNeteaseDataRoot();
    if (!this.fallbackTimer) {
      this.fallbackTimer = setInterval(() => {
        if (this.stopped) return;
        if (!this.proc) {
          this._spawnPowerShell();
          return;
        }
        if (Date.now() - this.lastBridgeActivityMs > (this.bridgeSeenOutput ? 12000 : 45000)) {
          const stale = this.proc;
          this._bridgeLost(stale, 'heartbeat timeout');
          try { stale.kill(); } catch {}
          this._spawnPowerShell();
          return;
        }
        if (this.smtcAvailable) return;
        if (this.ncmRaw?.running) {
          this._syncNeteaseState().catch(() => {});
        } else if (this.kwmusicRunning) {
          this._pollKuwoFallback().catch(() => {});
        }
      }, 750);
    }
    this._spawnPowerShell();
  }

  _bridgeLost(proc, reason) {
    if (this.proc !== proc) return;
    this.log(`[smtc.bridge] ${reason} pid=${proc.pid || '-'}`);
    this.proc = null;
    this.smtcAvailable = false;
    this.ncmRaw = null;
    this.ncmPending = null;
    this.ncmActive = false;
    this.ncmState.key = '';
    this.kuwoActive = false;
    if (this.available) {
      this.available = false;
      this.lastTrack = { available: false, targetImage: this.targetImage };
      this.onTrackUpdate?.(this.lastTrack);
    }
  }

  _spawnPowerShell() {
    if (this.stopped || this.proc) return;
    try {
      const scriptPath = path.join(os.tmpdir(), 'soundflow-smtc-bridge.ps1');
      fs.writeFileSync(scriptPath, '\uFEFF' + PS_SMTC_SCRIPT, 'utf8');
      this.lastBridgeActivityMs = Date.now();
      this.bridgeSeenOutput = false;
      const proc = this.proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
      );
      this.stdoutBuf = '';
      if (this.targetImage) {
        try {
          proc.stdin.write(`TARGET ${Buffer.from(this.targetImage, 'utf8').toString('base64')}\n`);
        } catch {}
      }
      proc.stdin.on('error', () => {});
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        if (this.proc !== proc) return;
        this.bridgeSeenOutput = true;
        this.lastBridgeActivityMs = Date.now();
        this.stdoutBuf += chunk;
        const lines = this.stdoutBuf.split('\n');
        this.stdoutBuf = lines.pop() || '';
        for (const raw of lines) {
          const line = raw.trim();
          if (line === 'PING') continue;
          if (line.startsWith('SMTC ')) {
            try {
              const parsed = JSON.parse(line.slice(5));
              if ((parsed?.targetImage || '') !== this.targetImage) continue;
              if (typeof parsed?.kwmusicRunning === 'boolean') {
                this.kwmusicRunning = parsed.kwmusicRunning;
              }
              this.smtcAvailable = Boolean(parsed && parsed.available && parsed.title);
              if (this.smtcAvailable) {
                this.ncmRaw = null;
                this.ncmPending = null;
                this.ncmState.key = '';
                this.ncmActive = false;
                this.kuwoActive = false;
                this.available = true;
                this.lastTrack = parsed;
                this.onTrackUpdate?.(this.lastTrack);
              } else if (!this.ncmActive && this.kwmusicRunning) {
                this._pollKuwoFallback().catch(() => {});
              }
            } catch {}
          } else if (line.startsWith('NCM ')) {
            try {
              const parsed = JSON.parse(line.slice(4));
              if ((parsed?.targetImage || '') !== this.targetImage) continue;
              if (typeof parsed?.kwmusicRunning === 'boolean') {
                this.kwmusicRunning = parsed.kwmusicRunning;
              }
              this.ncmRaw = parsed;
              if (!this.smtcAvailable) {
                this._syncNeteaseState().catch(() => {});
              }
            } catch {}
          }
        }
      });
      proc.on('error', (error) => this._bridgeLost(proc, error.message));
      proc.on('exit', (code, signal) => this._bridgeLost(proc, `exit ${signal || code}`));
    } catch (error) {
      this.log(`[smtc.bridge] ${error.message}`);
    }
  }

  async _loadNeteasePlaylist() {
    if (!this.ncmDataRoot) this.ncmDataRoot = locateNeteaseDataRoot();
    if (!this.ncmDataRoot) return [];
    const candidates = [
      path.join(this.ncmDataRoot, 'webdata', 'file', 'playingList'),
      path.join(this.ncmDataRoot, 'webdata', 'file', 'queue'),
      path.join(this.ncmDataRoot, 'webdata', 'file', 'history'),
    ];
    for (const filePath of candidates) {
      try {
        const st = await fsp.stat(filePath);
        if (!st.isFile() || st.size <= 2 || st.size > 12 * 1024 * 1024) continue;
        if (this.ncmPlaylistCache.mtimeMs === st.mtimeMs && this.ncmPlaylistCache.size === st.size && this.ncmPlaylistCache.items.length) {
          return this.ncmPlaylistCache.items;
        }
        const raw = await fsp.readFile(filePath, 'utf8');
        const json = JSON.parse(raw);
        const arr = Array.isArray(json?.list) ? json.list : (Array.isArray(json) ? json : []);
        const items = [];
        for (const entry of arr) {
          const t = entry?.track || entry;
          if (!t || !t.name) continue;
          const id = String(t.id || entry?.id || entry?.trackId || '').trim();
          const artists = Array.isArray(t.artists)
            ? t.artists.map((a) => a?.name).filter(Boolean).join(' / ')
            : (Array.isArray(t.ar) ? t.ar.map((a) => a?.name).filter(Boolean).join(' / ') : '');
          const album = String(t.album?.name || t.album?.albumName || t.al?.name || '').trim();
          const picUrl = String(t.album?.picUrl || t.album?.cover || t.al?.picUrl || '').trim();
          const durationMs = Number(t.duration || t.dt || 0) || 0;
          items.push({ id, title: String(t.name).trim(), artist: artists, album, picUrl, durationMs });
        }
        if (items.length) {
          this.ncmPlaylistCache = { mtimeMs: st.mtimeMs, size: st.size, items };
          return items;
        }
      } catch {}
    }
    return this.ncmPlaylistCache.items;
  }

  async _findNeteaseInfoMtime(songIds) {
    if (!this.ncmDataRoot || !songIds.length) return { songId: '', mtimeMs: 0 };
    const cacheDir = path.join(this.ncmDataRoot, 'Cache', 'Cache');
    const idSet = new Set(songIds.filter(Boolean));
    try {
      const names = await fsp.readdir(cacheDir);
      let best = { songId: '', mtimeMs: 0 };
      for (const name of names) {
        if (!name.endsWith('.info') && !name.endsWith('.idx')) continue;
        const dash = name.indexOf('-');
        if (dash <= 0) continue;
        const sid = name.slice(0, dash);
        if (!idSet.has(sid)) continue;
        try {
          const st = await fsp.stat(path.join(cacheDir, name));
          if (st.mtimeMs > best.mtimeMs) {
            best = { songId: sid, mtimeMs: st.mtimeMs };
          }
        } catch {}
      }
      return best;
    } catch {
      return { songId: '', mtimeMs: 0 };
    }
  }

  async _syncNeteaseState() {
    if (this.smtcAvailable) return;
    const targetImage = this.targetImage;
    const targetLower = targetImage.toLowerCase();
    const allowNcm = !targetLower || targetLower.includes('cloudmusic');
    const raw = this.ncmRaw;
    const parsedTitle = (allowNcm && raw?.running) ? parseNeteaseWindowTitle(raw.windowTitle) : null;

    if (!parsedTitle) {
      this.ncmPending = null;
      this.ncmActive = false;
      this.ncmState.key = '';
      if (this.available && !this.kuwoActive) {
        this.available = false;
        this.lastTrack = { available: false, targetImage };
        this.onTrackUpdate?.(this.lastTrack);
      }
      return;
    }

    const now = Date.now();
    const isPaused = raw.audioState === 0 && !raw.audioActive;
    const baseKey = `${parsedTitle.title}|${parsedTitle.artist}`;
    const isNewTrack = this.ncmState.key !== baseKey;

    if (isNewTrack) {
      if (this.ncmPending?.key === baseKey) return;
      const pending = this.ncmPending = { key: baseKey };
      const hadPrevTrack = Boolean(this.ncmState.key);
      let matched;
      let infoHit = { songId: '', mtimeMs: 0 };
      try {
        const playlist = await this._loadNeteasePlaylist();
        const wantTitle = normalizeTrackToken(parsedTitle.title);
        const wantArtist = normalizeTrackToken(parsedTitle.artist);
        const matches = playlist.filter((item) => {
          const artists = item.artist.split(' / ').map(normalizeTrackToken);
          return /^\d+$/.test(item.id) && normalizeTrackToken(item.title) === wantTitle &&
            (!wantArtist || wantArtist === normalizeTrackToken(item.artist) || artists.includes(wantArtist));
        });
        const songIds = [...new Set(matches.map((item) => item.id))];
        if (songIds.length) {
          infoHit = await this._findNeteaseInfoMtime(songIds);
          const id = infoHit.songId || (songIds.length === 1 ? songIds[0] : '');
          matched = matches.find((item) => item.id === id);
        }
        if (this.ncmPending !== pending || this.smtcAvailable || this.targetImage !== targetImage ||
            this.ncmRaw?.windowTitle !== raw.windowTitle || !this.ncmRaw.running) return;
      } finally {
        if (this.ncmPending === pending) this.ncmPending = null;
      }

      let initialPosMs = 0;
      const durMs = matched?.durationMs || 0;
      // On live track switch (hadPrevTrack), always start cleanly at 0ms.
      // Only when attaching mid-song at startup (no previous track), if .info was touched within track duration, estimate elapsed offset.
      if (!hadPrevTrack && infoHit.mtimeMs > 0 && now >= infoHit.mtimeMs) {
        const ageMs = now - infoHit.mtimeMs;
        const maxWindow = durMs > 10000 ? durMs : 300000;
        if (ageMs <= maxWindow) {
          initialPosMs = ageMs;
        }
      }

      this.ncmState = {
        key: baseKey,
        title: matched?.title || parsedTitle.title,
        artist: matched?.artist || parsedTitle.artist,
        album: matched?.album || '',
        picUrl: matched?.picUrl || '',
        neteaseSongId: matched?.id || '',
        durationMs: durMs,
        paused: this.ncmRaw.audioState === 0 && !this.ncmRaw.audioActive,
        accumulatedMs: initialPosMs,
        lastTickEpochMs: now,
        lastInfoMtimeMs: infoHit.mtimeMs || 0,
      };
    } else {
      this.ncmPending = null;
      // Advance elapsed time only while NetEase WASAPI audio session is active (not paused)
      if (!this.ncmState.paused && this.ncmState.lastTickEpochMs > 0) {
        this.ncmState.accumulatedMs += Math.max(0, now - this.ncmState.lastTickEpochMs);
      }
      this.ncmState.paused = isPaused;
      this.ncmState.lastTickEpochMs = now;

      if (this.ncmState.durationMs > 5000 && this.ncmState.accumulatedMs >= this.ncmState.durationMs) {
        this.ncmState.accumulatedMs = this.ncmState.accumulatedMs % this.ncmState.durationMs;
      }
    }

    this.ncmActive = true;
    this.kuwoActive = false;
    this.available = true;
    this.lastTrack = {
      available: true,
      source: 'cloudmusic',
      targetImage: this.targetImage,
      title: this.ncmState.title,
      artist: this.ncmState.artist,
      album: this.ncmState.album,
      picUrl: this.ncmState.picUrl,
      neteaseSongId: this.ncmState.neteaseSongId,
      durationMs: this.ncmState.durationMs,
      positionMs: Math.round(this.ncmState.accumulatedMs),
      paused: this.ncmState.paused,
      status: this.ncmState.paused ? 'Paused' : 'Playing',
    };
    this.onTrackUpdate?.(this.lastTrack);
  }

  async _readLatestKuwoSongId(referenceTimeMs) {
    if (!this.kuwoDataRoot) return '';
    const cacheDir = path.join(this.kuwoDataRoot, 'Res', 'cache', 'Kw_Song_Cache');
    try {
      const names = await fsp.readdir(cacheDir);
      let newest = null;
      for (const name of names) {
        if (!name.toLowerCase().endsWith('.dat')) continue;
        const full = path.join(cacheDir, name);
        try {
          const st = await fsp.stat(full);
          if (st.isFile() && (!newest || st.mtimeMs > newest.mtimeMs)) {
            newest = { full, mtimeMs: st.mtimeMs };
          }
        } catch {}
      }
      if (!newest) return '';
      // Strictly bind Kw_Song_Cache MUSICRID only when modified within +-15s of the ACT:LYRIC event
      // to prevent cross-attaching a stale/pre-buffered song's MUSICRID to the current track.
      if (referenceTimeMs > 0) {
        if (Math.abs(newest.mtimeMs - referenceTimeMs) > 15 * 1000) return '';
      } else if (Date.now() - newest.mtimeMs > 60 * 1000) {
        return '';
      }
      const text = await fsp.readFile(newest.full, 'ascii');
      const m = text.match(/MUSICRID=MUSIC_(\d+)/i);
      return m ? m[1] : '';
    } catch {
      return '';
    }
  }

  async _pollKuwoFallback() {
    if (this.smtcAvailable || this.ncmActive) return;
    const targetLower = (this.targetImage || '').toLowerCase();
    const allowKuwo = this.kwmusicRunning && (!targetLower || targetLower.includes('kwmusic'));
    if (!allowKuwo) {
      if (this.kuwoActive) {
        this.kuwoActive = false;
        this.available = false;
        this.lastTrack = { available: false, targetImage: this.targetImage };
        this.onTrackUpdate?.(this.lastTrack);
      }
      return;
    }

    if (!this.kuwoDataRoot) this.kuwoDataRoot = locateKuwoDataRoot();
    if (!this.kuwoActLogPath || !fs.existsSync(this.kuwoActLogPath)) {
      this.kuwoActLogPath = locateKuwoActLog(this.kuwoDataRoot);
    }
    if (!this.kuwoActLogPath) return;

    let st;
    try {
      st = await fsp.stat(this.kuwoActLogPath);
    } catch {
      return;
    }
    // Only treat Kuwo as active if act.log was touched within the last 6 hours
    if (Date.now() - st.mtimeMs > 6 * 3600 * 1000) return;

    const readLen = Math.min(st.size, 24576);
    if (readLen <= 0) return;
    const fh = await fsp.open(this.kuwoActLogPath, 'r');
    let tailBuf;
    try {
      tailBuf = Buffer.allocUnsafe(readLen);
      await fh.read(tailBuf, 0, readLen, st.size - readLen);
    } finally {
      await fh.close();
    }

    const tailText = new TextDecoder('gb18030').decode(tailBuf);
    const lines = tailText.split(/\r?\n/);

    let foundTitle = '';
    let foundArtist = '';
    let foundLogMs = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('ACT:LYRIC|')) continue;
      const mTitle = line.match(/\|N:([^|]*)/);
      const mArtist = line.match(/\|A:([^|]*)/);
      if (mTitle && mTitle[1].trim()) {
        const candMs = parseActLogTimestampMs(line);
        // Check if this track immediately failed playback (RESFAIL/NoRes + ENDTYPE:1/PT:0)
        let failedImmediately = false;
        let sawNoRes = false;
        for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
          const nextLine = lines[j];
          if (nextLine.includes('ACT:LYRIC|')) break;
          const nextMs = parseActLogTimestampMs(nextLine);
          if (candMs > 0 && nextMs > 0 && (nextMs - candMs) > 3000) break;
          if (nextLine.includes('ACT:RESFAIL|') || nextLine.includes('FAILED:NORES')) {
            sawNoRes = true;
          }
          if (sawNoRes && nextLine.includes('ACT:PLAY_MUSIC|') && (nextLine.includes('|PT:0|') || nextLine.includes('|ENDTYPE:1|'))) {
            failedImmediately = true;
            break;
          }
        }
        if (failedImmediately) continue;
        foundTitle = mTitle[1].trim();
        foundArtist = mArtist ? mArtist[1].trim() : '';
        foundLogMs = candMs;
        break;
      }
    }

    if (!foundTitle) return;
    const kuwoMusicId = await this._readLatestKuwoSongId(foundLogMs);
    const trackKey = `${foundTitle}|${foundArtist}|${foundLogMs}`;

    if (this.kuwoState.key !== trackKey) {
      const now = Date.now();
      const validLogAnchor = foundLogMs > 0 && now >= foundLogMs && (now - foundLogMs) < 30 * 60 * 1000;
      this.kuwoState = {
        key: trackKey,
        title: foundTitle,
        artist: foundArtist,
        album: '',
        kuwoMusicId,
        durationMs: 0,
        anchorEpochMs: validLogAnchor ? foundLogMs : now,
      };
    } else if (kuwoMusicId && !this.kuwoState.kuwoMusicId) {
      this.kuwoState.kuwoMusicId = kuwoMusicId;
    }

    let posMs = Math.max(0, Date.now() - this.kuwoState.anchorEpochMs);
    if (this.kuwoState.durationMs > 5000 && posMs >= this.kuwoState.durationMs) {
      // Handle single-track repeat gracefully
      posMs = posMs % this.kuwoState.durationMs;
    }

    this.kuwoActive = true;
    this.available = true;
    this.lastTrack = {
      available: true,
      source: 'kwmusic',
      targetImage: this.targetImage,
      title: this.kuwoState.title,
      artist: this.kuwoState.artist,
      album: this.kuwoState.album,
      kuwoMusicId: this.kuwoState.kuwoMusicId,
      durationMs: this.kuwoState.durationMs,
      positionMs: posMs,
      paused: false,
      status: 'Playing',
    };
    this.onTrackUpdate?.(this.lastTrack);
  }

  updateEnrichedMeta({ album, durationMs, picUrl }) {
    if (this.ncmActive) {
      if (album && !this.ncmState.album) this.ncmState.album = album;
      if (durationMs > 0 && !this.ncmState.durationMs) this.ncmState.durationMs = durationMs;
      if (picUrl && !this.ncmState.picUrl) this.ncmState.picUrl = picUrl;
    }
    if (this.kuwoActive) {
      if (album && !this.kuwoState.album) this.kuwoState.album = album;
      if (durationMs > 0 && !this.kuwoState.durationMs) this.kuwoState.durationMs = durationMs;
    }
  }

  setTargetImage(image) {
    this.targetImage = image;
    this.smtcAvailable = false;
    this.ncmActive = false;
    this.ncmRaw = null;
    this.ncmPending = null;
    this.ncmState.key = '';
    this.kuwoActive = false;
    this.available = false;
    this.lastTrack = { available: false };
    this.proc?.stdin.write(`TARGET ${Buffer.from(image, 'utf8').toString('base64')}\n`);
    this._syncNeteaseState().catch(() => {});
    this._pollKuwoFallback().catch(() => {});
  }

  refreshNow() {
    this.proc?.stdin.write('REFRESH\n');
    this._syncNeteaseState().catch(() => {});
    this._pollKuwoFallback().catch(() => {});
  }

  dispatchAction(action, positionMs = 0) {
    if (!this.proc || this.proc.killed) return false;
    if (this.smtcAvailable) {
      let cmd = null;
      switch (action) {
        case 'pause': cmd = 'PAUSE'; break;
        case 'resume': cmd = 'RESUME'; break;
        case 'next': cmd = 'NEXT'; break;
        case 'previous': cmd = 'PREVIOUS'; break;
        case 'seek': cmd = `SEEK ${Math.max(0, Math.floor(Number(positionMs) || 0))}`; break;
        default: return false;
      }
      try {
        this.proc.stdin.write(`${cmd}\n`);
        return true;
      } catch {
        return false;
      }
    }
    if (this.ncmActive || this.kuwoActive) {
      if (action === 'seek') {
        const targetMs = Math.max(0, Math.floor(Number(positionMs) || 0));
        if (this.ncmActive) {
          this.ncmState.accumulatedMs = targetMs;
          this.ncmState.lastTickEpochMs = Date.now();
          this.lastTrack = { ...this.lastTrack, positionMs: targetMs };
          this.onTrackUpdate?.(this.lastTrack);
          return true;
        }
        if (this.kuwoActive) {
          this.kuwoState.anchorEpochMs = Date.now() - targetMs;
          this.lastTrack = { ...this.lastTrack, positionMs: targetMs };
          this.onTrackUpdate?.(this.lastTrack);
          return true;
        }
      }
      let vk = 0;
      switch (action) {
        case 'pause':
        case 'resume': vk = 0xB3; break; // VK_MEDIA_PLAY_PAUSE
        case 'next': vk = 0xB0; break;   // VK_MEDIA_NEXT_TRACK
        case 'previous': vk = 0xB1; break; // VK_MEDIA_PREV_TRACK
        default: return false;
      }
      try {
        this.proc.stdin.write(`MEDIAKEY ${vk}\n`);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  stop() {
    this.stopped = true;
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    this.available = false;
    this.smtcAvailable = false;
    this.ncmActive = false;
    this.ncmRaw = null;
    this.ncmPending = null;
    try { p.stdin.end(); } catch {}
    try { p.kill(); } catch {}
  }
}

module.exports = { SmtcBridge };
