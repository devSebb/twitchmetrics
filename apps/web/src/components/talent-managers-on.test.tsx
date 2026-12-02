// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { mount } from "@/test/dom";

// Staging: talent managers switched on. Nothing about them may be lost.
vi.mock("@/lib/features", () => ({
  TALENT_MANAGERS_ENABLED: true,
  isSelectableRole: (role: string) => role === "creator" || true,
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

it("sign-up asks which kind of account", async () => {
  const ui = await mount(
    <RegisterFlow callbackUrl="/dashboard/home" socialProviders={[]} />,
  );
  expect(ui.container.textContent).toContain("what brings you here");
  expect(ui.container.textContent).toContain("Talent Manager");
  await ui.unmount();
});

it("the header menu, footer and FAQ include talent managers", async () => {
  expect(SOLUTION_LINKS.map((link) => link.href)).toContain(MANAGER_PAGE);
  const menu = await mount(<SolutionsDropdown />);
  expect(menu.container.querySelector("button")?.textContent).toContain(
    "Who You Are",
  );
  await menu.unmount();

  const footer = await mount(<Footer />);
  expect(hrefs(footer.container)).toContain(MANAGER_PAGE);
  await footer.unmount();

  const faq = await mount(<CtaSection />);
  expect(faq.container.textContent).toContain("Can I manage a roster here?");
  await faq.unmount();
});
