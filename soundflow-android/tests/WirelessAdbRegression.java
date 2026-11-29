package io.soundflow.sender;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;

public final class WirelessAdbRegression {
    private static void check(boolean condition, String detail) {
        if (!condition) throw new AssertionError(detail);
    }

    private static FutureTask<Void> serve(Callable<Void> action) {
        FutureTask<Void> task = new FutureTask<>(action);
        Thread thread = new Thread(task, "FakeAdbDaemon");
        thread.setDaemon(true);
        thread.start();
        return task;
    }

    private static String command(Socket socket) throws Exception {
        socket.setSoTimeout(5000);
        return new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8)).readLine();
    }

    private static void reply(Socket socket, String text) throws Exception {
        socket.getOutputStream().write(text.getBytes(StandardCharsets.UTF_8));
    }

    private static WirelessAdbCaptureBridge bridge(ServerSocket server) throws Exception {
        WirelessAdbCaptureBridge bridge = new WirelessAdbCaptureBridge();
        Field field = WirelessAdbCaptureBridge.class.getDeclaredField("activeEndpoint");
        Constructor<?> constructor = field.getType().getDeclaredConstructor(int.class, String.class);
        constructor.setAccessible(true);
        field.setAccessible(true);
        field.set(bridge, constructor.newInstance(server.getLocalPort(), "test"));
        return bridge;
    }

    private static void testTimeoutAndLiveness() throws Exception {
        WirelessAdbCaptureBridge bridge;
        try (ServerSocket server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(5000);
            bridge = bridge(server);
            FutureTask<Void> daemon = serve(() -> {
                try (Socket status = server.accept()) {
                    check("test STATUS".equals(command(status)), "Expected a status probe");
                    reply(status, "OK\n");
                }
                try (Socket stream = server.accept()) {
                    String[] open = command(stream).split(" ");
                    check(open.length == 8 && open[1].equals("OPEN"), "Expected a scoped capture");
                    reply(stream, "OK\n");
                    stream.getOutputStream().write(new byte[]{1, 2, 3, 4});
                    try (Socket stop = server.accept()) {
                        check(("test STOP " + open[7]).equals(command(stop)), "STOP must name the capture that timed out");
                        reply(stop, "OK\n");
                    }
                    check(stream.getInputStream().read() == -1, "Capture socket must close after timeout");
                }
                try (Socket stream = server.accept()) {
                    String[] open = command(stream).split(" ");
                    reply(stream, "OK\n");
                    try (Socket stop = server.accept()) {
                        check(("test STOP " + open[7]).equals(command(stop)), "Replacement must have its own STOP");
                        reply(stop, "OK\n");
                    }
                    check(stream.getInputStream().read() == -1, "Stopping must close the new capture socket");
                }
                return null;
            });
            check(bridge.isDaemonAlive() && bridge.isDaemonAliveCached(), "Live daemon should be ready");
            AudioCaptureEngine.Recorder capture = bridge.createRecorder(12345, 48000, 960, 23456, false);
            byte[] data = new byte[4];
            int received = 0;
            while (received < data.length) received += capture.read(data, received, data.length - received);
            check(data[0] == 1 && data[3] == 4, "PCM must pass through before timeout");
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(4);
            try {
                capture.read(data, 0, data.length);
                throw new AssertionError("An open but silent connection must time out");
            } catch (IllegalStateException expected) {
                check(expected.getMessage().contains("超时") && System.nanoTime() < deadline, "Timeout must be bounded");
            } finally {
                capture.release();
            }
            AudioCaptureEngine.Recorder replacement = bridge.createRecorder(12345, 48000, 960, 23456, false);
            CountDownLatch reading = new CountDownLatch(1);
            FutureTask<Integer> pendingRead = new FutureTask<>(() -> {
                reading.countDown();
                return replacement.read(data, 0, data.length);
            });
            Thread reader = new Thread(pendingRead, "WirelessAdbStopTestReader");
            reader.setDaemon(true);
            reader.start();
            try {
                check(reading.await(1, TimeUnit.SECONDS), "Replacement reader must start");
                pendingRead.get(100, TimeUnit.MILLISECONDS);
                throw new AssertionError("Replacement should be blocked waiting for PCM");
            } catch (TimeoutException expected) {
                // The stream has not sent PCM and the read is still pending.
            } finally {
                replacement.stop();
            }
            check(pendingRead.get(1, TimeUnit.SECONDS) == -1, "Stopping must unblock PCM read");
            daemon.get(5, TimeUnit.SECONDS);
        }
        check(!bridge.isDaemonAlive() && !bridge.isDaemonAliveCached(), "Exited daemon must no longer be ready");
    }

    private static void testPermissionFailure() throws Exception {
        try (ServerSocket server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(5000);
            WirelessAdbCaptureBridge bridge = bridge(server);
            FutureTask<Void> daemon = serve(() -> {
                for (String response : new String[]{"OK\n", "ERR audio_routing_permission\n", "OK\n"}) {
                    try (Socket socket = server.accept()) {
                        command(socket);
                        reply(socket, response);
                    }
                }
                return null;
            });
            check(bridge.isDaemonAlive(), "Initial probe must succeed");
            try {
                bridge.createRecorder(12345, 48000, 960, 23456, true);
                throw new AssertionError("Expected routing permission failure");
            } catch (IllegalStateException expected) {
                check(bridge.isRoutingDenied(), "OPEN permission failure must be surfaced");
            }
            check(!bridge.isDaemonAlive(), "STATUS alone must not hide the capture permission failure");
            daemon.get(5, TimeUnit.SECONDS);
        }
    }

    private static void testStaleStop() throws Exception {
        Field field = WirelessAdbAudioDaemon.class.getDeclaredField("activeSession");
        Constructor<?> constructor = field.getType().getDeclaredConstructor(
                String.class, android.media.AudioRecord.class, Runnable.class);
        constructor.setAccessible(true);
        field.setAccessible(true);
        AtomicInteger releases = new AtomicInteger();
        field.set(null, constructor.newInstance("new", null, (Runnable) releases::incrementAndGet));
        Method stop = WirelessAdbAudioDaemon.class.getDeclaredMethod("stopCurrentSession", String.class);
        stop.setAccessible(true);
        stop.invoke(null, "old");
        check(releases.get() == 0 && field.get(null) != null, "Old STOP must not stop replacement capture");
        stop.invoke(null, "new");
        check(releases.get() == 1 && field.get(null) == null, "Matching STOP must release capture exactly once");
    }

    public static void main(String[] args) throws Exception {
        testTimeoutAndLiveness();
        testPermissionFailure();
        testStaleStop();
        System.out.println("[PASS] Wireless ADB PCM timeout, daemon liveness, routing denial and stale STOP");
    }
}
