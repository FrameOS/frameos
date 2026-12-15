package net.frameos.kit.services

import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import net.frameos.kit.core.Account
import net.frameos.kit.core.AccountCredentials
import net.frameos.kit.core.AccountList
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.KeyValueStore
import net.frameos.kit.core.KitHost

/**
 * The signed-in accounts, the one shown, and each one's client: the iOS app's
 * AppModel accounts half. The list is in [prefs], each account's credentials
 * in the host's encrypted store; signing out ends the session on its plane
 * and forgets both.
 */
class Accounts(prefs: KeyValueStore, private val host: KitHost) {
    data class State(
        val accounts: List<Account> = emptyList(),
        val current: Account? = null,
        /** The plane said this account's sign-in is no longer good, and it was let go. */
        val signedOut: Account? = null,
        /** Moves when an account's client is replaced ([adopt]): what holds the old one (a live socket) starts again. */
        val sessions: Int = 0,
    )

    private val list = AccountList(prefs)
    private val auth = AuthService(host)
    private val clients = ConcurrentHashMap<String, ApiClient>()
    private val state = MutableStateFlow(State())

    val states: StateFlow<State> = state.asStateFlow()

    /** The accounts kept from before, and the one that was shown. */
    fun restore() {
        val accounts = list.load()
        val current = accounts.firstOrNull { it.id == list.currentId } ?: accounts.firstOrNull()
        state.value = State(accounts, current)
    }

    /** The client of an account, made from what is stored the first time it is asked for. */
    fun client(account: Account): ApiClient = clients.getOrPut(account.id) {
        ApiClient(account, AccountCredentials.load(host.secrets, account.id) ?: AccountCredentials(), host).also(::watch)
    }

    /** The shown account's service, or null when none is signed in. */
    val service: FrameOsService? get() = state.value.current?.let { FrameOsService(client(it)) }

    /**
     * A sign-in finished: keep the account and show it. One already kept for
     * the same plane and email is replaced, its stored credentials with it,
     * and its client retired: what it still does must not write its session
     * over the new one in the store (the iOS app's #1344).
     */
    fun add(signedIn: SignedIn) {
        val account = signedIn.account
        watch(signedIn.client)
        val now = state.value
        val same = now.accounts.filter { it.kind == account.kind && it.origin == account.origin && it.email == account.email }
        for (old in same) {
            clients.remove(old.id)?.takeIf { it !== signedIn.client }?.retire()
            if (old.id != account.id) AccountCredentials.delete(host.secrets, old.id)
        }
        clients[account.id] = signedIn.client
        state.update { State(it.accounts - same.toSet() + account, account, signedOut = null) }
        save()
    }

    /**
     * A fresher session for an account already kept (confirmed through the
     * web, the cloud's sudo mode): it replaces the old one, which is retired
     * first and then signed out on the cloud.
     */
    suspend fun adopt(signedIn: SignedIn) {
        val account = signedIn.account
        val old = clients[account.id]
        old?.retire()
        watch(signedIn.client)
        clients[account.id] = signedIn.client
        state.update { it.copy(sessions = it.sessions + 1) }
        if (old != null && old !== signedIn.client) auth.endCloudSession(old)
    }

    fun activate(account: Account) {
        state.update { it.copy(current = it.accounts.firstOrNull { kept -> kept.id == account.id } ?: it.current) }
        save()
    }

    /** Ends the session on the plane (as far as it answers) and forgets the account. */
    suspend fun signOut(account: Account) {
        auth.signOut(client(account))
        forget(account)
    }

    fun clearSignedOut() = state.update { it.copy(signedOut = null) }

    private fun watch(client: ApiClient) {
        client.onUnauthorized = { signedOut(client.account.id) }
    }

    private fun signedOut(accountId: String) {
        val account = state.value.accounts.firstOrNull { it.id == accountId } ?: return
        forget(account)
        state.update { it.copy(signedOut = account) }
    }

    /**
     * Gone on the plane (the cloud account deleted): forgotten here, with no
     * sign-out to send.
     */
    fun deleted(account: Account) = forget(account)

    private fun forget(account: Account) {
        // Retired first: nothing it still does puts the credentials back.
        clients.remove(account.id)?.retire()
        AccountCredentials.delete(host.secrets, account.id)
        state.update { now ->
            val left = now.accounts.filter { it.id != account.id }
            now.copy(accounts = left, current = if (now.current?.id == account.id) left.firstOrNull() else now.current)
        }
        save()
    }

    private fun save() {
        val now = state.value
        list.save(now.accounts)
        list.currentId = now.current?.id
    }
}
