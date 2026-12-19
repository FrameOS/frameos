import Foundation

/// The frame's "Button actions" (docs/events.md "Event map"): the rows the
/// section shows (one press of one button, or one swipe in from an edge,
/// and its action), read from and written to the frame's `event_map` rules.
/// A port of frontend/src/utils/frameEventMap.ts (bindingRule,
/// bindingOfRule, the titles), pinned to it by docs/button-map-fixtures.json.
/// Rules the section did not write are kept as they are.
public struct ButtonBinding: Hashable, Sendable, Identifiable {
    public enum Gesture: Hashable, Sendable {
        /// A press of a button: its label and `press` / `doublePress` / `triplePress` / `longPress`.
        case button(label: String, action: String)
        /// A swipe in from an edge of a touch screen: left, right, top, bottom.
        case edge(String)
        /// A press of whichever key plays a role (docs/buttons.md): the arrows
        /// held, which turn with the frame, and Back, which two keys held
        /// together are on a board with no Back key.
        case role(role: String, action: String)
        /// A motion of a frame with an accelerometer (docs/accelerometer.md):
        /// `flick` or `tilt` with its direction, `orientation` with its
        /// position, `shake` with none.
        case motion(event: String, value: String?)
    }

    public var gesture: Gesture
    /// nextScene, prevScene, back, forward, showScene, sceneSwitcher,
    /// home, sceneSettings, frameSettings, render, turnOn, turnOff, toggleScreen,
    /// toggleLight, screenLock, voiceChat, volumeUp, volumeDown, setVolume,
    /// toggleMute.
    public var kind: String
    /// For `showScene` alone.
    public var sceneId: String?
    /// For `showScene` alone: the values of that scene's public fields the
    /// press shows it with (`setCurrentScene`'s `state`); empty, the scene as it is.
    public var state: [String: JSONValue]
    /// For `screenLock` alone: where the keys that unlock sit on the panel
    /// unrotated (the payload's `keys`, docs/buttons.md "The screen lock"),
    /// kept as a preset's rule has them; nil, no marks.
    public var keys: [JSONValue]?
    /// For `screenLock` alone: the scene a locked screen shows in place of
    /// the one it was locked on, faded (the payload's `scene`: a scene of
    /// the frame, by id); nil, the scene underneath.
    public var lockScene: String?
    /// For `screenLock` alone: when the marks beside the keys that unlock
    /// show (the payload's `icons`, one of `ButtonBindings.lockIcons`); nil,
    /// always.
    public var icons: String?
    /// For `setVolume` alone: the volume the press sets, 0...100 (the
    /// payload's `volume`, docs/audio.md "Commands").
    public var volume: Int?

    public let id = UUID()

    public init(gesture: Gesture, kind: String, sceneId: String? = nil, state: [String: JSONValue] = [:],
                keys: [JSONValue]? = nil, lockScene: String? = nil, icons: String? = nil, volume: Int? = nil)
    {
        self.gesture = gesture
        self.kind = kind
        self.sceneId = sceneId
        self.state = state
        self.keys = keys
        self.lockScene = lockScene
        self.icons = icons
        self.volume = volume
    }

    public static func == (lhs: ButtonBinding, rhs: ButtonBinding) -> Bool {
        lhs.gesture == rhs.gesture && lhs.kind == rhs.kind && lhs.sceneId == rhs.sceneId && lhs.state == rhs.state
            && lhs.keys == rhs.keys && lhs.lockScene == rhs.lockScene && lhs.icons == rhs.icons && lhs.volume == rhs.volume
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(gesture)
        hasher.combine(kind)
        hasher.combine(sceneId)
        hasher.combine(state)
        hasher.combine(keys)
        hasher.combine(lockScene)
        hasher.combine(icons)
        hasher.combine(volume)
    }
}

