package expo.modules.pidesktopsafehttp

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.concurrent.TimeUnit

class PiDesktopSafeHttpModule : Module() {
  private val gate = Any()
  private val calls = mutableMapOf<String, Call>()
  private val cancelled = linkedMapOf<String, Long>()
  private var destroyed = false
  private val client = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .cookieJar(CookieJar.NO_COOKIES)
    .cache(null)
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(10, TimeUnit.SECONDS)
    .writeTimeout(10, TimeUnit.SECONDS)
    .build()

  override fun definition() = ModuleDefinition {
    Name("PiDesktopSafeHttp")
    AsyncFunction("request") { id: String, url: String, method: String, headers: Map<String, String>,
      body: String?, maxBytes: Int, timeoutMs: Int, promise: Promise ->
      start(id, url, method, headers, body, maxBytes, timeoutMs, promise)
    }
    Function("cancel") { id: String ->
      synchronized(gate) {
        pruneCancelled()
        if (id.length <= 128) cancelled[id] = System.nanoTime()
        while (cancelled.size > 128) cancelled.remove(cancelled.keys.first())
        calls[id]?.cancel()
      }
    }
    OnDestroy {
      synchronized(gate) {
        destroyed = true
        calls.values.forEach { it.cancel() }
        calls.clear()
        cancelled.clear()
      }
    }
  }

  private fun pruneCancelled() {
    val now = System.nanoTime()
    cancelled.entries.removeAll { now - it.value >= TimeUnit.SECONDS.toNanos(30) }
  }

  private fun start(id: String, url: String, method: String, headers: Map<String, String>, body: String?,
    maxBytes: Int, timeoutMs: Int, promise: Promise) {
    val target = url.toHttpUrlOrNull()
    if (!id.matches(Regex("[A-Za-z0-9_-]{1,128}")) || url.length > 4096 || target == null ||
      target.scheme != "https" || target.username.isNotEmpty() || target.password.isNotEmpty() || target.fragment != null ||
      method !in setOf("GET", "POST") || maxBytes !in 1..65536 || timeoutMs !in 1..10000 ||
      (method == "GET" && body != null) || (body?.toByteArray(Charsets.UTF_8)?.size ?: 0) > 65536 ||
      headers.size > 8 || headers.any { (name, value) ->
        name.lowercase() !in setOf("accept", "authorization", "content-type") || value.length > 4096 ||
          value.any { it == '\r' || it == '\n' }
      }) {
      promise.reject("ERR_SAFE_HTTP_INPUT", "Invalid secure HTTP request", null)
      return
    }
    val request = try {
      Request.Builder().url(target).apply {
        headers.forEach { (name, value) -> header(name, value) }
        method(method, if (method == "POST") (body ?: "").toRequestBody("application/json; charset=utf-8".toMediaType()) else null)
      }.build()
    } catch (_: Exception) {
      promise.reject("ERR_SAFE_HTTP_INPUT", "Invalid secure HTTP request", null)
      return
    }
    val call = client.newCall(request)
    call.timeout().timeout(timeoutMs.toLong(), TimeUnit.MILLISECONDS)
    synchronized(gate) {
      pruneCancelled()
      if (destroyed || cancelled.remove(id) != null) {
        promise.reject("ERR_SAFE_HTTP_CANCELLED", "Secure HTTP request cancelled", null)
        return
      }
      if (calls.size >= 8 || calls.containsKey(id)) {
        promise.reject("ERR_SAFE_HTTP_CAPACITY", "Secure HTTP request limit exceeded", null)
        return
      }
      calls[id] = call
    }
    call.enqueue(object : Callback {
      override fun onFailure(call: Call, error: IOException) {
        finish(id, call)
        promise.reject("ERR_SAFE_HTTP_NETWORK", "Secure HTTP request failed or was cancelled", null)
      }
      override fun onResponse(call: Call, response: Response) {
        try {
          response.use {
            if (it.code in 300..399) throw IOException("Redirect rejected")
            val responseBody = it.body
            if ((responseBody?.contentLength() ?: 0) > maxBytes) throw IOException("Response too large")
            val bytes = ByteArrayOutputStream()
            responseBody?.byteStream()?.use { stream ->
              val chunk = ByteArray(4096)
              while (true) {
                val count = stream.read(chunk)
                if (count < 0) break
                if (bytes.size() + count > maxBytes) throw IOException("Response too large")
                bytes.write(chunk, 0, count)
              }
            }
            if (call.isCanceled()) throw IOException("Request cancelled")
            promise.resolve(mapOf("status" to it.code, "body" to bytes.toString(Charsets.UTF_8.name())))
          }
        } catch (_: Exception) {
          promise.reject("ERR_SAFE_HTTP_RESPONSE", "Secure HTTP response rejected or cancelled", null)
        } finally { finish(id, call) }
      }
    })
  }

  private fun finish(id: String, call: Call) {
    synchronized(gate) { if (calls[id] === call) calls.remove(id) }
  }
}
