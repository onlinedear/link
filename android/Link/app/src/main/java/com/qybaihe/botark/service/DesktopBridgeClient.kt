package com.qybaihe.botark.service

import com.qybaihe.botark.tr
import android.os.Build
import com.qybaihe.botark.model.CreateRoomApiResponse
import com.qybaihe.botark.model.CreateRoomRequest
import com.qybaihe.botark.model.DecideDecisionApiResponse
import com.qybaihe.botark.model.DecideDecisionRequest
import com.qybaihe.botark.model.DirectHermesCredential
import com.qybaihe.botark.model.MOBILE_CLIENT_CAPABILITIES
import com.qybaihe.botark.model.MobileOutboundAttachment
import com.qybaihe.botark.model.MobileWsEnvelope
import com.qybaihe.botark.model.PairApiResponse
import com.qybaihe.botark.model.PairedDesktopInfo
import com.qybaihe.botark.model.PairingPayload
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.PromptTemplatesApiResponse
import com.qybaihe.botark.model.SnapshotFetchResult
import com.qybaihe.botark.model.StopLiveRunApiResponse
import com.qybaihe.botark.model.SyncedPromptTemplate
import com.qybaihe.botark.model.TranscriptExportApiResponse
import com.qybaihe.botark.model.WorkspaceSnapshot
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.IOException
import java.util.concurrent.TimeUnit

class DesktopBridgeException(
    message: String,
    val unauthorized: Boolean = false,
    val code: String? = null
) : Exception(message)

@Serializable
private data class PairRequestBody(
    val pairToken: String,
    val deviceName: String,
    val deviceModel: String
)

@Serializable
private data class SendMessageBody(
    val text: String,
    val clientMessageId: String,
    val attachments: List<MobileOutboundAttachment>? = null
)

@Serializable
private data class ApprovalDecisionBody(
    val platformId: String,
    val decision: String
)

@Serializable
private data class SnapshotApiResponse(
    val ok: Boolean = false,
    val snapshot: WorkspaceSnapshot? = null,
    val capabilities: List<String>? = null,
    val snapshotRevision: Long? = null,
    val snapshotEpoch: String? = null
)

@Serializable
private data class SendConclusionBody(val messageId: String)

@Serializable
private data class WsHelloFrame(val type: String, val capabilities: List<String>)

@Serializable
private data class DesktopCommandResponse(val messageId: String? = null, val message: String? = null)

@Serializable
private data class OpenClawProvisionBody(val accountId: String, val deviceId: String, val action: String)

@Serializable
data class OpenClawProvisionResponse(
    val ok: Boolean = false,
    val message: String? = null,
    val action: String? = null,
    val gatewayUrl: String? = null,
    val bootstrapToken: String? = null,
    val expiresAtMs: Double? = null,
    val approved: Boolean? = null
)

