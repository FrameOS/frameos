import Foundation

/// The experimental e-paper waveforms (docs/epaper-waveforms.md), read off
/// the generated table (Generated/EpaperWaveforms.gen.swift, from
/// docs/epaper-waveforms.json). A port of frontend/src/utils/epaperWaveform.ts:
/// which waveforms a frame's panel offers, and the credit a picked one says.
/// A picked one has options (docs/epaper-waveforms.md "Options"), kept as
/// text, `name=value` pairs a space apart: the frame alone reads that text,
/// so nothing here parses it.
public struct EpaperWaveform: Decodable, Sendable, Equatable, Identifiable {
    public struct Credit: Decodable, Sendable, Equatable {
        public var work: String
        public var author: String
        /// The author's GitHub.
        public var authorUrl: String
        public var url: String
        public var license: String
    }

    public var id: String
    public var code: Int
    public var title: String
    public var summary: String
    public var panels: [String]
    /// The panels that run it where nobody chose a waveform.
    public var defaultPanels: [String]
    public var stockEvery: Int
    /// The options this waveform has, each with its own value.
    public var options: [String: Int]
    /// The same as a frame keeps them: what the options field shows while nothing is set.
    public var optionsText: String
    public var warning: String
    public var credit: Credit

    /// The panel's own waveform, the one every frame has.
    public var isStock: Bool { code == 0 }

    /// "From <work> by <author> (<license>): <url>."
    public var creditLine: String {
        "From \(credit.work) by \(credit.author) (\(credit.license)): \(credit.url)."
    }
}

/// One option of the experimental waveforms: its name in the options text,
/// what it is, and the least and most a frame takes for it.
public struct EpaperWaveformOption: Decodable, Sendable, Equatable, Identifiable {
    public var name: String
    public var title: String
    public var unit: String
    public var summary: String
    public var min: Int
    public var max: Int

    public var id: String { name }

    /// "<name>: <title>, <min> to <max> <unit>. <summary>"
    public var helpLine: String { "\(name): \(title), \(min) to \(max) \(unit). \(summary)" }
}

public enum EpaperWaveforms {
    struct Table: Decodable {
        var `default`: String
        var risk: String
        var optionsMax: Int
        var options: [EpaperWaveformOption]
        var waveforms: [EpaperWaveform]
    }

    static let table: Table = {
        do {
            return try JSONDecoder().decode(Table.self, from: Data(EpaperWaveformsSource.json.utf8))
        } catch {
            fatalError("Generated/EpaperWaveforms.gen.swift does not decode: \(error)")
        }
    }()

    public static var all: [EpaperWaveform] { table.waveforms }

    /// What every place that offers a waveform says of all but the panel's own.
    public static var risk: String { table.risk }

    /// The most characters the options text holds.
    public static var optionsMax: Int { table.optionsMax }

    /// Every option there is, in the table's order.
    public static var options: [EpaperWaveformOption] { table.options }

    /// The options a waveform has, in the table's order.
    public static func options(of wave: EpaperWaveform) -> [EpaperWaveformOption] {
        table.options.filter { wave.options[$0.name] != nil }
    }

    /// The help under the options field: a line for each option the waveform has.
    public static func optionsHelp(of wave: EpaperWaveform) -> String {
        options(of: wave).map(\.helpLine).joined(separator: "\n")
    }

    /// The options while they are typed: any text, held to `optionsMax` characters.
    public static func optionsInput(_ typed: String) -> String {
        String(typed.prefix(optionsMax))
    }

    /// The options as they are kept and sent: trimmed and held to
    /// `optionsMax` characters, "" for the waveform's own values.
    public static func optionsText(_ text: String?) -> String {
        let trimmed = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return optionsInput(trimmed).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The driver's name from a frame's `device` ("waveshare.EPD_4in26") or an ESP32's panel.
    public static func panel(ofDevice device: String?) -> String {
        let name = device ?? ""
        guard let dot = name.lastIndex(of: ".") else { return name }
        return String(name[name.index(after: dot)...])
    }

    /// The waveforms a panel offers, its own first: a Pi's `device` and an
    /// ESP32's reported `panel` are both tried.
    public static func offered(by names: [String?]) -> [EpaperWaveform] {
        let panels = Set(names.map(panel(ofDevice:)).filter { !$0.isEmpty })
        return all.filter { $0.isStock || $0.panels.contains(where: panels.contains) }
    }

    /// The waveform a panel runs where nobody chose one, its own on most.
    public static func defaultWaveform(for names: [String?]) -> EpaperWaveform {
        let panels = Set(names.map(panel(ofDevice:)))
        return all.first { $0.defaultPanels.contains(where: panels.contains) } ?? waveform(nil)
    }

    /// The waveform of an id, the panel's own for one the table does not know.
    public static func waveform(_ id: String?) -> EpaperWaveform {
        all.first { $0.id == id } ?? all.first { $0.id == table.default } ?? all[0]
    }
}
