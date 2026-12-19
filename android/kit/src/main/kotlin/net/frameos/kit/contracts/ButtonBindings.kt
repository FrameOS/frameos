package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.array
import net.frameos.kit.core.get
import net.frameos.kit.core.obj
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame

/**
 * One row of the frame's "Button actions" (docs/events.md "Event map"): one
 * press of one button, or one swipe in from an edge, or one motion, and its
 * action, read from and written to the frame's `event_map` rules.
 */
data class ButtonBinding(
    val gesture: Gesture,
    /**
     * nextScene, prevScene, back, forward, showScene, sceneSwitcher,
     * home, sceneSettings, frameSettings, render, turnOn, turnOff, toggleScreen,
     * toggleLight, screenLock, voiceChat, volumeUp, volumeDown, setVolume,
     * toggleMute.
     */
    val kind: String,
    /** For `showScene` alone. */
    val sceneId: String? = null,
    /**
     * For `showScene` alone: the values of that scene's public fields the
     * press shows it with (`setCurrentScene`'s `state`); empty, the scene as
     * it is.
     */
    val state: Map<String, JsonValue> = emptyMap(),
    /**
     * For `screenLock` alone: where the keys that unlock sit on the panel
     * unrotated (the payload's `keys`, docs/buttons.md "The screen lock"),
     * kept as a preset's rule has them; null, no marks.
     */
    val keys: List<JsonValue>? = null,
    /**
     * For `screenLock` alone: the scene a locked screen shows in place of
     * the one it was locked on, faded (the payload's `scene`: a scene of the
     * frame, by id); null, the scene underneath.
     */
    val lockScene: String? = null,
    /**
     * For `screenLock` alone: when the marks beside the keys that unlock
     * show (the payload's `icons`, one of `ButtonBindings.lockIcons`); null,
     * always.
     */
    val icons: String? = null,
    /**
     * For `setVolume` alone: the volume the press sets, 0..100 (the payload's
     * `volume`, docs/audio.md "Commands").
     */
    val volume: Int? = null,
) {
    sealed interface Gesture {
        /** A press of a button: its label and `press` / `doublePress` / `triplePress` / `longPress`. */
        data class Button(val label: String, val action: String) : Gesture

        /** A swipe in from an edge of a touch screen: left, right, top, bottom. */
        data class Edge(val edge: String) : Gesture

        /**
         * A press of whichever key plays a role (docs/buttons.md): the arrows
         * held, which turn with the frame, and Back, which two keys held
         * together are on a board with no Back key.
         */
        data class Role(val role: String, val action: String) : Gesture

        /**
         * A motion of a frame with an accelerometer (docs/accelerometer.md):
         * `flick` or `tilt` with its direction, `orientation` with its
         * position, `shake` with none.
         */
        data class Motion(val event: String, val value: String?) : Gesture
    }
}

/**
 * A port of frontend/src/utils/frameEventMap.ts (bindingRule, bindingOfRule,
 * the titles), pinned to it by docs/button-map-fixtures.json. Rules the
 * section did not write are kept as they are.
 */
object ButtonBindings {
    val actionTitles = mapOf(
        "nextScene" to "Next scene", "prevScene" to "Previous scene", "back" to "Back", "forward" to "Forward",
        "showScene" to "Show scene", "sceneSwitcher" to "Scene switcher", "sceneSettings" to "Scene settings",
        "home" to "Scene switcher (stays open)",
        "frameSettings" to "Frame settings", "render" to "Refresh", "turnOn" to "Display on", "turnOff" to "Display off",
        "toggleScreen" to "Display on/off", "toggleLight" to "Light on/off", "screenLock" to "Screen lock", "voiceChat" to "Voice chat",
        "volumeUp" to "Volume up", "volumeDown" to "Volume down", "setVolume" to "Set volume", "toggleMute" to "Mute on/off",
    )

    /**
     * The scene-less actions offered (voice chat only where there is a
     * microphone, the light only where there is one: Frontlight.present).
     */
    val actionKinds = listOf(
        "nextScene", "prevScene", "back", "forward", "sceneSwitcher", "home", "sceneSettings", "frameSettings", "render",
        "turnOn", "turnOff", "toggleScreen", "screenLock",
    )

    /**
     * The volume commands (docs/audio.md "Commands"), offered where the frame
     * makes sounds (FrameSound.present) on a FrameOS that takes them.
     */
    val soundActionKinds = listOf("volumeUp", "volumeDown", "setVolume", "toggleMute")

    private val sceneLessEmits = setOf(
        "back", "forward", "sceneSwitcher", "sceneSettings", "render", "turnOn", "turnOff", "toggleScreen",
        "toggleLight", "voiceChat", "volumeUp", "volumeDown", "toggleMute",
    )

