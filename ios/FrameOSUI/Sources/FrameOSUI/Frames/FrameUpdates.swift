import FrameOSKit
import SwiftUI

/// The web's words for the update button (FrameDeployPlanDrawer.tsx).
enum UpdateWords {
    static func button(_ frame: Frame) -> String {
        let what = frame.isEmbedded ? "firmware" : "FrameOS"
        if updating(frame) { return "Updating \(what)" }
        return FrameStatus.upgradeIsQueued(frame) ? "Update queued" : "Update \(what)"
    }

    /// FrameOS itself is on its way, not just scenes or settings.
    static func updating(_ frame: Frame) -> Bool {
        if FrameStatus.firmwareUpdate(frame)?.kind == .running { return true }
        guard let deploy = DeployProgress.view(frame), deploy.status == .running else { return false }
        return ["firmware", "upgrade", "linux_full"].contains(deploy.kind)
    }
}

/// The frame page's update: what is new, what the frame runs, the button.
/// Nothing while the frame is up to date, or cannot be updated from here.
struct FrameUpdateSection: View {
    @Environment(AppModel.self) private var app
    let frame: Frame
    let model: FrameDetailModel

    var body: some View {
        if let offer = app.releases?.offer(frame) {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text("FrameOS \(offer.to)").font(.headline)
                    Text(detail(offer)).font(.footnote).foregroundStyle(.secondary)
                    if let failed = FrameStatus.firmwareUpdate(frame), failed.kind == .failed {
                        Label(failed.title, systemImage: "exclamationmark.triangle")
                            .font(.footnote).foregroundStyle(.orange)
                    }
                    AsyncButton {
                        await model.run(app, "Update") { try await $0.updateFirmware($1) }
                    } label: {
                        Text(UpdateWords.button(frame))
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(FrameUpdate.inFlight(frame))
                    .padding(.top, 4)
                }
            } header: {
                Text("Update available")
            }
        }
    }

    func detail(_ offer: FrameReleases.Offer) -> String {
        var sentences = ["This frame runs \(offer.from)."]
        if let notice = offer.notice { sentences.append(notice) }
        if offer.verb == .fullDeploy { sentences.append("Scenes and settings waiting for a deploy go with it.") }
        if FrameStatus.upgradeIsQueued(frame) { sentences.append("It downloads the update when it next checks in.") }
        return sentences.joined(separator: " ")
    }
}

/// "update" beside a frame's name on the list.
struct UpdateTag: View {
    @Environment(AppModel.self) private var app
    let frame: Frame

    var body: some View {
        if app.waitingUpdate(frame) != nil { Tag(text: "update", color: .blue) }
    }
}

/// Above the frames while active ones are behind: how many, and the web's
/// "Update all", which asks them one after another.
struct UpdateAllRow: View {
    @Environment(AppModel.self) private var app
    @State private var confirming = false

    var body: some View {
        let waiting = app.framesNeedingUpdate
        HStack(spacing: 12) {
            Image(systemName: "arrow.down.circle.fill").font(.title3).foregroundStyle(.blue)
            Text(app.updatingAll ? "Starting the updates, one frame at a time" : words(waiting))
                .font(.subheadline.weight(.medium))
                .frame(maxWidth: .infinity, alignment: .leading)
            if app.updatingAll {
                ProgressView().controlSize(.small)
            } else {
                Button(waiting.count == 1 ? "Update" : "Update all") { confirming = true }
                    .buttonStyle(.bordered)
            }
        }
        .confirmationDialog(app.releases?.updateAllTitle(waiting) ?? "", isPresented: $confirming, titleVisibility: .visible) {
            Button(waiting.count == 1 ? "Update" : "Update all") { Task { await app.updateAll() } }
        } message: {
            Text("A frame restarts once it has the update. One that is asleep takes it when it wakes.")
        }
    }

    func words(_ waiting: [Frame]) -> String {
        let version = waiting.lazy.compactMap { app.releases?.offer($0)?.to }.first.map { " to FrameOS \($0)" } ?? ""
        return waiting.count == 1
            ? "\(waiting[0].displayName) can update\(version)"
            : "\(waiting.count) frames can update\(version)"
    }
}
