import FrameOSKit
import SwiftUI

// Adding a frame, as far as a phone goes: linking one that already runs to
// FrameOS Cloud by the code it shows, adopting one into a self-hosted
// backend, and a virtual frame on either. Flashing a board, an SD card and an
// install over SSH stay on the web (docs/mobile-apps.md). Pages of the Frames
// tab, not a sheet: "Confirm it is you" comes up over them.

enum AddFramePage: Hashable {
    case choose, link, adopt, virtual
}

struct AddFrameView: View {
    let page: AddFramePage
    /// The frame is there: its own page opens in place of these, if they are still open.
    let added: (Frame) -> Void

    var body: some View {
        Group {
            switch page {
            case .choose: AddFrameChooser()
            case .link: LinkFrameView(added: added)
            case .adopt: AdoptFrameView(added: added)
            case .virtual: VirtualFrameView(added: added)
            }
        }
        .readableWidth()
        .inlineTitle()
    }
}

/// What there is to add on this account.
struct AddFrameChooser: View {
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL

    var body: some View {
        let cloud = app.current?.kind != .backend
        List {
            Section {
                if cloud {
                    choice(.link, "Link a frame that already runs", "link",
                           "FrameOS runs on it? Type the code it shows to link it to this account.")
                } else {
                    choice(.adopt, "Adopt a frame that already runs", "link",
                           "FrameOS runs on it? Type its address and the code it shows to manage it here.")
                }
                choice(.virtual, "Virtual frame", "display",
                       "No hardware: \(cloud ? "FrameOS Cloud" : "the backend") draws the scenes, and any screen with a browser shows them.")
            }
            Section {
                if let current = app.current {
                    Button {
                        openURL(current.baseURL.appendingPathComponent(cloud ? "frames" : ""))
                    } label: { Label("Open the web workspace", systemImage: "safari") }
                }
            } footer: {
                Text("A new board or SD card is set up on the web, from a computer. The frame shows up here as soon as it is.")
            }
        }
        .groupedList()
        .navigationTitle("Add frame")
    }

    func choice(_ page: AddFramePage, _ title: String, _ icon: String, _ words: String) -> some View {
        NavigationLink(value: page) {
            Label {
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.headline)
                    Text(words).font(.subheadline).foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: icon).foregroundStyle(Brand.teal)
            }
            .padding(.vertical, 4)
        }
    }
}

/// FrameOS Cloud: the code a frame shows, who waits with it, and the frame
/// once it has enrolled (the web's LinkRunningFrameForm).
struct LinkFrameView: View {
    @Environment(AppModel.self) private var app
    let added: (Frame) -> Void
    @State private var code = ""
    @State private var request: DeviceLinkRequest?
    @State private var refusal: String?
    /// Approved: the account's frames as they were, and the watch for the one beyond them.
    @State private var known: Set<String>?
    @State private var late = false

    var body: some View {
        Form {
            if known != nil {
                waiting
            } else {
                Section {
                    TextField("H7LU-JLWN", text: $code)
                        .linkCodeInput()
                        .font(.title3.monospaced())
                        .accessibilityLabel("Code from the frame")
                        .onChange(of: code) { before, typed in
                            let kept = LinkCode.input(typed)
                            if kept != LinkCode.input(before) {
                                request = nil
                                refusal = nil
                            }
                            // Written back for a link pasted or a key too many,
                            // never for the case of a letter: a key typed
                            // meanwhile would be lost.
                            if kept != typed.uppercased() { code = kept }
                        }
                        .onSubmit { Task { await find() } }
                } header: {
                    Text("Code from the frame")
                } footer: {
                    Text("On the frame, open Settings, then the gear, then Link to cloud, and type the code it shows here. The code proves you can see the frame.")
                }
                FormRefusal(words: refusal)
                if let request {
                    found(request)
                } else {
                    Section {
                        SubmitButton(title: "Find frame", enabled: LinkCode.isWhole(code)) { await find() }
                    }
                }
            }
        }
        .navigationTitle("Link a frame")
        .task(id: known) { await watch() }
    }

