import FrameOSKit
import SwiftUI

/// Accounts (FrameOS Cloud and self-hosted backends), the account's API
/// keys, and about.
struct SettingsView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL
    @State private var adding = false
    @State private var addingBackend = false
    @State private var summary: JSONValue?
    @State private var confirmSignOut: Account?
    @State private var deleting: Account?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(app.accounts) { account in
                        Button {
                            app.activate(account)
                        } label: {
                            HStack {
                                Image(systemName: account.kind == .cloud ? "cloud" : "server.rack")
                                    .frame(width: 24)
                                VStack(alignment: .leading) {
                                    Text(account.planeLabel)
                                    Text(account.email).font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if account.id == app.current?.id { Image(systemName: "checkmark").foregroundStyle(Brand.teal) }
                            }
                        }
                        .buttonStyle(.plain)
                        .swipeActions {
                            Button("Sign out", role: .destructive) { confirmSignOut = account }
                        }
                    }
                    Button { adding = true } label: { Label("Add a FrameOS Cloud account", systemImage: "plus") }
                    Button { addingBackend = true } label: { Label("Add a self-hosted backend", systemImage: "server.rack") }
                } header: {
                    Text("Accounts")
                } footer: {
                    Text("Swipe an account to sign out of it.")
                }

                if let current = app.current {
                    Section("This account") {
                        LabeledContent("Signed in as", value: current.email)
                        if current.kind == .cloud, let plan = summary?["usage"]?["plan"]?["name"]?.stringValue {
                            LabeledContent("Plan", value: plan)
                        }
                        if let frames = summary?["usage"]?["frames"] {
                            LabeledContent("Frames", value: "\(frames["count"]?.intValue ?? 0) of \(frames["max_count"]?.intValue ?? 0)")
                        }
                        if let photos = summary?["usage"]?["photos"], let max = photos["max_bytes"]?.intValue, max > 0 {
                            LabeledContent("Photos", value: "\(byteWords(photos["bytes"]?.intValue ?? 0)) of \(byteWords(max))")
                        }
                        NavigationLink {
                            ServiceKeysView()
                        } label: { Label("API keys for scenes", systemImage: "key") }
                        Button {
                            openURL(current.baseURL.appendingPathComponent(current.kind == .cloud ? "frames" : ""))
                        } label: { Label("Open the web workspace", systemImage: "safari") }
                        // No plan or billing link: a free companion to a paid web
                        // service shows no calls to buy (App Store guideline 3.1.3(f)).
                        if current.kind == .cloud {
                            Button(role: .destructive) {
                                deleting = current
                            } label: { Label("Delete account", systemImage: "trash") }
                        }
                    }
                }

                Section("About") {
                    LabeledContent("App version", value: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev")
                    Button { openURL(URL(string: "https://frameos.net")!) } label: { Label("frameos.net", systemImage: "globe") }
                    Button { openURL(URL(string: "https://github.com/FrameOS/frameos")!) } label: {
                        Label("Source code", systemImage: "chevron.left.forwardslash.chevron.right")
                    }
                    Button { openURL(Legal.privacy) } label: { Label("Privacy policy", systemImage: "hand.raised") }
                    Button { openURL(Legal.terms) } label: { Label("Terms", systemImage: "doc.text") }
                }
            }
            .groupedList()
            .readableWidth()
            .navigationTitle("Settings")
            .task(id: app.current?.id) {
                summary = try? await app.service?.accountSummary()
            }
            .sheet(isPresented: $adding) { SignInView(isSheet: true) }
            .sheet(isPresented: $addingBackend) { SignInView(isSheet: true, startWithBackend: true) }
            .sheet(item: $deleting) { account in DeleteAccountView(account: account) }
            .confirmationDialog("Sign out of \(confirmSignOut?.planeLabel ?? "")?",
                                isPresented: Binding { confirmSignOut != nil } set: { if !$0 { confirmSignOut = nil } },
                                titleVisibility: .visible) {
                Button("Sign out", role: .destructive) {
                    guard let account = confirmSignOut else { return }
                    Task { await app.signOut(account) }
                }
            }
        }
    }
}

/// The account's API keys that scenes may be granted (Unsplash, OpenAI,
/// Home Assistant, ...). Values come masked; a masked value saved back keeps
/// the stored key.
struct ServiceKeysView: View {
    @Environment(AppModel.self) private var app
    @State private var settings: [String: JSONValue] = [:]
    @State private var edits: [String: [String: String]] = [:]
    /// Services added here that have no key saved yet.
    @State private var added: [String] = []
    /// The name typed for a service FrameOS does not know, nil while none is asked for.
    @State private var newName: String?
    @State private var loading = false

    var shown: [String] {
        let saved = Services.withKeys(settings)
        return saved + added.filter { !saved.contains($0) }
    }

    func fields(_ service: String) -> [(name: String, label: String)] {
        let saved = Services.fields(service, in: settings)
        let typed = Services.isOwnService(service) ? (edits[service] ?? [:]).keys.sorted() : []
        return saved + typed.filter { name in !saved.contains { $0.name == name } }.map { ($0, "\(service).\($0)") }
    }

