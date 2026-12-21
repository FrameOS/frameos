package net.frameos.kit.contracts

import net.frameos.kit.core.get
import net.frameos.kit.core.strictBool
import net.frameos.kit.core.strictString
import net.frameos.kit.models.Frame

/**
 * Whether a frame has an accelerometer (docs/accelerometer.md): what offers
 * its motion gestures (a flick, a tilt, a shake, laid face down) in Button
 * actions. A port of frontend/src/utils/accelerometer.ts
 * `frameHasAccelerometer`: the board's hardware report (`imu`) when it has
 * sent one, else its preset (the boards FrameOS knows one on). The table is
 * pinned to the SPA's by AccelerometerTest, which reads that file.
 */
object Accelerometer {
    val hardwarePresets = setOf("seeed_reterminal_sticky", "waveshare_esp32_s3_touch_amoled_1_75", "waveshare_esp32_s3_touch_amoled_2_06", "espressif_esp_mosaico")

    fun present(frame: Frame): Boolean {
        frame.hardware["imu"].strictBool?.let { return it }
        val preset = listOf(
            frame.hardware["hardwarePreset"], frame["embedded"]["hardwarePreset"], frame.deviceConfig["hardwarePreset"],
        ).firstNotNullOfOrNull { it.strictString?.ifEmpty { null } }
        return preset in hardwarePresets
    }
}
