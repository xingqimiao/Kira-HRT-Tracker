package com.kiramyao.hrt

import android.app.Activity
import android.app.ActivityManager
import android.content.Context
import android.os.StatFs
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.min

/**
 * Native bridge for local offline OCR model management (PP-LCNet orientation + PP-OCRv6).
 *
 * Models (~36.1 MB total) are downloaded on demand with explicit user consent to
 * `filesDir/ocr-models/` using 6-thread HTTP Range chunking, multi-mirror fallback,
 * background Foreground Service persistence, and SHA-256 verification.
 */
class HrtOcrBridge(
  private val activity: Activity,
  private val webViewProvider: () -> WebView?,
) {
  data class ModelSpec(
    val key: String,
    val fileName: String,
    val urls: List<String>,
    val sizeBytes: Long,
    val sha256: String,
  )

  private data class ChunkState(
    val start: Long,
    val end: Long,
    @Volatile var done: Long,
  )

  companion object {
    private const val TAG = "HrtOcr"
    private const val PREFS_NAME = "hrt-prefs"
    private const val LEGACY_CLEANED_KEY = "ppocr_legacy_cleaned_v1"
    private const val PREF_GPU_IN_FLIGHT = "ocr_gpu_in_flight"
    private const val PREF_GPU_DISABLED = "ocr_gpu_disabled"
    private const val CHUNK_THREADS = 6
    private const val MULTI_THREAD_MIN_BYTES = 16L * 1024L * 1024L
    private const val CONNECT_TIMEOUT_MS = 12_000
    private const val READ_TIMEOUT_MS = 25_000

    private val MODELS = listOf(
      ModelSpec(
        key = "ori",
        fileName = "doc_ori.onnx",
        urls = listOf(
          "https://www.modelscope.cn/models/PaddlePaddle/PP-LCNet_x1_0_doc_ori_onnx/resolve/b9f9da3832be9c12fa769a59c7b72dbd77de7daf/inference.onnx",
          "https://hf-mirror.com/PaddlePaddle/PP-LCNet_x1_0_doc_ori_onnx/resolve/main/inference.onnx",
          "https://hrt.kiramyao.com/ocr/doc_ori.onnx",
        ),
        sizeBytes = 6_788_069L,
        sha256 = "af9a0a4f317ff0709ce752067807f819cb15d883f8ecad89f28df1c6ee2d9c92",
      ),
      ModelSpec(
        key = "det",
        fileName = "small_det.onnx",
        urls = listOf(
          "https://www.modelscope.cn/models/PaddlePaddle/PP-OCRv6_small_det_onnx/resolve/37b02eded8dbca659f8ee5d51f822ea1ebd9bcba/inference.onnx",
          "https://hrt.kiramyao.com/ocr/small_det.onnx",
        ),
        sizeBytes = 9_880_512L,
        sha256 = "d73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e",
      ),
      ModelSpec(
        key = "rec",
        fileName = "small_rec.onnx",
        urls = listOf(
          "https://www.modelscope.cn/models/PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/ba215b1cc49d9ed4459d161b96778e8643fe0c1f/inference.onnx",
          "https://hrt.kiramyao.com/ocr/small_rec.onnx",
        ),
        sizeBytes = 21_159_378L,
        sha256 = "5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634",
      ),
      ModelSpec(
        key = "dict",
        fileName = "small_dict.txt",
        urls = listOf(
          "https://hrt.kiramyao.com/ocr/small_dict.txt",
        ),
        sizeBytes = 74_949L,
        sha256 = "e07ed91571983f5ee096df61ad7cb585eb79411715553ff14f5882b6052b24e0",
      ),
    )

    private val OBSOLETE_MODEL_FILES = setOf(
      "PaddleOCR-VL-1.8-GGUF.gguf",
      "PaddleOCR-VL-1.8-GGUF.gguf.part",
      "PaddleOCR-VL-1.8-GGUF-mmproj.gguf",
      "PaddleOCR-VL-1.8-GGUF-mmproj.gguf.part",
      "PaddleOCR-VL-1.8-Q4_K_M.gguf",
      "PaddleOCR-VL-1.8-Q4_K_M.gguf.part",
      "PaddleOCR-VL-1.8-Q4_K_M.gguf.chunks",
      "mmproj-PaddleOCR-VL-1.8-Q4_K_M.gguf",
      "mmproj-PaddleOCR-VL-1.8-Q4_K_M.gguf.part",
      "mmproj-PaddleOCR-VL-1.8-Q4_K_M.gguf.chunks",
      "PaddleOCR-VL-1.8.Q4_K_M.gguf",
      "PaddleOCR-VL-1.8.Q4_K_M.gguf.part",
      "PaddleOCR-VL-1.8.Q4_K_M.gguf.chunks",
    )
  }

  private val downloading = AtomicBoolean(false)
  private val cancelled = AtomicBoolean(false)
  private val activeConnections = java.util.Collections.synchronizedSet(HashSet<HttpURLConnection>())

  private fun purgeObsoleteModels(dir: File) {
    for (name in OBSOLETE_MODEL_FILES) {
      val obsolete = File(dir, name)
      if (obsolete.exists()) obsolete.delete()
    }
  }

  private fun modelsDir(): File = File(activity.filesDir, "ocr-models").apply {
    mkdirs()
    purgeObsoleteModels(this)
  }

  private fun isModelPresent(spec: ModelSpec): Boolean {
    val file = File(modelsDir(), spec.fileName)
    return file.exists() && file.length() == spec.sizeBytes
  }

  private fun isInstalled(): Boolean = MODELS.all { isModelPresent(it) }

  private fun freeStorageBytes(): Long {
    return try {
      StatFs(modelsDir().absolutePath).availableBytes
    } catch (_: Exception) {
      0L
    }
  }

  private fun totalRamMb(): Long {
    return try {
      val am = activity.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return 0L
      val info = ActivityManager.MemoryInfo()
      am.getMemoryInfo(info)
      info.totalMem / (1024L * 1024L)
    } catch (_: Exception) {
      0L
    }
  }

  private fun postEvent(name: String, payload: JSONObject) {
    val json = payload.toString()
    webViewProvider()?.post {
      webViewProvider()?.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('$name',{detail:$json}))",
        null,
      )
    }
  }

  private fun partialFileBytes(dir: File, spec: ModelSpec): Long {
    val chunksFile = File(dir, "${spec.fileName}.chunks")
    if (chunksFile.exists()) {
      return readChunks(chunksFile, spec.sizeBytes)?.sumOf { it.done } ?: 0L
    }
    val part = File(dir, "${spec.fileName}.part")
    return if (part.exists() && part.length() <= spec.sizeBytes) part.length() else 0L
  }

  @JavascriptInterface
  fun getStatus(): String {
    val dir = modelsDir()
    val required = MODELS.sumOf { it.sizeBytes }
    var installedBytes = 0L
    val filesArr = JSONArray()
    for (spec in MODELS) {
      val ready = isModelPresent(spec)
      if (ready) {
        installedBytes += File(dir, spec.fileName).length()
      } else {
        installedBytes += partialFileBytes(dir, spec)
      }
      filesArr.put(
        JSONObject()
          .put("key", spec.key)
          .put("fileName", spec.fileName)
          .put("sizeBytes", spec.sizeBytes)
          .put("installed", ready),
      )
    }
    return JSONObject()
      .put("installed", isInstalled())
      .put("downloading", downloading.get())
      .put("requiredBytes", required)
      .put("installedBytes", installedBytes)
      .put("freeStorageBytes", freeStorageBytes())
      .put("totalRamMb", totalRamMb())
      .put("nativeEngineReady", true)
      .put("files", filesArr)
      .toString()
  }

  private fun openWithRedirects(rawUrl: String, rangeHeader: String?): Pair<HttpURLConnection, String> {
    var currentUrl = rawUrl
    for (hop in 0 until 8) {
      val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
        connectTimeout = CONNECT_TIMEOUT_MS
        readTimeout = READ_TIMEOUT_MS
        instanceFollowRedirects = false
        setRequestProperty("User-Agent", "KiraHRT/2.5 Android")
        if (rangeHeader != null) setRequestProperty("Range", rangeHeader)
      }
      activeConnections.add(conn)
      try {
        conn.connect()
        val code = conn.responseCode
        if (code in 300..308 && code != 304) {
          val location = conn.getHeaderField("Location") ?: throw IllegalStateException("redirect_without_location:$code")
          val nextUrl = URL(URL(currentUrl), location).toString()
          conn.disconnect()
          activeConnections.remove(conn)
          currentUrl = nextUrl
          continue
        }
        return Pair(conn, currentUrl)
      } catch (e: Exception) {
        conn.disconnect()
        activeConnections.remove(conn)
        throw e
      }
    }
    throw IllegalStateException("too_many_redirects")
  }

  private fun probeRangeSupport(mirrorUrl: String): String? {
    return try {
      val (conn, resolvedUrl) = openWithRedirects(mirrorUrl, "bytes=0-0")
      try {
        val code = conn.responseCode
        if (code == HttpURLConnection.HTTP_PARTIAL) resolvedUrl else null
      } finally {
        conn.disconnect()
        activeConnections.remove(conn)
      }
    } catch (e: Exception) {
      Log.w(TAG, "Mirror probe failed ($mirrorUrl): ${e.message}")
      null
    }
  }

  private fun createInitialChunks(totalBytes: Long, count: Int): List<ChunkState> {
    val chunkSize = totalBytes / count
    val list = ArrayList<ChunkState>(count)
    var offset = 0L
    for (i in 0 until count) {
      val end = if (i == count - 1) totalBytes - 1 else offset + chunkSize - 1
      list.add(ChunkState(offset, end, 0L))
      offset = end + 1
    }
    return list
  }

  private fun readChunks(file: File, expectedTotal: Long): List<ChunkState>? {
    if (!file.exists()) return null
    return try {
      val lines = file.readLines().filter { it.isNotBlank() }
      if (lines.isEmpty()) return null
      val list = ArrayList<ChunkState>(lines.size)
      var totalCovered = 0L
      for (line in lines) {
        val parts = line.split(',')
        if (parts.size != 3) return null
        val start = parts[0].toLong()
        val end = parts[1].toLong()
        val done = parts[2].toLong()
        val span = end - start + 1
        if (start != totalCovered || end < start || done < 0 || done > span) return null
        list.add(ChunkState(start, end, done))
        totalCovered += span
      }
      if (totalCovered != expectedTotal) null else list
    } catch (_: Exception) {
      null
    }
  }

  @Synchronized
  private fun saveChunks(file: File, chunks: List<ChunkState>) {
    val sb = StringBuilder(chunks.size * 32)
    for (c in chunks) {
      sb.append(c.start).append(',').append(c.end).append(',').append(c.done).append('\n')
    }
    file.writeText(sb.toString())
  }

  private fun emitProgress(
    spec: ModelSpec,
    idx: Int,
    fileDownloaded: Long,
    overallDownloaded: Long,
    totalRequired: Long,
  ) {
    postEvent(
      "hrt-ocr-download",
      JSONObject()
        .put("phase", "downloading")
        .put("fileKey", spec.key)
        .put("fileName", spec.fileName)
        .put("fileIndex", idx)
        .put("fileCount", MODELS.size)
        .put("fileDownloaded", fileDownloaded)
        .put("fileTotal", spec.sizeBytes)
        .put("overallDownloaded", overallDownloaded)
        .put("overallTotal", totalRequired),
    )
  }

  private fun updateServiceNotif(idx: Int, overallDone: Long, totalRequired: Long) {
    val pct = if (totalRequired > 0) ((overallDone * 100L) / totalRequired).toInt().coerceIn(0, 100) else 0
    val mbDone = overallDone / (1024.0 * 1024.0)
    val mbTotal = totalRequired / (1024.0 * 1024.0)
    HrtOcrDownloadService.update(
      activity.applicationContext,
      activity.getString(R.string.app_name),
      "PP-OCRv6 (${idx + 1}/${MODELS.size}) %.1f / %.1f MB (%d%%)".format(mbDone, mbTotal, pct),
      pct,
    )
  }

  private fun downloadMultiThread(
    spec: ModelSpec,
    idx: Int,
    part: File,
    chunksFile: File,
    completedBytes: Long,
    totalRequired: Long,
  ): Boolean {
    var mirrorIdx = -1
    var activeResolvedUrl: String? = null
    for (i in spec.urls.indices) {
      if (cancelled.get()) return false
      val probed = probeRangeSupport(spec.urls[i])
      if (probed != null) {
        mirrorIdx = i
        activeResolvedUrl = probed
        break
      }
    }
    if (mirrorIdx < 0 || activeResolvedUrl == null) {
      return false
    }
    val initialResolvedUrl: String = activeResolvedUrl

    var chunks = readChunks(chunksFile, spec.sizeBytes)
    if (chunks == null || !part.exists() || part.length() != spec.sizeBytes) {
      RandomAccessFile(part, "rw").use { it.setLength(spec.sizeBytes) }
      chunks = createInitialChunks(spec.sizeBytes, CHUNK_THREADS)
      saveChunks(chunksFile, chunks)
    }

    val fileCounter = AtomicLong(chunks.sumOf { it.done })
    val lastUiEmit = AtomicLong(0L)
    val lastNotifEmit = AtomicLong(0L)
    val lastChunkSave = AtomicLong(0L)
    val tStart = System.currentTimeMillis()
    val startBytes = fileCounter.get()

    Log.i(
      TAG,
      "Starting $CHUNK_THREADS-thread Range download: ${spec.fileName} (${spec.sizeBytes / 1024 / 1024} MB) via ${URL(spec.urls[mirrorIdx]).host}",
    )

    val pool = Executors.newFixedThreadPool(CHUNK_THREADS)
    try {
      val futures = ArrayList<Future<*>>(chunks.size)
      for (chunk in chunks) {
        futures.add(
          pool.submit {
            var localMirrorIdx = mirrorIdx
            var chunkUrl: String = initialResolvedUrl
            var attempt = 0
            while (!cancelled.get()) {
              val remaining = (chunk.end - chunk.start + 1) - chunk.done
              if (remaining <= 0) break

              val rangeStart = chunk.start + chunk.done
              try {
                val (conn, resolved) = openWithRedirects(chunkUrl, "bytes=$rangeStart-${chunk.end}")
                chunkUrl = resolved
                try {
                  if (conn.responseCode != HttpURLConnection.HTTP_PARTIAL) {
                    throw IllegalStateException("expected_206_got_${conn.responseCode}")
                  }
                  conn.inputStream.use { input ->
                    RandomAccessFile(part, "rw").use { raf ->
                      raf.seek(rangeStart)
                      val buf = ByteArray(64 * 1024)
                      while (!cancelled.get()) {
                        val toRead = min(buf.size.toLong(), (chunk.end - chunk.start + 1) - chunk.done).toInt()
                        if (toRead <= 0) break
                        val read = input.read(buf, 0, toRead)
                        if (read <= 0) break
                        raf.write(buf, 0, read)
                        chunk.done += read
                        val curFileBytes = fileCounter.addAndGet(read.toLong())
                        val now = System.currentTimeMillis()

                        val prevSave = lastChunkSave.get()
                        if (now - prevSave >= 1500L && lastChunkSave.compareAndSet(prevSave, now)) {
                          saveChunks(chunksFile, chunks)
                        }

                        val prevUi = lastUiEmit.get()
                        if ((now - prevUi >= 150L || curFileBytes >= spec.sizeBytes) &&
                          lastUiEmit.compareAndSet(prevUi, now)
                        ) {
                          emitProgress(spec, idx, curFileBytes, completedBytes + curFileBytes, totalRequired)
                        }

                        val prevNotif = lastNotifEmit.get()
                        if (now - prevNotif >= 500L && lastNotifEmit.compareAndSet(prevNotif, now)) {
                          updateServiceNotif(idx, completedBytes + curFileBytes, totalRequired)
                        }
                      }
                    }
                  }
                } finally {
                  conn.disconnect()
                  activeConnections.remove(conn)
                }
              } catch (e: Exception) {
                if (cancelled.get()) break
                attempt += 1
                saveChunks(chunksFile, chunks)
                if (attempt >= 3) {
                  localMirrorIdx += 1
                  if (localMirrorIdx >= spec.urls.size) throw e
                  attempt = 0
                }
                chunkUrl = spec.urls[localMirrorIdx]
                Log.w(TAG, "Chunk retry (${spec.fileName}, attempt=$attempt, mirror=$localMirrorIdx): ${e.message}")
                Thread.sleep(500L * attempt.coerceAtLeast(1))
              }
            }
          },
        )
      }

      for (f in futures) {
        f.get()
      }
    } finally {
      saveChunks(chunksFile, chunks)
      pool.shutdownNow()
    }

    if (cancelled.get()) return true

    val elapsedSec = ((System.currentTimeMillis() - tStart).coerceAtLeast(1L)) / 1000.0
    val mbMoved = (fileCounter.get() - startBytes) / (1024.0 * 1024.0)
    Log.i(TAG, "Finished $CHUNK_THREADS-thread download: ${spec.fileName} in ${"%.1f".format(elapsedSec)}s (${"%.2f".format(mbMoved / elapsedSec)} MB/s)")
    return true
  }

  private fun downloadSingleStream(
    spec: ModelSpec,
    idx: Int,
    part: File,
    completedBytes: Long,
    totalRequired: Long,
  ) {
    var lastError: Exception? = null
    for ((mIdx, mirrorUrl) in spec.urls.withIndex()) {
      if (cancelled.get()) return
      try {
        var existing = if (part.exists() && part.length() < spec.sizeBytes) part.length() else 0L
        if (part.exists() && part.length() >= spec.sizeBytes) {
          part.delete()
          existing = 0L
        }
        val rangeHdr = if (existing > 0L) "bytes=$existing-" else null
        val (conn, _) = openWithRedirects(mirrorUrl, rangeHdr)
        try {
          val code = conn.responseCode
          if (code != HttpURLConnection.HTTP_OK && code != HttpURLConnection.HTTP_PARTIAL) {
            throw IllegalStateException("HTTP $code")
          }
          val append = code == HttpURLConnection.HTTP_PARTIAL && existing > 0L
          if (!append) existing = 0L

          var fileDownloaded = existing
          var lastEmit = 0L
          var lastNotif = 0L
          val buf = ByteArray(64 * 1024)

          conn.inputStream.use { input ->
            FileOutputStream(part, append).use { output ->
              while (!cancelled.get()) {
                val read = input.read(buf)
                if (read <= 0) break
                output.write(buf, 0, read)
                fileDownloaded += read
                val now = System.currentTimeMillis()
                if (now - lastEmit >= 120L || fileDownloaded >= spec.sizeBytes) {
                  lastEmit = now
                  emitProgress(spec, idx, fileDownloaded, completedBytes + fileDownloaded, totalRequired)
                }
                if (now - lastNotif >= 500L) {
                  lastNotif = now
                  updateServiceNotif(idx, completedBytes + fileDownloaded, totalRequired)
                }
              }
            }
          }
          return
        } finally {
          conn.disconnect()
          activeConnections.remove(conn)
        }
      } catch (e: Exception) {
        if (cancelled.get()) return
        lastError = e
        Log.w(TAG, "Single-stream mirror $mIdx failed (${spec.fileName}): ${e.message}")
      }
    }
    throw lastError ?: IllegalStateException("download_failed:${spec.fileName}")
  }

  @JavascriptInterface
  fun startDownload() {
    if (!downloading.compareAndSet(false, true)) return
    cancelled.set(false)

    val appCtx = activity.applicationContext
    HrtOcrDownloadService.start(
      appCtx,
      activity.getString(R.string.app_name),
      "PP-OCRv6",
    )

    Thread {
      val dir = modelsDir()
      val totalRequired = MODELS.sumOf { it.sizeBytes }
      var completedBytes = MODELS.filter { isModelPresent(it) }.sumOf { it.sizeBytes }

      try {
        for ((idx, spec) in MODELS.withIndex()) {
          if (cancelled.get()) {
            postEvent("hrt-ocr-download", JSONObject().put("phase", "cancelled"))
            return@Thread
          }
          val target = File(dir, spec.fileName)
          if (isModelPresent(spec)) continue

          val part = File(dir, "${spec.fileName}.part")
          val chunksFile = File(dir, "${spec.fileName}.chunks")

          var usedMulti = false
          if (spec.sizeBytes >= MULTI_THREAD_MIN_BYTES) {
            usedMulti = downloadMultiThread(spec, idx, part, chunksFile, completedBytes, totalRequired)
          }
          if (!usedMulti && !cancelled.get()) {
            if (chunksFile.exists()) chunksFile.delete()
            downloadSingleStream(spec, idx, part, completedBytes, totalRequired)
          }
          if (cancelled.get()) {
            postEvent("hrt-ocr-download", JSONObject().put("phase", "cancelled"))
            return@Thread
          }

          postEvent(
            "hrt-ocr-download",
            JSONObject()
              .put("phase", "verifying")
              .put("fileKey", spec.key)
              .put("fileName", spec.fileName)
              .put("fileIndex", idx)
              .put("fileCount", MODELS.size)
              .put("fileDownloaded", spec.sizeBytes)
              .put("fileTotal", spec.sizeBytes)
              .put("overallDownloaded", completedBytes + spec.sizeBytes)
              .put("overallTotal", totalRequired),
          )

          val actualSha = sha256File(part)
          if (!actualSha.equals(spec.sha256, ignoreCase = true)) {
            part.delete()
            chunksFile.delete()
            throw IllegalStateException("checksum_mismatch:${spec.fileName}")
          }
          if (chunksFile.exists()) chunksFile.delete()
          if (target.exists()) target.delete()
          if (!part.renameTo(target)) {
            throw IllegalStateException("rename_failed:${spec.fileName}")
          }
          completedBytes += spec.sizeBytes
        }

        postEvent(
          "hrt-ocr-download",
          JSONObject()
            .put("phase", "done")
            .put("overallDownloaded", totalRequired)
            .put("overallTotal", totalRequired),
        )
      } catch (e: Exception) {
        val rootCause = if (e is java.util.concurrent.ExecutionException) (e.cause ?: e) else e
        if (cancelled.get()) {
          postEvent("hrt-ocr-download", JSONObject().put("phase", "cancelled"))
        } else {
          postEvent(
            "hrt-ocr-download",
            JSONObject()
              .put("phase", "error")
              .put("error", rootCause.message ?: "download_failed"),
          )
        }
      } finally {
        synchronized(activeConnections) {
          for (c in activeConnections) {
            try { c.disconnect() } catch (_: Exception) {}
          }
          activeConnections.clear()
        }
        downloading.set(false)
        HrtOcrDownloadService.stop(appCtx)
      }
    }.start()
  }

  @JavascriptInterface
  fun cancelDownload() {
    cancelled.set(true)
    synchronized(activeConnections) {
      for (c in activeConnections) {
        try { c.disconnect() } catch (_: Exception) {}
      }
    }
  }

  @JavascriptInterface
  fun deleteModels(): Boolean {
    cancelDownload()
    return try {
      val dir = modelsDir()
      dir.listFiles()?.forEach { it.deleteRecursively() }
      true
    } catch (_: Exception) {
      false
    }
  }

  @JavascriptInterface
  fun cleanupLegacyCache() {
    purgeObsoleteModels(File(activity.filesDir, "ocr-models"))
    val prefs = activity.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    if (prefs.getBoolean(LEGACY_CLEANED_KEY, false)) return
    try {
      val legacyNames = setOf("small_det.onnx", "small_rec.onnx", "small_dict.txt")
      for (root in listOf(activity.filesDir, activity.cacheDir)) {
        root.listFiles()?.forEach { child ->
          if (child.name in legacyNames || child.name.startsWith("ppocr")) {
            child.deleteRecursively()
          }
        }
      }
      activity.runOnUiThread {
        try {
          webViewProvider()?.clearCache(true)
        } catch (_: Exception) {
        }
      }
      prefs.edit().putBoolean(LEGACY_CLEANED_KEY, true).apply()
    } catch (_: Exception) {
    }
  }

  @JavascriptInterface
  fun readOrientationModelBase64(): String? = readModelBase64(MODELS.first().fileName)

  @JavascriptInterface
  fun readModelBase64(fileName: String): String? {
    val spec = MODELS.firstOrNull { it.fileName == fileName } ?: return null
    val file = File(modelsDir(), spec.fileName)
    if (!file.exists()) return null
    return try {
      Base64.encodeToString(file.readBytes(), Base64.NO_WRAP)
    } catch (_: Exception) {
      null
    }
  }

  @JavascriptInterface
  fun readModelText(fileName: String): String? {
    val spec = MODELS.firstOrNull { it.fileName == fileName } ?: return null
    val file = File(modelsDir(), spec.fileName)
    if (!file.exists()) return null
    return try {
      file.readText(Charsets.UTF_8)
    } catch (_: Exception) {
      null
    }
  }

  private fun sha256File(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buf = ByteArray(64 * 1024)
    file.inputStream().use { input ->
      while (true) {
        val read = input.read(buf)
        if (read <= 0) break
        digest.update(buf, 0, read)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }
}
