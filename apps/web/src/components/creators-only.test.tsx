// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { mount } from "@/test/dom";

// Production for the v1 launch: talent managers switched off.
vi.mock("@/lib/features", () => ({
  TALENT_MANAGERS_ENABLED: false,
  isSelectableRole: (role: string) => role === "creator" || false,
  ROLE_UNAVAILABLE_MESSAGE: "unavailable",
}));
vi.mock("next-auth/react", () => ({ signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
}));

import { RegisterFlow } from "@/components/auth";
import { CtaSection } from "@/components/landing/CtaSection";
import { Footer } from "@/components/layout/Footer";
import { SolutionsDropdown } from "@/components/layout/SolutionsDropdown";
import { SOLUTION_LINKS } from "@/components/layout/header-navigation";

const MANAGER_PAGE = "/solutions/talent-managers";
const hrefs = (root: Element) =>
  [...root.querySelectorAll("a")].map((a) => a.getAttribute("href"));

it("sign-up goes straight to the form, with no role question", async () => {
  const ui = await mount(
    <RegisterFlow callbackUrl="/dashboard/home" socialProviders={[]} />,
  );
  expect(ui.container.textContent).not.toContain("what brings you here");
  expect(ui.container.textContent).not.toContain("Talent Manager");
  expect(ui.container.textContent).not.toContain("Signing up as");
  expect(ui.container.querySelector('input[type="email"]')).not.toBeNull();
  await ui.unmount();
});

it("the header offers creators a plain link, not a menu", async () => {
  expect(SOLUTION_LINKS.map((link) => link.href)).toEqual([
    "/solutions/creators",
  ]);
  const ui = await mount(<SolutionsDropdown />);
  expect(hrefs(ui.container)).toEqual(["/solutions/creators"]);
  expect(ui.container.querySelector("button")).toBeNull();
  await ui.unmount();
});

it("the footer and the home page FAQ do not mention talent managers", async () => {
  const footer = await mount(<Footer />);
  expect(hrefs(footer.container)).not.toContain(MANAGER_PAGE);
  expect(footer.container.textContent).not.toMatch(/talent manager/i);
  await footer.unmount();

  const faq = await mount(<CtaSection />);
  expect(faq.container.textContent).not.toMatch(/roster|talent.manager/i);
  await faq.unmount();
});
