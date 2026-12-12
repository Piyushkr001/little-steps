export type PickupLookupState = "idle" | "loading" | "loaded" | "error";

export type ProviderPickupMethod =
  | "GOVERNMENT_ID"
  | "GUARDIAN_PIN"
  | "AUTHORIZED_PICKUP_LIST";

export interface AuthorizedPickupOption {
  id: string;
  pickupPersonName: string;
  relationship: string;
  verificationMethod: string;
  authorizationStatus: string;
  effectiveStatus: string;
  hasGuardianPin: boolean;
  maskedContactPhone: string | null;
}

export interface PickupDelegateClassification {
  state: "VERIFIED" | "UNVERIFIED" | "REVOKED" | "EXPIRED";
  label: string;
  eligible: boolean;
  detail: string;
}

export function classifyPickupDelegateState(
  pickup: Pick<
    AuthorizedPickupOption,
    "authorizationStatus" | "effectiveStatus"
  >
): PickupDelegateClassification {
  const status = (
    pickup.effectiveStatus ||
    pickup.authorizationStatus ||
    ""
  ).toUpperCase();

  if (status === "ACTIVE") {
    return {
      state: "VERIFIED",
      label: "Verified (Active)",
      eligible: true,
      detail: "Guardian-confirmed and eligible for authorized child release.",
    };
  }
  if (status === "REVOKED") {
    return {
      state: "REVOKED",
      label: "Revoked",
      eligible: false,
      detail: "Revoked by guardian or safeguarding team — release prohibited.",
    };
  }
  if (status === "EXPIRED") {
    return {
      state: "EXPIRED",
      label: "Expired",
      eligible: false,
      detail: "Authorization window has expired — release prohibited.",
    };
  }
  return {
    state: "UNVERIFIED",
    label: "Awaiting Guardian OTP",
    eligible: false,
    detail:
      "Pending parent email OTP confirmation — cannot be used for pickup yet.",
  };
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

const REGISTERED_PARENT_RELATIONSHIPS = new Set([
  "parent",
  "mother",
  "father",
  "legal guardian",
  "guardian",
]);

export function isRegisteredParentIdentity(params: {
  guardianName: string;
  guardianRelationship: string;
  registeredParentName: string;
}): boolean {
  const rel = normalizeText(params.guardianRelationship);
  const name = normalizeText(params.guardianName);
  const expected = normalizeText(params.registeredParentName);
  return (
    Boolean(name) &&
    Boolean(expected) &&
    name === expected &&
    REGISTERED_PARENT_RELATIONSHIPS.has(rel)
  );
}

export interface CheckoutSubmissionReadiness {
  canSubmit: boolean;
  delegateBlocked: boolean;
  parentFallbackOnly: boolean;
  blockingMessage: string | null;
  activeDelegateCount: number;
}

/**
 * Frontend safety UX helper for Provider Checkout.
 *
 * IMPORTANT: This is strictly a UX guard preventing staff from attempting
 * unverified or delegate-dependent checkout when delegate lookup failed or
 * is still loading. Authoritative child-release enforcement always happens
 * server-side inside `checkOutChild` + `assertAuthorizedChildPickup`.
 */
export function evaluateCheckoutSubmissionState(params: {
  pickupLookupState: PickupLookupState;
  pickupLoadError: string | null;
  pickupMethod: ProviderPickupMethod;
  selectedPickupId: string;
  authorizedPickups: AuthorizedPickupOption[];
  guardianName: string;
  guardianRelationship: string;
  registeredParentName: string;
  guardianPin: string;
}): CheckoutSubmissionReadiness {
  const activeDelegates = params.authorizedPickups.filter(
    (p) => classifyPickupDelegateState(p).eligible
  );

  if (params.pickupLookupState === "loading") {
    return {
      canSubmit: false,
      delegateBlocked: true,
      parentFallbackOnly: false,
      blockingMessage:
        "Loading authorized pickup records before child release can be verified.",
      activeDelegateCount: 0,
    };
  }

  if (params.pickupLookupState === "error") {
    const isParentDirect =
      params.pickupMethod === "GOVERNMENT_ID" &&
      !params.selectedPickupId &&
      isRegisteredParentIdentity({
        guardianName: params.guardianName,
        guardianRelationship: params.guardianRelationship,
        registeredParentName: params.registeredParentName,
      });

    if (!isParentDirect) {
      return {
        canSubmit: false,
        delegateBlocked: true,
        parentFallbackOnly: true,
        blockingMessage:
          "Authorized delegate records could not be loaded. Retry delegate lookup to release to a delegate, or verify the registered parent with Government Photo ID. For urgent exceptions, escalate to Little Steps Admin Safeguarding.",
        activeDelegateCount: 0,
      };
    }

    return {
      canSubmit: true,
      delegateBlocked: true,
      parentFallbackOnly: true,
      blockingMessage: null,
      activeDelegateCount: 0,
    };
  }

  // Loaded or idle state
  if (params.selectedPickupId) {
    const chosen = params.authorizedPickups.find(
      (p) => p.id === params.selectedPickupId
    );
    if (!chosen) {
      return {
        canSubmit: false,
        delegateBlocked: true,
        parentFallbackOnly: false,
        blockingMessage:
          "Selected pickup delegate could not be verified. Refresh delegate records.",
        activeDelegateCount: activeDelegates.length,
      };
    }
    const classification = classifyPickupDelegateState(chosen);
    if (!classification.eligible) {
      return {
        canSubmit: false,
        delegateBlocked: true,
        parentFallbackOnly: false,
        blockingMessage: `${chosen.pickupPersonName} is ${classification.label}: ${classification.detail}`,
        activeDelegateCount: activeDelegates.length,
      };
    }
  }

  if (params.pickupMethod === "AUTHORIZED_PICKUP_LIST") {
    if (activeDelegates.length === 0) {
      return {
        canSubmit: false,
        delegateBlocked: true,
        parentFallbackOnly: false,
        blockingMessage:
          "No guardian-confirmed ACTIVE delegates are on file for this child. Use Government Photo ID for the registered parent or escalate to Admin Safeguarding for emergencies.",
        activeDelegateCount: 0,
      };
    }
    if (!params.selectedPickupId) {
      return {
        canSubmit: false,
        delegateBlocked: true,
        parentFallbackOnly: false,
        blockingMessage:
          "Select a verified ACTIVE delegate from the authorized pickup list.",
        activeDelegateCount: activeDelegates.length,
      };
    }
  }

  if (params.pickupMethod === "GUARDIAN_PIN") {
    if (!params.selectedPickupId && activeDelegates.length > 0) {
      return {
        canSubmit: false,
        delegateBlocked: true,
        parentFallbackOnly: false,
        blockingMessage:
          "Select the authorized delegate whose Guardian Pickup PIN is being verified.",
        activeDelegateCount: activeDelegates.length,
      };
    }
    if (params.guardianPin.trim().length < 4) {
      return {
        canSubmit: false,
        delegateBlocked: false,
        parentFallbackOnly: false,
        blockingMessage: "Enter a valid Guardian Pickup PIN (at least 4 digits).",
        activeDelegateCount: activeDelegates.length,
      };
    }
  }

  if (!params.guardianName.trim() || !params.guardianRelationship.trim()) {
    return {
      canSubmit: false,
      delegateBlocked: false,
      parentFallbackOnly: false,
      blockingMessage:
        "Enter the pickup person's full name and relationship.",
      activeDelegateCount: activeDelegates.length,
    };
  }

  return {
    canSubmit: true,
    delegateBlocked: false,
    parentFallbackOnly: false,
    blockingMessage: null,
    activeDelegateCount: activeDelegates.length,
  };
}
