import { TALENT_MANAGERS_ENABLED } from "@/lib/features";

export const PRIMARY_NAV_LINKS = [
  { label: "Rankings", href: "/rankings" },
  { label: "Channels", href: "/creators" },
  { label: "Categories", href: "/browse" },
  { label: "Reports", href: "/reports" },
] as const;

export type SolutionLink = {
  label: string;
  href: string;
  description: string;
};

/** The "Who You Are" pages. One entry while talent managers are switched off. */
export const SOLUTION_LINKS: readonly SolutionLink[] = [
  ...(TALENT_MANAGERS_ENABLED
    ? [
        {
          label: "Talent Managers",
          href: "/solutions/talent-managers",
          description: "A workspace for the creators you represent.",
        },
      ]
    : []),
  {
    label: "Creators",
    href: "/solutions/creators",
    description: "Analytics and a media kit to land brand deals.",
  },
];