    /**
     * The first FrameOS that takes the volume commands from its map (the
     * events contract's `volumeUp.since`; the SPA's volumeActionsMinVersion).
     */
    const val VOLUME_ACTIONS_MIN_VERSION = "2026.12.7"

    /** The volume a new Set volume row sets (the SPA's defaultSetVolume). */
    const val DEFAULT_SET_VOLUME = 50

    /** The SPA's frameSupportsVolumeActions. */
    fun supportsVolumeActions(frame: Frame, cloud: Boolean): Boolean =
        (!cloud && frame.frameosVersion.isNullOrBlank()) ||
            CloudSettingsContract.supports(VOLUME_ACTIONS_MIN_VERSION, frame.frameosVersion)

    /**
     * The contract's `scenes.lockIcons` (the SPA's lockIconsChoices): when a
     * locked screen shows its marks. The first is what a rule without one
     * means.
     */
    val lockIcons = listOf("always", "touch", "never")

    /**
     * The first FrameOS whose locked screen sleeps, shows a lock screen
     * scene and reads when its marks show (the events contract's
     * `scenes.lockSleepsSince`; the SPA's lockScreenLookMinVersion). An
     * older one takes the rule and ignores both.
     */
    const val LOCK_SCREEN_LOOK_MIN_VERSION = "2026.12.6"

    /** The SPA's frameSupportsLockScreenLook. */
    fun supportsLockScreenLook(frame: Frame, cloud: Boolean): Boolean =
        (!cloud && frame.frameosVersion.isNullOrBlank()) ||
            CloudSettingsContract.supports(LOCK_SCREEN_LOOK_MIN_VERSION, frame.frameosVersion)

    /**
     * The first FrameOS that makes a `triplePress` (the events contract's
     * `buttons.triplePressSince`; the SPA's triplePressMinVersion). The same
     * release lets an ESP32 keep twelve rules of its map where it kept eight.
     */
    const val TRIPLE_PRESS_MIN_VERSION = "2026.11.15"

    /**
     * The SPA's frameSupportsTriplePress: a backend frame that reported no
     * version gets the runtime with its next deploy.
     */
    fun supportsTriplePress(frame: Frame, cloud: Boolean): Boolean =
        (!cloud && frame.frameosVersion.isNullOrBlank()) ||
            CloudSettingsContract.supports(TRIPLE_PRESS_MIN_VERSION, frame.frameosVersion)

    /** The contract's `screenEdges` (docs/events-contract.json). */
    val screenEdges = listOf("left", "right", "top", "bottom")

    /**
     * The contract's `gestures.directions` and `motion.positions`: a flick's
     * and a tilt's direction, an orientation's position (the SPA's
     * motionDirections / motionPositions).
     */
    val motionDirections = listOf("left", "right", "up", "down")
    val motionPositions = listOf("upright", "turnedLeft", "turnedRight", "upsideDown", "faceUp", "faceDown")
    private val motionDirectionTitles = mapOf("left" to "to the left", "right" to "to the right", "up" to "up", "down" to "down")
    private val motionPositionTitles = mapOf(
        "upright" to "Stood upright", "turnedLeft" to "Turned onto its left side",
        "turnedRight" to "Turned onto its right side", "upsideDown" to "Turned upside down",
        "faceUp" to "Laid face up", "faceDown" to "Laid face down",
    )

    /** A motion the rows write: a known event with its one known value (the SPA's motionGesture). */
    fun motionGesture(event: String, value: String?): ButtonBinding.Gesture? {
        val known = when (event) {
            "flick", "tilt" -> value in motionDirections
            "orientation" -> value in motionPositions
            "shake" -> value == null
            else -> false
        }
        return if (known) ButtonBinding.Gesture.Motion(event, value) else null
    }

    /** Every motion a frame with an accelerometer offers as a row (the SPA's motionGestures). */
    fun motionGestures(): List<ButtonBinding.Gesture> =
        motionDirections.map { ButtonBinding.Gesture.Motion("flick", it) } +
            motionDirections.map { ButtonBinding.Gesture.Motion("tilt", it) } +
            ButtonBinding.Gesture.Motion("shake", null) +
            motionPositions.map { ButtonBinding.Gesture.Motion("orientation", it) }

    private fun motionTitle(event: String, value: String?): String = when (event) {
        "flick" -> "Flick ${motionDirectionTitles[value] ?: value.orEmpty()}"
        "tilt" -> "Tilt ${motionDirectionTitles[value] ?: value.orEmpty()} and hold"
        "shake" -> "Shake"
        else -> motionPositionTitles[value] ?: "Turned ${value.orEmpty()}"
    }

