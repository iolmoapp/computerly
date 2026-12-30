package dev.iolmoapp.computerly.bridge;

import android.app.UiAutomation;
import android.graphics.Bitmap;
import android.graphics.Point;
import android.graphics.Rect;
import android.os.Build;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Persistent shell/ADB/Shizuku Android bridge launched via `app_process`:
 *   CLASSPATH=/data/local/tmp/android-bridge.dex app_process /system/bin \
 *     dev.iolmoapp.computerly.bridge.UiAutomationMain
 *
 * Connects directly to Android's UiAutomation (with FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES
 * so existing services like Tasker/Join stay running) and serves the Computerly JSONL
 * protocol over stdin/stdout with TalkBack prefetch batching (~20-60ms vs ~2400ms uiautomator).
 */
public final class UiAutomationMain {
    private static final int FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES = 1;

    private static UiAutomation connectUiAutomation(Looper looper) throws Exception {
        Class<?> connClass = Class.forName("android.app.UiAutomationConnection");
        Object conn = connClass.getDeclaredConstructor().newInstance();
        Class<?> iConnClass = Class.forName("android.app.IUiAutomationConnection");

        UiAutomation automation = null;
        for (Constructor<?> ctor : UiAutomation.class.getDeclaredConstructors()) {
            Class<?>[] params = ctor.getParameterTypes();
            if (params.length == 2
                    && Looper.class.isAssignableFrom(params[0])
                    && iConnClass.isAssignableFrom(params[1])) {
                ctor.setAccessible(true);
                automation = (UiAutomation) ctor.newInstance(looper, conn);
                break;
            }
        }
        if (automation == null) {
            for (Constructor<?> ctor : UiAutomation.class.getDeclaredConstructors()) {
                Class<?>[] params = ctor.getParameterTypes();
                if (params.length == 3
                        && Looper.class.isAssignableFrom(params[1])
                        && iConnClass.isAssignableFrom(params[2])) {
                    ctor.setAccessible(true);
                    automation = (UiAutomation) ctor.newInstance(null, looper, conn);
                    break;
                }
            }
        }
        if (automation == null) {
            throw new IllegalStateException("Could not find compatible UiAutomation constructor on API " + Build.VERSION.SDK_INT);
        }

        // Prefer connect(FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES) so user accessibility
        // services (TalkBack, Tasker, Join, etc.) remain active while Computerly is attached.
        try {
            Method connectWithFlags = UiAutomation.class.getDeclaredMethod("connect", int.class);
            connectWithFlags.setAccessible(true);
            connectWithFlags.invoke(automation, FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
        } catch (NoSuchMethodException e) {
            Method connect = UiAutomation.class.getDeclaredMethod("connect");
            connect.setAccessible(true);
            connect.invoke(automation);
        }
        return automation;
    }

    private static final class UiAutomationProvider implements AccessibilityEngine.PlatformProvider {
        private final UiAutomation automation;

        UiAutomationProvider(UiAutomation automation) {
            this.automation = automation;
        }

        @Override
        public String backendName() {
            return "android-uiautomation";
        }

        @Override
        public List<AccessibilityWindowInfo> getWindows() {
            return automation.getWindows();
        }

        @Override
        public AccessibilityNodeInfo getRootInActiveWindow(int prefetchFlags) {
            if (Build.VERSION.SDK_INT >= 33 && prefetchFlags != 0) {
                try {
                    Method m = UiAutomation.class.getMethod("getRootInActiveWindow", int.class);
                    Object res = m.invoke(automation, prefetchFlags);
                    if (res instanceof AccessibilityNodeInfo) {
                        return (AccessibilityNodeInfo) res;
                    }
                } catch (Throwable ignored) {
                }
            }
            return automation.getRootInActiveWindow();
        }

        @Override
        public Bitmap takeScreenshot() {
            return automation.takeScreenshot();
        }

        @Override
        public boolean performGlobalAction(int globalAction) {
            return automation.performGlobalAction(globalAction);
        }

        @Override
        public boolean tap(float x, float y, int clickCount, boolean longPress) {
            for (int i = 0; i < Math.max(1, clickCount); i++) {
                long downTime = SystemClock.uptimeMillis();
                MotionEvent down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, x, y, 0);
                down.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                boolean ok = automation.injectInputEvent(down, true);
                down.recycle();
                if (!ok) return false;
                SystemClock.sleep(longPress ? 600L : 40L);
                long upTime = SystemClock.uptimeMillis();
                MotionEvent up = MotionEvent.obtain(downTime, upTime, MotionEvent.ACTION_UP, x, y, 0);
                up.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                ok = automation.injectInputEvent(up, true);
                up.recycle();
                if (!ok) return false;
                if (i + 1 < clickCount) SystemClock.sleep(60L);
            }
            return true;
        }

        @Override
        public boolean swipe(float x1, float y1, float x2, float y2, long durationMs) {
            int steps = Math.max(6, (int) (durationMs / 16L));
            long downTime = SystemClock.uptimeMillis();
            MotionEvent down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, x1, y1, 0);
            down.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            if (!automation.injectInputEvent(down, true)) {
                down.recycle();
                return false;
            }
            down.recycle();
            long stepDelay = Math.max(8L, durationMs / steps);
            for (int i = 1; i <= steps; i++) {
                float t = (float) i / steps;
                float cx = x1 + (x2 - x1) * t;
                float cy = y1 + (y2 - y1) * t;
                SystemClock.sleep(stepDelay);
                MotionEvent move = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_MOVE, cx, cy, 0);
                move.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                automation.injectInputEvent(move, true);
                move.recycle();
            }
            MotionEvent up = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_UP, x2, y2, 0);
            up.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            boolean ok = automation.injectInputEvent(up, true);
            up.recycle();
            return ok;
        }

        @Override
        public boolean dragPath(List<float[]> points, long durationMs) {
            if (points.size() < 2) return false;
            long downTime = SystemClock.uptimeMillis();
            float[] first = points.get(0);
            MotionEvent down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, first[0], first[1], 0);
            down.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            if (!automation.injectInputEvent(down, true)) {
                down.recycle();
                return false;
            }
            down.recycle();
            long perSeg = Math.max(16L, durationMs / (points.size() - 1));
            for (int i = 1; i < points.size(); i++) {
                float[] p = points.get(i);
                SystemClock.sleep(perSeg);
                MotionEvent move = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_MOVE, p[0], p[1], 0);
                move.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                automation.injectInputEvent(move, true);
                move.recycle();
            }
            float[] last = points.get(points.size() - 1);
            MotionEvent up = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_UP, last[0], last[1], 0);
            up.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            boolean ok = automation.injectInputEvent(up, true);
            up.recycle();
            return ok;
        }

        @Override
        public boolean sendKey(String keyName) {
            int keyCode = mapKeyCode(keyName);
            if (keyCode == KeyEvent.KEYCODE_UNKNOWN) return false;
            long now = SystemClock.uptimeMillis();
            KeyEvent down = new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0, 0,
                    KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD);
            KeyEvent up = new KeyEvent(now, now + 15, KeyEvent.ACTION_UP, keyCode, 0, 0,
                    KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD);
            return automation.injectInputEvent(down, true) && automation.injectInputEvent(up, true);
        }

        @Override
        public boolean openUrl(String url) {
            try {
                Process p = new ProcessBuilder(
                        "/system/bin/am", "start", "-a", "android.intent.action.VIEW", "-d", url
                ).start();
                return p.waitFor() == 0;
            } catch (Throwable t) {
                return false;
            }
        }

        @Override
        public String resolveAppLabel(String packageName) {
            if (packageName == null || packageName.isEmpty()) return "";
            int dot = packageName.lastIndexOf('.');
            return dot >= 0 && dot + 1 < packageName.length() ? packageName.substring(dot + 1) : packageName;
        }

        @Override
        public Rect displayBounds() {
            List<AccessibilityWindowInfo> windows = automation.getWindows();
            int maxR = 1080;
            int maxB = 2400;
            if (windows != null) {
                Rect r = new Rect();
                for (AccessibilityWindowInfo w : windows) {
                    w.getBoundsInScreen(r);
                    if (r.right > maxR) maxR = r.right;
                    if (r.bottom > maxB) maxB = r.bottom;
                }
            }
            return new Rect(0, 0, maxR, maxB);
        }

        @Override
        public float displayDensity() {
            return 1.0f;
        }
    }

    private static int mapKeyCode(String key) {
        String k = key.toLowerCase(Locale.US);
        switch (k) {
            case "enter":
            case "return":
                return KeyEvent.KEYCODE_ENTER;
            case "tab":
                return KeyEvent.KEYCODE_TAB;
            case "space":
                return KeyEvent.KEYCODE_SPACE;
            case "backspace":
            case "delete":
                return KeyEvent.KEYCODE_DEL;
            case "forwarddelete":
                return KeyEvent.KEYCODE_FORWARD_DEL;
            case "up":
            case "arrowup":
                return KeyEvent.KEYCODE_DPAD_UP;
            case "down":
            case "arrowdown":
                return KeyEvent.KEYCODE_DPAD_DOWN;
            case "left":
            case "arrowleft":
                return KeyEvent.KEYCODE_DPAD_LEFT;
            case "right":
            case "arrowright":
                return KeyEvent.KEYCODE_DPAD_RIGHT;
            case "escape":
            case "esc":
                return KeyEvent.KEYCODE_ESCAPE;
            case "volumeup":
                return KeyEvent.KEYCODE_VOLUME_UP;
            case "volumedown":
                return KeyEvent.KEYCODE_VOLUME_DOWN;
            default:
                if (k.length() == 1) {
                    char c = k.charAt(0);
                    if (c >= 'a' && c <= 'z') return KeyEvent.KEYCODE_A + (c - 'a');
                    if (c >= '0' && c <= '9') return KeyEvent.KEYCODE_0 + (c - '0');
                }
                return KeyEvent.KEYCODE_UNKNOWN;
        }
    }

    public static void main(String[] args) throws Exception {
        // Standalone app_process processes do not have a main Looper by default,
        // but AccessibilityInteractionClient constructs a Handler on Looper.getMainLooper().
        Looper.prepareMainLooper();

        final HandlerThread handlerThread = new HandlerThread("ComputerlyUiAutomation");
        handlerThread.start();
        final UiAutomation automation = connectUiAutomation(handlerThread.getLooper());
        final AccessibilityEngine engine = new AccessibilityEngine(new UiAutomationProvider(automation));
        automation.setOnAccessibilityEventListener(new UiAutomation.OnAccessibilityEventListener() {
            @Override
            public void onAccessibilityEvent(AccessibilityEvent event) {
                engine.onAccessibilityEvent(event);
            }
        });

        final BufferedWriter writer = new BufferedWriter(new OutputStreamWriter(System.out, StandardCharsets.UTF_8));
        final Object writeLock = new Object();
        final ExecutorService pool = Executors.newFixedThreadPool(4);

        Thread stdinThread = new Thread(new Runnable() {
            @Override
            public void run() {
                try (BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = reader.readLine()) != null) {
                        final String trimmed = line.trim();
                        if (trimmed.isEmpty()) continue;
                        pool.execute(new Runnable() {
                            @Override
                            public void run() {
                                JSONObject response = engine.handleRequestLine(trimmed);
                                boolean shouldExit = false;
                                try {
                                    JSONObject res = response.optJSONObject("result");
                                    shouldExit = res != null && res.optBoolean("shutdown", false);
                                } catch (Throwable ignored) {
                                }
                                synchronized (writeLock) {
                                    try {
                                        writer.write(response.toString());
                                        writer.newLine();
                                        writer.flush();
                                    } catch (Throwable ignored) {
                                    }
                                }
                                if (shouldExit) {
                                    System.exit(0);
                                }
                            }
                        });
                    }
                } catch (Throwable ignored) {
                } finally {
                    pool.shutdownNow();
                    try {
                        Method disconnect = UiAutomation.class.getDeclaredMethod("disconnect");
                        disconnect.setAccessible(true);
                        disconnect.invoke(automation);
                    } catch (Throwable ignored) {
                    }
                    handlerThread.quitSafely();
                    System.exit(0);
                }
            }
        }, "computerly-stdin");
        stdinThread.setDaemon(true);
        stdinThread.start();

        Looper.loop();
    }
}
