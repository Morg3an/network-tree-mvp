// supabase/functions/_shared/erpnext_client.ts

export interface ErpnextContactUpdatePayload {
  custom_standing_score: number;
  custom_rating_badge: string;
}

export interface ErpnextResponse<T = unknown> {
  data?: T;
  message?: string;
  exception?: string;
  exc?: string;
  _server_messages?: string;
}

/**
 * Computes a standardized rating badge tier based on reputational / ledger standing score.
 * Thresholds:
 *   >= 10,000 : Diamond
 *   >= 5,000  : Platinum
 *   >= 1,000  : Gold
 *   >= 250    : Silver
 *   >= 50     : Bronze
 *   < 50      : Standard
 */
export function calculateRatingBadge(score: number): string {
  if (score >= 10000) return 'Diamond';
  if (score >= 5000) return 'Platinum';
  if (score >= 1000) return 'Gold';
  if (score >= 250) return 'Silver';
  if (score >= 50) return 'Bronze';
  return 'Standard';
}

/**
 * Resolves ERPNext REST API configuration from environment variables.
 */
export function getErpnextConfig() {
  const baseUrl = (
    Deno.env.get('ERPNEXT_URL') ||
    Deno.env.get('ERPNEXT_API_URL') ||
    ''
  ).replace(/\/+$/, '');

  const apiKey = Deno.env.get('ERPNEXT_API_KEY');
  const apiSecret = Deno.env.get('ERPNEXT_API_SECRET');
  const apiToken = Deno.env.get('ERPNEXT_API_TOKEN');

  return {
    baseUrl,
    apiKey,
    apiSecret,
    apiToken,
  };
}

/**
 * Updates the read-only custom_standing_score and custom_rating_badge fields
 * on an ERPNext Contact document via the Frappe REST API.
 *
 * Endpoint: PUT /api/resource/Contact/<erpnextContactId>
 *
 * @param erpnextContactId - The unique Frappe/ERPNext Contact identifier (e.g., 'CONT-0001')
 * @param standingScore - The updated ledger standing score
 * @param customBadge - Optional badge override. If omitted, calculated automatically.
 * @returns The parsed ERPNext API response
 */
export async function updateErpnextMemberStanding(
  erpnextContactId: string,
  standingScore: number,
  customBadge?: string,
): Promise<ErpnextResponse> {
  if (!erpnextContactId || typeof erpnextContactId !== 'string') {
    throw new Error('updateErpnextMemberStanding: Invalid or missing erpnextContactId');
  }

  const { baseUrl, apiKey, apiSecret, apiToken } = getErpnextConfig();

  if (!baseUrl) {
    throw new Error(
      'ERPNext configuration error: ERPNEXT_URL or ERPNEXT_API_URL is not set',
    );
  }

  // Build Authorization header (token <api_key>:<api_secret>)
  let authHeader = '';
  if (apiKey && apiSecret) {
    authHeader = `token ${apiKey}:${apiSecret}`;
  } else if (apiToken) {
    authHeader = apiToken.startsWith('token ') ? apiToken : `token ${apiToken}`;
  } else {
    throw new Error(
      'ERPNext configuration error: Missing API credentials (ERPNEXT_API_KEY/ERPNEXT_API_SECRET or ERPNEXT_API_TOKEN)',
    );
  }

  const badge = customBadge || calculateRatingBadge(standingScore);

  const payload: ErpnextContactUpdatePayload = {
    custom_standing_score: Number(standingScore.toFixed(4)),
    custom_rating_badge: badge,
  };

  const endpoint = `${baseUrl}/api/resource/Contact/${encodeURIComponent(erpnextContactId)}`;

  const response = await fetch(endpoint, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Authorization': authHeader,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    let parsedMessage = errorBody;
    try {
      const jsonErr = JSON.parse(errorBody);
      parsedMessage =
        jsonErr.exception ||
        jsonErr.message ||
        jsonErr._server_messages ||
        errorBody;
    } catch {
      // Keep raw string
    }
    throw new Error(
      `ERPNext API error (status ${response.status}): ${parsedMessage}`,
    );
  }

  const data = (await response.json()) as ErpnextResponse;
  return data;
}
