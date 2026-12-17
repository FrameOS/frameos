package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.array
import net.frameos.kit.core.get
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.frameOf

/** The Android runner of docs/button-map-fixtures.json. */
class ButtonBindingsTest {
    @Test
    fun `button map corpus`() {
        for (case in RepoFixtures.cases(RepoFixtures.json("docs/button-map-fixtures.json"), "cases", atLeast = 10)) {
            val rule = assertNotNull(case["rule"])
            val name = rule.encode()
            val binding = ButtonBindings.binding(rule)
            val expected = case["expect"].nonNull
            if (expected == null) {
                assertNull(binding, "$name is not a row")
                continue
            }
            assertNotNull(binding, "$name is a row")
            val gesture = expected["binding"]["gesture"]
            val read = when (val row = binding.gesture) {
                is ButtonBinding.Gesture.Button -> listOf(row.label, row.action) to listOf(gesture["label"], gesture["action"])
                is ButtonBinding.Gesture.Edge -> listOf(row.edge) to listOf(gesture["edge"])
                is ButtonBinding.Gesture.Role -> listOf(row.role, row.action) to listOf(gesture["role"], gesture["action"])
                is ButtonBinding.Gesture.Motion ->
                    listOf(row.event, row.value) to listOf(gesture["event"], gesture["direction"] ?: gesture["position"])
            }
            assertEquals(read.second.map { it.string }, read.first, "$name: gesture")
            val action = expected["binding"]["action"]
            assertEquals(action["kind"].string, binding.kind, "$name: kind")
            assertEquals(action["sceneId"].string, binding.sceneId, "$name: scene")
            assertEquals(action["state"].obj.orEmpty(), binding.state, "$name: settings")
            assertEquals(action["keys"].array, binding.keys, "$name: lock keys")
            assertEquals(action["lockScene"].string, binding.lockScene, "$name: lock screen scene")
            assertEquals(action["icons"].string, binding.icons, "$name: lock marks")
            assertEquals(expected["gestureTitle"].string, ButtonBindings.gestureTitle(binding.gesture), "$name: gesture title")
            val title = ButtonBindings.actionTitle(binding) { if (it == "weather") "Weather" else null }
            assertEquals(expected["actionTitle"].string, title, "$name: action title")
            assertEquals(expected["rule"], ButtonBindings.rule(binding), "$name: written back")
        }
    }

    /** Whether a frame has an accelerometer: the SPA's presets, read out of its file, and the board's own word. */
    @Test
    fun `accelerometer presets match the SPA`() {
        val source = RepoFixtures.text("frontend/src/utils/accelerometer.ts")
        val list = source.substringAfter("ACCELEROMETER_HARDWARE_PRESETS: readonly string[] = [").substringBefore("]")
        val presets = Regex("'([^']+)'").findAll(list).map { it.groupValues[1] }.toSet()
        assertTrue(presets.isNotEmpty())
        assertEquals(presets, Accelerometer.hardwarePresets)
        val preset = presets.first()
        assertTrue(Accelerometer.present(frameOf("embedded" to mapOf("hardwarePreset" to preset))))
        assertTrue(!Accelerometer.present(frameOf("hardware" to mapOf("hardwarePreset" to preset, "imu" to false))))
        assertTrue(!Accelerometer.present(frameOf("id" to 1)))
    }

    /** Whether a frame has a light of its own: the SPA's presets, read out of its file. */
    @Test
    fun `frontlight presets match the SPA`() {
        val source = RepoFixtures.text("frontend/src/utils/frontlight.ts")
        val list = source.substringAfter("FRONTLIGHT_HARDWARE_PRESETS: readonly string[] = [").substringBefore("]")
        val presets = Regex("'([^']+)'").findAll(list).map { it.groupValues[1] }.toSet()
        assertTrue(presets.isNotEmpty())
        assertEquals(presets, Frontlight.hardwarePresets)
        assertTrue(Frontlight.present(frameOf("embedded" to mapOf("hardwarePreset" to presets.first()))))
        assertTrue(!Frontlight.present(frameOf("id" to 1)))
    }
}
