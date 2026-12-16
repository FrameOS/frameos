import XCTest

/// Add frame through the screens, on each plane: a frame linked to a cloud by
/// the code it shows ("Confirm it is you" on the way), one adopted by a
/// self-hosted backend, and a virtual one. The plane is a stand-in in the test
/// itself, so these run on every CI build; the Android app's AddFrameTest is
/// the same.
final class AddFrameUITests: XCTestCase {
    private var plane: StandInCloud!

    override func setUp() async throws {
        continueAfterFailure = false
        plane = try StandInCloud([:])
    }

    override func tearDown() async throws { plane.stop() }

    /// A page's one button of that name. The bar's back button may say the same.
    @MainActor
    func press(_ app: XCUIApplication, _ title: String) {
        let button = button(app, containing: title)
        XCTAssertTrue(button.waitForExistence(timeout: 10), "no \(title)")
        var tries = 0
        while !onScreen(app, button) && tries < 6 { nudge(app, up: true); tries += 1 }
        button.tap()
    }

    /// A field shows these words, with the keyboard still up.
    @MainActor
    func waitForValue(_ field: XCUIElement, _ words: String, file: StaticString = #filePath, line: UInt = #line) {
        let shown = expectation(for: NSPredicate(format: "value == %@", words), evaluatedWith: field)
        XCTAssertEqual(XCTWaiter().wait(for: [shown], timeout: 10), .completed,
                       "the field shows \(field.value ?? "nothing"), not \(words)", file: file, line: line)
    }

