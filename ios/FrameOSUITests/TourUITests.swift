import XCTest

/// The whole app against a real control plane: sign in, a frame, installing
/// a scene, every page of the frame, every tab. Each step keeps a
/// screenshot in the result bundle (ios/bin/ui-test copies them out).
///
/// - Backend: `FRAMEOS_UITEST_BACKEND` (ios/bin/test-backend starts one with
///   a user and virtual frames).
/// - Cloud: `FRAMEOS_UITEST_CLOUD` plus `FRAMEOS_UITEST_CLOUD_EMAIL` and
///   `FRAMEOS_UITEST_CLOUD_PASSWORD`: a cloud you may write to (a local dev
///   server), an account with a frame and no two-factor sign-in.
///
/// Skipped when not named.
final class TourUITests: XCTestCase {
    var environment: [String: String] { ProcessInfo.processInfo.environment }
    func value(_ key: String, _ fallback: String = "") -> String {
        let found = environment[key] ?? ""
        return found.isEmpty ? fallback : found
    }

    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func signIn(to backend: String) -> XCUIApplication {
        let app = launchClean()
        waitForText(app, "Control your frames")
        let backendButton = button(app, containing: "Sign in to a self-hosted backend")
        while !onScreen(app, backendButton) { app.swipeUp() }
        sleep(1)
        backendButton.tap()
        type(app.textFields["frameos.local:8989"], backend)
        type(app.textFields["Email"], value("FRAMEOS_UITEST_EMAIL", "tester@example.com"))
        type(app.secureTextFields["Password"], value("FRAMEOS_UITEST_PASSWORD", "frameos-test-1"))
        snapshot(app, "b10 sign in")
        app.buttons["Sign in"].tap()
        return app
    }

    @MainActor
    func testBackendTour() throws {
        let backend = value("FRAMEOS_UITEST_BACKEND")
        try XCTSkipIf(backend.isEmpty, "FRAMEOS_UITEST_BACKEND is not set (ios/bin/ui-test with ios/bin/test-backend)")
        let app = signIn(to: backend)
        tour(app, prefix: "b", frame: value("FRAMEOS_UITEST_FRAME", "Kitchen"),
             scene: value("FRAMEOS_UITEST_SCENE", "Analog clock face"))
    }

    /// A frame that is behind says so on the list and on its own page
    /// ("Garage" on ios/bin/test-backend). Nothing is updated.
    @MainActor
    func testBackendUpdateWaiting() throws {
        let backend = value("FRAMEOS_UITEST_BACKEND")
        try XCTSkipIf(backend.isEmpty, "FRAMEOS_UITEST_BACKEND is not set (ios/bin/ui-test with ios/bin/test-backend)")
        let app = signIn(to: backend)
        waitForText(app, "Garage can update to FrameOS", timeout: 30)
        sleep(3) // the pictures
        snapshot(app, "u11 frames, one behind")
        app.buttons["Update"].tap()
        waitForText(app, "Update 1 active frame to FrameOS")
        sleep(1)
        snapshot(app, "u12 update all asks first")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap()
        sleep(1)
        button(app, containing: "Garage, ").tap()
        waitForText(app, "Update available")
        XCTAssertTrue(app.buttons["Update FrameOS"].waitForExistence(timeout: 5), "no Update button on the frame's page")
        waitForText(app, "This frame runs 2026.12.1")
        snapshot(app, "u13 frame, update waiting")
    }

