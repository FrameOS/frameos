// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VerifyEmailForm } from "./VerifyEmailForm";

vi.mock("posthog-js", () => ({ default: { capture: vi.fn() } }));

const fetchMock = vi.fn<typeof fetch>();
const assign = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("location", { ...window.location, assign });
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  assign.mockReset();
  vi.unstubAllGlobals();
});

function confirmWith(password: string) {
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: password },
  });
  fireEvent.click(screen.getByRole("button", { name: /confirm and sign in/i }));
}

describe("VerifyEmailForm", () => {
  // The link alone confirms nothing: the page sends the password with it,
  // and the answer is a sign-in, so there is no second form.
  it("sends the link's token with the password and goes where the answer says", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: true, redirect: "/my-scenes?tab=private" }),
    );
    render(
      <VerifyEmailForm
        loginHref="/login?return_to=%2Fmy-scenes%3Ftab%3Dprivate"
        returnTo="/my-scenes?tab=private"
        token="frev_token"
      />,
    );
    confirmWith("a long enough password");

    await vi.waitFor(() => {
      expect(assign).toHaveBeenCalledWith("/my-scenes?tab=private");
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/verify-email", {
      body: JSON.stringify({
        password: "a long enough password",
        token: "frev_token",
        return_to: "/my-scenes?tab=private",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
  });

  it("asks for the password before anything is sent", () => {
    render(<VerifyEmailForm loginHref="/login" token="frev_token" />);
    expect(
      (screen.getByLabelText("Password") as HTMLInputElement).required,
    ).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says a wrong password is wrong, keeps the form and offers a new password", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "wrong_password" }, { status: 401 }),
    );
    render(<VerifyEmailForm loginHref="/login" token="frev_token" />);
    confirmWith("not the password");

    expect((await screen.findByRole("alert")).textContent).toContain(
      "not the password this account was created with",
    );
    expect(assign).not.toHaveBeenCalled();
    // Still the form: the link is as good as it was.
    expect(screen.getByLabelText("Password")).toBeDefined();
    expect(
      screen.getByRole("link", { name: "Choose a new password" }).getAttribute("href"),
    ).toBe("/reset");
  });

  it("says to wait when there were too many tries", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "rate_limited", retry_after: 600 }, { status: 429 }),
    );
    render(<VerifyEmailForm loginHref="/login" token="frev_token" />);
    confirmWith("a long enough password");

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Too many attempts",
    );
    expect(screen.getByLabelText("Password")).toBeDefined();
  });

  it("sends a spent or expired link to the sign-in page", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "invalid_token" }, { status: 400 }),
    );
    render(<VerifyEmailForm loginHref="/login?return_to=%2Fstore" token="frev_token" />);
    confirmWith("a long enough password");

    expect(
      (await screen.findByRole("link", { name: "Go to sign in" })).getAttribute("href"),
    ).toBe("/login?return_to=%2Fstore");
    expect(screen.queryByLabelText("Password")).toBeNull();
  });
});
