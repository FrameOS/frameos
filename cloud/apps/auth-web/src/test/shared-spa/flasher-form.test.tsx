// @vitest-environment jsdom
//
// flash.frameos.net's form (cloud/docs/flasher.md): what is typed into it. The
// page lives in cloud-frontend/, which has no test runner, so it is tested from
// auth-web's vitest across the package boundary.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FlasherApp } from "../../../../../../cloud-frontend/src/flasher/FlasherApp";
import { flasherLogic } from "../../../../../../cloud-frontend/src/flasher/flasherLogic";
import { initKea } from "../../../../../../frontend/src/initKea";

const browserZone = vi.hoisted(() => ({ value: "Europe/Brussels" as string | undefined }));
vi.mock("../../../../../../cloud-frontend/src/lib/browser-time-zone", () => ({
  browserTimeZone: () => browserZone.value,
}));
const usbProvisionWifi = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../frontend/src/models/embeddedUsbLogsModel", async (original) => ({
  ...(await original<object>()),
  usbProvisionWifi,
}));

function renderFlasher(zone: string | undefined) {
  browserZone.value = zone;
  // As main.tsx does: the address is the form's, not a router's.
  initKea({ memoryRouter: true });
  render(<FlasherApp />);
}

beforeEach(() => {
  usbProvisionWifi.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "serial", { value: {}, configurable: true });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  Reflect.deleteProperty(navigator, "serial");
  vi.unstubAllGlobals();
});

describe("the flasher's Wi-Fi passwords", () => {
  it("are masked until their own eye is pressed, and masked again after", () => {
    renderFlasher("Europe/Brussels");
    const setup = screen.getByLabelText<HTMLInputElement>("Wi-Fi password");
    const tools = screen.getByLabelText<HTMLInputElement>("Password");
    fireEvent.change(setup, { target: { value: "correct horse" } });
    expect([setup.type, tools.type]).toEqual(["password", "password"]);

    fireEvent.click(within(setup.parentElement!).getByRole("button", { name: "Show the password" }));
    expect([setup.type, tools.type]).toEqual(["text", "password"]);
    expect(setup.value).toBe("correct horse");

    fireEvent.click(within(setup.parentElement!).getByRole("button", { name: "Hide the password" }));
    expect(setup.type).toBe("password");
  });

  // Until 2026-12-15 Set Wi-Fi emptied the field before it read it, and the
  // board was given the network with no password.
  it("reach the board from Board tools, and the field empties once they have", async () => {
    renderFlasher("Europe/Brussels");
    const password = screen.getByLabelText<HTMLInputElement>("Password");
    const network = screen.getAllByLabelText<HTMLInputElement>("Wi-Fi network").at(-1)!;
    fireEvent.change(network, { target: { value: "Home" } });
    fireEvent.change(password, { target: { value: "correct horse" } });
    usbProvisionWifi.mockRejectedValueOnce(new Error("the cable came out"));

    const set = screen.getByRole("button", { name: "Set Wi-Fi" });
    fireEvent.click(set);
    expect(await screen.findByText(/the cable came out/)).toBeTruthy();
    expect(usbProvisionWifi.mock.calls[0]?.slice(1, 3)).toEqual(["Home", "correct horse"]);
    expect(password.value).toBe("correct horse");

    fireEvent.click(set);
    await waitFor(() => expect(password.value).toBe(""));
    expect(usbProvisionWifi.mock.calls[1]?.slice(1, 3)).toEqual(["Home", "correct horse"]);
  });
});

describe("the flasher's time zone", () => {
  const zones = () => screen.getByRole<HTMLSelectElement>("combobox", { name: /^Time zone/ });

  it("is picked from a list, the browser's to start with", () => {
    renderFlasher("Europe/Brussels");
    expect(zones().value).toBe("Europe/Brussels");
    expect(flasherLogic.values.choices.timeZone).toBe("Europe/Brussels");

    fireEvent.change(zones(), { target: { value: "America/New_York" } });
    expect(flasherLogic.values.choices.timeZone).toBe("America/New_York");
  });

  it("offers a browser's zone the list does not have", () => {
    renderFlasher("Mars/Olympus_Mons");
    expect(zones().value).toBe("Mars/Olympus_Mons");
    expect(zones().options[0]?.value).toBe("Mars/Olympus_Mons");
  });

  it("is UTC where the browser tells none", () => {
    renderFlasher(undefined);
    expect(zones().value).toBe("UTC");
    expect(flasherLogic.values.choices.timeZone).toBe("UTC");
  });
});