public enum ButtonBindings {
    public static let actionTitles: [String: String] = [
        "nextScene": "Next scene", "prevScene": "Previous scene", "back": "Back", "forward": "Forward",
        "showScene": "Show scene", "sceneSwitcher": "Scene switcher", "sceneSettings": "Scene settings",
        "home": "Scene switcher (stays open)",
        "frameSettings": "Frame settings", "render": "Refresh", "turnOn": "Display on", "turnOff": "Display off",
        "toggleScreen": "Display on/off", "toggleLight": "Light on/off", "screenLock": "Screen lock", "voiceChat": "Voice chat",
        "volumeUp": "Volume up", "volumeDown": "Volume down", "setVolume": "Set volume", "toggleMute": "Mute on/off",
    ]

    /// The scene-less actions offered (voice chat only where there is a
    /// microphone, the light only where there is one: Frontlight.present).
    public static let actionKinds = ["nextScene", "prevScene", "back", "forward", "sceneSwitcher", "home", "sceneSettings",
                                     "frameSettings", "render", "turnOn", "turnOff", "toggleScreen", "screenLock"]

    /// The volume commands (docs/audio.md "Commands"), offered where the
    /// frame makes sounds (FrameSound.present) on a FrameOS that takes them.
    public static let soundActionKinds = ["volumeUp", "volumeDown", "setVolume", "toggleMute"]

    static let sceneLessEmits: Set<String> = ["back", "forward", "sceneSwitcher", "sceneSettings", "render", "turnOn",
                                              "turnOff", "toggleScreen", "toggleLight", "voiceChat", "volumeUp",
                                              "volumeDown", "toggleMute"]

    /// The first FrameOS that takes the volume commands from its map (the
    /// events contract's `volumeUp.since`; the SPA's volumeActionsMinVersion).
    public static let volumeActionsMinVersion = "2026.12.7"

    /// The volume a new Set volume row sets (the SPA's defaultSetVolume).
    public static let defaultSetVolume = 50

    /// The SPA's frameSupportsVolumeActions.
    public static func supportsVolumeActions(_ frame: Frame, cloud: Bool) -> Bool {
        if !cloud && (frame.frameosVersion ?? "").trimmingCharacters(in: .whitespaces).isEmpty { return true }
        return CloudSettingsContract.supports(from: volumeActionsMinVersion, frameosVersion: frame.frameosVersion)
    }

    /// The first FrameOS that makes a `triplePress` (the events contract's
    /// `buttons.triplePressSince`; the SPA's triplePressMinVersion). The same
    /// release lets an ESP32 keep twelve rules of its map where it kept eight.
    public static let triplePressMinVersion = "2026.11.15"

    /// The SPA's frameSupportsTriplePress: a backend frame that reported no
    /// version gets the runtime with its next deploy.
    public static func supportsTriplePress(_ frame: Frame, cloud: Bool) -> Bool {
        if !cloud && (frame.frameosVersion ?? "").trimmingCharacters(in: .whitespaces).isEmpty { return true }
        return CloudSettingsContract.supports(from: triplePressMinVersion, frameosVersion: frame.frameosVersion)
    }

    /// The contract's `scenes.lockIcons` (the SPA's lockIconsChoices): when a
    /// locked screen shows its marks. The first is what a rule without one
    /// means.
    public static let lockIcons = ["always", "touch", "never"]

    /// The first FrameOS whose locked screen sleeps, shows a lock screen
    /// scene and reads when its marks show (the events contract's
    /// `scenes.lockSleepsSince`; the SPA's lockScreenLookMinVersion). An
    /// older one takes the rule and ignores both.
    public static let lockScreenLookMinVersion = "2026.12.6"

    /// The SPA's frameSupportsLockScreenLook.
    public static func supportsLockScreenLook(_ frame: Frame, cloud: Bool) -> Bool {
        if !cloud && (frame.frameosVersion ?? "").trimmingCharacters(in: .whitespaces).isEmpty { return true }
        return CloudSettingsContract.supports(from: lockScreenLookMinVersion, frameosVersion: frame.frameosVersion)
    }

    /// The contract's `screenEdges` (docs/events-contract.json).
    public static let screenEdges = ["left", "right", "top", "bottom"]