    /// The battery sheet of a board on its cell ("Porch" on ios/bin/test-backend:
    /// two weeks of readings). A backend's row carries no metrics: the charge
    /// comes with the frame's newest readings.
    @MainActor
    func testBackendBattery() throws {
        let backend = value("FRAMEOS_UITEST_BACKEND")
        try XCTSkipIf(backend.isEmpty, "FRAMEOS_UITEST_BACKEND is not set (ios/bin/ui-test with ios/bin/test-backend)")
        let app = signIn(to: backend)
        XCTAssertTrue(app.navigationBars["Frames"].waitForExistence(timeout: 30), "the frames list did not open")
        let porch = button(app, containing: "Porch, ")
        while !onScreen(app, porch) { app.swipeUp() }
        sleep(1)
        porch.tap()
        let battery = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Battery '")).firstMatch
        XCTAssertTrue(battery.waitForExistence(timeout: 30), "no battery on the frame's page")
        battery.tap()
        XCTAssertTrue(app.navigationBars["Battery"].waitForExistence(timeout: 10), "the battery sheet did not open")
        // The history is in when the facts are.
        waitForText(app, "Since last charge", timeout: 30)
        sleep(2)
        snapshot(app, "v11 battery")
        // The sheet pulled up by its bar (the chart), down to the forecast,
        // then the wake interval moved to its end.
        app.navigationBars["Battery"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.05)))
        sleep(2)
        snapshot(app, "v11b battery, whole")
        let slider = app.sliders.firstMatch
        var swipes = 0
        while !onScreen(app, slider) && swipes < 6 { app.swipeUp(); swipes += 1 }
        XCTAssertTrue(slider.exists, "no wake interval to try")
        sleep(1)
        snapshot(app, "v12 battery, forecast")
        slider.adjust(toNormalizedSliderPosition: 1)
        sleep(1)
        snapshot(app, "v13 battery, another interval")
        app.swipeUp()
        sleep(1)
        snapshot(app, "v14 battery, lower")
    }

    @MainActor
    func testCloudTour() throws {
        let cloud = value("FRAMEOS_UITEST_CLOUD")
        try XCTSkipIf(cloud.isEmpty, "FRAMEOS_UITEST_CLOUD is not set")
        let app = launchClean()
        waitForText(app, "Control your frames")
        let other = button(app, containing: "Use another cloud address")
        while !onScreen(app, other) { app.swipeUp() }
        sleep(1)
        other.tap()
        let address = app.textFields["Cloud address"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.tap()
        address.press(forDuration: 1.2)
        if app.menuItems["Select All"].waitForExistence(timeout: 2) { app.menuItems["Select All"].tap() }
        address.typeText(cloud)
        type(app.textFields["Email"], value("FRAMEOS_UITEST_CLOUD_EMAIL"))
        type(app.secureTextFields["Password"], value("FRAMEOS_UITEST_CLOUD_PASSWORD"))
        snapshot(app, "c10 sign in")
        app.buttons["Sign in"].tap()
        tour(app, prefix: "c", frame: value("FRAMEOS_UITEST_FRAME", "Kitchen"),
             scene: value("FRAMEOS_UITEST_CLOUD_SCENE", "Word clock"))
    }

    /// The web sign-in (Google, passkeys) through the real system sheet: the
    /// cloud's own sign-in page inside it, then back in the app, signed in.
    /// Google itself cannot be driven here; the sheet, the page, the code and
    /// the exchange are the same for it.
    @MainActor
    func testCloudWebSignIn() throws {
        let cloud = value("FRAMEOS_UITEST_CLOUD")
        try XCTSkipIf(cloud.isEmpty, "FRAMEOS_UITEST_CLOUD is not set")
        let app = launchClean()
        waitForText(app, "Control your frames")
        let other = button(app, containing: "Use another cloud address")
        while !onScreen(app, other) { app.swipeUp() }
        sleep(1)
        other.tap()
        let address = app.textFields["Cloud address"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.tap()
        address.press(forDuration: 1.2)
        if app.menuItems["Select All"].waitForExistence(timeout: 2) { app.menuItems["Select All"].tap() }
        address.typeText(cloud)
        let web = button(app, containing: "Use a passkey or another way")
        var tries = 0
        while !onScreen(app, web) && tries < 6 { app.swipeUp(); tries += 1 }
        sleep(1)
        snapshot(app, "w10 sign in")
        web.tap()

        // iOS asks before an app opens a sign-in sheet.
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.buttons["Continue"]
        if allow.waitForExistence(timeout: 10) { allow.tap() }

        // The cloud's page, in the sheet (Safari's process).
        let sheet = XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")
        let email = sheet.textFields.firstMatch
        let continueAs = sheet.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Continue as'")).firstMatch
        if continueAs.waitForExistence(timeout: 10) {
            // Safari is still signed in from a run before: the cloud asks first.
            snapshot(app, "w11 continue as")
            continueAs.tap()
        } else {
            XCTAssertTrue(email.waitForExistence(timeout: 20), "the cloud's sign-in page did not open")
            snapshot(app, "w11 web sign in")
            email.tap()
            email.typeText(value("FRAMEOS_UITEST_CLOUD_EMAIL"))
            let password = sheet.secureTextFields.firstMatch
            password.tap()
            password.typeText(value("FRAMEOS_UITEST_CLOUD_PASSWORD"))
            snapshot(app, "w11b web sign in filled")
            sheet.buttons.matching(NSPredicate(format: "label == 'Sign in'")).firstMatch.tap()
        }

        XCTAssertTrue(app.navigationBars["Frames"].waitForExistence(timeout: 60), "not signed in after the web sign-in")
        waitForText(app, value("FRAMEOS_UITEST_FRAME", "Kitchen"))
        snapshot(app, "w12 signed in")
    }

    @MainActor
    func tour(_ app: XCUIApplication, prefix: String, frame: String, scene: String) {
        // The frames.
        XCTAssertTrue(app.navigationBars["Frames"].waitForExistence(timeout: 30), "the frames list did not open")
        waitForText(app, frame)
        sleep(3) // the pictures
        snapshot(app, "\(prefix)11 frames")
        // The same frames as a compact list, then back to cards.
        let asList = app.buttons["Show as a list"]
        if asList.waitForExistence(timeout: 5) {
            asList.tap()
            sleep(2)
            snapshot(app, "\(prefix)11b frames list")
            app.buttons["Show as cards"].tap()
            sleep(1)
        } else {
            XCTFail("no list or cards toggle")
        }

        // One frame.
        button(app, containing: frame).tap()
        waitForText(app, "Add scene")
        sleep(2)
        snapshot(app, "\(prefix)12 frame")
        // On its side: the picture beside the list (docs/ios-app.md "On an
        // iPad"). The whole screen: the app's own screenshot of a turned
        // screen comes back cut and turned.
        XCUIDevice.shared.orientation = .landscapeLeft
        sleep(3)
        let turned = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        turned.name = "\(prefix)12l frame, landscape"
        turned.lifetime = .keepAlways
        add(turned)
        XCUIDevice.shared.orientation = .portrait
        sleep(2)

        // A scene from the catalog, installed and shown.
        if !button(app, containing: scene).exists {
            let add = button(app, containing: "Add scene")
            while !onScreen(app, add) { app.swipeUp() }
            sleep(1)
            add.tap()
            XCTAssertTrue(app.navigationBars["Add scene"].waitForExistence(timeout: 15))
            sleep(3)
            snapshot(app, "\(prefix)13 add scene")
            // Generate scene heads the sheet, as in the web's drawer.
            let generate = button(app, containing: "Generate scene")
            XCTAssertTrue(generate.exists, "no Generate scene in Add scene")
            generate.tap()
            XCTAssertTrue(app.navigationBars["Generate scene"].waitForExistence(timeout: 10), "Generate scene opened no chat")
            sleep(1)
            snapshot(app, "\(prefix)13a generate scene")
            goBack(app)
            XCTAssertTrue(app.navigationBars["Add scene"].waitForExistence(timeout: 10))
            // A list makes only the rows on screen: search, as a person would.
            let search = searchField(app)
            XCTAssertTrue(search.waitForExistence(timeout: 10))
            search.tap()
            // Search on the keyboard puts it away: on the iPhone Duo's cover
            // screen it covered the result.
            search.typeText(scene + "\n")
            waitForText(app, scene, timeout: 40)
            sleep(2)
            snapshot(app, "\(prefix)13b search")
            button(app, containing: scene).tap()
            let install = button(app, containing: "Install & activate")
            XCTAssertTrue(install.waitForExistence(timeout: 10))
            snapshot(app, "\(prefix)14 install")
            install.tap()
            XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 120) || button(app, containing: "Add scene").waitForExistence(timeout: 5),
                          "the install did not come back to the frame")
            waitForText(app, scene, timeout: 60)
        }
        sleep(8) // the frame renders it
        app.swipeDown()
        sleep(4)
        snapshot(app, "\(prefix)15 frame with scene")

        // The scene's own sheet.
        let row = button(app, containing: scene)
        while !onScreen(app, row) { app.swipeUp() }
        sleep(1)
        row.tap()
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 15), "the scene did not open")
        sleep(2)
        snapshot(app, "\(prefix)16 scene")
        app.swipeUp()
        snapshot(app, "\(prefix)17 scene, lower")
        tapDone(app)

        // Every page linked from the frame, then back.
        let pages = [
            ("Settings", "20 frame settings"), ("Schedule", "21 schedule"), ("Button actions", "22 button actions"),
            ("Files", "23 assets"), ("Logs", "24 logs"), ("Metrics", "25 metrics"),
            ("Generate scene", "26a generate scene"), ("Ask AI about this frame", "26 frame chat"),
        ]
        for (title, shot) in pages {
            // In the frame's list, not the tab bar (which has a Settings too).
            let link = app.collectionViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
            // Down the page, then back up: Generate scene is above Settings.
            var tries = 0
            while !onScreen(app, link) && tries < 12 { nudge(app, up: true); tries += 1 }
            tries = 0
            while !onScreen(app, link) && tries < 12 { nudge(app, up: false); tries += 1 }
            sleep(1)
            guard onScreen(app, link) else {
                snapshot(app, "\(prefix)\(shot) missing")
                XCTFail("no \(title) on the frame page")
                continue
            }
            link.tap()
            sleep(3)
            snapshot(app, "\(prefix)\(shot)")
            goBack(app)
            sleep(1)
        }

        // Layouts: the frame has none, so Add scene offers one, and the first
        // goes on every scene.
        let addScene = button(app, containing: "Add scene")
        var scrolls = 0
        while !onScreen(app, addScene) && scrolls < 12 { nudge(app, up: false); scrolls += 1 }
        sleep(1) // a tap while the list still coasts only stops it (the Duo's short cover screen)
        addScene.tap()
        XCTAssertTrue(app.navigationBars["Add scene"].waitForExistence(timeout: 15))
        let addLayout = button(app, containing: "Add layout")
        XCTAssertTrue(addLayout.waitForExistence(timeout: 10), "no Add layout in Add scene")
        addLayout.tap()
        XCTAssertTrue(app.navigationBars["New layout"].waitForExistence(timeout: 10))
        sleep(1)
        snapshot(app, "\(prefix)27 new layout")
        // The last of the starters: far down a list that makes its rows as they show.
        let topBar = button(app, containing: "Top bar")
        var swipes = 0
        while !onScreen(app, topBar) && swipes < 12 { app.swipeUp(); swipes += 1 }
        sleep(1)
        topBar.tap()
        let add = button(app, containing: "Add 1 layout")
        XCTAssertTrue(add.waitForExistence(timeout: 5), "ticking a layout offers no Add")
        snapshot(app, "\(prefix)27a new layout ticked")
        add.tap()
        // "On the scene" on a frame with one, "On every scene" on one with more.
        let layoutRow = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", "On the scene", "On every scene")).firstMatch
        XCTAssertTrue(layoutRow.waitForExistence(timeout: 90), "the new layout is not under Layouts")
        while !onScreen(app, layoutRow) { app.swipeUp() }
        sleep(2)
        snapshot(app, "\(prefix)27b layouts")
        layoutRow.tap()
        XCTAssertTrue(app.navigationBars["Top bar"].waitForExistence(timeout: 10), "the layout did not open")
        snapshot(app, "\(prefix)27c layout")
        // In the layout's list, not the tab bar's Settings.
        app.collectionViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Settings")).firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Top bar settings"].waitForExistence(timeout: 10))
        let title = app.textFields.firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        title.tap()
        title.typeText("UI tour bar")
        snapshot(app, "\(prefix)27d layout settings")
        button(app, containing: "Save").tap()
        XCTAssertTrue(app.navigationBars["Top bar"].waitForExistence(timeout: 30), "Save did not come back")
        goBack(app)
        sleep(2)
        // A scene's own Layout picker.
        // To the top: a row half under the navigation bar counts as hittable,
        // and a tap there lands on the bar.
        for _ in 0..<4 { app.swipeDown() }
        sleep(1)
        let sceneRow = button(app, containing: scene)
        sceneRow.tap()
        if !app.buttons["Done"].waitForExistence(timeout: 15) {
            snapshot(app, "\(prefix)27e scene did not open")
            XCTFail("the scene's sheet did not open")
        }
        let layoutPicker = button(app, containing: "Layout settings")
        scrolls = 0
        while !onScreen(app, layoutPicker) && scrolls < 6 { app.swipeUp(); scrolls += 1 }
        sleep(1)
        XCTAssertTrue(layoutPicker.exists, "no Layout in the scene's sheet")
        snapshot(app, "\(prefix)27e scene layout")
        tapDone(app)

        // The other tabs.
        for (name, shot) in [("Scenes", "30 scenes"), ("Photos", "31 photos"), ("AI", "32 ai"), ("Settings", "33 settings")] {
            tab(app, name).tap()
            sleep(3)
            snapshot(app, "\(prefix)\(shot)")
            if name == "Scenes" {
                app.buttons["Saved"].firstMatch.tap()
                sleep(3)
                snapshot(app, "\(prefix)30b saved scenes")
                app.buttons["Store"].firstMatch.tap()
            }
        }
        photos(app, prefix: prefix, frame: frame)
        tab(app, "Frames").tap()
    }

    /// An album: made, a photo uploaded through the system picker (ios/bin/ui-test
    /// adds one with a location to the simulator), its info, then played on a frame.
    @MainActor
    func photos(_ app: XCUIApplication, prefix: String, frame: String) {
        let album = "Tour \(Int(Date().timeIntervalSince1970) % 100_000)"
        tab(app, "Photos").tap()
        barButton(app, "Add").tap()
        button(app, containing: "New album").tap()
        let name = app.alerts.textFields.firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.typeText(album)
        app.alerts.buttons["Create"].tap()
        let albumCell = button(app, containing: album)
        XCTAssertTrue(albumCell.waitForExistence(timeout: 15), "the album did not show")
        // New albums go last; a lazy grid says "hittable" for a cell under the tab bar.
        app.swipeUp()
        app.swipeUp()
        albumCell.tap()
        XCTAssertTrue(app.navigationBars[album].waitForExistence(timeout: 10))

        // The system picker runs in its own process; its grid is the app's to tap.
        barButton(app, "Add").tap()
        button(app, containing: "Add photos").tap()
        // The picker's cells read "Photo, <date>" (the tab bar's "Photos" has no comma).
        let picked = app.images.matching(NSPredicate(format: "label BEGINSWITH 'Photo,'")).firstMatch
        let pickerShown = picked.waitForExistence(timeout: 20)
        sleep(1)
        snapshot(app, "\(prefix)40 photo picker")
        if pickerShown {
            picked.tap()
            // The picker's confirm button ("Done"), not the album's own Add behind it.
            let done = app.buttons.matching(NSPredicate(format: "identifier == 'Add' AND label == 'Done'")).firstMatch
            if done.waitForExistence(timeout: 5) { done.tap() }
            sleep(6) // the upload
        } else {
            XCTFail("no photo in the picker")
            app.buttons["Cancel"].firstMatch.tap()
        }
        snapshot(app, "\(prefix)41 album")

        // One photo: the viewer, then its info (the location the upload kept).
        let photo = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] '.jp'")).firstMatch
        if photo.waitForExistence(timeout: 10) {
            XCTAssertEqual(photo.value as? String, "has a location", "the location pin is not told")
            photo.tap()
            sleep(2)
            snapshot(app, "\(prefix)42 photo")
            if app.buttons["Info"].waitForExistence(timeout: 5) {
                app.buttons["Info"].tap()
                sleep(2)
                snapshot(app, "\(prefix)43 photo info")
                app.buttons["Done"].firstMatch.tap()
                sleep(1)
            }
            app.buttons["Done"].firstMatch.tap()
            sleep(1)
        } else {
            XCTFail("the uploaded photo did not show")
        }

        // Play the album on the frame.
        barButton(app, "Add").tap()
        button(app, containing: "Play on a frame").tap()
        XCTAssertTrue(app.navigationBars["Play \(album)"].waitForExistence(timeout: 10))
        // The sheet's own Frame picker (the tab bar has a "Frames").
        let picker = app.collectionViews.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Frame'")).firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 5), "no frame picker")
        picker.tap()
        let choice = app.buttons.matching(NSPredicate(format: "label == %@", frame)).firstMatch
        let menuChoice = app.menuItems[frame].firstMatch
        if menuChoice.waitForExistence(timeout: 3) { menuChoice.tap() } else if choice.waitForExistence(timeout: 3) { choice.tap() }
        sleep(1)
        snapshot(app, "\(prefix)44 play album")
        let play = button(app, containing: "Play on frame")
        XCTAssertTrue(play.isEnabled, "no frame chosen")
        play.tap()
        // The sheet closes when the frame has it (the cloud saves a scene first).
        let sheet = app.navigationBars["Play \(album)"]
        let closed = NSPredicate(format: "exists == false")
        XCTAssertEqual(XCTWaiter().wait(for: [expectation(for: closed, evaluatedWith: sheet)], timeout: 150), .completed,
                       "the album was not played")
        sleep(2)
        snapshot(app, "\(prefix)45 album played")
        goBack(app)

        // The frame, showing the photo the phone uploaded.
        tab(app, "Frames").tap()
        sleep(20) // the frame renders the album
        app.swipeDown()
        sleep(5)
        snapshot(app, "\(prefix)46 frame with album")
    }
}