describe("the flasher's scenes on a board with no microphone", () => {
  const sample = (name: string, needs: string[] = []) => ({
    name,
    title: name,
    description: "",
    category: "Notes & tools",
    needs,
    bytes: 1024,
    scenes: 1,
    file: `${name}.json`,
    thumb: null,
    store: name === "Scene store",
  });
  const listed = () =>
    flasherLogic.values.sampleGroups.flatMap((group) => group.rows.map((row) => row.sample.name));

  it("leaves a scene that records out of the list, the presets and what is sent", () => {
    renderFlasher("Europe/Brussels");
    const { actions } = flasherLogic;
    actions.setBoard("seeed_reterminal_e1004");
    actions.setSamples(
      [sample("Scene store", ["touch"]), sample("Clock"), sample("Voice memos", ["microphone"])] as never,
      null,
    );
    expect(flasherLogic.values.boardKind.microphone).toBe(false);
    expect(listed()).toEqual(["Scene store", "Clock"]);
    actions.applyPreset("everything", true);
    expect(flasherLogic.values.picked).not.toContain("Voice memos");
    // A pick kept from a board that has one does not go to this one.
    actions.setPicks(["Clock", "Voice memos"], null, []);
    expect(flasherLogic.values.chosenScenes.samples.map((entry) => entry.name)).toEqual(["Scene store", "Clock"]);

    actions.setBoard("seeed_reterminal_e1002");
    expect(flasherLogic.values.boardKind.microphone).toBe(true);
    expect(listed()).toContain("Voice memos");
    expect(flasherLogic.values.chosenScenes.samples.map((entry) => entry.name)).toContain("Voice memos");
  });
});

