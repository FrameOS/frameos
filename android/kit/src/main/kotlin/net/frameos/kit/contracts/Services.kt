package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.obj
import net.frameos.kit.core.string

/** A service FrameOS knows (services.json, from docs/services.json): its settings group and the fields a frame gets. */
data class KnownService(val id: String, val title: String, val about: String, val fields: List<ServiceField>)

data class ServiceField(val name: String, val label: String)

/**
 * The services whose keys scenes read (docs/service-keys.md): those FrameOS
 * knows and any other, a name with keys of the owner's own. The name rule is
 * the SPA's (`utils/services.ts`), pinned by docs/service-key-fixtures.json.
 */
object Services {
    private val table: JsonValue by lazy { Contracts.load("services.json") }

    val known: List<KnownService> by lazy {
        table["services"].items.map { service ->
            KnownService(
                service["id"].string.orEmpty(), service["title"].string.orEmpty(), service["about"].string.orEmpty(),
                service["fields"].items.map { ServiceField(it["name"].string.orEmpty(), it["label"].string.orEmpty()) },
            )
        }
    }

    private val taken: Set<String> by lazy {
        (known.map { it.id } + table["otherGroups"].items.mapNotNull { it.string }).map { it.lowercase() }.toSet()
    }

    /** What a JavaScript object answers to by itself. */
    private val objectNames = setOf(
        "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "toString", "valueOf",
    )
    private val namePattern = Regex("[A-Za-z][A-Za-z0-9_]{0,40}")

    private fun isName(name: String) = namePattern.matches(name) && name !in objectNames

    /** A service FrameOS does not know: every field of it is a key of the owner's. */
    fun isOwnService(name: String): Boolean = isName(name) && name.lowercase() !in taken

    /** "todoist.token" as its service and field, null for no such name. */
    fun ownKeyName(name: String): Pair<String, String>? {
        val parts = name.split(".")
        return if (parts.size == 2 && isOwnService(parts[0]) && isName(parts[1])) parts[0] to parts[1] else null
    }

    fun title(service: String): String = known.firstOrNull { it.id == service }?.title ?: service

    /** The fields a form shows of a service: those a frame gets, or an own one's keys as saved. */
    fun fields(service: String, settings: Map<String, JsonValue>): List<ServiceField> =
        known.firstOrNull { it.id == service }?.fields
            ?: settings[service].obj.orEmpty().keys.sorted().map { ServiceField(it, "$service.$it") }

    /** The services with a key saved, those FrameOS knows first. */
    fun withKeys(settings: Map<String, JsonValue>): List<String> =
        (known.map { it.id } + settings.keys.filter(::isOwnService).sorted()).filter { service ->
            fields(service, settings).any { !settings[service][it.name].string.isNullOrEmpty() }
        }

    /**
     * What installing a scene grants it: the plane hands over only what the
     * scene declares among these, the known services and those of the owner's
     * own with a key saved.
     */
    fun grantable(settings: Map<String, JsonValue>): List<String> =
        known.map { it.id } + settings.keys.filter(::isOwnService).sorted()
}
