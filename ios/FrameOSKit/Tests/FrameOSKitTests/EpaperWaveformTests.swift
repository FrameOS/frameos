import Foundation
import Testing
@testable import FrameOSKit

/// The experimental e-paper waveforms (docs/epaper-waveforms.md): the
/// generated table decodes, matches the source JSON, and a panel offers only
/// the waveforms written for it (the SPA's utils/epaperWaveform.ts).
@Suite struct EpaperWaveformTests {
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
}