    @ViewBuilder func found(_ request: DeviceLinkRequest) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 4) {
                Text(request.name).font(.headline)
                Text(request.isFrame ? "A FrameOS frame" : "A FrameOS backend").foregroundStyle(.secondary)
                if let origin = request.localOrigin {
                    Text(origin).font(.footnote.monospaced()).foregroundStyle(.secondary)
                }
            }
            if let words = request.refusal {
                Label(words, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
            }
        } header: {
            Text("Waiting with this code")
        }
        if request.canLink {
            Section {
                SubmitButton(title: "Link this frame") { await link(request) }
                AsyncButton(role: .destructive) { await deny(request) } label: {
                    Text("Not my frame").frame(maxWidth: .infinity)
                }
            }
        }
    }

    @ViewBuilder var waiting: some View {
        Section {
            HStack(spacing: 12) {
                ProgressView()
                Text("Approved. \(request?.name ?? "The frame") joins at its next look, and opens here as soon as it does.")
            }
            .accessibilityElement(children: .combine)
        } footer: {
            if late {
                Text("Nothing yet. A frame usually joins within seconds. If its screen still shows the code, check that it can reach the internet: it keeps trying while the code is valid.")
            }
        }
    }

    func find() async {
        let asked = LinkCode.input(code)
        guard LinkCode.isWhole(asked), let service = app.service else { return }
        refusal = nil
        do {
            let answer = try await service.deviceLinkRequest(code: asked)
            if asked == LinkCode.input(code) { request = answer }
        } catch {
            if asked == LinkCode.input(code) { refusal = error.localizedDescription }
        }
    }

    func link(_ request: DeviceLinkRequest) async {
        await app.submit { refusal = $0 } _: {
            // The service now: "Confirm it is you" on the web gave the app a new session.
            guard let service = app.service else { return }
            refusal = nil
            // Before the approval: the frame enrolls within seconds of it.
            let before = Set(try await service.frames().map(\.id))
            try await service.approveDeviceLink(request)
            known = before
        }
    }

    func deny(_ request: DeviceLinkRequest) async {
        await app.submit { refusal = $0 } _: {
            try await app.service?.denyDeviceLink(request)
            self.request = nil
            code = ""
            app.show("Not linked. The frame shows a new code when asked.")
        }
    }

    /// The frames list, every few seconds while this page is open, until the
    /// linked frame is on it.
    func watch() async {
        guard let known else { return }
        let started = Date()
        while !Task.isCancelled {
            if let frames = try? await app.service?.frames(), let frame = EnrolledFrame.find(frames, known: known), !Task.isCancelled {
                Haptics.success()
                app.show("\(frame.displayName) is linked.", tone: .success)
                added(frame)
                return
            }
            if Date().timeIntervalSince(started) > EnrolledFrame.hintSeconds { late = true }
            try? await Task.sleep(for: .seconds(EnrolledFrame.pollSeconds))
        }
    }
}

/// A self-hosted backend: the frame's address, the code it shows (or a Pi's
/// admin login) and where it finds this backend (the web's AdoptFramePane).
struct AdoptFrameView: View {
    @Environment(AppModel.self) private var app
    let added: (Frame) -> Void
    @State private var adoption = AdoptFrame()
    @State private var refusal: String?
    @State private var working = false

    var body: some View {
        Form {
            Section {
                Picker("How to adopt", selection: $adoption.method) {
                    Text("Code on its screen").tag(AdoptFrame.Method.code)
                    Text("Admin login").tag(AdoptFrame.Method.login)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                TextField("Address", text: $adoption.host, prompt: Text("frame.local or 10.0.0.42")).urlInput()
                    .onChange(of: adoption.host) { _, typed in adoption.typeHost(typed) }
                TextField("Port", text: $adoption.port, prompt: Text("Port (8787, or 80 for an ESP32)")).numberInput(decimal: false)
                switch adoption.method {
                case .code:
                    TextField("Code", text: $adoption.code, prompt: Text("Six-digit code")).numberInput(decimal: false)
                        .onChange(of: adoption.code) { _, typed in adoption.code = AdoptFrame.codeInput(typed) }
                case .login:
                    TextField("Admin username", text: $adoption.adminUser).plainInput()
                    SecureField("Admin password", text: $adoption.adminPassword)
                }
            } header: {
                Text("The frame")
            } footer: {
                Text(adoption.method == .code
                    ? "On the frame, open Settings, then the gear, then Link to backend. It shows its address and a six-digit code. What its QR code says can be pasted into the address."
                    : "The admin login you set on a Pi's local admin page.")
            }
            Section {
                TextField("Backend address", text: $adoption.serverHost, prompt: Text("10.0.0.5:8989")).urlInput()
            } header: {
                Text("This backend, as seen from the frame")
            } footer: {
                if AdoptFrame.isLoopback(adoption.serverHost) {
                    Text("The frame cannot reach this backend at \(adoption.serverHost). Use its address on the frame's network.")
                        .foregroundStyle(.orange)
                } else {
                    Text("The frame sends its logs here and takes deploys from it.")
                }
            }
            Section {
                TextField("Name", text: $adoption.name, prompt: Text("Name (optional)"))
            } footer: {
                Text("Left empty, the frame keeps its own.")
            }
            FormRefusal(words: refusal)
            Section {
                SubmitButton(title: "Adopt frame", enabled: adoption.canSubmit) { await adopt() }
            } footer: {
                Text(working
                    ? "Asking the frame. An ESP32 restarts first, which takes up to a minute."
                    : "The frame keeps its settings and scenes: they are imported here, and it reports here from then on.")
            }
        }
        .navigationTitle("Adopt a frame")
        .task {
            let host = await app.service?.newFrameServerHost() ?? ""
            if adoption.serverHost.isEmpty { adoption.serverHost = host }
        }
    }

    func adopt() async {
        guard let service = app.service else { return }
        let adoption = adoption
        refusal = nil
        working = true
        defer { working = false }
        await app.submit { refusal = $0 } _: {
            let frame = try await service.adoptFrame(adoption)
            Haptics.success()
            app.show("\(frame.displayName) is adopted.", tone: .success)
            added(frame)
        }
    }
}

/// A frame with no hardware, then the link that shows it (the web's
/// VirtualFrameForm, and the backend's virtual install in NewFrame.tsx).
struct VirtualFrameView: View {
    @Environment(AppModel.self) private var app
    let added: (Frame) -> Void
    @State private var name = ""
    /// nil: a size of one's own.
    @State private var size: VirtualFrame.Size? = VirtualFrame.sizes.first
    @State private var width = "800"
    @State private var height = "480"
    @State private var colorMode = VirtualFrame.colorModes[0].value
    @State private var refusal: String?
    @State private var made: NewVirtualFrame?

