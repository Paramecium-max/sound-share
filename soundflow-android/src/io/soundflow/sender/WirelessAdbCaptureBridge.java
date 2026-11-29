package io.soundflow.sender;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;

import io.github.muntashirakon.adb.android.AdbMdns;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Main-process bridge managing the local Wireless ADB UID-2000/0 AudioPolicy daemon
 * over authenticated 127.0.0.1 TCP loopback.
 */
public final class WirelessAdbCaptureBridge {
    private static final String TAG = "SoundFlowWirelessAdb";
    private static final String PREFS = "soundflow_wireless_adb";
    private static final String KEY_PORT = "adb_port";
    private static final String KEY_DAEMON_PORT = "daemon_port";
    private static final String KEY_TOKEN = "daemon_token";
    private static final String ROUTING_DENIED = "ERR audio_routing_permission";
    private static final String ROUTING_DENIED_HINT = "本机系统未向 ADB 授予音频路由权限";
    private static final int PCM_READ_TIMEOUT_MS = 1500;
    private static final long READY_TTL_NANOS = TimeUnit.SECONDS.toNanos(5);

    private static final class DaemonEndpoint {
        final int port;
        final String token;
        volatile long lastReadyNanos;
        volatile String error = "";
        volatile boolean captureRoutingDenied;

        DaemonEndpoint(int port, String token) {
            this.port = port;
            this.token = token;
        }

        boolean isReady() {
            long lastReady = lastReadyNanos;
            return !captureRoutingDenied && lastReady != 0 && System.nanoTime() - lastReady < READY_TTL_NANOS;
        }

        void updateStatus(String status) {
            if ("OK".equals(status)) {
                error = "";
                lastReadyNanos = System.nanoTime();
            } else {
                lastReadyNanos = 0;
                error = ROUTING_DENIED.equals(status) ? ROUTING_DENIED_HINT : "无线 ADB 音频守护进程未响应";
            }
        }
    }

    private volatile int configuredPort = 5555;
    private volatile String lastError = "";
    private volatile DaemonEndpoint activeEndpoint;
    private volatile boolean pairingSuggested;
    private AutoCloseable daemonConnection;

    public void init(Context ctx) {
        if (ctx == null) return;
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        int savedPort = sp.getInt(KEY_PORT, -1);
        configuredPort = savedPort > 0 ? savedPort : Build.VERSION.SDK_INT >= 30 ? 0 : WirelessAdbClient.detectTcpPort();
        int port = sp.getInt(KEY_DAEMON_PORT, 0);
        String token = sp.getString(KEY_TOKEN, "");
        if (port > 0 && token != null && !token.isEmpty()) {
            activeEndpoint = new DaemonEndpoint(port, token);
            isDaemonAlive();
        }
    }

    public int getConfiguredPort() {
        return configuredPort;
    }

    public String getLastError() {
        String error = lastError;
        DaemonEndpoint endpoint = activeEndpoint;
        if (!error.isEmpty() || endpoint == null) return error;
        return endpoint.captureRoutingDenied ? ROUTING_DENIED_HINT : endpoint.error;
    }

    boolean isRoutingDenied() {
        return ROUTING_DENIED_HINT.equals(getLastError());
    }

    public boolean isDaemonAliveCached() {
        DaemonEndpoint endpoint = activeEndpoint;
        return endpoint != null && endpoint.isReady();
    }

