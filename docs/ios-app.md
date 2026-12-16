# The iOS app

`ios/` is a native app (SwiftUI, iOS 17 and up) for both control planes. What
it does, which routes it calls and how it stays in step with the workspace is
the same for the Android app and is in **`docs/mobile-apps.md`**: read that
first. This page has what is the iOS app's alone. Building and running it is
in `ios/README.md`; App Store submission, TestFlight and the guidelines are in
`docs/ios-app-store.md`.

## Where things are

Services, contract readers and the generated tables are in `ios/FrameOSKit`,
a package with no UI that builds and tests without Xcode. Screens live in
`ios/FrameOSUI`, their state in an `@Observable` model next to them (the kea
logic's place), the view a template. `ios/bin/test` and `ios/bin/check-ui`
run without Xcode; the **iOS app** workflow (`.github/workflows/ios.yml`)
builds the app for the simulator and runs its UI tests there (the sign-in
screen).

## Against a real plane

Skipped unless an address is given (`ios/README.md`):

- `BackendIntegrationTests` walks the backend path end to end (sign-up or
  sign-in, the token, a frame, an install through the MCP, settings, photos,
  the socket, sign-out); `ios/bin/test-backend` starts a throwaway backend
  with a user and two virtual frames for it.
- `CloudIntegrationTests` does the same signed in to a cloud you may write
  to (a local dev server): a store scene installed, activated and removed
  on a frame, settings, schedule, photos, the live socket, sign-out.
  `CloudProbeTests` checks a cloud read-only (the sign-in's Origin and error
  shapes, the public store).
- The UI tests' tour (`TourUITests`, `ios/bin/ui-test`) taps through the
  whole app on a simulator against either plane and keeps a screenshot of
  every screen. `AddFrameUITests` need no plane: theirs is a stand-in in the
  test (the kit tests' `StandInCloud`), so every CI run has them.

## On an iPad

One app for both, laid out by the width a screen gets
(`ios/FrameOSUI/Sources/FrameOSUI/Common/Layout.swift`), never by asking
what the device is: an iPad's Split View or sheet is a phone's width, a
phone on its side is a small iPad's, and the iPhone Duo is a phone folded
(its cover screen, 466 points) and a small iPad open (669 by 951).

- **Pictures** (a frame's, a scene's) go in a `FittedBox`: the box takes the
  width it is offered, the picture fits inside at its panel's shape, and a
  page caps the height. A portrait panel drawn at an iPad's full width was
  twice the screen's height. A grid gives every card one box shape (the
  frames' widest panel, 4:3 to 16:9), so a row of cards is one height.
- **Lists and forms** are `.readableWidth()`: rows at most 720 points wide,
  in the middle (the sign-in screen 540, the AI chat's messages 760). Logs
  keep the full width for their long lines.
- **From 600 points** (`ReadableWidth.wide`: an iPad but not its form
  sheets, the iPhone Duo open, a phone on its side, never a phone upright)
  the store is a grid of covers and the photo tiles are larger; the Add
  scene sheet is the larger "page" sheet where iOS has one.
- **The frame page** puts the picture, its status and the actions beside
  the list when it is that wide and wider than tall (any screen on its
  side); in one column the picture is at most 55% of the page's height.
- A photo opens over the whole screen.
- A sheet's one action stays on screen: an iPad's sheet is shorter than a
  phone's, and the store's install sheet had its Install button below the
  bottom (now pinned to it, the cover at most 220 points tall).

After changing a screen's layout, run the tour on an iPad and the iPhone
Duo too (`FRAMEOS_UITEST_DEVICE="iPad Pro 13-inch (M5)"`, `"iPhone Duo"`;
`ios/README.md`). The Duo simulator boots folded, on its cover screen, and
`simctl` cannot unfold it (powering a screen off or on does not). Its
cover screen draws the bar buttons, Back and the tabs in a rail down the
right edge, outside the navigation bar, and scrolls a sheet's bar away
with its content: the tour's `barButton`, `goBack`, `tapDone` and
`onScreen` (UITestSupport.swift) are for that.
