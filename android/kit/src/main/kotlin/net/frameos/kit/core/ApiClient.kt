package net.frameos.kit.core

import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.net.UnknownServiceException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.channels.trySendBlocking
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.Dispatcher
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** What every account's client shares: one connection pool, the encrypted store, the app's name on the wire. */
class KitHost private constructor(
    /** Where [AccountCredentials] are kept: encrypted on a phone. */
    val secrets: KeyValueStore,
    /** No account's cookies, no credentials: for an address that is not the plane's. */
    val http: OkHttpClient,
    val userAgent: String,
) {
    constructor(secrets: KeyValueStore = MemoryStore(), appVersion: String = "dev") : this(
        secrets,
        OkHttpClient.Builder()
            .callTimeout(15, TimeUnit.MINUTES)
            // Five at a time is OkHttp's own limit: a page of pictures, each
            // of which a cloud frame may take 25 s to answer, would hold up
            // the rest.
            .dispatcher(Dispatcher().apply { maxRequestsPerHost = 16 })
            .build(),
        "FrameOS-Android/$appVersion",
    )

    /** The same, keeping nothing: for a sign-in, which is no account's until it is whole. */
    internal fun unsaved() = KitHost(MemoryStore(), http, userAgent)
}

/** The bytes of an answer and its headers. */
class ApiResponse(val status: Int, val bytes: ByteArray, val headers: Headers) {
    val text: String get() = bytes.toString(Charsets.UTF_8)
}

/**
 * The app's one transport boundary, the counterpart of the SPA's `apiFetch`
 * (frontend/src/utils/apiFetch.ts + projectApi.ts). Feature code calls
 * canonical `/api/...` paths; this decides what each plane needs on the wire:
 *
 * - a backend scopes the project paths (`/api/frames/1` →
 *   `/api/projects/{p}/frames/1`, [ApiPaths.isProjectScoped], pinned to the
 *   SPA's `isProjectScopedApiPath` by docs/api-path-fixtures.json) and takes
 *   `Authorization: Bearer`;
 * - the cloud takes its session cookie, and every request carries the app
 *   origin in `Origin` (the cloud's CSRF check on writes, `src/lib/csrf.ts`).
 *
 * One client per account, with its own cookie jar, so two accounts never
 * share a cookie; the jar is mirrored into the encrypted store after every
 * answer that changed it.
 */
class ApiClient(val account: Account, credentials: AccountCredentials, val host: KitHost) {
    private val lock = Any()
    private var credentials = credentials
    private val jar = AccountCookies(credentials.cookies)
    private val http: OkHttpClient = host.http.newBuilder().cookieJar(jar).build()

    /** Called (on any thread) when the plane says the credentials are no longer good. */
    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    /**
     * Replaced by a client with a fresher session for the same account
     * ([retire]): whatever it still does writes nothing to the store, where
     * the fresh session's credentials now are.
     */
    @Volatile
    var retired: Boolean = false
        private set

    /**
     * Let go of the store and of sign-outs. A request still out, or the end
     * of this client's own session on the plane, must not write its cookies
     * over the session that replaced it (the iOS app's #1344).
     */
    fun retire() {
        retired = true
        onUnauthorized = null
    }

    val kind: PlaneKind get() = account.kind

    val currentCredentials: AccountCredentials get() = synchronized(lock) { credentials }

    fun updateCredentials(change: (AccountCredentials) -> AccountCredentials) {
        synchronized(lock) {
            credentials = change(credentials)
            if (!retired) credentials.save(host.secrets, account.id)
        }
    }

    // region paths

    /** The wire path for a canonical one (the SPA's projectApiPathForProject). */
    fun resolve(path: String): String {
        val projectId = account.projectId
        if (kind != PlaneKind.BACKEND || projectId == null || !ApiPaths.isProjectScoped(path)) return path
        return "/api/projects/$projectId" + path.removePrefix("/api")
    }

    /** A null value in [query] leaves the key out. A path may carry its own query (`/api/x?y=1`). */
    fun url(path: String, query: Map<String, String?> = emptyMap()): HttpUrl {
        val wire = resolve(path)
        val wirePath = ApiPaths.encodeWirePath(wire.substringBefore('?'))
        if (ApiPaths.hasDotSegment(wirePath)) throw ApiError(0, "That name cannot be used in an address.")
        val pairs = wire.substringAfter('?', "").split('&').filter(String::isNotEmpty) +
            query.entries.mapNotNull { (name, value) ->
                value?.let { "${ApiPaths.encodeQuery(name)}=${ApiPaths.encodeQuery(it)}" }
            }
        val base = account.baseUrl.newBuilder().encodedQuery(null).fragment(null).build().toString().trimEnd('/')
        return (base + wirePath + if (pairs.isEmpty()) "" else pairs.joinToString("&", prefix = "?")).toHttpUrl()
    }

    // endregion
    // region requests

