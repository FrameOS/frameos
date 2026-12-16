import FrameOSKit
import SwiftUI

struct FramesListView: View {
    @Environment(AppModel.self) private var app
    @State private var search = ""
    /// Large cards or a compact list, as the person left it.
    @AppStorage("frames.layout") private var layout = "cards"
    /// A frame's page (its id), or the pages of Add frame.
    @State private var path = NavigationPath()
    /// The pages open are Add frame's.
    @State private var adding = false

    /// The website's order: Active, Inactive, Archived, each by name
    /// (FrameGroups, pinned to the SPA by docs/frame-status-fixtures.json).
    var groups: [FrameGroups.Group] {
        let matching = search.isEmpty ? app.frames : app.frames.filter { $0.displayName.localizedCaseInsensitiveContains(search) }
        return FrameGroups.byStatus(matching)
    }

    /// One shape for every card's picture, so a row of cards is one height
    /// (a portrait panel made its card twice as tall as the others, and the
    /// row around it a hole): the widest panel's, between 4:3 and 16:9. A
    /// narrower panel sits in it at its own shape.
    var cardAspect: Double {
        min(max(app.frames.map(\.aspectRatio).max() ?? 4.0 / 3.0, 4.0 / 3.0), 16.0 / 9.0)
    }

    var showsUpdates: Bool { search.isEmpty && (app.updatingAll || !app.framesNeedingUpdate.isEmpty) }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if app.frames.isEmpty && app.framesLoading {
                    ProgressView("Loading frames")
                } else if app.frames.isEmpty {
                    ContentUnavailableView {
                        Label(app.framesError == nil ? "No frames yet" : "Could not load frames", systemImage: "photo.on.rectangle")
                    } description: {
                        Text(app.framesError ?? emptyHint)
                    } actions: {
                        if app.framesError == nil {
                            Button("Add frame", action: addFrame)
                                .buttonStyle(.borderedProminent)
                        }
                        AsyncButton { await app.refreshFrames() } label: { Text("Try again") }
                    }
                } else if layout == "list" {
                    List {
                        if showsUpdates { Section { UpdateAllRow() } }
                        ForEach(groups) { group in
                            Section(group.label) {
                                ForEach(group.frames) { frame in
                                    NavigationLink(value: frame.id) { FrameRow(frame: frame) }
                                }
                            }
                        }
                    }
                    .readableWidth()
                    .searchable(text: $search, prompt: "Search frames")
                } else {
                    ScrollView {
                        if showsUpdates {
                            UpdateAllRow()
                                .padding(14)
                                .background(.background, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(.quaternary))
                                .padding([.horizontal, .top])
                        }
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 300), spacing: 16, alignment: .top)], alignment: .leading, spacing: 16) {
                            ForEach(groups) { group in
                                Section {
                                    ForEach(group.frames) { frame in
                                        NavigationLink(value: frame.id) {
                                            FrameCard(frame: frame, pictureAspect: cardAspect)
                                        }
                                        .buttonStyle(.plain)
                                    }
                                } header: {
                                    Text(group.label)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(.secondary)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.top, 4)
                                }
                            }
                        }
                        .padding()
                    }
                    .searchable(text: $search, prompt: "Search frames")
                }
            }
            .refreshable { await app.refreshFrames() }
            .navigationTitle("Frames")
            .navigationDestination(for: String.self) { id in
                FrameDetailView(frameId: id)
            }
            .navigationDestination(for: AddFramePage.self) { page in
                AddFrameView(page: page, added: added)
            }
            .onChange(of: path.isEmpty) { _, empty in if empty { adding = false } }
            .toolbar {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button("Add frame", systemImage: "plus", action: addFrame)
                    Button {
                        withAnimation { layout = layout == "list" ? "cards" : "list" }
                    } label: {
                        Image(systemName: layout == "list" ? "square.grid.2x2" : "list.bullet")
                    }
                    .accessibilityLabel(layout == "list" ? "Show as cards" : "Show as a list")
                    AccountMenu()
                }
            }
        }
    }

    func addFrame() {
        adding = true
        path.append(AddFramePage.choose)
    }

    /// Add frame is done: the new frame's page in place of its pages. Nothing
    /// opens when they were left meanwhile (an adoption takes up to a minute).
    func added(_ frame: Frame) {
        app.replace(frame)
        guard adding else { return }
        adding = false
        path = NavigationPath([frame.id])
    }

    var emptyHint: String {
        app.current?.kind == .cloud
            ? "Link one that already runs FrameOS, or make a virtual frame. A new board is set up on the web at cloud.frameos.net, and shows up here."
            : "Adopt one that already runs FrameOS, or make a virtual frame. A new board is set up in the backend's web workspace, and shows up here."
    }
}

/// One frame in the compact list: a small picture, its name, its status.
struct FrameRow: View {
    let frame: Frame

    var body: some View {
        HStack(spacing: 12) {
            // One box for every row: a portrait panel's picture at the
            // row's width was a row three times as tall.
            FrameImageView(frame: frame, boxAspect: 4.0 / 3.0, cornerRadius: 6)
                .frame(width: 72, height: 54)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(frame.displayName).font(.body.weight(.medium)).lineLimit(1)
                    UpdateTag(frame: frame)
                }
                FrameStatusLine(frame: frame)
            }
        }
        .padding(.vertical, 2)
    }
}

/// One frame on the list: its picture, name and what it is doing.
struct FrameCard: View {
    let frame: Frame
    /// The picture's box, the same for every card (`FramesListView.cardAspect`).
    var pictureAspect: Double? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            FrameImageView(frame: frame, boxAspect: pictureAspect)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(frame.displayName).font(.headline).lineLimit(1)
                    UpdateTag(frame: frame)
                }
                FrameStatusLine(frame: frame)
            }
            .padding(.horizontal, 4)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(.background, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(.quaternary))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// Which account is showing, a quick switch to another, and a way to add
/// one: the same sign-in sheets as Settings → Accounts.
struct AccountMenu: View {
    @Environment(AppModel.self) private var app
    @State private var adding = false
    @State private var addingBackend = false

    var body: some View {
        Menu {
            ForEach(app.accounts) { account in
                Button {
                    app.activate(account)
                } label: {
                    if account.id == app.current?.id {
                        Label("\(account.planeLabel) · \(account.email)", systemImage: "checkmark")
                    } else {
                        Text("\(account.planeLabel) · \(account.email)")
                    }
                }
            }
            Divider()
            Button { addingBackend = true } label: { Label("Add server", systemImage: "plus") }
            Button { adding = true } label: { Label("Add cloud", systemImage: "plus") }
        } label: {
            Image(systemName: app.current?.kind == .backend ? "server.rack" : "cloud")
                .accessibilityLabel("Account: \(app.current?.planeLabel ?? "")")
        }
        .sheet(isPresented: $adding) { SignInView(isSheet: true) }
        .sheet(isPresented: $addingBackend) { SignInView(isSheet: true, startWithBackend: true) }
    }
}
