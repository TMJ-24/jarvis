package com.tee.jarvis

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.util.Locale

/**
 * Hosts the Jarvis web UI in a WebView.
 * - App files are served from https://appassets.androidplatform.net/assets/www/
 * - Downloaded AI models are served from https://appassets.androidplatform.net/model/<file>
 * - A small "Android" bridge lets the page download models (resumable) and speak answers.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var netCallback: ConnectivityManager.NetworkCallback? = null

    private val modelDir: File by lazy {
        File(getExternalFilesDir(null) ?: filesDir, "models").apply { mkdirs() }
    }

    // Cross-origin isolation lets the AI engine use several CPU cores when the WebView allows it.
    private val isolationHeaders = mapOf(
        "Cross-Origin-Opener-Policy" to "same-origin",
        "Cross-Origin-Embedder-Policy" to "require-corp",
        "Cross-Origin-Resource-Policy" to "same-origin",
        "Cache-Control" to "no-cache",
    )

    private fun mimeFor(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
        "html" -> "text/html"
        "js", "mjs" -> "text/javascript"
        "css" -> "text/css"
        "wasm" -> "application/wasm"
        "json" -> "application/json"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        else -> "application/octet-stream"
    }

    private val assetHandler = WebViewAssetLoader.PathHandler { path ->
        try {
            val stream = assets.open(path)
            WebResourceResponse(mimeFor(path), if (mimeFor(path).startsWith("text")) "utf-8" else null,
                200, "OK", isolationHeaders, stream)
        } catch (e: Exception) {
            null
        }
    }

    private val modelHandler = WebViewAssetLoader.PathHandler { path ->
        val f = File(modelDir, File(Uri.decode(path)).name)
        if (!f.isFile) {
            null
        } else {
            val headers = isolationHeaders + mapOf("Content-Length" to f.length().toString())
            WebResourceResponse("application/octet-stream", null, 200, "OK", headers, FileInputStream(f))
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WebView.setWebContentsDebuggingEnabled(true)

        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", assetHandler)
            .addPathHandler("/model/", modelHandler)
            .build()

        web = WebView(this)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            mediaPlaybackRequiresUserGesture = false
        }
        web.setBackgroundColor(0xFF0B0F12.toInt())
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == "appassets.androidplatform.net") return false
                // Open outside links (like console.anthropic.com) in the phone's browser.
                startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, url))
                return true
            }
        }
        web.addJavascriptInterface(Bridge(), "Android")
        setContentView(web)
        web.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                web.evaluateJavascript(
                    "(function(){var s=document.getElementById('sheet');if(s&&!s.hidden){document.getElementById('closeSettings').click();return 'closed';}return 'none';})()"
                ) { r ->
                    if (r?.contains("closed") != true) finish()
                }
            }
        })

        watchNetwork()
    }

    private fun watchNetwork() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = notifyPage()
            override fun onLost(network: Network) = notifyPage()
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) = notifyPage()
        }
        cm.registerDefaultNetworkCallback(cb)
        netCallback = cb
    }

    private fun notifyPage() {
        runOnUiThread {
            web.evaluateJavascript("window.jarvisNetworkChanged && window.jarvisNetworkChanged()", null)
        }
    }

    override fun onDestroy() {
        netCallback?.let {
            (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(it)
        }
        tts?.shutdown()
        web.destroy()
        super.onDestroy()
    }

    /** Methods the web page can call as window.Android.xxx(). */
    inner class Bridge {
        private val dm get() = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
        private val prefs get() = getSharedPreferences("downloads", Context.MODE_PRIVATE)

        private fun safe(name: String) = File(name).name
        private fun finalFile(name: String) = File(modelDir, safe(name))
        private fun partFile(name: String) = File(modelDir, safe(name) + ".part")

        @JavascriptInterface
        fun isOnline(): Boolean {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
            return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        }

        @JavascriptInterface
        fun hasModel(name: String): Boolean = finalFile(name).isFile && finalFile(name).length() > 1_000_000

        @JavascriptInterface
        fun startDownload(url: String, name: String, wifiOnly: Boolean) {
            cancelDownload(name)
            partFile(name).delete()
            val req = DownloadManager.Request(Uri.parse(url))
                .setTitle("Jarvis brain")
                .setDescription("Downloading the on-phone AI model")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
                .setAllowedOverMetered(!wifiOnly)
                .setAllowedOverRoaming(false)
                .setDestinationUri(Uri.fromFile(partFile(name)))
            val id = dm.enqueue(req)
            prefs.edit().putLong(safe(name), id).apply()
        }

        @JavascriptInterface
        fun cancelDownload(name: String) {
            val id = prefs.getLong(safe(name), -1L)
            if (id != -1L) dm.remove(id)
            prefs.edit().remove(safe(name)).apply()
        }

        @JavascriptInterface
        fun deleteModel(name: String) {
            cancelDownload(name)
            finalFile(name).delete()
            partFile(name).delete()
        }

        /** Returns JSON: {state: none|pending|running|paused|done|failed, done, total, reason} */
        @JavascriptInterface
        fun downloadStatus(name: String): String {
            val out = JSONObject().put("state", "none").put("done", 0).put("total", 0).put("reason", "")
            if (hasModel(name)) return out.put("state", "done").toString()
            val id = prefs.getLong(safe(name), -1L)
            if (id == -1L) return out.toString()
            dm.query(DownloadManager.Query().setFilterById(id)).use { c ->
                if (!c.moveToFirst()) {
                    prefs.edit().remove(safe(name)).apply()
                    return out.toString()
                }
                val status = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
                val done = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR))
                val total = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES))
                val reason = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON))
                out.put("done", done).put("total", total)
                when (status) {
                    DownloadManager.STATUS_PENDING -> out.put("state", "pending")
                    DownloadManager.STATUS_RUNNING -> out.put("state", "running")
                    DownloadManager.STATUS_PAUSED -> out.put("state", "paused").put("reason", reason.toString())
                    DownloadManager.STATUS_SUCCESSFUL -> {
                        val part = partFile(name)
                        if (part.isFile && part.renameTo(finalFile(name))) {
                            prefs.edit().remove(safe(name)).apply()
                            out.put("state", "done")
                        } else {
                            out.put("state", "failed").put("reason", "could not save file")
                        }
                    }
                    DownloadManager.STATUS_FAILED -> {
                        prefs.edit().remove(safe(name)).apply()
                        out.put("state", "failed").put("reason", "error $reason")
                    }
                }
            }
            return out.toString()
        }

        @JavascriptInterface
        fun speak(text: String) {
            runOnUiThread {
                if (tts == null) {
                    tts = TextToSpeech(this@MainActivity) { status ->
                        ttsReady = status == TextToSpeech.SUCCESS
                        if (ttsReady) {
                            tts?.language = Locale.getDefault()
                            tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "jarvis")
                        }
                    }
                } else if (ttsReady) {
                    tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "jarvis")
                }
            }
        }

        @JavascriptInterface
        fun stopSpeaking() {
            runOnUiThread { tts?.stop() }
        }
    }
}
