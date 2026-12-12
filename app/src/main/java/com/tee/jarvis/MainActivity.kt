package com.tee.jarvis

import android.Manifest
import android.provider.OpenableColumns
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import androidx.core.content.IntentCompat
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.UtteranceProgressListener
import androidx.activity.result.contract.ActivityResultContracts
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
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
    private var recognizer: SpeechRecognizer? = null
    private var pendingListen = false
    private var pageLoaded = false
    private var pendingShare: JSONObject? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    private val sharedDir: File by lazy { File(cacheDir, "shared").apply { mkdirs() } }

    // "Choose file" buttons in the page open Android's file picker.
    private val filePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(res.resultCode, res.data))
        fileCallback = null
    }

    /** Copies a file shared into Jarvis (e.g. a WhatsApp chat export) and hands it to the page. */
    private fun handleShare(intent: Intent?) {
        if (intent?.action != Intent.ACTION_SEND) return
        val uri = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
        val text = intent.getStringExtra(Intent.EXTRA_TEXT)
        Thread {
            try {
                sharedDir.listFiles()?.forEach { it.delete() }
                val name: String
                val out: File
                if (uri != null) {
                    var display = "chat.txt"
                    contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                        if (c.moveToFirst()) c.getString(0)?.let { display = it }
                    }
                    name = File(display).name.replace(Regex("[^A-Za-z0-9._ -]"), "_")
                    out = File(sharedDir, name)
                    contentResolver.openInputStream(uri)?.use { input -> out.outputStream().use { input.copyTo(it) } }
                } else if (!text.isNullOrBlank()) {
                    name = "shared.txt"
                    out = File(sharedDir, name)
                    out.writeText(text)
                } else return@Thread
                val info = JSONObject().put("name", name).put("url", "/shared/" + Uri.encode(name)).put("size", out.length())
                runOnUiThread {
                    if (pageLoaded) emit("jarvisSharedFile", info) else pendingShare = info
                }
            } catch (e: Exception) {
                emit("jarvisSharedFile", JSONObject().put("error", e.message ?: "could not read the shared file"))
            }
        }.start()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleShare(intent)
    }

    // Asks for the microphone the first time voice is used.
    private val micPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted && pendingListen) startListeningNow()
        else if (!granted) emit("jarvisVoiceEvent", JSONObject().put("type", "error").put("code", "permission"))
        pendingListen = false
    }

    /** Calls window.<fn>(json) in the page. */
    private fun emit(fn: String, data: JSONObject) {
        runOnUiThread {
            web.evaluateJavascript("window.$fn && window.$fn($data)", null)
        }
    }

    private fun voiceEvent(type: String) = JSONObject().put("type", type)

    private fun startListeningNow() {
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            emit("jarvisVoiceEvent", voiceEvent("error").put("code", "unavailable"))
            return
        }
        tts?.stop()
        recognizer?.destroy()
        val r = SpeechRecognizer.createSpeechRecognizer(this)
        recognizer = r
        var lastLevel = 0L
        r.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) = emit("jarvisVoiceEvent", voiceEvent("ready"))
            override fun onBeginningOfSpeech() = emit("jarvisVoiceEvent", voiceEvent("speaking"))
            override fun onRmsChanged(rmsdB: Float) {
                val now = System.currentTimeMillis()
                if (now - lastLevel > 80) {
                    lastLevel = now
                    emit("jarvisVoiceEvent", voiceEvent("level").put("value", rmsdB.toDouble()))
                }
            }
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() = emit("jarvisVoiceEvent", voiceEvent("end"))
            override fun onError(error: Int) = emit("jarvisVoiceEvent", voiceEvent("error").put("code", error.toString()))
            override fun onResults(results: Bundle?) {
                val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: ""
                emit("jarvisVoiceEvent", voiceEvent("final").put("text", text))
            }
            override fun onPartialResults(partial: Bundle?) {
                val text = partial?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: ""
                if (text.isNotEmpty()) emit("jarvisVoiceEvent", voiceEvent("partial").put("text", text))
            }
            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, !isOnlineNow())
        r.startListening(intent)
    }

    private fun isOnlineNow(): Boolean {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }

    private fun speakNow(text: String) {
        val engine = tts ?: return
        engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "jarvis-" + System.currentTimeMillis())
    }

    private fun ensureTts(then: () -> Unit) {
        if (tts != null && ttsReady) { then(); return }
        if (tts != null) return
        tts = TextToSpeech(this) { status ->
            ttsReady = status == TextToSpeech.SUCCESS
            if (ttsReady) {
                tts?.language = Locale.getDefault()
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) = emit("jarvisVoiceEvent", voiceEvent("talking"))
                    override fun onDone(utteranceId: String?) = emit("jarvisVoiceEvent", voiceEvent("spoken"))
                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) = emit("jarvisVoiceEvent", voiceEvent("spoken"))
                })
                then()
            } else {
                emit("jarvisVoiceEvent", voiceEvent("spoken"))
            }
        }
    }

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

    private val sharedHandler = WebViewAssetLoader.PathHandler { path ->
        val f = File(sharedDir, File(Uri.decode(path)).name)
        if (!f.isFile) null
        else WebResourceResponse("application/octet-stream", null, 200, "OK", isolationHeaders, FileInputStream(f))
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
            .addPathHandler("/shared/", sharedHandler)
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

            override fun onPageFinished(view: WebView, url: String) {
                pageLoaded = true
                pendingShare?.let { emit("jarvisSharedFile", it) }
                pendingShare = null
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == "appassets.androidplatform.net") return false
                // Open outside links (like console.anthropic.com) in the phone's browser.
                startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, url))
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return try {
                    filePicker.launch(params.createIntent())
                    true
                } catch (e: Exception) {
                    fileCallback = null
                    false
                }
            }
        }
        web.addJavascriptInterface(Bridge(), "Android")
        setContentView(web)
        web.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                web.evaluateJavascript(
                    "(window.jarvisBack ? window.jarvisBack() : 'none')"
                ) { r ->
                    if (r?.contains("handled") != true) finish()
                }
            }
        })

        watchNetwork()
        handleShare(intent)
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
        recognizer?.destroy()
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
            runOnUiThread { ensureTts { speakNow(text) } }
        }

        @JavascriptInterface
        fun stopSpeaking() {
            runOnUiThread { tts?.stop() }
        }

        @JavascriptInterface
        fun voiceAvailable(): Boolean = SpeechRecognizer.isRecognitionAvailable(this@MainActivity)

        @JavascriptInterface
        fun startListening() {
            runOnUiThread {
                if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO)
                    == PackageManager.PERMISSION_GRANTED) {
                    startListeningNow()
                } else {
                    pendingListen = true
                    micPermission.launch(Manifest.permission.RECORD_AUDIO)
                }
            }
        }

        @JavascriptInterface
        fun stopListening() {
            runOnUiThread { recognizer?.stopListening() }
        }

        @JavascriptInterface
        fun cancelListening() {
            runOnUiThread { recognizer?.cancel() }
        }

        /** "ok", "none_enrolled" (no fingerprint/face set up in phone settings) or "unsupported". */
        @JavascriptInterface
        fun biometricStatus(): String =
            when (BiometricManager.from(this@MainActivity).canAuthenticate(BIOMETRIC_WEAK)) {
                BiometricManager.BIOMETRIC_SUCCESS -> "ok"
                BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> "none_enrolled"
                else -> "unsupported"
            }

        /** Shows the phone's own fingerprint / face unlock sheet. Result goes to window.jarvisAuthResult. */
        @JavascriptInterface
        fun authenticate(title: String, subtitle: String) {
            runOnUiThread {
                val prompt = BiometricPrompt(this@MainActivity, ContextCompat.getMainExecutor(this@MainActivity),
                    object : BiometricPrompt.AuthenticationCallback() {
                        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) =
                            emit("jarvisAuthResult", JSONObject().put("ok", true))
                        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) =
                            emit("jarvisAuthResult", JSONObject().put("ok", false)
                                .put("code", errorCode).put("message", errString.toString()))
                        // onAuthenticationFailed = one bad try; the sheet stays open, so nothing to do.
                    })
                val info = BiometricPrompt.PromptInfo.Builder()
                    .setTitle(title)
                    .setSubtitle(subtitle)
                    .setAllowedAuthenticators(BIOMETRIC_WEAK)
                    .setNegativeButtonText("Use PIN")
                    .setConfirmationRequired(false)
                    .build()
                prompt.authenticate(info)
            }
        }
    }
}
