import Foundation
import Testing
@testable import FrameOSKit

/// The experimental e-paper waveforms (docs/epaper-waveforms.md): the
/// generated table decodes, matches the source JSON, and a panel offers only
/// the waveforms written for it (the SPA's utils/epaperWaveform.ts). A picked
/// one's options are text the frame alone reads: kept beside the waveform,
/// trimmed and held to their length.
@Suite struct EpaperWaveformTests {
    /// The first experimental one.
    var wave: EpaperWaveform { EpaperWaveforms.all.first { !$0.isStock }! }

    func service(_ kind: PlaneKind) -> FrameOSService {
        let account = kind == .cloud
            ? Account(kind: .cloud, baseURL: Account.defaultCloudURL, email: "")
            : Account(kind: .backend, baseURL: URL(string: "http://b")!, email: "", projectId: 1)
        return FrameOSService(client: APIClient(account: account, credentials: AccountCredentials()))
    }

    @Test func theTableIsTheDocs() throws {
        let doc = try JSONSerialization.jsonObject(with: RepoFixtures.data("docs/epaper-waveforms.json")) as? [String: Any]
        let waves = try #require(doc?["waveforms"] as? [[String: Any]])
        #expect(waves.map { $0["id"] as? String } == EpaperWaveforms.all.map(\.id))
        #expect(EpaperWaveforms.all.first?.isStock == true)
    }

    @Test func aPanelOffersWhatIsWrittenForIt() {
        let wave = EpaperWaveforms.all.first { !$0.isStock }!
        let panel = wave.panels[0]
        let offered = EpaperWaveforms.offered(by: ["waveshare.\(panel)", nil])
        #expect(offered.first?.isStock == true)
        #expect(offered.contains(wave))
        #expect(EpaperWaveforms.offered(by: ["waveshare.EPD_none", "framebuffer"]).map(\.id) == ["stock"])
        #expect(EpaperWaveforms.offered(by: [nil, panel]).contains(wave))
    }

    @Test func anUnknownIdIsTheStockOne() {
        #expect(EpaperWaveforms.waveform("nonsense").isStock)
        #expect(EpaperWaveforms.waveform(nil).isStock)
        let wave = EpaperWaveforms.all.first { !$0.isStock }!
        #expect(EpaperWaveforms.waveform(wave.id) == wave)
        #expect(wave.creditLine.contains(wave.credit.url))
        #expect(wave.creditLine.contains(wave.credit.license))
        #expect(wave.credit.authorUrl.hasPrefix("https://github.com/"))
    }

    @Test func aPanelWithADefaultOfItsOwnRunsItUntilSomebodyChooses() {
        #expect(EpaperWaveforms.defaultWaveform(for: ["waveshare.EPD_3in97_SSD2677", nil]).id == "grey-partial")
        #expect(EpaperWaveforms.defaultWaveform(for: ["waveshare.EPD_3in97", nil]).isStock)
        let device = JSONValue.string("waveshare.EPD_3in97_SSD2677")
        let unset = Frame(raw: ["id": 1, "device": device])
        let stock = Frame(raw: ["id": 1, "device": device, "device_config": ["epaperWaveform": "stock"]])
        #expect(service(.backend).epaperWaveform(unset) == "grey-partial")
        #expect(service(.backend).epaperWaveform(stock) == "stock")
        #expect(service(.cloud).epaperWaveform(unset) == "stock")
    }

