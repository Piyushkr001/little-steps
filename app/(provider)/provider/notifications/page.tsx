"use client";

import { useEffect, useState } from "react";
import { AlertCircle, Bell, Check, RefreshCw } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { providerNotificationsApi } from "@/lib/api/provider-api";
import { extractProviderApiError } from "@/lib/api/provider-axios-client";
import type { ProviderNotificationRecord } from "@/lib/provider/types";

export default function ProviderNotificationsPage() {
  const [items, setItems] = useState<ProviderNotificationRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await providerNotificationsApi.list(50);
      setItems(res.data);
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    providerNotificationsApi
      .list(50)
      .then((res) => {
        if (!cancelled) setItems(res.data);
      })
      .catch((err) => {
        if (!cancelled) setError(extractProviderApiError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleMarkRead = async (id: string) => {
    try {
      await providerNotificationsApi.markRead(id);
      setItems((prev) =>
        prev.map((n) => (n.id === id ? { ...n, isRead: true } : n))
      );
    } catch (err) {
      setError(extractProviderApiError(err));
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-foreground">
            Notifications
          </h1>
          <p className="text-sm text-slate-600 dark:text-muted-foreground">
            Booking lifecycle alerts, shift warnings, and operational updates
            for your account.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void reload()}>
          <RefreshCw className="mr-1.5 size-3.5" />
          Refresh
        </Button>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>Error</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {loading ? (
        <Skeleton className="h-64 rounded-2xl" />
      ) : (
        <Card className="rounded-2xl border-[#d7ece8]">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base font-bold">
              <Bell className="size-4 text-[#087F78]" />
              Inbox ({items.filter((i) => !i.isRead).length} unread)
            </CardTitle>
            <CardDescription>
              Scoped strictly to your authenticated provider account
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {items.length === 0 ? (
              <p className="rounded-xl border border-dashed p-8 text-center text-sm text-slate-500">
                No notifications yet.
              </p>
            ) : (
              items.map((item) => (
                <div
                  key={item.id}
                  className={`flex flex-col justify-between gap-3 rounded-xl border p-4 sm:flex-row sm:items-center ${
                    item.isRead
                      ? "bg-transparent"
                      : "border-teal-200 bg-[#EAF8F5]/60 dark:bg-teal-950/30"
                  }`}
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{item.title}</span>
                      <Badge variant="outline" className="text-[10px]">
                        {item.type}
                      </Badge>
                    </div>
                    <p className="mt-1 text-sm text-slate-600 dark:text-muted-foreground">
                      {item.message}
                    </p>
                    <p className="mt-1 text-xs text-slate-400">
                      {new Date(item.createdAt).toLocaleString()}
                    </p>
                  </div>
                  {!item.isRead && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void handleMarkRead(item.id)}
                      className="shrink-0 gap-1.5"
                    >
                      <Check className="size-3.5" />
                      Mark Read
                    </Button>
                  )}
                </div>
              ))
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
