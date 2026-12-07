// Draft membership policies and the consent items a new member accepts.
//
// POLICY_VERSION must equal public.consent_policy_version() in migration
// 20261120000000 (policies.test.ts checks it). Change any policy text below
// → bump the version here AND in a new migration, so earlier consent rows
// keep pointing at the text the member actually accepted.
//
// These are DRAFTS modelled on ISO/IEC 27001:2022 and ISO/IEC 27701 practice
// and the Kenya Data Protection Act 2019. They need review by an advocate and
// the tax adviser before production use.

export const POLICY_VERSION = "2026-11-20";

export type PolicyId =
  | "terms"
  | "privacy"
  | "reward_rules"
  | "acceptable_use"
  | "invitation_notice"
  | "security"
  | "retention";

export interface PolicyDoc {
  id: PolicyId;
  title: string;
  summary: string;
  sections: { heading: string; body: string[] }[];
}

export const POLICY_DOCS: PolicyDoc[] = [
  {
    id: "terms",
    title: "Terms of Membership",
    summary:
      "What Network Tree is, who may join, and how membership starts and ends.",
    sections: [
      {
        heading: "1. The service",
        body: [
          "Network Tree records who introduced which verified business opportunity and shares the resulting rewards between the members involved. It is operated by Cygnite Africa.",
          "Membership is free. There is no joining fee, no purchase of points and no payment for inviting or signing up anyone.",
        ],
      },
      {
        heading: "2. Eligibility and accounts",
        body: [
          "You must be at least 18 years old and able to enter a contract. You may hold one account only, in your own name.",
          "A new account starts as pending. An administrator reviews it before it becomes active; until then you can sign in but cannot submit opportunities, sign off events or request payouts.",
          "Keep your password private. Tell us at once if you think someone else has used your account.",
        ],
      },
      {
        heading: "3. Suspension and ending membership",
        body: [
          "An administrator may suspend or revoke an account that breaks these terms, the Acceptable Use Policy or the Reward and Payout Rules. A suspension needs a written reason, and a different administrator decides any reactivation.",
          "You may ask to close your account at any time. Ledger entries that record past events stay, under a pseudonymous member key, as described in the Privacy Notice.",
        ],
      },
      {
        heading: "4. Changes",
        body: [
          "We publish a new dated version when these terms change and ask you to accept it. The version you accepted is recorded with your account.",
          "These terms are governed by the laws of Kenya.",
        ],
      },
    ],
  },
  {
    id: "privacy",
    title: "Privacy Notice",
    summary:
      "Which personal data we collect, why, who processes it and your rights under the Kenya Data Protection Act 2019.",
    sections: [
      {
        heading: "1. Controller",
        body: [
          "Cygnite Africa is the data controller for Network Tree. Questions and requests go to the data protection contact named on the Cygnite Africa website.",
        ],
      },
      {
        heading: "2. What we collect and why",
        body: [
          "Account data (e-mail, full name, optional phone and organisation): to run your membership. Legal basis: contract.",
          "Activity data (opportunities you submit, sign-offs, invitations, reward points): to keep the ledger. Legal basis: contract.",
          "Payout data (legal name, KRA PIN, M-Pesa number or bank account): to pay you and to meet tax record duties. Legal basis: contract and legal obligation.",
          "Security data (IP address, request times, error codes): to protect the service. Legal basis: legitimate interest.",
          "Product updates by e-mail only if you opt in. You can withdraw that consent at any time.",
          "We do not collect device fingerprints and we do not sell personal data.",
        ],
      },
      {
        heading: "3. Processors and transfers",
        body: [
          "We use processors for hosting and authentication (Supabase), CRM (ERPNext on Frappe Cloud), e-mail delivery and payouts (IntaSend). Each acts on written instructions. Some of them store data outside Kenya; such transfers rely on the safeguards the Data Protection Act and the ODPC's transfer guidance require.",
        ],
      },
      {
        heading: "4. Your rights",
        body: [
          "You may ask for a copy of your data (answered within 7 days), its correction, its deletion, a portable copy (within 30 days) and object to processing based on legitimate interest. You may complain to the Office of the Data Protection Commissioner.",
          "Deletion removes profile and contact data. Ledger rows and tax records we must keep stay under a pseudonymous member key for their retention period.",
        ],
      },
      {
        heading: "5. Breaches",
        body: [
          "If a breach puts your data at real risk, we notify the Data Protection Commissioner within 72 hours and tell you without undue delay, including for payout details.",
        ],
      },
    ],
  },
  {
    id: "reward_rules",
    title: "Reward and Payout Rules",
    summary:
      "How reward points arise, when they become available and how cash payouts work.",
    sections: [
      {
        heading: "1. Where reward points come from",
        body: [
          "Reward points arise only from a verified value event: a business deal with an outside party, won in the CRM and signed off by two separate approvers. Nothing is ever paid for inviting or signing up a member.",
          "The default split is 70% to the first level and 30% to the second level of the introducing chain, two levels at most. Co-referrers named when an opportunity is submitted share the first level evenly.",
          "Reward points are not shares, deposits or an investment. They cannot be bought, sold or transferred, and are redeemable only to an account in your own name.",
        ],
      },
      {
        heading: "2. Maturity",
        body: [
          "New reward points mature after 10 Nairobi business days (weekends and Kenyan public holidays excluded). Until then they show as maturing and cannot be cashed out.",
          "If an account is suspended or revoked, its points that have not matured yet are voided. Matured points stay earned.",
        ],
      },
      {
        heading: "3. Cash payouts",
        body: [
          "Before your first payout you save your legal name, KRA PIN and one payout destination (M-Pesa or bank). An administrator checks the name and PIN.",
          "A newly saved destination waits up to 72 hours before payouts to it start. Once an administrator verifies your payout details, that wait ends. A destination changed after verification waits the full 72 hours again, and we e-mail you about every change.",
          "Every payout request is approved by an administrator other than you. Payouts are whole Kenya shillings; the company pays transfer fees. Daily and per-payout limits apply and payouts may be paused.",
          "Withholding tax is deducted where the law requires it. Gross, tax and net amounts are recorded for each payout and kept for 7 years.",
        ],
      },
    ],
  },
  {
    id: "acceptable_use",
    title: "Acceptable Use Policy",
    summary: "What members must not do, and how misuse is handled.",
    sections: [
      {
        heading: "You must not",
        body: [
          "hold more than one account, or use someone else's account;",
          "submit invented or inflated opportunities, or arrange deals between related parties to create rewards;",
          "list yourself, or members you back, as co-referrers to share in your own deal;",
          "pressure anyone to join, or promise earnings;",
          "probe, scan, overload or try to bypass the security of the service, or access data that is not yours.",
        ],
      },
      {
        heading: "How misuse is handled",
        body: [
          "Any member may flag a concern. An administrator other than the one who raised it decides the flag. Confirmed misuse can lead to suspension, voided unmatured points and, for suspected fraud, a report to the authorities.",
          "Report a security weakness to the contact on the Cygnite Africa website instead of testing it yourself.",
        ],
      },
    ],
  },
  {
    id: "invitation_notice",
    title: "Invitation Notice",
    summary: "Additional terms for members who join through an invitation.",
    sections: [
      {
        heading: "What an invitation means",
        body: [
          "The member who invited you shared your e-mail address with us to send the invitation. The link works once, for 72 hours, and only for that address.",
          "The ledger permanently records who invited you. Your inviter earns nothing for the invitation itself; rewards arise only from verified value events.",
          "Accepting the invitation does not oblige you to do business with your inviter. You can ask us to delete the invitation record of an unused link.",
        ],
      },
    ],
  },
  {
    id: "security",
    title: "Information Security Summary",
    summary:
      "The controls that protect the ledger, modelled on ISO/IEC 27001:2022 Annex A.",
    sections: [
      {
        heading: "Controls in place",
        body: [
          "Access control: least-privilege database roles, row-level security on every table, and two-person approval (maker-checker) for value events, payouts, sanctions and payout-detail verification.",
          "Authentication: passwords of at least 12 characters, checked against common and breached passwords; short-lived signed access tokens.",
          "Logging: an append-only audit log of every change and every refused request, kept 12 months.",
          "Data in transit is encrypted with TLS; the ledger is append-only, so past entries cannot be edited.",
          "Change management: every change passes automated tests against a real database before release.",
        ],
      },
      {
        heading: "Planned",
        body: [
          "Mandatory multi-factor sign-in for administrators, e-mail verification at signup, periodic access reviews, a supplier register, a written incident procedure with the 72-hour breach notification, and tested backup restores.",
        ],
      },
    ],
  },
  {
    id: "retention",
    title: "Retention Schedule",
    summary: "How long each kind of record is kept, by purpose.",
    sections: [
      {
        heading: "Periods",
        body: [
          "Security and audit log (IP addresses, request outcomes): 12 months.",
          "Payout tax records (legal name, KRA PIN, gross, tax, net, reference): 7 years from the payout.",
          "Ledger entries (value events, reward points, approvals): for the life of the service, under a pseudonymous member key after account deletion.",
          "Profile, contact and payout destination data: until you close your account or ask for deletion.",
          "Unused invitations: the link expires after 72 hours; the record is deleted on request.",
          "Consent records: as long as the account exists, to prove what you accepted.",
        ],
      },
    ],
  },
];

