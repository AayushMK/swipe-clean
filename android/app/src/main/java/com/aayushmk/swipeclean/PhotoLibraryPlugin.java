package com.aayushmk.swipeclean;

import android.Manifest;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Size;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import android.content.ClipData;
import android.graphics.Color;

import androidx.core.content.FileProvider;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/**
 * Reads the real photo library (photos + videos) and deletes items from it. JS name: PhotoLibrary
 * Ids: photos are the MediaStore id ("123"), videos are prefixed ("v123").
 */
@CapacitorPlugin(
    name = "PhotoLibrary",
    permissions = {
        @Permission(alias = "photos", strings = {
            Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO
        }),
        @Permission(alias = "photosLegacy", strings = {
            Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE
        })
    }
)
public class PhotoLibraryPlugin extends Plugin {
    private static final Uri IMAGES = MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
    private static final Uri VIDEOS = MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
    private ActivityResultLauncher<IntentSenderRequest> deleteLauncher;
    private PluginCall pendingDelete;
    private long pendingBytes;

    @Override
    public void load() {
        // Videos downloaded from computers are only needed while viewing; start fresh each launch.
        File pc = new File(getContext().getCacheDir(), "pcfiles");
        File[] old = pc.listFiles();
        if (old != null) for (File f : old) f.delete();
        deleteLauncher = getActivity().registerForActivityResult(
            new ActivityResultContracts.StartIntentSenderForResult(),
            result -> {
                if (pendingDelete == null) return;
                boolean ok = result.getResultCode() == android.app.Activity.RESULT_OK;
                JSObject ret = new JSObject();
                ret.put("deleted", ok);
                ret.put("bytes", ok ? pendingBytes : 0);
                pendingDelete.resolve(ret);
                pendingDelete = null;
            }
        );
        deleteDir(new File(getContext().getCacheDir(), "photo-cache/full"));
    }

    private static boolean isVideo(String id) { return id.startsWith("v"); }

    private static Uri uriFor(String id) {
        return isVideo(id)
            ? ContentUris.withAppendedId(VIDEOS, Long.parseLong(id.substring(1)))
            : ContentUris.withAppendedId(IMAGES, Long.parseLong(id));
    }

    private String alias() {
        return Build.VERSION.SDK_INT >= 33 ? "photos" : "photosLegacy";
    }

    @PluginMethod
    public void requestAccess(PluginCall call) {
        if (getPermissionState(alias()) == PermissionState.GRANTED) {
            resolveStatus(call);
        } else {
            requestPermissionForAlias(alias(), call, "accessCallback");
        }
    }

    @PermissionCallback
    private void accessCallback(PluginCall call) {
        resolveStatus(call);
    }

    private void resolveStatus(PluginCall call) {
        PermissionState s = getPermissionState(alias());
        JSObject ret = new JSObject();
        ret.put("status", s == PermissionState.GRANTED ? "granted" : s == PermissionState.DENIED ? "denied" : "prompt");
        call.resolve(ret);
    }

    @PluginMethod
    public void getPhotos(PluginCall call) {
        getBridge().execute(() -> {
            JSArray items = new JSArray();
            try {
                addItems(items, IMAGES, false);
                addItems(items, VIDEOS, true);
            } catch (Exception e) {
                call.reject("Could not read photos", e);
                return;
            }
            JSObject ret = new JSObject();
            ret.put("photos", items);
            call.resolve(ret);
        });
    }

    private void addItems(JSArray items, Uri collection, boolean video) {
        List<String> cols = new ArrayList<>();
        cols.add(MediaStore.MediaColumns._ID);
        cols.add(MediaStore.MediaColumns.DATE_TAKEN);
        cols.add(MediaStore.MediaColumns.DATE_ADDED);
        cols.add(MediaStore.MediaColumns.WIDTH);
        cols.add(MediaStore.MediaColumns.HEIGHT);
        cols.add(MediaStore.MediaColumns.SIZE);
        cols.add(MediaStore.MediaColumns.DISPLAY_NAME);
        cols.add("bucket_display_name");   // folder, e.g. "Screenshots"
        if (video) cols.add(MediaStore.Video.VideoColumns.DURATION);
        try (Cursor c = getContext().getContentResolver().query(collection, cols.toArray(new String[0]), null, null, null)) {
            if (c == null) return;
            while (c.moveToNext()) {
                long taken = c.getLong(1);
                if (taken == 0) taken = c.getLong(2) * 1000L;
                JSObject o = new JSObject();
                o.put("id", (video ? "v" : "") + c.getLong(0));
                o.put("taken", taken);
                o.put("width", c.getInt(3));
                o.put("height", c.getInt(4));
                o.put("size", c.getLong(5));
                o.put("type", video ? "video" : "image");
                o.put("name", c.getString(6));
                String where = (c.getString(6) + " " + c.getString(7)).toLowerCase();
                if (where.contains("screenshot") || where.contains("screen record") || where.contains("screenrecord")) {
                    o.put("screenshot", true);
                }
                if (video) o.put("duration", c.getLong(8) / 1000.0);
                items.put(o);
            }
        }
    }

    @PluginMethod
    public void getInfo(PluginCall call) {
        String id = call.getString("id");
        if (id == null) { call.reject("id is required"); return; }
        JSObject ret = new JSObject();
        ret.put("size", sizeOf(uriFor(id)));
        call.resolve(ret);
    }