    public java.util.Set<Integer> queryActivePlaybackUids() {
        java.util.Set<Integer> result = new java.util.LinkedHashSet<>();
        DaemonEndpoint endpoint = activeEndpoint;
        if (endpoint == null) return result;
        try (Socket sock = new Socket()) {
            sock.connect(new InetSocketAddress("127.0.0.1", endpoint.port), 200);
            sock.setSoTimeout(300);
            OutputStream out = sock.getOutputStream();
            out.write((endpoint.token + " ACTIVE\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
            String resp = readLine(sock.getInputStream());
            if (resp != null && resp.startsWith("OK")) {
                String body = resp.length() > 2 ? resp.substring(2).trim() : "";
                if (!body.isEmpty()) {
                    for (String tok : body.split(",")) {
                        try {
                            int uid = Integer.parseInt(tok.trim());
                            if (uid >= 10000) result.add(uid);
                        } catch (NumberFormatException ignored) {}
                    }
                }
            }
        } catch (Throwable ignored) {}
        return result;
    }

    public boolean isDaemonAlive() {
        DaemonEndpoint endpoint = activeEndpoint;
        if (endpoint != null) endpoint.updateStatus(daemonCommand(endpoint.port, endpoint.token, "STATUS"));
        return isDaemonAliveCached();
    }

    private static String daemonCommand(int port, String token, String command) {
        if (port <= 0 || token == null || token.isEmpty()) return null;
        try (Socket sock = new Socket()) {
            sock.connect(new InetSocketAddress("127.0.0.1", port), 250);
            sock.setSoTimeout(300);
            OutputStream out = sock.getOutputStream();
            out.write((token + " " + command + "\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
            return readLine(sock.getInputStream());
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static int pickFreeLoopbackPort() throws IOException {
        try (ServerSocket ss = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            return ss.getLocalPort();
        }
    }

    public boolean shouldSuggestPairing() {
        return pairingSuggested;
    }

    public synchronized boolean connectAndStartDaemon(Context ctx, int port) {
        return startDaemon(ctx, port, 0, null);
    }

    public synchronized boolean pairAndStartDaemon(Context ctx, int pairingPort, int port, String code) {
        if (Build.VERSION.SDK_INT < 30 || code == null || !code.matches("[0-9]{6}")) {
            lastError = "请输入系统当前显示的六位无线调试配对码";
            return false;
        }
        return startDaemon(ctx, port, pairingPort, code);
    }

    private boolean startDaemon(Context ctx, int port, int pairingPort, String pairingCode) {
        pairingSuggested = false;
        if (ctx == null) {
            lastError = "上下文不可用";
            return false;
        }
        if (isDaemonAlive() && pairingCode == null) {
            lastError = "";
            return true;
        }
        boolean legacy = Build.VERSION.SDK_INT < 30 || (pairingCode == null && port == 5555);
        int targetPort = port > 0 && port <= 65535 ? port : 0;
        int daemonPort;
        try {
            daemonPort = pickFreeLoopbackPort();
        } catch (IOException e) {
            lastError = "分配本机音频守护进程端口失败";
            return false;
        }
        String token = randomHexToken();
        String classPath = shellQuote(ctx.getApplicationInfo().sourceDir);
        String daemon = "/system/bin/app_process /system/bin io.soundflow.sender.WirelessAdbAudioDaemon "
                + daemonPort + " " + shellQuote(token);
        String launch = "export CLASSPATH=" + classPath + "; exec " + daemon;

        String phase = pairingCode != null ? "pair" : "connect";
        AutoCloseable connection = null;
        try {
            if (!legacy && pairingCode == null && targetPort == 0) {
                targetPort = LocalWirelessAdb.discover(ctx, AdbMdns.SERVICE_TYPE_TLS_CONNECT);
                if (targetPort == 0) {
                    int candidate = WirelessAdbClient.detectTcpPort();
                    try (Socket probe = new Socket()) {
                        probe.connect(new InetSocketAddress("127.0.0.1", candidate), 250);
                        legacy = true;
                        targetPort = candidate;
                    } catch (IOException ignored) {}
                }
            }
            if (legacy) {
                if (targetPort == 0) targetPort = WirelessAdbClient.detectTcpPort();
                WirelessAdbClient adb = WirelessAdbClient.connect(ctx, "127.0.0.1", targetPort);
                connection = adb;
                phase = "launch";
                adb.launchDaemon(launch);
            } else {
                LocalWirelessAdb adb = new LocalWirelessAdb(ctx);
                connection = adb;
                if (pairingCode != null) {
                    int peerPort = pairingPort > 0 && pairingPort <= 65535 ? pairingPort
                            : LocalWirelessAdb.discover(ctx, AdbMdns.SERVICE_TYPE_TLS_PAIRING);
                    if (peerPort == 0) throw new IOException("未发现本机配对端口，请保持系统配对码窗口打开");
                    adb.pairLocal(peerPort, pairingCode);
                    Log.i(TAG, "Local TLS pairing completed");
                    phase = "connect";
                }
                if (targetPort == 0 && pairingCode != null) {
                    targetPort = LocalWirelessAdb.discover(ctx, AdbMdns.SERVICE_TYPE_TLS_CONNECT);
                }
                if (targetPort == 0) throw new IOException("未发现本机无线调试连接端口");
                adb.connectLocal(targetPort);
                phase = "launch";
                // Keep the ADB shell open while its foreground daemon is in use.
                // Closing immediately after launching lets some adbd versions reap it.
                adb.launchDaemon(launch);
            }
        } catch (Exception error) {
            closeQuietly(connection);
            if (error instanceof InterruptedException) Thread.currentThread().interrupt();
            pairingSuggested = !legacy && "connect".equals(phase) && pairingCode == null;
            String detail = error.getMessage();
            if ("pair".equals(phase)) {
                lastError = error instanceof IOException && detail != null && detail.startsWith("未发现")
                        ? detail : "无线调试配对失败，请确认配对码仍有效";
            } else if ("connect".equals(phase)) {
                lastError = pairingSuggested ? "无线调试尚未连接，请完成本机配对后重试"
                        : "无线调试连接失败" + (detail == null ? "" : "：" + detail);
            } else {
                lastError = "无线 ADB 已连接，音频守护进程启动失败";
            }
            Log.w(TAG, "Local ADB " + phase + " failed: " + error.getClass().getSimpleName());
            return false;
        }

        sendQuitQuiet(activeEndpoint);
        closeQuietly(daemonConnection);
        daemonConnection = connection;
        configuredPort = targetPort;
        DaemonEndpoint endpoint = new DaemonEndpoint(daemonPort, token);
        activeEndpoint = endpoint;
        long deadline = android.os.SystemClock.elapsedRealtime() + 5000;
        while (android.os.SystemClock.elapsedRealtime() < deadline) {
            String status = daemonCommand(endpoint.port, endpoint.token, "STATUS");
            if (ROUTING_DENIED.equals(status)) {
                disconnect(ctx);
                lastError = ROUTING_DENIED_HINT;
                Log.w(TAG, "ADB daemon lacks Android audio routing permissions");
                return false;
            }
            if ("OK".equals(status)) {
                endpoint.updateStatus(status);
                ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putInt(KEY_PORT, targetPort)
                        .putInt(KEY_DAEMON_PORT, daemonPort).putString(KEY_TOKEN, token).apply();
                lastError = "";
                Log.i(TAG, "Local audio daemon authenticated, mode=" + status + ", ADB port=" + targetPort);
                return true;
            }
            try {
                Thread.sleep(80);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        disconnect(ctx);
        lastError = "无线 ADB 已连通，但音频守护进程启动超时";
        Log.w(TAG, "Local audio daemon readiness check timed out");
        return false;
    }

    private static void closeQuietly(AutoCloseable connection) {
        if (connection == null) return;
        try { connection.close(); } catch (Exception ignored) {}
    }

    private static void sendQuitQuiet(DaemonEndpoint endpoint) {
        if (endpoint == null) return;
        try (Socket sock = new Socket()) {
            sock.connect(new InetSocketAddress("127.0.0.1", endpoint.port), 250);
            sock.setSoTimeout(300);
            sock.getOutputStream().write((endpoint.token + " QUIT\n").getBytes(StandardCharsets.UTF_8));
            sock.getOutputStream().flush();
        } catch (Throwable ignored) {}
    }

    public synchronized void disconnect(Context ctx) {
        DaemonEndpoint endpoint = activeEndpoint;
        activeEndpoint = null;
        sendQuitQuiet(endpoint);
        closeQuietly(daemonConnection);
        daemonConnection = null;
        pairingSuggested = false;
        lastError = "";
        if (ctx != null) {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit().remove(KEY_DAEMON_PORT).remove(KEY_TOKEN).apply();
        }
    }

    public AudioCaptureEngine.Recorder createRecorder(
            int selfUid, int sampleRate, int frameSamples, int targetUid, boolean muteLocal) {
        DaemonEndpoint endpoint = activeEndpoint;
        if (endpoint == null) {
            throw new IllegalStateException("无线 ADB 特权音频守护进程未启动");
        }
        if (endpoint.captureRoutingDenied) {
            throw new IllegalStateException(ROUTING_DENIED_HINT);
        }
        String captureId = randomHexToken();
        Socket sock = new Socket();
        try {
            sock.connect(new InetSocketAddress("127.0.0.1", endpoint.port), 1500);
            sock.setTcpNoDelay(true);
            sock.setSoTimeout(4000);
            OutputStream out = sock.getOutputStream();
            String openCmd = String.format(Locale.US, "%s OPEN %d %d %d %d %d %s\n",
                    endpoint.token, sampleRate, frameSamples, selfUid, targetUid, muteLocal ? 1 : 0, captureId);
            out.write(openCmd.getBytes(StandardCharsets.UTF_8));
            out.flush();

            BufferedInputStream bin = new BufferedInputStream(sock.getInputStream(), 16384);
            String reply = readLine(bin);
            if (!"OK".equals(reply)) {
                if (ROUTING_DENIED.equals(reply)) {
                    endpoint.captureRoutingDenied = true;
                    throw new IllegalStateException(ROUTING_DENIED_HINT);
                }
                throw new IllegalStateException("无线 ADB 抓音启动失败: " + (reply != null ? reply : "无响应"));
            }
            sock.setSoTimeout(PCM_READ_TIMEOUT_MS);
            final AtomicBoolean closed = new AtomicBoolean(false);
            return new AudioCaptureEngine.Recorder() {
                @Override
                public void start() {
                    // Daemon already started AudioRecord and is streaming PCM over loopback TCP.
                }

                @Override
                public int read(byte[] pcm, int offset, int length) {
                    if (closed.get()) return -1;
                    try {
                        int bytes = bin.read(pcm, offset, length);
                        if (bytes >= 0) return bytes;
                        throw new IOException("PCM 已断开");
                    } catch (IOException error) {
                        if (closed.get()) return -1;
                        stop();
                        throw new IllegalStateException(error instanceof SocketTimeoutException
                                ? "无线 ADB 抓音超时" : "无线 ADB 抓音连接已断开", error);
                    }
                }

                @Override
                public void stop() {
                    if (closed.compareAndSet(false, true)) {
                        closeQuietly(sock);
                        // Release the route even if the daemon is blocked waiting for PCM.
                        daemonCommand(endpoint.port, endpoint.token, "STOP " + captureId);
                    }
                }

                @Override
                public void release() {
                    stop();
                }
            };
        } catch (RuntimeException re) {
            closeQuietly(sock);
            throw re;
        } catch (IOException error) {
            closeQuietly(sock);
            endpoint.updateStatus(null);
            daemonCommand(endpoint.port, endpoint.token, "STOP " + captureId);
            throw new IllegalStateException("无法连接无线 ADB 音频守护进程", error);
        }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') bos.write(b);
            if (bos.size() > 1024) break;
        }
        if (b == -1 && bos.size() == 0) return null;
        return bos.toString(StandardCharsets.UTF_8.name()).trim();
    }

    private static String randomHexToken() {
        byte[] b = new byte[16];
        new SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder(32);
        for (byte x : b) sb.append(String.format(Locale.US, "%02x", x & 0xFF));
        return sb.toString();
    }

    private static String shellQuote(String s) {
        return "'" + s.replace("'", "'\"'\"'") + "'";
    }
}