describe("the flasher's layouts", () => {
  const layout = (name: string, devices: string[] = [], since: string | null = null, id = name) => ({
    name: `${name} layout`,
    title: name,
    description: "",
    id,
    desktop: false,
    devices,
    bytes: 1024,
    file: `${name}.json`,
    thumb: null,
    since,
  });
  const readers = ["seeed_reterminal_sticky", "xteink_x4_pro"];
  const all = [layout("Contents", readers, "2026.12.8"), layout("Pocket apps", readers), layout("Top bar")];
  const chosen = () => flasherLogic.values.chosenLayouts.map((entry) => entry.title);
  const radio = (name: RegExp) => screen.getByRole<HTMLInputElement>("radio", { name });

  it("are the board's own to start with, any number of them, one the default", async () => {
    renderFlasher("Europe/Brussels");
    await waitFor(() => expect(flasherLogic.values.samples).not.toBeNull());
    const { actions } = flasherLogic;
    act(() => {
      actions.setBoard("xteink_x4_pro");
      actions.setLayouts(all);
      actions.setSamples([], null);
    });
    expect(chosen()).toEqual(["Contents", "Pocket apps"]);
    expect(radio(/^Contents/).checked).toBe(true);

    fireEvent.click(radio(/^Pocket apps/));
    expect(flasherLogic.values.defaultLayout?.title).toBe("Pocket apps");
    fireEvent.click(screen.getByRole("button", { name: /^Layouts/ }));
    fireEvent.click(await screen.findByRole("option", { name: /Top bar/ }));
    expect(chosen()).toEqual(["Contents", "Pocket apps", "Top bar"]);
    // The list stays open for the next; the default goes to another with its tick.
    fireEvent.click(screen.getByRole("option", { name: /Pocket apps/ }));
    expect(chosen()).toEqual(["Contents", "Top bar"]);
    expect(flasherLogic.values.defaultLayout?.title).toBe("Contents");
    fireEvent.click(radio(/^No layout/));
    expect(flasherLogic.values.defaultLayout).toBeNull();
    expect(chosen()).toEqual(["Contents", "Top bar"]);

    // Ticked by hand: kept, as far as another board can wear them.
    act(() => actions.setBoard("seeed_reterminal_e1002"));
    expect(chosen()).toEqual(["Top bar"]);
  });

  it("follow the set of scenes, until ticked by hand", () => {
    renderFlasher("Europe/Brussels");
    const { actions } = flasherLogic;
    const worn = () => flasherLogic.values.defaultLayout?.title;
    act(() => {
      actions.setBoard("seeed_reterminal_sticky");
      actions.setLayouts([
        layout("Contents", readers, "2026.12.8", "layout-contents"),
        layout("Pocket apps", readers, null, "layout-reterminal-sticky"),
        layout("Top bar", [], null, "layout-top-bar"),
      ]);
      actions.setSamples([], null);
    });
    expect(chosen()).toEqual(["Contents", "Pocket apps"]);
    act(() => actions.applyPreset("interactive", true));
    expect(chosen()).toEqual(["Pocket apps"]);
    act(() => actions.applyPreset("paper", true));
    expect(chosen()).toEqual(["Contents"]);
    // Scenes ticked by hand from there, and the release's listing, change none.
    act(() => {
      actions.togglePicked("Clock");
      actions.setRelease("v2026.12.8");
    });
    expect(chosen()).toEqual(["Contents"]);
    act(() => actions.applyPreset("everything", true));
    expect(chosen()).toEqual(["Contents", "Pocket apps", "Top bar"]);
    expect(worn()).toBe("Contents");
    act(() => actions.applyPreset("best", true));
    expect(chosen()).toEqual(["Contents", "Pocket apps"]);

    act(() => {
      actions.pickLayouts(["Top bar layout"]);
      actions.applyPreset("apps", true);
    });
    expect(chosen()).toEqual(["Top bar"]);
  });

  it("wait for a release that runs them", () => {
    renderFlasher("Europe/Brussels");
    const { actions } = flasherLogic;
    act(() => {
      actions.setBoard("seeed_reterminal_sticky");
      actions.setLayouts(all);
      actions.setRelease("v2026.12.7");
    });
    expect(chosen()).toEqual(["Pocket apps"]);
    expect(flasherLogic.values.defaultLayout?.title).toBe("Pocket apps");
    act(() => actions.setRelease("v2026.12.8"));
    expect(chosen()).toEqual(["Contents", "Pocket apps"]);
    expect(flasherLogic.values.defaultLayout?.title).toBe("Contents");
  });
});

describe("the flasher's sets of scenes", () => {
  const preset = () => flasherLogic.values.preset;

  it("start a board on its own set, until another is picked", () => {
    renderFlasher("Europe/Brussels");
    const { actions } = flasherLogic;
    expect(preset()).toBe("starter");
    actions.setBoard("seeed_reterminal_sticky");
    expect(preset()).toBe("best");
    // A board with no set of its own has no such button.
    actions.setBoard("seeed_reterminal_e1002");
    expect(preset()).toBe("starter");
    // One picked by hand stays on the next board.
    actions.applyPreset("apps", true);
    actions.setBoard("xteink_x4_pro");
    expect(preset()).toBe("apps");
    // Unless that board does not have it.
    actions.applyPreset("best", true);
    actions.setBoard("seeed_reterminal_e1002");
    expect(preset()).toBe("starter");
    actions.setBoard("seeed_reterminal_sticky");
    expect(preset()).toBe("best");
  });

  it("say on their buttons how many scenes each ticks", () => {
    renderFlasher("Europe/Brussels");
    const { actions } = flasherLogic;
    const sample = (name: string, store = false) => ({
      name,
      title: name,
      description: "",
      category: "Clocks & time",
      needs: [],
      bytes: 1024,
      scenes: 1,
      file: `${name}.json`,
      thumb: null,
      store,
    });
    act(() => {
      actions.setBoard("seeed_reterminal_e1002");
      actions.setSamples([sample("Scene store", true), sample("Clock"), sample("Weather"), sample("Other")], null);
    });
    const sets = screen.getByRole("group", { name: "Pick a set of scenes" });
    for (const button of within(sets).getAllByRole("button")) {
      const said = Number(/\d+$/.exec(button.textContent ?? "")?.[0]);
      fireEvent.click(button);
      expect(flasherLogic.values.chosenScenes.scenes, button.textContent ?? "").toBe(said);
    }
    expect(within(sets).getByRole("button", { name: "Everything 4" })).toBeTruthy();
    expect(within(sets).getByRole("button", { name: "Only the Scene store 1" })).toBeTruthy();
  });

  it("send a network's name as it is typed, spaces and all", () => {
    renderFlasher("Europe/Brussels");
    fireEvent.change(screen.getAllByLabelText("Wi-Fi network")[0]!, { target: { value: "Cafe Wifi " } });
    expect(flasherLogic.values.choices.wifi?.ssid).toBe("Cafe Wifi ");
  });
});

