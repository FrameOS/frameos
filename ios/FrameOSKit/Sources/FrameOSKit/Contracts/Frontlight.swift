import Foundation

/// Whether a frame has a light of its own for its e-paper (docs/buttons.md
/// "The light"): what offers "Light on/off" in Button actions. A port of
/// frontend/src/utils/frontlight.ts `frameHasFrontlight`: the board's preset
/// (the boards FrameOS knows one on).
public enum Frontlight {
    public static let hardwarePresets: Set<String> = ["xteink_x4_pro"]

    public static func present(_ frame: Frame) -> Bool {
        let preset = [frame.hardware["hardwarePreset"], frame["embedded"]?["hardwarePreset"],
                      frame.deviceConfig["hardwarePreset"]]
            .compactMap { $0?.stringValueIfString }.first { !$0.isEmpty } ?? ""
        return hardwarePresets.contains(preset)
    }
}