export type ConsentKey =
  | "terms"
  | "privacy"
  | "reward_rules"
  | "acceptable_use"
  | "age_18"
  | "invitation_notice";

export interface ConsentItem {
  key: ConsentKey;
  label: string;
  doc?: PolicyId;
}

const BASE_ITEMS: ConsentItem[] = [
  { key: "terms", label: "I accept the Terms of Membership", doc: "terms" },
  {
    key: "privacy",
    label:
      "I have read the Privacy Notice and agree to the processing it describes",
    doc: "privacy",
  },
  {
    key: "reward_rules",
    label:
      "I understand the Reward and Payout Rules, including that nothing is paid for sign-ups",
    doc: "reward_rules",
  },
  {
    key: "acceptable_use",
    label: "I will follow the Acceptable Use Policy",
    doc: "acceptable_use",
  },
  { key: "age_18", label: "I am at least 18 years old" },
];

/** Required consent items per source; the database requires the same set. */
export function consentItems(source: "signup" | "invitation"): ConsentItem[] {
  return source === "invitation"
    ? [
        ...BASE_ITEMS,
        {
          key: "invitation_notice",
          label:
            "I have read the Invitation Notice and accept that the ledger records who invited me",
          doc: "invitation_notice",
        },
      ]
    : BASE_ITEMS;
}

