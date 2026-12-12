import axios, { type AxiosError, type InternalAxiosRequestConfig } from "axios";
import type { ApiErrorResponse } from "@/lib/admin/types";

export class ProviderApiClientError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(
    message: string,
    status = 500,
    code = "API_ERROR",
    details?: unknown
  ) {
    super(message);
    this.name = "ProviderApiClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function getBrowserCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie
    .split("; ")
    .find((row) => row.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.split("=").slice(1).join("=")) : null;
}

const PROVIDER_API_BASE_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL || "/api/v1";

export const providerAxiosClient = axios.create({
  baseURL: `${PROVIDER_API_BASE_URL}/provider`,
  withCredentials: true,
  timeout: 25_000,
  headers: {
    "Content-Type": "application/json",
    Accept: "application/json",
  },
});

providerAxiosClient.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    const method = (config.method || "get").toUpperCase();
    if (["POST", "PATCH", "PUT", "DELETE"].includes(method)) {
      const csrfToken = getBrowserCookie("ls_provider_csrf");
      if (csrfToken && config.headers) {
        config.headers.set("x-csrf-token", csrfToken);
      }
    }
    return config;
  },
  (error) => Promise.reject(error)
);

providerAxiosClient.interceptors.response.use(
  (response) => response,
  (error: AxiosError<ApiErrorResponse>) => {
    const status = error.response?.status ?? 500;
    const payload = error.response?.data;
    const code = payload?.error?.code ?? "NETWORK_OR_SERVER_ERROR";
    const message =
      payload?.error?.message ||
      error.message ||
      "Unable to complete request. Please try again.";

    if (
      status === 401 &&
      code === "UNAUTHORIZED_PROVIDER_SESSION" &&
      typeof window !== "undefined"
    ) {
      const pathname = window.location.pathname;
      const isAuthPage =
        pathname.startsWith("/provider/login") ||
        pathname.startsWith("/provider/verify-otp") ||
        pathname.startsWith("/provider/register");
      if (pathname.startsWith("/provider") && !isAuthPage) {
        window.location.assign("/provider/login?session=expired");
      }
    }

    return Promise.reject(
      new ProviderApiClientError(message, status, code, payload?.error?.details)
    );
  }
);

export function extractProviderApiError(err: unknown): string {
  if (err instanceof ProviderApiClientError) return err.message;
  if (err instanceof Error) return err.message;
  return "Unable to complete request. Please try again.";
}