    private long sizeOf(Uri uri) {
        try (Cursor c = getContext().getContentResolver().query(uri, new String[] { MediaStore.MediaColumns.SIZE }, null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getLong(0);
        } catch (Exception ignored) { }
        return 0;
    }

    @PluginMethod
    public void getImage(PluginCall call) {
        String id = call.getString("id");
        if (id == null) { call.reject("id is required"); return; }
        int size = Math.max(64, call.getInt("size", 400));
        boolean thumb = size <= 600;
        getBridge().execute(() -> {
            try {
                File dir = new File(getContext().getCacheDir(), "photo-cache/" + (thumb ? "thumbs" : "full"));
                dir.mkdirs();
                File file = new File(dir, id + "_" + size + ".jpg");
                if (!file.exists()) {
                    Bitmap bmp = load(id, size);
                    if (bmp == null) { call.reject("Could not load photo"); return; }
                    try (FileOutputStream out = new FileOutputStream(file)) {
                        // Detail view (4096 px) gets near-lossless quality.
                        bmp.compress(Bitmap.CompressFormat.JPEG, thumb ? 75 : (size > 2048 ? 95 : 90), out);
                    }
                }
                JSObject ret = new JSObject();
                ret.put("path", Uri.fromFile(file).toString());
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Could not load photo", e);
            }
        });
    }

    private Bitmap load(String id, int size) throws Exception {
        ContentResolver r = getContext().getContentResolver();
        Uri uri = uriFor(id);
        if (Build.VERSION.SDK_INT >= 29) {
            return r.loadThumbnail(uri, new Size(size, size), null);
        }
        if (isVideo(id)) {
            MediaMetadataRetriever mmr = new MediaMetadataRetriever();
            try {
                mmr.setDataSource(getContext(), uri);
                return mmr.getFrameAtTime(0);
            } finally {
                mmr.release();
            }
        }
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        try (InputStream in = r.openInputStream(uri)) { BitmapFactory.decodeStream(in, null, bounds); }
        int sample = 1;
        while (Math.max(bounds.outWidth, bounds.outHeight) / (sample * 2) >= size) sample *= 2;
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = sample;
        try (InputStream in = r.openInputStream(uri)) { return BitmapFactory.decodeStream(in, null, opts); }
    }

    /** Returns a content:// URL the web view can play (via Capacitor.convertFileSrc). */
    @PluginMethod
    public void getVideo(PluginCall call) {
        String id = call.getString("id");
        if (id == null || !isVideo(id)) { call.reject("Video not found"); return; }
        JSObject ret = new JSObject();
        ret.put("path", uriFor(id).toString());
        call.resolve(ret);
    }

    /** Deletes items. On Android 11+ they go to the phone's bin and the system shows its own confirmation. */
    @PluginMethod
    public void deletePhotos(PluginCall call) {
        JSArray ids = call.getArray("ids", new JSArray());
        List<Uri> uris = new ArrayList<>();
        try {
            for (int i = 0; i < ids.length(); i++) uris.add(uriFor(ids.getString(i)));
        } catch (Exception e) {
            call.reject("Bad ids", e);
            return;
        }
        if (uris.isEmpty()) {
            JSObject ok = new JSObject();
            ok.put("deleted", true);
            ok.put("bytes", 0);
            call.resolve(ok);
            return;
        }
        long bytes = 0;
        for (Uri u : uris) bytes += sizeOf(u);

        if (Build.VERSION.SDK_INT >= 30) {
            // Move to the phone's own bin (Recently deleted / Trash, kept ~30 days) instead of deleting for good.
            PendingIntent pi = MediaStore.createTrashRequest(getContext().getContentResolver(), uris, true);
            pendingDelete = call;
            pendingBytes = bytes;
            deleteLauncher.launch(new IntentSenderRequest.Builder(pi.getIntentSender()).build());
        } else {
            final long total = bytes;
            getBridge().execute(() -> {
                ContentResolver r = getContext().getContentResolver();
                boolean ok = true;
                for (Uri u : uris) {
                    try { r.delete(u, null, null); } catch (Exception e) { ok = false; }
                }
                JSObject ret = new JSObject();
                ret.put("deleted", ok);
                ret.put("bytes", ok ? total : 0);
                call.resolve(ret);
            });
        }
    }

    /** Total size of photos and videos, plus the phone's storage. */
    @PluginMethod
    public void getStorageInfo(PluginCall call) {
        getBridge().execute(() -> {
            long[] photos = sumSizes(IMAGES), videos = sumSizes(VIDEOS);
            android.os.StatFs fs = new android.os.StatFs(android.os.Environment.getDataDirectory().getPath());
            JSObject ret = new JSObject();
            ret.put("photoBytes", photos[0]);
            ret.put("photoCount", photos[1]);
            ret.put("videoBytes", videos[0]);
            ret.put("videoCount", videos[1]);
            ret.put("totalBytes", fs.getTotalBytes());
            ret.put("freeBytes", fs.getAvailableBytes());
            call.resolve(ret);
        });
    }

    private long[] sumSizes(Uri collection) {
        long bytes = 0, count = 0;
        try (Cursor c = getContext().getContentResolver().query(collection, new String[] { MediaStore.MediaColumns.SIZE }, null, null, null)) {
            if (c != null) while (c.moveToNext()) { bytes += c.getLong(0); count++; }
        } catch (Exception ignored) { }
        return new long[] { bytes, count };
    }

    /** "Only on busy days" reminder: check at hour:minute each day, notify if threshold+ new items. */
    @PluginMethod
    public void scheduleBusyCheck(PluginCall call) {
        BusyCheckReceiver.schedule(getContext(), call.getInt("hour", 20), call.getInt("minute", 0), call.getInt("threshold", 30));
        call.resolve();
    }

    @PluginMethod
    public void cancelBusyCheck(PluginCall call) {
        BusyCheckReceiver.cancel(getContext());
        call.resolve();
    }

    // ---------- Sharing originals ----------

    /** Shares the original gallery files (no copies), or one .zip of them (sent as a document). */
    @PluginMethod
    public void shareItems(PluginCall call) {
        JSArray ids = call.getArray("ids", new JSArray());
        boolean zip = Boolean.TRUE.equals(call.getBoolean("zip", false));
        List<String> list = new ArrayList<>();
        try { for (int i = 0; i < ids.length(); i++) list.add(ids.getString(i)); } catch (Exception e) { call.reject("Bad ids"); return; }
        if (list.isEmpty()) { call.reject("Nothing to share"); return; }
        getBridge().execute(() -> {
            try {
                ArrayList<Uri> uris = new ArrayList<>();
                String type;
                File shareDir = new File(getContext().getCacheDir(), "share");
                cleanOldShares(shareDir);
                if (zip) {
                    shareDir.mkdirs();
                    File out = new File(shareDir, "Swipe Clean photos.zip");
                    writeZip(list, out);
                    uris.add(FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", out));
                    type = "application/zip";
                } else {
                    boolean anyVideo = false, anyImage = false;
                    for (String id : list) { uris.add(uriFor(id)); if (isVideo(id)) anyVideo = true; else anyImage = true; }
                    type = anyVideo && anyImage ? "*/*" : anyVideo ? "video/*" : "image/*";
                }
                Intent send = new Intent(uris.size() == 1 ? Intent.ACTION_SEND : Intent.ACTION_SEND_MULTIPLE);
                send.setType(type);
                if (uris.size() == 1) send.putExtra(Intent.EXTRA_STREAM, uris.get(0));
                else send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
                ClipData clip = ClipData.newRawUri("", uris.get(0));
                for (int i = 1; i < uris.size(); i++) clip.addItem(new ClipData.Item(uris.get(i)));
                send.setClipData(clip);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent chooser = Intent.createChooser(send, null);
                getActivity().runOnUiThread(() -> {
                    getActivity().startActivity(chooser);
                    JSObject ret = new JSObject();
                    ret.put("completed", true);
                    call.resolve(ret);
                });
            } catch (Exception e) {
                call.reject("Could not share", e);
            }
        });
    }

    private String displayName(Uri uri, String fallback) {
        try (Cursor c = getContext().getContentResolver().query(uri, new String[] { MediaStore.MediaColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst() && c.getString(0) != null) return c.getString(0);
        } catch (Exception ignored) { }
        return fallback;
    }

    private void writeZip(List<String> ids, File out) throws Exception {
        Set<String> taken = new HashSet<>();
        try (ZipOutputStream zos = new ZipOutputStream(new BufferedOutputStream(new FileOutputStream(out)))) {
            zos.setLevel(0);   // photos are already compressed: store them as they are
            byte[] buf = new byte[64 * 1024];
            for (String id : ids) {
                Uri uri = uriFor(id);
                String name = displayName(uri, id + (isVideo(id) ? ".mp4" : ".jpg"));
                String base = name, ext = "";
                int dot = name.lastIndexOf('.');
                if (dot > 0) { base = name.substring(0, dot); ext = name.substring(dot); }
                for (int n = 2; taken.contains(name.toLowerCase()); n++) name = base + " (" + n + ")" + ext;
                taken.add(name.toLowerCase());
                try (InputStream in = new BufferedInputStream(getContext().getContentResolver().openInputStream(uri))) {
                    zos.putNextEntry(new ZipEntry("Swipe Clean photos/" + name));
                    int r;
                    while ((r = in.read(buf)) > 0) zos.write(buf, 0, r);
                    zos.closeEntry();
                }
            }
        }
    }

    // The receiving app reads the zip after we hand it over, so old ones are removed next time.
    private static void cleanOldShares(File dir) {
        File[] files = dir.listFiles();
        if (files != null) for (File f : files) if (System.currentTimeMillis() - f.lastModified() > 3600_000L) f.delete();
    }

    // ---------- Similar photos ----------
    // Phase 1 on Android: a small fingerprint per photo (shape hash + colour layout).
    // Finds near-duplicates, bursts and same-scene photos. People needs the face model (phase 2).

    private static final Map<String, long[]> prints = new HashMap<>();   // id -> [dHash, colour bytes packed in 6 longs]
    // Faces (People): id -> list of [x, y, w, h, 128-number embedding]; photos already checked for faces
    private static final Map<String, List<float[]>> faces = new HashMap<>();
    private static final Set<String> faceDone = new HashSet<>();
    private static boolean facesLoaded = false;
    private FaceEngine faceEngine;
    private boolean faceEngineFailed = false;
    private static boolean indexLoaded = false, indexing = false;
    private final List<PluginCall> indexWaiters = new ArrayList<>();

    private File indexFile() { return new File(getContext().getFilesDir(), "similarity-index.bin"); }

    private void loadIndex() {
        synchronized (prints) {
            if (indexLoaded) return;
            indexLoaded = true;
            File f = indexFile();
            if (!f.exists()) return;
            try (DataInputStream in = new DataInputStream(new BufferedInputStream(new FileInputStream(f)))) {
                int n = in.readInt();
                for (int i = 0; i < n; i++) {
                    String id = in.readUTF();
                    long[] v = new long[7];
                    for (int k = 0; k < 7; k++) v[k] = in.readLong();
                    prints.put(id, v);
                }
            } catch (Exception ignored) { }
        }
    }

    private void saveIndex() {
        synchronized (prints) {
            try (DataOutputStream out = new DataOutputStream(new BufferedOutputStream(new FileOutputStream(indexFile())))) {
                out.writeInt(prints.size());
                for (Map.Entry<String, long[]> e : prints.entrySet()) {
                    out.writeUTF(e.getKey());
                    for (long x : e.getValue()) out.writeLong(x);
                }
            } catch (Exception ignored) { }
        }
    }

    private long[] fingerprint(String id) {
        try {
            Bitmap small = load(id, 96);
            if (small == null) return null;
            Bitmap g = Bitmap.createScaledBitmap(small, 9, 8, true);
            long hash = 0;
            int bit = 0;
            for (int y = 0; y < 8; y++) for (int x = 0; x < 8; x++) {
                if (lum(g.getPixel(x, y)) > lum(g.getPixel(x + 1, y))) hash |= (1L << bit);
                bit++;
            }
            Bitmap c = Bitmap.createScaledBitmap(small, 4, 4, true);
            long[] v = new long[7];
            v[0] = hash;
            int b = 0;
            for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) {
                int p = c.getPixel(x, y);
                int[] rgb = { Color.red(p), Color.green(p), Color.blue(p) };
                for (int ch : rgb) { v[1 + b / 8] |= ((long) (ch & 0xff)) << ((b % 8) * 8); b++; }
            }
            return v;
        } catch (Exception e) { return null; }
    }

    private static int lum(int p) { return (Color.red(p) * 299 + Color.green(p) * 587 + Color.blue(p) * 114) / 1000; }

    private static double distance(long[] a, long[] b) {
        double ham = Long.bitCount(a[0] ^ b[0]) / 64.0;
        double sum = 0;
        for (int i = 0; i < 48; i++) {
            int x = (int) ((a[1 + i / 8] >>> ((i % 8) * 8)) & 0xff), y = (int) ((b[1 + i / 8] >>> ((i % 8) * 8)) & 0xff);
            sum += (x - y) * (x - y);
        }
        double colour = Math.sqrt(sum / 48) / 255.0;
        return ham * 0.6 + colour * 0.8;
    }

    private List<String> allIds() {
        List<String> ids = new ArrayList<>();
        String[] col = { MediaStore.MediaColumns._ID };
        try (Cursor c = getContext().getContentResolver().query(IMAGES, col, null, null, MediaStore.MediaColumns.DATE_ADDED + " DESC")) {
            if (c != null) while (c.moveToNext()) ids.add(String.valueOf(c.getLong(0)));
        }
        try (Cursor c = getContext().getContentResolver().query(VIDEOS, col, null, null, MediaStore.MediaColumns.DATE_ADDED + " DESC")) {
            if (c != null) while (c.moveToNext()) ids.add("v" + c.getLong(0));
        }
        return ids;
    }

    @PluginMethod
    public void indexLibrary(PluginCall call) {
        synchronized (indexWaiters) {
            indexWaiters.add(call);
            if (indexing) return;
            indexing = true;
        }
        new Thread(() -> {
            loadIndex();
            loadFaces();
            List<String> ids = allIds();
            Set<String> live = new HashSet<>(ids);
            synchronized (prints) { prints.keySet().retainAll(live); }
            synchronized (faces) { faces.keySet().retainAll(live); faceDone.retainAll(live); }
            int total = ids.size(), done = 0;
            for (String id : ids) {
                boolean have;
                synchronized (prints) { have = prints.containsKey(id); }
                if (!have) {
                    long[] v = fingerprint(id);
                    if (v != null) synchronized (prints) { prints.put(id, v); }
                }
                if (!isVideo(id)) {
                    boolean faced;
                    synchronized (faces) { faced = faceDone.contains(id); }
                    if (!faced) analyzeFaces(id);
                }
                done++;
                if (done % 25 == 0) progress(done, total);
                if (done % 500 == 0) { saveIndex(); saveFaces(); }
            }
            saveIndex();
            saveFaces();
            progress(total, total);
            List<PluginCall> ws;
            synchronized (indexWaiters) { indexing = false; ws = new ArrayList<>(indexWaiters); indexWaiters.clear(); }
            JSObject st = statusObj(total);
            for (PluginCall w : ws) w.resolve(st);
        }, "swipeclean-index").start();
    }

    private void progress(int done, int total) {
        JSObject p = new JSObject();
        p.put("done", done);
        p.put("total", total);
        notifyListeners("indexProgress", p);
    }

    private JSObject statusObj(int total) {
        JSObject st = new JSObject();
        loadFaces();
        int nFaces = 0, images = 0;
        synchronized (faces) { for (List<float[]> l : faces.values()) nFaces += l.size(); }
        for (String id : allIds()) if (!isVideo(id)) images++;
        int indexed;
        synchronized (prints) { indexed = prints.size(); }
        synchronized (faces) { indexed = Math.min(indexed, faceDone.size() + (total - images)); }   // both passes done
        st.put("indexed", Math.min(indexed, total));
        st.put("total", total);
        st.put("faces", nFaces);
        st.put("running", indexing);
        return st;
    }

    @PluginMethod
    public void indexStatus(PluginCall call) {
        getBridge().execute(() -> { loadIndex(); call.resolve(statusObj(allIds().size())); });
    }

    @PluginMethod
    public void findSimilar(PluginCall call) {
        String id = call.getString("id");
        int limit = call.getInt("limit", 80);
        if (id == null) { call.reject("id is required"); return; }
        getBridge().execute(() -> {
            loadIndex();
            long[] q;
            synchronized (prints) { q = prints.get(id); }
            if (q == null) { q = fingerprint(id); if (q != null) synchronized (prints) { prints.put(id, q); } }
            JSArray matches = new JSArray();
            if (q != null) {
                List<Object[]> all = new ArrayList<>();
                synchronized (prints) {
                    for (Map.Entry<String, long[]> e : prints.entrySet()) {
                        if (!e.getKey().equals(id)) all.add(new Object[] { e.getKey(), distance(q, e.getValue()) });
                    }
                }
                all.sort((a, b) -> Double.compare((double) a[1], (double) b[1]));
                for (int i = 0; i < Math.min(limit, all.size()); i++) {
                    JSObject m = new JSObject();
                    m.put("id", all.get(i)[0]);
                    m.put("d", all.get(i)[1]);
                    matches.put(m);
                }
            }
            JSObject ret = new JSObject();
            ret.put("matches", matches);
            call.resolve(ret);
        });
    }

    /** Duplicates and near-duplicates, compared with neighbours in date order. Best copy first. */
    @PluginMethod
    public void findDuplicates(PluginCall call) {
        double maxD = call.getDouble("maxDistance", 0.2);
        getBridge().execute(() -> {
            loadIndex();
            List<String> ordered = new ArrayList<>();
            Map<String, long[]> snap;
            synchronized (prints) { snap = new HashMap<>(prints); }
            for (String id : allIds()) if (snap.containsKey(id)) ordered.add(id);
            int n = ordered.size(), window = 40;
            int[] parent = new int[n];
            for (int i = 0; i < n; i++) parent[i] = i;
            for (int i = 0; i < n; i++) {
                long[] a = snap.get(ordered.get(i));
                for (int j = i + 1; j < Math.min(n, i + window); j++) {
                    if (isVideo(ordered.get(i)) != isVideo(ordered.get(j))) continue;
                    if (distance(a, snap.get(ordered.get(j))) <= maxD) parent[root(parent, j)] = root(parent, i);
                }
            }
            Map<Integer, List<String>> groups = new HashMap<>();
            for (int i = 0; i < n; i++) groups.computeIfAbsent(root(parent, i), k -> new ArrayList<>()).add(ordered.get(i));
            JSArray out = new JSArray();
            for (List<String> g : groups.values()) {
                if (g.size() < 2) continue;
                // best copy first: most pixels, then biggest file
                g.sort((x, y) -> {
                    long[] mx = meta(x), my = meta(y);
                    if (mx[0] != my[0]) return Long.compare(my[0], mx[0]);
                    return Long.compare(my[1], mx[1]);
                });
                JSObject o = new JSObject();
                o.put("ids", new JSArray(g));
                out.put(o);
            }
            JSObject ret = new JSObject();
            ret.put("groups", out);
            call.resolve(ret);
        });
    }

    private static int root(int[] p, int x) { while (p[x] != x) { p[x] = p[p[x]]; x = p[x]; } return x; }

    /** [pixels, bytes] for ranking copies. */
    private long[] meta(String id) {
        try (Cursor c = getContext().getContentResolver().query(uriFor(id),
                new String[] { MediaStore.MediaColumns.WIDTH, MediaStore.MediaColumns.HEIGHT, MediaStore.MediaColumns.SIZE }, null, null, null)) {
            if (c != null && c.moveToFirst()) return new long[] { (long) c.getInt(0) * c.getInt(1), c.getLong(2) };
        } catch (Exception ignored) { }
        return new long[] { 0, 0 };
    }

    // ---------- Computers (Swipe Clean Companion on a Mac / PC) ----------

    /** Finds companions on the Wi-Fi for ~3 s and returns name, address, port and announced fingerprint. */
    @PluginMethod
    public void discoverComputers(PluginCall call) {
        android.net.nsd.NsdManager nsd = (android.net.nsd.NsdManager) getContext().getSystemService(android.content.Context.NSD_SERVICE);
        List<android.net.nsd.NsdServiceInfo> found = java.util.Collections.synchronizedList(new ArrayList<>());
        android.net.nsd.NsdManager.DiscoveryListener l = new android.net.nsd.NsdManager.DiscoveryListener() {
            public void onDiscoveryStarted(String t) { }
            public void onDiscoveryStopped(String t) { }
            public void onStartDiscoveryFailed(String t, int e) { }
            public void onStopDiscoveryFailed(String t, int e) { }
            public void onServiceFound(android.net.nsd.NsdServiceInfo i) { found.add(i); }
            public void onServiceLost(android.net.nsd.NsdServiceInfo i) { }
        };
        nsd.discoverServices("_swipeclean._tcp", android.net.nsd.NsdManager.PROTOCOL_DNS_SD, l);
        new Thread(() -> {
            try { Thread.sleep(3000); } catch (InterruptedException ignored) { }
            try { nsd.stopServiceDiscovery(l); } catch (Exception ignored) { }
            JSArray out = new JSArray();
            for (android.net.nsd.NsdServiceInfo info : new ArrayList<>(found)) {   // resolve one at a time
                final Object lock = new Object();
                final android.net.nsd.NsdServiceInfo[] res = new android.net.nsd.NsdServiceInfo[1];
                nsd.resolveService(info, new android.net.nsd.NsdManager.ResolveListener() {
                    public void onResolveFailed(android.net.nsd.NsdServiceInfo i, int e) { synchronized (lock) { lock.notify(); } }
                    public void onServiceResolved(android.net.nsd.NsdServiceInfo i) { res[0] = i; synchronized (lock) { lock.notify(); } }
                });
                synchronized (lock) { try { lock.wait(4000); } catch (InterruptedException ignored) { } }
                if (res[0] == null || res[0].getHost() == null) continue;
                JSObject c = new JSObject();
                c.put("name", res[0].getServiceName());
                c.put("host", res[0].getHost().getHostAddress());
                c.put("port", res[0].getPort());
                byte[] fp = res[0].getAttributes().get("fp");
                c.put("fp", fp == null ? "" : new String(fp, java.nio.charset.StandardCharsets.UTF_8));
                out.put(c);
            }
            JSObject ret = new JSObject();
            ret.put("computers", out);
            call.resolve(ret);
        }).start();
    }

    /** SHA-256 of each item's file: equal fingerprints mean byte-for-byte identical files. */
    private static final Map<String, String> hashCache = new HashMap<>();
    @PluginMethod
    public void hashItems(PluginCall call) {
        JSArray arr = call.getArray("ids");
        getBridge().execute(() -> {
            JSObject hashes = new JSObject();
            JSArray missing = new JSArray();
            try {
                List<String> ids = arr.toList();
                for (int i = 0; i < ids.size(); i++) {
                    String id = ids.get(i);
                    String h;
                    synchronized (hashCache) { h = hashCache.get(id); }
                    if (h == null) {
                        try (InputStream in = getContext().getContentResolver().openInputStream(uriFor(id))) {
                            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
                            byte[] b = new byte[1 << 16]; int r;
                            while ((r = in.read(b)) > 0) md.update(b, 0, r);
                            StringBuilder sb = new StringBuilder();
                            for (byte x : md.digest()) sb.append(String.format("%02x", x));
                            h = sb.toString();
                            synchronized (hashCache) { hashCache.put(id, h); }
                        } catch (Exception e) { h = null; }
                    }
                    if (h != null) hashes.put(id, h); else missing.put(id);
                    JSObject prog = new JSObject(); prog.put("done", i + 1); prog.put("total", ids.size());
                    notifyListeners("hashProgress", prog);
                }
            } catch (Exception e) { call.reject("Could not read files", e); return; }
            JSObject ret = new JSObject();
            ret.put("hashes", hashes); ret.put("missing", missing);
            call.resolve(ret);
        });
    }

    /** HTTPS to a paired computer; only the certificate whose SHA-256 matches `pin` is trusted.
     *  With saveExt the reply (e.g. a video) is written to a file and its path returned. */
    @PluginMethod
    public void computerRequest(PluginCall call) {
        String host = call.getString("host"), path = call.getString("path");
        if (host == null || path == null) { call.reject("host and path are required"); return; }
        int port = call.getInt("port", 8787);
        String pin = call.getString("pin", "").toLowerCase();
        String method = call.getString("method", "GET");
        String token = call.getString("token", "");
        boolean binary = Boolean.TRUE.equals(call.getBoolean("binary", false));
        JSObject body = call.getObject("body", null);
        int timeoutMs = (int) (call.getDouble("timeout", 30.0) * 1000);
        String saveExt = call.getString("saveExt", null);
        String progressId = call.getString("progressId", null);
        new Thread(() -> {
            final String[] seen = { "" };
            final boolean[] mismatch = { false };
            try {
                javax.net.ssl.TrustManager tm = new javax.net.ssl.X509TrustManager() {
                    public void checkClientTrusted(java.security.cert.X509Certificate[] c, String a) { }
                    public void checkServerTrusted(java.security.cert.X509Certificate[] chain, String a) throws java.security.cert.CertificateException {
                        try {
                            byte[] h = java.security.MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                            StringBuilder sb = new StringBuilder();
                            for (byte b : h) sb.append(String.format("%02x", b));
                            seen[0] = sb.toString();
                        } catch (Exception e) { throw new java.security.cert.CertificateException(e); }
                        if (!pin.isEmpty() && !pin.equals(seen[0])) { mismatch[0] = true; throw new java.security.cert.CertificateException("pin mismatch"); }
                    }
                    public java.security.cert.X509Certificate[] getAcceptedIssuers() { return new java.security.cert.X509Certificate[0]; }
                };
                javax.net.ssl.SSLContext ctx = javax.net.ssl.SSLContext.getInstance("TLS");
                ctx.init(null, new javax.net.ssl.TrustManager[] { tm }, null);
                String h = host.contains(":") ? "[" + host + "]" : host;
                javax.net.ssl.HttpsURLConnection con = (javax.net.ssl.HttpsURLConnection) new java.net.URL("https://" + h + ":" + port + path).openConnection();
                con.setSSLSocketFactory(ctx.getSocketFactory());
                con.setHostnameVerifier((x, y) -> true);   // identity is checked by the pinned certificate instead
                con.setConnectTimeout(8000);
                con.setReadTimeout(timeoutMs);
                con.setRequestMethod(method);
                if (!token.isEmpty()) con.setRequestProperty("Authorization", "Bearer " + token);
                if (body != null) {
                    con.setDoOutput(true);
                    con.setRequestProperty("Content-Type", "application/json");
                    con.getOutputStream().write(body.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));
                }
                int status = con.getResponseCode();
                if (saveExt != null) {
                    File dir = new File(getContext().getCacheDir(), "pcfiles"); dir.mkdirs();
                    File dest = new File(dir, java.util.UUID.randomUUID() + "." + (saveExt.isEmpty() ? "bin" : saveExt));
                    JSObject ret = new JSObject();
                    ret.put("status", status);
                    if (status == 200) {
                        // With progressId: "pcProgress" events, and cancelDownload stops it.
                        long total = con.getContentLengthLong(), done = 0, last = 0;
                        boolean cancelled = false;
                        if (progressId != null) downloads.put(progressId, false);
                        File part = new File(dir, dest.getName() + ".part");
                        try (InputStream in = con.getInputStream(); FileOutputStream out = new FileOutputStream(part)) {
                            byte[] b = new byte[1 << 16]; int r;
                            while ((r = in.read(b)) > 0) {
                                out.write(b, 0, r);
                                done += r;
                                if (progressId == null) continue;
                                if (Boolean.TRUE.equals(downloads.get(progressId))) { cancelled = true; break; }
                                long now = System.currentTimeMillis();
                                if (total > 0 && now - last > 250) {
                                    last = now;
                                    JSObject ev = new JSObject();
                                    ev.put("id", progressId); ev.put("fraction", (double) done / total);
                                    notifyListeners("pcProgress", ev);
                                }
                            }
                        } finally {
                            if (progressId != null) downloads.remove(progressId);
                        }
                        if (cancelled || !part.renameTo(dest)) { part.delete(); con.disconnect(); ret.put("status", 0); ret.put("cancelled", true); call.resolve(ret); return; }
                        ret.put("path", android.net.Uri.fromFile(dest).toString());
                    }
                    call.resolve(ret);
                    return;
                }
                InputStream in = status >= 400 ? con.getErrorStream() : con.getInputStream();
                java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
                if (in != null) { byte[] b = new byte[65536]; int r; while ((r = in.read(b)) > 0) buf.write(b, 0, r); in.close(); }
                JSObject ret = new JSObject();
                ret.put("status", status);
                ret.put("fp", seen[0]);
                if (binary) ret.put("base64", android.util.Base64.encodeToString(buf.toByteArray(), android.util.Base64.NO_WRAP));
                else ret.put("text", buf.toString("UTF-8"));
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(mismatch[0] ? "This computer's identity changed. Pair it again." : "Couldn't reach the computer: " + e.getMessage());
            }
        }).start();
    }

    private final java.util.concurrent.ConcurrentHashMap<String, Boolean> downloads = new java.util.concurrent.ConcurrentHashMap<>();

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        String id = call.getString("id", "");
        if (downloads.containsKey(id)) downloads.put(id, true);
        call.resolve();
    }