    /// The contract's `gestures.directions` and `motion.positions`: a flick's
    /// and a tilt's direction, an orientation's position (the SPA's
    /// motionDirections / motionPositions).
    public static let motionDirections = ["left", "right", "up", "down"]
    public static let motionPositions = ["upright", "turnedLeft", "turnedRight", "upsideDown", "faceUp", "faceDown"]
    static let motionDirectionTitles = ["left": "to the left", "right": "to the right", "up": "up", "down": "down"]
    static let motionPositionTitles = [
        "upright": "Stood upright", "turnedLeft": "Turned onto its left side", "turnedRight": "Turned onto its right side",
        "upsideDown": "Turned upside down", "faceUp": "Laid face up", "faceDown": "Laid face down",
    ]

    /// A motion the rows write: a known event with its one known value (the SPA's motionGesture).
    public static func motionGesture(event: String, value: String?) -> ButtonBinding.Gesture? {
        if event == "flick" || event == "tilt", let value, motionDirections.contains(value) {
            return .motion(event: event, value: value)
        }
        if event == "orientation", let value, motionPositions.contains(value) {
            return .motion(event: event, value: value)
        }
        return event == "shake" && value == nil ? .motion(event: event, value: nil) : nil
    }

    /// Every motion a frame with an accelerometer offers as a row (the SPA's motionGestures).
    public static func motionGestures() -> [ButtonBinding.Gesture] {
        motionDirections.map { .motion(event: "flick", value: $0) } + motionDirections.map { .motion(event: "tilt", value: $0) }
            + [.motion(event: "shake", value: nil)] + motionPositions.map { .motion(event: "orientation", value: $0) }
    }

    static func motionTitle(event: String, value: String?) -> String {
        let value = value ?? ""
        switch event {
        case "flick": return "Flick \(motionDirectionTitles[value] ?? value)"
        case "tilt": return "Tilt \(motionDirectionTitles[value] ?? value) and hold"
        case "shake": return "Shake"
        default: return motionPositionTitles[value] ?? "Turned \(value)"
        }
    }

    static let pressTitles = [
        "press": "press", "doublePress": "double press", "triplePress": "triple press", "longPress": "long press",
    ]
    static let edgeTitles = ["left": "Swipe in from the left", "right": "Swipe in from the right",
                             "top": "Swipe down from the top", "bottom": "Swipe up from the bottom"]

    /// What people call a key whose label on the wire is something else: the
    /// reTerminal Sticky's `AI` is the Action key (the SPA's keyTitle).
    static let keyTitles = ["AI": "Action"]

    static let roleTitles = ["next": "Next key", "prev": "Previous key",
                             "back": "Back key (two keys together where there is none)", "primary": "Action key",
                             "menu": "Home key", "screen": "Screen key"]

    /// Two keys held together ("AI+UP", docs/buttons.md) are each named: "Action + UP".
    public static func keyTitle(_ label: String) -> String {
        if label.contains("+") {
            return label.split(separator: "+", omittingEmptySubsequences: false).map { part in
                let key = part.trimmingCharacters(in: .whitespaces)
                return keyTitles[key.uppercased()] ?? key
            }.joined(separator: " + ")
        }
        return keyTitles[label.trimmingCharacters(in: .whitespaces).uppercased()] ?? label
    }

    public static func gestureTitle(_ gesture: ButtonBinding.Gesture) -> String {
        switch gesture {
        case .button(let label, let action): return "\(keyTitle(label)) · \(pressTitles[action] ?? action)"
        case .edge(let edge): return edgeTitles[edge] ?? "Swipe from \(edge)"
        case .role(let role, let action): return "\(roleTitles[role] ?? "\(role) key") · \(pressTitles[action] ?? action)"
        case .motion(let event, let value): return motionTitle(event: event, value: value)
        }
    }

    public static func actionTitle(_ binding: ButtonBinding, sceneName: (String) -> String? = { _ in nil }) -> String {
        // A Screen lock with its lock screen scene, as a Show scene names its scene.
        if binding.kind == "screenLock", let scene = binding.lockScene, !scene.isEmpty {
            return "Screen lock: \(sceneName(scene) ?? scene)"
        }
        if binding.kind == "setVolume", let volume = binding.volume { return "Set volume: \(volume)%" }
        guard binding.kind == "showScene" else { return actionTitles[binding.kind] ?? binding.kind }
        let id = binding.sceneId ?? ""
        let settings = binding.state.count
        let suffix = settings == 0 ? "" : settings == 1 ? " (1 setting)" : " (\(settings) settings)"
        return "Show scene: \(sceneName(id) ?? (id.isEmpty ? "?" : id))\(suffix)"
    }

