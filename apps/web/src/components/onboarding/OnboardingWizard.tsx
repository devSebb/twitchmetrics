"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { SearchBar } from "@/components/search";
import { Button, Card } from "@/components/ui";
import { PLATFORM_CONFIG } from "@/lib/constants/platforms";
import { describeConnectOutcome } from "@/lib/connect-outcome";
import { takeDestination } from "@/lib/pending-destination";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { RolePicker, type OnboardingRole } from "./RolePicker";

type OnboardingResult = RouterOutputs["auth"]["completeOnboarding"];

type OnboardingWizardProps = {
  initialName: string | null;
  initialRole: OnboardingRole;
  roleConfirmed?: boolean;
};

export function OnboardingWizard({
  initialName,
  initialRole,
  roleConfirmed = false,
}: OnboardingWizardProps) {
  const router = useRouter();
  const [step, setStep] = useState(roleConfirmed ? 2 : 1);
  const [role, setRole] = useState<OnboardingRole>(initialRole);
  const [name, setName] = useState(initialName ?? "");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<OnboardingResult | null>(null);

  const completeOnboarding = trpc.auth.completeOnboarding.useMutation();

  /** Back to where the visitor was heading before sign-up, or the dashboard. */
  function finish() {
    router.push(takeDestination());
    router.refresh();
  }

  function selectRole(nextRole: OnboardingRole) {
    setError(null);
    setRole(nextRole);
    setStep(2);
  }

  async function submitName() {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Name is required.");
      return;
    }
    setError(null);
    try {
      const completed = await completeOnboarding.mutateAsync({
        name: trimmed,
        role,
      });
      if (role === "creator") {
        setResult(completed);
        setStep(3);
        return;
      }
      finish();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to save name.");
    }
  }

  if (step === 1) {
    return (
      <Card appearance="noticed" className="space-y-4">
        <h2 className="font-display text-2xl font-bold tracking-tight text-n-ink">
          What brings you here?
        </h2>
        <RolePicker value={role} onSelect={selectRole} />
        {error ? <p className="text-sm text-n-error">{error}</p> : null}
      </Card>
    );
  }

  if (step === 2) {
    return (
      <Card appearance="noticed" className="space-y-4">
        <h2 className="font-display text-2xl font-bold tracking-tight text-n-ink">
          Tell us about yourself
        </h2>
        <label htmlFor="onboarding-name" className="block text-sm font-medium">
          Display name
        </label>
        <input
          id="onboarding-name"
          autoComplete="name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Display name"
          className="w-full rounded-lg border border-n-line bg-n-surface px-3 py-2 text-sm text-n-ink"
        />
        <div className="flex flex-wrap gap-3">
          {roleConfirmed ? null : (
            <Button
              appearance="noticed"
              variant="secondary"
              onClick={() => setStep(1)}
            >
              Back
            </Button>
          )}
          <Button
            appearance="noticed"
            onClick={submitName}
            disabled={completeOnboarding.isPending}
          >
            {completeOnboarding.isPending ? "Saving..." : "Continue"}
          </Button>
        </div>
        {error ? <p className="text-sm text-n-error">{error}</p> : null}
      </Card>
    );
  }

  // Step 3, creators only: what their sign-up login meant for their profile.
  const connection = result?.connections.find((entry) =>
    ["claimed", "created", "conflict", "pending_review"].includes(
      entry.outcome,
    ),
  );
  const connectionMessage = connection
    ? describeConnectOutcome(
        connection.outcome,
        PLATFORM_CONFIG[connection.platform].name,
      )
    : null;

  if (connectionMessage) {
    return (
      <Card appearance="noticed" className="space-y-4">
        <h2 className="font-display text-2xl font-bold tracking-tight text-n-ink">
          {connection?.outcome === "claimed"
            ? `Welcome, ${result?.profile?.displayName ?? name}`
            : "You're all set"}
        </h2>
        <p className="text-sm text-n-slate">{connectionMessage.text}</p>
        <Button appearance="noticed" onClick={finish}>
          Continue
        </Button>
      </Card>
    );
  }

  return (
    <Card appearance="noticed" className="space-y-4">
      <h2 className="font-display text-2xl font-bold tracking-tight text-n-ink">
        Already tracked by Noticed?
      </h2>
      <p className="text-sm text-n-slate">
        If your channel is already on Noticed, find it and confirm it&apos;s
        yours. You can also do this later from your dashboard.
      </p>
      <SearchBar mode="full" appearance="noticed" />
      <div className="flex flex-wrap gap-3">
        <Button appearance="noticed" onClick={finish}>
          Continue
        </Button>
        <Button
          appearance="noticed"
          variant="secondary"
          onClick={() => router.push("/dashboard/claim")}
        >
          Find my profile
        </Button>
      </div>
    </Card>
  );
}
