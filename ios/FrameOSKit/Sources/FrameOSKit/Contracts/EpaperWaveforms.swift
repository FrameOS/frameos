import Foundation

/// The experimental e-paper waveforms (docs/epaper-waveforms.md), read off
/// the generated table (Generated/EpaperWaveforms.gen.swift, from
/// docs/epaper-waveforms.json). A port of frontend/src/utils/epaperWaveform.ts:
/// which waveforms a frame's panel offers, and the credit a picked one says.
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
    public var stockEvery: Int
    public var warning: String
    public var credit: Credit

    /// The panel's own waveform, the one every frame has.
    public var isStock: Bool { code == 0 }

    /// "From <work> by <author> (<license>): <url>."
    public var creditLine: String {
        "From \(credit.work) by \(credit.author) (\(credit.license)): \(credit.url)."
    }
}

public enum EpaperWaveforms {
    struct Table: Decodable {
        var `default`: String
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

    /// The waveform of an id, the panel's own for one the table does not know.
    public static func waveform(_ id: String?) -> EpaperWaveform {
        all.first { $0.id == id } ?? all.first { $0.id == table.default } ?? all[0]
    }
}
