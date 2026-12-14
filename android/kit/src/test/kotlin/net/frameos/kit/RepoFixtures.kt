package net.frameos.kit

import java.io.File
import kotlin.test.assertTrue
import net.frameos.kit.core.Account
import net.frameos.kit.core.AccountCredentials
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame
import net.frameos.kit.services.FrameOsService
import okhttp3.HttpUrl.Companion.toHttpUrl

/**
 * The repo's shared corpora live in docs/: the tests read them straight from
 * the checkout, the way every other plane's runner does, so a corpus change
 * reaches the Kotlin ports without a copy.
 */
object RepoFixtures {
    val root = File(checkNotNull(System.getProperty("frameos.repo")) { "run the tests with Gradle" })

    fun text(path: String): String = root.resolve(path).readText()

    fun json(path: String): JsonValue = JsonValue.parse(text(path))

    /** A section's cases; more than [atLeast], so a renamed section is no silent pass. */
    fun cases(document: JsonValue, section: String, atLeast: Int = 1): List<JsonValue> =
        document[section].items.also { assertTrue(it.size >= atLeast, "$section has ${it.size} cases") }

    /**
     * A template's scenes as a plane takes them: in the repo its scenes.json
     * names each file of an app by its path beside it (repo/README.md).
     */
    fun scenes(path: String): JsonValue {
        val folder = root.resolve(path).parentFile
        return JsonValue.Arr(
            json(path).items.map { scene ->
                val apps = scene["apps"].obj ?: return@map scene
                JsonValue.Obj(
                    scene.obj.orEmpty() + ("apps" to JsonValue.Obj(
                        apps.mapValues { (_, app) ->
                            val sources = app["sources"].obj ?: return@mapValues app
                            JsonValue.Obj(app.obj.orEmpty() + ("sources" to JsonValue.Obj(sources.mapValues { packed(folder, it.value) })))
                        },
                    )),
                )
            },
        )
    }

    private fun packed(folder: File, source: JsonValue): JsonValue {
        val path = source.string.orEmpty()
        if (!path.startsWith("./") || '\n' in path) return source
        return JsonValue.Str(folder.resolve(path.removePrefix("./")).readText())
    }
}

fun frameOf(vararg entries: Pair<String, Any?>) = Frame(jsonObject(*entries).entries)

fun frameOf(value: JsonValue?) = Frame(value.obj.orEmpty())

fun clientOf(
    kind: PlaneKind, url: String = if (kind == PlaneKind.CLOUD) "https://cloud.frameos.net" else "http://frames.local:8989",
    projectId: Int? = if (kind == PlaneKind.BACKEND) 3 else null, credentials: AccountCredentials = AccountCredentials(),
    host: KitHost = KitHost(),
) = ApiClient(Account(kind, url.toHttpUrl(), "a@b.c", projectId), credentials, host)

fun serviceOf(kind: PlaneKind) = FrameOsService(clientOf(kind))