    private val pressTitles = mapOf(
        "press" to "press", "doublePress" to "double press", "triplePress" to "triple press", "longPress" to "long press",
    )
    private val edgeTitles = mapOf(
        "left" to "Swipe in from the left", "right" to "Swipe in from the right",
        "top" to "Swipe down from the top", "bottom" to "Swipe up from the bottom",
    )

    /**
     * What people call a key whose label on the wire is something else: the
     * reTerminal Sticky's `AI` is the Action key (the SPA's keyTitle).
     */
    private val keyTitles = mapOf("AI" to "Action")

    private val roleTitles = mapOf(
        "next" to "Next key", "prev" to "Previous key", "back" to "Back key (two keys together where there is none)",
        "primary" to "Action key", "menu" to "Home key", "screen" to "Screen key",
    )

    /** Two keys held together ("AI+UP", docs/buttons.md) are each named: "Action + UP". */
    fun keyTitle(label: String): String =
        if ('+' in label) {
            label.split('+').joinToString(" + ") { key -> key.trim().let { keyTitles[it.uppercase()] ?: it } }
        } else {
            keyTitles[label.trim().uppercase()] ?: label
        }

    fun gestureTitle(gesture: ButtonBinding.Gesture): String = when (gesture) {
        is ButtonBinding.Gesture.Button -> "${keyTitle(gesture.label)} · ${pressTitles[gesture.action] ?: gesture.action}"
        is ButtonBinding.Gesture.Edge -> edgeTitles[gesture.edge] ?: "Swipe from ${gesture.edge}"
        is ButtonBinding.Gesture.Role ->
            "${roleTitles[gesture.role] ?: "${gesture.role} key"} · ${pressTitles[gesture.action] ?: gesture.action}"
        is ButtonBinding.Gesture.Motion -> motionTitle(gesture.event, gesture.value)
    }

    fun actionTitle(binding: ButtonBinding, sceneName: (String) -> String? = { null }): String {
        // A Screen lock with its lock screen scene, as a Show scene names its scene.
        val lockScene = binding.lockScene.orEmpty()
        if (binding.kind == "screenLock" && lockScene.isNotEmpty()) return "Screen lock: ${sceneName(lockScene) ?: lockScene}"
        if (binding.kind == "setVolume" && binding.volume != null) return "Set volume: ${binding.volume}%"
        if (binding.kind != "showScene") return actionTitles[binding.kind] ?: binding.kind
        val id = binding.sceneId.orEmpty()
        val settings = when (val count = binding.state.size) {
            0 -> ""
            1 -> " (1 setting)"
            else -> " ($count settings)"
        }
        return "Show scene: ${sceneName(id) ?: id.ifEmpty { "?" }}$settings"
    }

    /** The rule the section writes for one binding (the SPA's bindingRule). */
    fun rule(binding: ButtonBinding): JsonValue {
        val rule = LinkedHashMap<String, Any?>()
        when (val gesture = binding.gesture) {
            is ButtonBinding.Gesture.Button -> {
                rule["event"] = "button"
                rule["match"] = mapOf("label" to gesture.label, "action" to gesture.action)
            }
            is ButtonBinding.Gesture.Edge -> {
                rule["event"] = "edgeSwipe"
                rule["match"] = mapOf("edge" to gesture.edge)
            }
            is ButtonBinding.Gesture.Role -> {
                rule["event"] = "button"
                rule["match"] = mapOf("role" to gesture.role, "action" to gesture.action)
            }
            is ButtonBinding.Gesture.Motion -> {
                rule["event"] = gesture.event
                // A shake matches any shake: the rule has no `match`.
                gesture.value?.let { rule["match"] = mapOf(motionKey(gesture.event) to it) }
            }
        }
        val (emit, payload) = when (binding.kind) {
            "nextScene" -> "setCurrentScene" to mapOf("direction" to "next")
            "prevScene" -> "setCurrentScene" to mapOf("direction" to "prev")
            "showScene" -> "setCurrentScene" to buildMap {
                put("sceneId", binding.sceneId.orEmpty())
                if (binding.state.isNotEmpty()) put("state", binding.state)
            }
            "screenLock" -> "screenLock" to buildMap {
                binding.keys?.let { put("keys", it) }
                binding.lockScene?.takeIf { it.isNotEmpty() }?.let { put("scene", it) }
                binding.icons?.takeIf { it.isNotEmpty() }?.let { put("icons", it) }
            }
            "setVolume" -> "setVolume" to mapOf("volume" to (binding.volume ?: DEFAULT_SET_VOLUME))
            // The frame page, its first row the current scene's settings.
            "frameSettings" -> "sceneSettings" to mapOf("page" to "frame")
            // The scene switcher from anywhere, and once it shows nothing more.
            "home" -> "sceneSwitcher" to mapOf("stay" to true)
            else -> binding.kind to emptyMap<String, Any?>()
        }
        rule["emit"] = emit
        rule["as"] = payload
        return JsonValue.of(rule)
    }