describe("the flasher's address", () => {
  const sample = (name: string, store = false) => ({
    name,
    title: name,
    description: "",
    category: "Clocks & time",
    needs: [],
    bytes: 1024,
    scenes: 1,
    file: `${name}.json`,
    thumb: null,
    store,
  });
  const layout = (name: string, id = name) => ({
    name,
    title: name,
    description: "",
    id,
    desktop: false,
    devices: [],
    bytes: 1024,
    file: `${name}.json`,
    thumb: null,
    since: null,
  });
  const index = {
    samples: [sample("Scene store", true), sample("Clock"), sample("Weather, painted"), sample("Word clock")],
    layouts: [layout("Pocket apps", "layout-reterminal-sticky"), layout("Top bar"), layout("Desk")],
  };
  const says = (hash: string) => waitFor(() => expect(window.location.hash).toBe(hash));
  const names = (entries: { name: string }[]) => entries.map((entry) => entry.name);

  async function open(address: string) {
    window.history.replaceState(null, "", address);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => Response.json(String(url).endsWith("index.json") ? index : {})),
    );
    renderFlasher("Europe/Brussels");
    await waitFor(() => expect(flasherLogic.values.samples).toHaveLength(4));
  }
  /** The same address in a new page. */
  async function reopen() {
    const address = window.location.href;
    cleanup();
    await open(address);
  }

  it("says a board picked in one field, and nothing when nothing is changed", async () => {
    await open("/flash");
    fireEvent.change(screen.getByRole("combobox", { name: /^Board/ }), {
      target: { value: "seeed_reterminal_e1002" },
    });
    await says("#board=seeed_reterminal_e1002");
    expect(window.location.pathname).toBe("/flash");
    fireEvent.change(screen.getByRole("combobox", { name: /^Board/ }), { target: { value: "" } });
    await says("");
  });

  it("adds a field for each choice changed, and takes it away with the change", async () => {
    await open("/#board=seeed_reterminal_e1002");
    const name = screen.getByLabelText(/^Name/);
    fireEvent.change(name, { target: { value: "Anna & Bo's / 1+1" } });
    fireEvent.change(screen.getByRole("combobox", { name: /^Time zone/ }), { target: { value: "America/New_York" } });
    act(() => flasherLogic.actions.applyPreset("everything", true));
    await says("#board=seeed_reterminal_e1002&name=Anna+%26+Bo%27s+/+1%2B1&timezone=America/New_York&preset=everything");
    await reopen();
    expect(flasherLogic.values.choices).toMatchObject({ name: "Anna & Bo's / 1+1", timeZone: "America/New_York" });
    expect(flasherLogic.values.preset).toBe("everything");

    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "FrameOS" } });
    await says("#board=seeed_reterminal_e1002&timezone=America/New_York&preset=everything");
  });

  it("keeps scenes ticked by hand, in one field", async () => {
    await open("/#board=seeed_reterminal_e1002");
    act(() => flasherLogic.actions.setPicks(["Scene store", "Clock"], "starter", []));
    act(() => flasherLogic.actions.togglePicked("Weather, painted"));
    await says("#board=seeed_reterminal_e1002&scenes=Clock,Weather%2C+painted");
    const layouts = names(flasherLogic.values.chosenLayouts);
    await reopen();
    expect(flasherLogic.values.preset).toBeNull();
    expect(names(flasherLogic.values.chosenScenes.samples)).toEqual(["Scene store", "Clock", "Weather, painted"]);
    expect(names(flasherLogic.values.chosenLayouts)).toEqual(layouts);
    await says("#board=seeed_reterminal_e1002&scenes=Clock,Weather%2C+painted");
  });

  it("keeps the layouts ticked and the default among them", async () => {
    await open("/#board=seeed_reterminal_e1002");
    expect(names(flasherLogic.values.chosenLayouts)).toEqual(["Pocket apps"]);
    act(() => flasherLogic.actions.setDefaultLayout(""));
    await says("#board=seeed_reterminal_e1002&layout=");
    await reopen();
    expect(names(flasherLogic.values.chosenLayouts)).toEqual(["Pocket apps"]);
    expect(flasherLogic.values.defaultLayout).toBeNull();

    act(() => flasherLogic.actions.pickLayouts(["Top bar", "Desk"]));
    act(() => flasherLogic.actions.setDefaultLayout("Desk"));
    await says("#board=seeed_reterminal_e1002&layouts=Top+bar,Desk&layout=Desk");
    await reopen();
    expect(names(flasherLogic.values.chosenLayouts)).toEqual(["Top bar", "Desk"]);
    expect(flasherLogic.values.defaultLayout?.name).toBe("Desk");
  });

  it("keeps the panel and pins of another board", async () => {
    await open("/#board=custom");
    act(() => {
      flasherLogic.actions.setPanel("EPD_7in5_V2");
      flasherLogic.actions.setPins("rst=5,dc=4");
    });
    await says("#board=custom&panel=EPD_7in5_V2&pins=rst%3D5%2Cdc%3D4");
    await reopen();
    expect(flasherLogic.values.choices).toMatchObject({ board: "custom", panel: "EPD_7in5_V2", pins: "rst=5,dc=4" });
  });

  it("never says the Wi-Fi", async () => {
    await open("/");
    fireEvent.change(screen.getAllByLabelText("Wi-Fi network")[0]!, { target: { value: "Home" } });
    fireEvent.change(screen.getByLabelText("Wi-Fi password"), { target: { value: "correct horse" } });
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Kitchen" } });
    await says("#name=Kitchen");
  });

  it("goes over a ?board= link, and only where they differ", async () => {
    await open("/?board=xteink_x4_pro");
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Reader" } });
    await says("#name=Reader");
    act(() => flasherLogic.actions.setBoard("seeed_reterminal_e1002"));
    await says("#board=seeed_reterminal_e1002&name=Reader");
    expect(window.location.search).toBe("?board=xteink_x4_pro");
    await reopen();
    expect(flasherLogic.values.board).toBe("seeed_reterminal_e1002");
  });

  it("ignores what the page does not offer", async () => {
    await open("/#board=nope&panel=x&timezone=Mars/Base&preset=best&layouts=Gone&other=1&name=%E0%A4%A");
    expect(flasherLogic.values.board).toBe("");
    expect(flasherLogic.values.preset).toBe("starter");
    expect(flasherLogic.values.choices.timeZone).toBe("Europe/Brussels");
    expect(flasherLogic.values.chosenLayouts).toEqual([]);
  });

  it("is read again when another link is pasted over it", async () => {
    await open("/#board=seeed_reterminal_e1002&name=One");
    act(() => {
      window.history.replaceState(null, "", "/#board=xteink_x4_pro");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(flasherLogic.values.choices).toMatchObject({ board: "xteink_x4_pro", name: "FrameOS" });
    await says("#board=xteink_x4_pro");
  });
});
