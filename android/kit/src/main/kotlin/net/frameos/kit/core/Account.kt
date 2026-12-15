package net.frameos.kit.core

import java.util.UUID
import okhttp3.Cookie
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * One signed-in control plane: FrameOS Cloud, or a self-hosted backend. The
 * app keeps a list of them (Settings, Accounts) and shows one at a time; this
 * is only where and who, the credentials are [AccountCredentials].
 */
data class Account(
    val kind: PlaneKind,
    val baseUrl: HttpUrl,
    /** The email the account signed in with. */
    val email: String,
    /** Backend only: the project every `/api/...` path is scoped to. */
    val projectId: Int? = null,
    val id: String = UUID.randomUUID().toString(),
) {
    /** "FrameOS Cloud" or the backend's host and port. */
    val planeLabel: String
        get() = when (kind) {
            PlaneKind.CLOUD ->
                if (baseUrl.host == defaultCloudUrl.host) "FrameOS Cloud" else "FrameOS Cloud (${baseUrl.host})"
            PlaneKind.BACKEND -> origin.substringAfter("://")
        }

    /**
     * `scheme://host[:port]`, the value the cloud wants in `Origin`, written
     * the way a browser writes it (the cloud compares it with its own origins
     * as text, `src/lib/csrf.ts`): lowercase, the default port left out, an
     * IPv6 address in brackets.
     */
    val origin: String get() = origin(baseUrl)

    /**
     * Whether [url] is this plane's own origin: the same scheme, host and
     * port. Only such a URL is sent the account's credentials (a backend's
     * bearer, the cloud's cookies): the same host on another port is another
     * program, and the same host over plain http can be read on the way.
     */
    fun isSameOrigin(url: String): Boolean = origin(url) == origin

    fun toJson(): JsonValue = jsonObject(
        "id" to id, "kind" to kind.wire, "base_url" to baseUrl.toString(), "email" to email, "project_id" to projectId,
    )

    companion object {
        val defaultCloudUrl: HttpUrl = "https://cloud.frameos.net".toHttpUrl()

        /** The origin of any URL, written as [Account.origin] writes an account's; null for what is no http(s) URL. */
        fun origin(url: String): String? = url.toHttpUrlOrNull()?.let(::origin)

        fun origin(url: HttpUrl): String {
            val host = if (url.host.contains(':')) "[${url.host}]" else url.host
            val port = if (url.port == HttpUrl.defaultPort(url.scheme)) "" else ":${url.port}"
            return "${url.scheme}://$host$port"
        }

        fun fromJson(value: JsonValue): Account? {
            return Account(
                id = value["id"].strictString ?: return null,
                kind = PlaneKind.of(value["kind"].strictString) ?: return null,
                baseUrl = value["base_url"].strictString?.toHttpUrlOrNull() ?: return null,
                email = value["email"].strictString.orEmpty(),
                projectId = value["project_id"].int,
            )
        }
    }
}

/** The saved account list (no secrets: those are [AccountCredentials]). */
class AccountList(private val store: KeyValueStore) {
    fun load(): List<Account> =
        store.get(KEY)?.let(JsonValue::parseOrNull).items.mapNotNull(Account::fromJson)

    fun save(accounts: List<Account>) = store.set(KEY, JsonValue.Arr(accounts.map(Account::toJson)).encode())

    var currentId: String?
        get() = store.get(CURRENT_KEY)
        set(value) = store.set(CURRENT_KEY, value)

    private companion object {
        const val KEY = "frameos.accounts"
        const val CURRENT_KEY = "frameos.currentAccount"
    }
}

/** A cookie as it is kept between launches. */
data class StoredCookie(
    val name: String,
    val value: String,
    val domain: String,
    val path: String,
    /** Epoch milliseconds; null for a session cookie, which the app keeps all the same. */
    val expiresAt: Long?,
    val secure: Boolean,
    val httpOnly: Boolean,
    val hostOnly: Boolean,
) {
    constructor(cookie: Cookie) : this(
        cookie.name, cookie.value, cookie.domain, cookie.path, if (cookie.persistent) cookie.expiresAt else null,
        cookie.secure, cookie.httpOnly, cookie.hostOnly,
    )

    /** null for one no jar would take (a store written by something else). */
    fun toCookie(): Cookie? =
        try {
            Cookie.Builder().name(name).value(value).path(path).apply {
                if (hostOnly) hostOnlyDomain(domain) else domain(domain)
                expiresAt?.let(::expiresAt)
                if (secure) secure()
                if (httpOnly) httpOnly()
            }.build()
        } catch (_: IllegalArgumentException) {
            null
        }

    fun toJson(): JsonValue = jsonObject(
        "name" to name, "value" to value, "domain" to domain, "path" to path, "expires_at" to expiresAt,
        "secure" to secure, "http_only" to httpOnly, "host_only" to hostOnly,
    )

    companion object {
        fun fromJson(value: JsonValue): StoredCookie? {
            return StoredCookie(
                name = value["name"].strictString ?: return null,
                value = value["value"].strictString ?: return null,
                domain = value["domain"].strictString ?: return null,
                path = value["path"].strictString ?: "/",
                expiresAt = value["expires_at"].strictNumber?.toLong(),
                secure = value["secure"].strictBool ?: false,
                httpOnly = value["http_only"].strictBool ?: false,
                hostOnly = value["host_only"].strictBool ?: true,
            )
        }
    }
}

/**
 * Everything an account needs to talk to its plane again after a relaunch.
 * Kept in the encrypted store alone, never beside the account list.
 */
data class AccountCredentials(
    /** Backend: the login JWT (7 days) or an `fb_api_` token (up to a year). */
    val bearer: String? = null,
    /** Backend: the id of the API token the app minted at sign-in, revoked at sign-out. */
    val apiTokenId: String? = null,
    /** The session cookies (the cloud's session, a backend's `frameos_session` for its socket). */
    val cookies: List<StoredCookie> = emptyList(),
) {
    fun save(store: KeyValueStore, accountId: String) = store.set(
        key(accountId),
        jsonObject("bearer" to bearer, "api_token_id" to apiTokenId, "cookies" to cookies.map(StoredCookie::toJson)).encode(),
    )

    /** Never the secrets: what a log line or a crash report would show. */
    override fun toString() = "AccountCredentials(bearer=${if (bearer == null) "none" else "set"}, cookies=${cookies.map { it.name }})"

    companion object {
        private fun key(accountId: String) = "credentials.$accountId"

        fun load(store: KeyValueStore, accountId: String): AccountCredentials? {
            val value = store.get(key(accountId))?.let(JsonValue::parseOrNull) ?: return null
            return AccountCredentials(
                bearer = value["bearer"].strictString,
                apiTokenId = value["api_token_id"].strictString,
                cookies = value["cookies"].items.mapNotNull(StoredCookie::fromJson),
            )
        }

        fun delete(store: KeyValueStore, accountId: String) = store.set(key(accountId), null)
    }
}