    /** The binding a rule means, when it is one the section writes (the SPA's bindingOfRule). */
    fun binding(rule: JsonValue): ButtonBinding? {
        val gesture = gesture(rule) ?: return null
        val emit = rule["emit"].strictString?.ifEmpty { null } ?: return null
        val payload = rule["as"].obj.orEmpty()
        if (emit == "setCurrentScene") {
            val direction = payload["direction"].strictString
            if (payload.size == 1 && (direction == "next" || direction == "prev")) {
                return ButtonBinding(gesture, if (direction == "next") "nextScene" else "prevScene")
            }
            // A scene by id, and the values of its public fields the press
            // shows it with (`state`, an object; an empty one is no settings).
            val sceneId = payload["sceneId"].strictString?.ifEmpty { null } ?: return null
            if (payload.keys.any { it != "sceneId" && it != "state" }) return null
            val state = payload["state"] ?: return ButtonBinding(gesture, "showScene", sceneId)
            return state.obj?.let { ButtonBinding(gesture, "showScene", sceneId, it) }
        }
        if (emit == "sceneSettings" && payload.size == 1 && payload["page"].strictString == "frame") {
            return ButtonBinding(gesture, "frameSettings")
        }
        if (emit == "sceneSwitcher" && payload.size == 1 && payload["stay"] == JsonValue.of(true)) {
            return ButtonBinding(gesture, "home")
        }
        // A volume to set, a whole percent 0..100; with a mute or a step
        // beside it, it is the owner's own rule.
        val volume = (payload["volume"] as? JsonValue.Num)?.value
        if (emit == "setVolume" && payload.size == 1 && volume != null && volume == Math.rint(volume) && volume in 0.0..100.0) {
            return ButtonBinding(gesture, emit, volume = volume.toInt())
        }
        if (emit in sceneLessEmits && payload.isEmpty()) return ButtonBinding(gesture, emit)
        // The screen lock, with where its keys sit when the rule says (a
        // preset's), its lock screen scene and when its marks show.
        if (emit == "screenLock" && payload.keys.all { it == "keys" || it == "scene" || it == "icons" }) {
            val keys = payload["keys"]?.let { it.array ?: return null }
            val scene = payload["scene"]?.let { it.strictString?.ifEmpty { null } ?: return null }
            val icons = payload["icons"]?.let { it.strictString?.takeIf { name -> name in lockIcons } ?: return null }
            return ButtonBinding(gesture, emit, keys = keys, lockScene = scene, icons = icons)
        }
        return null
    }

    private fun gesture(rule: JsonValue): ButtonBinding.Gesture? {
        val event = rule["event"].strictString ?: return null
        val match = rule["match"].obj.orEmpty()
        fun text(key: String) = match[key].strictString
        return when (event) {
            "button" -> {
                val action = text("action")
                val label = text("label")
                val role = text("role")
                when {
                    match.size != 2 || action == null -> null
                    label != null -> ButtonBinding.Gesture.Button(label, action)
                    role != null -> ButtonBinding.Gesture.Role(role, action)
                    else -> null
                }
            }
            "edgeSwipe" ->
                text("edge")?.takeIf { match.size == 1 && it in screenEdges }?.let(ButtonBinding.Gesture::Edge)
            // The motion a rule's event and match say (the SPA's motionGestureOfRule).
            "shake" -> if (match.isEmpty()) motionGesture(event, null) else null
            else -> text(motionKey(event))?.takeIf { match.size == 1 }?.let { motionGesture(event, it) }
        }
    }

    private fun motionKey(event: String) = if (event == "orientation") "position" else "direction"

    /** The section's rows, and every rule it keeps as it is (the SPA's frameBindings). */
    fun split(rules: List<JsonValue>): Pair<List<ButtonBinding>, List<JsonValue>> =
        rules.mapNotNull(::binding) to rules.filter { binding(it) == null }

    /** The rows first, then the rules kept as they were (the SPA's frameEventMapRules). */
    fun rules(bindings: List<ButtonBinding>, others: List<JsonValue>): List<JsonValue> = bindings.map(::rule) + others

    /** A human line for a rule the section did not write. */
    fun describe(rule: JsonValue): String {
        val match = rule["match"].obj.orEmpty().toSortedMap().entries
            .joinToString(", ") { (key, value) -> "$key ${value.string ?: value.encodeSorted()}" }
        val event = rule["event"].string ?: "?"
        return "${if (match.isEmpty()) event else "$event ($match)"} → ${rule["emit"].string ?: "rewritten"}"
    }
}
