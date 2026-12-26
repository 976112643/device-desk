package com.devicedesk.iconhelper;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.os.Looper;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.FileOutputStream;
import java.lang.reflect.Method;
import java.util.List;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

public class IconHelper {
    public static void main(String[] args) throws Exception {
        long t0 = System.currentTimeMillis();
        String outPath = args.length > 0 ? args[0] : "/data/local/tmp/dd_icons.zip";
        int size = args.length > 1 ? Integer.parseInt(args[1]) : 96;

        Context ctx = getContext();
        long tCtx = System.currentTimeMillis();
        PackageManager pm = ctx.getPackageManager();
        List<ApplicationInfo> apps = pm.getInstalledApplications(0);
        long tList = System.currentTimeMillis();
        System.out.println("[IconHelper] ctx=" + ctx.getClass().getName()
                + " pm=" + pm.getClass().getName() + " apps=" + apps.size()
                + " ctx_ms=" + (tCtx - t0) + " list_ms=" + (tList - tCtx));
        System.out.flush();

        ByteArrayOutputStream index = new ByteArrayOutputStream();
        int ok = 0, fail = 0;
        java.util.Map<String, Integer> drawableKinds = new java.util.TreeMap<>();
        long bytesTotal = 0;
        ZipOutputStream zos = new ZipOutputStream(new BufferedOutputStream(new FileOutputStream(outPath)));
        for (ApplicationInfo ai : apps) {
            String pkg = ai.packageName;
            String label;
            try {
                label = String.valueOf(pm.getApplicationLabel(ai));
            } catch (Throwable t) {
                label = pkg;
            }
            String line = pkg + "\t" + label.replace("\t", " ").replace("\n", " ").replace("\r", " ")
                    + "\t" + versionCodeOf(ai) + "\n";
            index.write(line.getBytes("UTF-8"));
            try {
                Drawable d = pm.getApplicationIcon(ai);
                String kind = d.getClass().getSimpleName();
                Integer prev = drawableKinds.get(kind);
                drawableKinds.put(kind, prev == null ? 1 : prev + 1);
                Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
                Canvas c = new Canvas(bmp);
                d.setBounds(0, 0, size, size);
                d.draw(c);
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                bmp.compress(Bitmap.CompressFormat.PNG, 100, bos);
                bmp.recycle();
                byte[] png = bos.toByteArray();
                bytesTotal += png.length;
                zos.putNextEntry(new ZipEntry(pkg + ".png"));
                zos.write(png);
                zos.closeEntry();
                ok++;
            } catch (Throwable t) {
                fail++;
                System.out.println("[IconHelper] icon fail " + pkg + ": " + t);
            }
        }
        zos.putNextEntry(new ZipEntry("index.tsv"));
        zos.write(index.toByteArray());
        zos.closeEntry();
        zos.close();
        long tEnd = System.currentTimeMillis();
        System.out.println("apps=" + apps.size() + " icons_ok=" + ok + " icons_fail=" + fail
                + " png_bytes=" + bytesTotal + " zip_bytes=" + new java.io.File(outPath).length()
                + " ctx_ms=" + (tCtx - t0) + " list_ms=" + (tList - tCtx)
                + " icon_ms=" + (tEnd - tList) + " total_ms=" + (tEnd - t0)
                + " drawable_kinds=" + drawableKinds);
        System.out.flush();
    }

    static long versionCodeOf(ApplicationInfo ai) {
        // ApplicationInfo.versionCode / getLongVersionCode 不在公开 SDK 里，走反射并多级兜底
        try {
            Method m = ApplicationInfo.class.getMethod("getLongVersionCode");
            return ((Number) m.invoke(ai)).longValue();
        } catch (Throwable ignored) {
        }
        try {
            java.lang.reflect.Field f = ApplicationInfo.class.getDeclaredField("longVersionCode");
            f.setAccessible(true);
            return f.getLong(ai);
        } catch (Throwable ignored) {
        }
        try {
            java.lang.reflect.Field f = ApplicationInfo.class.getDeclaredField("versionCode");
            f.setAccessible(true);
            return ((Number) f.get(ai)).longValue();
        } catch (Throwable ignored) {
        }
        return 0L;
    }

    static Context getContext() throws Exception {
        // ActivityThread.systemMain() constructs ActivityThread whose H handler needs a Looper
        // on the calling thread; app_process main thread has none prepared.
        if (Looper.getMainLooper() == null) {
            Looper.prepareMainLooper();
        }
        Class<?> at = Class.forName("android.app.ActivityThread");
        Object thread = null;
        for (Method m : at.getDeclaredMethods()) {
            if (m.getName().equals("systemMain")) {
                m.setAccessible(true);
                if (m.getParameterCount() == 0) {
                    thread = m.invoke(null);
                    break;
                } else if (m.getParameterCount() == 1 && m.getParameterTypes()[0] == int.class) {
                    thread = m.invoke(null, 0);
                }
            }
        }
        if (thread == null) throw new IllegalStateException("systemMain not found");
        Method gsc = at.getDeclaredMethod("getSystemContext");
        gsc.setAccessible(true);
        Context c = (Context) gsc.invoke(thread);
        if (c == null) throw new IllegalStateException("getSystemContext returned null");
        return c;
    }
}