    var body: some View {
        let cloud = app.current?.kind != .backend
        Form {
            if let made {
                ready(made)
            } else {
                Section {
                    TextField("Name", text: $name, prompt: Text("Virtual frame"))
                    Picker("Size", selection: $size) {
                        ForEach(VirtualFrame.sizes) { Text($0.label).tag(Optional($0)) }
                        Text("Custom").tag(VirtualFrame.Size?.none)
                    }
                    if size == nil {
                        LabeledContent("Width") { TextField("Width", text: $width).numberInput(decimal: false).multilineTextAlignment(.trailing) }
                        LabeledContent("Height") { TextField("Height", text: $height).numberInput(decimal: false).multilineTextAlignment(.trailing) }
                    }
                    if !cloud {
                        Picker("Colors", selection: $colorMode) {
                            ForEach(VirtualFrame.colorModes) { Text($0.label).tag($0.value) }
                        }
                    }
                } footer: {
                    Text(cloud
                        ? "A frame with no hardware. FrameOS Cloud draws its scenes and shows the picture at a private link: open it in a browser on a spare screen, an old tablet or a TV. It draws while someone is looking, at most every five minutes, and its scenes cannot reach your home network."
                        : "A frame with no hardware. The backend draws its scenes and shows the picture at a link: open it in a browser on a spare screen, an old tablet or a TV.")
                }
                FormRefusal(words: refusal)
                Section {
                    SubmitButton(title: "Create frame", enabled: sides != nil) { await create() }
                }
            }
        }
        .navigationTitle("Virtual frame")
    }

    var sides: (width: Int, height: Int)? {
        if let size { return (size.width, size.height) }
        guard let width = Int(width), let height = Int(height), VirtualFrame.sides.contains(width), VirtualFrame.sides.contains(height)
        else { return nil }
        return (width, height)
    }

    @ViewBuilder func ready(_ made: NewVirtualFrame) -> some View {
        Section {
            Label("\(made.frame.displayName) is ready", systemImage: "checkmark.circle.fill").font(.headline).foregroundStyle(Brand.teal)
            if let url = made.viewURL {
                Text(url.absoluteString).font(.footnote.monospaced()).textSelection(.enabled)
                ShareLink(item: url) { Label("Share link", systemImage: "square.and.arrow.up") }
                Button {
                    Pasteboard.copy(url.absoluteString)
                    app.show("Link copied.", tone: .success)
                } label: { Label("Copy link", systemImage: "doc.on.doc") }
            }
        } footer: {
            if made.viewURL != nil {
                Text("Open this link on the screen that should show the frame. Anyone with the link can see the picture, so keep it to yourself. It stays in the frame's settings on the web, where you can replace it.")
            }
        }
        Section {
            Button { added(made.frame) } label: { Text("Open frame").frame(maxWidth: .infinity).fontWeight(.semibold) }
        } footer: {
            Text("Give it a scene, and it starts drawing.")
        }
    }

    func create() async {
        guard let service = app.service, let sides else { return }
        refusal = nil
        await app.submit { refusal = $0 } _: {
            let frame = try await service.createVirtualFrame(name: name, width: sides.width, height: sides.height, colorMode: colorMode)
            Haptics.success()
            made = frame
            await app.refreshFrames()
        }
    }
}

/// Why a form was refused, above its button.
private struct FormRefusal: View {
    let words: String?

    var body: some View {
        if let words {
            Section { Label(words, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red) }
        }
    }
}

/// A form's one action, as wide as its row. The keyboard goes: a refusal
/// comes up above the button.
private struct SubmitButton: View {
    let title: String
    var enabled = true
    let action: () async -> Void

    var body: some View {
        AsyncButton {
            hideKeyboard()
            await action()
        } label: {
            Text(title).frame(maxWidth: .infinity).fontWeight(.semibold)
        }
        .disabled(!enabled)
    }
}
