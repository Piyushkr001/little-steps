import { type NextRequest, NextResponse } from "next/server";
import {
  applyCookiesToNextResponse,
  extractUnifiedRequestFromNext,
} from "../../../../../server/next-adapter";
import { dispatchProviderApiRequest } from "../../../../../server/provider-dispatcher";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
};

async function handleProviderRequest(
  request: NextRequest,
  context: { params: Promise<{ slug: string[] }> }
): Promise<NextResponse> {
  const { slug } = await context.params;

  let body: unknown = undefined;
  if (!["GET", "HEAD"].includes(request.method.toUpperCase())) {
    try {
      body = await request.json();
    } catch {
      body = {};
    }
  }

  const unifiedReq = extractUnifiedRequestFromNext(request, slug, body);
  const result = await dispatchProviderApiRequest(unifiedReq);

  return applyCookiesToNextResponse(
    NextResponse.json(result.body, {
      status: result.status,
      headers: NO_STORE_HEADERS,
    }),
    result.cookiesToSet
  );
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string[] }> }
) {
  return handleProviderRequest(request, context);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ slug: string[] }> }
) {
  return handleProviderRequest(request, context);
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ slug: string[] }> }
) {
  return handleProviderRequest(request, context);
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ slug: string[] }> }
) {
  return handleProviderRequest(request, context);
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ slug: string[] }> }
) {
  return handleProviderRequest(request, context);
}