    sealed interface Body {
        data object None : Body
        data class Json(val value: JsonValue) : Body
        class Bytes(val bytes: ByteArray, val contentType: String) : Body
        data class Form(val fields: Map<String, String>) : Body
        class Multipart(val parts: List<Part>) : Body
    }

    class Part(val name: String, val bytes: ByteArray, val filename: String? = null, val contentType: String? = null)

    fun request(
        method: String, path: String, query: Map<String, String?> = emptyMap(), body: Body = Body.None,
        accept: String = "application/json",
    ): Request {
        val builder = Request.Builder().url(url(path, query))
            .header("Accept", accept)
            .header("User-Agent", host.userAgent)
        when (kind) {
            PlaneKind.BACKEND -> currentCredentials.bearer?.takeIf(String::isNotEmpty)?.let {
                builder.header("Authorization", "Bearer $it")
            }
            PlaneKind.CLOUD -> builder.header("Origin", account.origin)
        }
        val content = when (body) {
            Body.None -> if (method == "GET" || method == "HEAD") null else ByteArray(0).toRequestBody()
            // Exactly `application/json`: the backend's event route reads the
            // body as JSON only then (app/api/frames.py), and a String body
            // would go out with a charset after it.
            is Body.Json -> body.value.encode().toByteArray().toRequestBody("application/json".toMediaType())
            is Body.Bytes -> body.bytes.toRequestBody(body.contentType.toMediaType())
            is Body.Form ->
                ApiPaths.formEncode(body.fields).toByteArray().toRequestBody("application/x-www-form-urlencoded".toMediaType())
            is Body.Multipart -> multipart(body.parts)
        }
        return builder.method(method, content).build()
    }

    private fun multipart(parts: List<Part>): RequestBody =
        MultipartBody.Builder().setType(MultipartBody.FORM).apply {
            for (part in parts) {
                addFormDataPart(part.name, part.filename, part.bytes.toRequestBody(part.contentType?.toMediaType()))
            }
        }.build()

    /** Sends a request, raising [ApiError] on a non-2xx answer and on none. */
    suspend fun send(request: Request, timeoutSeconds: Long = DEFAULT_TIMEOUT): ApiResponse {
        val answer = client(timeoutSeconds).newCall(request).await(account.planeLabel)
        persistCookiesIfChanged()
        if (answer.status !in 200..299) throw refused(answer)
        return answer
    }

    private fun refused(answer: ApiResponse): ApiError {
        val error = ApiError.from(answer.status, answer.bytes, answer.headers["Retry-After"])
        if (error.isUnauthorized) onUnauthorized?.invoke()
        return error
    }

    /** The JSON a route answers; null for an empty body, the text itself for what is no JSON (a backend's `OK`). */
    suspend fun call(
        method: String, path: String, query: Map<String, String?> = emptyMap(), body: Body = Body.None,
        timeoutSeconds: Long = DEFAULT_TIMEOUT,
    ): JsonValue {
        val text = send(request(method, path, query, body), timeoutSeconds).text
        if (text.isEmpty()) return JsonValue.Null
        return JsonValue.parseOrNull(text) ?: JsonValue.Str(text)
    }

    suspend fun get(
        path: String, query: Map<String, String?> = emptyMap(), timeoutSeconds: Long = DEFAULT_TIMEOUT,
    ): JsonValue = call("GET", path, query, timeoutSeconds = timeoutSeconds)

    suspend fun post(
        path: String, json: JsonValue? = null, query: Map<String, String?> = emptyMap(),
        timeoutSeconds: Long = DEFAULT_TIMEOUT,
    ): JsonValue = call("POST", path, query, json?.let(Body::Json) ?: Body.None, timeoutSeconds)

    /** The bytes of a binary route (images, asset files). */
    suspend fun bytes(
        path: String, query: Map<String, String?> = emptyMap(), timeoutSeconds: Long = DEFAULT_TIMEOUT,
    ): ApiResponse = send(request("GET", path, query, accept = "*/*"), timeoutSeconds)

    /** An NDJSON stream (the AI chat): one JSON object per line, in order. Letting go of it ends the request. */
    fun lines(
        method: String, path: String, query: Map<String, String?> = emptyMap(), body: Body = Body.None,
    ): Flow<JsonValue> = callbackFlow {
        val call = client(STREAM_TIMEOUT).newCall(request(method, path, query, body, accept = "application/x-ndjson"))
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                close(noAnswer(e, account.planeLabel))
            }