    @Test func theTableHasTheRiskAndTheOptions() throws {
        let doc = try RepoFixtures.json("docs/epaper-waveforms.json")
        #expect(EpaperWaveforms.risk == doc["risk"]?.stringValue)
        #expect(!EpaperWaveforms.risk.isEmpty)
        let names = try #require(doc["options"]?.arrayValue).compactMap { $0["name"]?.stringValue }
        #expect(!names.isEmpty && EpaperWaveforms.options.map { $0.name } == names)
        #expect(EpaperWaveforms.options.allSatisfy { $0.min <= $0.max && !$0.title.isEmpty && !$0.summary.isEmpty })
        // As long as the contract lets the setting be.
        let rule = try RepoFixtures.json("docs/cloud-frames-contract.json")["settings"]?["epaper_waveform_options"]?["rule"]
        #expect(EpaperWaveforms.optionsMax == rule?["maxLen"]?.intValue)

        let sources = try #require(doc["waveforms"]?.arrayValue)
        for source in sources {
            let each = EpaperWaveforms.waveform(source["id"]?.stringValue)
            let own = EpaperWaveforms.options(of: each)
            let written = (source["options"]?.objectValue ?? [:]).compactMapValues { $0.intValue }
            #expect(each.options == written, "\(each.id)")
            // The options it has, in the table's order, each within its bounds.
            #expect(own == EpaperWaveforms.options.filter { each.options[$0.name] != nil }, "\(each.id)")
            #expect(own.allSatisfy { ($0.min...$0.max).contains(each.options[$0.name] ?? Int.min) }, "\(each.id)")
            // As text: what the options field shows while nothing is set.
            #expect(own.allSatisfy { each.optionsText.contains("\($0.name)=\(each.options[$0.name] ?? 0)") }, "\(each.id)")
            #expect(EpaperWaveforms.optionsText(each.optionsText) == each.optionsText, "\(each.id)")
            #expect(each.optionsText.isEmpty == each.isStock, "\(each.id)")
            // The help: a line for each, with its name, its range and what it does.
            let help = EpaperWaveforms.optionsHelp(of: each)
            #expect(help.split(separator: "\n").map { String($0) } == own.map { $0.helpLine }, "\(each.id)")
            #expect(own.allSatisfy { $0.helpLine.hasPrefix("\($0.name): \($0.title), \($0.min) to \($0.max) \($0.unit). ") }, "\(each.id)")
        }
        #expect(!EpaperWaveforms.options(of: wave).isEmpty)
    }

    @Test func theOptionsAreTextTheFrameReads() {
        #expect(EpaperWaveforms.optionsText(nil) == "")
        #expect(EpaperWaveforms.optionsText("  \n") == "")
        #expect(EpaperWaveforms.optionsText("  stock_every=100 stock_quiet_ms=1000 \n") == "stock_every=100 stock_quiet_ms=1000")
        // Nothing is parsed or checked here: a name the frame does not know is its to pass over.
        #expect(EpaperWaveforms.optionsText("nonsense=1, x") == "nonsense=1, x")
        #expect(EpaperWaveforms.optionsText(String(repeating: "x", count: 200)).count == EpaperWaveforms.optionsMax)
        #expect(EpaperWaveforms.optionsText("a=1" + String(repeating: " ", count: 200) + "b=2") == "a=1")
        // While it is typed only the length is held: a space before the next pair stays.
        #expect(EpaperWaveforms.optionsInput("a=1 ") == "a=1 ")
        #expect(EpaperWaveforms.optionsInput(String(repeating: " ", count: 200)).count == EpaperWaveforms.optionsMax)
    }

    @Test func theSettingsOfferItWhereThePanelDoes() throws {
        let panel = wave.panels[0]
        let device = JSONValue.string("waveshare.\(panel)")
        let id = JSONValue.string(wave.id)
        let backend = service(.backend)
        #expect(backend.epaperWaveformChoice(Frame(raw: ["device": "waveshare.EPD_none"])) == nil)
        let pi = Frame(raw: ["device": device, "device_config": ["epaperWaveform": id]])
        let choice = try #require(backend.epaperWaveformChoice(pi))
        #expect(backend.epaperWaveform(pi) == wave.id)
        #expect(choice.appliedNote.contains("next deploy"))
        // A picked one says its warning and whose work it is; stock says what the field is.
        #expect(choice.text(for: wave.id).contains(wave.warning) && choice.text(for: wave.id).contains(wave.creditLine))
        #expect(choice.text(for: "stock").hasPrefix(EpaperWaveformChoice.explanation))

        // The cloud: by the panel the board reports, gated on its firmware.
        let cloud = service(.cloud)
        let since = try #require(CloudSettingsContract.shared.since("epaper_waveform", profile: "esp32"))
        let board: JSONValue = ["platform": "esp32-s3", "panel": .string(panel), "epaperWaveform": id]
        let old = Frame(raw: ["mode": "embedded", "frameos_version": "2026.12.0", "hardware": board])
        let oldChoice = try #require(cloud.epaperWaveformChoice(old))
        #expect(oldChoice.disabledReason?.contains(since) == true)
        let new = Frame(raw: ["mode": "embedded", "frameos_version": .string(since), "hardware": board])
        let newChoice = try #require(cloud.epaperWaveformChoice(new))
        #expect(newChoice.disabledReason == nil)
        #expect(cloud.epaperWaveform(new) == wave.id)
        #expect(cloud.epaperWaveform(Frame(raw: ["hardware": ["epaperWaveform": "nonsense"]])) == "stock")
        #expect(cloud.epaperWaveformChoice(Frame(raw: ["device": device, "hardware": ["platform": "virtual"]])) == nil)
    }