    @MainActor
    func testLinksAFrameByItsCode() async throws {
        let address = try await plane.start()
        plane.answer("/api/auth/login", "{}")
        plane.answer("/api/account/security", #"{"email":"owner@example.com"}"#)
        plane.answer("/api/frames", #"{"frames":[]}"#)
        plane.answer("/api/device/request?user_code=AAAAAAAA", #"{"error":"invalid_user_code"}"#, status: 404)
        plane.answer("/api/device/request?user_code=H7LUJLWN", """
        {"client_kind":"frame","local_origin":"http://uus2w.local:8787","public_display_name":"uus2w","status":"pending","user_code":"H7LU-JLWN"}
        """)
        plane.answer("/api/device/authorize", """
        {"error":"reauth_required","reauth":{"methods":{"password":true,"code":false,"passkey":false,"sign_in":false}}}
        """, status: 403)
        plane.answer("/api/auth/reauth", "{}")

        let app = launchClean()
        waitForText(app, "Control your frames")
        let other = button(app, containing: "Use another cloud address")
        while !onScreen(app, other) { app.swipeUp() }
        sleep(1)
        other.tap()
        let cloud = app.textFields["Cloud address"]
        XCTAssertTrue(cloud.waitForExistence(timeout: 5))
        cloud.tap()
        cloud.press(forDuration: 1.2)
        if app.menuItems["Select All"].waitForExistence(timeout: 2) { app.menuItems["Select All"].tap() }
        cloud.typeText(address.absoluteString)
        type(app.textFields["Email"], "owner@example.com")
        type(app.secureTextFields["Password"], "hunter22")
        app.buttons["Sign in"].tap()

        waitForText(app, "No frames yet")
        snapshot(app, "a10 no frames")
        barButton(app, "Add frame").tap()
        waitForText(app, "Link a frame that already runs")
        snapshot(app, "a11 add frame, cloud")
        press(app, "Link a frame that already runs")
        // No such code: said under the field.
        let code = app.textFields["Code from the frame"]
        type(code, "aaaaaaaa")
        press(app, "Find frame")
        waitForText(app, "No frame is waiting with that code.")
        code.tap()
        code.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 8) + "h7lujlwnx")
        // The key too many is gone from the field at once, not when the keyboard goes.
        waitForValue(code, "H7LUJLWN")
        snapshot(app, "a12 link a frame")
        press(app, "Find frame")
        waitForText(app, "uus2w")
        snapshot(app, "a13 the frame waiting")
        press(app, "Link this frame")

        // Sudo mode asks, and the approval goes out again after the answer.
        waitForText(app, "Confirm it is you")
        plane.answer("/api/device/authorize", "{}")
        type(app.secureTextFields["Password"], "hunter22")
        app.buttons["Confirm"].tap()
        waitForText(app, "Approved.")
        snapshot(app, "a14 approved")

        // It enrolls: its page opens in place of these, and Back is the list.
        let frame = #"{"id":"f1","name":"uus2w","status":"active","width":800,"height":480,"created_at":"2026-12-16T01:00:00Z"}"#
        plane.answer("/api/frames", #"{"frames":[\#(frame)]}"#)
        plane.answer("/api/frames/f1", #"{"frame":\#(frame)}"#)
        waitForText(app, "Add scene")
        snapshot(app, "a15 the linked frame")
        goBack(app)
        XCTAssertTrue(app.navigationBars["Frames"].waitForExistence(timeout: 10))
    }

    @MainActor
    func testAdoptsAFrame() async throws {
        let address = try await plane.start()
        let port = try XCTUnwrap(address.port)
        plane.answer("/api/has_first_user", #"{"has_first_user":true}"#)
        plane.answer("/api/login", #"{"access_token":"jwt","token_type":"bearer"}"#)
        plane.answer("/api/projects", #"{"projects":[{"id":1}]}"#)
        plane.answer("/api/user/api_tokens", #"{"token":"fb_api_device","api_token":{"id":3}}"#)
        plane.answer("/api/user", #"{"email":"owner@example.com"}"#)
        plane.answer("/api/projects/1/frames", #"{"frames":[]}"#)
        plane.answer("/api/projects/1/settings", #"{"defaults":{"backendHost":"10.0.0.5"}}"#)
        plane.answer("/api/projects/1/frames/adopt", #"{"detail":"That code is not the one on the frame's screen"}"#, status: 400)

        let app = launchClean()
        waitForText(app, "Control your frames")
        let backend = button(app, containing: "Sign in to a self-hosted backend")
        while !onScreen(app, backend) { app.swipeUp() }
        sleep(1)
        backend.tap()
        type(app.textFields["frameos.local:8989"], address.absoluteString)
        type(app.textFields["Email"], "owner@example.com")
        type(app.secureTextFields["Password"], "hunter22")
        app.buttons["Sign in"].tap()

        waitForText(app, "No frames yet")
        barButton(app, "Add frame").tap()
        waitForText(app, "Adopt a frame that already runs")
        snapshot(app, "a20 add frame, backend")
        press(app, "Adopt a frame that already runs")
        waitForText(app, "10.0.0.5:\(port)")
        // What the frame's QR code says fills the address, the port and the code.
        let host = app.textFields["frame.local or 10.0.0.42"]
        type(host, "10.0.0.42:8787 123 456")
        waitForValue(host, "10.0.0.42")
        waitForValue(app.textFields["Port (8787, or 80 for an ESP32)"], "8787")
        waitForValue(app.textFields["Six-digit code"], "123456")
        snapshot(app, "a21 adopt a frame")
        press(app, "Adopt frame")
        waitForText(app, "That code is not the one on the frame's screen")
        snapshot(app, "a22 refused")
        let frame = #"{"id":7,"name":"Hallway","status":"ready","width":800,"height":480,"scenes":[]}"#
        plane.answer("/api/projects/1/frames/adopt", #"{"frame":\#(frame)}"#)
        plane.answer("/api/projects/1/frames", #"{"frames":[\#(frame)]}"#)
        plane.answer("/api/projects/1/frames/7", #"{"frame":\#(frame)}"#)
        press(app, "Adopt frame")
        waitForText(app, "Add scene")
        snapshot(app, "a23 the adopted frame")
        goBack(app)

        // And a virtual one, with its link.
        let virtual = #"{"id":8,"name":"Wall","width":800,"height":480,"device_config":{"viewToken":"abc"}}"#
        plane.answer("/api/projects/1/frames/new", #"{"frame":\#(virtual)}"#)
        plane.answer("/api/projects/1/frames/8", #"{"frame":\#(virtual)}"#)
        XCTAssertTrue(app.navigationBars["Frames"].waitForExistence(timeout: 10))
        barButton(app, "Add frame").tap()
        waitForText(app, "Adopt a frame that already runs")
        press(app, "Virtual frame")
        XCTAssertTrue(app.buttons["Create frame"].waitForExistence(timeout: 10))
        snapshot(app, "a24 virtual frame")
        press(app, "Create frame")
        waitForText(app, "Wall is ready")
        waitForText(app, "/api/frames/8/virtual/page?k=abc")
        snapshot(app, "a25 virtual frame, its link")
    }
}