    /** Deletes downloaded computer videos, except the paths in `keep` (still on screen). */
    @PluginMethod
    public void removePcFiles(PluginCall call) {
        Set<String> keep = new HashSet<>();
        try {
            JSArray a = call.getArray("keep", new JSArray());
            for (int i = 0; i < a.length(); i++) keep.add(new File(Uri.parse(a.getString(i)).getPath()).getName());
        } catch (Exception ignored) { }
        File[] files = new File(getContext().getCacheDir(), "pcfiles").listFiles();
        if (files != null) for (File f : files) if (!keep.contains(f.getName()) && !f.getName().endsWith(".part")) f.delete();
        call.resolve();
    }

    // ---------- People (face recognition) ----------

    private File faceDir() { File d = new File(getContext().getCacheDir(), "faces"); d.mkdirs(); return d; }
    private File facesFile() { return new File(getContext().getFilesDir(), "faces-v2.bin"); }

    private void analyzeFaces(String id) {
        try {
            if (faceEngine == null && !faceEngineFailed) {
                try { faceEngine = new FaceEngine(getContext()); }
                catch (Throwable t) { faceEngineFailed = true; android.util.Log.e(FaceEngine.TAG, "Face models failed to load", t); }
            }
            if (faceEngine == null) return;
            Bitmap bmp = load(id, 1024);
            if (bmp == null) return;
            if (bmp.getConfig() != Bitmap.Config.ARGB_8888) bmp = bmp.copy(Bitmap.Config.ARGB_8888, false);
            List<FaceEngine.Face> found = faceEngine.analyze(bmp);
            List<float[]> rows = new ArrayList<>();
            int k = 0;
            for (FaceEngine.Face f : found) {
                float[] row = new float[4 + f.embedding.length];
                row[0] = f.x; row[1] = f.y; row[2] = f.w; row[3] = f.h;
                System.arraycopy(f.embedding, 0, row, 4, f.embedding.length);
                rows.add(row);
                saveFaceThumb(bmp, f, faceName(id, k++));
            }
            synchronized (faces) { faces.put(id, rows); faceDone.add(id); }
        } catch (Throwable t) {
            android.util.Log.w(FaceEngine.TAG, "faces failed for " + id, t);
            synchronized (faces) { faceDone.add(id); }   // don't retry a broken photo forever
        }
    }

