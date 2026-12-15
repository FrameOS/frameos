package net.frameos.kit.contracts

import net.frameos.kit.core.get
import net.frameos.kit.core.strictString
import net.frameos.kit.models.Frame

/**
 * Whether a frame has a light of its own for its e-paper (docs/buttons.md
 * "The light"): what offers "Light on/off" in Button actions. A port of
 * frontend/src/utils/frontlight.ts `frameHasFrontlight`: the board's preset
 * (the boards FrameOS knows one on). The table is pinned to the SPA's by
 * ButtonBindingsTest, which reads that file.
 */
object Frontlight {
    val hardwarePresets = setOf("xteink_x4_pro")

    fun present(frame: Frame): Boolean {
        val preset = listOf(
            frame.hardware["hardwarePreset"], frame["embedded"]["hardwarePreset"], frame.deviceConfig["hardwarePreset"],
        ).firstNotNullOfOrNull { it.strictString?.ifEmpty { null } }
        return preset in hardwarePresets
    }
}