    /// The rule the section writes for one binding (the SPA's bindingRule).
    public static func rule(_ binding: ButtonBinding) -> JSONValue {
        let event: JSONValue
        let match: JSONValue?
        switch binding.gesture {
        case .button(let label, let action):
            event = "button"
            match = ["label": .string(label), "action": .string(action)]
        case .edge(let edge):
            event = "edgeSwipe"
            match = ["edge": .string(edge)]
        case .role(let role, let action):
            event = "button"
            match = ["role": .string(role), "action": .string(action)]
        case .motion(let name, let value):
            // A shake matches any shake: the rule has no `match`.
            event = .string(name)
            let key = name == "orientation" ? "position" : "direction"
            match = value.map { v -> JSONValue in .object([key: .string(v)]) }
        }
        var rule: [String: JSONValue] = ["event": event]
        if let match { rule["match"] = match }
        switch binding.kind {
        case "nextScene":
            rule["emit"] = "setCurrentScene"
            rule["as"] = ["direction": "next"]
        case "prevScene":
            rule["emit"] = "setCurrentScene"
            rule["as"] = ["direction": "prev"]
        case "showScene":
            var values: [String: JSONValue] = ["sceneId": .string(binding.sceneId ?? "")]
            if !binding.state.isEmpty { values["state"] = .object(binding.state) }
            rule["emit"] = "setCurrentScene"
            rule["as"] = .object(values)
        case "screenLock":
            var values: [String: JSONValue] = [:]
            if let keys = binding.keys { values["keys"] = .array(keys) }
            if let scene = binding.lockScene, !scene.isEmpty { values["scene"] = .string(scene) }
            if let icons = binding.icons, !icons.isEmpty { values["icons"] = .string(icons) }
            rule["emit"] = "screenLock"
            rule["as"] = .object(values)
        case "setVolume":
            rule["emit"] = "setVolume"
            rule["as"] = ["volume": .number(Double(binding.volume ?? defaultSetVolume))]
        case "frameSettings":
            // The frame page, its first row the current scene's settings.
            rule["emit"] = "sceneSettings"
            rule["as"] = ["page": "frame"]
        case "home":
            // The scene switcher from anywhere, and once it shows nothing more.
            rule["emit"] = "sceneSwitcher"
            rule["as"] = ["stay": true]
        default:
            rule["emit"] = .string(binding.kind)
            rule["as"] = [:]
        }
        return .object(rule)
    }