    private static String faceName(String id, int k) { return id + "_" + k + ".jpg"; }

    private void saveFaceThumb(Bitmap bmp, FaceEngine.Face f, String name) {
        try {
            float side = Math.max(f.w, f.h) * 1.35f, cx = f.x + f.w / 2, cy = f.y + f.h / 2;
            int x = (int) Math.max(0, cx - side / 2), y = (int) Math.max(0, cy - side / 2);
            int s = (int) Math.min(side, Math.min(bmp.getWidth() - x, bmp.getHeight() - y));
            if (s < 8) return;
            Bitmap crop = Bitmap.createScaledBitmap(Bitmap.createBitmap(bmp, x, y, s, s), 120, 120, true);
            try (FileOutputStream out = new FileOutputStream(new File(faceDir(), name))) {
                crop.compress(Bitmap.CompressFormat.JPEG, 80, out);
            }
        } catch (Exception ignored) { }
    }

    private void loadFaces() {
        synchronized (faces) {
            if (facesLoaded) return;
            facesLoaded = true;
            File f = facesFile();
            if (!f.exists()) return;
            try (DataInputStream in = new DataInputStream(new BufferedInputStream(new FileInputStream(f)))) {
                int n = in.readInt();
                for (int i = 0; i < n; i++) {
                    String id = in.readUTF();
                    int m = in.readInt();
                    List<float[]> rows = new ArrayList<>();
                    for (int j = 0; j < m; j++) {
                        float[] row = new float[in.readInt()];
                        for (int k = 0; k < row.length; k++) row[k] = in.readFloat();
                        rows.add(row);
                    }
                    faces.put(id, rows);
                    faceDone.add(id);
                }
            } catch (Exception ignored) { }
        }
    }