            override fun onResponse(call: Call, response: Response) {
                try {
                    response.use {
                        persistCookiesIfChanged()
                        if (!it.isSuccessful) {
                            close(refused(ApiResponse(it.code, it.body.bytes(), it.headers)))
                            return
                        }
                        val source = it.body.source()
                        while (true) {
                            val line = source.readUtf8Line() ?: break
                            val value = JsonValue.parseOrNull(line) ?: continue
                            if (trySendBlocking(value).isFailure) break
                        }
                    }
                    close()
                } catch (e: IOException) {
                    close(noAnswer(e, account.planeLabel))
                }
            }
        })
        awaitClose { call.cancel() }
    }

    /**
     * The request for the plane's live socket: the cloud hub's
     * `/api/frames/updates`, a backend's `/ws`. Both authenticate with the
     * session cookie alone, which the jar adds.
     */
    internal fun socketRequest(): Request {
        val builder = Request.Builder()
            .url(url(if (kind == PlaneKind.CLOUD) "/api/frames/updates" else "/ws"))
            .header("User-Agent", host.userAgent)
        // A backend checks an Origin it is sent against its Host; send none.
        if (kind == PlaneKind.CLOUD) builder.header("Origin", account.origin)
        return builder.build()
    }

    /** The account's client, its socket kept open: no read timeout, a ping instead. */
    internal fun socketClient(): OkHttpClient = http.newBuilder()
        .readTimeout(0, TimeUnit.SECONDS).callTimeout(0, TimeUnit.SECONDS).pingInterval(25, TimeUnit.SECONDS).build()

    private fun client(timeoutSeconds: Long): OkHttpClient = http.newBuilder()
        .connectTimeout(minOf(timeoutSeconds, CONNECT_TIMEOUT), TimeUnit.SECONDS)
        .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
        .writeTimeout(timeoutSeconds, TimeUnit.SECONDS)
        .build()

    // endregion
    // region cookies

    fun cookies(): List<StoredCookie> = jar.all()

    /** Takes another client's cookies over (a sign-in's, made before the account was whole). */
    fun adoptCookies(cookies: List<StoredCookie>) {
        jar.add(cookies)
        persistCookiesIfChanged()
    }

    /** Signed out: nothing of the account's secrets stays, here or in the store. */
    internal fun forgetCredentials() {
        synchronized(lock) {
            jar.clear()
            credentials = AccountCredentials()
            AccountCredentials.delete(host.secrets, account.id)
        }
    }

    internal fun persistCookiesIfChanged() {
        // Short-lived sign-in helpers stay in memory.
        val current = cookies().filter { it.name !in signInCookies }.sortedBy { it.name }
        synchronized(lock) {
            if (current.toSet() == credentials.cookies.toSet()) return
            credentials = credentials.copy(cookies = current)
            if (!retired) credentials.save(host.secrets, account.id)
        }
    }

    // endregion

    companion object {
        const val DEFAULT_TIMEOUT = 60L
        private const val CONNECT_TIMEOUT = 20L
        private const val STREAM_TIMEOUT = 15L * 60

        /** The cloud's cookies that only carry a sign-in from one step to the next. */
        private val signInCookies = setOf("frameos_signin_pending", "frameos_link_pending", "frameos_webauthn_challenge")
    }
}

/** One account's cookies, in memory. */
private class AccountCookies(initial: List<StoredCookie>) : CookieJar {
    private var cookies: List<Cookie> = initial.mapNotNull(StoredCookie::toCookie)

    @Synchronized
    fun all(): List<StoredCookie> = cookies.filter { it.expiresAt > System.currentTimeMillis() }.map(::StoredCookie)

    @Synchronized
    fun add(stored: List<StoredCookie>) = put(stored.mapNotNull(StoredCookie::toCookie))

    @Synchronized
    fun clear() {
        cookies = emptyList()
    }

    @Synchronized
    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        val now = System.currentTimeMillis()
        return cookies.filter { it.expiresAt > now && it.matches(url) }
    }

    /** One already expired is how a server takes a cookie back. */
    @Synchronized
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = put(cookies)

    private fun put(new: List<Cookie>) {
        val now = System.currentTimeMillis()
        val kept = cookies.filter { old -> new.none { it.name == old.name && it.domain == old.domain && it.path == old.path } }
        cookies = kept + new.filter { it.expiresAt > now }
    }
}

/** The whole answer, read off the caller's thread; [ApiError] when there is none. */
internal suspend fun Call.await(server: String): ApiResponse = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (!continuation.isCancelled) continuation.resumeWithException(noAnswer(e, server))
        }

        override fun onResponse(call: Call, response: Response) {
            val answer = try {
                response.use { ApiResponse(it.code, it.body.bytes(), it.headers) }
            } catch (e: IOException) {
                if (!continuation.isCancelled) continuation.resumeWithException(noAnswer(e, server))
                return
            }
            continuation.resume(answer)
        }
    })
}

/** Why there was no answer, in words for the person whose network it is. */
internal fun noAnswer(error: IOException, server: String): ApiError {
    val message = when (error) {
        is UnknownHostException -> "Could not find $server. Check the address and your connection."
        is SocketTimeoutException -> "$server did not answer in time."
        is ConnectException, is NoRouteToHostException -> "Could not connect to $server."
        is SSLException -> "The secure connection to $server failed: ${error.message ?: "its certificate is not trusted"}"
        is UnknownServiceException -> "The app does not connect to $server without encryption."
        else -> "The connection to $server was lost."
    }
    return ApiError(0, message, ApiError.NETWORK, cause = error)
}