    @Test func aBackendKeepsTheOptionsBesideTheWaveform() {
        let backend = service(.backend)
        let device = JSONValue.string("waveshare.\(wave.panels[0])")
        let id = JSONValue.string(wave.id)
        let pi = Frame(raw: ["device": device, "device_config": [
            "epaperWaveform": id, "epaperWaveformOptions": " stock_every=100 ", "other": 1,
        ]])
        #expect(backend.epaperWaveformOptions(pi) == "stock_every=100")
        // What a USB provisioning wrote, and a frame nothing was set on.
        let provisioned = Frame(raw: ["device_config": ["epaperWaveform": id, "epaper_waveform_options": "stock_every=50"]])
        #expect(backend.epaperWaveformOptions(provisioned) == "stock_every=50")
        #expect(backend.epaperWaveformOptions(Frame(raw: ["device": device])) == "")
        #expect(backend.epaperWaveformOptions(Frame(raw: ["device_config": ["epaperWaveformOptions": 7]])) == "")

        // Saved into device_config, trimmed, in the save the waveform goes in.
        let saved: [String: JSONValue] = ["device_config": [
            "epaperWaveform": id, "epaperWaveformOptions": "stock_every=20", "other": 1,
        ]]
        #expect(backend.settingsBody(pi, ["epaper_waveform_options": "  stock_every=20 "]) == saved)
        let both: [String: JSONValue] = ["rotate": 90, "device_config": ["epaperWaveform": id, "epaperWaveformOptions": ""]]
        #expect(backend.settingsBody(provisioned, ["rotate": 90, "epaper_waveform": id, "epaper_waveform_options": ""]) == both)
        // The panel's own waveform has none: what is stored stays as it is.
        let stock: [String: JSONValue] = ["device_config": [
            "epaperWaveform": "stock", "epaperWaveformOptions": " stock_every=100 ", "other": 1,
        ]]
        #expect(backend.settingsBody(pi, ["epaper_waveform": "stock", "epaper_waveform_options": "stock_every=20"]) == stock)
        #expect(backend.settingsBody(Frame(raw: ["device": device]), ["epaper_waveform_options": "stock_every=20"]) == nil)
    }

    @Test func theCloudKeepsTheOptionsBesideTheWaveform() throws {
        let cloud = service(.cloud)
        let contract = CloudSettingsContract.shared
        // They came with the waveform: where the frame takes one it takes the other.
        for profile in ["esp32", "linux"] {
            let since = try #require(contract.since("epaper_waveform", profile: profile))
            #expect(contract.since("epaper_waveform_options", profile: profile) == since)
        }
        let id = JSONValue.string(wave.id)
        let reported: JSONValue = ["platform": "esp32-s3", "epaperWaveform": id, "epaperWaveformOptions": "stock_every=50"]
        let board = Frame(raw: ["id": "f", "mode": "embedded", "hardware": reported])
        // The owner's setting, else what the frame reports; one set to nothing is set.
        #expect(cloud.epaperWaveformOptions(board) == "stock_every=50")
        let set = Frame(raw: ["epaper_waveform_options": " stock_every=100", "hardware": reported])
        #expect(cloud.epaperWaveformOptions(set) == "stock_every=100")
        #expect(cloud.epaperWaveformOptions(Frame(raw: ["epaper_waveform_options": "", "hardware": reported])) == "")
        #expect(cloud.epaperWaveformOptions(Frame(raw: ["id": "f"])) == "")

        let saved: [String: JSONValue] = ["settings": ["epaper_waveform_options": "stock_every=20"]]
        #expect(cloud.settingsBody(board, ["epaper_waveform_options": " stock_every=20\n"]) == saved)
        let long: [String: JSONValue] = [
            "epaper_waveform": id, "epaper_waveform_options": .string(String(repeating: "x", count: 200)),
        ]
        let held: [String: JSONValue] = ["settings": [
            "epaper_waveform": id, "epaper_waveform_options": .string(String(repeating: "x", count: EpaperWaveforms.optionsMax)),
        ]]
        #expect(cloud.settingsBody(Frame(raw: ["id": "f"]), long) == held)
        // The panel's own waveform has none: what is stored stays as it is.
        let stock: [String: JSONValue] = ["settings": ["epaper_waveform": "stock"]]
        #expect(cloud.settingsBody(board, ["epaper_waveform": "stock", "epaper_waveform_options": "stock_every=20"]) == stock)
        #expect(cloud.settingsBody(Frame(raw: ["id": "f"]), ["epaper_waveform_options": "stock_every=20"]) == nil)
    }
}