    var body: some View {
        Form {
            ForEach(shown, id: \.self) { service in
                Section {
                    ForEach(fields(service), id: \.name) { field in
                        TextField(field.label, text: binding(service, field.name)).plainInput()
                    }
                    if edits[service] != nil {
                        AsyncButton { await save(service) } label: { Text("Save \(Services.title(service))") }
                    }
                    AsyncButton { await remove(service) } label: { Text("Remove").foregroundStyle(.red) }
                } header: {
                    Text(Services.title(service))
                } footer: {
                    Text(KnownService.all.first { $0.id == service }?.about ?? "A service of your own.")
                }
            }
            Section {
                Menu("Add service key") {
                    ForEach(KnownService.all.filter { !shown.contains($0.id) }) { service in
                        Button(service.title) { added.append(service.id) }
                    }
                    Button("Something else") { newName = "" }
                }
                if let name = newName {
                    TextField("todoist.token", text: Binding { newName ?? "" } set: { newName = $0 }).plainInput()
                    Button("Add") { addOwn(name) }
                        .disabled(Services.ownKeyName(name.trimmingCharacters(in: .whitespaces)) == nil)
                }
            } footer: {
                if newName != nil {
                    Text("Name the key as the scenes that use it do: the service, a dot and the key, like todoist.token.")
                }
            }
            Section {
                TextField("OpenAI API key", text: binding("openAI", "backendApiKey")).plainInput()
                if edits["openAI"]?["backendApiKey"] != nil {
                    AsyncButton { await save("openAI") } label: { Text("Save AI chat") }
                }
            } header: {
                Text("AI chat")
            } footer: {
                Text("The key the AI that writes scenes uses. It is never sent to a frame.")
            }
        }
        .overlay { if loading && settings.isEmpty { ProgressView() } }
        .readableWidth()
        .navigationTitle("Service keys")
        .inlineTitle()
        .task { await load() }
    }

    func binding(_ group: String, _ field: String) -> Binding<String> {
        Binding {
            edits[group]?[field] ?? settings[group]?[field]?.stringValue ?? ""
        } set: {
            edits[group, default: [:]][field] = $0
        }
    }

    func addOwn(_ name: String) {
        guard let key = Services.ownKeyName(name.trimmingCharacters(in: .whitespaces)) else { return }
        edits[key.service, default: [:]][key.field] = ""
        if !shown.contains(key.service) { added.append(key.service) }
        newName = nil
    }

    func load() async {
        loading = true
        defer { loading = false }
        settings = (try? await app.service?.serviceSettings()) ?? [:]
    }

    func save(_ group: String) async {
        var values = settings[group]?.objectValue ?? [:]
        for (field, value) in edits[group] ?? [:] { values[field] = .string(value) }
        await post(group, values, message: "Saved.")
    }

    /// The keys go; what the control plane keeps in the group for itself stays.
    func remove(_ service: String) async {
        var values = settings[service]?.objectValue ?? [:]
        for field in fields(service) { values[field.name] = nil }
        added.removeAll { $0 == service }
        if settings[service] == nil {
            edits[service] = nil
        } else {
            await post(service, values, message: "Removed.")
        }
    }

    private func post(_ group: String, _ values: [String: JSONValue], message: String) async {
        guard let service = app.service else { return }
        await app.perform("Save keys") {
            try await service.saveServiceSettings(group: group, values: values)
            return ActionOutcome(kind: .done, message: message)
        }
        edits[group] = nil
        await load()
    }
}

/// The app's own legal pages: FrameOS Cloud's (also for a self-hosted
/// backend, whose data never reaches FrameOS).
enum Legal {
    static let privacy = URL(string: "https://cloud.frameos.net/legal/privacy")!
    static let terms = URL(string: "https://cloud.frameos.net/legal/terms")!
}

/// Deleting the FrameOS Cloud account (App Store guideline 5.1.1(v)): the
/// cloud's own route, the password or, for an account without one, a fresh
/// check of who you are and the typed email.
struct DeleteAccountView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let account: Account
    @State private var hasPassword: Bool?
    @State private var password = ""
    @State private var email = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("This deletes your FrameOS Cloud account for good: your frames' link to the cloud, your scenes, photos, share links and API keys. Frames stop taking orders from FrameOS Cloud. A paid plan is cancelled first.")
                }
                Section {
                    TextField("Your email: \(account.email)", text: $email).emailInput()
                    if hasPassword == true {
                        SecureField("Password", text: $password).passwordInput()
                    }
                } footer: {
                    Text(hasPassword == false
                        ? "Your account has no password: you confirm it is you with Google or a passkey next."
                        : "Type your email to confirm.")
                }
                Section {
                    AsyncButton(role: .destructive) {
                        await delete()
                    } label: {
                        Text("Delete my account").frame(maxWidth: .infinity)
                    }
                    .disabled(email.trimmingCharacters(in: .whitespaces).lowercased() != account.email.lowercased()
                              || hasPassword == nil || (hasPassword == true && password.isEmpty))
                }
            }
            .navigationTitle("Delete account")
            .inlineTitle()
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .task { hasPassword = (try? await app.service?.cloudAccountHasPassword()) ?? true }
        }
    }

    func delete() async {
        guard app.service != nil else { return }
        let password = hasPassword == true ? password : nil
        let email = email.trimmingCharacters(in: .whitespaces)
        let account = account
        await app.perform("Delete account") { [app, dismiss] in
            // The service now, not when the button was pressed: after
            // confirming it is you on the web the action runs again, and the
            // session it had then was ended (AppModel.adoptSession).
            guard let service = await app.service, service.account.id == account.id else {
                throw APIError(status: 0, message: "Signed in to another account now. Nothing was deleted.")
            }
            try await service.deleteCloudAccount(password: password, confirmEmail: email)
            await MainActor.run {
                app.accountDeleted(account)
                dismiss()
            }
            return ActionOutcome(kind: .done, message: "Your FrameOS Cloud account is deleted.")
        }
    }
}
