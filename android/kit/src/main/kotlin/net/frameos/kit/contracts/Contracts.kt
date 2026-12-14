package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue

/**
 * The tables the repo generates for the app, packed into it as they are:
 * JSON files beside this class (`kit/src/main/resources`), written by
 * frameos/tools/generate_*_contract.py, and the layout starters, which are
 * the iOS app's file (kit/build.gradle.kts says where from).
 */
internal object Contracts {
    fun load(name: String): JsonValue {
        val stream = checkNotNull(Contracts::class.java.getResourceAsStream("/net/frameos/kit/$name")) {
            "$name is not in the app"
        }
        return JsonValue.parse(stream.use { it.readBytes() }.toString(Charsets.UTF_8))
    }
}