    /// The binding a rule means, when it is one the section writes (the SPA's bindingOfRule).
    public static func binding(of rule: JSONValue) -> ButtonBinding? {
        let match = rule["match"]?.objectValue ?? [:]
        let gesture: ButtonBinding.Gesture
        if rule["event"]?.stringValueIfString == "button", let label = match["label"]?.stringValueIfString,
           let action = match["action"]?.stringValueIfString, match.count == 2
        {
            gesture = .button(label: label, action: action)
        } else if rule["event"]?.stringValueIfString == "button", let role = match["role"]?.stringValueIfString,
                  let action = match["action"]?.stringValueIfString, match.count == 2
        {
            gesture = .role(role: role, action: action)
        } else if rule["event"]?.stringValueIfString == "edgeSwipe", let edge = match["edge"]?.stringValueIfString,
                  screenEdges.contains(edge), match.count == 1
        {
            gesture = .edge(edge)
        } else if let event = rule["event"]?.stringValueIfString,
                  let motion = motionGesture(event: event, match: match)
        {
            gesture = motion
        } else {
            return nil
        }
        guard let emit = rule["emit"]?.stringValueIfString, !emit.isEmpty else { return nil }
        let asValues = rule["as"]?.objectValue ?? [:]
        if emit == "setCurrentScene" {
            if asValues.count == 1, let direction = asValues["direction"]?.stringValueIfString, direction == "next" || direction == "prev" {
                return ButtonBinding(gesture: gesture, kind: direction == "next" ? "nextScene" : "prevScene")
            }
            // A scene by id, and the values of its public fields the press
            // shows it with (`state`, an object; an empty one is no settings).
            if let sceneId = asValues["sceneId"]?.stringValueIfString, !sceneId.isEmpty,
               asValues.keys.allSatisfy({ $0 == "sceneId" || $0 == "state" })
            {
                if let state = asValues["state"] {
                    guard let settings = state.objectValue else { return nil }
                    return ButtonBinding(gesture: gesture, kind: "showScene", sceneId: sceneId, state: settings)
                }
                return ButtonBinding(gesture: gesture, kind: "showScene", sceneId: sceneId)
            }
            return nil
        }
        if emit == "sceneSettings", asValues.count == 1, asValues["page"]?.stringValueIfString == "frame" {
            return ButtonBinding(gesture: gesture, kind: "frameSettings")
        }
        if emit == "sceneSwitcher", asValues.count == 1, asValues["stay"] == .bool(true) {
            return ButtonBinding(gesture: gesture, kind: "home")
        }
        // A volume to set, a whole percent 0...100; with a mute or a step
        // beside it, it is the owner's own rule.
        if emit == "setVolume", asValues.count == 1, case .number(let volume)? = asValues["volume"],
           volume == volume.rounded(), volume >= 0, volume <= 100
        {
            return ButtonBinding(gesture: gesture, kind: emit, volume: Int(volume))
        }
        if sceneLessEmits.contains(emit) && asValues.isEmpty {
            return ButtonBinding(gesture: gesture, kind: emit)
        }
        // The screen lock, with where its keys sit when the rule says (a
        // preset's), its lock screen scene and when its marks show.
        if emit == "screenLock" && asValues.keys.allSatisfy({ $0 == "keys" || $0 == "scene" || $0 == "icons" }) {
            var row = ButtonBinding(gesture: gesture, kind: emit)
            if let keys = asValues["keys"] {
                guard case .array(let places) = keys else { return nil }
                row.keys = places
            }
            if let scene = asValues["scene"] {
                guard let id = scene.stringValueIfString, !id.isEmpty else { return nil }
                row.lockScene = id
            }
            if let icons = asValues["icons"] {
                guard let when = icons.stringValueIfString, lockIcons.contains(when) else { return nil }
                row.icons = when
            }
            return row
        }
        return nil
    }

    /// The motion a rule's event and match say (the SPA's motionGestureOfRule).
    static func motionGesture(event: String, match: [String: JSONValue]) -> ButtonBinding.Gesture? {
        if event == "shake" { return match.isEmpty ? .motion(event: event, value: nil) : nil }
        guard match.count == 1, let value = match[event == "orientation" ? "position" : "direction"]?.stringValueIfString
        else { return nil }
        return motionGesture(event: event, value: value)
    }

    /// The section's rows, and every rule it keeps as it is (the SPA's frameBindings).
    public static func split(_ rules: [JSONValue]) -> (bindings: [ButtonBinding], others: [JSONValue]) {
        var bindings: [ButtonBinding] = []
        var others: [JSONValue] = []
        for rule in rules {
            if let binding = binding(of: rule) { bindings.append(binding) } else { others.append(rule) }
        }
        return (bindings, others)
    }

    /// The rows first, then the rules kept as they were (the SPA's frameEventMapRules).
    public static func rules(_ bindings: [ButtonBinding], others: [JSONValue]) -> [JSONValue] {
        bindings.map(rule) + others
    }

    /// A human line for a rule the section did not write.
    public static func describe(_ rule: JSONValue) -> String {
        let match = (rule["match"]?.objectValue ?? [:]).sorted { $0.key < $1.key }
            .map { "\($0.key) \($0.value.stringValue ?? $0.value.jsonString())" }.joined(separator: ", ")
        let event = rule["event"]?.stringValue ?? "?"
        let trigger = match.isEmpty ? event : "\(event) (\(match))"
        if let emit = rule["emit"]?.stringValue { return "\(trigger) → \(emit)" }
        return "\(trigger) → rewritten"
    }
}