class DesktopBridgeClient internal constructor(
    private val client: OkHttpClient,
    private val probeClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(2500, TimeUnit.MILLISECONDS)
        .readTimeout(2500, TimeUnit.MILLISECONDS)
        .build(),
    private val relayProbeClient: OkHttpClient = probeClient.newBuilder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()
) {
    constructor() : this(
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
    )

    companion object {
        /**
         * Advertised to the desktop (HTTP `caps` query and WS `hello`):
         * - `orca-platform-v1`: decodes Orca bots/accounts/room members.
         * - `room-create-v1`: creates collaboration rooms when echoed back.
         * - `decisions-v1` + `secret-input-v1`: unified Decision Inbox quick replies
         *   and masked DS Bot secret input.
         * - `extended-platforms-v1`: decodes Qwen/Doubao/Gemini/Today platforms.
         * - `room-memory-v1`: decodes room `memory` / `promptBudget` / `branchOrigin` / `references`.
         * - `snapshot-patch-v1`: applies `snapshot_patch` deltas with epoch/revision checks.
         * - `live-runs-v1`: decodes `activeRuns` and stops live runs via `/live-runs/:runId/stop`.
         */
        val CLIENT_CAPABILITIES: List<String> = MOBILE_CLIENT_CAPABILITIES
        val CAPS_QUERY = "caps=" + CLIENT_CAPABILITIES.joinToString(",")

        // A pairing host is a bare LAN/Tailscale IP (reached as http://<ip>:<port>) or a full
        // https relay origin advertised by the desktop, which carries its own port.
        fun isRelayOrigin(host: String): Boolean = host.lowercase().startsWith("https://")

        fun origin(host: String, port: Int): String =
            if (isRelayOrigin(host)) host.trimEnd('/') else "http://$host:$port"

        fun wsOrigin(host: String, port: Int): String =
            if (isRelayOrigin(host)) "wss://" + host.trimEnd('/').substring("https://".length) else "ws://$host:$port"

        /** Human-readable endpoint for settings screens. */
        fun displayEndpoint(host: String, port: Int): String =
            if (isRelayOrigin(host)) host else "$host:$port"
        const val WS_PING_INTERVAL_SECONDS = 15L

        /** Surface-safe close summary: never includes URLs, tokens, or LAN IPs from exception messages. */
        internal fun describeWebSocketDisconnect(
            closeCode: Int,
            closeReason: String? = null,
            error: Throwable? = null,
            httpStatus: Int? = null
        ): String {
            val label = when (closeCode) {
                1000 -> " (normal)"
                1001 -> " (going away)"
                1002 -> " (protocol error)"
                1006 -> " (abnormal)"
                1007 -> " (invalid payload)"
                1008 -> " (policy violation)"
                1009 -> " (message too big)"
                1011 -> " (server error)"
                4001 -> " (revoked)"
                else -> ""
            }
            val parts = mutableListOf("close=$closeCode$label")
            if (httpStatus != null) parts.add("HTTP $httpStatus")
            if (error != null) parts.add(error.javaClass.simpleName)
            if (closeReason == "Revoked" || closeReason == "client_disconnect") parts.add(closeReason)
            return parts.joinToString(" · ")
        }
    }

    private val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
    }
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    /** The desktop talks to the OpenClaw gateway on our behalf, which can take a while. */
    private val provisionClient = client.newBuilder().readTimeout(60, TimeUnit.SECONDS).build()

    // Dedicated WS client: HTTP readTimeout(30s) must never kill an idle live socket,
    // and 15s protocol pings align with the desktop heartbeat (#210).
    internal val wsClient: OkHttpClient = client.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(WS_PING_INTERVAL_SECONDS, TimeUnit.SECONDS)
        .build()

    @Volatile
    private var activeSocket: WebSocket? = null

    /**
     * Probes all LAN / Hotspot / Tailscale IPs in parallel and returns the first healthy host.
     */
    suspend fun probeBestHost(hosts: List<String>, port: Int): String? = coroutineScope {
        val candidates = hosts.distinct()
        if (candidates.isEmpty()) return@coroutineScope null
        val results = Channel<String?>(Channel.UNLIMITED)
        val jobs = candidates.map { host ->
            launch(Dispatchers.IO) {
                results.trySend(if (probeHost(host, port)) host else null)
            }
        }
        try {
            repeat(candidates.size) {
                val winner = results.receive()
                if (winner != null) return@coroutineScope winner
            }
            null
        } finally {
            jobs.forEach { it.cancel() }
            results.close()
        }
    }

    private suspend fun probeHost(host: String, port: Int): Boolean = suspendCancellableCoroutine { continuation ->
        val request = Request.Builder()
            .url("${origin(host, port)}/api/mobile/v1/ping")
            .get()
            .build()
        val call = (if (isRelayOrigin(host)) relayProbeClient else probeClient).newCall(request)
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (continuation.isActive) continuation.resume(false)
            }

            override fun onResponse(call: Call, response: Response) {
                val healthy = response.use { resp ->
                    if (!resp.isSuccessful) {
                        false
                    } else {
                        runCatching {
                            val body = resp.body?.string().orEmpty()
                            val obj = json.decodeFromString<JsonObject>(body)
                            obj["ok"]?.jsonPrimitive?.booleanOrNull == true
                        }.getOrDefault(false)
                    }
                }
                if (continuation.isActive) continuation.resume(healthy)
            }
        })
    }

    // NOTE: the bridge scheme is intentionally always plain http/ws here.
    // Guessing TLS from the port number was removed at maintainer request;
    // an explicit scheme from pairing will land in a dedicated PR.

    internal fun pairUrl(host: String, port: Int): String =
        "${origin(host, port)}/api/mobile/v1/pair?$CAPS_QUERY"

    internal fun snapshotUrl(desktop: PairedDesktopInfo): String =
        "${origin(desktop.activeHost, desktop.port)}/api/mobile/v1/snapshot?$CAPS_QUERY"

    internal fun webSocketUrl(desktop: PairedDesktopInfo): String =
        "${wsOrigin(desktop.activeHost, desktop.port)}/api/mobile/v1/ws?token=${desktop.deviceToken}&$CAPS_QUERY"

    // `?caps=` is required on POST /rooms too: the desktop filters the 201 room echo
    // (extended-platform member platformIds, memory, promptBudget) by advertised caps.
    internal fun createRoomUrl(desktop: PairedDesktopInfo): String =
        "${origin(desktop.activeHost, desktop.port)}/api/mobile/v1/rooms?$CAPS_QUERY"

    internal fun helloFrame(): String =
        json.encodeToString(WsHelloFrame(type = "hello", capabilities = CLIENT_CAPABILITIES))

    internal fun decisionUrl(desktop: PairedDesktopInfo, decisionId: String): String =
        commandUrl(desktop, "decisions", decisionId, "decide").toString()

    internal fun stopLiveRunUrl(desktop: PairedDesktopInfo, runId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/live-runs")
            .addPathSegment(runId)
            .addPathSegment("stop")
            .build()
            .toString()

    internal fun promptTemplatesUrl(desktop: PairedDesktopInfo): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/prompt-templates")
            .build()
            .toString()

    // `?caps=` is required on /export: the desktop derives `allowedPlatforms` from the
    // per-request caps (or X-Botark-Capabilities) and 404s Orca / Qwen / Doubao /
    // Today / Gemini bots when the client does not advertise those platforms.
    internal fun exportBotUrl(desktop: PairedDesktopInfo, botId: String, format: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/bots")
            .addPathSegment(botId)
            .addPathSegment("export")
            .addQueryParameter("format", format)
            .addQueryParameter("caps", CLIENT_CAPABILITIES.joinToString(","))
            .build()
            .toString()

    internal fun exportRoomUrl(desktop: PairedDesktopInfo, roomId: String, format: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/rooms")
            .addPathSegment(roomId)
            .addPathSegment("export")
            .addQueryParameter("format", format)
            .addQueryParameter("caps", CLIENT_CAPABILITIES.joinToString(","))
            .build()
            .toString()

    suspend fun pair(
        payload: PairingPayload
    ): Triple<PairedDesktopInfo, WorkspaceSnapshot, List<DirectHermesCredential>> = withContext(Dispatchers.IO) {
        val activeHost = probeBestHost(payload.hosts, payload.port)
            ?: throw DesktopBridgeException(
                tr("无法连接电脑端（${payload.hosts.joinToString(", ")}），请确认在同一 Wi-Fi / Tailscale 下")
            )

        val deviceName = "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}".trim()
        val bodyJson = json.encodeToString(
            PairRequestBody(
                pairToken = payload.token,
                deviceName = deviceName.ifBlank { "Android" },
                deviceModel = "Android ${Build.VERSION.RELEASE}"
            )
        )

        val req = Request.Builder()
            .url(pairUrl(activeHost, payload.port))
            .post(bodyJson.toRequestBody(jsonMedia))
            .build()

        val respBody = client.newCall(req).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            val parsed = runCatching { json.decodeFromString<PairApiResponse>(raw) }.getOrNull()
                ?: throw DesktopBridgeException(tr("电脑端返回数据无效（HTTP ${resp.code}）"))
            if (!resp.isSuccessful || !parsed.ok || parsed.deviceId.isNullOrBlank() || parsed.deviceToken.isNullOrBlank()) {
                throw DesktopBridgeException(parsed.message?.let { tr(it) } ?: tr("配对失败（HTTP ${resp.code}）"))
            }
            parsed
        }

        val directCreds = respBody.directCredentialsEnc?.takeIf { it.isNotBlank() }?.let { enc ->
            runCatching {
                val plain = SyncCrypto.decryptAesGcmCombined(enc, payload.key).toString(Charsets.UTF_8)
                json.decodeFromString<List<DirectHermesCredential>>(plain)
            }.getOrDefault(emptyList())
        } ?: emptyList()

        val info = PairedDesktopInfo(
            deviceId = respBody.deviceId!!,
            deviceToken = respBody.deviceToken!!,
            hostName = respBody.hostName ?: payload.name,
            activeHost = activeHost,
            candidateHosts = payload.hosts,
            port = payload.port,
            fingerprint = respBody.fp ?: payload.fp,
            pairedAtMs = System.currentTimeMillis().toDouble(),
            serverCapabilities = respBody.capabilities
        )
        Triple(info, respBody.snapshot ?: WorkspaceSnapshot.EMPTY, directCreds)
    }

    suspend fun fetchSnapshot(desktop: PairedDesktopInfo): WorkspaceSnapshot =
        fetchSnapshotState(desktop).snapshot

    suspend fun fetchSnapshotState(desktop: PairedDesktopInfo): SnapshotFetchResult = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(snapshotUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .get()
            .build()

        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("设备授权已失效，请重新扫码"), unauthorized = true)
            if (!resp.isSuccessful) throw DesktopBridgeException(tr("同步失败（HTTP ${resp.code}）"))
            val raw = resp.body?.string().orEmpty()
            val parsed = json.decodeFromString<SnapshotApiResponse>(raw)
            SnapshotFetchResult(
                snapshot = parsed.snapshot ?: WorkspaceSnapshot.EMPTY,
                capabilities = parsed.capabilities.orEmpty(),
                snapshotRevision = parsed.snapshotRevision,
                snapshotEpoch = parsed.snapshotEpoch
            )
        }
    }

    suspend fun sendMessage(
        desktop: PairedDesktopInfo,
        botId: String,
        text: String,
        clientMessageId: String,
        attachments: List<MobileOutboundAttachment> = emptyList()
    ): String? {
        val body = json.encodeToString(
            SendMessageBody(
                text = text,
                clientMessageId = clientMessageId,
                attachments = attachments.takeIf { it.isNotEmpty() }
            )
        )
        return postCommand(desktop, "bots", botId, "send", failure = tr("发送失败"), body = body.toRequestBody(jsonMedia))?.messageId
    }

    suspend fun stopGeneration(desktop: PairedDesktopInfo, botId: String) {
        postCommand(desktop, "bots", botId, "stop", failure = tr("停止生成失败"))
    }

    suspend fun startNewSession(desktop: PairedDesktopInfo, botId: String) {
        postCommand(desktop, "bots", botId, "new-session", failure = tr("新建会话失败"))
    }

    suspend fun sendRoomMessage(
        desktop: PairedDesktopInfo,
        roomId: String,
        text: String,
        clientMessageId: String
    ): String? {
        val body = json.encodeToString(
            SendMessageBody(text = text, clientMessageId = clientMessageId)
        )
        return postCommand(desktop, "rooms", roomId, "send", failure = tr("发送失败"), body = body.toRequestBody(jsonMedia))?.messageId
    }

    suspend fun stopRoom(desktop: PairedDesktopInfo, roomId: String) {
        postCommand(desktop, "rooms", roomId, "stop", failure = tr("停止协作失败"))
    }

    /** Sends an assistant reply from a branched room back to its parent room as a conclusion. */
    suspend fun sendConclusion(desktop: PairedDesktopInfo, roomId: String, messageId: String) {
        val body = json.encodeToString(SendConclusionBody(messageId = messageId))
        postCommand(
            desktop, "rooms", roomId, "send-conclusion",
            failure = tr("发送结论到主群失败"), body = body.toRequestBody(jsonMedia)
        )
    }

    suspend fun createRoom(
        desktop: PairedDesktopInfo,
        request: CreateRoomRequest
    ): CreateRoomApiResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(request).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(createRoomUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<CreateRoomApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok || payload.roomId.isNullOrBlank()) {
                throw DesktopBridgeException(payload?.message?.let { tr(it) } ?: tr("创建协作群失败（HTTP ${resp.code}）"))
            }
            payload
        }
    }

    suspend fun decideApproval(
        desktop: PairedDesktopInfo,
        accountId: String,
        platformId: PlatformId,
        approvalId: String,
        decision: String
    ) {
        val body = json.encodeToString(ApprovalDecisionBody(platformId.wireId, decision))
        postCommand(
            desktop, "approvals", accountId, approvalId,
            failure = tr("审批提交失败"), body = body.toRequestBody(jsonMedia)
        )
    }

    /**
     * Asks the desktop to set up direct OpenClaw access for one of its accounts: `setup` returns a
     * short-lived bootstrap token, `approve` approves this phone's pending gateway pairing (matched
     * by its gateway device id).
     */
    suspend fun provisionOpenClaw(
        desktop: PairedDesktopInfo,
        accountId: String,
        deviceId: String,
        action: String
    ): OpenClawProvisionResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(OpenClawProvisionBody(accountId, deviceId, action)).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(commandUrl(desktop, "openclaw", "provision"))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        provisionClient.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException("授权已失效", unauthorized = true)
            val parsed = runCatching {
                json.decodeFromString<OpenClawProvisionResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || parsed?.ok != true) {
                throw DesktopBridgeException(parsed?.message ?: "电脑端代配 OpenClaw 失败（HTTP ${resp.code}）")
            }
            parsed
        }
    }

    /** Asks the desktop to reload a bot's history (after the phone talked to its gateway directly). */
    suspend fun refreshHistory(desktop: PairedDesktopInfo, botId: String): Boolean =
        runCatching { postCommand(desktop, "bots", botId, "refresh-history", failure = "刷新历史失败") }.isSuccess

    internal fun commandUrl(desktop: PairedDesktopInfo, vararg path: String): HttpUrl {
        val base = origin(desktop.activeHost, desktop.port).toHttpUrl()
        return base.newBuilder()
            .addPathSegments("api/mobile/v1")
            .apply { path.forEach { addPathSegment(it) } }
            .build()
    }

    suspend fun decideDecision(
        desktop: PairedDesktopInfo,
        decisionId: String,
        optionId: String,
        clientRequestId: String,
        secretValue: String? = null,
        secretScope: String? = null
    ): DecideDecisionApiResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(DecideDecisionRequest(optionId, clientRequestId, secretValue, secretScope))
            .toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(decisionUrl(desktop, decisionId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("设备授权已失效，请重新扫码"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DecideDecisionApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(payload?.message ?: tr("决策提交失败（HTTP ${resp.code}）"))
            }
            payload
        }
    }

    /** Stops an active bot or room run (`POST /api/mobile/v1/live-runs/:runId/stop`, empty body). */
    suspend fun stopLiveRun(desktop: PairedDesktopInfo, runId: String): StopLiveRunApiResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(stopLiveRunUrl(desktop, runId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(ByteArray(0).toRequestBody())
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<StopLiveRunApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (resp.code == 404 || payload?.code == "run_not_found") {
                // Desktop sends an English-only "Live run not found"; keep the UI localized.
                throw DesktopBridgeException(
                    tr("该运行已结束"),
                    code = payload?.code ?: "run_not_found"
                )
            }
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    tr("停止运行失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Fetches the desktop prompt template library (`GET /api/mobile/v1/prompt-templates`). */
    suspend fun fetchPromptTemplates(desktop: PairedDesktopInfo): List<SyncedPromptTemplate> = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(promptTemplatesUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<PromptTemplatesApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("获取提示词模板失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload.templates
        }
    }

    suspend fun exportBot(desktop: PairedDesktopInfo, botId: String, format: String): TranscriptExportApiResponse =
        fetchTranscriptExport(exportBotUrl(desktop, botId, format), desktop)

    suspend fun exportRoom(desktop: PairedDesktopInfo, roomId: String, format: String): TranscriptExportApiResponse =
        fetchTranscriptExport(exportRoomUrl(desktop, roomId, format), desktop)

    private suspend fun fetchTranscriptExport(
        url: String,
        desktop: PairedDesktopInfo
    ): TranscriptExportApiResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<TranscriptExportApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("导出对话失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    private suspend fun postCommand(
        desktop: PairedDesktopInfo,
        vararg path: String,
        failure: String,
        body: RequestBody = ByteArray(0).toRequestBody()
    ) = withContext(Dispatchers.IO) {
        val url = commandUrl(desktop, *path)
        val req = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DesktopCommandResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful) throw DesktopBridgeException(payload?.message?.let { tr(it) } ?: "$failure（HTTP ${resp.code}）")
            payload
        }
    }

    fun connectWebSocket(
        desktop: PairedDesktopInfo,
        onOpen: () -> Unit = {},
        onEvent: (MobileWsEnvelope) -> Unit,
        onDisconnect: (String) -> Unit
    ) {
        disconnectWebSocket()
        val req = Request.Builder()
            .url(webSocketUrl(desktop))
            .build()
        activeSocket = wsClient.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (activeSocket === webSocket) {
                    // Idempotent capability upgrade (caps are also in the query string).
                    webSocket.send(helloFrame())
                    onOpen()
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (activeSocket !== webSocket) return
                runCatching { json.decodeFromString<MobileWsEnvelope>(text) }
                    .onSuccess(onEvent)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (activeSocket === webSocket) {
                    activeSocket = null
                    onDisconnect(describeWebSocketDisconnect(closeCode = code, closeReason = reason))
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (activeSocket === webSocket) {
                    activeSocket = null
                    onDisconnect(
                        describeWebSocketDisconnect(
                            closeCode = 1006,
                            error = t,
                            httpStatus = response?.code
                        )
                    )
                }
            }
        })
    }

    fun disconnectWebSocket() {
        activeSocket?.close(1000, "client_disconnect")
        activeSocket = null
    }
}
