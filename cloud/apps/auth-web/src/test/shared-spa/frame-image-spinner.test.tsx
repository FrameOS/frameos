// @vitest-environment jsdom
//
// A frame image's loading spinner says "working on it": the image is on its
// way, or the frame is making a new one. It is drawn on the picture's own
// corner, so where a picture is fitted into a box of another shape (the
// Preview page) the corner is worked out from the picture, not the box.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FrameImage, pictureRect } from "../../../../../../frontend/src/components/FrameImage";
import { initKea } from "../../../../../../frontend/src/initKea";
import { framesModel } from "../../../../../../frontend/src/models/framesModel";
import type { FrameId, FrameType } from "../../../../../../frontend/src/types";

type TestWindow = Window & { FRAMEOS_EMBEDDED_NO_BACKEND?: boolean };
const testWindow = window as TestWindow;

function cloudFrame(id: string, fields: Partial<FrameType> = {}): FrameType {
  return {
    id: id as unknown as FrameId,
    name: `Frame ${id}`,
    width: 2560,
    height: 1440,
    status: "active",
    connected: false,
    ...fields,
  } as unknown as FrameType;
}

function renderLoaded(frame: FrameType): void {
  act(() => {
    framesModel.actions.addFrame(frame);
  });
  const { container } = render(<FrameImage frameId={frame.id} refreshable={false} objectFit="contain" />);
  const image = container.querySelector("img");
  expect(image).not.toBeNull();
  fireEvent.load(image!);
}

beforeEach(() => {
  testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no network in this test"))));
  initKea();
  framesModel.mount();
});

afterEach(() => {
  cleanup();
  framesModel.unmount();
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
  vi.unstubAllGlobals();
});

describe("the frame image's loading spinner", () => {
  it("spins while the image loads and stops once it is in, on a cloud frame too", () => {
    const frame = cloudFrame("8f0c2a4e-0000-4000-8000-000000000001");
    act(() => {
      framesModel.actions.addFrame(frame);
    });
    const { container } = render(<FrameImage frameId={frame.id} refreshable={false} objectFit="contain" />);
    expect(screen.queryByTestId("frame-image-loading")).not.toBeNull();
    fireEvent.load(container.querySelector("img")!);
    // A cloud frame's status is its enrollment ("active"), never "ready":
    // the old "any status but ready" rule kept every cloud image spinning.
    expect(screen.queryByTestId("frame-image-loading")).toBeNull();
  });

  it("spins while the frame is busy making a new picture, not while it is offline", () => {
    renderLoaded(cloudFrame("8f0c2a4e-0000-4000-8000-000000000002", { status: "rendering" }));
    expect(screen.queryByTestId("frame-image-loading")).not.toBeNull();
    cleanup();
    renderLoaded(cloudFrame("8f0c2a4e-0000-4000-8000-000000000003", { status: "offline" }));
    expect(screen.queryByTestId("frame-image-loading")).toBeNull();
  });

  it("has no chip behind it", () => {
    const frame = cloudFrame("8f0c2a4e-0000-4000-8000-000000000004", { status: "rendering" });
    act(() => {
      framesModel.actions.addFrame(frame);
    });
    render(<FrameImage frameId={frame.id} refreshable={false} objectFit="contain" />);
    const spot = screen.getByTestId("frame-image-loading");
    expect(spot.className).not.toMatch(/\bbg-|\bring-|\bshadow-|backdrop-blur/);
  });
});

describe("pictureRect", () => {
  const box = { left: 480, top: 24, right: 480 + 1144, bottom: 24 + 883 };

  it("finds a wide picture letterboxed by contain", () => {
    // The Preview page: a 16:9 picture in a box taller than it.
    const picture = pictureRect(box, { width: 2560, height: 1440 }, "contain");
    expect(picture.left).toBeCloseTo(480);
    expect(picture.right).toBeCloseTo(480 + 1144);
    expect(picture.bottom - picture.top).toBeCloseTo((1144 * 1440) / 2560);
    expect(picture.top).toBeCloseTo(24 + (883 - (1144 * 1440) / 2560) / 2);
  });

  it("finds a tall picture pillarboxed by contain", () => {
    const picture = pictureRect(box, { width: 480, height: 800 }, "contain");
    expect(picture.top).toBeCloseTo(24);
    expect(picture.bottom).toBeCloseTo(24 + 883);
    expect(picture.right - picture.left).toBeCloseTo((883 * 480) / 800);
    expect(picture.left).toBeCloseTo(480 + (1144 - (883 * 480) / 800) / 2);
  });

  it("is the whole box for any other fit, or before the picture's size is known", () => {
    expect(pictureRect(box, { width: 2560, height: 1440 }, "cover")).toEqual(box);
    expect(pictureRect(box, { width: 2560, height: 1440 }, "fill")).toEqual(box);
    expect(pictureRect(box, { width: 0, height: 0 }, "contain")).toEqual(box);
  });
});