export interface ConsentProfile {
  policy_version: string;
  full_name: string;
  phone?: string;
  organisation?: string;
  accepted: Partial<Record<ConsentKey, boolean>>;
  marketing_email: boolean;
}

/** Client-side mirror of consent_payload_error (the database stays the authority). */
export function consentProfileError(
  p: ConsentProfile,
  source: "signup" | "invitation",
): string | null {
  if (p.policy_version !== POLICY_VERSION) {
    return "The policies changed while you were signing up. Reload the page and accept the current version.";
  }
  if (consentItems(source).some((i) => p.accepted[i.key] !== true)) {
    return "Accept every required policy (marked *) to continue";
  }
  const name = p.full_name.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 140) {
    return "Enter your full name (2 to 140 characters)";
  }
  const phone = (p.phone ?? "").trim();
  if (phone !== "" && !/^\+?[0-9 ()-]{7,20}$/.test(phone)) {
    return "Enter a valid phone number, or leave it empty";
  }
  if ((p.organisation ?? "").length > 140) {
    return "Organisation must be at most 140 characters";
  }
  return null;
}

export function emptyConsentProfile(): ConsentProfile {
  return {
    policy_version: POLICY_VERSION,
    full_name: "",
    phone: "",
    organisation: "",
    accepted: {},
    marketing_email: false,
  };
}

/** The payload the API expects: empty optional fields left out. */
export function consentPayload(p: ConsentProfile): ConsentProfile {
  const phone = (p.phone ?? "").trim();
  const organisation = (p.organisation ?? "").trim();
  return {
    policy_version: p.policy_version,
    full_name: p.full_name.trim().replace(/\s+/g, " "),
    ...(phone ? { phone } : {}),
    ...(organisation ? { organisation } : {}),
    accepted: p.accepted,
    marketing_email: p.marketing_email,
  };
}