    private void saveFaces() {
        synchronized (faces) {
            try (DataOutputStream out = new DataOutputStream(new BufferedOutputStream(new FileOutputStream(facesFile())))) {
                out.writeInt(faceDone.size());
                for (String id : faceDone) {
                    List<float[]> rows = faces.containsKey(id) ? faces.get(id) : new ArrayList<>();
                    out.writeUTF(id);
                    out.writeInt(rows.size());
                    for (float[] row : rows) { out.writeInt(row.length); for (float x : row) out.writeFloat(x); }
                }
            } catch (Exception ignored) { }
        }
    }

    /** Groups faces by person: cosine similarity against each group's average face. */
    @PluginMethod
    public void getPeople(PluginCall call) {
        double strict = call.getDouble("strictness", 0.5);
        getBridge().execute(() -> {
            loadFaces();
            // SFace: same person is usually cosine ≥ ~0.36 (OpenCV's suggested threshold).
            float minCos = (float) (0.22 + 0.32 * strict);
            List<float[]> sums = new ArrayList<>(), cents = new ArrayList<>();
            List<List<String[]>> members = new ArrayList<>();
            Map<String, List<float[]>> snap;
            synchronized (faces) { snap = new HashMap<>(faces); }
            List<String> ids = new ArrayList<>(snap.keySet());
            Collections.sort(ids);
            for (String id : ids) {
                List<float[]> rows = snap.get(id);
                for (int k = 0; k < rows.size(); k++) {
                    float[] row = rows.get(k);
                    int dim = row.length - 4;
                    int best = -1; float bestCos = -2;
                    for (int g = 0; g < cents.size(); g++) {
                        float[] c = cents.get(g);
                        float dot = 0;
                        for (int i = 0; i < dim; i++) dot += c[i] * row[4 + i];
                        if (dot > bestCos) { bestCos = dot; best = g; }
                    }
                    if (best >= 0 && bestCos >= minCos) {
                        float[] sum = sums.get(best), c = cents.get(best);
                        double n = 0;
                        for (int i = 0; i < dim; i++) { sum[i] += row[4 + i]; n += sum[i] * sum[i]; }
                        n = Math.sqrt(n);
                        for (int i = 0; i < dim; i++) c[i] = (float) (sum[i] / n);
                        members.get(best).add(new String[] { id, String.valueOf(k) });
                    } else {
                        float[] v = new float[dim];
                        System.arraycopy(row, 4, v, 0, dim);
                        sums.add(v.clone()); cents.add(v);
                        List<String[]> m = new ArrayList<>();
                        m.add(new String[] { id, String.valueOf(k) });
                        members.add(m);
                    }
                }
            }
            List<JSObject> people = new ArrayList<>();
            for (List<String[]> m : members) {
                Set<String> photoIds = new java.util.LinkedHashSet<>();
                for (String[] x : m) photoIds.add(x[0]);
                if (photoIds.size() < 3) continue;   // a "person" needs a few photos
                JSObject p = new JSObject();
                p.put("ids", new JSArray(photoIds));
                p.put("count", photoIds.size());
                p.put("thumb", Uri.fromFile(new File(faceDir(), faceName(m.get(0)[0], Integer.parseInt(m.get(0)[1])))).toString());
                people.add(p);
            }
            people.sort((a, b) -> Integer.compare(b.optInt("count"), a.optInt("count")));
            JSArray out = new JSArray();
            for (int i = 0; i < Math.min(40, people.size()); i++) out.put(people.get(i));
            JSObject ret = new JSObject();
            ret.put("people", out);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", getContext().getPackageName(), null));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }

    private static void deleteDir(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteDir(k);
        f.delete();
    }
}
