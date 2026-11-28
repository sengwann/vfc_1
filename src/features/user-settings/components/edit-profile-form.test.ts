import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ChangePasswordForm } from "./change-password-form";
import { EditProfileForm } from "./edit-profile-form";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../actions/change-password.action", () => ({ changePasswordAction: vi.fn() }));
vi.mock("../actions/update-profile.action", () => ({ updateProfileAction: vi.fn() }));

const profileForm = createElement(EditProfileForm, {
  initialName: "Test User",
  initialEmail: "user@example.test",
  initialPhone: "",
  initialDateOfBirth: "",
});

describe("rendered profile password field", () => {
  it("submits the password-bearing form by POST even without its client handler", () => {
    const markup = renderToStaticMarkup(profileForm);
    const form = markup.match(/<form\b[^>]*>[\s\S]*?<\/form>/)?.[0] ?? "";

    expect(form.match(/^<form\b[^>]*>/)?.[0]).toMatch(/^<form\b[^>]*\smethod="post"/i);
    expect(form).toMatch(/<input\b[^>]*\sname="currentPassword"/);

    const buttons = form.match(/<button\b[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatch(/\stype="submit"/);
    expect(buttons[0]).not.toMatch(/\sformmethod\b/i);
  });

  it("gives each settings password field its own ID and label", () => {
    const markup = renderToStaticMarkup(
      createElement(Fragment, null, profileForm, createElement(ChangePasswordForm)),
    );
    const passwordInputs = (markup.match(/<input\b[^>]*>/g) ?? []).filter(
      (input) => /\sname="currentPassword"/.test(input),
    );

    expect(passwordInputs.map((input) => /\sid="([^"]*)"/.exec(input)?.[1])).toEqual([
      "profile-current-password",
      "currentPassword",
    ]);
    expect(passwordInputs[0]).toMatch(/\saria-describedby="profile-current-password-hint"/);
    expect(markup).toMatch(/<label\b[^>]*\sfor="profile-current-password"/);
    expect(markup).toMatch(/<label\b[^>]*\sfor="currentPassword"/);
  });
});
